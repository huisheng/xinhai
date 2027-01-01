/**
 * filters.js —— T-56：条目过滤的统一语义与 SQL 片段。
 *
 * kind = entries.sourceKind（user 入站消息 / model 模型输出），不是 identity。
 * from / to = entries.ts 的毫秒时间上下界（闭区间），比 since / until 的日粒度更细。
 * 同时给出 since/until 与 from/to 时取交集（全部 AND），不因冗余条件报错；from > to 自然得到空集。
 * 纯日期（YYYY-MM-DD）按配置时区切当地日界：from 为当日 00:00:00.000，to 为当日 23:59:59.999。
 * from/to 也认带 Z 或 ±HH:mm 的 ISO 时间和毫秒整数；不带偏移的日期时间按配置时区解释。
 */

import { normalizeTimeZone } from './store-port.js'

const ENTRY_SOURCE_KINDS = Object.freeze(['user', 'model'])
const DEFAULT_TZ = 'Asia/Shanghai'
const LOCAL_RE = /^(\d{4})-(\d{1,2})-(\d{1,2})(?:[T ](\d{1,2}):(\d{2})(?::(\d{2})(?:\.(\d{1,3}))?)?)?$/
const OFFSET_RE = /(?:Z|[+-]\d{2}:?\d{2})$/i

// 时区归一只有 store/hinge/derive/text.js 一份实现；无效 IANA 名回退 Asia/Shanghai。
const validTimeZone = normalizeTimeZone

function localParts(ms, tz) {
  const fmt = new Intl.DateTimeFormat('en-CA', {
    timeZone: tz, year: 'numeric', month: '2-digit', day: '2-digit',
    hour: '2-digit', minute: '2-digit', second: '2-digit', hourCycle: 'h23',
  })
  const parts = fmt.formatToParts(ms)
  const get = (t) => parts.find((p) => p.type === t)?.value ?? ''
  return { year: get('year'), month: get('month'), day: get('day'), hour: get('hour'), minute: get('minute'), second: get('second') }
}

function sameLocal(a, b) {
  return ['year', 'month', 'day', 'hour', 'minute', 'second'].every((k) => Number(a[k]) === Number(b[k]))
}

/** 本地墙上时间 → epoch ms；不存在的夏令时缺口返回 null（调用方报非法）。 */
function zonedLocalToMs(y, mo, d, h, mi, s, ms, tz) {
  const guessed = Date.UTC(y, mo - 1, d, h, mi, s, ms)
  let at = guessed
  for (let i = 0; i < 4; i++) {
    const p = localParts(at, tz)
    const asUtc = Date.UTC(Number(p.year), Number(p.month) - 1, Number(p.day), Number(p.hour), Number(p.minute), Number(p.second), ms)
    const next = at - (asUtc - guessed)
    if (next === at) break
    at = next
  }
  const p = localParts(at, tz)
  const wanted = { year: y, month: mo, day: d, hour: h, minute: mi, second: s }
  return sameLocal(p, wanted) ? at : null
}

