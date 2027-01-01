import '../support/hub-store.mjs'
/**
 * index-split.test.mjs —— 阶段 5 · T-167：派生索引拆出独立 index.db。
 *
 * 覆盖：
 *   - 索引表（terms/trigrams/entities/block_notes + index_meta）住 index.db，frames.db 不留；
 *   - 写序：原文先落（含 source.rev 前进），索引后置写并落 indexedThrough 水位；
 *   - 版本 + 水位闸门：删 index.db → index-missing、水位落后 → index-stale、版本不符 → index-version，
 *     一律退表扫描慢路（此刻无真主干）、出口明说「这次走的是慢路」；重建后回快路；
 *   - 写序失败注入（索引段 abort）→ 原文照落、indexed:false、下次 derive 自愈；
 *   - 旧库首开迁移（main 索引表 + meta index.* 键 → index.db），幂等；
 *   - 墓碑同步水位；index.db 路径可配置（resolvePaths / openDb）。
 */

import { test, before, after } from 'node:test'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { DatabaseSync } from 'node:sqlite'
import { openDb } from '../lib/store/raw/db/db.js'
import { resolvePaths, DEFAULTS, ALL_FEATURES_ON } from '../lib/store/config.js'
import { indexPathFor } from '../lib/store/index-file.js'
import { parseSession } from '../lib/store/hinge/process/parse.js'
import { ingestSession } from '../lib/store/hinge/index.js'
import { runAction } from '../lib/hub/actions.js'
import { BudgetTracker } from '../lib/hub/budget.js'
import { search } from '../lib/hub/scan/exact.js'
import { indexHealth, buildBranchLedger } from '../lib/hub/report.js'
import { indexGate } from '../lib/store/hinge/derive/index-gate.js'
import { rebuildIndex, healIndexIfNeeded } from '../lib/store/hinge/derive/index-sync.js'
import {
  readIndexedThrough,
  readIndexMetaMap,
  readSourceRev,
  sourceSnapshot,
} from '../lib/store/hinge/derive/watermark.js'

let tmp
let seq = 0

before(() => {
  tmp = mkdtempSync(join(tmpdir(), 'xinhai-index-split-'))
})

after(() => {
  try {
    rmSync(tmp, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 })
  } catch {
    /* Windows 上残留连接会晚一步释放；临时目录清不掉不影响测试结论 */
  }
})

const TS = 1733452800000
const INDEX_TABLES = ['terms', 'trigrams', 'entities', 'block_notes']
const rebuildScript = fileURLToPath(new URL('../scripts/rebuild-index.mjs', import.meta.url))
const line = (obj) => JSON.stringify(obj)
const budget = () => new BudgetTracker(DEFAULTS.budget)
const dirOf = (name) => {
  const dir = join(tmp, `${++seq}-${name}`)
  mkdirSync(dir, { recursive: true })
  return dir
}

function buildSession(id, userText, assistantText, cwd = 'C:/x', ts = TS) {
  const lines = [
    line({ type: 'session', id, createdAt: ts, cwd, agentPreset: 'desktop', data: {} }),
    line({ type: 'turn/start', seq: 1, time: ts, data: { turn: 1 } }),
    line({ type: 'user/message', seq: 2, time: ts + 1000, data: { source: { kind: 'user' }, content: [{ type: 'text', text: userText }] } }),
    line({ type: 'assistant/message', seq: 4, time: ts + 2000, data: { turn: 1, message: { content: [{ type: 'text', text: assistantText }] } } }),
  ]
  return parseSession(lines.join('\n'), { id })
}

function seed(db, id, userText = '星图环带分内外两层怎么区分', assistantText = '内环偏冷色，外环偏暖色，中间有尘埃带。', cwd = 'C:/x', ts = TS) {
  return ingestSession(db, buildSession(id, userText, assistantText, cwd, ts))
}

const tableNames = (db, schema) =>
  db.prepare(`SELECT name FROM ${schema}.sqlite_master WHERE type='table'`).all().map((r) => r.name)

function searchFast(db, query) {
  return search(db, query, { cwd: 'C:/x', requireCwd: true, features: ALL_FEATURES_ON, limit: 10 })
}

