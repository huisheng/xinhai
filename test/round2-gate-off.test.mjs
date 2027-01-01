import '../support/hub-store.mjs'
/** 第二轮审阅 F-14：audienceGateEnabled=false 时，已识别的群聊/访客仍直接拒绝。 */
import { test, before, after } from 'node:test'
import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { apply } from '../lib/zhongshu/index.js'
import { openDb } from '../lib/store/raw/db/db.js'
import { parseSession } from '../lib/store/hinge/process/parse.js'
import { ingestSession } from '../lib/store/hinge/index.js'
import { ALL_FEATURES_ON, DEFAULTS } from '../lib/store/config.js'
import { SIDE } from '../lib/hub/audience.js'

let tmp, prevDsh
before(() => {
  tmp = mkdtempSync(join(tmpdir(), 'xinhai-r2-gateoff-'))
  prevDsh = process.env.DSH_HOME
  process.env.DSH_HOME = join(tmp, 'env-dsh')
})
after(() => {
  if (prevDsh === undefined) delete process.env.DSH_HOME; else process.env.DSH_HOME = prevDsh
  rmSync(tmp, { recursive: true, force: true })
})
const TS = 1733452800000
const line = (o) => JSON.stringify(o)
function session(id, user, assistant, privateChat = false) {
  return parseSession([
    line({ type: 'session', id, createdAt: TS, cwd: privateChat ? 'C:/p' : 'C:/g', agentPreset: 'desktop', data: {} }),
    line({ type: 'turn/start', seq: 1, time: TS, data: { turn: 1 } }),
    line({ type: 'user/message', seq: 2, time: TS + 1000, data: { source: { kind: 'user' }, content: [{ type: 'text', text: user }] } }),
    line({ type: 'assistant/message', seq: 3, time: TS + 2000, data: { turn: 1, message: { content: [{ type: 'text', text: assistant }] } } }),
  ].join('\n'), { id })
}
let appN = 0
function appWith(gate) {
  const root = join(tmp, (gate ? 'on' : 'off') + '-' + (++appN))
  const dataDir = join(root, 'xinhai'), fishRoot = join(root, 'fish'), dshHome = join(tmp, 'dsh')
  mkdirSync(dataDir, { recursive: true }); mkdirSync(fishRoot, { recursive: true }); mkdirSync(dshHome, { recursive: true })
  const seeded = openDb(join(dataDir, 'frames.db'))
  try {
    ingestSession(seeded.db, session('session-private', 'PRIVATE_ONLY_私聊', '私聊答复', true))
    ingestSession(seeded.db, session('qqb-g-9001', 'GROUP_ONLY_群聊', '群回复'))
  } finally { seeded.close() }
  const registered = []
  const ctx = { logger: { warn() {}, info() {}, error() {} }, tools: { register(d) { registered.push(d) } } }
  const app = apply(ctx, { dataDir, fishRoot, dshHome, features: { ...ALL_FEATURES_ON, audienceGateEnabled: gate }, logging: { queryLogEnabled: true } })
  const def = registered.find((d) => d.name === 'xh_suliu')
  assert.ok(def)
  return { app, def, dbPath: join(dataDir, 'frames.db') }
}
const ownerExec = { agent: { session: { header: { id: 'session-private', cwd: 'C:/p', identity: 'owner', agentPreset: 'standard' } } } }
const guestExec = { agent: { session: { header: { id: 'qqb-g-9001', cwd: 'C:/g', agentPreset: 'standard' } } } }
const noDirGuestExec = { agent: { session: { header: { id: 'qqb-g-9001', agentPreset: 'standard' } } } }
function logCount(path) { const { db, close } = openDb(path); try { return db.prepare('SELECT COUNT(*) c FROM query_log').get().c } finally { close() } }

