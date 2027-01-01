import '../support/hub-store.mjs'
/**
 * diag-report.test.mjs —— 顺序 0「体检三账」：房间账 / 枝状态账 / 停摆账。
 *
 * 覆盖：
 *   - report.js 纯函数：房间/世界口径与受众/世界判定单源对齐；
 *   - 三张账的计算与渲染（顶层 rooms / 旧 seam.rooms 回退 / 未匹配 / 墓碑 / 世界 unknown）；
 *   - 枝状态账「—=无源」、query_log.find 聚合、索引降级如实（绝不把降级写成在跑）；
 *   - 停摆账阈值（进料 24h / 设 30d）、积压、派生缺口；
 *   - diag 集成：settings.json 只读回退、传参优先、旧行保留、只读、不泄 userId；
 *   - fish 入口：apply 传 rooms → adminAction(diag) 出房间账。
 */

import { test, before, after } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, mkdirSync, readFileSync, rmSync, utimesSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { apply } from '../lib/zhongshu/index.js'
import { openDb } from '../lib/store/raw/db/db.js'
import { parseSession } from '../lib/store/hinge/process/parse.js'
import { ingestSession } from '../lib/store/hinge/index.js'
import { runAction } from '../lib/hub/actions.js'
import { BudgetTracker } from '../lib/hub/budget.js'
import { DEFAULTS, ALL_FEATURES_ON, normalizeCwd, roomSourceOf, roomOfCwd } from '../lib/store/config.js'
import {
  DASH,
  FEED_STALL_MS,
  FIND_WINDOW_MS,
  SET_STALL_MS,
  parseRooms,
  normalizeChannel,
  channelWorldOf,
  buildRoomLedger,
  roomLedgerLines,
  buildBranchLedger,
  branchLedgerLines,
  buildStallLedger,
  stallLedgerLines,
  readDiagSettings,
  settingsPathFor,
} from '../lib/hub/report.js'

let tmp
let prevDshHome
let seq = 0

before(() => {
  tmp = mkdtempSync(join(tmpdir(), 'xinhai-diag-report-'))
  prevDshHome = process.env.DSH_HOME
  // 隔离 apply 的 settings 覆盖层目录（stateDirectory 读 DSH_HOME），不碰本机现役设置。
  process.env.DSH_HOME = join(tmp, 'env-dsh')
  mkdirSync(process.env.DSH_HOME, { recursive: true })
})

after(() => {
  if (prevDshHome === undefined) delete process.env.DSH_HOME
  else process.env.DSH_HOME = prevDshHome
  rmSync(tmp, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 })
})

const TS = 1733452800000
const DAY = 24 * 60 * 60 * 1000
const line = (obj) => JSON.stringify(obj)

function tempDb(name) {
  const dir = join(tmp, `${++seq}-${name}`)
  mkdirSync(dir, { recursive: true })
  const dbPath = join(dir, 'frames.db')
  const { db, close } = openDb(dbPath)
  return { db, close, dir, dbPath }
}

/** 与 context-cost.test.mjs 同形的会话：user + assistant 两条，共 2 entries / 1 frame。 */
function buildSession(id, userText, assistantText, cwd = 'C:/x') {
  const lines = [
    line({ type: 'session', id, createdAt: TS, cwd, agentPreset: 'desktop', data: {} }),
    line({ type: 'turn/start', seq: 1, time: TS, data: { turn: 1 } }),
    line({ type: 'user/message', seq: 2, time: TS + 1000, data: { source: { kind: 'user' }, content: [{ type: 'text', text: userText }] } }),
    line({ type: 'assistant/message', seq: 4, time: TS + 2000, data: { turn: 1, message: { content: [{ type: 'text', text: assistantText }] } } }),
  ]
  return parseSession(lines.join('\n'), { id })
}

function seedSession(db, id, cwd = 'C:/x', userText = '星图环带分内外两层怎么区分', assistantText = '内环偏冷色，外环偏暖色，中间有尘埃带。') {
  ingestSession(db, buildSession(id, userText, assistantText, cwd))
}

const putMeta = (db, key, value) => {
  // 阶段 5（T-167）：索引口径键（index.* / indexedThrough）住 index.db 的 index_meta；其余（last_audit/last_meter…）仍住 main meta。
  const table = String(key).startsWith('index.') || key === 'indexedThrough' ? 'index_meta' : 'meta'
  db.prepare(`INSERT INTO ${table}(key, value) VALUES(?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value`).run(key, String(value))
}

function addFrame(db, row) {
  db.prepare(
    'INSERT INTO frames(frameId, sessionId, seq, ts, date, time, cwd, scene, channel, createdAt) VALUES(?,?,?,?,?,?,?,?,?,?)',
  ).run(row.id, row.session, row.seq ?? 1, row.ts ?? TS, '2026-12-01', '12:00', row.cwd ?? '', row.scene ?? null, row.channel ?? null, row.createdAt ?? TS)
}

function addEntry(db, row) {
  db.prepare(
    'INSERT INTO entries(entryId, frameId, sessionId, seq, role, sourceKind, text, textNorm, tombstone, textHash, createdAt) VALUES(?,?,?,?,?,?,?,?,?,?,?)',
  ).run(row.id, row.frameId ?? null, row.session ?? '', row.seq ?? 1, 'inbound', 'user', row.text ?? '正文', row.textNorm ?? '正文', row.tombstone ?? 0, row.id, row.createdAt ?? TS)
}