function find(db, args = {}) {
  return runAction(db, 'find', { cwd: 'C:/x', ...args }, budget(), {})
}

function rmIndexFiles(indexPath) {
  for (const suffix of ['', '-wal', '-shm']) {
    rmSync(indexPath + suffix, { force: true, maxRetries: 5, retryDelay: 50 })
  }
}

test('索引独立成文件：写序落水位、删 index.db 走慢路并明说、重建后回快路', () => {
  const dir = dirOf('split')
  const dbPath = join(dir, 'frames.db')
  const indexPath = join(dir, 'index.db')
  const store = openDb(dbPath)
  const { db } = store
  assert.ok(existsSync(indexPath), '打开即建独立 index.db')

  seed(db, 'session-split', '星图环带分内外两层怎么区分', '内环偏冷色，外环偏暖色。')
  // frames.db 只留原文 + 随行事实 + 墓碑，不留派生索引表；index.db 有全部索引表。
  const main = tableNames(db, 'main')
  for (const t of INDEX_TABLES) assert.ok(!main.includes(t), `main 不应有 ${t}`)
  for (const t of ['frames', 'entries', 'sidecar', 'meta', 'ingest_batches']) assert.ok(main.includes(t), `main 应有 ${t}`)
  const ix = tableNames(db, 'ix')
  for (const t of [...INDEX_TABLES, 'index_meta']) assert.ok(ix.includes(t), `ix 应有 ${t}`)

  const counts = (t, schema = 'ix') => db.prepare(`SELECT COUNT(*) c FROM ${schema}.${t}`).get().c
  assert.equal(counts('entries', 'main'), 2)
  assert.ok(counts('terms') > 0)
  assert.ok(counts('trigrams') > 0)

  // 写序：水位落在 index_meta，覆盖到当前原文（rev / entries / maxRowid / tombstones 对齐）。
  const wm = readIndexedThrough(db)
  const snap = sourceSnapshot(db)
  assert.ok(wm, 'ingest 后应落 indexedThrough')
  assert.equal(wm.rev, snap.rev)
  assert.equal(wm.entries, snap.entries)
  assert.equal(wm.maxRowid, snap.maxRowid)
  assert.equal(wm.tombstones, 0)
  assert.match(String(wm.batch), /^b_session-split_/)
  assert.ok(wm.seq >= 4)
  const meta = readIndexMetaMap(db)
  assert.equal(meta.get('index.version'), '1')
  assert.equal(meta.get('index.layout'), 'index.db/v1')
  assert.ok(meta.get('indexedThrough'), '水位只写规范键 indexedThrough')
  assert.equal(meta.get('index.indexedThrough'), undefined, '旧别名只读回退、不再写入')
  assert.equal(indexGate(db).code, '')

  // 快路：正常命中原索引。
  let r = search(db, '星图环带', { cwd: 'C:/x', requireCwd: true, features: ALL_FEATURES_ON, limit: 10 })
  assert.ok(r.hits.length > 0)
  assert.equal(r.degraded, '')
  assert.equal(r.cost.path, 'index')
  let f = find(db, { query: '星图环带' })
  assert.equal(f.ok, true)
  assert.ok(f.hits.length > 0)
  assert.ok(!f.text.includes('慢路'))
  assert.equal(f.degraded, undefined)
  assert.ok(statSync(indexPath).size > 0)

  // 删掉 index.db（连 -wal/-shm）→ 重开：闸门 index-missing，慢路照出结果并明说。
  store.close()
  rmIndexFiles(indexPath)
  const store2 = openDb(dbPath)
  const db2 = store2.db
  const gate = indexGate(db2)
  assert.equal(gate.ok, false)
  assert.equal(gate.code, 'index-missing')
  r = search(db2, '星图环带', { cwd: 'C:/x', requireCwd: true, features: ALL_FEATURES_ON, limit: 10 })
  assert.ok(r.hits.length > 0, '删 index.db 后慢路仍出结果')
  assert.equal(r.degraded, 'index-missing')
  assert.equal(r.cost.path, 'table')
  assert.equal(r.cost.scanned, r.cost.candidates, 'F-01：慢路也只报通过受众门的可见候选数')
  assert.ok(r.cost.scanned >= r.hits.length)
  f = find(db2, { query: '星图环带' })
  assert.equal(f.ok, true)
  assert.ok(f.hits.length > 0)
  assert.ok(f.text.includes('这次走的是慢路'), f.text)
  assert.ok(f.text.includes('索引缺失'), f.text)
  assert.equal(f.degraded, 'index-missing')
  assert.equal(f.cost.path, 'table')

  // 枝状态账 / 停摆账可见「索引缺失 / 已降级」。
  let health = indexHealth(db2)
  assert.ok(health.fastProblems.includes('索引缺失'), JSON.stringify(health.fastProblems))
  let ledger = buildBranchLedger(db2, { paths: { root: dir }, now: Date.now(), health })
  let byKey = Object.fromEntries(ledger.rows.map((row) => [row.key, row]))
  assert.equal(byKey.fast.status, '降级')
  assert.ok(byKey.fast.reason.includes('索引缺失'), byKey.fast.reason)
  assert.equal(byKey.exact.status, '降级')

  // 整库重建：回快路、水位补齐、三账回「在跑」。
  const rb = rebuildIndex(db2, { note: 'test-rebuild' })
  assert.equal(rb.ok, true)
  assert.equal(rb.entries, 2)
  assert.ok(rb.terms > 0)
  assert.equal(indexGate(db2).ok, true)
  assert.equal(readIndexedThrough(db2).rev, sourceSnapshot(db2).rev)
  r = search(db2, '星图环带', { cwd: 'C:/x', requireCwd: true, features: ALL_FEATURES_ON, limit: 10 })
  assert.ok(r.hits.length > 0)
  assert.equal(r.degraded, '')
  assert.equal(r.cost.path, 'index')
  f = find(db2, { query: '星图环带' })
  assert.equal(f.ok, true)
  assert.ok(!f.text.includes('慢路'), f.text)
  health = indexHealth(db2)
  assert.deepEqual(health.fastProblems, [])
  assert.deepEqual(health.exactProblems, [])
  ledger = buildBranchLedger(db2, { paths: { root: dir }, now: Date.now(), health })
  byKey = Object.fromEntries(ledger.rows.map((row) => [row.key, row]))
  assert.equal(byKey.fast.status, '在跑')
  assert.equal(byKey.exact.status, '在跑')

  // diag：索引口径行改读 index_meta，并带水位摘要。
  const diag = runAction(db2, 'diag', {}, budget(), { paths: resolvePaths({ dataDir: dir }), settings: null })
  assert.equal(diag.ok, true)
  assert.match(diag.text, /索引口径：v1/)
  assert.match(diag.text, /水位 rev \d+\/2条/)

  store2.close()
})

