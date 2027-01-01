/**
 * 重明 · 自身投递状态（独立于 seam-state.json）。
 *
 * v2 存两类投递计数：
 *   dateLine: 每房间 / 无房间桶每本地自然日是否已投日期时间行；
 *   diaryGap: 观隙断档提醒的同一断档键 gapKey、上次提醒日 lastReportDate、同一断档已提醒次数 reportCount。
 * 不存正文、会话 id、查询。旧 v1 只有 dateLine，读取时兼容，下一次写入升为 v2。
 * 状态读写单进程同步；先原子写成功才算数。坏档严格拒绝、不覆盖。
 */
import { closeSync, fsyncSync, mkdirSync, openSync, readFileSync, renameSync, unlinkSync, writeFileSync } from 'node:fs'
import { randomBytes } from 'node:crypto'
import { basename, dirname, join } from 'node:path'
import { resolveWithinRoot } from './runtime-port.js'

export const CHONGMING_STATE_FILE = 'chongming-state.json'
export const CHONGMING_STATE_VERSION = 2
const CHONGMING_STATE_LEGACY_VERSION = 1
export const CHONGMING_NO_ROOM_BUCKET = 'no-room'
export const MAX_REPORTS_PER_GAP = 2
const YMD_RE = /^(\d{4})-(\d{2})-(\d{2})$/

function isPlainObject(value) {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value)
}

function isDateKey(value) {
  if (typeof value !== 'string') return false
  const m = YMD_RE.exec(value)
  if (!m) return false
  const y = Number(m[1]); const mo = Number(m[2]); const d = Number(m[3])
  if (y < 1 || y > 9999 || mo < 1 || mo > 12 || d < 1 || d > 31) return false
  const dt = new Date(Date.UTC(y, mo - 1, d))
  return dt.getUTCFullYear() === y && dt.getUTCMonth() === mo - 1 && dt.getUTCDate() === d
}

export function emptyChongmingState() {
  return { version: CHONGMING_STATE_VERSION, dateLine: {}, diaryGap: {} }
}

/** 数据根内固定的重明状态文件；根为空或落点越界时抛错。 */
export function chongmingStatePath(pathsOrRoot) {
  const root = typeof pathsOrRoot === 'string' ? pathsOrRoot : pathsOrRoot?.root
  if (typeof root !== 'string' || !root.trim()) throw new Error('缺少心海数据根')
  const target = resolveWithinRoot(root, CHONGMING_STATE_FILE)
  if (!target) throw new Error('重明状态路径越出数据根')
  return target
}

/** 房间名做桶键；空房间归固定非空桶 no-room，不与真实房间名相撞。 */
export function dateLineBucket(roomName) {
  const raw = typeof roomName === 'string' ? roomName.trim() : ''
  return raw ? `room:${raw}` : CHONGMING_NO_ROOM_BUCKET
}

/**
 * 读取并校验状态。缺文件 = 空状态；坏 JSON / 未知版本 / 结构或日期不合法 = ok:false。
 * v1（只有 dateLine）可读为 v2 空 diaryGap；下一次写入会升级版本。
 * @returns {{ok:boolean, exists:boolean, state:object|null, reason?:string}}
 */
