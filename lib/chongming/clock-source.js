/**
 * 重明 · 日期时间源（首期）：只读系统时钟与心海现行 timeZone，产出本地日历事实。
 *
 * 边界：不读库、不写状态、不调用其他插件的内部函数；timeZone 缺失/非法、时钟不可用
 * 一律抛错，由投递层按“失败不投”处理，绝不回退到电脑主机本地时区。
 */
const WEEKDAY_LABELS = Object.freeze({
  Sun: '周日', Mon: '周一', Tue: '周二', Wed: '周三', Thu: '周四', Fri: '周五', Sat: '周六',
})

function toInstant(value) {
  const date = value instanceof Date ? new Date(value.getTime()) : new Date(value)
  if (Number.isNaN(date.getTime())) throw new Error('时钟不可用')
  return date
}

/**
 * @param {{now?: Date|number|string, timeZone?: string}} [options]
 * @returns {{timeZone:string, year:number, month:number, day:number, hour:number, minute:number, weekday:string, weekdayLabel:string, dateKey:string, inCrossYearWindow:boolean}}
 */
export function readClockFacts({ now = new Date(), timeZone } = {}) {
  const tz = typeof timeZone === 'string' ? timeZone.trim() : ''
  if (!tz) throw new Error('缺少 timeZone')
  let parts
  try {
    parts = new Intl.DateTimeFormat('en-US-u-ca-gregory-nu-latn', {
      timeZone: tz,
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
      weekday: 'short',
      hour: '2-digit',
      minute: '2-digit',
      hourCycle: 'h23',
    }).formatToParts(toInstant(now))
  } catch {
    throw new Error('时区或时钟不可识别')
  }
  const map = Object.create(null)
  for (const part of parts) {
    if (part && part.type !== 'literal') map[part.type] = part.value
  }
  const year = Number(map.year)
  const month = Number(map.month)
  const day = Number(map.day)
  const hour = Number(map.hour)
  const minute = Number(map.minute)
  if (
    !Number.isInteger(year) || year < 1 || year > 9999 ||
    !Number.isInteger(month) || month < 1 || month > 12 ||
    !Number.isInteger(day) || day < 1 || day > 31 ||
    !Number.isInteger(hour) || hour < 0 || hour > 23 ||
    !Number.isInteger(minute) || minute < 0 || minute > 59
  ) throw new Error('时钟返回的日历字段不合法')
  const weekdayLabel = WEEKDAY_LABELS[map.weekday]
  if (!weekdayLabel) throw new Error('时钟返回的星期不合法')
  const yyyy = String(year).padStart(4, '0')
  const mm = String(month).padStart(2, '0')
  const dd = String(day).padStart(2, '0')
  const inCrossYearWindow = (month === 12 && day === 31) || (month === 1 && day <= 3)
  return Object.freeze({
    timeZone: tz, year, month, day, hour, minute,
    weekday: map.weekday, weekdayLabel,
    dateKey: `${yyyy}-${mm}-${dd}`,
    inCrossYearWindow,
  })
}