test('水位落后（模拟写序中断）：index-stale 慢路，下一次 derive 自愈', () => {
  const dir = dirOf('stale')
  const dbPath = join(dir, 'frames.db')
  let store = openDb(dbPath)
  seed(store.db, 'session-stale-1', '星图环带分内外两层怎么区分', '内环偏冷色。')
  const wmBefore = readIndexedThrough(store.db)
  store.close()

  // 模拟「原文已提交、索引段没落」：source.rev 已前进，水位仍停在旧 rev。
  const raw = new DatabaseSync(dbPath)
  raw.exec(`UPDATE meta SET value = CAST(value AS INTEGER) + 1 WHERE key = 'source.rev'`)
  raw.close()

  store = openDb(dbPath)
  const { db } = store
  const gate = indexGate(db)
  assert.equal(gate.ok, false)
  assert.equal(gate.code, 'index-stale')
  let r = searchFast(db, '星图环带')
  assert.ok(r.hits.length > 0, '水位落后时慢路仍出结果')
  assert.equal(r.degraded, 'index-stale')
  assert.equal(r.cost.path, 'table')
  const f = find(db, { query: '星图环带' })
  assert.ok(f.text.includes('索引水位落后'), f.text)
  assert.ok(f.text.includes('这次走的是慢路'), f.text)
  assert.equal(f.degraded, 'index-stale')

  // 下一次 derive：开头自愈重建索引并追平水位；新条目随之入索引、回快路。
  const res = seed(db, 'session-stale-2', '量子拓扑叠层反应堆需要冷却回路', '叠层反应堆靠冷却回路稳压。')
  assert.equal(res.indexed, true)
  assert.equal(indexGate(db).ok, true)
  const wmAfter = readIndexedThrough(db)
  assert.equal(wmAfter.rev, sourceSnapshot(db).rev)
  assert.notEqual(wmAfter.rev, wmBefore.rev)

  r = search(db, '反应堆', { cwd: 'C:/x', requireCwd: true, features: ALL_FEATURES_ON, limit: 10 })
  assert.ok(r.hits.length > 0)
  assert.equal(r.degraded, '')
  assert.equal(r.cost.path, 'index')
  store.close()
})

