import '../support/hub-store.mjs'
/**
 * T-104：trigram 覆盖度走已水合正文直算（不再批量装载 ix.trigrams），旧集合路径保真对拍。
 *
 * (a) scoreCandidate：triSet=trigrams(textNorm) 旧路 vs triSet=null 正文直算，全部字段逐位全等；
 * (b) 代理对 / U+FFFD 查询仍走旧 db/trigrams 装载 fallback，普通查询不设 triSet 不查大表；
 * (c) 合成库端到端：search 输出（排序 / hits / 字段 / internals）与旧集合路径参考完全一致；
 * (d) 正常预算 budgetCut 无 'trigram'；时间耗尽时 entity / recallBoost 旧预算行为仍在。
 */

import { test, before, after } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { openDb } from '../lib/store/raw/db/db.js'
import { parseSession } from '../lib/store/hinge/process/parse.js'
import { ingestSession } from '../lib/store/hinge/index.js'
import { refreshLibraryMeta, readLibraryMeta, aggregateLibraryStats } from '../lib/store/state.js'
import { search, evaluateGate, trigramNeedsLegacyLoad } from '../lib/hub/scan/exact.js'
import { scoreCandidate } from '../lib/hub/scan/score.js'
import { prepareQuery, trigrams } from '../lib/hub/text/query.js'
import { collapseClusters } from '../lib/hub/scan/cluster.js'
import { INDEX_ALIAS } from '../lib/store/index-file.js'
import { DEFAULTS, ALL_FEATURES_ON, relevanceTierFor } from '../lib/store/config.js'

let tmp
let store
let db
let astralStore
let astralDb

const TS = 1733452800000
const line = (o) => JSON.stringify(o)
const Q_OPTS = { dropCoveredSingle: ALL_FEATURES_ON.dropCoveredSingleEnabled }

function makeSession(id, texts, cwd = 'C:/g', ts = TS) {
  const rows = [line({ type: 'session', id, createdAt: ts, cwd, agentPreset: 'desktop', data: {} })]
  let seq = 1
  texts.forEach((text, i) => {
    const t = ts + i * 1000
    rows.push(line({ type: 'turn/start', seq: seq++, time: t, data: { turn: i + 1 } }))
    rows.push(line({ type: 'user/message', seq: seq++, time: t + 200, data: { source: { kind: 'user' }, content: [{ type: 'text', text }] } }))
  })
  return parseSession(rows.join('\n'), { id })
}

before(() => {
  tmp = mkdtempSync(join(tmpdir(), 'xinhai-t104-'))
  store = openDb(join(tmp, 'frames.db'))
  db = store.db
  ingestSession(db, makeSession('t104-g1', [
    '星图环带分内外两层怎么区分',
    '星图环带分内外两层怎么区分',
    '星图环带在秋天更清楚，外环偏暖，内环偏冷。',
    '星图环带在冬天也一样清楚。',
    '今天中午吃饭了',
  ], 'C:/g', 1733452800000))
  ingestSession(db, makeSession('t104-g2', [
    '星图环带在另一个群里说过',
    '环带的宽度和颜色怎么量',
  ], 'C:/g', 1733452900000))
  ingestSession(db, makeSession('t104-p', [
    '星图环带在私聊里说过一次',
    '我比较关心环带的宽度和颜色',
  ], 'C:/p', 1733453000000))
  refreshLibraryMeta(db)

  astralStore = openDb(join(tmp, 'astral.db'))
  astralDb = astralStore.db
  ingestSession(astralDb, makeSession('t104-astral', [
    '星图𠮷野家的环带记录',
    '星图环带的普通记录',
    '星图𠮷野家第二回',
  ], 'C:/astro', 1733452800000))
  refreshLibraryMeta(astralDb)
})

after(() => {
  try { store?.close() } catch { /* 已关 */ }
  try { astralStore?.close() } catch { /* 已关 */ }
  try { rmSync(tmp, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }) } catch { /* Windows 残留连接 */ }
})

// ---------- (a) scoreCandidate 全字段逐位对拍 ----------

