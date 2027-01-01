import '../support/hub-store.mjs'
/** T-86：弱命中判定留痕——结构化、零正文/零原句、可查、旧库兼容。 */
import { test, before, after } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { openDb } from '../lib/store/raw/db/db.js'
import { ensureQueryLogDecisionCol } from '../lib/store/raw/db/schema.js'
import { logQuery } from '../lib/store/log.js'
import { parseSession } from '../lib/store/hinge/process/parse.js'
import { ingestSession } from '../lib/store/hinge/index.js'
import { buildFindDecisionTrace, recentDecisionTraces, decisionReportLines, DECISION_REASONS, DECISION_TRACE_VERSION, DECISION_MAX_TRACED_HITS } from '../lib/hub/decision-trace.js'
import { diagReportLines } from '../lib/hub/report.js'
import { buildState } from '../lib/zhongshu/ui/panel.js'
import { apply } from '../lib/zhongshu/index.js'
import { ALL_FEATURES_ON, resolveConfig } from '../lib/store/config.js'

const SECRET_QUERY = '绝密查询原句甲'
const SECRET_BODY = '绝密命中正文乙'
let tmp
before(() => { tmp = mkdtempSync(join(tmpdir(), 'xinhai-t86-')) })
after(() => { rmSync(tmp, { recursive: true, force: true }) })

const HIT = {
  entryId: 'entry-secret-id', text: SECRET_BODY, textNorm: SECRET_BODY, excerpt: SECRET_BODY,
  gateScore: 0.35, score: 0.48, cover: 0.25, queryTermN: 4, baseHits: 1, synHits: 0,
}
const RESULT = {
  ok: true, status: 'hit', relaxed: false, total: 1, totalCandidates: 7, topScore: 0.48, tailScore: 0.48,
  hits: [HIT], query: { terms: [SECRET_QUERY], expansions: [] }, text: SECRET_BODY,
}
const CTX = { minScore: 0.3, weakBand: 1.4, relaxFactor: 1, coverageHardLine: 0.5, coverageTagFloor: 0.3, marginGap: 0.25, tier: 'full' }

test('buildFindDecisionTrace：命中但贴线 / 覆盖不足 / 放宽 / 整批弱 / 缺分各有可读理由码', () => {
  const t = buildFindDecisionTrace(RESULT, CTX)
  assert.equal(t.v, DECISION_TRACE_VERSION)
  assert.equal(t.status, 'hit')
  assert.deepEqual(t.reasons, [DECISION_REASONS.HIT_ACCEPTED])
  assert.deepEqual(t.hits[0].reasons, [DECISION_REASONS.WEAK_SCORE_BAND, DECISION_REASONS.LOW_QUERY_COVERAGE])
  assert.equal(t.gate.minScore, 0.3); assert.equal(t.gate.tier, 'full')
  assert.equal(t.hits[0].gateScore, 0.35); assert.equal(t.hits[0].baseHits, 1); assert.equal(t.hits[0].queryTermN, 4)
  const relaxed = buildFindDecisionTrace({ ...RESULT, relaxed: true, hits: [{ ...HIT, gateScore: 0.2, queryTermN: 4, baseHits: 4 }] }, { ...CTX, relaxFactor: 0.6 })
  assert.ok(relaxed.reasons.includes(DECISION_REASONS.RELAXED_ACCEPTED))
  assert.ok(relaxed.hits[0].reasons.includes(DECISION_REASONS.RELAXED_ACCEPTED))
  assert.equal(relaxed.gate.acceptedFloor, 0.18)
  const weakBatch = buildFindDecisionTrace({ ...RESULT, status: 'empty' }, CTX)
  assert.equal(weakBatch.status, 'empty')
  assert.deepEqual(weakBatch.reasons, [DECISION_REASONS.WEAK_BATCH_COVERAGE, DECISION_REASONS.EMPTY_NO_USABLE_HIT])
  const missing = buildFindDecisionTrace({ ...RESULT, hits: [{ ...HIT, gateScore: undefined, score: undefined }] }, CTX)
  assert.ok(missing.hits[0].reasons.includes(DECISION_REASONS.SCORE_MISSING))
  const degraded = buildFindDecisionTrace({ ...RESULT, degraded: 'index-missing' }, CTX)
  assert.equal(degraded.flags.degraded, 'index-missing')
  assert.ok(degraded.reasons.includes('degraded:index-missing'))
  const empty = buildFindDecisionTrace({ ok: true, status: 'empty', hits: [], total: 0, totalCandidates: 0 }, CTX)
  assert.deepEqual(empty.reasons, [DECISION_REASONS.EMPTY_NO_USABLE_HIT])
})