test('版本不符：index-version 慢路且不自动重建，手动重建后恢复快路', () => {
  const dir = dirOf('version')
  const dbPath = join(dir, 'frames.db')
  const store = openDb(dbPath)
  const { db } = store
  seed(db, 'session-version', '星图环带分内外两层怎么区分', '内环偏冷色。')
  db.prepare(`UPDATE index_meta SET value = '0' WHERE key = 'index.version'`).run()

  const gate = indexGate(db)
  assert.equal(gate.ok, false)
  assert.equal(gate.code, 'index-version')
  const r = search(db, '星图环带', { cwd: 'C:/x', requireCwd: true, features: ALL_FEATURES_ON, limit: 10 })
  assert.ok(r.hits.length > 0, '版本不符时慢路仍出结果')
  assert.equal(r.degraded, 'index-version')
  assert.equal(r.cost.path, 'table')
  const f = find(db, { query: '星图环带' })
  assert.ok(f.text.includes('索引版本不符'), f.text)
  assert.ok(f.text.includes('这次走的是慢路'), f.text)

  // 版本不符属于「要重建」而非「可自动补」：derive 开头 heal 不自动重建。
  const heal = healIndexIfNeeded(db, { now: Date.now() })
  assert.equal(heal.healed, false)
  assert.equal(indexGate(db).code, 'index-version')

  const rb = rebuildIndex(db, { note: 'version-fix' })
  assert.equal(rb.ok, true)
  assert.equal(readIndexMetaMap(db).get('index.version'), '1')
  const after = search(db, '星图环带', { cwd: 'C:/x', requireCwd: true, features: ALL_FEATURES_ON, limit: 10 })
  assert.ok(after.hits.length > 0)
  assert.equal(after.degraded, '')
  assert.equal(after.cost.path, 'index')
  store.close()
})