function mockCtx() {
  const registered = []
  return { logger: { warn() {}, info() {}, error() {} }, tools: { register(def) { registered.push(def) } }, _registered: registered }
}

// ── 纯 helper：房间 / 世界口径 ────────────────────────────────────────────────

test('房间/世界 helper 与 lib/seam、lib/hub 同口径', () => {
  assert.equal(normalizeCwd(' C:\\Users\\X\\隔壁\\ '), 'c:/users/x/隔壁')
  assert.equal(normalizeCwd('c:/'), 'c:')
  assert.equal(normalizeCwd('/'), '/')
  assert.equal(normalizeCwd(''), '')
  assert.equal(normalizeCwd('C:\\A\\\\B\\'), 'c:/a/b')

  const rooms = [
    { name: 'a', cwdKey: 'c:/x' },
    { name: 'b', cwdKey: 'c:/x/子' },
    { name: 'c', cwd: 'C:/X/子' },
  ]
  assert.equal(roomOfCwd('C:\\X\\子\\y', rooms).name, 'b', '最长前缀优先')
  assert.equal(roomOfCwd('c:/x/子路', rooms).name, 'a', '分段前缀：子路不是子目录')
  assert.equal(roomOfCwd('c:/xyz', rooms), null)
  assert.equal(roomOfCwd('', rooms), null)
  assert.equal(roomOfCwd('C:/X/子', { rooms }).name, 'b')

  const conflict = roomSourceOf({ rooms: [{ name: 't', cwd: 'C:/a' }], seam: { rooms: [{ name: 'l', cwd: 'C:/b' }] } })
  assert.equal(conflict.source, 'top')
  assert.equal(conflict.conflict, true)
  assert.equal(conflict.rooms[0].name, 't')
  assert.equal(roomSourceOf({ seam: { rooms: [{ name: 'l', cwd: 'C:/b' }] } }).source, 'legacy')
  assert.equal(roomSourceOf({ xinhai: { rooms: [{ name: 'n', cwd: 'C:/c' }] } }).rooms[0].name, 'n')
  assert.equal(roomSourceOf({ xinhai: { seam: { rooms: [{ name: 's', cwd: 'C:/d' }] } } }).source, 'legacy')
  assert.equal(roomSourceOf({}).source, 'none')

  const parsed = parseRooms({ rooms: [{ name: ' t ', cwd: 'C:\\a\\' }, { name: 'x' }, null, { cwd: 'C:/y' }, { name: '  ', cwd: 'C:/z' }] })
  assert.deepEqual(parsed.rooms, [{ name: 't', cwdKey: 'c:/a' }])
  assert.equal(parsed.configured, 5)
  assert.equal(parsed.invalid, 4)

  assert.equal(normalizeChannel('qqb-g-42'), 'qq-group:42')
  assert.equal(normalizeChannel('group:7'), 'qq-group:7')
  assert.equal(normalizeChannel('qq-private:9'), 'qq-private:9')
  assert.equal(normalizeChannel('private-8'), 'qq-private:8')
  assert.equal(normalizeChannel('奇怪'), '奇怪')
  assert.equal(normalizeChannel(''), '')
  assert.equal(channelWorldOf('qqb-p-3'), 'private')
  assert.equal(channelWorldOf('group:5'), 'group')
  assert.equal(channelWorldOf('奇怪'), 'unknown')
  assert.equal(channelWorldOf(''), 'unknown')
})

// ── 房间账 ───────────────────────────────────────────────────────────────────

test('房间账：顶层 rooms[] 归屋 / 世界 unknown / 墓碑 / 未匹配 / 孤儿', () => {
  const { db, close } = tempDb('room-ledger')
  try {
    addFrame(db, { id: 'f1', session: 's1', cwd: 'C:/Rooms/Echo/sub', channel: 'qq-group:100' })
    addFrame(db, { id: 'f2', session: 's2', cwd: 'C:/Rooms/Echo' }) // 无 channel/scene → 会话世界 unknown
    addFrame(db, { id: 'f3', session: 's3', cwd: 'C:/Rooms/Next/deep', scene: 'private' })
    addFrame(db, { id: 'f4', session: 's4', cwd: 'C:/Elsewhere' })
    addFrame(db, { id: 'f5', session: 's5', cwd: '' })
    addEntry(db, { id: 'e1', frameId: 'f1', session: 's1', seq: 1 })
    addEntry(db, { id: 'e2', frameId: 'f1', session: 's1', seq: 2, tombstone: 1 })
    addEntry(db, { id: 'e3', frameId: 'f2', session: 's2', seq: 1 })
    addEntry(db, { id: 'e4', frameId: 'f2', session: 's2', seq: 2 })
    addEntry(db, { id: 'e5', frameId: 'f3', session: 's3', seq: 1 })
    addEntry(db, { id: 'e6', frameId: 'f4', session: 's4', seq: 1 })
    addEntry(db, { id: 'e7', frameId: 'f5', session: 's5', seq: 1 })
    addEntry(db, { id: 'e8', frameId: 'no-such-frame', session: 's6', seq: 1 }) // 孤儿活条目
    addEntry(db, { id: 'e9', frameId: 'no-such-frame', session: 's6', seq: 2, tombstone: 1 }) // 孤儿墓碑不计

    const settings = {
      rooms: [
        { name: '示例房甲', cwd: 'C:\\Rooms\\Echo\\' },
        { name: '隔壁', cwd: 'C:/Rooms/Next' },
        { name: '缺 cwd' },
        { name: '   ', cwd: 'C:/Rooms/X' },
      ],
    }
    const ledger = buildRoomLedger(db, settings)
    assert.equal(ledger.source, 'top')
    assert.equal(ledger.invalid, 2)
    assert.equal(ledger.error, '')
    assert.deepEqual(ledger.rooms, [
      { name: '示例房甲', cwdKey: 'c:/rooms/echo', sessions: 2, entries: 3, tombstones: 1, unknownWorld: 2 },
      { name: '隔壁', cwdKey: 'c:/rooms/next', sessions: 1, entries: 1, tombstones: 0, unknownWorld: 0 },
    ])
    assert.deepEqual(ledger.unmatched, { sessions: 3, entries: 3, orphans: 1 })

    const text = roomLedgerLines(ledger).join('\n')
    assert.match(text, /房间账（settings 顶层 rooms\[\]；条目不含墓碑/)
    assert.match(text, /跳过 2 间缺 name\/cwd 的配置/)
    assert.match(text, /示例房甲 会话 2\/条目 3（墓碑 1）\/判不出世界 2/)
    assert.match(text, /隔壁 会话 1\/条目 1（墓碑 0）\/判不出世界 0/)
    assert.match(text, /判不出屋\/未匹配：会话 3\/条目 3（含孤儿 1）/)
  } finally {
    close()
  }
})

