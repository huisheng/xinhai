/**
 * store/raw/books.js —— 手写本原文库（seam-texts.db）与账本文件的只读访问口。
 *
 * 边界（阶段 4 户枢收口）：
 *   - 本文件只给「只读句柄 / 路径 / 盘上账本读取」；写 seam-texts.db 的语句只在
 *     `store/hinge/intake/books.js`（户枢进料段收录口）。
 *   - hub 的 books 源（hub/sources/books.js）拿这里的只读句柄直读原文手写本库；
 *     serve/books.js 拿这里的账本读取认落笔日；两侧都不自己 openDb / 拼库路径。
 *   - 路径口径不变：paths.booksDb → paths.root/seam-texts.db → fishRoot/xinhai/seam-texts.db。
 */

import { lstatSync, readdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { isYmd } from '../config.js'
import { openReadOnly } from './db/db.js'

export const BOOKS_DB_FILE = 'seam-texts.db'
export const NOT_READY_BOOKS = '手写本通道未就绪'
export const UNREADABLE_BOOKS = '读不出手写本库'

export const clean = (value) => (typeof value === 'string' ? value.trim() : '')

export function isPlainObject(value) {
  return !!value && typeof value === 'object' && !Array.isArray(value)
}

// ── 读盘：普通文件 / 目录（不跟符号链接 / 目录联接） ──────────────────────────

function regularFile(path) {
  try {
    const st = lstatSync(path)
    if (st.isSymbolicLink() || !st.isFile()) return null
    return st
  } catch {
    return null
  }
}

export function regularDir(path) {
  try {
    const st = lstatSync(path)
    if (st.isSymbolicLink() || !st.isDirectory()) return null
    return st
  } catch {
    return null
  }
}

/** 文件是否还在盘上（普通 .md 文件，不跟符号链接）。 */
export function filePresent(path) {
  const file = clean(path)
  if (!file || !/\.md$/i.test(file)) return false
  return !!regularFile(file)
}

export const DAILY_FILE = /^(\d{4})-(\d{2})-(\d{2}).*\.md$/i

/** 列出 daily-files 目录下的 *.md 普通文件（跳过符号链接 / 目录 / 其它后缀）。 */
export function readDailyFiles(dir) {
  if (!regularDir(dir)) return { ok: false, error: 'unreadable' }
  let entries
  try {
    entries = readdirSync(dir, { withFileTypes: true })
  } catch {
    return { ok: false, error: 'unreadable' }
  }
  const files = []
  for (const entry of entries) {
    const name = String(entry?.name ?? '')
    if (!name || !/\.md$/i.test(name)) continue
    if (entry.isSymbolicLink() || !entry.isFile()) continue
    const full = join(dir, name)
    const st = regularFile(full)
    if (!st) continue
    let date = ''
    const m = DAILY_FILE.exec(name)
    if (m) {
      const ymd = `${m[1]}-${m[2]}-${m[3]}`
      if (isYmd(ymd)) date = ymd
    }
    files.push({ name, path: full, date, mtimeMs: st.mtimeMs })
  }
  return { ok: true, files }
}

export function readSingleFile(file) {
  if (!/\.md$/i.test(String(file ?? ''))) return { ok: false, error: 'unreadable' }
  const st = regularFile(file)
  if (!st) return { ok: false, error: 'unreadable' }
  try {
    const text = readFileSync(file, 'utf8')
    return { ok: true, text, mtimeMs: st.mtimeMs }
  } catch {
    return { ok: false, error: 'unreadable' }
  }
}

/** 账本形态：目录=daily-files，普通文件=single-file，其它/不存在=''。 */
export function detectForm(ledger) {
  if (regularDir(ledger)) return 'daily-files'
  if (regularFile(ledger)) return 'single-file'
  return ''
}

/** 手写本库路径：paths.booksDb → paths.root/seam-texts.db → fishRoot/xinhai/seam-texts.db。 */
export function booksDbPath(paths) {
  if (isPlainObject(paths)) {
    if (clean(paths.booksDb)) return clean(paths.booksDb)
    if (clean(paths.root)) return join(paths.root, BOOKS_DB_FILE)
    if (clean(paths.fishRoot)) return join(paths.fishRoot, 'xinhai', BOOKS_DB_FILE)
  }
  return ''
}

/**
 * 只读打开手写本库（不建库、不改 schema、不写盘）；库不存在 / 打不开回 null。
 * 供 hub books 源直读原文手写本用；写口在 hinge/intake/books.js。
 * @param {string} dbPath
 */
export function openBooksReadOnly(dbPath) {
  const file = clean(dbPath)
  if (!file) return null
  return openReadOnly(file)
}
