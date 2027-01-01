/**
 * derive/books.js —— 派生段·手写本落笔日期的解析口径（无 IO 的纯判定）。
 *
 * 职责（§七 搬家表）：store/books.js 的「哪天算落笔」判定收进户枢派生段：
 *   - 文件名日期 / 二级标题无年份日期（`## M-D`，跳围栏代码块）/ 文件修改时间兜底 各自归一成 YYYY-MM-DD；
 *   - 房间是不是一本账本（daily-files / single-file）由 raw/books.js 的 detectForm 判；
 *   - serve/books.js 用这些判定出货（最后落笔日 / 已落笔日期集）；intake/books.js 收录时算日期。
 */

import { formatYmd, isYmd, parseYmd, ymdOf } from '../../config.js'

const DAILY_FILE = /^(\d{4})-(\d{2})-(\d{2}).*\.md$/i
const HEADING = /^##\s*(\d{1,2})-(\d{1,2})(?!\d)/

const clean = (value) => (typeof value === 'string' ? value.trim() : '')

function daysInMonth(year, month) {
  return new Date(Date.UTC(year, month, 0)).getUTCDate()
}

/** 今天的 YYYY-MM-DD：给了合法 today 就用，否则按 now/当前时刻 + 时区算。 */
export function normalizeToday(today, timeZone) {
  if (typeof today === 'string' && isYmd(today)) return today
  return ymdOf(today instanceof Date || typeof today === 'number' ? today : new Date(), timeZone)
}

/** 归一 now 成 Date（Date / 毫秒 / 可解析字符串）；非法回当前时刻。 */
export function normalizeNow(now) {
  if (now instanceof Date && !Number.isNaN(now.getTime())) return now
  if (typeof now === 'number' && Number.isFinite(now)) return new Date(now)
  if (typeof now === 'string' && now) {
    const d = new Date(now)
    if (!Number.isNaN(d.getTime())) return d
  }
  return new Date()
}

/** 取 single-file 里的二级标题日期（跳过围栏代码块；`###` / `## 批注` 不匹配）。 */
export function parseHeadingDates(text) {
  const out = []
  let fence = false
  for (const line of String(text ?? '').split(/\r?\n/)) {
    if (/^\s*(```|~~~)/.test(line)) {
      fence = !fence
      continue
    }
    if (fence) continue
    const m = HEADING.exec(line)
    if (!m) continue
    const month = Number(m[1])
    const day = Number(m[2])
    if (month < 1 || month > 12) continue
    if (day < 1 || day > 31) continue
    out.push({ month, day })
  }
  return out
}

/** 无年份的 M-D：取不晚于今天的最近日期；逐个取最大日。 */
export function latestMonthDay(entries, todayStr) {
  const today = parseYmd(todayStr)
  if (!today) return ''
  let best = ''
  for (const { month, day } of entries) {
    if (!Number.isInteger(month) || !Number.isInteger(day)) continue
    if (month < 1 || month > 12 || day < 1) continue
    let year = today.y
    if (day > daysInMonth(year, month)) continue
    let candidate = formatYmd(year, month, day)
    if (candidate > todayStr) {
      year -= 1
      if (day > daysInMonth(year, month)) continue
      candidate = formatYmd(year, month, day)
    }
    if (!best || candidate > best) best = candidate
  }
  return best
}

/** 从文件名认日期（daily-files 口径）；认不出回空串。 */
export function dateFromFileName(name) {
  const m = DAILY_FILE.exec(String(name ?? ''))
  if (!m) return ''
  const ymd = `${m[1]}-${m[2]}-${m[3]}`
  return isYmd(ymd) ? ymd : ''
}

/** 日期平移 n 天（落笔日判据用；认不出回空串）。 */
function shiftDay(ymd, n) {
  const d = parseYmd(ymd)
  if (!d) return ''
  const t = new Date(Date.UTC(d.y, d.m - 1, d.d + n))
  return formatYmd(t.getUTCFullYear(), t.getUTCMonth() + 1, t.getUTCDate())
}

/** 一篇手写本的落笔日：文件名日期 → 标题日期（无年份按今天归年）→ 修改时间兜底时区日。 */
export function bookDate(cand, text, todayStr, timeZone) {
  const byName = dateFromFileName(cand?.name)
  if (byName) return byName
  const monthDay = latestMonthDay(parseHeadingDates(text), todayStr)
  const mtimeDay = ymdOf(cand?.stat?.mtimeMs, timeZone) || ''
  if (!monthDay) return mtimeDay
  if (!mtimeDay) return monthDay
  // T-178：正文里写 `## 12-25` 这类行（待办小标题、引述别人的日期）也会被标题判据认成落笔日，
  // 而「按今天归年」会把将来的日子折回去年 → 账挂到错日期上。
  // 标题日期不可能晚于这篇文件写成的那天：改用修改日做年锚，晚一天以上（容跨时区）就当误命中，
  // 回退修改日；只有「跨年补写」（元旦补写去年年底那篇）才允许取前一年。
  const m = /^\d{4}-(\d{2})-(\d{2})$/.exec(monthDay)
  if (!m) return mtimeDay
  const upper = shiftDay(mtimeDay, 1)
  const sameYear = `${mtimeDay.slice(0, 4)}-${m[1]}-${m[2]}`
  if (sameYear <= upper) return sameYear
  const prevYear = `${Number(mtimeDay.slice(0, 4)) - 1}-${m[1]}-${m[2]}`
  if (prevYear <= upper && prevYear >= shiftDay(mtimeDay, -60)) return prevYear
  return mtimeDay
}

/** 读一篇时传的 date 参数归一：YYYY-MM-DD 或 M-D（按今天归年）→ YYYY-MM-DD；认不出回空串。 */
export function normalizeBookDate(raw, todayStr) {
  const s = clean(raw)
  if (!s) return ''
  if (isYmd(s)) return s
  const m = /^(\d{1,2})-(\d{1,2})$/.exec(s)
  if (!m) return ''
  const month = Number(m[1])
  const day = Number(m[2])
  if (month < 1 || month > 12 || day < 1 || day > 31) return ''
  return latestMonthDay([{ month, day }], todayStr)
}

/** 列手写本的日期区间参数归一：[from, to]（缺侧用 0000-01-01 / 9999-12-31）；无有效界回 null。 */
export function normalizeDateRange(dateRange) {
  if (!dateRange) return null
  let from = ''
  let to = ''
  if (Array.isArray(dateRange)) {
    from = String(dateRange[0] ?? '')
    to = String(dateRange[1] ?? '')
  } else if (typeof dateRange === 'object') {
    from = String(dateRange.from ?? dateRange.since ?? '')
    to = String(dateRange.to ?? dateRange.until ?? '')
  }
  from = isYmd(from.trim()) ? from.trim() : ''
  to = isYmd(to.trim()) ? to.trim() : ''
  if (!from && !to) return null
  return [from || '0000-01-01', to || '9999-12-31']
}
