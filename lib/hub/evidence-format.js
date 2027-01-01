/**
 * evidence-format.js —— 检索证据的出口分类与文案（从 actions.js 拆出）。
 *
 * 只读取已有结果数值、枚举与文本（以及条目时间戳按路径时区取小时），不查库、不写状态、不改评分；由动作面决定何时展示。
 */

import { sanitize } from './scan/excerpt.js'
import { getStorePort, splitDateTime } from './store-port.js'

/** 预算截断出口提示（Y8）：沿用现有动作额度，不另设单次硬上限数字；超预算没给全时告知可缩小范围再调。 */
export const TRUNCATED_HINT = '（已按预算截断：缩小 limit / 换更具体的词，或分两次调用。）'

/**
 * 压线弱证据标：过了严格门槛但贴线（判定分 ∈ [minScore, minScore×weakBand)）判「勉强对」。
 * 放宽轮条目判定分 < minScore，不在此标——整轮弱由尾行「已放宽」集合级覆盖，不重复挂。
 * 判定分同门槛口径（T-112：gateScore 优先，缺省回退 score），否则过门与贴线标会用两套尺子。
 */
export function weakTag(row, minScore, weakBand) {
  const v = row.gateScore ?? row.score
  if (v == null) return ''
  if (v < minScore) return ''
  return v < minScore * weakBand ? '[勉强对]' : ''
}

/**
 * T-99 整批证据档（纯函数，只吃已有数和枚举，不读正文、不改分）：
 * - none：没有命中、整批低覆盖已判「等于没有」（weakBatch），或缺少判定分；
 * - weak：走放宽门槛，或最高命中仍在当前门槛的贴线带内——只把措辞降为线索；
 * - pass：最高命中已高过贴线带，仅表示「未贴线」，不表示已证实。
 * 门槛/贴线带沿用本次自适应档位，不新设 .42 / .46 之类的绝对线。
 */
export function findEvidenceGrade(result, ctx = {}) {
  const hits = Array.isArray(result?.hits) ? result.hits : []
  const total = Number(result?.total)
  if (!(total > 0) || hits.length === 0) return { grade: 'none', reasons: [] }
  if (ctx?.weakBatch === true) return { grade: 'none', reasons: [] }
  const reasons = []
  if (result.relaxed === true) reasons.push('relaxed')
  const minScore = Number(ctx?.minScore)
  const weakBand = Number(ctx?.weakBand)
  const topGate = [result.topGateScore, hits[0]?.gateScore, result.topScore]
    .find((v) => typeof v === 'number' && Number.isFinite(v))
  if (Number.isFinite(minScore) && minScore > 0 && Number.isFinite(weakBand) && weakBand > 0 && Number.isFinite(topGate)) {
    if (topGate < minScore * weakBand) reasons.push('top-in-weak-band')
  } else if (reasons.length === 0) {
    return { grade: 'none', reasons: ['gate-unavailable'] }
  }
  return { grade: reasons.length ? 'weak' : 'pass', reasons }
}

/** T-99 整批证据提示：只对 weak 出，供 find 出口放在结论行之前；开关关时由调用方不挂。 */
export function findEvidenceNotice(grade) {
  if (grade?.grade !== 'weak') return ''
  const relaxed = grade.reasons?.includes('relaxed')
  const weakBand = grade.reasons?.includes('top-in-weak-band')
  if (relaxed && weakBand) return '证据偏弱：本批走了放宽门槛，最高分仍在贴线带，只作线索。'
  if (relaxed) return '证据偏弱：本批走了放宽门槛，只作线索。'
  return '证据偏弱：最高命中仍在贴线带，只作线索。'
}

/**
 * 覆盖率来路句：命中原查询词占比低于下限才挂（只标注、不过滤）。
 * 原词没对上、命中来自同义词扩展 → 「对上 0%，靠扩展词对上」；其余低覆盖 → 「对上 x%」。
 */
export function originTag(row, floor) {
  const n = row.queryTermN ?? 0
  if (n <= 0) return ''
  const base = row.baseHits ?? 0
  if (base / n >= floor) return ''
  const syn = row.synHits ?? 0
  const pct = Math.round((base / n) * 100)
  return base === 0 && syn > 0
    ? '对上 0%，靠扩展词对上'
    : `对上 ${pct}%`
}

