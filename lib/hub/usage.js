/**
 * usage.js —— 标定用动作样本（脱敏骨架）与导出报文。
 *
 * 边界（隐私优先）：
 * - 本地记账只落数字与结构：词数 / 去重词长 / 命中数 / 候选数 / 前 3 分数与覆盖率 / 点开位次 / 耗时。
 * - 不存查询原句、正文、entryId、sessionId、cwd、昵称、思考内容；entryId→位次映射只留进程内存，不落库。
 * - visitor_id 为首启随机匿名 id，不可逆推身份；清库即清。
 * - usageLogEnabled 默认关；显式开才写样本。usageExportEnabled 仅决定写入时 terms 是否存双字词项（默认开）；false 只存词数与长度。
 * - scope_key（调用作用域的 side|sessionId）用于隔离 find/read 归组；样本永远只是诊断，不参与打分或重要度。
 * - 导出只读聚合，不联网、不自动上报；报文由主人侧动作生成，自行决定是否发出。
 */

import { randomUUID } from 'node:crypto'
import { prepareQuery } from './text/query.js'
import { ensureVisitorId, latestFindSample, insertUsageSample, latestOpenFindSampleId, setUsageOpenRank, markPrevFindRetried } from './store-port.js'

/** 同一换词序列的时间窗：窗内连续 find 归同一 trace，超窗开新 trace。 */
const TRACE_WINDOW_MS = 10 * 60 * 1000

/**
 * 调用作用域键：只含受众侧别与会话标识，不写目录/昵称/正文/查询。
 * 没有受众的内核直调共享 default 作用域（只用于标定，不参与检索打分或重要度）。
 */
export function usageScopeKeyFor(audience) {
  const side = String(audience?.side ?? 'owner').trim() || 'owner'
  const sessionId = String(audience?.sessionId ?? '').trim()
  return side + '|' + sessionId
}

function normalizeScope(scopeKey) {
  return String(scopeKey ?? '').trim() || 'default'
}

/** 进程内按作用域保存最近一次 find 的 entryId→位次映射；不落库，进程重启即失。 */
const lastFinds = new Map()
const MAX_SCOPES = 64

function takeFindState(scopeKey) {
  const key = normalizeScope(scopeKey)
  const state = lastFinds.get(key) ?? { entryRank: new Map(), traceId: null, at: 0 }
  return { key, state }
}

/** 读 / 首启写匿名 visitor id（写经由 store/ledger.js）；meta 缺表或失败退化为固定匿名串，不阻断主流程。 */
export function getVisitorId(db) {
  return ensureVisitorId(db)
}

/**
 * 记一次 find 骨架样本。
 * @param {object} db
 * @param {{query:string, hits:Array, total:number, totalCandidates:number, latencyMs:number, exportTerms:boolean, scopeKey?:string}} opts
 * @returns {number|null} 样本 id（记账关或失败返回 null）
 */
export function recordFindSample(db, { query, hits, total, totalCandidates, latencyMs, exportTerms, scopeKey }) {
  const scope = normalizeScope(scopeKey)
  let queryTerms = []
  try {
    const prepared = prepareQuery(query)
    queryTerms = prepared.contentTerms.filter((t) => t.length >= 2)
  } catch {
    queryTerms = []
  }
  const termCount = queryTerms.length
  const uniqueLen = new Set(queryTerms).size

  const top3 = hits.slice(0, 3).map((h, i) => ({
    rank: i + 1,
    score: Number(h.score?.toFixed(3) ?? 0),
    cover: Number((h.cover ?? 0).toFixed(3)),
  }))

  const prev = latestFindSample(db, scope)
  const now = Date.now()
  let traceId
  let round = 1
  if (prev && now - Number(prev.at ?? 0) <= TRACE_WINDOW_MS) {
    traceId = prev.trace_id
    round = Number(prev.round ?? 0) + 1
  } else {
    traceId = randomUUID()
  }

  let termsJson = null
  if (exportTerms) termsJson = JSON.stringify(queryTerms)

  // T-172 弱信号：同一序列里又换词重查 = 上一轮没被沿用，先把那条标成 0。
  if (round > 1) markPrevFindRetried(db, traceId)

  const sampleId = insertUsageSample(db, {
    at: now,
    visitorId: getVisitorId(db),
    traceId,
    round,
    action: 'find',
    termCount,
    uniqueLen,
    hitCount: total ?? hits.length,
    candidateK: totalCandidates ?? total ?? hits.length,
    top3Json: JSON.stringify(top3),
    openRank: null,
    latencyMs: Number(latencyMs) || 0,
    termsJson,
    scopeKey: scope,
  })
  if (sampleId == null) return null

  // 进程内记 entryId→位次，供 read 回挂；不落库。
  // 同一作用域只保留最新映射，其他作用域不串；Map 按插入序做很小的 LRU 上限。
  const saved = { entryRank: new Map(hits.map((h, i) => [h.entryId, i + 1])), traceId, at: now }
  lastFinds.delete(scope)
  lastFinds.set(scope, saved)
  while (lastFinds.size > MAX_SCOPES) lastFinds.delete(lastFinds.keys().next().value)
  return sampleId
}

