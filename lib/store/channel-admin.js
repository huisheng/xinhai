/**
 * channel-admin.js —— P2-I：心海自持场次映射（paths.channelsXinhai）的安全写入口。
 *
 * 心海只写自己的 ~/.dsh-fish/xinhai/channels.json，绝不写 fish 的 channels.json。
 * 本模块不依赖 HTTP：panel 在回环 + 同源校验之后调用这里，boot 负责把重读结果
 * 立刻放回内存的 channelMap/channelLoad。所有写操作同一路径串行；先在内存中
 * 保留未知顶层字段与可识别条目，再写同目录临时文件（fsync）→ rename → 写后
 * 重新解析校验；任一步失败都恢复原字节并返回平稳的 { ok:false, code, error }。
 */

import { randomBytes } from 'node:crypto'
import { mkdir as fsMkdir, open as fsOpen, readFile as fsReadFile, realpath as fsRealpath, rename as fsRename, stat as fsStat, unlink as fsUnlink } from 'node:fs/promises'
import { basename, dirname, isAbsolute, join, resolve } from 'node:path'
import { loadChannelMapsSync } from './hinge/intake/channels.js'

export const CHANNEL_SCENES = Object.freeze(['group', 'private'])
export const SESSION_ID_MAX_LENGTH = 200

const RENAME_RETRIES = 5
const RENAME_RETRY_CODES = new Set(['EPERM', 'EBUSY', 'EACCES', 'ENOTEMPTY'])

const DEFAULT_IO = Object.freeze({
  readFile: (file) => fsReadFile(file),
  mkdir: (dir) => fsMkdir(dir, { recursive: true }),
  open: (file, flags) => fsOpen(file, flags, 0o600),
  rename: (from, to) => fsRename(from, to),
  unlink: (file) => fsUnlink(file),
  syncDir: async (dir) => {
    let handle
    try { handle = await fsOpen(dir, 'r'); await handle.sync() } catch { /* Windows 不支持目录 fsync：尽力而为 */ }
    finally { if (handle) { try { await handle.close() } catch { /* 忽略 */ } } }
  },
})

function oneLine(value, max = 160) {
  return String(value ?? '').replace(/\s+/g, ' ').trim().slice(0, max)
}

function sleep(ms) {
  return new Promise((done) => setTimeout(done, ms))
}

/** sessionId：非空字符串、有限长度、不含路径分隔符/控制字符/空白，也不接受 . 与 ..。 */
export function validateSessionId(raw) {
  if (typeof raw !== 'string') return { ok: false, code: 'invalid_session_id', error: 'sessionId 必须是字符串' }
  const id = raw.trim()
  if (id === '') return { ok: false, code: 'invalid_session_id', error: 'sessionId 不能为空' }
  if (id.length > SESSION_ID_MAX_LENGTH) return { ok: false, code: 'invalid_session_id', error: `sessionId 过长（最多 ${SESSION_ID_MAX_LENGTH} 字符）` }
  if (/[\/\\\u0000-\u001f\u007f]/.test(id)) return { ok: false, code: 'invalid_session_id', error: 'sessionId 不能包含路径分隔符或控制字符' }
  if (/\s/.test(id)) return { ok: false, code: 'invalid_session_id', error: 'sessionId 不能包含空白' }
  if (id === '.' || id === '..') return { ok: false, code: 'invalid_session_id', error: 'sessionId 不能是路径名' }
  return { ok: true, value: id }
}

export function validateScene(raw) {
  if (typeof raw !== 'string' || !CHANNEL_SCENES.includes(raw)) {
    return { ok: false, code: 'invalid_scene', error: 'scene 只接受 group 或 private' }
  }
  return { ok: true, value: raw }
}

function ownPathOf(raw) {
  const text = typeof raw === 'string' ? raw.trim() : ''
  if (text === '' || text.includes('\u0000') || !isAbsolute(text)) {
    return { ok: false, code: 'invalid_own_file', error: '自持映射路径必须是非空绝对路径' }
  }
  try {
    return { ok: true, value: resolve(text) }
  } catch {
    return { ok: false, code: 'invalid_own_file', error: '自持映射路径无效' }
  }
}

function pathKey(file) {
  const abs = resolve(file)
  return process.platform === 'win32' ? abs.toLowerCase() : abs
}

// 模块级串行队列：同一自持文件一次只跑一个读-改-写。
const queues = new Map()

function serialized(key, task) {
  const previous = queues.get(key) ?? Promise.resolve()
  const run = previous.then(task)
  const tail = run.then(() => undefined, () => undefined)
  queues.set(key, tail)
  tail.then(() => {
    if (queues.get(key) === tail) queues.delete(key)
  })
  return run
}