/**
 * 检索口径行：本次按哪些实词捞、走了哪些扩展（同义 / 别名），让结果可回溯漏没漏。
 * A6 人称翻转已于 2026-12-20 停用，不再输出「人称：」；手塞 flip 扩展也不显示。
 */
export function queryLine(result) {
  const q = result?.query
  if (!q || !Array.isArray(q.terms) || q.terms.length === 0) return ''
  const parts = [`检索词：${q.terms.join('、')}`]
  const byKind = (kind) => (q.expansions ?? []).filter((e) => e.kind === kind).map((e) => e.term)
  const syn = byKind('synonym')
  const ali = byKind('alias')
  if (syn.length) parts.push(`同义：${syn.join('、')}`)
  if (ali.length) parts.push(`别名：${ali.join('、')}`)
  // T-81：一对多的别名不参与互通，出口点名，免得当成已扩上。
  const amb = Array.isArray(q.aliasAmbiguous) ? q.aliasAmbiguous : []
  if (amb.length) parts.push(`别名歧义：${amb.join('、')}（不互通）`)
  return parts.join('；')
}

/**
 * 命中分布结论（主判断，一行）：
 * - 首条覆盖率也低于下限：没对上大半（分差再大也是矮子里拔将军，不夸突出）；
 * - 只有一条够上：不是不可靠，是没有旁证；
 * - 首末拉开：首条突出；
 * - 首末挤在一起：多条接近，词偏泛。
 * 锚点分数仍只走 detail，这里只给结论。
 */
export function hitVerdict(result, marginGap, floor = getStorePort().config.DEFAULTS.relevance.coverageTagFloor) {
  const first = result.hits?.[0]
  const n = first?.queryTermN ?? 0
  const base = first?.baseHits ?? 0
  if (n > 0 && base / n < floor) return '没对上大半。'
  if (result.total <= 1) return '只有一条够上，无旁证。'
  const top = result.topScore
  const tail = result.tailScore
  if (top == null || tail == null) return ''
  return top - tail >= marginGap ? '首条突出。' : '多条接近，词偏泛。'
}

/**
 * 帧级工具痕迹行：把 toolRefs 按工具名聚合成一行（次数 / 出错 / 结果字数）。
 * 只出轻痕迹，不带入参与结果全文；无痕迹返回 null。
 */
export function toolTraceLine(toolRefsJson) {
  let refs = []
  try {
    const parsed = JSON.parse(String(toolRefsJson ?? ''))
    if (Array.isArray(parsed)) refs = parsed
  } catch {
    refs = []
  }
  const byTool = new Map()
  for (const r of refs) {
    const name = sanitize(String(r?.tool ?? '')).trim()
    if (!name) continue
    const g = byTool.get(name) ?? { count: 0, err: false, chars: 0 }
    g.count += 1
    if (r?.isError) g.err = true
    g.chars += Number(r?.resultChars) || 0
    byTool.set(name, g)
  }
  if (!byTool.size) return null
  const parts = [...byTool.entries()].map(([name, g]) => {
    const count = g.count > 1 ? ` ×${g.count}` : ''
    const chars = g.chars > 0 ? `，结果 ${g.chars} 字` : ''
    return g.err ? `${name}${count}（出错${chars}）` : `${name}${count}${chars}`
  })
  return `本轮工具：${parts.join('；')}`
}

/** 日期注记的凌晨守卫要用条目自己的小时：由条目 ts 按解析 paths 的时区取出，核心注记函数仍保持纯函数。 */
export function reldateOptions(rec, cfg) {
  const ts = Number(rec?.ts)
  if (!Number.isFinite(ts) || ts <= 0) return {}
  try {
    const { time } = splitDateTime(ts, cfg?.paths?.timeZone || 'Asia/Shanghai')
    const hour = Number(String(time).slice(0, 2))
    return Number.isInteger(hour) && hour >= 0 && hour <= 23 ? { hour } : {}
  } catch {
    return {}
  }
}

/** 行内小标记：思=这条带思考块；↑=有上一轮；↓=有下一轮。轮数 / 同簇条数不挂行内标记（Y5 收窄，最有价值的只留思与上下轮）。都没有则空串。 */
export function lineMark(row, ctx) {
  const marks = []
  if (row.hasThinking) marks.push('思')
  if (ctx?.prev) marks.push('↑')
  if (ctx?.next) marks.push('↓')
  return marks.length ? `[${marks.join('')}]` : ''
}
