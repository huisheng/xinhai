/**
 * raw-archive.js —— 独立、不可变、内容寻址的原始源文件留档（第三轮政策）。
 * 放在 frames.db 数据目录之外；整份源字节原样保存（通常是宿主 session.v4.jsonl.zstd）。
 * 元数据只记内容哈希、采集时间、会话号、源名和清洗规则版本；不声称存在字节偏移。
 */
import { createHash, createCipheriv, createDecipheriv, randomBytes, randomUUID } from 'node:crypto'
import { existsSync, mkdirSync, readFileSync, writeFileSync, openSync, closeSync, fsyncSync, renameSync, unlinkSync, readdirSync, copyFileSync } from 'node:fs'
import { dirname, join, basename } from 'node:path'
const RAW_ARCHIVE_VERSION = 1
export const DEFAULT_RAW_RETENTION_DAYS = 365
/** Bump whenever cleaning/ingest rules change so archived bytes can be compared against the effective rules. */
export const RAW_CLEAN_RULE_VERSION = 'xinhai-0.6.5-r3-20261227'
export function rawArchivePaths(root) {
  const base = join(root, 'raw-archive')
  return { root: base, blobs: join(base, 'blobs'), index: join(base, 'index.jsonl'), lock: join(base, '.lock') }
}
function sha256(data) { return createHash('sha256').update(data).digest('hex') }
function sleep(ms) { const sab = new SharedArrayBuffer(4); Atomics.wait(new Int32Array(sab), 0, 0, ms) }
function fsyncDir(dir) { try { const fd = openSync(dir, 'r'); try { fsyncSync(fd) } finally { closeSync(fd) } } catch {} }
function lockOwner(raw) {
  const text = String(raw || '').trim()
  try { const o = JSON.parse(text); const pid = Number(o && o.pid); if (Number.isInteger(pid) && pid > 0) return { pid, token: typeof o.token === 'string' ? o.token : null } } catch {}
  const pid = Number(text.split(/\s+/)[0]); return Number.isInteger(pid) && pid > 0 ? { pid, token: null } : null
}
function pidConfirmedDead(pid) { try { process.kill(pid, 0); return false } catch (e) { return e?.code === 'ESRCH' } }
// R4-05：只回收 pid 已确认退出的陈锁；临界互斥 + 删前重读同一份内容，避免把上一把刚释放、别人刚建的新锁删掉。
function tryReclaimRawLock(paths) {
  const guard = paths.lock + '.reclaim'; let gfd
  try { gfd = openSync(guard, 'wx', 0o600) } catch (e) { if (e?.code === 'EEXIST') { try { const g = lockOwner(readFileSync(guard, 'utf8')); if (g && pidConfirmedDead(g.pid)) unlinkSync(guard) } catch {} } return false }
  try {
    writeFileSync(gfd, JSON.stringify({ pid: process.pid, token: randomUUID(), at: new Date().toISOString() })); fsyncSync(gfd)
    let raw; try { raw = readFileSync(paths.lock, 'utf8') } catch { return false }
    const owner = lockOwner(raw); if (!owner || !pidConfirmedDead(owner.pid)) return false
    let again; try { again = readFileSync(paths.lock, 'utf8') } catch { return false }
    if (again !== raw) return false
    unlinkSync(paths.lock); return true
  } catch { return false } finally { try { closeSync(gfd) } catch {} ; try { unlinkSync(guard) } catch {} }
}
function releaseRawLock(paths, token) {
  try { const o = lockOwner(readFileSync(paths.lock, 'utf8')); if (o && o.token === token) unlinkSync(paths.lock) } catch {}
}
function withLock(paths, fn, options = {}) {
  mkdirSync(paths.root, { recursive: true })
  const waitLimit = Number.isFinite(options.timeoutMs) ? Math.max(1, Number(options.timeoutMs)) : 5000; const deadline = Date.now() + waitLimit
  let token = null
  for (;;) {
    const t = randomUUID()
    try { const fd = openSync(paths.lock, 'wx', 0o600); try { writeFileSync(fd, JSON.stringify({ v: 1, pid: process.pid, token: t, startedAt: new Date().toISOString() })); fsyncSync(fd) } finally { closeSync(fd) } token = t; break }
    catch (e) {
      if (!e || !['EEXIST', 'EPERM', 'EBUSY'].includes(e.code)) throw e
      try { const owner = lockOwner(readFileSync(paths.lock, 'utf8')); if (owner && pidConfirmedDead(owner.pid)) tryReclaimRawLock(paths) } catch {}
      if (Date.now() >= deadline) throw new Error('原始留档正被另一个进程写入')
      sleep(10)
    }
  }
  try { return fn() } finally { releaseRawLock(paths, token) }
}
function appendIndex(paths, record) {
  const line = JSON.stringify(record) + '\n'
  mkdirSync(dirname(paths.index), { recursive: true })
  const before = existsSync(paths.index) ? readFileSync(paths.index) : Buffer.alloc(0)
  const tmp = paths.index + '.tmp-' + process.pid + '-' + randomBytes(4).toString('hex')
  writeFileSync(tmp, Buffer.concat([before, Buffer.from(line, 'utf8')]), { mode: 0o600 })
  const fd = openSync(tmp, 'r+'); try { fsyncSync(fd) } finally { closeSync(fd) }
  renameSync(tmp, paths.index); fsyncDir(dirname(paths.index))
}
function readRawArchiveIndex(root) {
  const paths = rawArchivePaths(root)
  if (!existsSync(paths.index)) return { ok: true, captures: [], invalidated: new Set(), invalidatedSessions: new Set(), warnings: [] }
  const captures = []; const invalidated = new Set(); const invalidatedSessions = new Set(); const warnings = []; const bySha = new Map()
  const lines = readFileSync(paths.index, 'utf8').split(/\r?\n/)
  for (let i = 0; i < lines.length; i++) {
    if (!lines[i].trim()) continue
    try {
      const r = JSON.parse(lines[i])
      if (r.v !== RAW_ARCHIVE_VERSION) throw new Error('version')
      if (r.kind === 'capture' && /^[0-9a-f]{64}$/.test(r.sha256)) { captures.push(r); bySha.set(r.sha256, r) }
      else if (r.kind === 'prune' && /^[0-9a-f]{64}$/.test(r.sha256)) invalidated.add(r.sha256)
      else if (r.kind === 'prune-session' && /^[0-9a-f]{64}$/.test(r.sha256) && typeof r.sessionId === 'string') invalidatedSessions.add(r.sha256 + '\0' + r.sessionId)
      else throw new Error('shape')
    } catch { warnings.push({ line: i + 1, reason: 'bad-record' }) }
  }
  return { ok: true, captures, invalidated, invalidatedSessions, warnings }
}
function captureActive(idx, r) {
  return !idx.invalidated.has(r.sha256) && !(idx.invalidatedSessions && idx.invalidatedSessions.has(r.sha256 + '\0' + r.sessionId))
}

