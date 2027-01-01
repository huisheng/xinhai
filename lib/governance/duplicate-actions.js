/**
 * duplicate-actions.js — 重复治理阶段 C 的本机操作账（非召回原文）。
 *
 * 只存：待确认预演、已确认动作及其撤回事件。不存原话、归一正文或内部哈希。
 * 运行期只读该账本：只取 status=active 的动作，再核对帧库里这些精确条目仍
 * 未墓碑且正文指纹仍相等，才允许出口折叠。账本缺失/损坏/版本不符/条目变了
 * 一律不放行（fail-closed），不影响原检索。
 */

import {
  closeSync, copyFileSync, existsSync, fsyncSync, mkdirSync, openSync,
  readFileSync, readdirSync, renameSync, rmSync, statSync, unlinkSync, writeFileSync,
} from 'node:fs'
import { basename, dirname, isAbsolute, join, resolve } from 'node:path'
import { randomBytes } from 'node:crypto'

export const DUPLICATE_LEDGER_FILE = 'duplicate-actions.json'
const DUPLICATE_LEDGER_VERSION = 1
const DUPLICATE_ACTOR = 'owner'
export const DUPLICATE_SCOPE = Object.freeze(['list', 'find'])
const DUPLICATE_KIND = 'fold-exact-duplicates'
export const DUPLICATE_METHODS = Object.freeze(['textHash', 'textNorm'])
const DUPLICATE_ACTION_STATUS = Object.freeze(['active', 'revoked'])
const PLAN_RE = /^P-[A-F0-9]{8,32}$/
const ACTION_RE = /^A-[A-F0-9]{8,32}$/
const CANDIDATE_RE = /^D\d{4,}$/
const LOCK_TIMEOUT_MS = 5000
const STALE_LOCK_MS = 30000
const BUSY_CODES = new Set(['EEXIST', 'EPERM', 'EACCES', 'EBUSY', 'EAGAIN'])
const RENAME_RETRY_CODES = new Set(['EPERM', 'EBUSY', 'EACCES', 'ENOTEMPTY'])
const sleeper = new Int32Array(new SharedArrayBuffer(4))

function sleepSync(ms) {
  Atomics.wait(sleeper, 0, 0, Math.max(0, ms))
}

export function duplicateActionsFile(root) {
  const text = typeof root === 'string' ? root.trim() : ''
  return text ? join(text, DUPLICATE_LEDGER_FILE) : ''
}

export function emptyDuplicateLedger() {
  return { version: DUPLICATE_LEDGER_VERSION, updatedAt: null, pending: [], actions: [] }
}

function plain(value) {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value)
}

function isoText(value) {
  return typeof value === 'string' && value.length <= 64 && Number.isFinite(Date.parse(value))
}

function validEntryIds(value) {
  if (!Array.isArray(value) || value.length < 2 || value.length > 5000) return false
  const seen = new Set()
  for (const id of value) {
    if (typeof id !== 'string' || id === '' || id.length > 512 || id.includes('\u0000')) return false
    if (seen.has(id)) return false
    seen.add(id)
  }
  return true
}

function validBase(x) {
  return plain(x) && validEntryIds(x.entryIds) && Number.isInteger(x.size) && x.size === x.entryIds.length
    && Number.isInteger(x.sessionCount) && x.sessionCount >= 2
    && DUPLICATE_METHODS.includes(x.by) && typeof x.planId === 'string' && PLAN_RE.test(x.planId)
}

function validateEvent(ev) {
  if (!plain(ev) || !isoText(ev.at) || ev.actor !== DUPLICATE_ACTOR) return false
  if (ev.type === 'confirmed') return true
  if (ev.type === 'revoked') return typeof ev.reason === 'string' && ev.reason.trim().length > 0 && ev.reason.length <= 240
  return false
}