test('写序失败注入：原文照落、indexed:false、慢路可见；去掉故障后下一次 derive 自愈', () => {
  const dir = dirOf('write-order')
  const dbPath = join(dir, 'frames.db')
  const store = openDb(dbPath)
  const { db } = store
  seed(db, 'session-wo-1', '星图环带分内外两层怎么区分', '内环偏冷色。')
  assert.equal(indexGate(db).ok, true)

  // 卡住索引段对 terms 的写入（模拟索引写失败 / 磁盘故障）。
  db.exec(`CREATE TRIGGER ix.block_terms BEFORE INSERT ON terms BEGIN SELECT RAISE(ABORT, 'inject-index-fail'); END`)

  const res = seed(db, 'session-wo-2', '量子拓扑叠层反应堆需要冷却回路', '叠层反应堆靠冷却回路稳压。')
  // 原文阶段已提交（先原文后索引），索引阶段失败不抛，只报 indexed:false + 错误。
  assert.equal(res.indexed, false)
  assert.match(String(res.indexError ?? ''), /inject-index-fail|索引/)
  const row = db.prepare(`SELECT e.entryId, e.rowid AS rid, e.textNorm FROM entries e WHERE e.textNorm LIKE '%反应堆%'`).get()
  assert.ok(row, '索引失败不影响原文落库')
  assert.equal(db.prepare(`SELECT COUNT(*) c FROM ix.terms WHERE entry = ?`).get(row.rid).c, 0, '失败条目的倒排没写进去')
  assert.equal(indexGate(db).code, 'index-stale')
  assert.equal(readIndexedThrough(db).rev < sourceSnapshot(db).rev, true)

  // 慢路仍能搜到新原文，并明说走慢路。
  let r = search(db, '反应堆', { cwd: 'C:/x', requireCwd: true, features: ALL_FEATURES_ON, limit: 10 })
  assert.ok(r.hits.length > 0)
  assert.equal(r.degraded, 'index-stale')
  const f = find(db, { query: '反应堆' })
  assert.equal(f.ok, true)
  assert.ok(f.hits.length > 0)
  assert.ok(f.text.includes('这次走的是慢路'), f.text)

  // 故障消失后下一次 derive 自愈：补回失败条目的索引、水位追平、回快路。
  db.exec('DROP TRIGGER ix.block_terms')
  const res3 = seed(db, 'session-wo-3', '琥珀灯塔峡谷的潮汐记录', '灯塔在峡谷入口，夜里潮汐最高。')
  assert.equal(res3.indexed, true)
  assert.equal(indexGate(db).ok, true)
  assert.equal(readIndexedThrough(db).rev, sourceSnapshot(db).rev)
  r = search(db, '反应堆', { cwd: 'C:/x', requireCwd: true, features: ALL_FEATURES_ON, limit: 10 })
  assert.ok(r.hits.length > 0, '自愈后失败条目的倒排已补齐')
  assert.equal(r.degraded, '')
  assert.equal(r.cost.path, 'index')
  store.close()
})

test('旧库首开迁移：main 索引表与 index.* meta 键迁入 index.db，幂等', () => {
  const dir = dirOf('legacy')
  const dbPath = join(dir, 'frames.db')
  const indexPath = join(dir, 'index.db')
  const legacy = openDb(dbPath)
  seed(legacy.db, 'session-legacy-1', '星图环带分内外两层怎么区分', '内环偏冷色。')
  seed(legacy.db, 'session-legacy-2', '琥珀灯塔峡谷的潮汐记录', '灯塔在峡谷入口。')
  const before = {
    terms: legacy.db.prepare('SELECT COUNT(*) c FROM ix.terms').get().c,
    trigrams: legacy.db.prepare('SELECT COUNT(*) c FROM ix.trigrams').get().c,
    entities: legacy.db.prepare('SELECT COUNT(*) c FROM ix.entities').get().c,
    blockNotes: legacy.db.prepare('SELECT COUNT(*) c FROM ix.block_notes').get().c,
    entries: legacy.db.prepare('SELECT COUNT(*) c FROM entries').get().c,
  }
  legacy.close()

  // 用原始 SQLite 把 index.db 的索引表与 index_meta 抄回 main，删掉 index.db —— 还原「旧库」形态。
  const raw = new DatabaseSync(dbPath)
  raw.exec(`ATTACH DATABASE '${indexPath.replace(/\\/g, '/')}' AS ix`)
  for (const t of INDEX_TABLES) raw.exec(`CREATE TABLE main.${t} AS SELECT * FROM ix.${t}`)
  raw.exec(`INSERT INTO main.meta(key, value) SELECT key, value FROM ix.index_meta WHERE key LIKE 'index.%'`)
  raw.exec('DETACH DATABASE ix')
  raw.close()
  rmIndexFiles(indexPath)
  const rawCheck = new DatabaseSync(dbPath)
  assert.ok(rawCheck.prepare(`SELECT COUNT(*) c FROM main.terms`).get().c > 0, '旧库 main.terms 已备好')
  rawCheck.close()
  assert.ok(!existsSync(indexPath))

  // 首开：自动迁移并落水位，索引数据在 index.db；main 只剩原文 + 随行事实。
  const store = openDb(dbPath)
  const { db, indexMigration } = store
  assert.equal(indexMigration.migrated, true)
  assert.ok(existsSync(indexPath))
  assert.equal(db.prepare('SELECT COUNT(*) c FROM ix.terms').get().c, before.terms)
  assert.equal(db.prepare('SELECT COUNT(*) c FROM ix.trigrams').get().c, before.trigrams)
  assert.equal(db.prepare('SELECT COUNT(*) c FROM ix.entities').get().c, before.entities)
  assert.equal(db.prepare('SELECT COUNT(*) c FROM ix.block_notes').get().c, before.blockNotes)
  assert.equal(db.prepare('SELECT COUNT(*) c FROM entries').get().c, before.entries)
  const main = tableNames(db, 'main')
  for (const t of INDEX_TABLES) assert.ok(!main.includes(t), `迁移后 main 不应再有 ${t}`)
  assert.equal(db.prepare(`SELECT COUNT(*) c FROM meta WHERE key LIKE 'index.%'`).get().c, 0)
  assert.equal(db.prepare(`SELECT COUNT(*) c FROM meta WHERE key = 'indexedThrough'`).get().c, 0)
  const wm = readIndexedThrough(db)
  assert.ok(wm, '迁移后应落水位')
  assert.equal(wm.rev, sourceSnapshot(db).rev)
  assert.equal(wm.entries, before.entries)
  assert.equal(indexGate(db).ok, true)

  const r = search(db, '星图环带', { cwd: 'C:/x', requireCwd: true, features: ALL_FEATURES_ON, limit: 10 })
  assert.ok(r.hits.length > 0)
  assert.equal(r.degraded, '')
  assert.equal(r.cost.path, 'index')
  const builtAt1 = readIndexMetaMap(db).get('index.builtAt')
  assert.ok(builtAt1)
  store.close()

  // 幂等：再开不重复迁移，水位与建库时间不变，数据不翻倍。
  const store2 = openDb(dbPath)
  const db2 = store2.db
  assert.equal(store2.indexMigration.migrated, false)
  assert.equal(store2.migration?.migrated, false)
  assert.equal(db2.prepare('SELECT COUNT(*) c FROM ix.terms').get().c, before.terms)
  assert.equal(db2.prepare('SELECT COUNT(*) c FROM ix.trigrams').get().c, before.trigrams)
  assert.deepEqual(readIndexedThrough(db2), wm)
  assert.equal(readIndexMetaMap(db2).get('index.builtAt'), builtAt1)
  assert.equal(indexGate(db2).ok, true)
  store2.close()
})