export function readChongmingState(file) {
  if (typeof file !== 'string' || !file) return { ok: false, exists: false, state: null, reason: 'invalid-path' }
  let raw
  try {
    raw = readFileSync(file, 'utf8')
  } catch (error) {
    if (error?.code === 'ENOENT') return { ok: true, exists: false, state: emptyChongmingState() }
    return { ok: false, exists: false, state: null, reason: 'read-failed' }
  }
  let parsed
  try { parsed = JSON.parse(raw) } catch { return { ok: false, exists: true, state: null, reason: 'bad-json' } }
  if (!isPlainObject(parsed)
    || (parsed.version !== CHONGMING_STATE_VERSION && parsed.version !== CHONGMING_STATE_LEGACY_VERSION)
    || !isPlainObject(parsed.dateLine)) {
    return { ok: false, exists: true, state: null, reason: 'bad-shape' }
  }
  const dateLine = {}
  for (const [bucket, date] of Object.entries(parsed.dateLine)) {
    if (!bucket || typeof date !== 'string' || !isDateKey(date)) {
      return { ok: false, exists: true, state: null, reason: 'bad-date' }
    }
    dateLine[bucket] = date
  }
  const diaryGap = {}
  if (parsed.version === CHONGMING_STATE_VERSION) {
    if (!isPlainObject(parsed.diaryGap)) return { ok: false, exists: true, state: null, reason: 'bad-shape' }
    for (const [bucket, entry] of Object.entries(parsed.diaryGap)) {
      if (!bucket || !isPlainObject(entry)) return { ok: false, exists: true, state: null, reason: 'bad-shape' }
      if (!isDateKey(entry.gapKey)) return { ok: false, exists: true, state: null, reason: 'bad-date' }
      const lastReportDate = entry.lastReportDate == null ? null : entry.lastReportDate
      if (lastReportDate !== null && !isDateKey(lastReportDate)) {
        return { ok: false, exists: true, state: null, reason: 'bad-date' }
      }
      if (!Number.isInteger(entry.reportCount) || entry.reportCount < 0) {
        return { ok: false, exists: true, state: null, reason: 'bad-shape' }
      }
      diaryGap[bucket] = { gapKey: entry.gapKey, lastReportDate, reportCount: entry.reportCount }
    }
  }
  return { ok: true, exists: true, state: { version: CHONGMING_STATE_VERSION, dateLine, diaryGap } }
}

function writeStateAtomic(file, state) {
  const dir = dirname(file)
  const tmp = join(dir, `.${basename(file)}.${process.pid}.${randomBytes(8).toString('hex')}.tmp`)
  let fd = -1
  try {
    mkdirSync(dir, { recursive: true })
    fd = openSync(tmp, 'wx', 0o600)
    writeFileSync(fd, `${JSON.stringify(state, null, 2)}\n`, 'utf8')
    fsyncSync(fd)
    closeSync(fd)
    fd = -1
    renameSync(tmp, file)
    try {
      const dirFd = openSync(dir, 'r')
      try { fsyncSync(dirFd) } finally { closeSync(dirFd) }
    } catch { /* 目录 fsync 在部分平台不可用，尽力而为 */ }
    return true
  } catch {
    if (fd >= 0) { try { closeSync(fd) } catch {} }
    try { unlinkSync(tmp) } catch {}
    return false
  }
}

/** 原子写入完整 v2 状态；失败回 false，不抛。调用方先用纯函数算出 nextState。 */
export function writeChongmingState(statePath, state) {
  try {
    if (typeof statePath !== 'string' || !statePath) return false
    if (!isPlainObject(state) || state.version !== CHONGMING_STATE_VERSION) return false
    return writeStateAtomic(statePath, state)
  } catch { return false }
}

/** 纯计算：某桶的日期时间行能不能占用今天；不写盘。 */
export function planDateLineClaim(state, bucketKey, dateKey) {
  if (!isPlainObject(state) || !isPlainObject(state.dateLine)) return { ok: false, reason: 'invalid-state', changed: false, state }
  if (typeof bucketKey !== 'string' || !bucketKey) return { ok: false, reason: 'invalid-bucket', changed: false, state }
  if (!isDateKey(dateKey)) return { ok: false, reason: 'invalid-date', changed: false, state }
  const previous = state.dateLine[bucketKey]
  if (previous === dateKey) return { ok: false, reason: 'already-shown', changed: false, state }
  if (typeof previous === 'string' && previous > dateKey) return { ok: false, reason: 'clock-before-record', changed: false, state }
  const next = { ...state, dateLine: { ...state.dateLine, [bucketKey]: dateKey } }
  return { ok: true, reason: 'claimed', changed: true, state: next }
}

/**
 * 旧 seam-state.json 的提醒计数安全迁入 v2 diaryGap。
 * 已有同名桶以新状态为准，不覆盖；只认合法 gapKey 且确有旧计数的房间。
 * 纯函数，返回 {state, changed}。
 */