test('房间账：旧 seam.rooms 只回退；与顶层冲突以顶层为准；无 rooms / 全无效各一行', () => {
  const { db, close } = tempDb('room-source')
  try {
    addFrame(db, { id: 'f1', session: 's1', cwd: 'C:/Rooms/Echo', channel: 'qq-group:1' })
    addEntry(db, { id: 'e1', frameId: 'f1', session: 's1' })

    const led = buildRoomLedger(db, { seam: { rooms: [{ name: '旧屋', cwd: 'C:/Rooms/Echo' }] } })
    assert.equal(led.source, 'legacy')
    assert.equal(led.rooms[0].name, '旧屋')
    assert.equal(led.rooms[0].entries, 1)
    assert.match(roomLedgerLines(led).join('\n'), /房间账（旧 seam\.rooms 回退/)

    const led2 = buildRoomLedger(db, {
      rooms: [{ name: '顶层屋', cwd: 'C:/Rooms/Echo' }],
      seam: { rooms: [{ name: '旧屋', cwd: 'C:/Rooms/Echo' }] },
    })
    assert.equal(led2.source, 'top')
    assert.equal(led2.conflict, true)
    assert.equal(led2.rooms[0].name, '顶层屋')
    assert.match(roomLedgerLines(led2).join('\n'), /顶层与 seam\.rooms 冲突，以顶层为准/)

    assert.deepEqual(roomLedgerLines(buildRoomLedger(db, {})), ['房间账：无 rooms'])
    assert.deepEqual(roomLedgerLines(buildRoomLedger(db, { rooms: [] })), ['房间账：无 rooms'])
    assert.deepEqual(roomLedgerLines(buildRoomLedger(db, { rooms: [{ name: '没地址' }] })), ['房间账：无有效 rooms（1 间缺 name/cwd）'])
  } finally {
    close()
  }
})

// ── 枝状态账 ─────────────────────────────────────────────────────────────────

test('枝状态账：无真实数据源写 —；健康才在跑；struct 占位 / lite 在跑（不再写「未建」）', () => {
  const { db, close, dir } = tempDb('branch-base')
  try {
    seedSession(db, 'session-a', 'C:/x')
    seedSession(db, 'session-b', 'C:/x', '午饭吃了米饭和青菜', '米饭配青菜，清淡为主。')
    const paths = { root: join(dir, 'root') } // 无 seam-texts.db
    const now = Date.now()
    const ledger = buildBranchLedger(db, { paths, now })
    const byKey = Object.fromEntries(ledger.rows.map((r) => [r.key, r]))
    assert.equal(byKey.chat.hits, DASH)
    assert.equal(byKey.chat.latency, DASH)
    assert.equal(byKey.chat.status, '在跑')
    assert.equal(byKey.fast.status, '在跑')
    assert.equal(byKey.fast.hits, DASH)
    assert.equal(byKey.fast.latency, DASH)
    assert.equal(byKey.exact.status, '在跑')
    assert.equal(byKey.books.status, '未建')
    assert.equal(byKey.struct.status, '占位')
    assert.equal(byKey.lite.status, '在跑')
    assert.ok(!byKey.lite.status.includes('未建'), 'lite 已在用（seam adapt / hub lite 源），不得写未建')
    assert.equal(byKey.struct.hits, DASH)
    assert.equal(byKey.lite.latency, DASH)
    assert.equal(ledger.health.entriesLive, 4)
    assert.equal(ledger.health.missingTerms, 0)
    assert.equal(ledger.health.missingTrigrams, 0)
    assert.deepEqual(ledger.notes, [])
    assert.equal(ledger.find.total, 0)
    assert.equal(ledger.find.recent, 0)

    const lines = branchLedgerLines(ledger).join('\n')
    assert.match(lines, /^枝状态账（命中\/耗时\/状态\/原因；—=无源）：$/m)
    assert.match(lines, /^chat（主干）—\/—\/在跑\/—$/m)
    assert.match(lines, /^fast（倒排）—\/—\/在跑\/—$/m)
    assert.match(lines, /^exact（打分）—\/—\/在跑\/—$/m)
    assert.match(lines, /^books—\/—\/未建\/—$/m)
    assert.match(lines, /^struct—\/—\/占位\/—$/m)
    assert.match(lines, /^lite—\/—\/在跑\/—$/m)
    assert.doesNotMatch(lines, /^lite[^\n]*未建/m)
    assert.doesNotMatch(lines, /阶段2\/4后/)
  } finally {
    close()
  }
})