/** 校验完整账本；任何一处坏形状/重复编号/活跃动作条目重叠都拒绝整本。 */
export function validateDuplicateLedger(value) {
  if (!plain(value)) return { ok: false, error: '账本根必须是对象' }
  if (value.version !== DUPLICATE_LEDGER_VERSION) return { ok: false, error: '账本版本不是 1' }
  if (!(value.updatedAt === null || isoText(value.updatedAt))) return { ok: false, error: '账本 updatedAt 无效' }
  if (!Array.isArray(value.pending) || !Array.isArray(value.actions)) return { ok: false, error: '账本缺少 pending/actions 数组' }
  const planIds = new Set()
  const pendingKeys = new Set()
  for (const p of value.pending) {
    if (!validBase(p)) return { ok: false, error: '待确认计划结构无效' }
    if (!isoText(p.createdAt) || typeof p.dbPath !== 'string' || !isAbsolute(p.dbPath) || p.dbPath.includes('\u0000')) {
      return { ok: false, error: '待确认计划的时间或数据库路径无效' }
    }
    if (typeof p.candidateId !== 'string' || !CANDIDATE_RE.test(p.candidateId)) return { ok: false, error: '待确认计划的候选编号无效' }
    if (planIds.has(p.planId)) return { ok: false, error: '待确认计划编号重复' }
    planIds.add(p.planId)
    const key = p.dbPath + '\u0000' + p.by + '\u0000' + p.entryIds.slice().sort().join('\u0000')
    if (pendingKeys.has(key)) return { ok: false, error: '待确认计划重复' }
    pendingKeys.add(key)
  }
  const actionIds = new Set()
  const activePlanIds = new Set()
  const activeEntries = new Set()
  for (const a of value.actions) {
    if (!validBase(a)) return { ok: false, error: '动作结构无效' }
    if (typeof a.actionId !== 'string' || !ACTION_RE.test(a.actionId) || actionIds.has(a.actionId)) return { ok: false, error: '动作编号无效或重复' }
    actionIds.add(a.actionId)
    if (typeof a.dbPath !== 'string' || !isAbsolute(a.dbPath) || a.dbPath.includes('\u0000')) return { ok: false, error: '动作的数据库路径无效' }
    if (!isoText(a.createdAt) || a.actor !== DUPLICATE_ACTOR || a.kind !== DUPLICATE_KIND) return { ok: false, error: '动作的时间/执行者/种类无效' }
    if (JSON.stringify(a.scope) !== JSON.stringify(DUPLICATE_SCOPE)) return { ok: false, error: '动作的影响范围必须是 list 与 find' }
    if (!DUPLICATE_ACTION_STATUS.includes(a.status)) return { ok: false, error: '动作状态无效' }
    if (!Array.isArray(a.events) || a.events.length < 1 || a.events.length > 1001 || !a.events.every(validateEvent)) return { ok: false, error: '动作事件无效' }
    if (a.status === 'revoked') {
      if (!isoText(a.revokedAt) || typeof a.revokeReason !== 'string' || a.revokeReason.trim() === '' || a.revokeReason.length > 240) {
        return { ok: false, error: '已撤回动作缺少时间和原因' }
      }
    }
    if (activePlanIds.has(a.planId)) return { ok: false, error: '同一计划被确认多次' }
    activePlanIds.add(a.planId)
    if (a.status === 'active') {
      for (const id of a.entryIds) {
        if (activeEntries.has(id)) return { ok: false, error: '活跃动作的条目重叠' }
        activeEntries.add(id)
      }
    }
  }
  for (const p of value.pending) if (activePlanIds.has(p.planId)) return { ok: false, error: '待确认计划与已确认动作冲突' }
  return { ok: true, doc: value }
}