test('墓碑同步水位：delete-entry 后水位仍对齐、检索剔除、闸门保持可用', () => {
  const dir = dirOf('tombstone')
  const store = openDb(join(dir, 'frames.db'))
  const { db } = store
  seed(db, 'session-tomb-1', '星图环带分内外两层怎么区分', '内环偏冷色。')
  seed(db, 'session-tomb-2', '琥珀灯塔峡谷的潮汐记录', '灯塔在峡谷入口。')
  const before = readIndexedThrough(db)

  const hit = runAction(db, 'find', { query: '星图环带', cwd: 'C:/x' }, budget(), {})
  assert.equal(hit.ok, true)
  assert.equal(hit.hits.length, 1)
  const entryId = hit.hits[0].entryId
  const del = runAction(db, 'delete-entry', { entry: entryId, confirm: true }, budget(), {})
  assert.equal(del.ok, true)

  const snap = sourceSnapshot(db)
  const wm = readIndexedThrough(db)
  assert.equal(wm.rev, snap.rev)
  assert.equal(wm.entries, snap.entries)
  assert.equal(wm.maxRowid, snap.maxRowid)
  assert.ok(wm.tombstones >= 1)
  assert.notEqual(wm.rev, before.rev)
  assert.equal(indexGate(db).ok, true, '墓碑同步后水位仍对齐')

  const gone = runAction(db, 'find', { query: '星图环带', cwd: 'C:/x' }, budget(), {})
  assert.equal(gone.ok, true)
  assert.equal(gone.hits.length, 0)
  const remain = runAction(db, 'find', { query: '灯塔', cwd: 'C:/x' }, budget(), {})
  assert.equal(remain.ok, true)
  assert.ok(remain.hits.length > 0)
  assert.equal(remain.degraded, undefined)
  store.close()
})

