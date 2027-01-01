/**
 * garden/board.js —— 花园留言板的纯文本读写：规范化、解析、状态与锁。
 *
 * 板是一张 append-only 的纯文本留言板：UTF-8 无 BOM、LF、一条一行。
 *   #0001 | 2026-12-26 09:40 | 示例房甲 | 正文一句话
 * 不写库、不进心海索引；.lock / .seq / state 都放在板所在目录里。
 */

import { randomBytes } from 'node:crypto'
import {
  appendFileSync,
  closeSync,
  mkdirSync,
  openSync,
  readFileSync,
  statSync,
  unlinkSync,
  writeSync,
  writeFileSync,
} from 'node:fs'
import { dirname, join } from 'node:path'

export const MAX_TEXT_CODEPOINTS = 200
export const READ_LIMIT = 20
export const DEFAULT_LOCK_TIMEOUT_MS = 3000
export const DEFAULT_STALE_LOCK_MS = 30000
export const DEFAULT_LOCK_RETRY_MS = 25

export const EMPTY_TEXT_ERROR = '要写一句正文。'
export const TEXT_TOO_LONG_ERROR = '一条最多约 200 字，这条太长了，请分条写。'
export const READ_ERROR = '花园暂时看不到'
export const WRITE_ERROR = '这次没写进去'
export const NOTE_NOT_OPEN = '花园还没开门'
export const NOTE_EMPTY = '花园里还没有留言'
export const NOTE_NONE_AFTER = '这之后没有新留言'

const NEWLINE_RUN = /\s*[\r\n\u2028\u2029]+\s*/g
const CONTROL_CHARS = /[\u0000-\u001f\u007f-\u009f]/g
const BOARD_LINE_RE = /^#\s*(\d+)\s*\|\s*(\d{4}-\d{2}-\d{2}[ \t]+\d{2}:\d{2})\s*\|\s*([^|]*?)\s*\|\s*(.*?)\s*$/
const LOCK_TRANSIENT_CODES = new Set(['EEXIST', 'EPERM', 'EACCES', 'EBUSY', 'EAGAIN'])

const pad2 = (n) => String(n).padStart(2, '0')

/** 正文规范化：换行折成单空格、ASCII 竖线换全角、去控制字符、修剪、最多 200 码点。 */
export function normalizeGardenText(value) {
  if (typeof value !== 'string') return { ok: false, error: EMPTY_TEXT_ERROR }
  let text = value.replace(NEWLINE_RUN, ' ')
  text = text.replace(/\t+/g, ' ')
  text = text.replace(/\|/g, '｜')
  text = text.replace(CONTROL_CHARS, '')
  text = text.trim()
  if (!text) return { ok: false, error: EMPTY_TEXT_ERROR }
  const length = Array.from(text).length
  if (length > MAX_TEXT_CODEPOINTS) return { ok: false, error: TEXT_TOO_LONG_ERROR }
  return { ok: true, text, length }
}

/** 写入行里的名字：来自 room.name，只清理竖线和换行/控制字符。 */
export function cleanRoomNameForLine(value) {
  let text = String(value ?? '')
  text = text.replace(NEWLINE_RUN, ' ')
  text = text.replace(/\|/g, '｜')
  text = text.replace(CONTROL_CHARS, '')
  return text.trim()
}

/** 本地时间 YYYY-MM-DD HH:mm（零填充）；非法 Date 退回当前时间。 */
export function formatLocalTime(date) {
  const d = date instanceof Date ? date : new Date(date)
  const safe = Number.isNaN(d.getTime()) ? new Date() : d
  return (
    safe.getFullYear() +
    '-' +
    pad2(safe.getMonth() + 1) +
    '-' +
    pad2(safe.getDate()) +
    ' ' +
    pad2(safe.getHours()) +
    ':' +
    pad2(safe.getMinutes())
  )
}

/** now 参数（函数或 Date）→ Date；取不到就给当前时间。 */
export function dateFromNow(now) {
  try {
    const value = typeof now === 'function' ? now() : now
    if (value === undefined || value === null) return new Date()
    const date = value instanceof Date ? value : new Date(value)
    return Number.isNaN(date.getTime()) ? new Date() : date
  } catch {
    return new Date()
  }
}