test('枝状态账：query_log.find 近7天聚合；旧记录/非 find 不计；无近7天记录回 —', () => {
  const { db, close, dir } = tempDb('branch-log')
  try {
    seedSession(db, 'session-a', 'C:/x')
    const paths = { root: join(dir, 'root') }
    const now = Date.now()
    const insertQ = db.prepare('INSERT INTO query_log(at, query, action, hitCount, latencyMs, note) VALUES(?,?,?,?,?,?)')
    insertQ.run(now - 1000, 'q1', 'find', 2, 40, 'v0.5.27; q=2,r=10,s=2,f=3,sc=5,k=1,a=2; ap=0,am=0,ae=0,al=0,as=0,ak=0,n=2; setup=1,core=40,post=2')
    insertQ.run(now - 2000, 'q2', 'find', 1, 60, 'v0.5.27; q=1,r=20,s=1,f=1,sc=3,k=1,a=1')
    insertQ.run(now - 3000, 'q3', 'find', 0, 10, 'audience=no-ctx')
    insertQ.run(now - 8 * DAY, 'old', 'find', 9, 999, 'q=1,r=100,sc=50')
    insertQ.run(now - 500, 'q4', 'list', 5, 70, 'q=1,r=999,sc=999')

    const ledger = buildBranchLedger(db, { paths, now })
    const byKey = Object.fromEntries(ledger.rows.map((r) => [r.key, r]))
    assert.equal(byKey.chat.hits, '3次/3条')
    assert.equal(byKey.chat.latency, '均37ms')
    assert.equal(byKey.fast.latency, '均15ms', 'fast 只取 note.r，旧记录/非 find 不计')
    assert.equal(byKey.exact.latency, '均4ms', 'exact 只取 note.sc')
    assert.equal(byKey.fast.hits, DASH)
    assert.equal(byKey.exact.hits, DASH)
    assert.equal(ledger.find.total, 4)
    assert.equal(ledger.find.recent, 3)
    assert.match(ledger.notes.join('\n'), /query_log\.find 近7天/)
    assert.ok(!ledger.notes.join('\n').includes('books'), 'books 未建不注口径')

    db.prepare('DELETE FROM query_log WHERE at >= ?').run(now - FIND_WINDOW_MS)
    const oldOnly = buildBranchLedger(db, { paths, now })
    const r2 = Object.fromEntries(oldOnly.rows.map((r) => [r.key, r]))
    assert.equal(r2.chat.hits, DASH)
    assert.equal(r2.chat.latency, DASH)
    assert.equal(r2.fast.latency, DASH)
    assert.equal(r2.exact.latency, DASH)
    assert.equal(oldOnly.find.total, 1)
    assert.equal(oldOnly.find.recent, 0)
    assert.match(oldOnly.notes.join('\n'), /近7天无 find 记录（query_log 有旧记录 1 条）/)
  } finally {
    close()
  }
})

test('枝状态账：books 按 seam-texts.db 存在判在跑；路径未知不敢写未建', () => {
  const { db, close, dir } = tempDb('branch-books')
  try {
    seedSession(db, 'session-a', 'C:/x')
    const root = join(dir, 'root')
    mkdirSync(root, { recursive: true })
    writeFileSync(join(root, 'seam-texts.db'), 'x', 'utf8')
    const ledger = buildBranchLedger(db, { paths: { root }, now: Date.now() })
    const books = ledger.rows.find((r) => r.key === 'books')
    assert.equal(books.status, '在跑')
    assert.equal(books.hits, DASH)
    assert.equal(books.latency, DASH)
    assert.match(ledger.notes.join('\n'), /books 按 seam-texts\.db 存在判在跑/)

    // paths.booksDb 显式路径优先
    const custom = join(dir, 'custom-books.db')
    writeFileSync(custom, 'x', 'utf8')
    const ledger2 = buildBranchLedger(db, { paths: { root: join(dir, 'miss'), booksDb: custom }, now: Date.now() })
    assert.equal(ledger2.rows.find((r) => r.key === 'books').status, '在跑')

    // 完全没给路径：— / 路径未给（不能猜未建）
    const noPath = buildBranchLedger(db, { paths: {}, now: Date.now() })
    const b3 = noPath.rows.find((r) => r.key === 'books')
    assert.equal(b3.status, DASH)
    assert.equal(b3.reason, '路径未给')
  } finally {
    close()
  }
})