test('F14：受众门关闭且识别为群聊访客 → 直接拒绝，不读记忆、不写查询日志', async () => {
  const { app, def, dbPath } = appWith(false)
  try {
    for (const exec of [guestExec, noDirGuestExec]) {
      for (const args of [{ action: 'list' }, { action: 'find', query: 'PRIVATE_ONLY' }, { action: 'read', entry: 'session-private:1' }]) {
        const out = await def.execute(args, exec)
        assert.equal(out.ok, false)
        assert.equal(out.status, 'audience_denied')
        assert.ok(!String(out.text ?? '').includes('PRIVATE_ONLY'))
        assert.match(out.note, /群聊或访客|已拒绝/)
      }
    }
    assert.equal(logCount(dbPath), 0, '被拒的访客请求不应将查询原句写入日志')
    const owner = await def.execute({ action: 'list' }, ownerExec)
    assert.equal(owner.ok, true, '受众门关闭时真正的主人侧仍按旧兼容可用')
    assert.match(owner.text, /PRIVATE_ONLY_私聊/)
    assert.equal(logCount(dbPath), 1)
  } finally { app.close() }
})
test('F14：受众门关闭且无上下文 → 保持旧单机主人兼容；门开启时真访客仍只走正常游客门', async () => {
  const off = appWith(false)
  try {
    const out = await off.def.execute({ action: 'list' })
    assert.equal(out.ok, true)
    assert.match(out.text, /PRIVATE_ONLY_私聊/)
  } finally { off.app.close() }
})
test('对照：受众门开启时群访客不是被新守卫截断，而按既有可见矩阵只读本群可给部分', async () => {
  // appWith 每次分配独立目录，避免与前两项同目录种子/状态互相影响。
  const { app, def } = appWith(true)
  try {
    const out = await def.execute({ action: 'list' }, guestExec)
    assert.equal(out.ok, true)
    assert.match(out.text, /GROUP_ONLY_群聊/)
    assert.doesNotMatch(out.text, /PRIVATE_ONLY_私聊/)
  } finally { app.close() }
})

test('R4-15：受众门关闭时 audienceOf 探测抛错也必须 fail-closed 拒绝，绝不落主人兼容路径', async () => {
  const root = join(tmp, 'probe-throw-' + (++appN))
  const dataDir = join(root, 'xinhai'), fishRoot = join(root, 'fish'), dshHome = join(tmp, 'dsh')
  mkdirSync(dataDir, { recursive: true }); mkdirSync(fishRoot, { recursive: true }); mkdirSync(dshHome, { recursive: true })
  const seeded = openDb(join(dataDir, 'frames.db'))
  try {
    ingestSession(seeded.db, session('session-private', 'PRIVATE_ONLY_私聊', '私聊答复', true))
    ingestSession(seeded.db, session('qqb-g-9001', 'GROUP_ONLY_群聊', '群回复'))
  } finally { seeded.close() }
  // 用 Proxy 让 store.db 在需要时抛错：boot.ensureOpen 的 probe 先抛（会重开一次），
  // 随后 gate-off 分支里的 audienceOf(..., ready.db) 再抛；两步都必须不使请求落成 owner。
  const state = { failDb: false, opens: 0 }
  const openStore = (dbPath, options) => {
    state.opens += 1
    const real = openDb(dbPath, options)
    return new Proxy(real, {
      get(target, prop) {
        if (prop === 'db' && state.failDb) throw new Error('audience probe exploded')
        const value = Reflect.get(target, prop, target)
        return typeof value === 'function' ? value.bind(target) : value
      },
    })
  }
  const registered = []
  const ctx = { logger: { warn() {}, info() {}, error() {} }, tools: { register(d) { registered.push(d) } } }
  const app = apply(ctx, {
    dataDir, fishRoot, dshHome,
    features: { ...ALL_FEATURES_ON, audienceGateEnabled: false },
    logging: { queryLogEnabled: true },
    openStore,
  })
  try {
    const def = registered.find((d) => d.name === 'xh_suliu')
    assert.ok(def)
    assert.equal(logCount(join(dataDir, 'frames.db')), 0)
    state.failDb = true
    const denied = await def.execute({ action: 'list' }, ownerExec)
    assert.equal(denied.ok, false)
    assert.equal(denied.status, 'audience_denied')
    assert.match(denied.note, /受众判定失败|已拒绝/)
    assert.doesNotMatch(String(denied.text ?? ''), /PRIVATE_ONLY_私聊/)
    assert.equal(logCount(join(dataDir, 'frames.db')), 0, '探测抛错被拒的请求不写查询日志')
    assert.ok(state.opens >= 2, 'ensureOpen probe 抛错后重开，随后 audienceOf 的 ready.db 再抛')

    state.failDb = false
    const owner = await def.execute({ action: 'list' }, ownerExec)
    assert.equal(owner.ok, true, '抛错过后普通主人侧仍可用')
    assert.match(owner.text, /PRIVATE_ONLY_私聊/)
    assert.equal(logCount(join(dataDir, 'frames.db')), 1)
    const guest = await def.execute({ action: 'list' }, guestExec)
    assert.equal(guest.ok, false, '门关时群访客仍拒')
    assert.equal(guest.status, 'audience_denied')
    assert.equal(logCount(join(dataDir, 'frames.db')), 1)
  } finally { app.close() }
})
