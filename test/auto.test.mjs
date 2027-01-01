/**
 * auto-collect 单测：分源开关出厂与本体一致（全开）、压缩落定触发、静止兜底筛选、busy 重入闸、dispose 关停。
 */

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { resolveConfig } from '../lib/store/config.js'
import { registerAutoCollect, defaultKnownIds } from '../lib/store/hinge/auto-collect.js'
import { DatabaseSync } from 'node:sqlite'

function fakeCtx() {
  const handlers = {}
  return {
    handlers,
    registerSessionEvent(cb) {
      handlers['session/event'] = cb
      return { ok: true, off: () => { handlers['session/event'] = null } }
    },
  }
}

const basePaths = { dshHome: 'x' }
const baseStore = { db: {} }

function makeDeps(overrides = {}) {
  const calls = []
  const collect = async (args) => { calls.push(args) }
  const deps = {
    paths: basePaths,
    store: baseStore,
    collect,
    knownIds: () => new Set(overrides.known ?? []),
    listFiles: async () => overrides.files ?? [],
    log: () => {},
  }
  return { calls, deps }
}

test('默认配置：三条触发源与本体一致（全开），阈值取本体值', () => {
  const ac = resolveConfig({}).autoCollect
  assert.equal(ac.onCompaction, true)
  assert.equal(ac.onTurnEnd, true)
  assert.equal(ac.onIdleScan, true)
  assert.equal(ac.eventTriggerSeconds, 180)
  assert.equal(ac.idleHours, 1)
  assert.equal(ac.batchSize, 5)
})

test('配置覆盖：字符串 true 归一为布尔，缺项回退默认', () => {
  const ac = resolveConfig({ autoCollect: { onCompaction: 'false', onIdleScan: 'true', idleHours: 3 } }).autoCollect
  assert.equal(ac.onCompaction, false)
  assert.equal(ac.onTurnEnd, true)
  assert.equal(ac.onIdleScan, true)
  assert.equal(ac.idleHours, 3)
})

test('三关：不挂事件监听，dispose 安全', () => {
  const ctx = fakeCtx()
  const { calls, deps } = makeDeps()
  const cfg = { ...resolveConfig({}).autoCollect, onCompaction: false, onTurnEnd: false, onIdleScan: false }
  const hook = registerAutoCollect(ctx, { ...deps, cfg })
  assert.equal(ctx.handlers['session/event'], undefined)
  hook.dispose()
  assert.equal(calls.length, 0)
})

test('压缩落定：end 无 error 单补该会话；带 error / 非 end 不触发', async () => {
  const ctx = fakeCtx()
  const { calls, deps } = makeDeps()
  const cfg = { ...resolveConfig({}).autoCollect, onCompaction: true }
  const hook = registerAutoCollect(ctx, { ...deps, cfg })

  const cb = ctx.handlers['session/event']
  assert.equal(typeof cb, 'function')

  cb({ header: { id: 's-ok' } }, { type: 'compaction/end' })
  cb({ header: { id: 's-err' } }, { type: 'compaction/end', data: { error: 'boom' } })
  cb({ header: { id: 's-msg' } }, { type: 'user/message' })
  await Promise.resolve()

  assert.deepEqual(calls.map((c) => c.session), ['s-ok'])
  hook.dispose()
})

test('busy 重入闸：同一会话并发重投只采一次', async () => {
  const ctx = fakeCtx()
  const calls = []
  let release
  const collect = (args) => {
    calls.push(args)
    return new Promise((r) => { release = r })
  }
  const cfg = { ...resolveConfig({}).autoCollect, onCompaction: true }
  const hook = registerAutoCollect(ctx, {
    paths: basePaths, store: baseStore, collect,
    knownIds: () => new Set(), listFiles: async () => [], log: () => {}, cfg,
  })
  const cb = ctx.handlers['session/event']

  cb({ header: { id: 's1' } }, { type: 'compaction/end' })
  cb({ header: { id: 's1' } }, { type: 'compaction/end' })
  await Promise.resolve()
  assert.equal(calls.length, 1)

  release()
  await Promise.resolve()
  hook.dispose()
})

