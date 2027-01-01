import '../support/hub-store.mjs'
/**
 * S4-2 受众门 fail-closed 契约测试：tool 通道判不出执行上下文 → guest 拒答 + 可证伪埋点。
 *
 * 覆盖：
 *   1) 适配层无 session/message 时 `audienceOf` 仍为 null，但 tool 通道落 guestAudience，不再把 null 放进内核；
 *   2) query_log 记 side=guest 且 note 固定前缀 `audience=no-ctx`（成功/拒答都带，放最前不被 200 字截掉）；
 *   3) diag 一行「判不出上下文→guest N 次」，只按该前缀计数，不把真 guest 混进来；
 *   4) 默认关的临时放宽开关 audienceNoCtxOwnerEnabled：打开后按 owner 旧兼容，默认与 ALL_FEATURES_ON 都关；
 *   5) audienceGateEnabled:false 保持旧 null=owner 兼容；已知 owner/guest（真实 agent.session.header 形状）行为不变；
 *   6) 内核 audienceOfArgs(null)=主人侧兼容不因 S4-2 改变（直调仍不过滤）。
 */

import { test, before, after } from 'node:test'
import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { apply } from '../lib/zhongshu/index.js'
import { openDb } from '../lib/store/raw/db/db.js'
import { parseSession } from '../lib/store/hinge/process/parse.js'
import { ingestSession } from '../lib/store/hinge/index.js'
import { runAction } from '../lib/hub/actions.js'
import { BudgetTracker } from '../lib/hub/budget.js'
import { DEFAULTS, ALL_FEATURES_ON, resolveConfig } from '../lib/store/config.js'
import { SIDE } from '../lib/hub/audience.js'
import { audienceOf, guestAudience } from '../lib/hub/audience.js'

let tmp
let prevDshHome
before(() => {
  tmp = mkdtempSync(join(tmpdir(), 'xinhai-failclosed-'))
  prevDshHome = process.env.DSH_HOME
  // 隔离面板 settings 覆盖层（stateDirectory 读 DSH_HOME），避免读到本机现役设置。
  process.env.DSH_HOME = join(tmp, 'env-dsh')
})
after(() => {
  if (prevDshHome === undefined) delete process.env.DSH_HOME
  else process.env.DSH_HOME = prevDshHome
  rmSync(tmp, { recursive: true, force: true })
})

const TS = 1733452800000
const line = (obj) => JSON.stringify(obj)

/** 私聊会话：user=owner，assistant=model，指定工作区目录。 */
function buildPrivate(id, userText, assistantText, cwd = 'C:/p') {
  const lines = [
    line({ type: 'session', id, createdAt: TS, cwd, agentPreset: 'desktop', data: {} }),
    line({ type: 'turn/start', seq: 1, time: TS, data: { turn: 1 } }),
    line({ type: 'user/message', seq: 2, time: TS + 1000, data: { source: { kind: 'user' }, content: [{ type: 'text', text: userText }] } }),
    line({ type: 'assistant/message', seq: 3, time: TS + 2000, data: { turn: 1, message: { content: [{ type: 'text', text: assistantText }] } } }),
  ]
  return parseSession(lines.join('\n'), { id })
}

/** 群会话：id 前缀 qqb-g- 判 group，user=heard，assistant=model。 */
function buildGroup(id, cwd, userText, assistantText) {
  const lines = [
    line({ type: 'session', id, createdAt: TS, cwd, agentPreset: 'desktop', data: {} }),
    line({ type: 'turn/start', seq: 1, time: TS, data: { turn: 1 } }),
    line({ type: 'user/message', seq: 2, time: TS + 1000, data: { source: { kind: 'user' }, content: [{ type: 'text', text: userText }] } }),
    line({ type: 'assistant/message', seq: 3, time: TS + 2000, data: { turn: 1, message: { content: [{ type: 'text', text: assistantText }] } } }),
  ]
  return parseSession(lines.join('\n'), { id })
}

function seed(db) {
  ingestSession(db, buildPrivate('session-private', '主人私下问的环带参数', '模型私下回的环带答复'))
  ingestSession(db, buildGroup('qqb-g-100', 'C:/g', '本群朋友问的星图问题', '本群模型回的星图答复'))
}

function mockCtx() {
  const registered = []
  return {
    logger: { warn() {}, info() {}, error() {} },
    tools: { register(def) { registered.push(def) } },
    _registered: registered,
  }
}