test('判定留痕零落入：不含原句、正文、摘录、查询项与条目 id，最多前 10 条', () => {
  const trace = buildFindDecisionTrace(RESULT, CTX)
  const json = JSON.stringify(trace)
  for (const forbidden of [SECRET_QUERY, SECRET_BODY, 'entry-secret-id', 'terms']) assert.equal(json.includes(forbidden), false, forbidden)
  const many = { ...RESULT, hits: Array.from({ length: 30 }, (_, i) => ({ ...HIT, gateScore: 0.3 + i / 100 })) }
  const t = buildFindDecisionTrace(many, CTX)
  assert.equal(DECISION_MAX_TRACED_HITS, 10)
  assert.equal(t.hits.length, 10); assert.equal(t.counts.tracedHits, 10); assert.equal(t.counts.shownHits, 30); assert.equal(t.hits[0].rank, 1)
  assert.equal(t.hits[9].rank, 10)
  const noHits = buildFindDecisionTrace({ ...RESULT, hits: undefined }, CTX)
  assert.equal(noHits.counts.shownHits, 0)
})

test('旧库补 decision 列幂等；日志 note 与 query 原存法不动，旧行不回填', () => {
  const db = new DatabaseSync(join(tmp, 'legacy.db'))
  try {
    db.exec('CREATE TABLE query_log (id INTEGER PRIMARY KEY AUTOINCREMENT, at INTEGER, query TEXT, action TEXT, hitCount INTEGER, latencyMs INTEGER, note TEXT, sessionId TEXT, side TEXT, topIds TEXT)')
    db.prepare('INSERT INTO query_log(at, query, action, hitCount, latencyMs, note) VALUES(?, ?, ?, ?, ?, ?)').run(1, '旧原句', 'list', 0, 2, '旧 note')
    const m1 = ensureQueryLogDecisionCol(db); assert.equal(m1.migrated, true)
    const m2 = ensureQueryLogDecisionCol(db); assert.equal(m2.migrated, false); assert.equal(m2.reason, 'already-has-decision')
    const old = db.prepare('SELECT * FROM query_log WHERE id=1').get(); assert.equal(old.decision, null); assert.equal(old.query, '旧原句')
    const trace = buildFindDecisionTrace(RESULT, CTX)
    const ok = logQuery(db, { query: SECRET_QUERY, action: 'find', hitCount: 1, latencyMs: 3, note: 'sc=1,r=2', decision: trace })
    assert.equal(ok, true)
    const row = db.prepare("SELECT query, note, decision FROM query_log WHERE action='find'").get()
    assert.equal(row.query, SECRET_QUERY, '既有 query 列按原设计保留，未改存法')
    assert.equal(row.note, 'sc=1,r=2', 'note 既有格式一字未动')
    for (const forbidden of [SECRET_QUERY, SECRET_BODY, 'note']) assert.equal(row.decision.includes(forbidden), false, forbidden)
    assert.equal(JSON.parse(row.decision).v, 1)
  } finally { db.close() }
})

test('logQuery 兼容未迁移 decision 的老库：丢留痕仍记日志，T-140 列不丢', () => {
  const db = new DatabaseSync(join(tmp, 'old-log.db'))
  try {
    db.exec('CREATE TABLE query_log (id INTEGER PRIMARY KEY AUTOINCREMENT, at INTEGER, query TEXT, action TEXT, hitCount INTEGER, latencyMs INTEGER, note TEXT, sessionId TEXT, side TEXT, topIds TEXT)')
    const trace = buildFindDecisionTrace(RESULT, CTX)
    assert.equal(logQuery(db, { query: '老库查询', action: 'find', hitCount: 1, latencyMs: 1, note: 'ok', sessionId: 's1', side: 'owner', topIds: ['e1'], decision: trace }), true)
    const row = db.prepare('SELECT sessionId, side, topIds FROM query_log').get()
    assert.deepEqual({ ...row }, { sessionId: 's1', side: 'owner', topIds: 'e1' })
  } finally { db.close() }
})

