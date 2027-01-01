/**
 * benchmark.js —— 召回率基准（Recall@K）：阈值 / 降权 / 泛词表标定前的尺子。
 *
 * 纯函数：喂库与用例，返回逐条位次与命中率；不碰写入、不依赖宿主。
 *
 * 用例两类：
 * - 正例：{ query, match: { sessionId } | { textIncludes }, note?, category? }
 * - 负例（沉默卷）：{ query, negative: true, note?, category? }，不带 match；
 *   验收口径是「召不到，或最高分过不了假命中线」，过线即记一次误召。
 *
 * 正例由人或本机 AI 对照库标注，填进外部 cases 文件；报文只出位次与聚合指标，剥查询句与正例键。
 */

import { search } from './scan/exact.js'
import { getStorePort } from './store-port.js'

/** 判定一条命中是否接近期望条目。 */
export function matches(hit, expect) {
  if (expect.entryId) return hit.entryId === expect.entryId
  if (expect.sessionId) return hit.sessionId === expect.sessionId
  if (expect.textIncludes) return hit.textNorm.includes(expect.textIncludes)
  return false
}

/**
 * 归一 / 校验一批用例：兼容裸数组或 `{ cases: [...] }`。
 * 正例须带匹配键（sessionId / textIncludes）；负例带 `negative: true`。其余非法条丢弃。
 * @param {Array|{cases:Array}} input
 */
export function normalizeCases(input) {
  const list = Array.isArray(input) ? input : input?.cases ?? []
  return list
    .filter((c) => c && typeof c.query === 'string' && c.query.trim())
    .filter((c) => Boolean(c.negative === true) || c.match?.sessionId || c.match?.textIncludes)
    .map((c) => ({
      query: c.query.trim(),
      match: c.negative === true ? null : c.match,
      note: String(c.note ?? ''),
      category: String(c.category ?? '未分类').trim() || '未分类',
      negative: c.negative === true,
    }))
}

/** 假命中线：负例最高分 ≥ 此线记误召。缺省沿用正例门槛 minScore；待正负题分布标定后可独立成档。 */
function falseHitFloor(options) {
  // 地板线量的是判定分（gateScore），不是排序分（score）：后者含召回基线常值，同一门槛拿它比会把零内容候选也算过门。
  return options.negFloor ?? options.minScore ?? getStorePort().config.DEFAULTS.relevance.minScore
}

/** 已提交批次子句：与 hub/report.js 的 COMMITTED 同一条，检索真正能看见的条目才在池内。 */
const COMMITTED_BATCH = "f.batchId IN (SELECT batchId FROM ingest_batches WHERE status='committed')"

/**
 * 库内可检索条目数（T-93 统一口径）：committed 批、非墓碑、正文非空。
 *
 * 与 `report.indexHealth` 的 entriesLive 同一条 SQL。此前两个探针各写一份——
 * 负例卷只滤「非墓碑 + 正文非空」（6817），分类别卷直接 COUNT(*)（7836 含 4 墓碑），
 * 同一台机同一天的库报出两个 N，R@K 没法横向比。之后一律走这里。
 *
 * 取不出回 null（不猜 0）；库里没有 ingest_batches 表时退回「非墓碑 + 正文非空」（同 report 口径）。
 * @param {import('node:sqlite').DatabaseSync} database
 * @returns {number|null}
 */
export function liveEntryCount(database) {
  const sql = (commit) =>
    `SELECT COUNT(*) AS c FROM entries e JOIN frames f ON f.frameId = e.frameId ` +
    `WHERE e.tombstone = 0 AND e.textNorm IS NOT NULL AND e.textNorm != ''${commit ? ` AND ${COMMITTED_BATCH}` : ''}`
  try {
    return Number(database.prepare(sql(true)).get()?.c ?? 0)
  } catch {
    try {
      return Number(database.prepare(sql(false)).get()?.c ?? 0)
    } catch {
      return null
    }
  }
}

/**
 * 库画像（计数，不含身份）：各基准脚本共用的一个 N。
 * - entries：可检索条目数，口径见 liveEntryCount；
 * - entriesTotal / tombstones：全表条数与墓碑数，只作对照，不参与比率。
 * @param {import('node:sqlite').DatabaseSync} database
 */