function ioOf(extra) {
  return extra && typeof extra === 'object' ? { ...DEFAULT_IO, ...extra } : DEFAULT_IO
}

function ensureFishNotOwn(ownFile, fishFile) {
  if (typeof fishFile !== 'string' || fishFile.trim() === '') return { ok: true }
  try {
    if (pathKey(fishFile) === pathKey(ownFile)) {
      return { ok: false, code: 'unsafe_own_path', error: '拒绝写入：自持映射路径与 fish 的 channels.json 是同一个文件' }
    }
  } catch {
    return { ok: false, code: 'unsafe_own_path', error: '拒绝写入：无法确认自持映射路径' }
  }
  return { ok: true }
}

/** 取真实路径；目标尚不存在时逐级找最近存在的祖先再拼回相对段，识破 junction/符号链接。 */
async function canonicalPath(file) {
  let current = resolve(file)
  const suffix = []
  for (let i = 0; i < 64; i++) {
    try {
      const real = await fsRealpath(current)
      return join(real, ...suffix.reverse())
    } catch (error) {
      if (!error || (error.code !== 'ENOENT' && error.code !== 'ENOTDIR')) throw error
      const parent = dirname(current)
      if (parent === current) return resolve(file)
      suffix.push(basename(current))
      current = parent
    }
  }
  return resolve(file)
}

async function ensureFishNotOwnReal(ownFile, fishFile) {
  const lexical = ensureFishNotOwn(ownFile, fishFile)
  if (!lexical.ok || typeof fishFile !== 'string' || !fishFile.trim()) return lexical
  try {
    const [ownReal, fishReal] = await Promise.all([canonicalPath(ownFile), canonicalPath(fishFile)])
    if (pathKey(ownReal) === pathKey(fishReal)) {
      return { ok: false, code: 'unsafe_own_path', error: '拒绝写入：自持映射真实路径与 fish 的 channels.json 重合（含链接/联接路径）' }
    }
    try {
      const [a, b] = await Promise.all([fsStat(ownReal), fsStat(fishReal)])
      if (a.dev === b.dev && a.ino === b.ino) return { ok: false, code: 'unsafe_own_path', error: '拒绝写入：自持映射与 fish 的 channels.json 是同一个文件' }
    } catch { /* 文件尚未创建：路径比较已经足够 */ }
    return { ok: true }
  } catch {
    return { ok: false, code: 'unsafe_own_path', error: '拒绝写入：无法确认自持映射与 fish 映射的真实路径' }
  }
}

async function readSnapshot(io, file) {
  try {
    const raw = await io.readFile(file)
    return { exists: true, raw: Buffer.isBuffer(raw) ? raw : Buffer.from(String(raw), 'utf8') }
  } catch (error) {
    if (error && error.code === 'ENOENT') return { exists: false, raw: null }
    return { exists: false, error }
  }
}

function parseOwnDoc(raw) {
  let parsed
  try {
    parsed = JSON.parse(raw.toString('utf8'))
  } catch (error) {
    return { ok: false, code: 'malformed_own_file', error: `自持映射 JSON 解析失败，未改动原文件：${oneLine(error && error.message)}` }
  }
  if (Array.isArray(parsed)) return { ok: true, doc: parsed, list: parsed, arrayRoot: true }
  if (!parsed || typeof parsed !== 'object') {
    return { ok: false, code: 'malformed_own_file', error: '自持映射结构不符：根必须是对象或数组，未改动原文件' }
  }
  if (!Array.isArray(parsed.list)) {
    return { ok: false, code: 'malformed_own_file', error: '自持映射结构不符：缺少 list 数组，未改动原文件' }
  }
  return { ok: true, doc: parsed, list: parsed.list, arrayRoot: false }
}

function rowSessionId(item) {
  if (!item || typeof item !== 'object' || Array.isArray(item)) return ''
  return String(item.sessionId ?? item.id ?? '').trim()
}

function serializeDoc(doc) {
  return JSON.stringify(doc, null, 2) + '\n'
}

function setInDoc(parsed, sessionId, scene) {
  const nextList = []
  for (const item of parsed.list) {
    if (rowSessionId(item) === sessionId) nextList.push({ ...item, scene })
    else nextList.push(item)
  }
  if (!nextList.some((item) => rowSessionId(item) === sessionId)) nextList.push({ sessionId, scene })
  if (parsed.arrayRoot) return nextList
  const nextDoc = { ...parsed.doc, list: nextList }
  if (nextDoc.version === undefined) nextDoc.version = 1
  return nextDoc
}