test('index.db 路径可配置：resolvePaths 带 index、indexPathFor 配对、openDb 可指定', () => {
  const dir = dirOf('paths')
  const p0 = resolvePaths({ dataDir: join(dir, 'data0') })
  assert.equal(p0.index, join(join(dir, 'data0'), 'index.db'))
  const custom = join(dir, 'custom', 'my-index.db')
  const p1 = resolvePaths({ dataDir: join(dir, 'data1'), indexPath: custom })
  assert.equal(p1.index, custom)

  assert.equal(indexPathFor(join('C:', 'x', 'frames.db')), join('C:', 'x', 'index.db'))
  assert.equal(indexPathFor(join('C:', 'x', 'index.db')), join('C:', 'x', 'index.db'))
  assert.equal(indexPathFor(join('C:', 'x', 'foo.db')), join('C:', 'x', 'foo.index.db'))

  const dir2 = join(dir, 'open')
  mkdirSync(dir2, { recursive: true })
  const custom2 = join(dir, 'custom-dir', 'alt.db')
  const store = openDb(join(dir2, 'frames.db'), { indexPath: custom2 })
  assert.ok(existsSync(custom2), '按传入 indexPath 建索引库')
  assert.ok(!existsSync(join(dir2, 'index.db')), '未在默认位置另建 index.db')
  seed(store.db, 'session-path-1', '星图环带分内外两层怎么区分', '内环偏冷色。')
  assert.equal(indexGate(store.db).ok, true)
  assert.equal(readIndexedThrough(store.db).entries, 2)
  store.close()

  // 默认 openDb 在自定义名字的 frames 库旁用配对名（避免同目录多库互串）。
  const store2 = openDb(join(dir2, 'other.db'))
  assert.ok(existsSync(join(dir2, 'other.index.db')))
  store2.close()
})

test('F1 损坏 index.db（头部 0xFF）：隔离后照常启动、慢路检索、CLI rebuild 回快路', () => {
  const dir = dirOf('corrupt-header')
  const dbPath = join(dir, 'frames.db')
  const indexPath = join(dir, 'index.db')
  const seeded = openDb(dbPath)
  seed(seeded.db, 'session-corrupt-h1', '星图环带分内外两层怎么区分', '内环偏冷色，外环偏暖色。')
  seed(seeded.db, 'session-corrupt-h2', '琥珀灯塔峡谷的潮汐记录', '灯塔在峡谷入口。')
  seeded.close()

  const good = readFileSync(indexPath)
  assert.ok(good.length > 4096, `index.db 应大于一页（${good.length}）`)
  const bad = Buffer.from(good)
  bad.fill(0xff, 0, 4096)
  writeFileSync(indexPath, bad)

  const store = openDb(dbPath)
  const { db } = store
  assert.ok(store.indexQuarantine, '损坏索引应被隔离')
  assert.match(store.indexQuarantine.to, /index\.db\.corrupt-/)
  assert.equal(store.indexQuarantine.from, indexPath)
  assert.ok(existsSync(store.indexQuarantine.to), '隔离文件留证')
  assert.equal(readFileSync(store.indexQuarantine.to).subarray(0, 4).includes(0xff), true)
  assert.ok(existsSync(indexPath), '原位已换新空 index.db')
  assert.equal(db.prepare('SELECT COUNT(*) c FROM entries').get().c, 4, 'frames 原文不受影响')
  assert.equal(indexGate(db).code, 'index-missing')

  let r = search(db, '星图环带', { cwd: 'C:/x', requireCwd: true, features: ALL_FEATURES_ON, limit: 10 })
  assert.ok(r.hits.length > 0, '损坏索引后慢路仍出结果')
  assert.equal(r.degraded, 'index-missing')
  assert.equal(r.cost.path, 'table')
  const f = find(db, { query: '星图环带' })
  assert.equal(f.ok, true)
  assert.ok(f.hits.length > 0)
  assert.ok(f.text.includes('这次走的是慢路'), f.text)
  store.close()

  const rb = spawnSync(
    process.execPath,
    ['--experimental-sqlite', '--no-warnings', rebuildScript, '--db', dbPath, '--index', indexPath],
    { encoding: 'utf8', env: { ...process.env, DSH_FISH_HOME: join(dir, 'fish-home'), DSH_HOME: join(dir, 'dsh-home') } },
  )
  assert.equal(rb.status, 0, rb.stderr || rb.stdout)
  assert.match(rb.stdout, /重建完成/)
  const store2 = openDb(dbPath)
  assert.equal(store2.indexQuarantine, undefined, '重建后的库不再隔离')
  assert.equal(indexGate(store2.db).ok, true)
  const fast = search(store2.db, '星图环带', { cwd: 'C:/x', requireCwd: true, features: ALL_FEATURES_ON, limit: 10 })
  assert.ok(fast.hits.length > 0)
  assert.equal(fast.degraded, '')
  assert.equal(fast.cost.path, 'index')
  store2.close()
})

