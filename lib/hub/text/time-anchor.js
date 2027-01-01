/**
 * time-anchor.js —— T-543 收池注锚：查询里带时间词时，把它当成一条额外筛选条件。
 *
 * 做什么：从查询文本里认出「昨天 / 上周 / 12 月 / 12 月 25 日 / 今年」这类时间说法，
 * 按今天（调用方传入的基准日）换算成一个日期区间 [fromDate, toDate]，
 * 由调用方（find）换算成毫秒边界后下推成 entries.ts 的闭区间条件，与其他筛选取交集。
 *
 * 不做什么：
 * - 不改查询词项、不改打分、不动排序；只多一道池条件（不该命中的时段不进池）。
 * - 不读系统时间：基准日 baseDate 与钟点 hour 由调用方给，纯函数。
 * - 拿不准就不锚（沿用 reldate 的守卫：引号内 / 转述 / 假设 / 习惯 / 比喻 / 过去叙述 /
 *   约数 / 与明确日期并列 / 凌晨歧义）；边界说法（月初 / 月底 / 年初 / 年底）区间太糊，也跳过。
 * - 一个查询里认出多个时间词：取覆盖它们的并集外框（最早起点 ~ 最晚终点），不拆成多段。
 *
 * 空窗回退（find 里做）：按锚收窄后一条都没命中，就放开这道锚重查一次，不死锁——
 * 实测基准正例里有 7 条是旧会话原话（「昨晚差不多的位置」这类），按今天去锚会全落空。
 */

import { annotateRelativeDatesDetailed } from './reldate.js'

/** 「今天 / 今年」这类 reldate 不注记（注了等于没注）但对收池有用的词，这里补认。 */
const EXTRA_RULES = [
  {
    cls: 'today',
    re: /(?<![今的])(?:今天|今日|今儿|今晚|今早|今晨|今儿个)(?![气空天])/g,
    range: (base) => ({ fromDate: base, toDate: base }),
  },
  {
    cls: 'thisYear',
    re: /(?<![如至现当而迄古])今年(?![度级龄纪轻代初底末])/g,
    range: (base) => {
      const y = base.slice(0, 4)
      return { fromDate: `${y}-01-01`, toDate: `${y}-12-31` }
    },
  },
]

// 今天/今年 的词形 reldate 不认（不能直接借它判断守卫），但同类日期词它认：
// 用同长、同语义类的「昨天/去年」在原位替换一次再问 reldate，就能沿用它的全部守卫
// （引号、转述、假设、习惯、比喻、约数、明确日期、凌晨歧义……），不再手抄第二套。
// 只在「今年」左侧触到「去年」边界黑名单时退回同类 yearMonth 探针，避免被词边界误伤。
const TODAY_PROBE = new Map([
  ['今天', '昨天'], ['今日', '昨日'], ['今儿', '昨儿'],
  ['今晚', '昨晚'], ['今早', '昨晚'], ['今晨', '昨夜'],
])

function neutralOf(word) {
  return '某'.repeat(word.length)
}

/**
 * 用 reldate 自己的 annotate 判定「这个位置如果是一个它认得的同类日期词，会不会被守卫跳过」。
 * 先把原文里同形探针词换成等长中性字，防止 reldate 的 seen（同词只认第一次）撞车；
 * 替换本身等长，引号/分句/上下文距离都不动。
 */
function reldateProbeAllows(text, start, end, probeWord, baseDate, relOptions, opts = {}) {
  const cleaned = text.split(probeWord).join(neutralOf(probeWord))
  let prefix = cleaned.slice(0, start)
  let probeStart = start
  if (opts.breakLeftBoundary && prefix.endsWith('的')) {
    // 「的今年」额外规则原本认；reldate 的「去年」左边却挡「的」。探针在中间借一个空格
    // 绕开纯词边界，不删「的话」等守卫词，仍由 reldate 判假设/转述/引号等。
    prefix += ' '
    probeStart += 1
  }
  const probeText = prefix + probeWord + cleaned.slice(end)
  const probed = annotateRelativeDatesDetailed(probeText, baseDate, relOptions)
  return probed.hits.some((hit) => hit.start === probeStart && hit.end >= probeStart + probeWord.length)
}

function todayAllowedByReldate(text, start, end, baseDate, relOptions) {
  const word = text.slice(start, end)
  const probeWord = word === '今儿个'
    ? (text[start - 1] === '大' ? '昨天' : '大前天')
    : TODAY_PROBE.get(word)
  return !!probeWord && reldateProbeAllows(text, start, end, probeWord, baseDate, relOptions)
}

function thisYearAllowedByReldate(text, start, end, baseDate, relOptions) {
  const prev = start > 0 ? text[start - 1] : ''
  // 「去年」与「今年」同长、同 cls、同 right guard、同 sens；只有左侧黑名单不同。
  // 「过/回/失/除」会挡住「去年」，此时改问「今年1月」：yearMonth 的 今年 前缀
  // 跟额外规则同一边界，仍走 reldate 同一套守卫；「的」另由探针的空格只绕词边界。
  const probeWord = prev && '过回失除'.includes(prev) ? '今年1月' : '去年'
  return reldateProbeAllows(text, start, end, probeWord, baseDate, relOptions, { breakLeftBoundary: prev === '的' })
}