test('静止兜底：只采未归档且静止超阈值的会话；known / 新近跳过', async () => {
  const now = Date.now()
  const files = [
    { id: 'old-idle', mtimeMs: now - 2 * 3600 * 1000 },
    { id: 'known-s', mtimeMs: now - 2 * 3600 * 1000 },
    { id: 'fresh', mtimeMs: now },
  ]
  const { calls, deps } = makeDeps({ files, known: ['known-s'] })
  const cfg = { ...resolveConfig({}).autoCollect, onIdleScan: true, idleHours: 1 }
  const hook = registerAutoCollect({ registerSessionEvent() { return { ok: true, off: () => {} } } }, { ...deps, cfg })

  await hook.tick()
  await Promise.resolve()

  assert.deepEqual(calls.map((c) => c.session), ['old-idle'])
  hook.dispose()
})

test('未采告警：有帧说"比库新"，整份没采说"流水静了多久"（不拿 lastTs=0 去减）', async () => {
  // 时间锚点：宿主流水末次写入固定落在「今天 00:10」。
  // 直接用 now-10min 的话，00:00–01:00 之间跑测试会落回昨天，被判成 idle 档、告警不响（跨零点脆）。
  const now = Date.now()
  const startOfToday = new Date(now)
  startOfToday.setHours(0, 0, 0, 0)
  const hostTs = startOfToday.getTime() + 10 * 60 * 1000
  const db = new DatabaseSync(':memory:')
  db.exec('CREATE TABLE entries (sessionId TEXT, ts INTEGER)')
  db.prepare('INSERT INTO entries(sessionId, ts) VALUES(?,?)').run('s-lag', hostTs - 4.8 * 3600 * 1000)
  const files = [
    { id: 's-lag', size: 100, mtimeMs: hostTs },
    { id: 's-never', size: 50, mtimeMs: now - 30 * 3600 * 1000 },
  ]
  const logs = []
  const cfg = { ...resolveConfig({}).autoCollect, onIdleScan: true, idleHours: 1 }
  const hook = registerAutoCollect({}, {
    paths: basePaths,
    cfg,
    store: { db },
    collect: async () => ({}),
    listFiles: async () => files,
    knownIds: () => new Map(),
    log: (level, msg) => logs.push(String(msg)),
  })

  await hook.tick()
  await Promise.resolve()
  const lag = logs.find((m) => m.includes('s-lag'))
  const never = logs.find((m) => m.includes('s-never'))
  assert.ok(lag?.includes('比库新 4.8 h'), `有帧的应说比库新：${lag}`)
  assert.ok(never?.includes('整份没采'), `整份没采不能套"比库新"：${never}`)
  assert.ok(never?.includes('30.0 h'), `整份没采应量流水静置时长：${never}`)

  const before = logs.length
  await hook.tick()
  await Promise.resolve()
  assert.equal(logs.length, before, '同会话 1 小时内不重复吼')
  hook.dispose()
  db.close()
})

test('静止兜底：把 collect.scope 传给枚举，checkStale 才能按 cwd 前缀匹配（P1-B）', async () => {
  const now = Date.now()
  const startOfToday = new Date(now)
  startOfToday.setHours(0, 0, 0, 0)
  const hostTs = startOfToday.getTime() + 10 * 60 * 1000
  const db = new DatabaseSync(':memory:')
  db.exec('CREATE TABLE entries (sessionId TEXT, ts INTEGER)')
  db.prepare('INSERT INTO entries(sessionId, ts) VALUES(?,?)').run('s-lag', hostTs - 4.8 * 3600 * 1000)
  const seen = []
  const files = [{ id: 's-lag', cwd: 'c:/work', size: 100, mtimeMs: hostTs }]
  const logs = []
  const cfg = { ...resolveConfig({}).autoCollect, onIdleScan: true, idleHours: 1 }
  const hook = registerAutoCollect({ registerSessionEvent() { return { ok: true, off: () => {} } } }, {
    paths: basePaths,
    cfg,
    store: { db },
    collect: async () => ({}),
    scope: ['c:/work'],
    listFiles: async (_home, opts) => { seen.push(opts); return files },
    knownIds: () => new Map(),
    log: (level, msg) => logs.push(String(msg)),
  })

  await hook.tick()
  await Promise.resolve()
  assert.deepEqual(seen[0], { allowedCwdPrefixes: ['c:/work'] })
  assert.ok(logs.some((m) => m.includes('s-lag') && m.includes('未采告警')), `scope 内真 stale 应报警：${logs}`)
  hook.dispose()
  db.close()
})