export function mergeLegacyDiaryDelivery(state, legacyRooms) {
  if (!isPlainObject(state) || !isPlainObject(state.diaryGap) || !Array.isArray(legacyRooms)) {
    return { state, changed: false }
  }
  let diaryGap = null
  for (const item of legacyRooms) {
    const name = typeof item?.roomName === 'string' ? item.roomName.trim() : ''
    if (!name) continue
    const gapKey = isDateKey(item?.gapKey) ? item.gapKey : null
    if (!gapKey) continue
    const lastReportDate = item?.lastReportDate == null || item.lastReportDate === ''
      ? null
      : (isDateKey(item.lastReportDate) ? item.lastReportDate : null)
    const reportCount = Number.isInteger(item?.reportCount) && item.reportCount >= 0 ? item.reportCount : 0
    if (reportCount === 0 && !lastReportDate) continue
    const bucket = dateLineBucket(name)
    const source = diaryGap ?? state.diaryGap
    if (Object.prototype.hasOwnProperty.call(source, bucket)) continue
    if (!diaryGap) diaryGap = { ...state.diaryGap }
    diaryGap[bucket] = { gapKey, lastReportDate, reportCount }
  }
  if (!diaryGap) return { state, changed: false }
  return { state: { ...state, diaryGap }, changed: true }
}

/**
 * 纯计算：日记断档提醒的每日一次、同一断档最多两次。
 * 若 gapKey 变了（补账或进入新断档），reportCount 清零，lastReportDate 保留用于当天日闸（与旧行为一致）。
 * 返回 {ok, insert, reason, state, changed}。
 */
export function planDiaryGapDelivery(state, { roomName, gapKey, today } = {}) {
  if (!isPlainObject(state) || !isPlainObject(state.diaryGap) || !isPlainObject(state.dateLine)) {
    return { ok: false, insert: false, reason: 'invalid-state', state, changed: false }
  }
  const name = typeof roomName === 'string' ? roomName.trim() : ''
  if (!name) return { ok: false, insert: false, reason: 'invalid-room', state, changed: false }
  if (!isDateKey(gapKey) || !isDateKey(today)) {
    return { ok: false, insert: false, reason: 'invalid-date', state, changed: false }
  }
  const bucket = dateLineBucket(name)
  const existing = state.diaryGap[bucket]
  let entry
  let changed = false
  if (!isPlainObject(existing)) {
    entry = { gapKey, lastReportDate: null, reportCount: 0 }
    changed = true
  } else if (existing.gapKey !== gapKey) {
    entry = { gapKey, lastReportDate: existing.lastReportDate ?? null, reportCount: 0 }
    changed = true
  } else {
    entry = { gapKey: existing.gapKey, lastReportDate: existing.lastReportDate ?? null, reportCount: existing.reportCount }
  }
  const withEntry = (value) => (changed
    ? { ...state, diaryGap: { ...state.diaryGap, [bucket]: value } }
    : state)
  if (entry.lastReportDate === today) {
    return { ok: true, insert: false, reason: 'already-reported-today', state: withEntry(entry), changed }
  }
  if (entry.reportCount >= MAX_REPORTS_PER_GAP) {
    return { ok: true, insert: false, reason: 'gap-reported', state: withEntry(entry), changed }
  }
  entry = { ...entry, lastReportDate: today, reportCount: entry.reportCount + 1 }
  changed = true
  return { ok: true, insert: true, reason: 'insert', state: withEntry(entry), changed }
}

/**
 * 兼容口：读档 → 纯计划 → 原子写。先写成功才 ok:true；调用方决定是否注入。
 */
export function claimDateLine({ statePath, bucketKey, dateKey } = {}) {
  try {
    if (typeof statePath !== 'string' || !statePath) return { ok: false, reason: 'invalid-path' }
    const read = readChongmingState(statePath)
    if (!read.ok) return { ok: false, reason: read.reason || 'read-failed' }
    const plan = planDateLineClaim(read.state, bucketKey, dateKey)
    if (!plan.ok) return { ok: false, reason: plan.reason }
    if (!writeChongmingState(statePath, plan.state)) return { ok: false, reason: 'write-failed' }
    return { ok: true, reason: 'claimed', state: plan.state }
  } catch {
    return { ok: false, reason: 'error' }
  }
}
