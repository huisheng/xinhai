/**
 * T-86：弱命中判定理由留痕（query_log.decision，JSON v1）。
 *
 * 只记结构化码和数值，不记 query、不记条目正文、不记摘录/标题。
 * 这里的“弱”是检索侧证据：刚过门槛的分数带、整批覆盖率低于硬线、放宽轮取回、
 * 索引降级等。它不是新指标，不改分、不改门槛，也不补造未定义的“三查”。
 */

export const DECISION_TRACE_VERSION = 1
export const DECISION_MAX_TRACED_HITS = 10

export const DECISION_REASONS = Object.freeze({
  HIT_ACCEPTED: 'hit:accepted',
  EMPTY_NO_USABLE_HIT: 'empty:no-usable-hit',
  RELAXED_ACCEPTED: 'relaxed:accepted-below-min-score',
  WEAK_BATCH_COVERAGE: 'weak-batch:coverage-below-hard-line',
  WEAK_SCORE_BAND: 'weak:gate-score-in-weak-band',
  BELOW_MIN_SCORE: 'weak:gate-score-below-min-score',
  LOW_QUERY_COVERAGE: 'weak:query-coverage-below-tag-floor',
  SCORE_MISSING: 'gate-score:missing',
})

function finiteNum(value) {
  const n = Number(value)
  return Number.isFinite(n) ? n : null
}

function nonNegInt(value) {
  const n = Number(value)
  return Number.isFinite(n) && n >= 0 ? Math.floor(n) : 0
}

/**
 * 纯函数：从 find 的结果和本次生效的阈值造判定留痕。
 * 只读取数值 / 布尔 / 枚举与 gateScore 等判定分量，绝不读取 h.text/textNorm/query。
 * @param {object} result actions.find 的返回（已带 status）
 * @param {object} context { minScore, weakBand, relaxFactor, coverageTagFloor, coverageHardLine, marginGap, tier, weakBatch }
 */
export function buildFindDecisionTrace(result = {}, context = {}) {
  const hits = Array.isArray(result?.hits) ? result.hits : []
  const status = typeof result?.status === 'string' ? result.status : (hits.length > 0 ? 'hit' : 'empty')
  const minScore = finiteNum(context.minScore) ?? 0.12
  const weakBand = finiteNum(context.weakBand) ?? 1.2
  const relaxFactor = finiteNum(context.relaxFactor) ?? 0.6
  const coverageTagFloor = finiteNum(context.coverageTagFloor) ?? 0.3
  const coverageHardLine = finiteNum(context.coverageHardLine) ?? 0.5
  const marginGap = finiteNum(context.marginGap) ?? 0.25
  const weakBatch = context.weakBatch === true || (status === 'empty' && hits.length > 0)
  const relaxed = result?.relaxed === true
  const acceptedFloor = relaxed ? minScore * relaxFactor : minScore
  const overall = []
  if (weakBatch) overall.push(DECISION_REASONS.WEAK_BATCH_COVERAGE)
  if (relaxed) overall.push(DECISION_REASONS.RELAXED_ACCEPTED)
  overall.push(status === 'hit' ? DECISION_REASONS.HIT_ACCEPTED : DECISION_REASONS.EMPTY_NO_USABLE_HIT)
  const degraded = typeof result?.degraded === 'string' && result.degraded ? result.degraded.slice(0, 80) : null
  if (degraded) overall.push(`degraded:${degraded}`)
  const traced = hits.slice(0, DECISION_MAX_TRACED_HITS).map((h, idx) => {
    const gate = finiteNum(h?.gateScore) ?? finiteNum(h?.score)
    const reasons = []
    if (gate === null) reasons.push(DECISION_REASONS.SCORE_MISSING)
    else if (weakBatch) {
      // 整批已经因覆盖率低被压成空；分数带只作证据记录，不改结论。
      if (gate >= minScore && gate < minScore * weakBand) reasons.push(DECISION_REASONS.WEAK_SCORE_BAND)
      if (gate < minScore) reasons.push(relaxed ? DECISION_REASONS.RELAXED_ACCEPTED : DECISION_REASONS.BELOW_MIN_SCORE)
    } else if (gate < minScore) reasons.push(relaxed ? DECISION_REASONS.RELAXED_ACCEPTED : DECISION_REASONS.BELOW_MIN_SCORE)
    else if (gate < minScore * weakBand) reasons.push(DECISION_REASONS.WEAK_SCORE_BAND)
    const n = nonNegInt(h?.queryTermN)
    const base = nonNegInt(h?.baseHits)
    if (n > 0 && base / n < coverageTagFloor) reasons.push(DECISION_REASONS.LOW_QUERY_COVERAGE)
    return {
      rank: (Number.isFinite(Number(context.offset)) ? Math.max(0, Math.floor(Number(context.offset))) : 0) + idx + 1,
      gateScore: gate === null ? null : Math.round(gate * 1e6) / 1e6,
      score: finiteNum(h?.score),
      cover: finiteNum(h?.cover),
      queryTermN: n,
      baseHits: base,
      reasons,
    }
  })
  return {
    v: DECISION_TRACE_VERSION,
    action: 'find',
    status,
    gate: { tier: typeof context.tier === 'string' ? context.tier : null, minScore, weakBand, relaxFactor, acceptedFloor, coverageTagFloor, coverageHardLine, marginGap },
    flags: { relaxed, weakBatch, degraded },
    counts: {
      hits: nonNegInt(result?.total),
      shownHits: hits.length,
      tracedHits: traced.length,
      candidates: nonNegInt(result?.totalCandidates),
      exitDropped: nonNegInt(result?.exitDropped),
    },
    reasons: overall,
    hits: traced,
  }
}