export function libraryProfile(database) {
  const count = (sql) => {
    try {
      return Number(database.prepare(sql).get()?.c ?? 0)
    } catch {
      return null
    }
  }
  return {
    entries: liveEntryCount(database),
    entriesDefinition: 'committed 批 + 非墓碑 + 正文非空',
    entriesTotal: count('SELECT COUNT(*) AS c FROM entries'),
    tombstones: count('SELECT COUNT(*) AS c FROM entries WHERE tombstone = 1'),
  }
}

/**
 * 跑一批基准用例。
 * @param {import('node:sqlite').DatabaseSync} database
 * @param {Array<{query:string, match:object|null, note?:string, category?:string, negative?:boolean}>} cases
 * @param {object} [options] 透传 search（features / minScore / cwd 等）；negFloor 可单独给负例假命中线
 */
export function runBenchmark(database, cases, options = {}) {
  const floor = falseHitFloor(options)
  return cases.map((c) => {
    const result = search(database, c.query, options)
    const topScore = result.topScore ?? null
    // 旧库 / 旧调用没有 topGateScore 时退回 score，宁可宽松，不让字段缺失变成 0 分。
    const topGateScore = result.topGateScore ?? topScore
    const candidateCount = result.totalCandidates ?? 0
    const overFloor = topGateScore != null && topGateScore >= floor

    if (c.negative) {
      const passedFloor = overFloor
      return {
        query: c.query,
        note: c.note,
        category: c.category,
        negative: true,
        rank: null,
        hit: false,
        candidateCount,
        topScore,
        topGateScore,
        passedFloor,
      }
    }

    const rank = result.hits.findIndex((h) => matches(h, c.match))
    return {
      query: c.query,
      note: c.note,
      category: c.category,
      negative: false,
      rank: rank === -1 ? null : rank + 1,
      hit: rank !== -1,
      candidateCount,
      topScore,
      topGateScore,
      // 正例也真判过门：原来是写死 false，等于所有正例在「沉默」一栏里恒记沉默。
      passedFloor: overFloor,
    }
  })
}

/** Recall@K：期望条目进前 K 的用例占比（只算正例）。 */
export function recallAtK(results, k = 3) {
  const pos = results.filter((r) => !r.negative)
  if (pos.length === 0) return 0
  const hit = pos.filter((r) => r.rank !== null && r.rank <= k).length
  return hit / pos.length
}

/** 位次分布（只算正例）。 */
function rankDist(pos) {
  const dist = { top1: 0, top2: 0, top3: 0, top4: 0, top5: 0, after5: 0, miss: 0 }
  for (const r of pos) {
    if (r.rank == null) dist.miss += 1
    else if (r.rank <= 5) dist[`top${r.rank}`] += 1
    else dist.after5 += 1
  }
  return dist
}

/** 一组正例的 Recall@K 与位次分布。 */
function summarizePos(pos, ks) {
  const total = pos.length
  const recall = {}
  for (const k of ks) recall[`@${k}`] = total ? Number((pos.filter((r) => r.rank !== null && r.rank <= k).length / total).toFixed(4)) : 0
  return { total, recall, dist: rankDist(pos) }
}

/** 一组负例的沉默 / 误召统计。 */
function summarizeNeg(neg) {
  const total = neg.length
  const falseHit = neg.filter((r) => r.passedFloor).length
  const topScores = neg.map((r) => r.topScore).filter((v) => v != null)
  return {
    total,
    falseHit,
    silent: total - falseHit,
    topScoreMax: topScores.length ? Number(Math.max(...topScores).toFixed(4)) : null,
  }
}

/**
 * 多档聚合：正例 Recall@1/3/5 与位次分布；负例沉默 / 误召；按 category 分组拆解。
 * @param {Array} results runBenchmark 结果
 * @param {number[]} ks 要统计的档位
 */