/** 只读账本；不存在的是空账本，损坏的返回 ok:false，不擅自修复。 */
export function readDuplicateLedger(file) {
  let raw
  try { raw = readFileSync(file, 'utf8') } catch (error) {
    if (error && error.code === 'ENOENT') return { ok: true, exists: false, doc: emptyDuplicateLedger() }
    return { ok: false, exists: false, error: '读取账本失败：' + String(error && error.message || error).slice(0, 160) }
  }
  let doc
  try { doc = JSON.parse(raw) } catch { return { ok: false, exists: true, error: '账本 JSON 损坏，未改动且未生效' } }
  const v = validateDuplicateLedger(doc)
  if (!v.ok) return { ok: false, exists: true, error: '账本结构不可用（' + v.error + '），未改动且未生效' }
  return { ok: true, exists: true, doc }
}

/** 从已校验账本取活跃动作；只带运行期需要的字段。 */
export function activeFoldRules(doc) {
  if (!plain(doc) || !Array.isArray(doc.actions)) return []
  return doc.actions
    .filter((a) => plain(a) && a.status === 'active' && validBase(a))
    .map((a) => ({ actionId: a.actionId, by: a.by, entryIds: a.entryIds.slice() }))
}

/**
 * 运行期只读入口：从数据根读 duplicate-actions.json 并取活跃候选规则。
 * 缺根 / 缺文件 / 损坏 / 版本或结构不符 / 读取异常一律返回 []（fail-closed）。
 * 成员是否仍在、是否跨会话仍由 hub/scan/approved-fold.js 在当前库逐条核对。
 */
export function readApprovedFoldRules(root) {
  try {
    const file = duplicateActionsFile(root)
    if (!file) return []
    const read = readDuplicateLedger(file)
    if (!read.ok) return []
    return activeFoldRules(read.doc)
  } catch {
    return []
  }
}

function lockPathOf(file) { return file + '.lock' }

/** 只把明确已不在的本机进程遗留锁视为可清理；不确定时保留，宁可这次超时也不抢。 */
function lockOwnerStillAlive(raw) {
  let owner
  try { owner = JSON.parse(raw) } catch { return false }
  const pid = Number(owner && owner.pid)
  if (!Number.isInteger(pid) || pid <= 0) return false
  try {
    process.kill(pid, 0)
    return true
  } catch (error) {
    // EPERM 表示进程存在但当前不能发信号；其余不认识的情况也按仍活着处理。
    return !(error && error.code === 'ESRCH')
  }
}

function tryTakeLock(file, token) {
  const lock = lockPathOf(file)
  let fd
  try {
    fd = openSync(lock, 'wx', 0o600)
  } catch (error) {
    if (!(error && BUSY_CODES.has(error.code))) throw error
    try {
      const st = statSync(lock)
      if (Date.now() - st.mtimeMs > STALE_LOCK_MS) {
        let owner = ''
        try { owner = readFileSync(lock, 'utf8') } catch { /* 可能刚刚释放 */ }
        // mtime 很旧只说明“可能遗留”。写入进程仍活着时绝不抢锁：
        // 一次确认可能超过 30 秒，此时 mtime 不刷新也不能被第二个人接管。
        if (!lockOwnerStillAlive(owner)) {
          // 读取后重新看时间，避免把上一把刚释放、别人刚建的新锁错删。
          const again = statSync(lock)
          if (Date.now() - again.mtimeMs > STALE_LOCK_MS) unlinkSync(lock)
        }
      }
    } catch { /* 另一个进程可能已释放 */ }
    return false
  }
  try {
    writeFileSync(fd, JSON.stringify({ pid: process.pid, startedAt: new Date().toISOString(), token }), 'utf8')
    fsyncSync(fd)
  } catch (error) {
    try { closeSync(fd) } catch { /* ignore */ }
    try { unlinkSync(lock) } catch { /* ignore */ }
    throw error
  }
  closeSync(fd)
  return true
}

function releaseLock(file, token) {
  const lock = lockPathOf(file)
  try {
    const raw = readFileSync(lock, 'utf8')
    const obj = JSON.parse(raw)
    if (obj && obj.token === token) unlinkSync(lock)
  } catch { /* 锁已不在或已被安全恢复 */ }
}