/** read 回挂最近一次 find 的点开位次；查不到进程内映射则不记。 */
export function attachReadRank(db, entryId, scopeKey) {
  const { state } = takeFindState(scopeKey)
  const rank = state.entryRank.get(entryId)
  if (!rank) return
  const sampleId = latestOpenFindSampleId(db, scopeKey)
  if (sampleId == null) return
  setUsageOpenRank(db, sampleId, rank)
}

/** 库规模画像（不含任何正文 / 身份）。 */
function libraryProfile(db) {
  try {
    const entries = db.prepare("SELECT COUNT(*) c FROM entries WHERE tombstone = 0 AND textNorm != ''").get()?.c ?? 0
    const sessions = db.prepare('SELECT COUNT(DISTINCT sessionId) c FROM frames').get()?.c ?? 0
    const span = db.prepare('SELECT MIN(date) f, MAX(date) t FROM entries').get() ?? {}
    return {
      entries: Number(entries) || 0,
      sessions: Number(sessions) || 0,
      dateFrom: span.f ?? null,
      dateTo: span.t ?? null,
    }
  } catch {
    return { entries: 0, sessions: 0, dateFrom: null, dateTo: null }
  }
}

/**
 * T-172 弱信号汇总：调用次数 + 沿用 / 换词重查 / 没观测到后续，总数之外按天再给一份。
 * 只作趋势（门有没有被叫、叫了有没有被用），不进评测卷、不参与打分。
 */
function adoptionSummary(rows) {
  const dayOf = (at) => {
    const n = Number(at) || 0
    if (!n) return 'unknown'
    const d = new Date(n)
    const p = (x) => String(x).padStart(2, '0')
    return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}`
  }
  const bucket = () => ({ calls: 0, adopted: 0, retried: 0, unknown: 0 })
  const total = bucket()
  const byDay = new Map()
  for (const r of rows) {
    if (String(r.action ?? 'find') !== 'find') continue
    const key = dayOf(r.at)
    const b = byDay.get(key) ?? bucket()
    for (const t of [total, b]) {
      t.calls += 1
      if (r.adopted == null) t.unknown += 1
      else if (Number(r.adopted) === 1) t.adopted += 1
      else t.retried += 1
    }
    byDay.set(key, b)
  }
  const rate = (t) => {
    const den = t.adopted + t.retried
    return den === 0 ? null : Number((t.adopted / den).toFixed(3))
  }
  return {
    total: { ...total, rate: rate(total) },
    byDay: [...byDay.entries()]
      .sort((a, b) => a[0].localeCompare(b[0]))
      .map(([date, t]) => ({ date, ...t, rate: rate(t) })),
    note: 'adopted=1 点开召回、0 同序列换词重查、null 之后没观测到动作；只作趋势，不进评测卷。',
  }
}

/**
 * 聚合导出报文（脱敏）。不读 query_log 原句，不带出 entryId / sessionId / cwd / 昵称。
 * @param {object} db
 * @param {{exportTerms?:boolean}} opts
 */
export function buildReport(db, { exportTerms = false } = {}) {
  let rows = []
  try {
    rows = db.prepare('SELECT * FROM usage_samples ORDER BY at ASC, id ASC').all()
  } catch {
    rows = []
  }

  const traces = new Map()
  for (const r of rows) {
    let top3 = []
    try {
      top3 = JSON.parse(r.top3 ?? '[]')
    } catch {
      top3 = []
    }
    const round = {
      round: Number(r.round) || 1,
      termCount: Number(r.term_count) || 0,
      uniqueLen: Number(r.unique_len) || 0,
      hitCount: Number(r.hit_count) || 0,
      candidateK: Number(r.candidate_k) || 0,
      top3,
      openRank: r.open_rank == null ? null : Number(r.open_rank),
      latencyMs: Number(r.latency_ms) || 0,
      // T-172：1 点开沿用 / 0 换词重查 / null 没观测到后续
      adopted: r.adopted == null ? null : Number(r.adopted),
    }
    if (exportTerms && r.terms) {
      try {
        round.terms = JSON.parse(r.terms)
      } catch {
        /* 词项解析失败省略 */
      }
    }
    const list = traces.get(r.trace_id) ?? []
    list.push(round)
    traces.set(r.trace_id, list)
  }

  return {
    schema: 'xinhai-usage-report/1',
    exportedAt: new Date().toISOString(),
    visitorId: getVisitorId(db),
    env: libraryProfile(db),
    adoption: adoptionSummary(rows),
    traces: [...traces.entries()].map(([traceId, rounds]) => ({ traceId, rounds })),
    privacy:
      '本报文只含标定用数字与结构，不含查询原句、记忆正文、条目 id、会话 id、目录路径与昵称；visitor_id 为随机匿名标识，不可逆推身份。词项默认不带出，仅在导出方显式开启时附双字词。',
  }
}