function parseTimeBound(raw, edge, timeZone) {
  if (raw === undefined || raw === null) return { ok: true, value: null }
  const tz = validTimeZone(timeZone)
  let ms = null
  if (typeof raw === 'number') {
    if (Number.isInteger(raw) && Math.abs(raw) <= 8640000000000000) ms = raw
  } else if (typeof raw === 'string') {
    const s = raw.trim()
    if (!s) return { ok: true, value: null }
    if (/^-?\d+$/.test(s)) {
      const n = Number(s)
      if (Number.isSafeInteger(n) && Math.abs(n) <= 8640000000000000) ms = n
    } else {
      const m = LOCAL_RE.exec(s)
      if (m) {
        const [y, mo, d, hh = '0', mi = '0', ss = '0', frac = '0'] = [m[1], m[2], m[3], m[4], m[5], m[6], m[7]]
        const dateOnly = m[4] === undefined
        const yNum = Number(y), moNum = Number(mo), dNum = Number(d)
        const hNum = Number(hh), miNum = Number(mi), ssNum = Number(ss), msNum = Number(frac.padEnd(3, '0'))
        const chk = new Date(Date.UTC(yNum, moNum - 1, dNum, hNum, miNum, ssNum, msNum))
        const calendarOk = chk.getUTCFullYear() === yNum && chk.getUTCMonth() === moNum - 1 && chk.getUTCDate() === dNum && hNum >= 0 && hNum <= 23 && miNum <= 59 && ssNum <= 59
        if (!calendarOk) return { ok: false, error: `时间参数格式不对：${String(raw).slice(0, 40)}（请给 ISO 时间或毫秒整数）。` }
        if (dateOnly) {
          const start = zonedLocalToMs(yNum, moNum, dNum, 0, 0, 0, 0, tz)
          if (start === null) return { ok: false, error: `时间参数按 ${tz} 无法解析。` }
          ms = edge === 'to' ? start + 86400000 - 1 : start
          // 个别时区在午夜切换 DST：to 用「下一天零点减 1ms」更稳，避免假设整天恰好 24h。
          if (edge === 'to') {
            const n = new Date(Date.UTC(yNum, moNum - 1, dNum + 1))
            const nextStart = zonedLocalToMs(n.getUTCFullYear(), n.getUTCMonth() + 1, n.getUTCDate(), 0, 0, 0, 0, tz)
            if (nextStart !== null) ms = nextStart - 1
          }
        } else {
          const local = zonedLocalToMs(yNum, moNum, dNum, hNum, miNum, ssNum, msNum, tz)
          if (local === null) return { ok: false, error: `时间参数在 ${tz} 不存在（可能是夏令时缺口）。` }
          ms = local
        }
      } else if (OFFSET_RE.test(s)) {
        const n = Date.parse(s.replace(' ', 'T'))
        if (Number.isFinite(n) && Math.abs(n) <= 8640000000000000) ms = n
      }
    }
  }
  if (ms === null) return { ok: false, error: `时间参数格式不对：${String(raw).slice(0, 40)}（请给 ISO 时间或毫秒整数）。` }
  return { ok: true, value: ms }
}

/**
 * T-543：纯日期字符串按配置时区切日界成毫秒（from = 当日 00:00:00.000，to = 当日 23:59:59.999）。
 * 与 from/to 入参的纯日期口径同一实现；给查询时间锚换算边界用。
 */
export function dateBoundToMs(dateStr, edge, timeZone = DEFAULT_TZ) {
  return parseTimeBound(String(dateStr ?? '').trim(), edge === 'to' ? 'to' : 'from', validTimeZone(timeZone))
}

/** 解析 kind/from/to。不合法就返回 error，绝不静默当作没过滤。 */
export function parseEntryFilters(args = {}, timeZone = DEFAULT_TZ) {
  let kind = ''
  const rawKind = args?.kind
  if (rawKind !== undefined && rawKind !== null && String(rawKind).trim() !== '') {
    kind = String(rawKind).trim().toLowerCase()
    if (!ENTRY_SOURCE_KINDS.includes(kind)) return { ok: false, error: 'kind 只收 user（入站消息）或 model（模型输出）。' }
  }
  const tz = validTimeZone(timeZone)
  const from = parseTimeBound(args?.from, 'from', tz)
  if (!from.ok) return { ok: false, error: `from：${from.error}` }
  const to = parseTimeBound(args?.to, 'to', tz)
  if (!to.ok) return { ok: false, error: `to：${to.error}` }
  // since/until 也是过滤条件：非法格式或日历日期不能被 parseDateCond 的 null 悄悄吞掉。
  const since = parseDateCondDetailed(args?.since, 'gte')
  if (!since.ok) return { ok: false, error: `since：${since.error}` }
  const until = parseDateCondDetailed(args?.until, 'lte')
  if (!until.ok) return { ok: false, error: `until：${until.error}` }
  if (from.value !== null && to.value !== null && from.value > to.value) {
    // 不是坏参数，只是两个闭区间没交集；保留条件让 SQL 得到真正的空。
  }
  return { ok: true, kind, fromTs: from.value, toTs: to.value, timeZone: tz }
}

export function applyEntryFilters(where, params, filters, alias = 'e') {
  if (!filters?.ok) return
  if (filters.kind) { where.push(`${alias}.sourceKind = ?`); params.push(filters.kind) }
  if (filters.fromTs !== null && filters.fromTs !== undefined) { where.push(`${alias}.ts >= ?`); params.push(filters.fromTs) }
  if (filters.toTs !== null && filters.toTs !== undefined) { where.push(`${alias}.ts <= ?`); params.push(filters.toTs) }
}

