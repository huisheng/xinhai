import '../support/hub-store.mjs'
/**
 * T-535 判定纯函数（evaluateGate）单测 + search 回归。
 *
 * 纯函数：门槛过 / 不过、放宽轮、放宽后仍空、无候选、降级码、不接正文（可重算、无状态）。
 * search：首轮过门、放宽轮、放宽仍空、索引缺失降级、零实词早退降级、输出字段、时间预算账。
 */

import { test, before, after } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { openDb } from '../lib/store/raw/db/db.js'
import { parseSession } from '../lib/store/hinge/process/parse.js'
import { ingestSession } from '../lib/store/hinge/index.js'
import { search, evaluateGate } from '../lib/hub/scan/exact.js'

let tmp
let store
let db

const TH = { minScore: 0.2, relaxFactor: 0.5 }
const line = (obj) => JSON.stringify(obj)
const makeSession = (id, userText, assistantText, ts) =>
  parseSession(
    [
      line({ type: 'session', id, createdAt: ts, cwd: 'C:/x', agentPreset: 'desktop', data: {} }),
      line({ type: 'turn/start', seq: 1, time: ts, data: { turn: 1 } }),
      line({ type: 'user/message', seq: 2, time: ts + 1000, data: { source: { kind: 'user' }, content: [{ type: 'text', text: userText }] } }),
      line({ type: 'assistant/message', seq: 3, time: ts + 2000, data: { turn: 1, message: { content: [{ type: 'text', text: assistantText }] } } }),
    ].join('\n'),
    { id },
  )

before(() => {
  tmp = mkdtempSync(join(tmpdir(), 'xinhai-t535-'))
  store = openDb(join(tmp, 'frames.db'))
  db = store.db
  ingestSession(db, makeSession('t535-a', '帮我看下星图的环带结构', '好的，环带分内外两层。', 1733452800000))
  ingestSession(db, makeSession('t535-b', '今天中午吃饭了', '记下了。', 1733452810000))
  ingestSession(db, makeSession('t535-c', '星图环带在秋天更清楚', '外环偏暖。', 1733452820000))
})

after(() => {
  try { store?.close() } catch { /* 已关 */ }
  try { rmSync(tmp, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }) } catch { /* Windows 残留连接 */ }
})

const gateScoresOf = (r) => r.internals.scoredAll.map((s) => s.gateScore)

test('evaluateGate：首轮过门 → 就地收口、不放宽、无降级', () => {
  const d = evaluateGate({ candidateCount: 2, gateScores: [0.25, 0.2] }, TH)
  assert.deepEqual(d, { stop: true, relax: false, degrade: '' })
  assert.deepEqual(Object.keys(d).sort(), ['degrade', 'relax', 'stop'])
})

test('evaluateGate：首轮空、放宽线有人过门 → relax（恰在放宽线上也算过）', () => {
  assert.deepEqual(evaluateGate({ candidateCount: 2, gateScores: [0.19, 0.1] }, TH), {
    stop: false, relax: true, degrade: '',
  })
  const onLine = TH.minScore * TH.relaxFactor
  assert.equal(evaluateGate({ candidateCount: 1, gateScores: [onLine] }, TH).relax, true)
})

test('evaluateGate：首轮空、放宽后仍空 → relaxed 不算放宽过，就地收口', () => {
  assert.deepEqual(evaluateGate({ candidateCount: 2, gateScores: [0.09, 0] }, TH), {
    stop: true, relax: false, degrade: '',
  })
})

test('evaluateGate：无候选不进放宽轮；candidateCount 缺省按 gateScores 长度；relaxFactor=1 等于不放宽', () => {
  assert.deepEqual(evaluateGate({ candidateCount: 0, gateScores: [] }, TH), { stop: true, relax: false, degrade: '' })
  assert.deepEqual(evaluateGate({}, TH), { stop: true, relax: false, degrade: '' })
  assert.equal(evaluateGate({ gateScores: [0.19] }, TH).relax, true, '缺省候选数 = gateScores.length')
  assert.equal(evaluateGate({ candidateCount: 1, gateScores: [0.19] }, { minScore: 0.2, relaxFactor: 1 }).relax, false)
})

