import '../support/hub-store.mjs'
/**
 * 第五轮审阅回归（隔离 worktree，全部用 mkdtemp 临时库）：
 * R4-16 显式开诊断也只主人侧写；R4-17 访客短号只认可见会话；
 * R4-18 访客空态与 sessions 路径脱敏；R4-12/R4-13 花园提醒授权与 scope 隔离。
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { openDb } from '../lib/store/raw/db/db.js'
import { parseSession } from '../lib/store/hinge/process/parse.js'
import { ingestSession } from '../lib/store/hinge/index.js'
import { buildAudience } from '../lib/hub/audience.js'
import { runAction } from '../lib/hub/actions.js'
import { BudgetTracker } from '../lib/hub/budget.js'
import { DEFAULTS, resolveConfig } from '../lib/store/config.js'
import { attachGarden, formatEntryLine, gardenRemindPath, stateFilePath } from '../lib/garden/index.js'
import { runSeamAction } from '../lib/seam/actions.js'

const TS = 1766700000000
const line = (o) => JSON.stringify(o)
function sessionText(id, cwd, userText, assistantText) {
  const rows = [line({ type: 'session', id, createdAt: TS, cwd, agentPreset: 'desktop', data: {} }),
    line({ type: 'turn/start', seq: 1, time: TS, data: { turn: 1 } })]
  if (userText) rows.push(line({ type: 'user/message', seq: 2, time: TS + 1000, data: { source: { kind: 'user' }, content: [{ type: 'text', text: userText }] } }))
  if (assistantText) rows.push(line({ type: 'assistant/message', seq: 3, time: TS + 2000, data: { turn: 1, message: { content: [{ type: 'text', text: assistantText }] } } }))
  return rows.join('\n')
}
function withDb(name, fn) {
  const dir = mkdtempSync(join(tmpdir(), name))
  const { db, close } = openDb(join(dir, 'frames.db'))
  try { return fn(db, dir) } finally { close(); rmSync(dir, { recursive: true, force: true }) }
}
const guest = (sid = 'qqb-g-100', cwd = 'C:/g') => buildAudience({ side: 'guest', world: 'group', sessionId: sid, cwd })
const owner = (cwd = 'C:/x') => buildAudience({ side: 'owner', world: 'private', cwd })
const bt = () => new BudgetTracker(DEFAULTS.budget)

test('R4-16：诊断默认关；显式开也只主人侧 find/read 写 recalls/usage_samples，访客有命中也不写', () => {
  withDb('xh-r416-', (db) => {
    ingestSession(db, parseSession(sessionText('session-owner-r416', 'C:/x', '星图环带坐标甲', '星图环带答复甲'), { id: 'session-owner-r416' }))
    ingestSession(db, parseSession(sessionText('qqb-g-100', 'C:/g', '星图环带群聊乙', '星图环带群答乙'), { id: 'qqb-g-100' }))
    const cnt = (t) => db.prepare('SELECT COUNT(*) AS n FROM ' + t).get().n
    const cfgDefault = resolveConfig({})
    assert.equal(cfgDefault.features.recallBoostEnabled, false)
    assert.equal(cfgDefault.features.usageLogEnabled, false)
    const ownerAud = owner('C:/x')
    const guestAud = guest('qqb-g-100', 'C:/g')

    const d0 = runAction(db, 'find', { query: '星图环带', cwd: 'C:/x', __audience: ownerAud }, bt(), cfgDefault)
    assert.equal(d0.ok, true); assert.ok(d0.hits.length > 0)
    assert.equal(cnt('recalls'), 0); assert.equal(cnt('usage_samples'), 0)

    const cfgOn = resolveConfig({ features: { recallBoostEnabled: true, usageLogEnabled: true } })
    const gf = runAction(db, 'find', { query: '星图环带', cwd: 'C:/g', __audience: guestAud }, bt(), cfgOn)
    assert.equal(gf.ok, true); assert.ok(gf.hits.length > 0, '访客必须真有命中，才能证明不是空跑而不写')
    assert.equal(cnt('recalls'), 0, '显式开 recallBoost 时访客也不写 recalls')
    assert.equal(cnt('usage_samples'), 0, '显式开 usageLog 时访客 find 也不写 usage_samples')
    const gr = runAction(db, 'read', { entry: gf.hits[0].entryId, cwd: 'C:/g', __audience: guestAud }, bt(), cfgOn)
    assert.equal(gr.ok, true)
    assert.equal(cnt('recalls'), 0); assert.equal(cnt('usage_samples'), 0, '访客 read 也不写 open_rank 样本')

    const of = runAction(db, 'find', { query: '星图环带', cwd: 'C:/x', __audience: ownerAud }, bt(), cfgOn)
    assert.equal(of.ok, true); assert.ok(of.hits.length > 0)
    assert.ok(cnt('recalls') > 0, '主人侧显式开时仍写 recalls')
    assert.ok(cnt('usage_samples') > 0, '主人侧显式开时仍写 usage_samples')
    const or = runAction(db, 'read', { entry: of.hits[0].entryId, cwd: 'C:/x', __audience: ownerAud }, bt(), cfgOn)
    assert.equal(or.ok, true)
    const latest = db.prepare('SELECT open_rank, adopted FROM usage_samples ORDER BY id DESC LIMIT 1').get()
    assert.equal(Number(latest.open_rank), 1)
    assert.equal(Number(latest.adopted), 1)
  })
})

test('R4-17：访客短号只在可见范围解析（隐藏前缀=不存在同句，隐藏同前缀不挡可见），主人照常', () => {
  withDb('xh-r417-', (db) => {
    ingestSession(db, parseSession(sessionText('qqb-g-100', 'C:/g', '群聊可见星图环带', '群聊答话星图环带'), { id: 'qqb-g-100' }))
    ingestSession(db, parseSession(sessionText('qqb-g-1000-secret', 'C:/x', '同前缀隐藏主人星图环带', '隐藏答话'), { id: 'qqb-g-1000-secret' }))
    ingestSession(db, parseSession(sessionText('hidden-secret-77', 'C:/x', '主人秘密原话星图环带', '主人答话'), { id: 'hidden-secret-77' }))
    const hiddenRow = db.prepare("SELECT seq FROM entries WHERE sessionId = 'hidden-secret-77' AND role = 'inbound'").get()
    assert.ok(hiddenRow)
    const ga = guest('qqb-g-100', 'C:/g')
    const oa = owner('C:/x')
    const act = (action, args = {}, audience = ga, cwd = 'C:/g') =>
      runAction(db, action, { cwd, __audience: audience, ...args }, bt())

    // qqb-g-10 同时匹配可见的 qqb-g-100 和隐藏的 qqb-g-1000-secret；访客只可在可见范围里消歧 → 应解析到 qqb-g-100。
    const vis = act('find', { query: '群聊可见星图环带', session: 'qqb-g-10' })
    assert.equal(vis.ok, true)
    assert.ok(vis.hits.length > 0)
    assert.ok(vis.hits.every((h) => h.sessionId === 'qqb-g-100'))
    assert.doesNotMatch(String(vis.note ?? ''), /没有唯一匹配/)

    const shapes = [
      ['find', { query: '主人秘密原话星图环带' }],
      ['quote', { query: '主人秘密原话' }],
      ['read', { entry: String(hiddenRow.seq) }],
      ['state', { entry: String(hiddenRow.seq) }],
    ]
    for (const [action, args] of shapes) {
      const hidden = act(action, { ...args, session: 'hidden-secret' })
      const missing = act(action, { ...args, session: 'no-such-zz' })
      assert.equal(hidden.ok, false, action + ' 隐藏短号不能被访客解析')
      assert.equal(missing.ok, false, action)
      assert.equal(
        String(hidden.note).replaceAll('hidden-secret', 'no-such-zz'),
        String(missing.note),
        action + ' 隐藏前缀与不存在短号必须说同一句（只差回显的入参）',
      )
    }

    // 主人侧解析照常：隐藏会话短号仍可解析并读到原文/状态。
    const of = act('find', { query: '主人秘密原话星图环带', session: 'hidden-secret' }, oa, 'C:/x')
    assert.equal(of.ok, true); assert.ok(of.hits.length > 0)
    assert.ok(of.hits.some((h) => h.sessionId === 'hidden-secret-77'))
    const oq = act('quote', { query: '主人秘密原话', session: 'hidden-secret' }, oa, 'C:/x')
    assert.equal(oq.ok, true); assert.ok(oq.hits.length > 0)
    const orr = act('read', { entry: String(hiddenRow.seq), session: 'hidden-secret' }, oa, 'C:/x')
    assert.equal(orr.ok, true)
    const ost = act('state', { entry: String(hiddenRow.seq), session: 'hidden-secret' }, oa, 'C:/x')
    assert.equal(ost.ok, true)
  })
})

const GUEST_EMPTY = '这一圈没有对你可见的记忆。'
const GUEST_SESSIONS_EMPTY = '这一圈没有对你可见的会话。'

test('R4-18：访客 list 翻页越界 / 全隐藏 / 真空库同一句空态；state 无 entry 也同句', () => {
  withDb('xh-r418-list-', (db) => {
    const gCwd = 'C:/g/群工作区/机密目录'
    ingestSession(db, parseSession(sessionText('qqb-g-100', gCwd, '群友问星图环带', '群聊答话'), { id: 'qqb-g-100' }))
    const g = guest('qqb-g-100', gCwd)
    const whole = runAction(db, 'list', { cwd: gCwd, __audience: g }, bt())
    assert.equal(whole.ok, true); assert.match(whole.text, /群友问星图环带/)
    const overflow = runAction(db, 'list', { cwd: gCwd, __audience: g, offset: 50 }, bt())
    assert.equal(overflow.ok, true)
    assert.equal(overflow.text, GUEST_EMPTY, '有可见条但翻页越界，与全隐藏/空库同一句')
    assert.doesNotMatch(overflow.text, /归档进来的旧记忆/)
    const st = runAction(db, 'state', { cwd: gCwd, __audience: g }, bt())
    assert.equal(st.ok, true)
    assert.equal(st.text, GUEST_EMPTY)
  })
  withDb('xh-r418-allhidden-', (db) => {
    ingestSession(db, parseSession(sessionText('session-private', 'C:/x', '主人秘密原话', '主人答话'), { id: 'session-private' }))
    const g = guest('qqb-g-100', 'C:/g')
    assert.equal(runAction(db, 'list', { cwd: 'C:/g', __audience: g }, bt()).text, GUEST_EMPTY)
    assert.equal(runAction(db, 'state', { cwd: 'C:/g', __audience: g }, bt()).text, GUEST_EMPTY)
  })
  withDb('xh-r418-empty-', (db) => {
    const g = guest('qqb-g-100', 'C:/g')
    assert.equal(runAction(db, 'list', { cwd: 'C:/g', __audience: g }, bt()).text, GUEST_EMPTY)
    assert.equal(runAction(db, 'state', { cwd: 'C:/g', __audience: g }, bt()).text, GUEST_EMPTY)
  })
})

test('R4-18：访客 sessions 不显示群工作区路径末两段；翻页越界/全隐藏/空库同一空态；主人仍带路径', () => {
  withDb('xh-r418-sessions-', (db) => {
    const gCwd = 'C:/g/群工作区/机密目录'
    ingestSession(db, parseSession(sessionText('qqb-g-100', gCwd, '群友问星图环带', '群聊答话'), { id: 'qqb-g-100' }))
    const g = guest('qqb-g-100', gCwd)
    const s = runAction(db, 'sessions', { cwd: gCwd, __audience: g }, bt())
    assert.equal(s.ok, true); assert.equal(s.hits, 1)
    assert.match(s.text, /qqb-g-100/)
    assert.match(s.text, /群友问星图环带/)
    for (const piece of ['群工作区', '机密目录', 'C:/g', 'c:/g']) assert.equal(s.text.includes(piece), false, 'guest 行不得含路径段：' + piece)
    const overflow = runAction(db, 'sessions', { cwd: gCwd, __audience: g, offset: 50 }, bt())
    assert.equal(overflow.ok, true)
    assert.equal(overflow.text, GUEST_SESSIONS_EMPTY)
    assert.doesNotMatch(overflow.text, /共 \d+ 个会话|还没有可翻/)
    const o = runAction(db, 'sessions', { cwd: gCwd, __audience: owner(gCwd) }, bt())
    assert.match(o.text, /群工作区\/机密目录/, '主人侧 cwdLabel 保留')
  })
  withDb('xh-r418-sess-hidden-', (db) => {
    ingestSession(db, parseSession(sessionText('session-private', 'C:/x', '主人秘密原话', '主人答话'), { id: 'session-private' }))
    assert.equal(runAction(db, 'sessions', { cwd: 'C:/g', __audience: guest('qqb-g-100', 'C:/g') }, bt()).text, GUEST_SESSIONS_EMPTY)
  })
  withDb('xh-r418-sess-empty-', (db) => {
    assert.equal(runAction(db, 'sessions', { cwd: 'C:/g', __audience: guest('qqb-g-100', 'C:/g') }, bt()).text, GUEST_SESSIONS_EMPTY)
  })
})

test('R4-12/R4-13：花园提醒只给花园授权房间；seamAllow 群不自动授权，授权群不占主人当日标记，brief 不再附带', () => {
  const root = mkdtempSync(join(tmpdir(), 'xh-r412-'))
  try {
    const echoDir = join(root, '示例房甲')
    const neighborDir = join(root, '隔壁')
    mkdirSync(echoDir, { recursive: true }); mkdirSync(neighborDir, { recursive: true })
    const boardPath = join(root, 'garden', '留言板.md')
    mkdirSync(dirname(boardPath), { recursive: true })
    const seedLines = []
    for (let i = 1; i <= 4; i += 1) seedLines.push(formatEntryLine({ no: i, time: '2026-12-26 09:40', name: '隔壁', text: '第' + i + '条留言' }))
    writeFileSync(boardPath, seedLines.join('\n') + '\n', 'utf8')
    const echoState = stateFilePath(boardPath, '示例房甲')
    mkdirSync(dirname(echoState), { recursive: true })
    writeFileSync(echoState, '1\n', 'utf8')

    const dbPath = join(root, 'frames.db')
    const store = openDb(dbPath)
    try {
      ingestSession(store.db, parseSession(sessionText('session-owner-r412', echoDir, '主人私聊里问星图环带', '主人答应话'), { id: 'session-owner-r412' }))
      ingestSession(store.db, parseSession(sessionText('qqb-g-123456789', echoDir, '示例房甲群里问星图环带', '群里答话'), { id: 'qqb-g-123456789' }))
      ingestSession(store.db, parseSession(sessionText('qqb-g-222222', neighborDir, '隔壁群里问星图环带', '隔壁答话'), { id: 'qqb-g-222222' }))
    } finally { store.close() }

    const rooms = [
      { name: '示例房甲', cwd: echoDir, ledger: join(echoDir, '流水账.md') },
      { name: '隔壁', cwd: neighborDir, ledger: join(neighborDir, '流水账.md') },
    ]
    const seam = { enabled: true, rooms, seamAllow: ['123456789', '222222'] }
    const config = { rooms, garden: { path: boardPath }, seam: { seamAllow: ['123456789', '222222'] } }
    const handle = attachGarden({
      getConfig: () => config,
      paths: { db: dbPath, timeZone: '' },
      now: () => new Date(2026, 11, 26, 9, 0),
    })
    const worlds = {
      'session-owner-r412': { ok: true, world: 'private' },
      'qqb-g-123456789': { ok: true, world: 'group', channel: 'qq-group:123456789' },
      'qqb-g-222222': { ok: true, world: 'group', channel: 'qq-group:222222' },
    }
    const adapter = {
      sessionWorld: (sid) => worlds[sid] ?? null,
      lastWrite: () => ({ ok: true, date: '2026-12-20' }),
    }
    const execFor = (sid, cwd) => ({ agent: { session: { header: { id: sid, cwd } } } })
    const probeFor = (sid, cwd, today = '2026-12-26') => handle.probeReminder({ sessionId: sid, cwd, today })
    const ownerMark = gardenRemindPath(boardPath, '示例房甲')
    const echoGroupMark = gardenRemindPath(boardPath, '示例房甲', 'group-qqb-g-123456789')

    // 判不明（缺 sessionId / 无房间）不得消费任何提醒。
    assert.equal(probeFor('', echoDir), null)
    assert.equal(probeFor('session-owner-r412', join(root, '不存在的屋')), null)
    assert.equal(existsSync(ownerMark), false)

    // 隔壁群在 seamAllow 里，但花园只授权「示例房甲」屋 → 探针不给，也无标记/计数。
    assert.equal(probeFor('qqb-g-222222', neighborDir), null, 'seamAllow 不等于花园授权')
    assert.equal(existsSync(ownerMark), false)

    // 示例房甲授权群：能拿提醒，但写在自己的 scope，绝不占主人的当日标记；探针本身不写。
    const groupProbe = probeFor('qqb-g-123456789', echoDir)
    assert.equal(groupProbe?.text, '花园有 3 条新的。')
    assert.equal(existsSync(ownerMark), false, '授权群探针/提交都不占主人标记')
    assert.equal(existsSync(echoGroupMark), false, '探针只读，不写标记')
    assert.equal(handle.commitReminder(groupProbe), true)
    assert.deepEqual(JSON.parse(readFileSync(echoGroupMark, 'utf8')), { boardMax: 4, date: '2026-12-26' })

    // 主人私聊随后仍能得到当天的提醒；并写 owner 自己的标记。
    const ownerProbe = probeFor('session-owner-r412', echoDir)
    assert.equal(ownerProbe?.text, '花园有 3 条新的。')
    assert.equal(handle.commitReminder(ownerProbe), true)
    assert.deepEqual(JSON.parse(readFileSync(ownerMark, 'utf8')), { boardMax: 4, date: '2026-12-26' })

    // 各 scope 各自一天一次：授权群已念过不再给，主人也刚念过不再给。
    assert.equal(probeFor('qqb-g-123456789', echoDir), null)
    assert.equal(probeFor('session-owner-r412', echoDir), null)

    // 观隙 brief 是独立工具路径：不再附花园提醒（不再存在 brief 与主动投递两路并存）。
    const briefOut = runSeamAction({ action: 'brief', seam, adapter, exec: execFor('session-owner-r412', echoDir), today: '2026-12-26' })
    assert.equal(briefOut.ok, true)
    assert.equal(/花园|条新的/.test(String(briefOut.note)), false)
  } finally { rmSync(root, { recursive: true, force: true }) }
})