test('新库迁移 + 只读读取器：面板状态 / 诊断报告可见，坏 JSON 不抛也不泄原句', () => {
  const opened = openDb(join(tmp, 'reader.db'))
  try {
    const db = opened.db
    const cols = db.prepare('PRAGMA table_info(query_log)').all().map((r) => r.name); assert.ok(cols.includes('decision'))
    const trace = buildFindDecisionTrace(RESULT, CTX)
    logQuery(db, { query: SECRET_QUERY, action: 'find', hitCount: 1, latencyMs: 4, note: 'note-keep', sessionId: 's', side: 'owner', topIds: ['entry-secret-id'], decision: trace })
    db.prepare("INSERT INTO query_log(at, query, action, hitCount, latencyMs, note, decision) VALUES(1, ?, 'find', 0, 0, '', 'not-json')").run(SECRET_QUERY)
    const rows = recentDecisionTraces(db)
    assert.equal(rows.length, 1); assert.equal(rows[0].status, 'hit'); assert.deepEqual(rows[0].trace.reasons, ['hit:accepted'])
    const visible = JSON.stringify(rows); for (const forbidden of [SECRET_QUERY, SECRET_BODY, 'entry-secret-id']) assert.equal(visible.includes(forbidden), false, forbidden)
    const lines = decisionReportLines(db)
    assert.ok(lines[0].includes('判定留痕（T-86')); assert.ok(lines.join('\n').includes('hit:accepted'))
    assert.equal(lines.join('\n').includes(SECRET_QUERY), false)
    assert.equal(lines.join('\n').includes(SECRET_BODY), false)
    const rep = diagReportLines(db, { settings: {}, paths: {}, now: 123 }).join('\n')
    assert.ok(rep.includes('判定留痕（T-86'))
    const cfg = resolveConfig({})
    const state = buildState({ cfg, store: { db }, paths: {}, registeredTools: [], storeReason: '' })
    assert.equal(state.db.decisions.length, 1); assert.equal(state.db.decisions[0].trace.v, 1)
  } finally { opened.close() }
})

test('完整工具出口：find 日志带决策，list 不带；面板可追到真实一条，留痕无原句/正文', async () => {
  const dataDir = join(tmp, 'trace-tool')
  const opened = openDb(join(dataDir, 'frames.db'))
  const START = Date.parse('2025-02-02T02:00:00Z')
  const lines = [
    JSON.stringify({ type: 'session', id: 'session-trace', createdAt: START, cwd: 'C:/x', agentPreset: 'desktop', data: {} }),
    JSON.stringify({ type: 'turn/start', seq: 1, time: START, data: { turn: 1 } }),
    JSON.stringify({ type: 'user/message', seq: 2, time: START + 1000, data: { source: { kind: 'user' }, content: [{ type: 'text', text: `${SECRET_QUERY} 星图环带记着灯色` }] } }),
    JSON.stringify({ type: 'assistant/message', seq: 3, time: START + 2000, data: { turn: 1, message: { content: [{ type: 'text', text: `${SECRET_BODY} 星图环带是青色` }] } } }),
  ]
  ingestSession(opened.db, parseSession(lines.join('\n'), { id: 'session-trace' }))
  opened.close()
  const registered = []
  const ctx = { logger: { warn() {}, info() {}, error() {} }, tools: { register(def) { registered.push(def) } } }
  const app = apply(ctx, { dataDir, features: ALL_FEATURES_ON, logging: { queryLogEnabled: true } })
  try {
    const def = registered.find((d) => d.name === 'xh_suliu'); assert.ok(def)
    const exec = { agent: { session: { id: 'qqb-p-trace', header: { id: 'qqb-p-trace', cwd: 'C:/x', agentPreset: 'standard' } } } }
    const out = await def.execute({ action: 'find', query: SECRET_QUERY }, exec)
    assert.equal(out.ok, true, out.note); assert.ok(out.status === 'hit' || out.status === 'empty')
    assert.equal(JSON.stringify(out).includes('"decision"'), false, '留痕只进日志，不塞回工具输出')
    const listed = await def.execute({ action: 'list' }, exec); assert.equal(listed.ok, true)
    const check = openDb(join(dataDir, 'frames.db'))
    const store = { db: check.db }
    const db = store.db
    try {
    const row = db.prepare("SELECT query, note, decision FROM query_log WHERE action='find' ORDER BY id DESC LIMIT 1").get()
    assert.equal(row.query, SECRET_QUERY); assert.ok(row.decision); assert.equal(row.decision.includes(SECRET_QUERY), false)
    assert.equal(row.decision.includes(SECRET_BODY), false); assert.equal(row.decision.includes('灯色'), false); assert.equal(row.decision.includes('青色'), false)
    const trace = JSON.parse(row.decision); assert.equal(trace.v, 1); assert.equal(trace.action, 'find'); assert.ok(Array.isArray(trace.reasons))
    assert.ok(!String(row.note).includes('"reasons"'))
    const listedRow = db.prepare("SELECT decision FROM query_log WHERE action='list' ORDER BY id DESC LIMIT 1").get()
    assert.equal(listedRow.decision, null, '只有 find 写判定留痕')
    const state = buildState({ cfg: app.cfg ?? resolveConfig({ features: ALL_FEATURES_ON }), store, paths: app.paths ?? {}, registeredTools: [def], storeReason: '' })
    assert.ok(state.db.decisions.length >= 1); assert.equal(state.db.decisions[0].action, 'find')
    } finally { check.close() }
  } finally { app.close?.() }
})