/** 起一个临时插件实例（自带种子库 + 独立 fishRoot/dshHome/state），返回 tool 定义与日志读取器。 */
function createApp(name, features) {
  const root = join(tmp, name)
  const dataDir = join(root, 'xinhai')
  const fishRoot = join(root, 'fish')
  const dshHome = join(root, 'dsh')
  mkdirSync(dataDir, { recursive: true })
  mkdirSync(fishRoot, { recursive: true })
  mkdirSync(dshHome, { recursive: true })
  const dbPath = join(dataDir, 'frames.db')
  const seeded = openDb(dbPath)
  try { seed(seeded.db) } finally { seeded.close() }
  const ctx = mockCtx()
  const app = apply(ctx, { dataDir, fishRoot, dshHome, features, logging: { queryLogEnabled: true } })
  const def = ctx._registered.find((d) => d.name === 'xh_suliu')
  assert.ok(def, '应注册 xh_suliu')
  return { app, def, dbPath }
}

function readLog(dbPath) {
  const { db, close } = openDb(dbPath)
  try {
    return db.prepare('SELECT action, query, side, note, sessionId, topIds FROM query_log ORDER BY id ASC').all()
  } finally {
    close()
  }
}

/** 真实 DSH tool exec 形状：{ agent: { session: { header: { id, cwd, agentPreset } } } }。 */
const ownerExec = {
  agent: { session: { header: { id: 'session-private', cwd: 'C:/p', agentPreset: 'standard', identity: 'owner' } } },
}
const guestExec = {
  agent: { session: { header: { id: 'qqb-g-100', cwd: 'C:/g', agentPreset: 'standard' } } },
}

test('S4-2 出厂默认：audienceNoCtxOwnerEnabled=false，ALL_FEATURES_ON 也保持关', () => {
  assert.equal(resolveConfig({}).features.audienceNoCtxOwnerEnabled, false, '临时放宽开关默认必须关')
  assert.equal(ALL_FEATURES_ON.audienceNoCtxOwnerEnabled, false, '全开档不替使用者打开 fail-open 放宽')
})

test('S4-2 guestAudience：无会话 / 场景 unknown / 普通群友，不享白名单；audienceOf(null) 仍 null', () => {
  const a = guestAudience('C:/g')
  assert.equal(a.side, SIDE.GUEST)
  assert.equal(a.tier, 'guest')
  assert.equal(a.sessionId, '')
  assert.equal(a.scene, 'unknown')
  assert.equal(a.cwd, 'C:/g')
  assert.equal(a.userId, '')
  const noCwd = guestAudience('')
  assert.equal(noCwd.side, SIDE.GUEST)
  assert.equal(noCwd.cwd, '')
  // 内核/适配层分工：audienceOf 本身仍对「完全无上下文」返回 null，fail-closed 由 tool 通道完成。
  assert.equal(audienceOf(null, 'C:/g', new Map(), {}, null), null)
})

test('S4-2 tool 无执行上下文：fail-closed 成 guest 拒答，query_log side=guest 且 note 前缀 audience=no-ctx', async () => {
  const { app, def, dbPath } = createApp('noctx', ALL_FEATURES_ON)
  try {
    const calls = [
      { action: 'list' },
      { action: 'find', query: '环带' },
      { action: 'sessions' },
      { action: 'state' },
      { action: 'read', entry: 'session-private:1' },
    ]
    for (const args of calls) {
      const out = await def.execute(args)
      assert.equal(out.ok, false, `${args.action} 无上下文应拒答`)
      assert.match(out.note, /取不到当前群目录，已拦截防串区。/, `${args.action} 应按外人侧缺群目录拒`)
      assert.equal(out.text ?? '', '', '拒答不应带正文')
    }
    const rows = readLog(dbPath)
    assert.equal(rows.length, calls.length, '每次 tool 调用都留一行 query_log')
    for (const row of rows) {
      assert.equal(row.side, 'guest', `${row.action} 应记 guest 侧`)
      assert.equal(row.sessionId, '', '无上下文时 sessionId 为空')
      assert.ok(String(row.note).startsWith('audience=no-ctx'), `${row.action} note 应以固定前缀开头：${row.note}`)
      assert.match(row.note, /取不到当前群目录|拦截防串区/)
    }
    assert.ok(!rows.some((r) => r.note.includes('主人私下') || r.note.includes('本群朋友')), '拒答日志不应泄正文')
  } finally { app.close() }
})