test('F1 截断 index.db（只剩一页）：隔离后可启动、慢路检索，rebuildIndex 补齐', () => {
  const dir = dirOf('corrupt-trunc')
  const dbPath = join(dir, 'frames.db')
  const indexPath = join(dir, 'index.db')
  const seeded = openDb(dbPath)
  seed(seeded.db, 'session-corrupt-t1', '星图环带分内外两层怎么区分', '内环偏冷色，外环偏暖色。')
  seed(seeded.db, 'session-corrupt-t2', '琥珀灯塔峡谷的潮汐记录', '灯塔在峡谷入口。')
  seeded.close()

  const good = readFileSync(indexPath)
  writeFileSync(indexPath, good.subarray(0, 4096))

  const store = openDb(dbPath)
  assert.ok(store.indexQuarantine, '截断索引应被隔离')
  assert.match(store.indexQuarantine.to, /index\.db\.corrupt-/)
  assert.equal(store.db.prepare('SELECT COUNT(*) c FROM entries').get().c, 4)
  assert.equal(indexGate(store.db).code, 'index-missing')
  let r = search(store.db, '星图环带', { cwd: 'C:/x', requireCwd: true, features: ALL_FEATURES_ON, limit: 10 })
  assert.ok(r.hits.length > 0)
  assert.equal(r.cost.path, 'table')
  const rb = rebuildIndex(store.db, { note: 'test-corrupt-rebuild' })
  assert.equal(rb.ok, true)
  assert.equal(indexGate(store.db).ok, true)
  r = search(store.db, '星图环带', { cwd: 'C:/x', requireCwd: true, features: ALL_FEATURES_ON, limit: 10 })
  assert.ok(r.hits.length > 0)
  assert.equal(r.cost.path, 'index')
  store.close()
})

test('F5 indexGate 优先序：无水位 + 版本不符 → index-missing 优先；版本不符 + 水位在 → index-version；空原文无水位仍查版本', () => {
  const dir = dirOf('gate-priority')
  const dbPath = join(dir, 'frames.db')
  const store = openDb(dbPath)
  const { db } = store
  seed(db, 'session-gate-1', '星图环带分内外两层怎么区分', '内环偏冷色。')
  db.prepare(`UPDATE index_meta SET value = '0' WHERE key = 'index.version'`).run()
  // 版本不符 + 水位在：保持 index-version。
  assert.equal(indexGate(db).code, 'index-version')
  // 再删水位（原文有内容）：缺失优先于版本 → index-missing。
  db.prepare(`DELETE FROM index_meta WHERE key = 'indexedThrough'`).run()
  const gate = indexGate(db)
  assert.equal(gate.ok, false)
  assert.equal(gate.code, 'index-missing', '缺水位应优先于版本不符')
  assert.match(gate.reason, /无水位|缺失/)
  store.close()

  // 空原文 + 无水位 + 版本不符：没有可缺失的原文，版本问题仍应暴露（不只凭空集放行）。
  const dir2 = dirOf('gate-priority-empty')
  const store2 = openDb(join(dir2, 'frames.db'))
  store2.db.prepare(`UPDATE index_meta SET value = '0' WHERE key = 'index.version'`).run()
  store2.db.prepare(`DELETE FROM index_meta WHERE key = 'indexedThrough'`).run()
  assert.equal(indexGate(store2.db).code, 'index-version')
  store2.close()
})