test('枝状态账：倒排空 → fast/exact 降级；三元组缺失 → exact 降级、fast 仍在跑', () => {
  const { db, close } = tempDb('branch-degraded')
  try {
    seedSession(db, 'session-a', 'C:/x')
    const now = Date.now()
    const pick = (ledger, key) => ledger.rows.find((r) => r.key === key)

    // 1) 清空 terms：fast/exact 都降级，绝不写「在跑」
    db.exec('DELETE FROM terms')
    let ledger = buildBranchLedger(db, { paths: {}, now })
    assert.equal(pick(ledger, 'fast').status, '降级')
    assert.equal(pick(ledger, 'fast').reason, '倒排为空')
    assert.equal(pick(ledger, 'exact').status, '降级')
    assert.equal(pick(ledger, 'exact').reason, '倒排为空')
    assert.doesNotMatch(branchLedgerLines(ledger).join('\n'), /fast（倒排）[^\n]*在跑/)
    let stall = buildStallLedger(db, { paths: {}, now })
    assert.equal(stall.derive.state, 'stalled')
    assert.equal(stall.derive.reason, '倒排为空')
    assert.equal(stall.derive.missingTerms, 2)
    assert.match(stallLedgerLines(stall).join('\n'), /待重算2·建后帧1\/停摆（倒排为空）/)
  } finally {
    close()
  }

  // 2) 三元组表缺：另开干净库，只删 trigrams
  const second = tempDb('branch-no-trigrams')
  try {
    seedSession(second.db, 'session-a', 'C:/x')
    second.db.exec('DROP TABLE trigrams')
    const ledger = buildBranchLedger(second.db, { paths: {}, now: Date.now() })
    const pick = (key) => ledger.rows.find((r) => r.key === key)
    assert.equal(pick('fast').status, '在跑')
    assert.equal(pick('exact').status, '降级')
    assert.equal(pick('exact').reason, '三元组表缺失')
    const stall = buildStallLedger(second.db, { paths: {}, now: Date.now() })
    assert.equal(stall.derive.state, 'stalled')
    assert.equal(stall.derive.reason, '三元组表缺失')
  } finally {
    second.close()
  }
})

test('枝状态账：版本不符 / 需重建 → 降级并写原因', () => {
  const { db, close } = tempDb('branch-version')
  try {
    seedSession(db, 'session-a', 'C:/x')
    const now = Date.now()
    const pick = (ledger, key) => ledger.rows.find((r) => r.key === key)
    putMeta(db, 'index.version', '0')
    let ledger = buildBranchLedger(db, { paths: {}, now })
    assert.equal(pick(ledger, 'fast').status, '降级')
    assert.equal(pick(ledger, 'fast').reason, '索引版本 v0≠v1')
    assert.equal(pick(ledger, 'exact').status, '降级')
    assert.equal(pick(ledger, 'exact').reason, '索引版本 v0≠v1')

    putMeta(db, 'index.rebuildNeeded', 'code v1 ≠ index v0')
    ledger = buildBranchLedger(db, { paths: {}, now })
    assert.equal(pick(ledger, 'fast').status, '降级')
    assert.equal(pick(ledger, 'fast').reason, '需重建（code v1 ≠ index v0）')
    assert.equal(pick(ledger, 'exact').status, '降级')
    assert.equal(pick(ledger, 'exact').reason, '需重建（code v1 ≠ index v0）')
    const stall = buildStallLedger(db, { paths: {}, now })
    assert.equal(stall.derive.state, 'stalled')
    assert.equal(stall.derive.reason, '需重建')
  } finally {
    close()
  }
})

test('枝状态账/停摆账：词项缺口 → 降级 + 待重算，不编数', () => {
  const { db, close } = tempDb('branch-missing-terms')
  try {
    seedSession(db, 'session-a', 'C:/x')
    const now = Date.now()
    const rid = db.prepare(
      "SELECT e.rowid AS rid FROM entries e WHERE e.tombstone = 0 AND e.textNorm != '' AND EXISTS (SELECT 1 FROM terms t WHERE t.entry = e.rowid) LIMIT 1",
    ).get()?.rid
    assert.ok(rid, '种子条目应有词项')
    db.prepare('DELETE FROM terms WHERE entry = ?').run(Number(rid))

    const ledger = buildBranchLedger(db, { paths: {}, now })
    const byKey = Object.fromEntries(ledger.rows.map((r) => [r.key, r]))
    assert.equal(byKey.fast.status, '降级')
    assert.equal(byKey.fast.reason, '词项缺 1 条')
    assert.equal(byKey.exact.status, '降级')
    assert.equal(byKey.exact.reason, '词项缺 1 条')
    assert.equal(ledger.health.missingTerms, 1)

    const stall = buildStallLedger(db, { paths: {}, now })
    assert.equal(stall.derive.state, 'stalled')
    assert.equal(stall.derive.missingTerms, 1)
    assert.match(stallLedgerLines(stall).join('\n'), /待重算1·建后帧1\/停摆（词项缺 1 条）/)
  } finally {
    close()
  }
})

// ── 停摆账 ───────────────────────────────────────────────────────────────────