function clearInDoc(parsed, sessionId) {
  let changed = false
  const nextList = []
  for (const item of parsed.list) {
    if (rowSessionId(item) === sessionId) changed = true
    else nextList.push(item)
  }
  if (!changed) return { changed: false, doc: null }
  if (parsed.arrayRoot) return { changed: true, doc: nextList }
  const nextDoc = { ...parsed.doc, list: nextList }
  if (nextDoc.version === undefined) nextDoc.version = 1
  return { changed: true, doc: nextDoc }
}

async function replaceFile(io, file, payload) {
  let tmp = ''
  let handle = null
  try {
    const dir = dirname(file)
    await io.mkdir(dir)
    tmp = join(dir, `.${basename(file)}.p2i-${process.pid}-${randomBytes(8).toString('hex')}.tmp`)
    handle = await io.open(tmp, 'wx')
    await handle.writeFile(payload)
    await handle.sync()
    await handle.close()
    handle = null
    let lastError = null
    for (let attempt = 0; attempt < RENAME_RETRIES; attempt++) {
      try {
        await io.rename(tmp, file)
        if (typeof io.syncDir === 'function') await io.syncDir(dir)
        lastError = null
        break
      } catch (error) {
        lastError = error
        if (attempt === RENAME_RETRIES - 1 || !RENAME_RETRY_CODES.has(error && error.code)) throw error
        await sleep(20 * (attempt + 1))
      }
    }
    if (lastError) throw lastError
    return { ok: true }
  } catch (error) {
    if (handle) { try { await handle.close() } catch { /* 忽略 */ } }
    if (tmp) { try { await io.unlink(tmp) } catch { /* 临时文件可能已随 rename 消失 */ } }
    return { ok: false, error }
  }
}

async function fileEquals(io, file, expected) {
  try {
    const raw = await io.readFile(file)
    const buf = Buffer.isBuffer(raw) ? raw : Buffer.from(String(raw), 'utf8')
    return buf.equals(expected)
  } catch {
    return false
  }
}

async function rollbackOwn(io, file, before) {
  if (before.exists) {
    if (await fileEquals(io, file, before.raw)) return true
    const restored = await replaceFile(io, file, before.raw)
    if (!restored.ok) return false
    return fileEquals(io, file, before.raw)
  }
  try {
    await io.unlink(file)
  } catch (error) {
    if (!error || error.code !== 'ENOENT') return false
  }
  try {
    await io.readFile(file)
    return false
  } catch (error) {
    return Boolean(error && error.code === 'ENOENT')
  }
}

async function verifyWritten(io, file, expectedText, checkMap) {
  if (typeof io.verify === 'function') return Boolean(await io.verify(file, expectedText, checkMap))
  const raw = await io.readFile(file)
  const text = Buffer.isBuffer(raw) ? raw.toString('utf8') : String(raw)
  if (text !== expectedText) return false
  const load = loadChannelMapsSync({ ownFile: file })
  if (!load || !load.sources || !load.sources.own || load.sources.own.status !== 'loaded') return false
  return Boolean(checkMap(load.map))
}

function ownCount(file) {
  try {
    const load = loadChannelMapsSync({ ownFile: file })
    const n = load && load.sources && load.sources.own ? load.sources.own.loaded : 0
    return Number.isFinite(Number(n)) ? Number(n) : 0
  } catch {
    return 0
  }
}

async function setInternal(io, file, sessionId, scene) {
  const snap = await readSnapshot(io, file)
  if (snap.error) return { ok: false, code: 'read_failed', error: `读取自持映射失败：${oneLine(snap.error && snap.error.message)}` }
  let parsed
  if (snap.exists) {
    parsed = parseOwnDoc(snap.raw)
    if (!parsed.ok) return parsed
  } else {
    parsed = { ok: true, doc: { version: 1, list: [] }, list: [], arrayRoot: false }
  }
  const text = serializeDoc(setInDoc(parsed, sessionId, scene))
  const payload = Buffer.from(text, 'utf8')
  const wrote = await replaceFile(io, file, payload)
  if (!wrote.ok) {
    const restored = await rollbackOwn(io, file, snap)
    const reason = oneLine(wrote.error && wrote.error.message)
    return restored
      ? { ok: false, code: 'write_failed', error: `写入失败，已恢复原内容：${reason}` }
      : { ok: false, code: 'rollback_failed', error: `写入失败且回滚未确认：${reason}` }
  }
  let verified = false
  try {
    verified = await verifyWritten(io, file, text, (map) => map.get(sessionId) === scene)
  } catch {
    verified = false
  }
  if (!verified) {
    const restored = await rollbackOwn(io, file, snap)
    return restored
      ? { ok: false, code: 'verify_failed', error: '写入后校验失败，已恢复原内容' }
      : { ok: false, code: 'rollback_failed', error: '写入后校验失败，回滚未确认' }
  }
  return { ok: true, action: 'set', changed: true, count: ownCount(file) }
}

