/**
 * store/state.js —— 设·状态段：库统计缓存 + 观隙落笔事实（`<root>/seam-state.json`）。
 *
 * 观隙状态（阶段 3 自 seam/state.js 搬入）只记录每屋最近一次落笔日与来源（可清可重算）；
 * 旧版提醒计数字段（lastReportDate / reportCount）只在读取/迁移时兼容，提醒节流归重明 chongming-state.json。
 * 盘上文件坏了 / 不是对象：读成空态重建。
 * 文件名与路径保持 `~/.dsh-fish/xinhai/seam-state.json` 兼容，旧内容能直接读。
 *
 * meta 缓存部分（X4）：meta 表存 N（正文条目数）与 avgLen（平均字数）。
 * 中立内核，不绑宿主。每条 find 原先都跑 COUNT(*) + AVG(chars) 全表聚合；
 * 现优先读 meta 缓存，meta 缺表 / 缺键 / 非有限正数时回退全表聚合（兜底口径不变）。
 * idf 的 df 仍按查询词查 terms，不经 meta。
 */

import { existsSync, mkdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { resolveWithinRoot } from './path-guard.js'

const KEY_COUNT = 'entry_count'
const KEY_AVG = 'avg_chars'

/** 全表聚合兜底口径：`textNorm != ''` 的正文条目。 */
export function aggregateLibraryStats(db) {
  const nRow = db.prepare("SELECT COUNT(*) c FROM entries WHERE textNorm != ''").get()
  const aRow = db.prepare("SELECT AVG(chars) a FROM entries WHERE textNorm != ''").get()
  return {
    N: Math.max(1, Number(nRow?.c ?? 0)),
    avgLen: Math.max(1, Number(aRow?.a ?? 1)),
  }
}

/** 面板只读快照用的库规模计数；库不可用 / 表缺失时逐项归零，不抛。 */
export function libraryCounts(db) {
  const count = (sql) => {
    if (!db) return 0
    try { return Number(db.prepare(sql).get()?.c ?? 0) } catch { return 0 }
  }
  return {
    entries: count('SELECT COUNT(*) c FROM entries WHERE tombstone = 0'),
    frames: count('SELECT COUNT(*) c FROM frames'),
    sessions: count('SELECT COUNT(DISTINCT sessionId) c FROM frames'),
    entities: count('SELECT COUNT(*) c FROM entities'),
  }
}

/** 读 meta 缓存；缺表 / 缺键 / 非有限正数返回 null，交调用方回退聚合。 */
export function readLibraryMeta(db) {
  try {
    const rows = db.prepare('SELECT key, value FROM meta').all()
    const map = new Map(rows.map((r) => [r.key, Number(r.value)]))
    const N = map.get(KEY_COUNT)
    const avgLen = map.get(KEY_AVG)
    if (!Number.isFinite(N) || N < 1) return null
    if (!Number.isFinite(avgLen) || avgLen < 1) return null
    return { N, avgLen }
  } catch {
    return null
  }
}

/** 重算并覆盖写 meta；调用方应包 try/catch，回写失败不阻断主流程。 */
export function refreshLibraryMeta(db) {
  const { N, avgLen } = aggregateLibraryStats(db)
  const upsert = db.prepare(
    'INSERT INTO meta (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value',
  )
  upsert.run(KEY_COUNT, String(N))
  upsert.run(KEY_AVG, String(avgLen))
  return { N, avgLen }
}

// ── 观隙落笔事实状态（旧提醒计数仅作迁移兼容；阶段 3 自 seam/state.js 搬入） ──

/**
 * 观隙状态文件（seam-state.json）是落笔事实：每间屋最近一次落笔日与来源。
 *   {
 *     "version": 1,
 *     "rooms": {
 *       "隔壁": {
 *         "lastWriteSeen": "2026-12-18",
 *         "lastWriteSource": "single-file"
 *       }
 *     }
 *   }
 *
 * 旧版同一记录里的 lastReportDate / reportCount 是提醒计数，现已归重明 chongming-state.json。
 * 为了安全迁移，readState 仍识别旧字段，旧计数由观隙供数原样交给重明持久化后再用
 * clearLegacyGapCounters 剥除；正常写回用 writeStateFacts，只写落笔事实。
 */

const STATE_FILE = 'seam-state.json'

export function emptyState() {
  return { version: 1, rooms: {} }
}

/** seam-state.json 的完整路径（落在心海数据根目录下；与旧路径兼容）。 */
export function statePathFor(paths) {
  const root = String(paths?.root || '').trim()
  const base = root || '.'
  if (!resolveWithinRoot(base, STATE_FILE)) {
    throw new Error(`状态路径无效或越出数据根：${root}`)
  }
  return join(base, STATE_FILE)
}

function cleanEntry(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null
  const reportCount = Number(value.reportCount)
  return {
    lastWriteSeen: typeof value.lastWriteSeen === 'string' && value.lastWriteSeen ? value.lastWriteSeen : null,
    lastWriteSource: typeof value.lastWriteSource === 'string' && value.lastWriteSource ? value.lastWriteSource : null,
    lastReportDate: typeof value.lastReportDate === 'string' && value.lastReportDate ? value.lastReportDate : null,
    reportCount: Number.isFinite(reportCount) ? Math.max(0, Math.trunc(reportCount)) : 0,
  }
}

/** 读状态；缺文件 / 空文件 / 坏 JSON / 形状不对都回空态（重建），不抛。 */
export function readState(file) {
  try {
    if (!existsSync(file)) return emptyState()
    const raw = readFileSync(file, 'utf8')
    if (!raw.trim()) return emptyState()
    const parsed = JSON.parse(raw)
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return emptyState()
    const srcRooms = parsed.rooms && typeof parsed.rooms === 'object' && !Array.isArray(parsed.rooms)
      ? parsed.rooms
      : {}
    const rooms = {}
    for (const [name, value] of Object.entries(srcRooms)) {
      const entry = cleanEntry(value)
      if (name && entry) rooms[name] = entry
    }
    return { version: 1, rooms }
  } catch {
    return emptyState()
  }
}

/** 取某房间的当前状态（不存在给默认空记录，不写回）。 */
export function roomStateOf(state, roomName) {
  const entry = cleanEntry(state?.rooms?.[roomName])
  return entry || { lastWriteSeen: null, lastWriteSource: null, lastReportDate: null, reportCount: 0 }
}

/** 写回某房间状态（替换整条记录）。 */
export function putRoomState(state, roomName, entry) {
  if (!state || typeof state !== 'object') return
  if (!state.rooms || typeof state.rooms !== 'object' || Array.isArray(state.rooms)) state.rooms = {}
  state.rooms[roomName] = cleanEntry(entry) || cleanEntry({})
}

/** 原子写 JSON（临时文件 + rename）；失败回 false，不抛。 */
function writeJsonAtomic(file, payload) {
  let tmp = ''
  try {
    const dir = dirname(file)
    if (dir) mkdirSync(dir, { recursive: true })
    tmp = `${file}.${process.pid}.${Date.now()}.tmp`
    writeFileSync(tmp, JSON.stringify(payload, null, 2), 'utf8')
    renameSync(tmp, file)
    return true
  } catch {
    if (tmp) {
      try { unlinkSync(tmp) } catch { /* 临时文件清理失败忽略 */ }
    }
    return false
  }
}

/** 旧兼容写口：保留四字段（迁移旧计数时用）。新代码写事实请用 writeStateFacts。 */
export function writeState(file, state) {
  return writeJsonAtomic(file, state)
}

/** 只写落笔事实（lastWriteSeen / lastWriteSource）；迁移完成后正式使用。 */
export function writeStateFacts(file, state) {
  const rooms = {}
  const src = state?.rooms && typeof state.rooms === 'object' && !Array.isArray(state.rooms) ? state.rooms : {}
  for (const [name, value] of Object.entries(src)) {
    const entry = cleanEntry(value)
    if (!name || !entry) continue
    rooms[name] = { lastWriteSeen: entry.lastWriteSeen, lastWriteSource: entry.lastWriteSource }
  }
  return writeJsonAtomic(file, { version: 1, rooms })
}

/** 迁移完成后剥除旧提醒计数，只留落笔事实；读不出旧档时不写。 */
export function clearLegacyGapCounters(file) {
  const state = readState(file)
  return writeStateFacts(file, state)
}
