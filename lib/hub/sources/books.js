/**
 * sources/books.js —— books 源适配器：她们写的日记 / 账（手写本库）。
 *
 * 边界（阶段 4 户枢收口后）：
 *   - hub 是手写本原文库（seam-texts.db）的唯一读方：拿 store/raw/books.js 的只读句柄直读 book_docs，
 *     本地账本文件还在就优先读本地内容，否则回库副本并标「来自库」；
 *   - 收录（扫白名单 / 按哈希整篇写入）归户枢进料段 hinge/intake/books.js 的 syncBooks，
 *     列 / 读之前先触一次 create:false 增量同步（行为与旧 store/books.js 一致）；
 *   - 落笔日期判定口径在 hinge/derive/books.js；本文件不自己解析日期、不写库。
 * 受众门（群世界 / 私聊外人 / 无房间一律拒）已在 hub/index.js 入口过；
 * 本适配器只按入口给的本屋房间取「限本屋那几本」，返回形状与旧 listBooks / readBook 一致。
 */

import { readFileSync } from 'node:fs'
import { getStorePort, isYmd, ymdOf, bookClean, booksDbPath, filePresent, openBooksReadOnly, syncBooks, normalizeBookDate, normalizeDateRange, normalizeNow } from '../store-port.js'

function stripMd(name) {
  return bookClean(name).replace(/\.md$/i, '')
}

const ORDER_SQL =
  "ORDER BY CASE WHEN date IS NULL OR date = '' THEN 1 ELSE 0 END, date DESC, name ASC"

/**
 * 列本屋手写本：先 stat 兜底同步，再读库；本地文件不在的标「来自库」。
 * @returns {{ok:true,items:Array,note?:string}|{ok:false,error:string}}
 */
export function listBooks({ paths = null, dbPath = '', room = null, dateRange = null, now = null, today = '', timeZone = '' } = {}) {
  if (!room || !bookClean(room.name) || !bookClean(room.cwd)) return { ok: false, error: '这不是任何一间屋' }
  const file = bookClean(dbPath) || booksDbPath(paths)
  let sync
  try {
    sync = syncBooks({ paths, dbPath: file, rooms: [room], create: false, now, today, timeZone })
  } catch {
    sync = { ok: false, error: getStorePort().books.NOT_READY_BOOKS }
  }
  if (!sync?.ok) return { ok: false, error: sync?.error || getStorePort().books.NOT_READY_BOOKS }
  let db = null
  try {
    db = openBooksReadOnly(file)
    if (!db) return { ok: false, error: getStorePort().books.NOT_READY_BOOKS }
    let rows
    try {
      rows = db.prepare(`SELECT name, date, size, stale, path FROM book_docs WHERE room = ? ${ORDER_SQL}`).all(room.name)
    } catch {
      return { ok: false, error: getStorePort().books.UNREADABLE_BOOKS }
    }
    const range = normalizeDateRange(dateRange)
    const items = []
    let missing = 0
    for (const row of rows) {
      const date = String(row.date ?? '')
      if (range && (!date || date < range[0] || date > range[1])) continue
      const present = filePresent(row.path)
      if (!present) missing += 1
      items.push({
        name: String(row.name ?? ''),
        date,
        size: Number(row.size ?? 0),
        present,
        source: present ? 'books' : 'books-db',
      })
    }
    if (items.length === 0) return { ok: true, items, note: '这边没记录' }
    if (missing > 0) return { ok: true, items, note: `本地已无 ${missing} 篇（来自库）` }
    return { ok: true, items }
  } catch {
    return { ok: false, error: getStorePort().books.UNREADABLE_BOOKS }
  } finally {
    try {
      db?.close?.()
    } catch {
      /* 关不掉也不影响 */
    }
  }
}

/**
 * 读一篇手写本：本地文件在就优先读本地，否则读库副本并标「来自库」；找不到给最近三篇名字。
 * @returns {{ok:true,name:string,date:string,size:number,present:boolean,source:string,note?:string,text:string,items:Array}|{ok:false,error:string,note?:string}}
 */