test('S4-2 diag：判不出上下文→guest N 次按 note 前缀统计，真 guest 不混读', async () => {
  const { app, def } = createApp('diag', ALL_FEATURES_ON)
  try {
    const beforeDiag = await app.adminAction('diag', {})
    assert.equal(beforeDiag.ok, true)
    assert.match(beforeDiag.text, /判不出上下文→guest 0 次/)

    // 两次无上下文 → 计入 2 次
    await def.execute({ action: 'list' })
    await def.execute({ action: 'find', query: '环带' })
    // 正常主人侧与正常群聊侧各一次：行为不变，但不计入 no-ctx
    const ownerOut = await def.execute({ action: 'list' }, ownerExec)
    assert.equal(ownerOut.ok, true)
    assert.match(ownerOut.text, /主人私下问的环带参数/)
    const guestOut = await def.execute({ action: 'list' }, guestExec)
    assert.equal(guestOut.ok, true)
    assert.match(guestOut.text, /本群朋友问的星图问题/)
    assert.doesNotMatch(guestOut.text, /本群模型回的星图答复|主人私下问的环带参数/)

    const diag = await app.adminAction('diag', {})
    assert.equal(diag.ok, true)
    assert.match(diag.text, /判不出上下文→guest 2 次/)
  } finally { app.close() }
})

test('S4-2 临时放宽开关打开：无上下文按 owner 旧兼容，不记 no-ctx、不计 diag', async () => {
  const { app, def, dbPath } = createApp('relax', { ...ALL_FEATURES_ON, audienceNoCtxOwnerEnabled: true })
  try {
    const out = await def.execute({ action: 'list' })
    assert.equal(out.ok, true, '放宽开关打开后无上下文应按 owner 兼容放行')
    assert.match(out.text, /主人私下问的环带参数/, 'owner 侧应能看到私聊内容')
    const rows = readLog(dbPath)
    const row = rows[rows.length - 1]
    assert.equal(row.side, 'owner', '放宽路径记 owner 侧，不记 guest')
    assert.equal(String(row.note).startsWith('audience=no-ctx'), false, '放宽路径不应记 no-ctx 前缀')
    const diag = await app.adminAction('diag', {})
    assert.match(diag.text, /判不出上下文→guest 0 次/)
  } finally { app.close() }
})

test('S4-2 audienceGateEnabled:false：维持旧 null=owner 兼容，不记 no-ctx', async () => {
  const { app, def, dbPath } = createApp('gate-off', { ...ALL_FEATURES_ON, audienceGateEnabled: false })
  try {
    const out = await def.execute({ action: 'list' })
    assert.equal(out.ok, true)
    assert.match(out.text, /主人私下问的环带参数/)
    const row = readLog(dbPath).at(-1)
    assert.equal(row.side, 'owner')
    assert.equal(String(row.note).startsWith('audience=no-ctx'), false)
  } finally { app.close() }
})

test('S4-2 已知 owner/guest 行为不变：真实 agent.session.header 形状 + 群缺目录仍拒', async () => {
  const { app, def, dbPath } = createApp('known', ALL_FEATURES_ON)
  try {
    const ownerOut = await def.execute({ action: 'list' }, ownerExec)
    assert.equal(ownerOut.ok, true)
    assert.match(ownerOut.text, /主人私下问的环带参数/)
    assert.match(ownerOut.text, /模型私下回的环带答复/)

    const guestOut = await def.execute({ action: 'list' }, guestExec)
    assert.equal(guestOut.ok, true)
    assert.match(guestOut.text, /本群朋友问的星图问题/)
    assert.doesNotMatch(guestOut.text, /本群模型回的星图答复|主人私下问的环带参数/)

    const rows = readLog(dbPath)
    assert.equal(rows[0].side, 'owner')
    assert.equal(rows[0].note.startsWith('audience=no-ctx'), false)
    assert.equal(rows[1].side, 'guest')
    assert.equal(rows[1].note.startsWith('audience=no-ctx'), false, '真 guest 调用不应被标成 no-ctx')

    const noDir = await def.execute({ action: 'list' }, { agent: { session: { header: { id: 'qqb-g-100' } } } })
    assert.equal(noDir.ok, false)
    assert.match(noDir.note, /取不到当前群目录，已拦截防串区。/)
    const noDirRow = readLog(dbPath).at(-1)
    assert.equal(noDirRow.side, 'guest')
    assert.equal(noDirRow.note.startsWith('audience=no-ctx'), false, '真 guest 缺目录不是 no-ctx')
  } finally { app.close() }
})

test('S4-2 内核 audienceOfArgs(null)=主人侧兼容不变（直调 runAction 仍不过滤）', () => {
  const dbPath = join(tmp, 'kernel-null.db')
  const { db, close } = openDb(dbPath)
  try {
    seed(db)
    const res = runAction(db, 'list', {}, new BudgetTracker(DEFAULTS.budget))
    assert.equal(res.ok, true)
    assert.match(res.text, /主人私下问的环带参数/)
    assert.match(res.text, /本群模型回的星图答复/, '无 audience 的内核直调仍按主人侧兼容，不做过滤')
  } finally {
    close()
  }
})