async function clearInternal(io, file, sessionId) {
  const snap = await readSnapshot(io, file)
  if (snap.error) return { ok: false, code: 'read_failed', error: `读取自持映射失败：${oneLine(snap.error && snap.error.message)}` }
  if (!snap.exists) return { ok: true, action: 'clear', changed: false, count: 0 }
  const parsed = parseOwnDoc(snap.raw)
  if (!parsed.ok) return parsed
  const cleared = clearInDoc(parsed, sessionId)
  if (!cleared.changed) return { ok: true, action: 'clear', changed: false, count: ownCount(file) }
  const text = serializeDoc(cleared.doc)
  const payload = Buffer.from(text, 'utf8')
  const wrote = await replaceFile(io, file, payload)
  if (!wrote.ok) {
    const restored = await rollbackOwn(io, file, snap)
    const reason = oneLine(wrote.error && wrote.error.message)
    return restored
      ? { ok: false, code: 'write_failed', error: `写入失败，已恢复原内容：${reason}` }
      : { ok: false, code: 'rollback_failed', error: `写入失败且回滚未确认：${reason}` }
  }
  let verified = false
  try {
    verified = await verifyWritten(io, file, text, (map) => !map.has(sessionId))
  } catch {
    verified = false
  }
  if (!verified) {
    const restored = await rollbackOwn(io, file, snap)
    return restored
      ? { ok: false, code: 'verify_failed', error: '写入后校验失败，已恢复原内容' }
      : { ok: false, code: 'rollback_failed', error: '写入后校验失败，回滚未确认' }
  }
  return { ok: true, action: 'clear', changed: true, count: ownCount(file) }
}

/** 设置（新增或更新）自持场次映射。永不 reject；返回值不含其他条目。 */
export async function setOwnChannelScene(options = {}) {
  try {
    const session = validateSessionId(options.sessionId)
    if (!session.ok) return session
    const scene = validateScene(options.scene)
    if (!scene.ok) return scene
    const own = ownPathOf(options.ownFile)
    if (!own.ok) return own
    const guard = await ensureFishNotOwnReal(own.value, options.fishFile)
    if (!guard.ok) return guard
    const io = ioOf(options.io)
    return await serialized(pathKey(own.value), () => setInternal(io, own.value, session.value, scene.value))
  } catch (error) {
    return { ok: false, code: 'write_failed', error: `写入失败：${oneLine(error && error.message)}` }
  }
}

/** 清除某 sessionId 的自持场次映射（只删该条，其他条目与未知字段原样保留）。 */
export async function clearOwnChannelScene(options = {}) {
  try {
    const session = validateSessionId(options.sessionId)
    if (!session.ok) return session
    const own = ownPathOf(options.ownFile)
    if (!own.ok) return own
    const guard = await ensureFishNotOwnReal(own.value, options.fishFile)
    if (!guard.ok) return guard
    const io = ioOf(options.io)
    return await serialized(pathKey(own.value), () => clearInternal(io, own.value, session.value))
  } catch (error) {
    return { ok: false, code: 'write_failed', error: `清除失败：${oneLine(error && error.message)}` }
  }
}

/** 安全摘要：只给数量与状态，不含任何 sessionId 或其他条目。 */
export function summarizeChannelLoad(load) {
  const own = load && load.sources && load.sources.own
  const effectiveCount = load && load.map && typeof load.map.size === 'number' ? load.map.size : 0
  const errors = load && Array.isArray(load.errors) ? load.errors.length : 0
  if (!own || typeof own !== 'object') {
    return { own: { status: 'missing', exists: false, count: 0 }, effectiveCount, errors }
  }
  const status = own.status === 'loaded' || own.status === 'error' ? own.status : 'missing'
  const count = Number.isFinite(Number(own.loaded)) ? Math.max(0, Number(own.loaded)) : 0
  return { own: { status, exists: status !== 'missing', count }, effectiveCount, errors }
}

/** 读当前自持文件并给安全摘要（不写；坏文件也只报 error，不抛）。 */
export async function readOwnChannelSummary(options = {}) {
  try {
    const own = ownPathOf(options.ownFile)
    if (!own.ok) return own
    return { ok: true, ...summarizeChannelLoad(loadChannelMapsSync({ ownFile: own.value })) }
  } catch (error) {
    return { ok: false, code: 'read_failed', error: `读取自持映射失败：${oneLine(error && error.message)}` }
  }
}