/** R4-06 对账：prune 意图已落盘但 blob 还在（两步之间崩溃）时，只清没有任何有效 capture 引用的陈旧 blob。 */
function reconcilePrunedBlobs(paths, root) {
  let removed = 0; const idx = readRawArchiveIndex(root)
  for (const sha of idx.invalidated) {
    if (!/^[0-9a-f]{64}$/.test(sha)) continue
    if (idx.captures.some((r) => r.sha256 === sha && captureActive(idx, r))) continue
    const bp = blobPath(paths, sha)
    try { if (existsSync(bp)) { unlinkSync(bp); removed++; fsyncDir(dirname(bp)) } } catch {}
  }
  return removed
}
function blobPath(paths, sha) { return join(paths.blobs, sha.slice(0, 2), sha + '.zst') }
function writeBlob(paths, data, sha) {
  const dst = blobPath(paths, sha); mkdirSync(dirname(dst), { recursive: true })
  if (existsSync(dst)) {
    const have = readFileSync(dst); if (have.length !== data.length || sha256(have) !== sha) throw new Error('留档对象校验失败：已有对象与内容哈希不符')
    return false
  }
  const tmp = dst + '.tmp-' + process.pid + '-' + randomBytes(4).toString('hex')
  const fd = openSync(tmp, 'wx'); try { writeFileSync(fd, data); fsyncSync(fd) } finally { closeSync(fd) }
  try { renameSync(tmp, dst) } catch (error) { try { unlinkSync(tmp) } catch {} ; if (!existsSync(dst)) throw error }
  fsyncDir(dirname(dst)); return true
}
export function captureRawSource({ root, sourcePath, sessionId = '', cleanVersion = RAW_CLEAN_RULE_VERSION, sourceLabel = '', now = new Date(), lockTimeoutMs } = {}) {
  if (!root || !sourcePath) return { ok: false, error: '需要留档根目录和源文件路径' }
  const paths = rawArchivePaths(root); mkdirSync(paths.root, { recursive: true }); mkdirSync(paths.blobs, { recursive: true })
  const data = readFileSync(sourcePath); const sha = sha256(data)
  return withLock(paths, () => {
    const idx = readRawArchiveIndex(root)
    const duplicate = idx.captures.find((r) => r.sha256 === sha && r.sessionId === String(sessionId || '') && captureActive(idx, r))
    const existed = existsSync(blobPath(paths, sha))
    const created = writeBlob(paths, data, sha)
    if (duplicate) return { ok: true, deduplicated: true, existed, created, record: duplicate }
    const record = { v: RAW_ARCHIVE_VERSION, kind: 'capture', sha256: sha, bytes: data.length, capturedAt: new Date(now).toISOString(), sessionId: String(sessionId || ''), sourceName: String(sourceLabel || basename(sourcePath)), cleanVersion: String(cleanVersion || RAW_CLEAN_RULE_VERSION), wholeFile: true }
    appendIndex(paths, record)
    return { ok: true, deduplicated: false, existed, created, record }
  }, { timeoutMs: lockTimeoutMs })
}
export function listRawVersions({ root, now = new Date(), retainDays = DEFAULT_RAW_RETENTION_DAYS } = {}) {
  const paths = rawArchivePaths(root); const idx = readRawArchiveIndex(root); const n = Date.parse(new Date(now).toISOString()); const days = Number(retainDays)
  const active = [];
  for (const r of idx.captures) {
    if (!captureActive(idx, r)) continue
    const p = blobPath(paths, r.sha256); const exists = existsSync(p); const m = exists ? readFileSync(p) : null
    const intact = !!m && m.length === r.bytes && sha256(m) === r.sha256
    const ageMs = n - Date.parse(r.capturedAt); const expired = days > 0 && Number.isFinite(ageMs) && ageMs > days * 86400000
    active.push({ sha256: r.sha256, bytes: r.bytes, capturedAt: r.capturedAt, sessionId: r.sessionId, sourceName: r.sourceName, cleanVersion: r.cleanVersion, exists, intact, expired: intact && expired })
  }
  return { ok: true, root: paths.root, versions: active, invalidated: [...idx.invalidated], warnings: idx.warnings }
}
export function pruneRawArchive({ root, now = new Date(), retainDays = DEFAULT_RAW_RETENTION_DAYS, confirm = false, lockTimeoutMs, hooks = {} } = {}) {
  const paths = rawArchivePaths(root); const report = listRawVersions({ root, now, retainDays }); const targets = report.versions.filter((r) => r.expired)
  if (!confirm) return { ok: true, preview: true, due: targets.length, bytes: targets.reduce((s, r) => s + r.bytes, 0), shas: targets.map((r) => r.sha256) }
  return withLock(paths, () => {
    const reconciledBlobs = reconcilePrunedBlobs(paths, root)
    const fresh = listRawVersions({ root, now, retainDays }); const due = fresh.versions.filter((r) => r.expired); let deleted = 0, blobsDeleted = 0
    const expiredSet = new Set(due)
    const bySha = new Map()
    for (const r of due) { const g = bySha.get(r.sha256) || []; g.push(r); bySha.set(r.sha256, g) }
    for (const [sha, group] of bySha) {
      // R-08：先看同一内容是否仍被别的未到期会话引用；有引用只失效到期的那一份会话记录，不碰共享 blob。
      const stillReferenced = fresh.versions.some((v) => v.sha256 === sha && !expiredSet.has(v))
      if (stillReferenced) {
        for (const r of group) { if (!(fresh.versions.some((v) => v.sha256 === sha && v.sessionId === r.sessionId && !expiredSet.has(v)))) { appendIndex(paths, { v: RAW_ARCHIVE_VERSION, kind: 'prune-session', sha256: sha, sessionId: r.sessionId, at: new Date(now).toISOString(), reason: 'retention:session' }); deleted++ } }
        continue
      }
      // R4-06：先把不可逆移除意图持久落盘（appendIndex 自带 fsync+rename+目录 fsync），再删 blob。
      // 两步之间崩溃时 list/verify/backup 只认有效 capture（已被 prune 失效），残留孤儿 blob 由后续 prune 对账清掉。
      appendIndex(paths, { v: RAW_ARCHIVE_VERSION, kind: 'prune', sha256: sha, at: new Date(now).toISOString(), reason: 'retention' })
      if (typeof hooks?.afterPruneIntent === 'function') hooks.afterPruneIntent({ sha256: sha, group, blob: blobPath(paths, sha) })
      try { unlinkSync(blobPath(paths, sha)); blobsDeleted++; fsyncDir(dirname(blobPath(paths, sha))) } catch {}
      deleted += group.length
    }
    return { ok: true, preview: false, deleted, blobsDeleted, reconciledBlobs, remaining: fresh.versions.length - deleted }
  }, { timeoutMs: lockTimeoutMs })
}
function parseBackupKey(keyFile) {
  const raw = readFileSync(keyFile, 'utf8').trim(); const key = /^[0-9a-fA-F]{64}$/.test(raw) ? Buffer.from(raw, 'hex') : Buffer.from(raw, 'base64')
  if (key.length !== 32) throw new Error('加密密钥必须是 32 字节（64 位十六进制或 base64）')
  return key
}
export function backupRawArchive({ root, outDir, keyFile, now = new Date() } = {}) {
  if (!outDir || !keyFile) return { ok: false, error: '需要备份目录和独立密钥文件' }
  const key = parseBackupKey(keyFile); const report = listRawVersions({ root, now, retainDays: 0 }); const files = []; mkdirSync(outDir, { recursive: true })
  for (const v of report.versions) {
    if (!v.intact) return { ok: false, error: '留档对象缺失或损坏，未生成备份：' + v.sha256 }
    const plain = readFileSync(blobPath(rawArchivePaths(root), v.sha256)); const iv = randomBytes(12); const cipher = createCipheriv('aes-256-gcm', key, iv); cipher.setAAD(Buffer.from(v.sha256, 'hex'))
    const enc = Buffer.concat([cipher.update(plain), cipher.final()]); const tag = cipher.getAuthTag(); const name = v.sha256 + '.raec'; const dst = join(outDir, name)
    const tmp = dst + '.tmp-' + process.pid; writeFileSync(tmp, Buffer.concat([Buffer.from('RAEC1'), iv, tag, enc]), { mode: 0o600 }); renameSync(tmp, dst); files.push({ sha256: v.sha256, bytes: v.bytes, file: name })
  }
  const manifest = { v: 1, createdAt: new Date(now).toISOString(), algorithm: 'aes-256-gcm', files }
  writeFileSync(join(outDir, 'manifest.json'), JSON.stringify(manifest, null, 2) + '\n'); return { ok: true, outDir, count: files.length, files: files.map((f) => f.file) }
}
/** 彻底清除：撤销某会话的全部原始留档版本（整份失效；同哈希仍被其他会话引用时保留共用对象）。
 *  GLM 审核 2026-12-31 C 项：blob 删不掉不再算完全成功——返回 ok:false 并把待删 sha 记进 blobsPending，
 *  清除账据此停在 erasing；重试时本函数会顺带清掉「已记失效意图、无有效引用、文件仍在」的孤儿 blob。 */