test('dispose 后：事件与轮询都不再触发', async () => {  const ctx = fakeCtx()
  const { calls, deps } = makeDeps()
  const cfg = { ...resolveConfig({}).autoCollect, onCompaction: true, onIdleScan: true }
  const hook = registerAutoCollect(ctx, { ...deps, cfg })
  hook.dispose()

  ctx.handlers['session/event']?.({ header: { id: 's1' } }, { type: 'compaction/end' })
  await hook.tick()
  await Promise.resolve()
  assert.equal(calls.length, 0)
})

test('静止兜底（增量指纹）：已采但文件变大的静止会话重采，指纹一致跳过', async () => {
  const now = Date.now()
  const files = [
    { id: 'grown', size: 200, mtimeMs: now - 2 * 3600 * 1000 },
    { id: 'same', size: 100, mtimeMs: now - 2 * 3600 * 1000 },
  ]
  const calls = []
  const deps = {
    paths: basePaths,
    store: baseStore,
    collect: async (args) => calls.push(args),
    knownIds: () => new Map([['grown', 120], ['same', 100]]),
    listFiles: async () => files,
    log: () => {},
  }
  const cfg = { ...resolveConfig({}).autoCollect, onIdleScan: true, idleHours: 1 }
  const hook = registerAutoCollect({ registerSessionEvent() { return { ok: true, off: () => {} } } }, { ...deps, cfg })

  await hook.tick()
  await Promise.resolve()
  assert.deepEqual(calls.map((c) => c.session), ['grown'])
  hook.dispose()
})

function batchDb() {
  const db = new DatabaseSync(':memory:')
  db.exec(`CREATE TABLE ingest_batches (
    batchId TEXT PRIMARY KEY, sessionId TEXT, compactionId TEXT, seqRange TEXT,
    status TEXT, reason TEXT, size INTEGER, lineCount INTEGER, createdAt INTEGER, updatedAt INTEGER
  )`)
  return db
}

test('指纹表：committed 有帧算采过；failed 只在冷却期内算采过；pending / 无帧不进', () => {
  const db = batchDb()
  db.exec('CREATE TABLE frames (batchId TEXT)')
  const now = Date.now()
  const ins = db.prepare(`INSERT INTO ingest_batches
    (batchId, sessionId, status, size, createdAt, updatedAt) VALUES (?,?,?,?,?,?)`)
  ins.run('b1', 's-ok', 'committed', 100, now - 3000, now - 3000)
  ins.run('b2', 's-fail', 'failed', 405, now - 2000, now - 2000)
  ins.run('b3', 's-old', 'committed', 80, now - 5000, now - 5000)
  ins.run('b4', 's-old', 'failed', 90, now - 1000, now - 1000)
  ins.run('b5', 's-pending', 'pending', 50, now - 1000, now - 1000)
  ins.run('b6', 's-stale-fail', 'failed', 70, now - 3 * 3600 * 1000, now - 3 * 3600 * 1000)
  ins.run('b7', 's-empty-commit', 'committed', 60, now - 1000, now - 1000)
  db.prepare("INSERT INTO frames (batchId) VALUES ('b1')").run()

  const m = defaultKnownIds(db)
  assert.equal(m.get('s-ok'), 100)
  // 冷却期内的失败仍算采过（不每轮空转）
  assert.equal(m.get('s-fail'), 405)
  // committed 但没有任何帧：不算采过，要重试
  assert.equal(m.has('s-empty-commit'), false)
  // 失败超过冷却期：放出来重试
  assert.equal(m.has('s-stale-fail'), false)
  // 这里的 b3 没有帧（committed 但没入库东西），失败批次仍在冷却期内 → 按失败算
  assert.equal(m.get('s-old'), 90)
  assert.equal(m.has('s-pending'), false)
  db.close()
})

test('指纹表可调冷却：把冷却设为 0，失败立刻可重试', () => {
  const db = batchDb()
  db.exec('CREATE TABLE frames (batchId TEXT)')
  const now = Date.now()
  db.prepare(`INSERT INTO ingest_batches
    (batchId, sessionId, status, size, createdAt, updatedAt) VALUES (?,?,?,?,?,?)`)
    .run('b1', 's-fail', 'failed', 10, now - 1000, now - 1000)
  assert.equal(defaultKnownIds(db, { retryFailedAfterMs: 0, now }).has('s-fail'), false)
  db.close()
})

