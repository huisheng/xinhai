/**
 * intake/books.js —— 进料段·手写本库收录口（扫白名单 → 按哈希增量整篇写入 seam-texts.db）。
 *
 * 边界（阶段 4 户枢收口）：
 *   - 写 `seam-texts.db`（book_docs）的语句只在本文件；路径口径 / 只读口在 store/raw/books.js，
 *     落笔日期解析（文件名日期 / 标题日期 / mtime 兜底）在 derive/books.js，出货在 serve/books.js；
 *   - 只从配置里的房间白名单 + rooms[].books 取件；文件不存在 / 读不出只标 stale 或记 errors，不删行；
 *   - 本文件不依赖 lib/seam（观隙卸载后，装载 / 采集 / 脚本三条触发照常工作），也不读原文库；
 *   - 出错回错误对象 / errors 列表，不抛进主流程。
 */

import { createHash } from 'node:crypto'
import {
  existsSync,
  lstatSync,
  mkdirSync,
  readFileSync,
  readdirSync,
} from 'node:fs'
import { createRequire } from 'node:module'
import { basename, dirname, isAbsolute, join, resolve } from 'node:path'
import { isYmd, normalizeRooms, roomsFromConfig, ymdOf } from '../../config.js'
import {
  BOOKS_DB_FILE,
  NOT_READY_BOOKS,
  UNREADABLE_BOOKS,
  DAILY_FILE,
  booksDbPath,
  clean,
  detectForm,
  filePresent,
  regularDir,
} from '../../raw/books.js'
import { bookDate, normalizeNow } from '../derive/books.js'

const require = createRequire(import.meta.url)

function loadSqlite() {
  return require('node:sqlite')
}

// ── 手写本库（seam-texts.db）写 / 读连接 ────────────────────────────────────────

const SCHEMA_SQL = `CREATE TABLE IF NOT EXISTS book_docs (
  room TEXT NOT NULL,
  path TEXT NOT NULL,
  name TEXT NOT NULL,
  date TEXT,
  size INTEGER,
  hash TEXT,
  mtime INTEGER,
  ingestedAt TEXT,
  stale INTEGER NOT NULL DEFAULT 0,
  text TEXT,
  PRIMARY KEY (room, path)
)`

/** 开手写本库连接：create=true 时建目录 / 建表；readOnly=true 时只读。失败回 null。 */
export function openBooksDb(dbPath, { create = true, readOnly = false } = {}) {
  const file = clean(dbPath)
  if (!file) return null
  if (!existsSync(file) && !create) return null
  let sqlite
  try {
    sqlite = loadSqlite()
  } catch {
    return null
  }
  let db
  try {
    if (!readOnly) mkdirSync(dirname(file), { recursive: true })
    db = new sqlite.DatabaseSync(file, { readOnly })
    try {
      db.exec('PRAGMA busy_timeout = 5000')
    } catch {
      /* busy_timeout 失败不致命 */
    }
    if (!readOnly) db.exec(SCHEMA_SQL)
    return db
  } catch {
    try {
      db?.close?.()
    } catch {
      /* 关不掉也不影响 */
    }
    return null
  }
}

// ── 收录：扫白名单 → 按哈希增量整篇写入 ──────────────────────────────────────

function resolveBookEntry(room, entry) {
  const raw = clean(entry)
  if (!raw) return ''
  if (isAbsolute(raw) || /^[a-zA-Z]:[\\/]/.test(raw)) return resolve(raw)
  const cwd = clean(room?.cwd)
  return cwd ? resolve(cwd, raw) : resolve(raw)
}

function mdCandidate(file, { requireNameDate = false } = {}) {
  const raw = clean(file)
  if (!raw || !/\.md$/i.test(raw)) return null
  const abs = resolve(raw)
  let st
  try {
    st = lstatSync(abs)
  } catch {
    return null
  }
  if (st.isSymbolicLink() || !st.isFile()) return null
  const name = basename(abs)
  if (requireNameDate) {
    const m = DAILY_FILE.exec(name)
    if (!m || !isYmd(`${m[1]}-${m[2]}-${m[3]}`)) return null
  }
  return { path: abs, name, stat: st }
}

function collectCandidates(room, errors) {
  const out = new Map()
  const add = (cand) => {
    if (!cand) return
    const key = cand.path.toLowerCase()
    if (!out.has(key)) out.set(key, cand)
  }
  const ledger = clean(room?.ledger)
  if (ledger) {
    const form = room?.form === 'single-file' || room?.form === 'daily-files' ? room.form : detectForm(ledger)
    if (form === 'daily-files') {
      if (regularDir(ledger)) {
        let entries = []
        try {
          entries = readdirSync(ledger, { withFileTypes: true })
        } catch {
          entries = []
        }
        for (const entry of entries) {
          const name = String(entry?.name ?? '')
          if (!name || !DAILY_FILE.test(name)) continue
          if (entry.isSymbolicLink() || !entry.isFile()) continue
          add(mdCandidate(join(ledger, name), { requireNameDate: true }))
        }
      }
    } else if (form === 'single-file') {
      add(mdCandidate(ledger))
    }
  }
  const books = Array.isArray(room?.books) ? room.books : []
  for (const entry of books) {
    const target = resolveBookEntry(room, entry)
    if (!target) continue
    const cand = mdCandidate(target)
    if (!cand) {
      if (!errors.some((line) => line === `${basename(target || String(entry))} 不在或不可读`)) {
        errors.push(`${basename(target || String(entry))} 不在或不可读`)
      }
      continue
    }
    add(cand)
  }
  return out
}

