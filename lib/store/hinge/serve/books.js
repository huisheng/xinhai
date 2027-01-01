/**
 * serve/books.js —— 出货段·手写本落笔结论（「这一间最后落笔是哪天」/「哪些日期已落账」）。
 *
 * 结论只由户枢出：判定口径（文件名日期 / 二级标题 / mtime 兜底）在 derive/books.js，
 * 盘上账本读取在 raw/books.js，这里只按房间把结论拼出来（不写库、不拼 hub 返回格式）。
 */

import {
  detectForm,
  readDailyFiles,
  readSingleFile,
} from '../../raw/books.js'
import {
  latestMonthDay,
  normalizeToday,
  parseHeadingDates,
} from '../derive/books.js'
import { ymdOf } from '../../config.js'

function lastWriteDaily(dir, todayStr, timeZone) {
  const res = readDailyFiles(dir)
  if (!res.ok) return { ok: false, error: 'unreadable' }
  if (res.files.length === 0) return { ok: false, error: 'empty' }
  const dated = res.files.filter((f) => f.date && f.date <= todayStr)
  if (dated.length > 0) {
    let best = dated[0]
    for (const f of dated) if (f.date > best.date) best = f
    return { ok: true, date: best.date, source: 'daily-files', reliable: true, file: best.name }
  }
  // 有 *.md 但没一个能认出日期 → 取最新文件修改时间兜底，并标不可靠。
  let newest = null
  for (const f of res.files) if (!newest || f.mtimeMs > newest.mtimeMs) newest = f
  if (!newest) return { ok: false, error: 'empty' }
  const date = ymdOf(newest.mtimeMs, timeZone)
  if (!date) return { ok: false, error: 'unreadable' }
  return { ok: true, date, source: 'mtime', reliable: false, note: '按文件修改时间兜底', file: newest.name }
}

function lastWriteSingle(file, todayStr, timeZone) {
  const res = readSingleFile(file)
  if (!res.ok) return { ok: false, error: 'unreadable' }
  if (!res.text.trim()) return { ok: false, error: 'empty' }
  const date = latestMonthDay(parseHeadingDates(res.text), todayStr)
  if (date) return { ok: true, date, source: 'single-file', reliable: true }
  const mtimeDate = ymdOf(res.mtimeMs, timeZone)
  if (!mtimeDate) return { ok: false, error: 'unreadable' }
  return { ok: true, date: mtimeDate, source: 'mtime', reliable: false, note: '账本里没认出日期，按修改时间兜底' }
}

/**
 * 取房间账本的最后落笔日（观隙 brief / gapwatch 用；判定口径只此一份）。
 * opts.track='diary' 且房间配了 diary 时改读日记（形态按路径自动认，不用 ledger 的 form）；
 * 没配 diary 仍按 ledger。
 * @param {object} room 已解析的房间（ledger / form / diary / word…）
 * @param {{today?:string|Date|number, timeZone?:string, track?:string}} [opts]
 * @returns {{ok:true,date:string,source:string,reliable:boolean,note?:string,file?:string}|{ok:false,error:'unconfigured'|'empty'|'unreadable'}}
 */
export function lastWrite(room, opts = {}) {
  const diary = String(room?.diary ?? '').trim()
  const diaryTrack = opts?.track === 'diary' && !!diary
  const ledger = String(diaryTrack ? diary : room?.ledger ?? '').trim()
  if (!ledger) return { ok: false, error: 'unconfigured' }
  const todayStr = normalizeToday(opts.today, opts.timeZone)
  if (!todayStr) return { ok: false, error: 'unreadable' }
  const explicitForm = !diaryTrack && (room?.form === 'single-file' || room?.form === 'daily-files')
    ? room.form
    : ''
  const form = explicitForm || detectForm(ledger)
  if (form === 'single-file') return lastWriteSingle(ledger, todayStr, opts.timeZone)
  if (form === 'daily-files') return lastWriteDaily(ledger, todayStr, opts.timeZone)
  return { ok: false, error: 'unreadable' }
}

/**
 * 列出账本里有落账的日期（gaps 用；不落 mtime 兜底，只看真实日期）。
 * daily-files 认文件名；single-file 认二级标题（无年份按今天归年）。
 * @returns {{ok:true,dates:string[],source:string}|{ok:false,error:string}}
 */
export function scan(room, opts = {}) {
  const ledger = String(room?.ledger ?? '').trim()
  if (!ledger) return { ok: false, error: 'unconfigured' }
  const todayStr = normalizeToday(opts.today, opts.timeZone)
  if (!todayStr) return { ok: false, error: 'unreadable' }
  const form = room?.form === 'single-file' || room?.form === 'daily-files'
    ? room.form
    : detectForm(ledger)
  if (form === 'daily-files') {
    const res = readDailyFiles(ledger)
    if (!res.ok) return res
    const dates = [...new Set(res.files.map((f) => f.date).filter(Boolean))].sort()
    return { ok: true, dates, source: 'daily-files' }
  }
  if (form === 'single-file') {
    const res = readSingleFile(ledger)
    if (!res.ok) return res
    const dates = []
    for (const entry of parseHeadingDates(res.text)) {
      const date = latestMonthDay([entry], todayStr)
      if (date) dates.push(date)
    }
    return { ok: true, dates: [...new Set(dates)].sort(), source: 'single-file' }
  }
  return { ok: false, error: 'unreadable' }
}