export function invalidateRawForSession({ root, sessionId, reason = 'erasure', now = new Date(), lockTimeoutMs } = {}) {
  const paths = rawArchivePaths(root); if (!sessionId || !existsSync(paths.index)) return { ok: true, invalidated: 0, blobsDeleted: 0, blobsPending: [] }
  return withLock(paths, () => {
    const idx = readRawArchiveIndex(root)
    const sid = String(sessionId)
    const targets = new Set(idx.captures.filter((r) => r.sessionId === sid && captureActive(idx, r)).map((r) => r.sha256))
    let blobsDeleted = 0; let versionsInvalidated = 0; const blobsPending = []
    const tryUnlink = (sha) => {
      const bp = blobPath(paths, sha)
      try { unlinkSync(bp); blobsDeleted++; fsyncDir(dirname(bp)); return true }
      catch { if (!existsSync(bp)) return true; blobsPending.push(sha); return false }
    }
    for (const sha of targets) {
      const shared = idx.captures.some((r) => r.sha256 === sha && r.sessionId !== sid && captureActive(idx, r))
      if (shared) {
        // 相同字节被另一个会话留档：只失效本会话版本，绝不损坏共享对象。
        if (!(idx.invalidatedSessions && idx.invalidatedSessions.has(sha + '\0' + sid))) appendIndex(paths, { v: RAW_ARCHIVE_VERSION, kind: 'prune-session', sha256: sha, sessionId: sid, at: new Date(now).toISOString(), reason: reason + ':session' })
      } else {
        if (!idx.invalidated.has(sha)) appendIndex(paths, { v: RAW_ARCHIVE_VERSION, kind: 'prune', sha256: sha, at: new Date(now).toISOString(), reason: reason + ':session' })
        tryUnlink(sha)
      }
      versionsInvalidated += idx.captures.filter((r) => r.sessionId === sid && r.sha256 === sha && captureActive(idx, r)).length || 1
    }
    // 重试补删：上次 unlink 失败（或两步之间崩溃）留下的孤儿——意图已落盘、无有效 capture 引用、文件仍在。
    const orphans = new Set(idx.invalidated)
    for (const key of idx.invalidatedSessions) if (key.endsWith('\0' + sid)) orphans.add(key.slice(0, 64))
    for (const sha of orphans) {
      if (targets.has(sha)) continue
      if (idx.captures.some((r) => r.sha256 === sha && captureActive(idx, r))) continue
      if (existsSync(blobPath(paths, sha))) tryUnlink(sha)
    }
    return { ok: blobsPending.length === 0, invalidated: versionsInvalidated, blobsDeleted, blobsPending }
  }, { timeoutMs: lockTimeoutMs })
}

export function decryptRawBackupFile(file, key, expectedSha = '') {
  const buf = readFileSync(file); if (buf.subarray(0, 5).toString() !== 'RAEC1') throw new Error('不是原始留档加密块')
  const sha = /^[0-9a-f]{64}$/.test(expectedSha) ? expectedSha : basename(file).replace(/\.raec$/, '')
  if (!/^[0-9a-f]{64}$/.test(sha)) throw new Error('缺少正确的原始留档内容哈希')
  const iv = buf.subarray(5, 17), tag = buf.subarray(17, 33), data = buf.subarray(33); const decipher = createDecipheriv('aes-256-gcm', key, iv); decipher.setAAD(Buffer.from(sha, 'hex')); decipher.setAuthTag(tag)
  const plain = Buffer.concat([decipher.update(data), decipher.final()]); if (sha256(plain) !== sha) throw new Error('解密后的留档对象哈希不符')
  return plain
}