test('停摆账：进料阈值 / 未完成批 / 派生缺口 / 设的最后时间与阈值', () => {
  const { db, close, dir } = tempDb('stall')
  try {
    seedSession(db, 'session-a', 'C:/x')
    const root = join(dir, 'root')
    const dshHome = join(dir, 'home')
    mkdirSync(root, { recursive: true })
    mkdirSync(join(dshHome, 'state', 'dsh-fish-xinhai'), { recursive: true })
    const paths = { root, dshHome }
    const now = Date.now()
    // builtAt 设成 5 天前，保证「建后帧」确定性 = 1（writer 1 会话 1 帧）
    putMeta(db, 'index.builtAt', new Date(now - 5 * DAY).toISOString())

    let st = buildStallLedger(db, { paths, now })
    assert.equal(st.feed.state, 'running')
    assert.equal(st.feed.backlog, 0)
    assert.equal(st.feed.failed, 0)
    assert.equal(st.derive.state, 'running')
    assert.equal(st.derive.missingTerms, 0)
    assert.equal(st.derive.framesSinceBuild, 1)
    assert.equal(st.set.state, 'unknown')
    assert.equal(st.set.lastAt, null)
    assert.equal(stallLedgerLines(st, { now }).join('\n'), '停摆账（最后/积压/状态）：进料 刚刚/未完成批0/在跑；派生 建库5天前/待重算0·建后帧1/在跑；设 —/—/—')

    // 进料 2 天没动 → >24h 停摆
    const old = now - 2 * DAY
    db.prepare('UPDATE frames SET createdAt = ?').run(old)
    db.prepare('UPDATE ingest_batches SET createdAt = ?, updatedAt = ?').run(old, old)
    st = buildStallLedger(db, { paths, now })
    assert.equal(st.feed.state, 'stalled')
    assert.equal(st.feed.reason, '>24h')
    assert.match(stallLedgerLines(st, { now }).join('\n'), /进料 2天前\/未完成批0\/停摆（>24h）/)

    // F6：未完成批只计 pending / running；failed 是终态，单列显示、不进积压 / 停摆
    const insB = db.prepare('INSERT INTO ingest_batches(batchId, sessionId, status, reason, size, lineCount, createdAt, updatedAt) VALUES(?,?,?,?,?,?,?,?)')
    insB.run('b-pending', 's-x', 'pending', null, 0, 0, now, now)
    insB.run('b-running', 's-r', 'running', null, 0, 0, now, now)
    insB.run('b-failed', 's-y', 'failed', 'boom', 0, 0, now, now)
    st = buildStallLedger(db, { paths, now })
    assert.equal(st.feed.backlog, 2)
    assert.equal(st.feed.failed, 1)
    assert.equal(st.feed.state, 'stalled')
    assert.equal(st.feed.reason, '积压')
    assert.match(stallLedgerLines(st, { now }).join('\n'), /进料 刚刚\/未完成批2·失败1\/停摆（积压）/)
    assert.doesNotMatch(stallLedgerLines(st, { now }).join('\n'), /未完成批3/, 'failed 不得并进未完成批计数')

    // 只剩终态 failed（没有 pending/running）→ 不判积压、不进停摆；failed 仍单独计数显示
    db.prepare("UPDATE ingest_batches SET status = 'committed' WHERE status IN ('pending', 'running')").run()
    st = buildStallLedger(db, { paths, now })
    assert.equal(st.feed.backlog, 0)
    assert.equal(st.feed.failed, 1)
    assert.equal(st.feed.state, 'running')
    assert.equal(st.feed.reason, '')
    assert.match(stallLedgerLines(st, { now }).join('\n'), /进料 刚刚\/未完成批0·失败1\/在跑/)
    assert.doesNotMatch(stallLedgerLines(st, { now }).join('\n'), /停摆（积压）/)

    // 派生：删一条词项 → 待重算 1，停摆
    const rid = db.prepare(
      "SELECT e.rowid AS rid FROM entries e WHERE e.tombstone = 0 AND e.textNorm != '' AND EXISTS (SELECT 1 FROM terms t WHERE t.entry = e.rowid) LIMIT 1",
    ).get()?.rid
    assert.ok(rid)
    db.prepare('DELETE FROM terms WHERE entry = ?').run(Number(rid))
    st = buildStallLedger(db, { paths, now })
    assert.equal(st.derive.state, 'stalled')
    assert.equal(st.derive.missingTerms, 1)
    assert.match(stallLedgerLines(st, { now }).join('\n'), /派生 建库5天前\/待重算1·建后帧1\/停摆（词项缺 1 条）/)

    // 设：settings.json 40 天没动 → >30d 停摆；last_audit_at 2 天前 → 恢复在跑；seam-state.json 1 天前 → 取更近者
    const settingsFile = join(dshHome, 'state', 'dsh-fish-xinhai', 'settings.json')
    writeFileSync(settingsFile, JSON.stringify({ rooms: [] }), 'utf8')
    const fortyDaysAgo = new Date(now - 40 * DAY)
    utimesSync(settingsFile, fortyDaysAgo, fortyDaysAgo)
    st = buildStallLedger(db, { paths, now })
    assert.equal(st.set.state, 'stalled')
    assert.equal(st.set.reason, '>30d')
    assert.match(stallLedgerLines(st, { now }).join('\n'), /设 40天前\/—\/停摆（>30d）/)

    putMeta(db, 'last_audit_at', String(now - 2 * DAY))
    st = buildStallLedger(db, { paths, now })
    assert.equal(st.set.state, 'running')
    assert.match(stallLedgerLines(st, { now }).join('\n'), /设 2天前\/—\/在跑/)

    const stateFile = join(root, 'seam-state.json')
    writeFileSync(stateFile, JSON.stringify({ version: 1, rooms: {} }), 'utf8')
    const oneDayAgo = new Date(now - DAY)
    utimesSync(stateFile, oneDayAgo, oneDayAgo)
    st = buildStallLedger(db, { paths, now })
    assert.equal(st.set.state, 'running')
    assert.match(stallLedgerLines(st, { now }).join('\n'), /设 1天前\/—\/在跑/)

    // 阈值常量有依据（与表头/验收一致）
    assert.equal(FEED_STALL_MS, 24 * 60 * 60 * 1000)
    assert.equal(SET_STALL_MS, 30 * 24 * 60 * 60 * 1000)
    assert.equal(FIND_WINDOW_MS, 7 * 24 * 60 * 60 * 1000)
  } finally {
    close()
  }
})