const SCORE_TEXTS = [
  '星',
  '星图',
  '星图环',
  '星图环带',
  '星图 环\n带',
  ' 星 图 \n 环 带 ',
  '灯下看星图环带，内外两层。',
  '星图环带分内外两层怎么区分，内环偏冷色，外环偏暖色。'.repeat(4) + '\n\n星图环带尾句',
  '今天中午吃饭了',
  'abc',
  'abc def ghi',
  '星图 abc 环带',
  '星图环带的普通记录',
  '星图𠮷野家的环带记录',
]
const SCORE_QUERIES = [
  '星',
  '图',
  '灯',
  '星图',
  '环带',
  'abc',
  '星图环',
  '图环带',
  '星图环带',
  '星图 环带',
  '星 图 环',
  '星图 环\n带',
  '灯 下 看 星 图 环 带',
  '星图环带 内外 颜色',
  'abc def',
  '那个 星图环带',
  '早啊',
]

function scoreCandFor(textNorm, query) {
  const tfMap = new Map()
  for (const t of [...query.contentTerms, ...query.expansions.map((e) => e.term)]) tfMap.set(t, 1)
  return {
    entryId: 't104-cand',
    textNorm,
    firstSentence: textNorm,
    identity: 'owner',
    chars: textNorm.length,
    tfMap,
    recallBoost: 0.2,
    entitySet: new Set(),
  }
}

function syntheticStats(query) {
  const idf = new Map()
  for (const t of new Set([...query.contentTerms, ...query.expansions.map((e) => e.term)])) {
    idf.set(t, 1.5 + (t.length % 3) * 0.1)
  }
  return { N: 100, avgLen: 14, idf }
}

test('T-104(a) scoreCandidate：旧 triSet 集合路 vs null 正文直算，全部字段 Object.is 全等', () => {
  let checked = 0
  for (const f of [ALL_FEATURES_ON, { ...ALL_FEATURES_ON, genericTermStopEnabled: false }]) {
    for (const raw of SCORE_QUERIES) {
      const q = prepareQuery(raw, undefined, { dropCoveredSingle: f.dropCoveredSingleEnabled })
      const stats = syntheticStats(q)
      for (const textNorm of SCORE_TEXTS) {
        const cand = scoreCandFor(textNorm, q)
        const oldScore = scoreCandidate({ ...cand, triSet: trigrams(textNorm) }, q, stats, { features: f })
        const directScore = scoreCandidate({ ...cand, triSet: null }, q, stats, { features: f })
        const label = `query=${JSON.stringify(raw)} text=${JSON.stringify(textNorm)} genericStop=${f.genericTermStopEnabled}`
        assert.deepEqual(Object.keys(directScore), Object.keys(oldScore), label + ' keys')
        for (const k of Object.keys(oldScore)) {
          assert.ok(Object.is(oldScore[k], directScore[k]), `${label} field ${k}: ${oldScore[k]} !== ${directScore[k]}`)
        }
        checked++
      }
    }
  }
  assert.ok(checked > 400, `matrix 应覆盖足够多组合，实际 ${checked}`)
})

test('T-104(a) 短查询词语义：长度<3 仅整串相等，长度3 用去空白后的 includes', () => {
  const score = (qtext, text, triSet = null) => {
    const q = prepareQuery(qtext, undefined, Q_OPTS)
    const c = scoreCandFor(text, q)
    return scoreCandidate({ ...c, triSet }, q, syntheticStats(q), { features: ALL_FEATURES_ON })
  }
  assert.equal(score('星', '星').trigram, 1)
  assert.equal(score('星', '星图').trigram, 0, '1 字查询不能靠正文 includes 命中长文')
  assert.equal(score('星图', '星图').trigram, 1)
  assert.equal(score('星图', '星图环').trigram, 0, '2 字查询词只能整串相等')
  assert.equal(score('星图环', '星图环').trigram, 1)
  assert.equal(score('星图环带', '星图 环\n带').trigram, 1, '正文去全部空白后 includes')
  assert.equal(score('星图环带', '星图环###带').trigram, 0.5, '非空白分隔不能跨过（只命中首项 星图环）')
})

// ---------- (c) 端到端：旧集合路径参考 ----------