test('evaluateGate：降级码——上游优先、fellBack 兜底 index-missing、indexGate 按码', () => {
  assert.equal(evaluateGate({ candidateCount: 1, gateScores: [0.3], degraded: 'index-stale' }, TH).degrade, 'index-stale')
  assert.equal(evaluateGate({ candidateCount: 1, gateScores: [0.3], fellBack: true }, TH).degrade, 'index-missing')
  assert.equal(
    evaluateGate({ candidateCount: 1, gateScores: [0.3], degraded: 'index-stale', fellBack: true }, TH).degrade,
    'index-stale',
    '已有码不被兜底盖掉',
  )
  assert.equal(evaluateGate({ indexOk: false, indexCode: 'index-version' }, TH).degrade, 'index-version')
  assert.equal(evaluateGate({ indexOk: false }, TH).degrade, 'index-missing')
  assert.equal(evaluateGate({ indexOk: true, indexCode: '' }, TH).degrade, '')
})

test('evaluateGate：只吃数 / 布尔 / 枚举——不接正文、不读时钟环境、不改入参、可重算', () => {
  const signal = Object.freeze({ candidateCount: 1, gateScores: Object.freeze([0.19]), degraded: '' })
  const thresholds = Object.freeze({ ...TH })
  const first = evaluateGate(signal, thresholds)
  const withText = evaluateGate({ ...signal, hits: [{ textNorm: '星图环带' }], text: '星图环带', query: '星图环带' }, thresholds)
  assert.deepEqual(withText, first, '附带的正文 / 命中数组不参与判定')
  assert.deepEqual(evaluateGate(signal, thresholds), first, '同一入参重算同一结论（无状态）')
  const src = evaluateGate.toString()
  for (const forbidden of ['Date.now', 'process.', 'readFile', 'textNorm', 'hits']) {
    assert.ok(!src.includes(forbidden), `evaluateGate 源码不应出现 ${forbidden}`)
  }
})

const OUT_KEYS = [
  'hits', 'total', 'totalCandidates', 'relaxed', 'topScore', 'topGateScore', 'tailScore',
  'maxCover', 'internals', 'degraded', 'budgetCut', 'cost', 'query', 'timings',
]

test('search 回归：首轮过门（含门槛恰等于最高判定分）→ relaxed=false，排序与输出字段不变', () => {
  const base = search(db, '星图环带', { limit: 50, debugInternals: true })
  assert.ok(base.hits.length > 0)
  assert.equal(base.relaxed, false)
  assert.equal(base.degraded, '')
  assert.equal(base.total, base.hits.length)
  assert.equal(base.totalCandidates, base.internals.scoredAll.length)
  assert.deepEqual(Object.keys(base).sort(), [...OUT_KEYS].sort())

  const top = Math.max(...gateScoresOf(base))
  const r = search(db, '星图环带', { limit: 50, minScore: top, relaxFactor: 0.5, debugInternals: true })
  assert.equal(r.relaxed, false, '>= 门槛算过门，不该再走放宽轮')
  assert.ok(r.hits.length > 0)
  assert.ok(r.hits.every((h) => h.gateScore >= top))
  assert.equal(r.total, r.hits.length)
  for (let i = 1; i < r.hits.length; i++) assert.ok(r.hits[i - 1].score >= r.hits[i].score, '按 score 降序')
})