function emptySyncResult(dbPath, dryRun) {
  return {
    ok: true,
    dryRun,
    dbPath,
    rooms: 0,
    roomStats: [],
    added: 0,
    updated: 0,
    unchanged: 0,
    stale: 0,
    errors: [],
  }
}

/**
 * 同步手写本库：对每屋白名单里被改过/新增的文件整篇复制进 book_docs；没变的跳过；
 * 不在白名单 / 已消失的文件只标 stale，不删行。
 * @param {{paths?:object, rawConfig?:object, rooms?:Array, dbPath?:string, create?:boolean,
 *   dryRun?:boolean, onlyRoom?:string, now?:Date|number|string, today?:string,
 *   timeZone?:string, logger?:object}} [options]
 */
export function syncBooks(options = {}) {
  const {
    paths = null,
    rawConfig = null,
    rooms = null,
    dbPath = '',
    create = true,
    dryRun = false,
    onlyRoom = '',
    now = null,
    today = '',
    timeZone = '',
  } = options
  const list = normalizeRooms(rooms ?? roomsFromConfig(rawConfig))
  const file = clean(dbPath) || booksDbPath(paths)
  if (list.length === 0) {
    return { ...emptySyncResult(file, dryRun), skipped: true, reason: 'no-rooms' }
  }
  if (!file) {
    return { ...emptySyncResult('', dryRun), ok: false, error: NOT_READY_BOOKS }
  }
  const targets = onlyRoom ? list.filter((room) => room.name === onlyRoom) : list
  const nowDate = normalizeNow(now)
  const todayStr = isYmd(today) ? today : ymdOf(nowDate, timeZone)
  const summary = { ...emptySyncResult(file, dryRun), rooms: targets.length }
  let db = null
  try {
    if (!dryRun) {
      if (!existsSync(file) && !create) {
        return { ...summary, ok: false, error: NOT_READY_BOOKS }
      }
      db = openBooksDb(file, { create: true, readOnly: false })
      if (!db) return { ...summary, ok: false, error: UNREADABLE_BOOKS }
    } else if (existsSync(file)) {
      db = openBooksDb(file, { create: false, readOnly: true })
      if (!db) return { ...summary, ok: false, error: UNREADABLE_BOOKS }
    }
    for (const room of targets) {
      const stat = { name: room.name, total: 0, added: 0, updated: 0, unchanged: 0, stale: 0 }
      const existing = new Map()
      if (db) {
        let rows
        try {
          rows = db
            .prepare('SELECT room, path, name, date, size, hash, mtime, stale FROM book_docs WHERE room = ?')
            .all(room.name)
        } catch {
          return { ...summary, ok: false, error: UNREADABLE_BOOKS }
        }
        for (const row of rows) existing.set(String(row.path).toLowerCase(), row)
      }
      const candidates = collectCandidates(room, summary.errors)
      stat.total = candidates.size
      const seen = new Set()
      for (const [key, cand] of candidates) {
        seen.add(key)
        let buffer
        try {
          buffer = readFileSync(cand.path)
        } catch {
          summary.errors.push(`读不出 ${cand.name}`)
          continue
        }
        const hash = createHash('sha256').update(buffer).digest('hex')
        const size = buffer.length
        const mtime = Math.trunc(cand.stat.mtimeMs)
        const prev = existing.get(key)
        if (prev && String(prev.hash ?? '') === hash) {
          stat.unchanged += 1
          if (
            !dryRun &&
            (Number(prev.stale ?? 0) !== 0 ||
              Number(prev.size ?? -1) !== size ||
              Number(prev.mtime ?? -1) !== mtime ||
              String(prev.name ?? '') !== cand.name)
          ) {
            db.prepare('UPDATE book_docs SET name = ?, size = ?, mtime = ?, stale = 0 WHERE room = ? AND path = ?').run(
              cand.name,
              size,
              mtime,
              room.name,
              prev.path,
            )
          }
          continue
        }
        const text = buffer.toString('utf8')
        const date = bookDate(cand, text, todayStr, timeZone)
        if (prev) stat.updated += 1
        else stat.added += 1
        if (!dryRun) {
          db.prepare(
            `INSERT INTO book_docs (room, path, name, date, size, hash, mtime, ingestedAt, stale, text)
             VALUES (?, ?, ?, ?, ?, ?, ?, ?, 0, ?)
             ON CONFLICT(room, path) DO UPDATE SET
               name = excluded.name,
               date = excluded.date,
               size = excluded.size,
               hash = excluded.hash,
               mtime = excluded.mtime,
               ingestedAt = excluded.ingestedAt,
               stale = 0,
               text = excluded.text`,
          ).run(room.name, cand.path, cand.name, date, size, hash, mtime, nowDate.toISOString(), text)
        }
      }
      for (const [key, row] of existing) {
        if (seen.has(key)) continue
        const present = filePresent(row.path)
        const wasStale = Number(row.stale ?? 0) !== 0
        if (!present && !wasStale) {
          stat.stale += 1
          if (!dryRun) db.prepare('UPDATE book_docs SET stale = 1 WHERE room = ? AND path = ?').run(room.name, row.path)
        } else if (present && wasStale) {
          if (!dryRun) db.prepare('UPDATE book_docs SET stale = 0 WHERE room = ? AND path = ?').run(room.name, row.path)
        }
      }
      summary.added += stat.added
      summary.updated += stat.updated
      summary.unchanged += stat.unchanged
      summary.stale += stat.stale
      summary.roomStats.push(stat)
    }
    return summary
  } catch {
    return { ...summary, ok: false, error: UNREADABLE_BOOKS }
  } finally {
    try {
      db?.close?.()
    } catch {
      /* 关不掉也不影响 */
    }
  }
}

export { BOOKS_DB_FILE }