function referenceStats(database, q) {
  const terms = [
    ...new Set([
      ...q.contentTerms,
      ...q.expansions
        .filter((e) => e.kind === 'synonym' || e.kind === 'alias' || e.kind === 'context')
        .map((e) => e.term),
    ]),
  ]
  const cached = readLibraryMeta(database)
  const { N, avgLen } = cached ?? aggregateLibraryStats(database)
  const idf = new Map()
  if (terms.length > 0) {
    const rows = database
      .prepare(`SELECT term, COUNT(DISTINCT entry) AS df FROM ${INDEX_ALIAS}.terms WHERE term IN (${terms.map(() => '?').join(',')}) GROUP BY term`)
      .all(...terms)
    for (const r of rows) idf.set(r.term, Math.log(1 + (N - r.df + 0.5) / (r.df + 0.5)))
  }
  return { N, avgLen, idf }
}

function referenceThresholds(database, options) {
  let automaticGate = null
  if (options.minScore === undefined || options.minScore === null) {
    let n = 1
    try { n = readLibraryMeta(database)?.N ?? aggregateLibraryStats(database)?.N ?? 1 } catch { n = 1 }
    automaticGate = relevanceTierFor(n)
  }
  return {
    minScore: options.minScore ?? automaticGate.minScore,
    relaxFactor: options.relaxFactor ?? (automaticGate ? automaticGate.relaxFactor : DEFAULTS.relevance.relaxFactor),
  }
}

/**
 * 用旧集合路径（triSet = trigrams(textNorm)）按 exact.js 现有管线复算一遍。
 * 候选、召回池、统计、visibility 等输入都来自一次全候选探针（minScore=0，关折叠），
 * 只把打分时的 triSet 换回旧集合，其他字节不变。
 */
function buildReference(database, text, options = {}) {
  const f = options.features ?? ALL_FEATURES_ON
  const q = prepareQuery(text, options.custom, { dropCoveredSingle: f.dropCoveredSingleEnabled })
  const probe = search(database, text, {
    ...options,
    features: { ...f, clusterEnabled: false },
    minScore: 0,
    limit: 1_000_000,
    offset: 0,
    debugInternals: true,
    visible: undefined,
    timeBudget: 0,
  })
  const ids = probe.internals.candidateIds
  const candidates = new Map(probe.hits.map((h) => [h.entryId, h]))
  assert.equal(candidates.size, ids.length, '探针应保住全候选（minScore=0）')
  const stats = referenceStats(database, q)
  const scoreOpts = {
    satK: options.satK,
    features: f,
    bm25: options.bm25,
    fusion: options.fusion,
    identity: options.identity,
    demoteLambda: options.demoteLambda,
    recallBoostBase: options.recallBoostBase,
    phraseIdfFloor: options.phraseIdfFloor,
    tagIdfFloor: options.tagIdfFloor,
  }
  const scoredAll = ids.map((id) => {
    const h = candidates.get(id)
    return scoreCandidate({ ...h, triSet: trigrams(h.textNorm) }, q, stats, scoreOpts)
  })
  const gateOf = (s) => s.gateScore ?? s.score
  // F-01 参考同步：可见性先于门槛与计数，不把隐藏候选送进 evaluateGate / 总数 / 内参。
  const visible = typeof options.visible === 'function' ? options.visible : null
  const visibleIds = visible ? ids.filter((id) => visible(candidates.get(id))) : ids
  const visibleSet = new Set(visibleIds)
  const gatedScored = visible ? scoredAll.filter((s) => visibleSet.has(s.entryId)) : scoredAll
  const { minScore, relaxFactor } = referenceThresholds(database, options)
  const decision = evaluateGate(
    { candidateCount: visibleIds.length, gateScores: gatedScored.map(gateOf), degraded: probe.degraded, fellBack: false },
    { minScore, relaxFactor },
  )
  let scored
  let relaxed = false
  if (decision.stop) scored = gatedScored.filter((s) => gateOf(s) >= minScore)
  else if (decision.relax) {
    scored = gatedScored.filter((s) => gateOf(s) >= minScore * relaxFactor)
    relaxed = true
  } else scored = []

  scored.sort((a, b) => b.score - a.score || b.ts - a.ts)
  for (const s of scored) s.clusterId = candidates.get(s.entryId)?.clusterId

  const admitted = scored
  const droppedIds = []
  const visibleDropped = 0

  const collapsed = f.clusterEnabled ? collapseClusters(admitted, (s) => candidates.get(s.entryId)) : [...admitted]
  const tieEps = Math.max(0, options.tieEps ?? DEFAULTS.relevance.tieEps ?? 0)
  const bandOf = (s) => Math.floor(s.score / tieEps + 1e-9)
  collapsed.sort((a, b) => {
    if (tieEps > 0) {
      const ba = bandOf(a)
      const bb = bandOf(b)
      if (ba !== bb) return bb - ba
      const dBm25 = (b.bm25 ?? 0) - (a.bm25 ?? 0)
      if (dBm25 !== 0) return dBm25
    }
    return b.score - a.score || b.ts - a.ts
  })

  const maxCover = collapsed.reduce((m, c) => Math.max(m, c.cover ?? 1), 0)
  const offset = options.offset ?? 0
  const reqLimit = Number(options.limit)
  const limit = Number.isFinite(reqLimit) && reqLimit > 0 ? Math.floor(reqLimit) : DEFAULTS.budget.resultLimit
  const page = collapsed.slice(offset, offset + limit)
  const hits = page.map((s) => ({ ...candidates.get(s.entryId), ...s }))
  const internals = {
    candidateIds: [...visibleIds],
    scoredAll: gatedScored.map((s) => ({
      entryId: s.entryId,
      score: s.score,
      gateScore: gateOf(s),
      cover: s.cover ?? 1,
      queryTermN: s.queryTermN ?? 0,
      clusterId: s.clusterId,
    })),
    collapsedIds: collapsed.map((c) => c.entryId),
    admittedIds: admitted.map((a) => a.entryId),
    droppedIds,
    visibleDropped,
    relaxedThreshold: minScore * relaxFactor,
    minScore,
  }

  return {
    hits,
    total: collapsed.length,
    totalCandidates: visibleIds.length,
    relaxed,
    topScore: collapsed[0]?.score,
    topGateScore: collapsed[0] ? gateOf(collapsed[0]) : null,
    tailScore: collapsed[collapsed.length - 1]?.score,
    maxCover,
    internals,
    degraded: decision.degrade,
    budgetCut: probe.budgetCut,
    cost: { ...probe.cost, scanned: visibleIds.length, candidates: visibleIds.length, ms: 0 },
    query: {
      terms: q.contentTerms,
      expansions: q.expansions.map((e) => ({ term: e.term, kind: e.kind })),
      aliasAmbiguous: q.aliasAmbiguous ?? [],
    },
  }
}