function withLedgerLock(file, fn, lockTimeoutMs = LOCK_TIMEOUT_MS) {
  const abs = resolve(file)
  mkdirSync(dirname(abs), { recursive: true })
  const waitLimit = Number.isFinite(lockTimeoutMs) ? Math.max(1, lockTimeoutMs) : LOCK_TIMEOUT_MS
  const token = process.pid + '-' + Date.now() + '-' + randomBytes(8).toString('hex')
  const started = Date.now()
  while (!tryTakeLock(abs, token)) {
    if (Date.now() - started >= waitLimit) throw new Error('重复治理账本正被另一项操作占用，这次没改成；请稍后重试。')
    sleepSync(25)
  }
  try { return fn() } finally { releaseLock(abs, token) }
}

function backupLedger(file) {
  if (!existsSync(file)) return null
  const dir = join(dirname(file), basename(file) + '.backups')
  mkdirSync(dir, { recursive: true })
  const stamp = new Date().toISOString().replace(/[:.]/g, '-')
  const target = join(dir, 'backup-' + stamp + '-' + randomBytes(3).toString('hex') + '.json')
  copyFileSync(file, target)
  return target
}

function renameRetry(from, to) {
  let last
  for (let i = 0; i < 8; i++) {
    try { renameSync(from, to); return } catch (error) {
      last = error
      if (!(error && RENAME_RETRY_CODES.has(error.code)) || i === 7) throw error
      sleepSync(30 + i * 25)
    }
  }
  throw last
}

function writeLedgerAtomic(file, doc, options = {}) {
  mkdirSync(dirname(file), { recursive: true })
  const beforeRaw = existsSync(file) ? readFileSync(file) : null
  // 彻底清除传 backup:false：改前账本含将被清掉的条目，不能再造一份含它的新备份。
  const backup = options.backup === false ? null : backupLedger(file)
  const payload = Buffer.from(JSON.stringify(doc, null, 2) + '\n', 'utf8')
  const tmp = join(dirname(file), '.' + basename(file) + '.tmp-' + process.pid + '-' + randomBytes(5).toString('hex'))
  let fd = null
  try {
    fd = openSync(tmp, 'wx', 0o600)
    writeFileSync(fd, payload)
    fsyncSync(fd)
    closeSync(fd)
    fd = null
    renameRetry(tmp, file)
  } catch (error) {
    if (fd !== null) { try { closeSync(fd) } catch { /* ignore */ } }
    try { unlinkSync(tmp) } catch { /* ignore */ }
    throw new Error('写入重复治理账本失败，原文件未动：' + String(error && error.message || error).slice(0, 120))
  }
  const checked = readDuplicateLedger(file)
  if (!checked.ok) {
    // 已写入但回读不合格：尽量用备份恢复原字节；没有备份则写回改前字节，新账则移走。
    try {
      if (backup && existsSync(backup)) copyFileSync(backup, file)
      else if (beforeRaw !== null) writeFileSync(file, beforeRaw)
      else if (existsSync(file)) unlinkSync(file)
    } catch { /* 原始备份仍在 backups 目录 */ }
    throw new Error('账本回读校验失败，已尽量恢复原文件：' + checked.error)
  }
  return { backup: backup ? basename(backup) : null }
}

/** 仅在已持有账本锁时调用：读—校验—改—原子写；backup:false 时不留改前备份。 */
function mutateLocked(abs, mutator, options = {}) {
  const current = readDuplicateLedger(abs)
  if (!current.ok) throw new Error(current.error)
  const draft = JSON.parse(JSON.stringify(current.doc))
  const out = mutator(draft, { file: abs })
  if (!out || out.changed !== true) return out && out.value
  draft.updatedAt = new Date().toISOString()
  const valid = validateDuplicateLedger(draft)
  if (!valid.ok) throw new Error('修改后的账本不合格，未写入：' + valid.error)
  const written = writeLedgerAtomic(abs, draft, { backup: options.backup !== false })
  return { ...(out.value || {}), ledgerFile: abs, backup: written.backup }
}