export function summarize(results, ks = [1, 3, 5]) {
  const pos = results.filter((r) => !r.negative)
  const neg = results.filter((r) => r.negative)
  const posSummary = summarizePos(pos, ks)

  const byCategory = {}
  for (const r of results) {
    const cat = r.category ?? '未分类'
    if (!byCategory[cat]) byCategory[cat] = { pos: [], neg: [] }
    byCategory[cat][r.negative ? 'neg' : 'pos'].push(r)
  }
  const categoryOut = {}
  for (const [cat, group] of Object.entries(byCategory)) {
    categoryOut[cat] = {
      ...summarizePos(group.pos, ks),
      negative: summarizeNeg(group.neg),
    }
  }

  return {
    ...posSummary,
    negative: summarizeNeg(neg),
    byCategory: categoryOut,
  }
}

/**
 * 构造脱敏报文：只出序号 / 位次 / 命中与聚合指标，剥查询句、备注、正例匹配键。
 * 类别名属本机对照信息，报文里按 catN 序号带出，不保留明文类别。
 * @param {Array} results runBenchmark 结果
 * @param {{env?:object}} [meta] 可选库画像（条目数等计数，不含身份）
 */
export function buildReport(results, meta = {}) {
  const totals = summarize(results)
  const byCategory = {}
  let ci = 0
  for (const group of Object.values(totals.byCategory)) {
    byCategory[`cat${ci++}`] = group
  }
  return {
    schema: 'xinhai-benchmark-report/1',
    exportedAt: new Date().toISOString(),
    env: meta.env ?? {},
    totals: { ...totals, byCategory },
    cases: results.map((r, i) => ({
      index: i + 1,
      rank: r.rank,
      hit: r.hit,
      negative: !!r.negative,
      passedFloor: !!r.passedFloor,
    })),
    privacy:
      '本报文只含基准命中位次、误召标记与聚合指标，不含查询原句、记忆正文、会话 id、目录路径与明文类别名；正例匹配键不随报文带出。',
  }
}

/** 把正例期望条目截成一段供主人抽检看的上下文；只在内存里返回，不写盘。 */
function reviewSnippet(text, query, max = 260) {
  const raw = String(text ?? '').replace(/\s+/g, ' ').trim()
  if (!raw) return ''
  if (raw.length <= max) return raw
  const q = String(query ?? '').trim()
  const at = q ? raw.indexOf(q) : -1
  if (at < 0) return raw.slice(0, max) + '…'
  const start = Math.max(0, at - Math.floor((max - q.length) / 2))
  const end = Math.min(raw.length, start + max)
  return (start > 0 ? '…' : '') + raw.slice(start, end) + (end < raw.length ? '…' : '')
}

/**
 * 基准抽检上下文：按机标期望会话读一条条目片段（优先含查询原句的那条），只读库。
 * 负例没有期望条目，返回空数组；库不可用 / 查不到不报错，交面板按「无上下文」显示。
 * @param {import('node:sqlite').DatabaseSync|null} database
 * @param {{query?:string, kind?:string, expect?:{sessionId?:string}}} item
 * @returns {{contexts:Array<{text:string,date:string}>, unavailable:boolean}}
 */
export function reviewContextFor(database, item) {
  if (!item || item.kind === 'negative' || !item.expect?.sessionId) return { contexts: [], unavailable: false }
  const db = database ?? null
  if (!db || typeof db.prepare !== 'function') return { contexts: [], unavailable: true }
  const sid = String(item.expect.sessionId)
  const query = String(item.query ?? '').trim()
  const clean = (row) => ({
    text: reviewSnippet(row?.text, query),
    date: String(row?.date ?? '').slice(0, 10),
  })
  try {
    let row = null
    if (query) {
      row = db.prepare(
        `SELECT text, date FROM entries WHERE sessionId = ? AND tombstone = 0 ` +
        `AND textNorm IS NOT NULL AND instr(textNorm, ?) > 0 ORDER BY ts ASC, seq ASC LIMIT 1`,
      ).get(sid, query)
    }
    if (!row) {
      row = db.prepare(
        `SELECT text, date FROM entries WHERE sessionId = ? AND tombstone = 0 ` +
        `AND text IS NOT NULL AND text != '' ORDER BY ts DESC, seq DESC LIMIT 1`,
      ).get(sid)
    }
    if (!row) return { contexts: [], unavailable: false }
    const context = clean(row)
    return { contexts: context.text ? [context] : [], unavailable: false }
  } catch {
    return { contexts: [], unavailable: true }
  }
}
