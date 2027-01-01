/** 主人点名、预览后再确认的彻底清除；清除账放在数据根之外，并兼作恢复拦截。 */
import { DatabaseSync } from 'node:sqlite'
import { existsSync, mkdirSync, readFileSync, writeFileSync, renameSync, rmSync, openSync, fsyncSync, closeSync } from 'node:fs'
import { dirname, join, resolve, basename, sep } from 'node:path'
import { randomUUID } from 'node:crypto'
import { purgeEntryFromDuplicateLedger, duplicateActionsFile } from './duplicate-actions.js'
const ERASURE_LEDGER_FILE = 'erasure-actions.json'
export function defaultErasureRoot(dataRoot) { const abs = resolve(dataRoot); return join(dirname(abs), basename(abs) + '-erasure') }
export function erasureLedgerPath(root) { return join(root, ERASURE_LEDGER_FILE) }
function nowIso(now) { return new Date(now).toISOString() }
function atomicWrite(file, text) { mkdirSync(dirname(file), { recursive: true }); const tmp = file + '.tmp-' + process.pid + '-' + randomUUID(); writeFileSync(tmp, text, { mode: 0o600 }); const fd = openSync(tmp, 'r+'); try { fsyncSync(fd) } finally { closeSync(fd) } renameSync(tmp, file); let dfd; try { dfd = openSync(dirname(file), 'r'); fsyncSync(dfd) } catch {} finally { if (dfd !== undefined) try { closeSync(dfd) } catch {} } }
export function readErasureLedger(root) {
  const file = erasureLedgerPath(root); if (!existsSync(file)) return { ok: true, exists: false, actions: [] }
  try { const doc = JSON.parse(readFileSync(file, 'utf8')); if (!doc || doc.v !== 1 || !Array.isArray(doc.actions)) return { ok: false, exists: true, actions: [], error: '清除账格式不符' }; if (doc.actions.some((a) => !a || typeof a !== 'object' || typeof a.id !== 'string' || !['erasing', 'erased'].includes(a.status) || typeof a.sessionId !== 'string')) return { ok: false, exists: true, actions: [], error: '清除记录状态不符' }; return { ok: true, exists: true, actions: doc.actions } } catch { return { ok: false, exists: true, actions: [], error: '清除账损坏' } }
}
/**
 * R4-02 采集/导入/重建前的只读统一闸门：这个会话是否被清除账拦截。
 * 账本缺 → false；有效账本中同 sessionId 有 erasing/erased → true；
 * 账本读不了、损坏、格式异常 → true（fail closed）。options.erasureRoot 可显式指定账本根。
 */