test('T-147：终态失败（无有效条目）不看冷却，不再被无限重试；文件长大才解封', () => {
  const db = batchDb()
  db.exec('CREATE TABLE frames (batchId TEXT)')
  const now = Date.now()
  const ins = db.prepare(`INSERT INTO ingest_batches
    (batchId, sessionId, status, size, reason, createdAt, updatedAt) VALUES (?,?,?,?,?,?,?)`)
  // 空会话：12 天前就判"无有效条目"，冷却早已过期
  ins.run('b1', 's-empty', 'failed', 405, '批次无有效条目，判半成品作废', now - 12 * 86400000, now - 12 * 86400000)
  // 瞬时失败：同样过期，必须放出来重试
  ins.run('b2', 's-flaky', 'failed', 900, '文件被占用', now - 12 * 86400000, now - 12 * 86400000)
  const m = defaultKnownIds(db, { now })
  assert.equal(m.get('s-empty'), 405, '空会话仍按已采算，不再排队')
  assert.equal(m.has('s-flaky'), false, '瞬时失败照旧按冷却放出来')

  // 文件长大 → 指纹变了，主体按 size 比对，自然重采
  ins.run('b3', 's-empty', 'failed', 900, '批次无有效条目，判半成品作废', now - 1000, now - 1000)
  assert.equal(defaultKnownIds(db, { now }).get('s-empty'), 900)
  db.close()
})

test('P1-4：同会话已有 committed 有帧批次时，更晚的失败批次不许盖掉它的指纹', () => {
  const db = batchDb()
  db.exec('CREATE TABLE frames (batchId TEXT)')
  const now = Date.now()
  const ins = db.prepare(`INSERT INTO ingest_batches
    (batchId, sessionId, status, size, reason, createdAt, updatedAt) VALUES (?,?,?,?,?,?,?)`)
  // 先正常采过 900 字节（有帧），后来又跑了一次判"无有效条目"（405 字节，更晚）
  ins.run('b1', 's-mixed', 'committed', 900, '', now - 5000, now - 5000)
  ins.run('b2', 's-mixed', 'failed', 405, '批次无有效条目，判半成品作废', now - 1000, now - 1000)
  db.prepare("INSERT INTO frames (batchId) VALUES ('b1')").run()
  assert.equal(
    defaultKnownIds(db, { now }).get('s-mixed'),
    900,
    'committed 指纹不能被失败批次盖成 405（否则文件一长大就判没采过、每轮重采）',
  )

  // 同一会话再来一条非终态失败，结论相同（有 committed 有帧就不看失败）
  ins.run('b3', 's-mixed', 'failed', 410, '文件被占用', now - 500, now - 500)
  assert.equal(defaultKnownIds(db, { now }).get('s-mixed'), 900)
  db.close()
})

test('N3 自动采集：把 collect 汇总打出来；索引未跟上/失败走 warn，成功走 info', async () => {
  const ctx = fakeCtx()
  const logs = []
  const results = [
    { ok: true, text: '采集进度：1/1\n帧 1 · 正文条目 2', totals: { indexFailed: 0 } },
    { ok: true, text: '采集进度：1/1\n索引未跟上 1 份（inject-index-fail）', totals: { indexFailed: 1 } },
    { ok: false, note: '会话 s-bad 不在采集范围' },
  ]
  let mode = 0
  const collect = async () => results[mode++]
  const cfg = { ...resolveConfig({}).autoCollect, onCompaction: true }
  const hook = registerAutoCollect(ctx, {
    paths: basePaths,
    store: baseStore,
    collect,
    knownIds: () => new Set(),
    listFiles: async () => [],
    log: (level, msg) => logs.push({ level, msg: String(msg) }),
    cfg,
  })
  const cb = ctx.handlers['session/event']
  cb({ header: { id: 's-ok' } }, { type: 'compaction/end' })
  cb({ header: { id: 's-idx' } }, { type: 'compaction/end' })
  cb({ header: { id: 's-bad' } }, { type: 'compaction/end' })
  await new Promise((r) => setImmediate(r))

  const okLine = logs.find((l) => l.msg.includes('自动采集 s-ok'))
  assert.equal(okLine?.level, 'info')
  assert.match(okLine.msg, /采集进度：1\/1 · 帧 1 · 正文条目 2/)

  const idxLine = logs.find((l) => l.msg.includes('自动采集 s-idx'))
  assert.equal(idxLine?.level, 'warn', '索引未跟上要显眼，不能埋进 info')
  assert.match(idxLine.msg, /索引未跟上 1 份/)

  const badLine = logs.find((l) => l.msg.includes('自动采集 s-bad'))
  assert.equal(badLine?.level, 'warn')
  assert.match(badLine.msg, /不在采集范围/)
  hook.dispose()
})