function isLeapYear(y) {
  return (y % 4 === 0 && y % 100 !== 0) || y % 400 === 0
}

function lastDayOfMonth(y, m) {
  if (m === 2) return isLeapYear(y) ? 29 : 28
  return (m === 4 || m === 6 || m === 9 || m === 11) ? 30 : 31
}

function validYmd(y, m, d) {
  return Number.isInteger(y) && y >= 1 && y <= 9999 && Number.isInteger(m) && m >= 1 && m <= 12 &&
    Number.isInteger(d) && d >= 1 && d <= lastDayOfMonth(y, m)
}

/** 日期参数只收字符串（或整数形式的紧凑日期）；空值表示不筛。其它类型返回 null 交给报错。 */
function dateCondText(raw) {
  if (raw === undefined || raw === null) return ''
  if (typeof raw === 'string') return raw.trim()
  if (typeof raw === 'number' && Number.isInteger(raw)) return String(raw)
  return null
}

function dateCondRawLabel(raw) {
  try { return String(raw).slice(0, 40) } catch { return '?' }
}

function dateCondError(raw) {
  return `日期参数格式或日历日期不对：${dateCondRawLabel(raw)}（请给真实的 YYYY-MM-DD、YYYYMMDD 或 MM-DD 日期）。`
}

/**
 * since / until 的严格解析。语法、月数、当月天数和闰年全部在这里验；
 * MM-DD 没有年份，按闰年日历（2 月 29 日合法）验月日。
 * 返回 { ok, cond } 或 { ok:false, error }，保留「空 = 不筛」与「非法 = 报错」的区别。
 */
function parseDateCondDetailed(raw, bound, alias = 'e') {
  const s = dateCondText(raw)
  if (s === null) return { ok: false, error: dateCondError(raw) }
  if (!s) return { ok: true, cond: null }
  const cmp = bound === 'gte' ? '>=' : '<='
  let m = /^(\d{4})-(\d{1,2})-(\d{1,2})$/.exec(s)
  if (!m) m = /^(\d{4})(\d{2})(\d{2})$/.exec(s)
  if (m) {
    const y = Number(m[1]), mo = Number(m[2]), d = Number(m[3])
    if (!validYmd(y, mo, d)) return { ok: false, error: dateCondError(raw) }
    return { ok: true, cond: { kind: 'full', clause: `${alias}.date ${cmp} ?`, param: `${m[1]}-${String(mo).padStart(2, '0')}-${String(d).padStart(2, '0')}` } }
  }
  m = /^(\d{1,2})-(\d{1,2})$/.exec(s)
  if (m) {
    const mo = Number(m[1]), d = Number(m[2])
    if (!validYmd(2000, mo, d)) return { ok: false, error: dateCondError(raw) }
    return { ok: true, cond: { kind: 'md', clause: `substr(${alias}.date, 6) ${cmp} ?`, param: `${String(mo).padStart(2, '0')}-${String(d).padStart(2, '0')}` } }
  }
  return { ok: false, error: dateCondError(raw) }
}

/** 从字符串日期解析出完整年月日或月日；供 since/until 日界使用。非法/空返回 null。 */
function parseDateCond(raw, bound, alias = 'e') {
  const parsed = parseDateCondDetailed(raw, bound, alias)
  return parsed.ok ? parsed.cond : null
}

/** since/until 的日界条件（双月日倒置按跨年 OR，其余 AND）。 */
export function pushSinceUntil(where, params, args, alias = 'e') {
  const from = parseDateCond(args?.since, 'gte', alias)
  const to = parseDateCond(args?.until, 'lte', alias)
  if (from && to && from.kind === 'md' && to.kind === 'md' && from.param > to.param) {
    where.push(`(substr(${alias}.date, 6) >= ? OR substr(${alias}.date, 6) <= ?)`)
    params.push(from.param, to.param)
    return
  }
  if (from) { where.push(from.clause); params.push(from.param) }
  if (to) { where.push(to.clause); params.push(to.param) }
}