/** 一条留言的规范行（不含换行）。 */
export function formatEntryLine({ no, time, name, text } = {}) {
  return '#' + String(no).padStart(4, '0') + ' | ' + time + ' | ' + name + ' | ' + text
}

/**
 * 解析整板文本 → 条目数组（文件顺序）。
 * 容忍 CRLF、分隔符旁空白；忽略空行 / 不合法行；正文里的 ASCII | 整体归到第四列。
 */
export function parseBoardText(raw) {
  const items = []
  if (typeof raw !== 'string' || !raw) return items
  const text = raw.replace(/^\uFEFF/, '')
  for (const line of text.split(/\r\n|\n|\r|\u2028|\u2029/)) {
    const trimmed = line.trim()
    if (!trimmed) continue
    const match = BOARD_LINE_RE.exec(trimmed)
    if (!match) continue
    const no = Number(match[1])
    if (!Number.isSafeInteger(no) || no < 1) continue
    const time = match[2].replace(/[ \t]+/g, ' ')
    const name = match[3].trim()
    const body = match[4].trim()
    if (!name || !body) continue
    items.push({ no, time, name, text: body })
  }
  return items
}

/**
 * 读整板：不存在 → { ok:true, missing:true, items:[] }；读出错（目录 / 权限 / IO）→ { ok:false }。
 */
export function readBoardFile(boardPath) {
  try {
    let stat
    try {
      stat = statSync(boardPath)
    } catch (error) {
      if (error?.code === 'ENOENT') return { ok: true, missing: true, items: [] }
      return { ok: false, missing: false, items: [] }
    }
    if (stat.isDirectory()) return { ok: false, missing: false, items: [] }
    const raw = readFileSync(boardPath, 'utf8')
    return { ok: true, missing: false, items: parseBoardText(raw), raw }
  } catch {
    return { ok: false, missing: false, items: [] }
  }
}

/** 把 room.name 安全化成 state 文件名：去掉 Windows 非法字符、路径分隔与尾部点。 */
export function safeRoomName(name) {
  let s = String(name ?? '').trim()
  s = s.replace(/[<>:"/\\|?*\u0000-\u001f\u007f-\u009f]/g, '_')
  s = s.replace(/\s+/g, ' ').trim()
  s = s.replace(/[. ]+$/g, '')
  if (!s || s === '.' || s === '..') s = 'room'
  if (/^(con|prn|aux|nul|com[1-9]|lpt[1-9])$/i.test(s)) s = '_' + s
  if (s.length > 100) s = s.slice(0, 100)
  return s
}

export function stateFilePath(boardPath, roomName) {
  return join(dirname(boardPath), 'state', safeRoomName(roomName))
}

/**
 * 读本屋「读到第几条」的 state。只认纯十进制整数；文件不存在 / 坏数值 / 读不出
 * 都回 {ok:false}——醒来提醒算不出就不出现（不拿 0 去猜）。
 */
export function readBoardState(boardPath, roomName) {
  try {
    const file = stateFilePath(boardPath, roomName)
    const text = readFileSync(file, 'utf8').trim()
    if (!/^\d+$/.test(text)) return { ok: false }
    const max = Number(text)
    if (!Number.isSafeInteger(max) || max < 0) return { ok: false }
    return { ok: true, max }
  } catch {
    return { ok: false }
  }
}

export function gardenLockPath(boardPath) {
  return join(dirname(boardPath), '.lock')
}

export function gardenSeqPath(boardPath) {
  return join(dirname(boardPath), '.seq')
}

function readStateNumber(file) {
  try {
    const text = readFileSync(file, 'utf8').trim()
    if (!/^\d+$/.test(text)) return 0
    const n = Number(text)
    return Number.isSafeInteger(n) ? n : 0
  } catch {
    return 0
  }
}

/**
 * 记下这回真看到的最大条号：写 <板目录>/state/<安全 room.name>，取 max(旧值, 新值)，不倒退。
 * 状态写失败只 logger.warn，不让读失败。
 */
export function writeBoardState({ boardPath, roomName, maxNo, logger = null }) {
  try {
    const file = stateFilePath(boardPath, roomName)
    mkdirSync(dirname(file), { recursive: true })
    const old = readStateNumber(file)
    const incoming = Number.isFinite(Number(maxNo)) ? Math.max(0, Math.trunc(Number(maxNo))) : 0
    if (incoming <= 0) return 0
    const next = Math.max(old, incoming)
    writeFileSync(file, String(next) + '\n', 'utf8')
    return next
  } catch (error) {
    try {
      logger?.warn?.('花园状态没写进去：' + String(error?.message ?? error).slice(0, 120))
    } catch {
      /* 日志失败不阻断 */
    }
    return 0
  }
}

function defaultSleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms))
}