// ── 集成 ─────────────────────────────────────────────────────────────────────

test('settings 只读回退：readDiagSettings 解析 / 缺失 / 坏 JSON', () => {
  const dir = join(tmp, `${++seq}-read-settings`)
  const goodHome = join(dir, 'good')
  mkdirSync(join(goodHome, 'state', 'dsh-fish-xinhai'), { recursive: true })
  const goodFile = join(goodHome, 'state', 'dsh-fish-xinhai', 'settings.json')
  writeFileSync(goodFile, JSON.stringify({ rooms: [{ name: '文件屋', cwd: 'C:/Rooms/Echo' }] }), 'utf8')
  assert.equal(settingsPathFor({ dshHome: goodHome }), goodFile)
  assert.equal(settingsPathFor({}), '')
  assert.equal(readDiagSettings({ dshHome: goodHome }).rooms[0].name, '文件屋')
  assert.equal(readDiagSettings({ dshHome: join(dir, 'nope') }), null)
  assert.equal(readDiagSettings({}), null)
  const badHome = join(dir, 'bad')
  mkdirSync(join(badHome, 'state', 'dsh-fish-xinhai'), { recursive: true })
  writeFileSync(join(badHome, 'state', 'dsh-fish-xinhai', 'settings.json'), '{bad json', 'utf8')
  assert.equal(readDiagSettings({ dshHome: badHome }), null)
})

test('diag 集成：三账接在旧行后；settings 文件回退；传参优先；只读且不泄 userId', () => {
  const dir = join(tmp, `${++seq}-diag-integration`)
  const dshHome = join(dir, 'home')
  const root = join(dir, 'xinhai')
  const fishRoot = join(dir, 'fish')
  const dbPath = join(root, 'frames.db')
  mkdirSync(join(dshHome, 'state', 'dsh-fish-xinhai'), { recursive: true })
  mkdirSync(join(root, 'cold'), { recursive: true })
  mkdirSync(join(root, 'logs'), { recursive: true })
  mkdirSync(fishRoot, { recursive: true })
  const settingsFile = join(dshHome, 'state', 'dsh-fish-xinhai', 'settings.json')
  writeFileSync(
    settingsFile,
    JSON.stringify({ rooms: [{ name: '示例房甲', cwd: 'C:/demo/star' }, { name: '隔壁', cwd: 'C:/demo/other' }] }),
    'utf8',
  )

  const { db, close } = openDb(dbPath)
  try {
    seedSession(db, 'session-star', 'C:/demo/star')
    seedSession(db, 'session-other', 'C:/demo/other', '午饭吃了米饭和青菜', '米饭配青菜，清淡为主。')
    seedSession(db, 'session-out', 'C:/demo/elsewhere', '鲸鱼深潜能到多少米', '抹香鲸可下潜到千米级，靠憋气和肌红蛋白储氧。')
    db.prepare("UPDATE entries SET userId = 'u-privacy-xyz' WHERE sessionId = 'session-star'").run()

    const paths = { fishRoot, dshHome, root, db: dbPath, cold: join(root, 'cold'), logs: join(root, 'logs') }
    const budget = () => new BudgetTracker(DEFAULTS.budget)
    const snapshot = () => ({
      frames: db.prepare('SELECT COUNT(*) AS c FROM frames').get().c,
      entries: db.prepare('SELECT COUNT(*) AS c FROM entries').get().c,
      terms: db.prepare('SELECT COUNT(*) AS c FROM terms').get().c,
      trigrams: db.prepare('SELECT COUNT(*) AS c FROM trigrams').get().c,
      batches: db.prepare('SELECT COUNT(*) AS c FROM ingest_batches').get().c,
      queryLog: db.prepare('SELECT COUNT(*) AS c FROM query_log').get().c,
      meta: db.prepare('SELECT COUNT(*) AS c FROM meta').get().c,
    })
    const beforeSnap = snapshot()

    const res = runAction(db, 'diag', {}, budget(), { paths, features: ALL_FEATURES_ON })
    assert.equal(res.ok, true)
    const text = res.text

    // 旧行仍在，且三账按 房间 → 枝 → 停摆 接在后面
    assert.match(text, /路径：/)
    assert.match(text, /库：frames\.db/)
    assert.match(text, /开关：/)
    assert.match(text, /降级原因：无/)
    const iReason = text.indexOf('降级原因：无')
    const iRoom = text.indexOf('房间账（settings 顶层 rooms[]')
    const iBranch = text.indexOf('枝状态账（命中/耗时/状态/原因；—=无源）：')
    const iStall = text.indexOf('停摆账（最后/积压/状态）：')
    assert.ok(iReason >= 0 && iRoom > iReason, '房间账应接在旧 diag 文本之后')
    assert.ok(iBranch > iRoom, '枝状态账应在房间账之后')
    assert.ok(iStall > iBranch, '停摆账应在枝状态账之后')

    // 房间账：settings.json 只读回退生效（writer 播种会话 scene=private → 世界判得出）
    assert.match(text, /示例房甲 会话 1\/条目 2（墓碑 0）\/判不出世界 0/)
    assert.match(text, /隔壁 会话 1\/条目 2（墓碑 0）\/判不出世界 0/)
    assert.match(text, /判不出屋\/未匹配：会话 1\/条目 2/)

    // 枝状态账：无 query_log 就如实写 —
    assert.match(text, /chat（主干）—\/—\/在跑\/—/)
    assert.match(text, /fast（倒排）—\/—\/在跑\/—/)
    assert.match(text, /exact（打分）—\/—\/在跑\/—/)
    assert.match(text, /books—\/—\/未建\/—/)
    assert.match(text, /struct—\/—\/占位\/—/)
    assert.match(text, /lite—\/—\/在跑\/—/)
    assert.doesNotMatch(text, /lite[^\n]*未建/)

    // 停摆账：settings 文件刚写过 → 设 在跑；无状态文件也不编时间
    assert.match(text, /停摆账（最后\/积压\/状态）：进料 刚刚\/未完成批0\/在跑；派生 建库刚刚\/待重算0·建后帧3\/在跑；设 刚刚\/—\/在跑/)

    // 不泄 userId
    assert.doesNotMatch(text, /u-privacy-xyz/)

    // 只读：表行数不变，settings 文件未被改
    assert.deepEqual(snapshot(), beforeSnap)
    assert.equal(readFileSync(settingsFile, 'utf8'), JSON.stringify({ rooms: [{ name: '示例房甲', cwd: 'C:/demo/star' }, { name: '隔壁', cwd: 'C:/demo/other' }] }))

    // 传参 settings 优先于 settings.json
    const res2 = runAction(db, 'diag', {}, budget(), {
      paths,
      features: ALL_FEATURES_ON,
      settings: { rooms: [{ name: '传参屋', cwd: 'C:/demo/star' }] },
    })
    assert.match(res2.text, /传参屋 会话 1\/条目 2（墓碑 0）/)
    assert.doesNotMatch(res2.text, /示例房甲 会话/)
    assert.match(res2.text, /判不出屋\/未匹配：会话 2\/条目 4/)

    // 换空 dshHome：无 rooms 只一行说明
    const res3 = runAction(db, 'diag', {}, budget(), {
      paths: { ...paths, dshHome: join(dir, 'nohome') },
      features: ALL_FEATURES_ON,
    })
    assert.match(res3.text, /^房间账：无 rooms$/m)
    assert.doesNotMatch(res3.text, /示例房甲 会话/)
  } finally {
    close()
  }
})

