/**
 * serve/lite.js —— 出货段·观隙四件结论（日期 + 条数 / 会话信息 / 她的会话集合）。
 *
 * 边界（规矩 4 / §七）：结论只由户枢出；hub 的 lite 源只转发，不自己解析 / 重算 / 查 frames。
 *   - days：按归一化 cwd 数有会话的日期与条数（不读正文，不过滤群私）；
 *   - sessionInfo：会话在帧库里的出生目录与日期跨度（断档提醒用）；
 *   - knownHerSessions：fish 落盘台账里「她自己的会话」集合（只读、容错）。
 * 只读：帧库句柄走 store/raw/db 的 openReadOnly；本段不写库。
 */

import { existsSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { isYmd, normalizeCwd } from '../../config.js'
import { openReadOnly } from '../../raw/db/db.js'

/** 分段前缀匹配：本屋 cwd 与子目录都算这一间屋，「隔壁旧」不算（与 roomOfCwd 同一口径）。 */
const escapeLike = (value) => String(value).replace(/[\\%_]/g, '\\$&')

function sessionCandidates(sessionId) {
  const id = String(sessionId ?? '').trim()
  if (!id) return []
  const out = [id]
  if (id.startsWith('session-')) out.push(id.slice('session-'.length))
  else out.push(`session-${id}`)
  return [...new Set(out)]
}

function resolveConn(input = {}) {
  const db = input.db
  if (db) return { conn: db.db ?? db, owned: null }
  if (input.dbPath) {
    const owned = openReadOnly(input.dbPath)
    return { conn: owned, owned }
  }
  return { conn: null, owned: null }
}

/**
 * 会话 → 帧库里的出生目录与历史跨度（只读）。找不到 / 库不可用回 null。
 * 断档提醒用 cwd 匹配房间；firstDate 用于「是不是她早就存在的会话」判断。
 * @param {{db?:object, dbPath?:string, sessionId?:string}} input
 */
export function sessionInfo(input = {}) {
  const candidates = sessionCandidates(input?.sessionId)
  if (!candidates.length) return null
  const { conn, owned } = resolveConn(input)
  try {
    if (!conn) return null
    const stmt = conn.prepare(
      'SELECT cwd, MIN(date) AS firstDate, MAX(date) AS lastDate, COUNT(*) AS count FROM frames WHERE sessionId = ?',
    )
    for (const id of candidates) {
      const row = stmt.get(id)
      if (!row) continue
      const cwd = String(row.cwd ?? '').trim()
      if (!cwd) continue
      return {
        cwd,
        firstDate: String(row.firstDate ?? ''),
        lastDate: String(row.lastDate ?? ''),
        count: Number(row.count ?? 0),
      }
    }
    return null
  } catch {
    return null
  } finally {
    try { owned?.close?.() } catch { /* 关不掉不算故障 */ }
  }
}

/**
 * 按日期数有会话的帧（不读正文，不过滤群私）。
 * 库不可用 / 查询失败抛 Error('日期取不到')；cwd 为空抛 Error('取不到当前目录')。
 * @param {{db?:object, dbPath?:string, cwd?:string, since?:string, until?:string}} input
 */
export function days(input = {}) {
  const key = normalizeCwd(input?.cwd)
  if (!key) throw new Error('取不到当前目录')
  const since = isYmd(input?.since) ? input.since : '0000-01-01'
  const until = isYmd(input?.until) ? input.until : '9999-12-31'
  const prefix = `${escapeLike(key)}/%`
  const { conn, owned } = resolveConn(input)
  try {
    if (!conn) throw new Error('日期取不到')
    const rows = conn.prepare(
      "SELECT date, COUNT(*) AS entries FROM frames " +
      "WHERE (lower(replace(cwd, char(92), '/')) = ? OR lower(replace(cwd, char(92), '/')) LIKE ? ESCAPE '\\') " +
      'AND date >= ? AND date <= ? ' +
      'GROUP BY date ORDER BY date ASC',
    ).all(key, prefix, since, until)
    return rows.map((row) => ({
      date: String(row.date ?? ''),
      entries: Number(row.entries ?? 0),
      frames: Number(row.entries ?? 0),
    }))
  } catch (error) {
    if (String(error?.message ?? '') === '日期取不到') throw error
    throw new Error('日期取不到')
  } finally {
    try { owned?.close?.() } catch { /* 关不掉不算故障 */ }
  }
}

function readJsonFile(file) {
  try {
    if (!existsSync(file)) return null
    return JSON.parse(readFileSync(file, 'utf8'))
  } catch {
    return null
  }
}

const SESSION_ID_RE = /^session-[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i

function collectSessionIds(value, out, depth = 0) {
  if (!value || depth > 6) return
  if (Array.isArray(value)) {
    for (const item of value) collectSessionIds(item, out, depth + 1)
    return
  }
  if (typeof value !== 'object') return
  for (const [key, item] of Object.entries(value)) {
    if (key === 'sessionId' && typeof item === 'string' && item.trim()) {
      out.add(item.trim())
    } else if (typeof item === 'string' && SESSION_ID_RE.test(item.trim())) {
      out.add(item.trim())
    } else if (item && typeof item === 'object') {
      collectSessionIds(item, out, depth + 1)
    }
  }
}

/**
 * fish 落盘台账里「她自己的会话」集合（只读、容错）：
 *   - home.json 的 sessionId / rotatedFrom / rotatedTo / pressureRoomIds；
 *   - channels.json 只认带 key 的行；
 *   - bridge.json 的会话认领（若存在）。
 * 读不到就是空集，不当作错误。
 */
export function knownHerSessions(paths = {}) {
  const out = new Set()
  const fishRoot = String(paths?.fishRoot || '').trim()
  if (!fishRoot) return out
  const home = readJsonFile(join(fishRoot, 'home.json'))
  if (home && typeof home === 'object') collectSessionIds(home, out)
  const channels = readJsonFile(String(paths?.channels || '').trim() || join(fishRoot, 'channels.json'))
  const rows = Array.isArray(channels)
    ? channels
    : Array.isArray(channels?.list)
      ? channels.list
      : Array.isArray(channels?.channels)
        ? channels.channels
        : []
  for (const row of rows) {
    if (!row || typeof row !== 'object') continue
    if (row.key === undefined || row.key === null || String(row.key).trim() === '') continue
    if (typeof row.sessionId === 'string' && row.sessionId.trim()) out.add(row.sessionId.trim())
  }
  collectSessionIds(readJsonFile(join(fishRoot, 'bridge.json')), out)
  return out
}
