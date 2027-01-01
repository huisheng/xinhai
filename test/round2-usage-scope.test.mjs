import '../support/hub-store.mjs'
/** 第二轮审阅 F-10：usage_samples 的轨迹、点开与续轮按调用作用域隔离。 */
import { test, after } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { openDb } from '../lib/store/raw/db/db.js'
import { recordFindSample, attachReadRank, usageScopeKeyFor } from '../lib/hub/usage.js'
import { SIDE } from '../lib/hub/audience.js'
import { latestFindSample, latestOpenFindSampleId } from '../lib/store/ledger.js'

const tmp = mkdtempSync(join(tmpdir(), 'xinhai-r2-usage-'))
after(() => { try { rmSync(tmp, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }) } catch {} })
const hit = (id) => ({ entryId: id, score: 0.3, cover: 0.8 })
function rec(db, scopeKey, id, limit = 1) {
  return recordFindSample(db, { query: '星图环带', hits: [hit(id)], total: 1, totalCandidates: 1, latencyMs: 5, exportTerms: false, scopeKey })
}

test('F10：不同会话作用域的 trace/round 不串，键只含侧别与会话标识', () => {
  assert.equal(usageScopeKeyFor({ side: SIDE.OWNER, sessionId: 's-one' }), 'owner|s-one')
  assert.equal(usageScopeKeyFor({ side: SIDE.GUEST, sessionId: 's-one' }), 'guest|s-one')
  const store = openDb(join(tmp, 'scope.db'))
  try {
    const db = store.db
    const a = rec(db, 'owner|s-one', 'e-a1')
    const a2 = rec(db, 'owner|s-one', 'e-a2')
    const b = rec(db, 'owner|s-two', 'e-b1')
    const g = rec(db, 'guest|s-one', 'e-g1')
    const rows = db.prepare('SELECT id, trace_id, round, scope_key FROM usage_samples ORDER BY id').all()
    const [ra, ra2, rb, rg] = rows
    assert.equal(Number(ra2.round), 2, '同作用域续轮')
    assert.equal(ra2.trace_id, ra.trace_id)
    assert.equal(Number(rb.round), 1, '不同会话从第 1 轮起')
    assert.notEqual(rb.trace_id, ra.trace_id)
    assert.equal(Number(rg.round), 1, '同会话号的访客与主人也不串')
    assert.notEqual(rg.trace_id, ra.trace_id)
    assert.equal(ra.scope_key, 'owner|s-one')
    assert.equal(rb.scope_key, 'owner|s-two')
    assert.equal(rg.scope_key, 'guest|s-one')
    assert.deepEqual(rows.map((r) => r.id), [a, a2, b, g])
  } finally { store.close() }
})

test('F10：read 回挂只更新本作用域最近未点开的样本与内存位次', () => {
  const store = openDb(join(tmp, 'attach.db'))
  try {
    const db = store.db
    rec(db, 'owner|A', 'entry-A')
    rec(db, 'owner|B', 'entry-B')
    // A 的映射里没有 entry-B，即使 B 的样本仍 open 也不得回挂。
    attachReadRank(db, 'entry-B', 'owner|A')
    const rows = () => db.prepare('SELECT id, trace_id, open_rank, adopted FROM usage_samples ORDER BY id').all()
    assert.equal(rows()[1].open_rank, null)
    attachReadRank(db, 'entry-A', 'owner|A')
    assert.equal(Number(rows()[0].open_rank), 1)
    assert.equal(Number(rows()[0].adopted), 1)
    assert.equal(rows()[1].open_rank, null, 'B 仍未点开')
    attachReadRank(db, 'entry-B', 'owner|B')
    assert.equal(Number(rows()[1].open_rank), 1)
    // A 已点开后不再更新；若同作用域又查一次，优先更新最新未点开样本。
    const firstId = rows()[0].id
    rec(db, 'owner|A', 'entry-A2')
    attachReadRank(db, 'entry-A2', 'owner|A')
    const after = rows()
    assert.equal(after.length, 3)
    assert.equal(after.find((r) => r.id === firstId).open_rank, 1)
    assert.equal(Number(after[2].open_rank), 1, '同作用域新 find 被点开')
    assert.equal(Number(after[2].adopted), 1)
    assert.equal(latestFindSample(db, 'never-seen') ?? null, null)
    assert.equal(latestOpenFindSampleId(db, 'never-seen') ?? null, null)
  } finally { store.close() }
})

test('F10：旧库缺 scope_key（且/或无 adopted）时由开库迁移补列，旧行保留但不混进新作用域', async () => {
  const path = join(tmp, 'legacy.db')
  const raw = new DatabaseSync(path)
  raw.exec("CREATE TABLE usage_samples (id INTEGER PRIMARY KEY AUTOINCREMENT, at INTEGER, visitor_id TEXT, trace_id TEXT, round INTEGER, action TEXT, term_count INTEGER, unique_len INTEGER, hit_count INTEGER, candidate_k INTEGER, top3 TEXT, open_rank INTEGER, latency_ms INTEGER, terms TEXT, adopted INTEGER)")
  raw.prepare("INSERT INTO usage_samples(at,trace_id,round,action,adopted) VALUES(?,?,?,?,?)").run(1, 'old-trace', 9, 'find', 1)
  raw.close()
  const store = openDb(path)
  try {
    const db = store.db
    const cols = db.prepare('PRAGMA table_info(usage_samples)').all().map((c) => c.name)
    assert.ok(cols.includes('scope_key'))
    assert.ok(cols.includes('adopted'))
    assert.equal(latestFindSample(db, 'owner|new') ?? null, null, '旧 NULL 行不属于新作用域')
    assert.equal(latestOpenFindSampleId(db, 'owner|new') ?? null, null)
    rec(db, 'owner|new', 'entry-new')
    const added = db.prepare("SELECT scope_key, round, adopted FROM usage_samples WHERE trace_id != 'old-trace'").get()
    assert.equal(added.scope_key, 'owner|new')
    assert.equal(Number(added.round), 1)
    assert.equal(added.adopted, null)
    const old = db.prepare("SELECT scope_key, adopted FROM usage_samples WHERE trace_id = 'old-trace'").get()
    assert.equal(old.scope_key, null)
    assert.equal(Number(old.adopted), 1)
  } finally { store.close() }
})