test('fish 入口：apply 传 rooms → adminAction(diag) 出房间账', async () => {
  const root = join(tmp, `${++seq}-apply`)
  const dataDir = join(root, 'xinhai')
  const fishRoot = join(root, 'fish')
  const dshHome = join(root, 'dsh')
  mkdirSync(dataDir, { recursive: true })
  mkdirSync(fishRoot, { recursive: true })
  mkdirSync(dshHome, { recursive: true })
  const dbPath = join(dataDir, 'frames.db')
  const seeded = openDb(dbPath)
  try {
    seedSession(seeded.db, 'session-star', 'C:/demo/star')
    seedSession(seeded.db, 'session-other', 'C:/demo/other', '午饭吃了米饭和青菜', '米饭配青菜，清淡为主。')
  } finally {
    seeded.close()
  }
  const ctx = mockCtx()
  const app = apply(ctx, {
    dataDir,
    fishRoot,
    dshHome,
    rooms: [{ name: '示例房甲', cwd: 'C:/demo/star' }, { name: '隔壁', cwd: 'C:/demo/other' }],
    features: ALL_FEATURES_ON,
  })
  try {
    const out = await app.adminAction('diag', {})
    assert.equal(out.ok, true)
    assert.match(out.text, /示例房甲 会话 1\/条目 2（墓碑 0）/)
    assert.match(out.text, /隔壁 会话 1\/条目 2（墓碑 0）/)
    assert.match(out.text, /枝状态账（命中\/耗时\/状态\/原因；—=无源）：/)
    assert.match(out.text, /停摆账（最后\/积压\/状态）：/)
  } finally {
    app.dispose()
  }
})

// ── 依赖边界 ─────────────────────────────────────────────────────────────────

test('report.js 不依赖 lib/seam / lib/boot / lib/zhongshu（观隙卸载后照常出表）', () => {
  const src = readFileSync(new URL('../lib/hub/report.js', import.meta.url), 'utf8')
  const imports = [...src.matchAll(/from\s+['"]([^'"]+)['"]/g)].map((m) => m[1])
  assert.ok(imports.length > 0)
  for (const spec of imports) {
    assert.ok(
      spec.startsWith('node:') || spec.startsWith('./') || spec.startsWith('../store/'),
      `report.js 只应依赖 node 内置与 store 层，不应 import ${spec}`,
    )
  }
})