export function isSessionErasureBlocked(dataRoot, sessionId, options = {}) {
  try {
    const root = options && options.erasureRoot ? options.erasureRoot : defaultErasureRoot(dataRoot)
    const led = readErasureLedger(root); if (!led.ok) return true; if (!led.exists) return false
    const blocking = led.actions.filter((a) => a.status === 'erasing' || a.status === 'erased')
    if (!blocking.length) return false
    const sid = String(sessionId ?? '')
    if (!sid) return true // 没给会话号：只要还有任何清除记录就保守拒绝
    return blocking.some((a) => a.sessionId === sid)
  } catch { return true }
}
function writeLedger(root, actions) { atomicWrite(erasureLedgerPath(root), JSON.stringify({ v: 1, updatedAt: new Date().toISOString(), actions }, null, 2) + '\n') }
function qident(s) { return '"' + String(s).replace(/"/g, '""') + '"' }
function columns(db, table) { return db.prepare('PRAGMA table_info(' + qident(table) + ')').all().map((r) => r.name) }
function tableExists(db, table) { return !!db.prepare("SELECT 1 AS x FROM sqlite_master WHERE type='table' AND name=?").get(table) }
function inspectEntry(dbPath, entryId) {
  if (!existsSync(dbPath)) return { ok: false, error: '帧库不存在' }
  const db = new DatabaseSync(dbPath, { readOnly: true }); try {
    if (!tableExists(db, 'entries')) return { ok: false, error: '帧库没有 entries' }
    const cols = columns(db, 'entries'); if (!cols.includes('entryId')) return { ok: false, error: '帧库没有条目编号列' }
    const row = db.prepare('SELECT '+cols.map(qident).join(',')+' FROM entries WHERE entryId = ? LIMIT 1').get(entryId)
    if (!row) return { ok: false, error: '找不到这个条目' }; return { ok: true, sessionId: String(row.sessionId || ''), frameId: String(row.frameId || ''), alreadyTombstoned: Number(row.tombstone || 0) !== 0, alreadyBlank: !row.text && !row.textNorm }
  } finally { db.close() }
}
export function previewErasure({ dataRoot, entryId, now = new Date() } = {}) {
  if (!dataRoot || !entryId) return { ok: false, error: '需要数据目录和条目编号' }
  const dbPath = join(resolve(dataRoot), 'frames.db'); const info = inspectEntry(dbPath, String(entryId)); if (!info.ok) return info
  let queryLog = null, usageSamples = null; const db = new DatabaseSync(dbPath, { readOnly: true }); try { if (tableExists(db, 'query_log')) queryLog = db.prepare('SELECT COUNT(*) AS n FROM query_log').get().n; if (tableExists(db, 'usage_samples')) usageSamples = db.prepare('SELECT COUNT(*) AS n FROM usage_samples').get().n } finally { db.close() }
  const coldExists = info.sessionId ? existsSync(join(resolve(dataRoot), 'cold', info.sessionId)) : false
  return { ok: true, preview: true, entryId: String(entryId), sessionId: info.sessionId, frameId: info.frameId, alreadyTombstoned: info.alreadyTombstoned, alreadyBlank: info.alreadyBlank, impact: { entryRow: 1, frameMetadata: info.frameId ? 1 : 0, sidecarAndRecallsForEntry: 'all related rows', sessionScopedLedgerRows: info.sessionId ? 'ingest_batches / collect_skips rows for this session (whole-session freeze; re-collect stays blocked by the erasure ledger)' : 0, coldSessionDirectory: coldExists ? 1 : 0, rawArchiveSessionVersions: info.sessionId ? 'all versions for session' : 0, duplicateRules: 'rules naming this entry are revoked', queryLogWholeTable: queryLog, usageSamplesWholeTable: usageSamples, backups: '旧备份不会被改写；凭清除账拒绝恢复复活，自然轮转到期' }, effective: false }
}
function wipeTableRows(db, table, entryId, sessionId) {
  if (!tableExists(db, table)) return 0; const cols = columns(db, table); const lower = cols.map((c) => c.toLowerCase()); const clauses = []; const args = []
  for (const key of ['entryId','entryid','entry_id','entry']) { const i = lower.indexOf(key.toLowerCase()); if (i >= 0 && !clauses.length) { clauses.push(qident(cols[i]) + ' = ?'); args.push(entryId); break } }
  if (!clauses.length && sessionId && lower.includes('sessionid')) { clauses.push(qident(cols[lower.indexOf('sessionid')]) + ' = ?'); args.push(sessionId) }
  if (!clauses.length) return 0; return Number(db.prepare('DELETE FROM ' + qident(table) + ' WHERE ' + clauses[0]).run(...args).changes || 0)
}
/** R4-01：v4 起 terms/trigrams.entry 是 entries.rowid 整型；其他表的 entryId 文本不动。 */
function wipeEntryTableRows(db, table, entryId, entryRowId, sessionId = '') {
  if (!tableExists(db, table)) return 0
  const info = db.prepare('PRAGMA table_info(' + qident(table) + ')').all(); const cols = info.map((r) => String(r.name)); const lower = cols.map((c) => c.toLowerCase())
  if ((table === 'terms' || table === 'trigrams') && lower.includes('entry')) {
    const i = lower.indexOf('entry'); const decl = String(info[i].type || '').toUpperCase()
    if (decl.includes('INT')) {
      const rid = Number(entryRowId); if (!Number.isInteger(rid) || rid <= 0) throw new Error('缺少 entries.rowid，拒绝按文本误删倒排索引：' + table)
      return Number(db.prepare('DELETE FROM ' + qident(table) + ' WHERE ' + qident(cols[i]) + ' = ?').run(rid).changes || 0)
    }
    return Number(db.prepare('DELETE FROM ' + qident(table) + ' WHERE ' + qident(cols[i]) + ' = ?').run(entryId).changes || 0)
  }
  return wipeTableRows(db, table, entryId, sessionId)
}
function wipeColumns(db, table, rowId, colsWanted) {
  if (!tableExists(db, table)) return 0; const cols = columns(db, table); const idKey = cols.find((c) => c.toLowerCase() === 'entryid') || cols.find((c) => c.toLowerCase() === 'frameid'); if (!idKey) return 0
  const wipe = cols.filter((c) => colsWanted.includes(c.toLowerCase())); if (!wipe.length) return 0; const sets = wipe.map((c) => qident(c) + ' = NULL').join(', '); return Number(db.prepare('UPDATE ' + qident(table) + ' SET ' + sets + ' WHERE ' + qident(idKey) + ' = ?').run(rowId).changes || 0)
}
const ERASE_LOCK = ERASURE_LEDGER_FILE + '.lock'
const waitMs = (ms) => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms)
function lockRecord(raw) {
  const text = String(raw || '').trim()
  try { const o = JSON.parse(text); const pid = Number(o && o.pid); if (Number.isInteger(pid) && pid > 0) return { pid, token: typeof o.token === 'string' ? o.token : null } } catch {}
  const pid = Number(text.split(/\s+/)[0]); return Number.isInteger(pid) && pid > 0 ? { pid, token: null } : null
}
function pidConfirmedDead(pid) { try { process.kill(pid, 0); return false } catch (e) { return e?.code === 'ESRCH' } }
/** R4-25：回收陈锁前拿一把短临界互斥，并在删前重读确认仍是同一只已死 pid 的锁。 */
function tryReclaimErasureLock(file) {
  const guard = file + '.reclaim'; let gfd
  try { gfd = openSync(guard, 'wx', 0o600) } catch (e) { if (e?.code === 'EEXIST') { try { const g = lockRecord(readFileSync(guard, 'utf8')); if (g && pidConfirmedDead(g.pid)) rmSync(guard, { force: true }) } catch {} } return false }
  try {
    writeFileSync(gfd, JSON.stringify({ pid: process.pid, token: randomUUID(), at: new Date().toISOString() })); fsyncSync(gfd)
    let raw; try { raw = readFileSync(file, 'utf8') } catch { return false }
    const owner = lockRecord(raw); if (!owner || !pidConfirmedDead(owner.pid)) return false
    let again; try { again = readFileSync(file, 'utf8') } catch { return false }
    if (again !== raw) return false
    rmSync(file, { force: true }); return true
  } catch { return false } finally { try { closeSync(gfd) } catch {} ; try { rmSync(guard, { force: true }) } catch {} }
}
export function acquireErasureLock(root, options = {}) {
  mkdirSync(root, { recursive: true }); const file = join(root, ERASE_LOCK)
  const waitLimit = Number.isFinite(options.timeoutMs) ? Math.max(1, Number(options.timeoutMs)) : 5000; const deadline = Date.now() + waitLimit
  for (;;) {
    const token = randomUUID()
    try {
      const fd = openSync(file, 'wx', 0o600)
      try { writeFileSync(fd, JSON.stringify({ v: 1, pid: process.pid, token, startedAt: new Date().toISOString() })); fsyncSync(fd) } finally { closeSync(fd) }
      return { file, token, pid: process.pid }
    } catch (e) {
      if (!['EEXIST', 'EPERM', 'EBUSY'].includes(e?.code)) throw e
      try { const raw = readFileSync(file, 'utf8'); const owner = lockRecord(raw); if (owner && pidConfirmedDead(owner.pid)) tryReclaimErasureLock(file) } catch {}
      if (Date.now() >= deadline) return null; waitMs(25)
    }
  }
}
export function releaseErasureLock(lock) {
  if (!lock || typeof lock !== 'object' || !lock.file || !lock.token) return false
  try { const owner = lockRecord(readFileSync(lock.file, 'utf8')); if (owner && owner.token === lock.token) { rmSync(lock.file, { force: true }); return true } } catch {}
  return false
}
function eraseEntryUnlocked({ dataRoot, entryId, erasureRoot = defaultErasureRoot(dataRoot), confirm = false, now = new Date(), invalidateRaw = null } = {}) {
  const preview = previewErasure({ dataRoot, entryId, now }); if (!preview.ok) return preview; if (!confirm) return preview
  const ledgerRoot = erasureRoot || defaultErasureRoot(dataRoot); const existing = readErasureLedger(ledgerRoot); if (!existing.ok) return { ok: false, error: existing.error }
  const done = existing.actions.find((a) => a.entryId === preview.entryId && a.status === 'erased')
  if (done) return { ok: true, preview: false, alreadyErased: true, actionId: done.id, entryId: preview.entryId, status: 'erased', steps: done.steps || {} }
  const actions = [...existing.actions]; let action = existing.actions.find((a) => a.entryId === preview.entryId && a.status === 'erasing')
  let id
  if (action) { id = action.id; action.updatedAt = nowIso(now); delete action.error; action.resumedAt = nowIso(now) }
  else { id = 'E-' + randomUUID(); action = { id, entryId: preview.entryId, sessionId: preview.sessionId, frameId: preview.frameId, sourceDb: join(resolve(dataRoot), 'frames.db'), createdAt: nowIso(now), updatedAt: nowIso(now), status: 'erasing' }; actions.push(action) }
  writeLedger(ledgerRoot, actions)
  const steps = {}; let entryRowId = null; const dbPath = join(resolve(dataRoot), 'frames.db'); const db = new DatabaseSync(dbPath);
  try {
    db.exec('PRAGMA busy_timeout = 5000'); db.exec('BEGIN IMMEDIATE')
    const ridRow = db.prepare('SELECT rowid AS rid FROM entries WHERE entryId = ? LIMIT 1').get(preview.entryId); entryRowId = ridRow ? Number(ridRow.rid) : null
    const entryCols = columns(db, 'entries'); const wipeEntry = ['text','textnorm','texthash','topic','title','summary','firstsentence','thinkingref','toolrefs','injections','tags','userid','mentioneduserids','msgid','clusterid','hasthinking','thinkingchars','thinkingts','quoteduserids','speaker','chars']; const sets = wipeEntry.filter((c) => entryCols.some((x) => x.toLowerCase() === c)).map((c) => qident(entryCols.find((x) => x.toLowerCase() === c)) + ' = NULL'); if (entryCols.includes('tombstone')) sets.push('"tombstone" = 1'); if (sets.length) db.prepare('UPDATE entries SET ' + sets.join(', ') + ' WHERE entryId = ?').run(preview.entryId)
    steps.entries = 1; let related = 0; for (const t of db.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%'").all()) { const name = String(t.name); if (name === 'entries' || name === 'frames') continue; if (name === 'recalls') { const rc = columns(db, name); if (rc.includes('refType') && rc.includes('refId')) related += Number(db.prepare("DELETE FROM recalls WHERE (refType='entry' AND refId=?) OR (refType='frame' AND refId=?)").run(preview.entryId, preview.frameId).changes || 0); continue } related += wipeEntryTableRows(db, name, preview.entryId, entryRowId) } const fSets = ['title','summary','firstsentence','topic','toolrefs','injections','tags','text','textnorm','content','preview','snippet','clusterid','hash']; let frames = 0; if (preview.frameId && tableExists(db, 'frames')) { const fc = columns(db, 'frames'); const hit = fSets.filter((c) => fc.some((x) => x.toLowerCase() === c)); if (hit.length) frames = Number(db.prepare('UPDATE frames SET ' + hit.map((c) => qident(fc.find((x) => x.toLowerCase() === c)) + ' = NULL').join(', ') + ' WHERE frameId = ?').run(preview.frameId).changes || 0) }
    let queryCleared = 0, usageCleared = 0; if (tableExists(db, 'query_log')) queryCleared = Number(db.prepare('DELETE FROM query_log').run().changes || 0); if (tableExists(db, 'usage_samples')) usageCleared = Number(db.prepare('DELETE FROM usage_samples').run().changes || 0)
    db.exec('COMMIT'); steps.relatedRows = related; steps.frames = frames; steps.queryLogCleared = queryCleared; steps.usageSamplesCleared = usageCleared; steps.entryRowId = entryRowId
  } catch (error) { try { db.exec('ROLLBACK') } catch {} ; try { db.close() } catch {} ; action.updatedAt = nowIso(now); action.error = 'frames清除失败，需排查后重试'; writeLedger(ledgerRoot, actions); return { ok: false, error: action.error, actionId: id } } db.close()
  try { const idxPath = join(resolve(dataRoot), 'index.db'); if (existsSync(idxPath)) { const ix = new DatabaseSync(idxPath); let n = 0; try { ix.exec('BEGIN IMMEDIATE'); for (const t of ix.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%'").all()) n += wipeEntryTableRows(ix, String(t.name), preview.entryId, entryRowId); ix.exec('COMMIT') } catch (error) { try { ix.exec('ROLLBACK') } catch {} ; throw new Error('索引库清除失败：' + String(error && error.message || error).slice(0, 120)) } finally { ix.close() } steps.indexRows = n } } catch (error) { action.error = error.message; action.updatedAt = nowIso(now); writeLedger(ledgerRoot, actions); return { ok: false, error: error.message, actionId: id } }
  try { if (preview.sessionId) { const cold = resolve(dataRoot, 'cold'); const dir = resolve(cold, preview.sessionId); if (dir.startsWith(cold + sep)) { rmSync(dir, { recursive: true, force: true }); steps.coldSessionRemoved = true } } } catch { steps.coldSessionRemoved = false }
  // 失效器由调用方显式注入（归藏提供）；缺失或异常时按失败处理，清除账停在 erasing，恢复仍被拦截。
  try {
    if (typeof invalidateRaw !== 'function') steps.rawArchive = { ok: false }
    else {
      const rawResult = invalidateRaw({ root: resolve(dataRoot), sessionId: preview.sessionId, reason: 'erasure', now })
      steps.rawArchive = rawResult && typeof rawResult === 'object' && rawResult.ok === true ? rawResult : { ...(rawResult && typeof rawResult === 'object' ? rawResult : {}), ok: false }
    }
  } catch { steps.rawArchive = { ok: false } }
  try {
    const dupOut = purgeEntryFromDuplicateLedger(duplicateActionsFile(resolve(dataRoot)), preview.entryId)
    steps.duplicateRulesRemoved = dupOut.duplicateRulesRemoved
    steps.duplicateRulesCleared = true
    steps.duplicateBackupsRemoved = dupOut.duplicateBackupsRemoved
    steps.duplicateBackupsKept = dupOut.duplicateBackupsKept
    steps.duplicateBackupsUnverified = dupOut.duplicateBackupsUnverified
  } catch (error) {
    steps.duplicateRulesCleared = false
    steps.duplicateRulesRemoved = 0
    steps.duplicateBackupsRemoved = 0
    steps.duplicateBackupsKept = 0
    steps.duplicateBackupsUnverified = 0
    steps.duplicateRulesError = String(error && error.message || error).slice(0, 200)
  }
  const incomplete = steps.duplicateRulesCleared === false || steps.rawArchive?.ok === false || steps.coldSessionRemoved === false;
  action.status = incomplete ? 'erasing' : 'erased'; action.updatedAt = nowIso(now); action.steps = steps; if (incomplete) action.error = '部分层需重试；清除账仍拦截恢复'; writeLedger(ledgerRoot, actions); return { ok: !incomplete, preview: false, actionId: id, entryId: preview.entryId, status: action.status, steps, ...(incomplete ? { error: '部分层需重试；清除账仍拦截恢复' } : {}), notice: '已按清除账清理本地相关层；重复治理账本中涉及该条的动作和旧账本备份已移除，其他条目的备份保留；外部旧库备份不会被改写，正式恢复/演练须先被清除账拦截；未改宿主源。' }
}
export function restoreBlockReason(erasureRoot) { const led = readErasureLedger(erasureRoot); if (!led.ok) return '清除账损坏，保守拒绝恢复'; const blocked = led.actions.filter((a) => a.status === 'erased' || a.status === 'erasing'); return blocked.length ? '存在彻底清除记录，拒绝用旧备份恢复以免复活；仅可离线审计' : '' }
export function eraseEntry(options = {}) {
  if (options.confirm !== true) return previewErasure({ dataRoot: options.dataRoot, entryId: options.entryId, now: options.now })
  const ledgerRoot = options.erasureRoot || defaultErasureRoot(options.dataRoot); let lock
  try { lock = acquireErasureLock(ledgerRoot, { timeoutMs: options.lockTimeoutMs }) } catch (e) { return { ok: false, error: '取不到清除账锁：' + String(e?.code || '未知错误') } }
  if (!lock) return { ok: false, error: '清除账正被占用，请稍后重试；本次未改任何层。' }
  try { return eraseEntryUnlocked({ ...options, erasureRoot: ledgerRoot }) } finally { try { releaseErasureLock(lock) } catch {} }
}