/**
 * 在文件锁内读—校验—改—原子写。mutator(doc) 返回 { changed, value }；
 * 未 changed 不写盘、不留备份。每次真实修改前把旧账本另存到 *.backups。
 */
export function mutateDuplicateLedger(file, mutator, options = {}) {
  const abs = resolve(file)
  return withLedgerLock(abs, () => mutateLocked(abs, mutator, options), options?.lockTimeoutMs)
}

/** 只删确实涉及目标条目的旧账本备份；其他条目的备份与不可解析的坏件保留。 */
function sweepDuplicateBackups(file, touchesEntry) {
  const dir = join(dirname(file), basename(file) + '.backups')
  const out = { removed: 0, kept: 0, unverified: 0 }
  if (!existsSync(dir)) return out
  for (const name of readdirSync(dir)) {
    if (!name.endsWith('.json')) continue
    const bp = join(dir, name)
    try {
      const old = JSON.parse(readFileSync(bp, 'utf8'))
      const touches = (Array.isArray(old?.actions) && old.actions.some(touchesEntry)) || (Array.isArray(old?.pending) && old.pending.some(touchesEntry))
      if (touches) { rmSync(bp, { force: true }); out.removed++ } else out.kept++
    } catch { out.unverified++ }
  }
  return out
}

/**
 * 彻底清除入口（erasure-ledger 在已持有清除账锁后调用；锁顺序：清除账锁 → 重复治理账本锁）。
 * 在同一把账本锁内：从合法账本移除涉及该条目的待确认计划 / 动作，原子写回（不留含目标的新备份），
 * 再只删确实涉及该条目的旧账本备份。坏账/坏备份不擅自修，交给调用方记 incomplete。
 */
export function purgeEntryFromDuplicateLedger(file, entryId, options = {}) {
  const abs = resolve(file)
  const target = String(entryId)
  const zero = { changed: false, duplicateRulesRemoved: 0, duplicateBackupsRemoved: 0, duplicateBackupsKept: 0, duplicateBackupsUnverified: 0 }
  if (!existsSync(abs)) return zero
  return withLedgerLock(abs, () => {
    const current = readDuplicateLedger(abs)
    if (!current.ok) throw new Error(current.error)
    const touches = (x) => Array.isArray(x?.entryIds) && x.entryIds.includes(target)
    const doc = JSON.parse(JSON.stringify(current.doc))
    const before = doc.actions.length + doc.pending.length
    doc.actions = doc.actions.filter((a) => !touches(a))
    doc.pending = doc.pending.filter((p) => !touches(p))
    const removed = before - (doc.actions.length + doc.pending.length)
    if (removed > 0) {
      doc.updatedAt = new Date().toISOString()
      const valid = validateDuplicateLedger(doc)
      if (!valid.ok) throw new Error('修改后的账本不合格，未写入：' + valid.error)
      writeLedgerAtomic(abs, doc, { backup: false })
    }
    const swept = sweepDuplicateBackups(abs, touches)
    return { changed: removed > 0, duplicateRulesRemoved: removed, duplicateBackupsRemoved: swept.removed, duplicateBackupsKept: swept.kept, duplicateBackupsUnverified: swept.unverified }
  }, options?.lockTimeoutMs)
}

/** 新建不重复的编号；供 CLI 生成计划/动作号。 */
export function newDuplicateId(prefix, used) {
  const pattern = prefix === 'P' ? PLAN_RE : ACTION_RE
  for (let i = 0; i < 20; i++) {
    const id = prefix + '-' + randomBytes(6).toString('hex').toUpperCase()
    if (pattern.test(id) && !used.has(id)) return id
  }
  throw new Error('生成编号失败，请重试。')
}