function numberOr(value, fallback) {
  const n = Number(value)
  return Number.isFinite(n) && n >= 0 ? n : fallback
}

/**
 * 拿锁：openSync(lockPath,'wx') 独占创建；EEXIST / Windows 忙权限类瞬态错误就等一会。
 * 每次重试前看锁 mtime：超过 staleLockMs 视为死锁，删掉再试。总等待 lockTimeoutMs。
 */
async function acquireGardenLock({
  lockPath,
  lockTimeoutMs,
  staleLockMs,
  lockRetryMs,
  clock,
  sleep,
  pid,
}) {
  const started = clock()
  const token = randomBytes(8).toString('hex')
  const lockBody =
    'pid=' + String(pid) + '\nstarted=' + new Date(clock()).toISOString() + '\ntoken=' + token + '\n'
  let lastError = null

  for (;;) {
    let fd = -1
    try {
      fd = openSync(lockPath, 'wx')
      writeSync(fd, lockBody)
      closeSync(fd)
      fd = -1
      return { ok: true, token }
    } catch (error) {
      lastError = error
      if (fd >= 0) {
        // 锁文件是自己建的但没写成功：收掉自己这个坏锁，按拿不到处理。
        try { closeSync(fd) } catch { /* 忽略 */ }
        try { unlinkSync(lockPath) } catch { /* 忽略 */ }
        return { ok: false, error }
      }
      const code = String(error?.code ?? '')
      if (code && !LOCK_TRANSIENT_CODES.has(code)) return { ok: false, error }
    }

    // 每次重试前检查锁 mtime；超过阈值的历史死锁收掉后再试。
    let staleRemoved = false
    try {
      const st = statSync(lockPath)
      const age = clock() - st.mtimeMs
      if (age > staleLockMs) {
        unlinkSync(lockPath)
        staleRemoved = true
      }
    } catch {
      /* 锁可能已经消失，照常重试 */
    }
    if (staleRemoved) continue

    const waited = clock() - started
    if (waited >= lockTimeoutMs) return { ok: false, error: lastError }
    const pause = Math.max(1, Math.min(lockRetryMs, lockTimeoutMs - waited))
    await sleep(pause)
  }
}

/** 只删自己创建的锁：锁文件里还带着本回 token 才删。 */
function releaseGardenLock(lockPath, token) {
  try {
    const body = readFileSync(lockPath, 'utf8')
    if (body.includes('token=' + token)) unlinkSync(lockPath)
  } catch {
    /* 已被收走 / 读不到就不动 */
  }
}

function warnOf(logger, message) {
  try {
    logger?.warn?.(message)
  } catch {
    /* 日志失败不阻断 */
  }
}

/**
 * 写一条：目录自动建 → 锁 → 读板与 .seq 求下一个号 → 单次 append → 回读验尾 → 写 .seq → 放锁。
 * 拿不到锁或任何一步不成 → { ok:false, error:'这次没写进去' }；正文须已规范化。
 */