function assertMatchesReference(actual, reference, label) {
  const actualKeys = Object.keys(actual).filter((k) => k !== 'timings').sort()
  assert.deepEqual(actualKeys, Object.keys(reference).sort(), `${label} 输出键`)
  for (const k of actualKeys) {
    if (k === 'cost') continue
    assert.deepEqual(actual[k], reference[k], `${label} 字段 ${k}`)
  }
  assert.deepEqual({ ...actual.cost, ms: 0 }, reference.cost, `${label} cost（除 ms）`)
  assert.ok(actual.timings && Number.isFinite(actual.timings.score), `${label} timings`)
}

test('T-104(c) 端到端：默认门槛 / 折叠 / 排序与旧集合路径参考完全一致', () => {
  const opt = { limit: 50, debugInternals: true }
  const actual = search(db, '星图环带', opt)
  const reference = buildReference(db, '星图环带', opt)
  assertMatchesReference(actual, reference, 'default')
  assert.ok(actual.hits.length > 0, 'fixture 应有命中')
  assert.equal(actual.relaxed, false)
  assert.equal(actual.degraded, '')
  assert.equal(actual.total, actual.hits.length, 'limit 50 覆盖全结果')
  assert.equal(actual.totalCandidates, actual.internals.candidateIds.length)
  assert.ok(actual.hits.every((h) => h.triSet === null), '正常路 triSet 必须为 null')
  assert.ok(actual.hits.some((h) => (h.clusterSize ?? 1) > 1), 'fixture 应实际触发同簇折叠')
  assert.ok(actual.hits.some((h) => h.textNorm.includes('秋天')))
})