test('search 回归：首轮空 → 放宽轮 relaxed=true，命中 / 门槛与纯函数结论一致', () => {
  const base = search(db, '星图环带', { limit: 50, minScore: 0, debugInternals: true })
  const gates = gateScoresOf(base)
  const top = Math.max(...gates)
  const minScore = top * 1.01
  const relaxFactor = 0.5
  const r = search(db, '星图环带', { limit: 50, minScore, relaxFactor, debugInternals: true })
  assert.equal(r.relaxed, true)
  assert.ok(r.hits.length > 0)
  assert.ok(!r.hits.some((h) => h.gateScore >= minScore), '首轮确实无人过门')
  assert.ok(r.hits.every((h) => h.gateScore >= minScore * relaxFactor))
  assert.equal(r.internals.relaxedThreshold, minScore * relaxFactor)
  assert.equal(r.internals.minScore, minScore)
  const topGateId = base.internals.scoredAll.find((s) => s.gateScore === top)?.entryId
  assert.ok(r.hits.some((h) => h.entryId === topGateId), '最高判定分那条应靠放宽线回来')
  const d = evaluateGate({ candidateCount: r.totalCandidates, gateScores: gates, degraded: r.degraded }, { minScore, relaxFactor })
  assert.deepEqual(d, { stop: false, relax: true, degrade: '' })
  assert.equal(d.relax, r.relaxed)
})

test('search 回归：首轮空、放宽后仍空 → relaxed=false、零命中、候选数不丢', () => {
  const base = search(db, '星图环带', { limit: 50, minScore: 0, debugInternals: true })
  const top = Math.max(...gateScoresOf(base))
  const r = search(db, '星图环带', { limit: 50, minScore: top * 100, relaxFactor: 0.5, debugInternals: true })
  assert.equal(r.totalCandidates, base.totalCandidates)
  assert.equal(r.total, 0)
  assert.equal(r.hits.length, 0)
  assert.equal(r.relaxed, false, '放宽后仍空不算放宽过')
  assert.equal(r.topScore, undefined)
  assert.equal(r.topGateScore, null)
  assert.equal(r.maxCover, 0)
  const d = evaluateGate({ candidateCount: r.totalCandidates, gateScores: gateScoresOf(base) }, { minScore: top * 100, relaxFactor: 0.5 })
  assert.deepEqual(d, { stop: true, relax: false, degrade: '' })
})

test('search 回归：索引缺失 → degraded=index-missing，仍出结果；零实词早退同样带回降级码', () => {
  const zeroFast = search(db, '你')
  assert.equal(zeroFast.degraded, '')
  assert.equal(zeroFast.cost.path, 'index')
  assert.equal(zeroFast.relaxed, false)
  assert.equal(zeroFast.total, 0)

  const dir = mkdtempSync(join(tmp, 'noindex-'))
  const first = openDb(join(dir, 'frames.db'))
  ingestSession(first.db, makeSession('t535-noindex', '星图环带分内外两层', '内环偏冷色。', 1733452830000))
  const fast = search(first.db, '星图环带', { limit: 20 })
  assert.equal(fast.degraded, '')
  assert.ok(fast.hits.length > 0)
  const indexPath = first.indexPath
  first.close()
  for (const suffix of ['', '-wal', '-shm']) rmSync(indexPath + suffix, { force: true, maxRetries: 5, retryDelay: 50 })
  const second = openDb(join(dir, 'frames.db'))
  const slow = search(second.db, '星图环带', { limit: 20 })
  assert.equal(slow.degraded, 'index-missing')
  assert.equal(slow.cost.path, 'table')
  assert.ok(slow.hits.length > 0)
  assert.deepEqual(slow.hits.map((h) => h.entryId).sort(), fast.hits.map((h) => h.entryId).sort())
  const zeroSlow = search(second.db, '你')
  assert.equal(zeroSlow.degraded, 'index-missing')
  assert.equal(zeroSlow.cost.path, 'table')
  assert.equal(zeroSlow.hits.length, 0)
  second.close()
})

test('search 回归：时间预算账仍只写 budgetCut，不改 degraded（索引语义）', () => {
  const free = search(db, '星图环带', { limit: 10 })
  const tight = search(db, '星图环带', { limit: 10, timeBudget: 1 })
  assert.ok(Array.isArray(tight.budgetCut))
  assert.equal(tight.degraded, '')
  assert.equal(tight.totalCandidates, free.totalCandidates)
  if (tight.budgetCut.length > 0) {
    assert.deepEqual(tight.hits.map((h) => h.entryId).sort(), free.hits.map((h) => h.entryId).sort())
  }
})