function queryLogCols(db) {
  try { return new Set(db.prepare('PRAGMA table_info(query_log)').all().map((r) => String(r.name ?? ''))) } catch { return new Set() }
}

/** 面板读侧：只回判定码与数值；不 SELECT query / note / topIds / 正文。 */
export function recentDecisionTraces(db, options = {}) {
  if (!db || typeof db.prepare !== 'function') return []
  const cols = queryLogCols(db)
  if (!cols.has('decision')) return []
  const rawLimit = Number(options?.limit)
  const limit = Number.isFinite(rawLimit) && rawLimit > 0 ? Math.min(100, Math.floor(rawLimit)) : 20
  let rows = []
  try {
    rows = db.prepare("SELECT id, at, action, hitCount, latencyMs, decision FROM query_log WHERE decision IS NOT NULL AND decision != '' ORDER BY id DESC LIMIT ?").all(limit)
  } catch { return [] }
  const out = []
  for (const row of rows) {
    try {
      const trace = JSON.parse(String(row.decision ?? ''))
      if (!trace || typeof trace !== 'object' || Array.isArray(trace)) continue
      if (trace.v !== DECISION_TRACE_VERSION || trace.action !== 'find') continue
      out.push({ id: row.id, at: row.at, action: row.action, status: trace.status, hitCount: row.hitCount, latencyMs: row.latencyMs, trace })
    } catch { /* 坏 JSON 跳过，不让诊断口抛错 */ }
  }
  return out
}

/** 诊断报告追几行（只留码，不带原句 / 正文 / 条目 id）。无记录时不出行。 */
export function decisionReportLines(db, options = {}) {
  const rows = recentDecisionTraces(db, { limit: options?.limit ?? 5 })
  if (rows.length === 0) return []
  const lines = [`判定留痕（T-86；最近 ${rows.length} 条；码见 docs/contract.md）：`]
  for (const r of rows) {
    const codes = Array.isArray(r.trace?.reasons) ? r.trace.reasons.join(',') : ''
    lines.push(`  #${r.id} ${r.action} ${r.status} 命中 ${Number(r.hitCount) || 0}${codes ? ` · ${codes}` : ''}`)
  }
  return lines
}