export function readBook({ paths = null, dbPath = '', room = null, name = '', date = '', now = null, today = '', timeZone = '' } = {}) {
  if (!room || !bookClean(room.name) || !bookClean(room.cwd)) return { ok: false, error: '这不是任何一间屋' }
  const file = bookClean(dbPath) || booksDbPath(paths)
  let sync
  try {
    sync = syncBooks({ paths, dbPath: file, rooms: [room], create: false, now, today, timeZone })
  } catch {
    sync = { ok: false, error: getStorePort().books.NOT_READY_BOOKS }
  }
  if (!sync?.ok) return { ok: false, error: sync?.error || getStorePort().books.NOT_READY_BOOKS }
  const nowDate = normalizeNow(now)
  const todayStr = isYmd(today) ? today : ymdOf(nowDate, timeZone)
  let db = null
  try {
    db = openBooksReadOnly(file)
    if (!db) return { ok: false, error: getStorePort().books.NOT_READY_BOOKS }
    let rows
    try {
      rows = db.prepare(`SELECT name, date, size, stale, path, text FROM book_docs WHERE room = ? ${ORDER_SQL}`).all(room.name)
    } catch {
      return { ok: false, error: getStorePort().books.UNREADABLE_BOOKS }
    }
    const recentNote = rows.length
      ? `最近三篇：${rows
          .slice(0, 3)
          .map((r) => `《${stripMd(r.name)}》`)
          .join('')}`
      : '这边没记录'
    const wantedName = stripMd(name).toLowerCase()
    const wantedDate = normalizeBookDate(date, todayStr)
    if (!wantedName && !wantedDate) return { ok: false, error: '没有这一篇', note: recentNote }
    let hit = null
    if (wantedName) {
      hit =
        rows.find(
          (row) =>
            stripMd(row.name).toLowerCase() === wantedName &&
            (!wantedDate || String(row.date ?? '') === wantedDate),
        ) || null
    }
    if (!hit && wantedDate) {
      const exact = rows.find(
        (row) =>
          String(row.date ?? '') === wantedDate && String(row.name ?? '').toLowerCase() === `${wantedDate}.md`,
      )
      hit = exact || rows.find((row) => String(row.date ?? '') === wantedDate) || null
    }
    if (!hit) return { ok: false, error: '没有这一篇', note: recentNote }
    let text = ''
    let present = false
    if (filePresent(hit.path)) {
      try {
        text = readFileSync(hit.path, 'utf8')
        present = true
      } catch {
        present = false
      }
    }
    let fromLibrary = false
    if (!present) {
      fromLibrary = true
      text = String(hit.text ?? '')
    }
    const item = {
      name: String(hit.name ?? ''),
      date: String(hit.date ?? ''),
      size: Number(hit.size ?? 0),
      present,
      source: fromLibrary ? 'books-db' : 'books',
    }
    const out = {
      ok: true,
      name: item.name,
      date: item.date,
      size: item.size,
      present,
      source: item.source,
      text,
      items: [item],
    }
    if (fromLibrary) out.note = '来自库'
    return out
  } catch {
    return { ok: false, error: getStorePort().books.UNREADABLE_BOOKS }
  } finally {
    try {
      db?.close?.()
    } catch {
      /* 关不掉也不影响 */
    }
  }
}

/**
 * books 源唯一取数入口（由 hub/index.js 调用）。
 * 入参：{ room, paths, dbPath, action:'books'|'books read'|'list'|'read', name, date, dateRange, now, today, timeZone }
 */
export function recall(input = {}) {
  const room = input.room ?? input.audience?.room ?? null
  if (!room) return { ok: false, error: '这不是任何一间屋' }
  const paths = input.paths ?? null
  const dbPath = bookClean(input.dbPath) || paths?.booksDb || undefined
  const timeZone = bookClean(input.timeZone) || paths?.timeZone || ''
  const action = String(input.action ?? '').trim().toLowerCase()
  const wantRead = action === 'books read' || action === 'read' || input.name != null || input.date != null
  if (wantRead) {
    return readBook({
      paths,
      dbPath,
      room,
      name: input.name ?? input.args?.name,
      date: input.date ?? input.args?.date,
      now: input.now ?? null,
      today: input.today ?? '',
      timeZone,
    })
  }
  return listBooks({
    paths,
    dbPath,
    room,
    dateRange: input.dateRange ?? input.args?.dateRange ?? null,
    now: input.now ?? null,
    today: input.today ?? '',
    timeZone,
  })
}