const YMD_RE = /^(\d{4})-(\d{2})-(\d{2})$/
const SPAN_RE = /^(\d{4}-\d{2}-\d{2})~(\d{4}-\d{2}-\d{2})$/
const YM_RE = /^(\d{4})-(\d{2})$/
const Y_RE = /^(\d{4})$/

function lastDayOfMonth(y, m) {
  const n = Number(m)
  const yy = Number(y)
  return new Date(Date.UTC(yy, n, 0)).getUTCDate()
}

/** reldate 的 value（日 / 区间 / 月 / 年）→ 日期区间；边界说法与认不出的回 null。 */
function rangeOfRelHit(hit) {
  if (hit.edge) return null
  const v = String(hit.value ?? '').trim()
  let m = YMD_RE.exec(v)
  if (m) return { fromDate: v, toDate: v }
  m = SPAN_RE.exec(v)
  if (m) return { fromDate: m[1], toDate: m[2] }
  m = YM_RE.exec(v)
  if (m) {
    const last = String(lastDayOfMonth(m[1], m[2])).padStart(2, '0')
    return { fromDate: `${m[1]}-${m[2]}-01`, toDate: `${m[1]}-${m[2]}-${last}` }
  }
  m = Y_RE.exec(v)
  if (m) return { fromDate: `${m[1]}-01-01`, toDate: `${m[1]}-12-31` }
  return null
}

function overlaps(spans, start, end) {
  return spans.some((s) => start < s.end && end > s.start)
}

/**
 * 从查询文本解析时间锚。
 * @param {string} queryText 查询原文
 * @param {{ baseDate: string, hour?: number }} options
 *   baseDate: 'YYYY-MM-DD' 今天（调用方按配置时区取）
 *   hour: 0-23，给了才做凌晨（0-5 点）歧义守卫
 * @returns {{ matched: false } | { matched: true, fromDate: string, toDate: string, phrases: string[] }}
 */
export function resolveTimeAnchor(queryText, options = {}) {
  const text = String(queryText ?? '')
  const baseDate = String(options?.baseDate ?? '').trim()
  if (!text || !YMD_RE.test(baseDate)) return { matched: false }

  const ranges = []
  const phrases = []

  const relOptions = { maxNotes: 64, ...(Number.isInteger(options?.hour) ? { hour: options.hour } : {}) }
  const rel = annotateRelativeDatesDetailed(text, baseDate, relOptions)
  const spans = []
  for (const hit of rel.hits) {
    spans.push({ start: hit.start, end: hit.end })
    const r = rangeOfRelHit(hit)
    if (!r) continue
    ranges.push(r)
    phrases.push(text.slice(hit.start, hit.end))
  }

  for (const rule of EXTRA_RULES) {
    rule.re.lastIndex = 0
    for (const m of text.matchAll(rule.re)) {
      const start = m.index
      const end = start + m[0].length
      if (overlaps(spans, start, end)) continue
      // 与 reldate 同口径：被引号/转述/假设/习惯等守卫挡住的「今天/今年」不能当确定的当日条件。
      if (rule.cls === 'today' && !todayAllowedByReldate(text, start, end, baseDate, relOptions)) continue
      if (rule.cls === 'thisYear' && !thisYearAllowedByReldate(text, start, end, baseDate, relOptions)) continue
      spans.push({ start, end })
      const r = rule.range(baseDate)
      if (!r) continue
      ranges.push(r)
      phrases.push(m[0])
    }
  }

  if (ranges.length === 0) return { matched: false }
  let fromDate = ranges[0].fromDate
  let toDate = ranges[0].toDate
  for (const r of ranges) {
    if (r.fromDate < fromDate) fromDate = r.fromDate
    if (r.toDate > toDate) toDate = r.toDate
  }
  return { matched: true, fromDate, toDate, phrases: [...new Set(phrases)] }
}

/** 出口提示：这次按哪个时间词压到了哪段（短句，给 find 行尾用）。 */
export function timeAnchorNote(anchor) {
  if (!anchor?.matched) return ''
  const words = anchor.phrases.map((p) => `「${p}」`).join('')
  const span = anchor.fromDate === anchor.toDate ? anchor.fromDate : `${anchor.fromDate}~${anchor.toDate}`
  return `（按查询里的${words}只看 ${span}）`
}

/** 出口提示：按锚收窄后一条都没命中，已放开放回不收窄的结果。 */
export function timeAnchorFallbackNote(anchor) {
  if (!anchor?.matched) return ''
  const words = anchor.phrases.map((p) => `「${p}」`).join('')
  const span = anchor.fromDate === anchor.toDate ? anchor.fromDate : `${anchor.fromDate}~${anchor.toDate}`
  return `（按查询里的${words}只看 ${span} 没命中，已放开收窄）`
}