export async function writeGardenEntry({
  boardPath,
  roomName,
  text,
  nowDate,
  logger = null,
  lockTimeoutMs = DEFAULT_LOCK_TIMEOUT_MS,
  staleLockMs = DEFAULT_STALE_LOCK_MS,
  lockRetryMs = DEFAULT_LOCK_RETRY_MS,
  clock = Date.now,
  sleep = null,
  pid = process.pid,
} = {}) {
  const timeoutMs = numberOr(lockTimeoutMs, DEFAULT_LOCK_TIMEOUT_MS)
  const staleMs = numberOr(staleLockMs, DEFAULT_STALE_LOCK_MS)
  const retryMs = numberOr(lockRetryMs, DEFAULT_LOCK_RETRY_MS)
  const clockFn = typeof clock === 'function' ? clock : Date.now
  const sleepFn = typeof sleep === 'function' ? sleep : defaultSleep
  const lockPath = gardenLockPath(boardPath)
  const seqPath = gardenSeqPath(boardPath)

  try {
    mkdirSync(dirname(boardPath), { recursive: true })
  } catch {
    return { ok: false, error: WRITE_ERROR }
  }

  let lock = null
  try {
    lock = await acquireGardenLock({
      lockPath,
      lockTimeoutMs: timeoutMs,
      staleLockMs: staleMs,
      lockRetryMs: retryMs,
      clock: clockFn,
      sleep: sleepFn,
      pid,
    })
    if (!lock?.ok) return { ok: false, error: WRITE_ERROR }

    // 1) 读现有板（不存在 = 空）与高水位 .seq。
    let content = ''
    try {
      const st = statSync(boardPath)
      if (st.isDirectory()) return { ok: false, error: WRITE_ERROR }
      content = readFileSync(boardPath, 'utf8')
    } catch (error) {
      if (error?.code !== 'ENOENT') return { ok: false, error: WRITE_ERROR }
      content = ''
    }

    const items = parseBoardText(content)
    let lastNo = 0
    for (const item of items) if (item.no > lastNo) lastNo = item.no

    let seq = 0
    try {
      const rawSeq = readFileSync(seqPath, 'utf8').trim()
      if (/^\d+$/.test(rawSeq)) seq = Number(rawSeq) || 0
      else if (rawSeq) warnOf(logger, '花园 .seq 不是纯整数，已忽略')
    } catch (error) {
      if (error?.code !== 'ENOENT') warnOf(logger, '花园 .seq 读不出，按 0 继续')
    }

    const no = Math.max(lastNo, seq) + 1
    const time = formatLocalTime(nowDate)
    const name = cleanRoomNameForLine(roomName)
    const line = formatEntryLine({ no, time, name, text })
    if (line.includes('\n') || line.includes('\r')) return { ok: false, error: WRITE_ERROR }

    // 2) 板非空且末尾缺换行：只在下一次 append 的前缀里补一个 LF。
    const prefix = content.length > 0 && !content.endsWith('\n') ? '\n' : ''
    const payload = prefix + line + '\n'
    try {
      appendFileSync(boardPath, payload, 'utf8')
    } catch {
      return { ok: false, error: WRITE_ERROR }
    }

    // 3) 回读整板，只认自己这一行：必须以 line + LF 结尾，且尾行解析回同一条。
    let after = ''
    try {
      after = readFileSync(boardPath, 'utf8')
    } catch {
      return { ok: false, error: WRITE_ERROR }
    }
    const tail = line + '\n'
    if (!after.endsWith(tail)) return { ok: false, error: WRITE_ERROR }
    const ownStart = after.length - tail.length
    if (ownStart > 0 && after[ownStart - 1] !== '\n') return { ok: false, error: WRITE_ERROR }
    const parsedOwn = parseBoardText(line)
    if (
      parsedOwn.length !== 1 ||
      parsedOwn[0].no !== no ||
      parsedOwn[0].time !== time ||
      parsedOwn[0].name !== name ||
      parsedOwn[0].text !== text
    ) {
      return { ok: false, error: WRITE_ERROR }
    }

    // 4) 成功才更新 .seq（高水位，不进板）。失败只 warn，不否定已写入的板。
    try {
      writeFileSync(seqPath, String(no) + '\n', 'utf8')
    } catch (error) {
      warnOf(logger, '花园 .seq 没写进去：' + String(error?.message ?? error).slice(0, 120))
    }

    return { ok: true, action: 'write', room: roomName, no, line }
  } catch {
    return { ok: false, error: WRITE_ERROR }
  } finally {
    if (lock?.ok) releaseGardenLock(lockPath, lock.token)
  }
}