test('T-104(c) 端到端：分页 / 可见性 / 门槛边界 / 放宽 / 全空 / 关折叠 与参考等价', () => {
  const base = search(db, '星图环带', { limit: 50, debugInternals: true })
  const top = Math.max(...base.internals.scoredAll.map((s) => s.gateScore))
  const cases = [
    ['limit-offset', { limit: 2, offset: 1, debugInternals: true }],
    ['visible', { limit: 50, debugInternals: true, visible: (c) => !(c.textNorm ?? '').includes('秋天') }],
    ['at-top', { limit: 50, debugInternals: true, minScore: top, relaxFactor: 0.5 }],
    ['relax', { limit: 50, debugInternals: true, minScore: top * 1.01, relaxFactor: 0.5 }],
    ['empty', { limit: 50, debugInternals: true, minScore: top * 100, relaxFactor: 0.5 }],
    ['cluster-off', { limit: 50, debugInternals: true, features: { ...ALL_FEATURES_ON, clusterEnabled: false } }],
  ]
  for (const [label, opt] of cases) {
    const actual = search(db, '星图环带', opt)
    const reference = buildReference(db, '星图环带', opt)
    assertMatchesReference(actual, reference, label)
    if (label === 'limit-offset') {
      assert.equal(actual.hits.length, 2)
      assert.equal(actual.total, base.total)
      assert.deepEqual(actual.hits.map((h) => h.entryId), reference.hits.map((h) => h.entryId))
    }
    if (label === 'visible') {
      assert.equal(actual.internals.visibleDropped, 0, '隐藏候选不再进入结果内参')
      assert.deepEqual(actual.internals.droppedIds, [])
      assert.ok(actual.totalCandidates < base.totalCandidates, '只数可见候选')
      assert.ok(actual.hits.every((h) => !h.textNorm.includes('秋天')))
    }
    if (label === 'at-top') {
      assert.equal(actual.relaxed, false)
      assert.ok(actual.hits.length > 0)
    }
    if (label === 'relax') {
      assert.equal(actual.relaxed, true)
      assert.ok(actual.hits.length > 0)
    }
    if (label === 'empty') {
      assert.equal(actual.total, 0)
      assert.equal(actual.hits.length, 0)
      assert.equal(actual.topScore, undefined)
      assert.equal(actual.topGateScore, null)
      assert.equal(actual.maxCover, 0)
    }
    if (label === 'cluster-off') {
      assert.ok(actual.hits.every((h) => h.clusterSize === undefined))
    }
  }
})

test('T-104(c) 端到端：泛词停用（scoreTrigramSet）与 debugInternals 字段也与参考一致', () => {
  const opt = { limit: 50, debugInternals: true }
  const actual = search(db, '那个 星图环带', opt)
  const reference = buildReference(db, '那个 星图环带', opt)
  assertMatchesReference(actual, reference, 'generic-stop')
  assert.ok(actual.hits.length > 0)
  assert.ok(actual.hits.every((h) => h.triSet === null))
  assert.equal(actual.internals.visibleDropped, 0)
  assert.deepEqual(actual.internals.droppedIds, [])
})

// ---------- (b) 代理对 / U+FFFD 旧装载 fallback ----------

function countTrigramSelects(database, run) {
  let count = 0
  const proxy = new Proxy(database, {
    get(target, prop) {
      if (prop === 'prepare') {
        return (sql, ...rest) => {
          if (String(sql).includes('ix.trigrams')) count += 1
          return target.prepare(sql, ...rest)
        }
      }
      const value = Reflect.get(target, prop, target)
      return typeof value === 'function' ? value.bind(target) : value
    },
  })
  const result = run(proxy)
  return { result, count }
}

test('T-104(b) 触发条件：trigramSet / scoreTrigramSet 的代理对码元或 U+FFFD 都算', () => {
  assert.equal(trigramNeedsLegacyLoad({ trigramSet: new Set(['星图𠮷']), scoreTrigramSet: new Set(['abc']) }), true)
  assert.equal(trigramNeedsLegacyLoad({ trigramSet: new Set(['abc']), scoreTrigramSet: new Set(['星图𠮷']) }), true)
  assert.equal(trigramNeedsLegacyLoad({ trigramSet: new Set(['abc']), scoreTrigramSet: new Set(['a\uFFFD']) }), true)
  assert.equal(trigramNeedsLegacyLoad({ trigramSet: new Set(['abc']), scoreTrigramSet: new Set(['abc']) }), false)
  assert.equal(trigramNeedsLegacyLoad({ trigramSet: new Set(), scoreTrigramSet: new Set() }), false)
  assert.equal(trigramNeedsLegacyLoad(null), false)
  assert.equal(trigramNeedsLegacyLoad(prepareQuery('星图𠮷', undefined, Q_OPTS)), true)
  assert.equal(trigramNeedsLegacyLoad(prepareQuery('星图环带', undefined, Q_OPTS)), false)
})

test('T-104(b) 普通查询不 SELECT ix.trigrams、triSet=null；代理对查询走旧批量装载 fallback', () => {
  const normalCount = countTrigramSelects(astralDb, (d) => search(d, '星图环带', { limit: 50, debugInternals: true }))
  assert.equal(normalCount.count, 0, '正常快路不应命中 ix.trigrams')
  const normal = normalCount.result
  assert.ok(normal.hits.length > 0)
  assert.ok(normal.hits.every((h) => h.triSet === null))
  assert.ok(!normal.budgetCut.includes('trigram'))

  const legacyCount = countTrigramSelects(astralDb, (d) => search(d, '星图𠮷', { limit: 50, debugInternals: true }))
  assert.ok(legacyCount.count > 0, '代理对查询应走旧 ix.trigrams 批量装载')
  const legacy = legacyCount.result
  assert.ok(legacy.hits.length > 0)
  const q = prepareQuery('星图𠮷', undefined, Q_OPTS)
  const qset = q.scoreTrigramSet ?? q.trigramSet
  for (const h of legacy.hits) {
    assert.ok(h.triSet instanceof Set, 'fallback 后 triSet 应被设回 Set')
    assert.ok(h.triSet.size > 0, 'fallback 集合应非空')
    let hit = 0
    for (const g of qset) if (h.triSet.has(g)) hit += 1
    assert.equal(h.trigram, hit / qset.size, 'fallback 的 trigram 应按旧集合交集计算')
  }
})

// ---------- (d) 预算正常 / 时间耗尽 ----------

function withExhaustedClock(run) {
  const realNow = Date.now
  let calls = 0
  Date.now = () => (calls++ === 0 ? 1_000_000 : 2_000_000)
  try { return run() } finally { Date.now = realNow }
}

test('T-104(d) 正常预算 budgetCut 无 trigram；时间耗尽时只剩 entity 可选段旧行为，历史回声不再参与', () => {
  const free = search(db, '星图环带', { limit: 50, debugInternals: true })
  assert.deepEqual(free.budgetCut, [])
  assert.ok(!free.budgetCut.includes('trigram'))

  const all = search(db, '星图环带', { limit: 50, minScore: 0, debugInternals: true })
  const tight = withExhaustedClock(() => search(db, '星图环带', { limit: 50, minScore: 0, timeBudget: 1, debugInternals: true }))
  assert.equal(tight.degraded, '')
  assert.ok(tight.budgetCut.includes('entity'), 'entity 旧预算行为应仍在')
  assert.equal(tight.budgetCut.includes('recallBoost'), false, 'F-05：历史回声既不读取也不耗预算')
  assert.ok(!tight.budgetCut.includes('trigram'), '正常查询不再把 trigram 放 budgetCut')
  assert.ok(tight.hits.length > 0)
  assert.ok(tight.hits.every((h) => h.triSet === null))
  assert.deepEqual(tight.hits.map((h) => h.entryId).sort(), all.hits.map((h) => h.entryId).sort())

  const legacyFree = search(astralDb, '星图𠮷', { limit: 50, minScore: 0, debugInternals: true })
  const legacyTight = withExhaustedClock(() => search(astralDb, '星图𠮷', { limit: 50, minScore: 0, timeBudget: 1, debugInternals: true }))
  assert.ok(legacyTight.budgetCut.includes('trigram'), '代理对 fallback 仍按旧行为记 trigram 预算')
  assert.ok(legacyTight.budgetCut.includes('entity'))
  assert.equal(legacyTight.budgetCut.includes('recallBoost'), false)
  assert.ok(legacyTight.hits.length > 0)
  assert.ok(legacyTight.hits.every((h) => h.triSet instanceof Set))
  assert.deepEqual(legacyTight.hits.map((h) => h.entryId).sort(), legacyFree.hits.map((h) => h.entryId).sort())
})
