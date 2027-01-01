/**
 * Query-log policy: independent switch, activation watermark, expiry/clear controls.
 * Only touches query_log. usage_samples/recalls are intentionally separate.
 */
import { logQuery } from './log.js'

export const QUERY_LOG_POLICY_VERSION = 'query-log/v1'
export const QUERY_LOG_ACTIVATION_META_KEY = 'logging.queryLogStartedAt'
const QUERY_LOG_SCOPES = Object.freeze(['expired', 'all'])
export const DAY_MS = 24 * 60 * 60 * 1000

function normalizeRetentionDays(value) {
  const n = Number(value ?? 30)
  if (!Number.isFinite(n)) return 30
  return Math.max(1, Math.min(3650, Math.trunc(n)))
}

function normalizeScope(value) {
  const scope = String(value ?? 'expired').trim().toLowerCase()
  if (!QUERY_LOG_SCOPES.includes(scope)) throw new Error('scope 只收 expired 或 all。')
  return scope
}

function normalizeNow(value) {
  const n = Number(value ?? Date.now())
  if (!Number.isFinite(n) || n <= 0) throw new Error('now 必须是正的毫秒时间。')
  return Math.trunc(n)
}

function hasMeta(db) {
  try { return Boolean(db.prepare("SELECT 1 AS ok FROM sqlite_master WHERE type='table' AND name='meta'").get()) } catch { return false }
}

function readActivation(db) {
  if (!hasMeta(db)) return null
  const row = db.prepare('SELECT value FROM meta WHERE key = ?').get(QUERY_LOG_ACTIVATION_META_KEY)
  const n = Number(row?.value)
  return Number.isFinite(n) && n > 0 ? Math.trunc(n) : null
}

/** Persist the first activation time once; never moves it forward. */
export function ensureQueryLogActivation(db, now = Date.now()) {
  const at = normalizeNow(now)
  const old = readActivation(db)
  if (old !== null) return old
  db.prepare('CREATE TABLE IF NOT EXISTS meta (key TEXT PRIMARY KEY, value TEXT)').run()
  db.prepare('INSERT OR IGNORE INTO meta(key, value) VALUES(?, ?)').run(QUERY_LOG_ACTIVATION_META_KEY, String(at))
  return readActivation(db) ?? at
}

/** Application tool path: default off, so no row is written at all unless explicitly enabled. */
export function logQueryIfEnabled(db, cfg, entry, now = Date.now()) {
  if (cfg?.logging?.queryLogEnabled !== true) return false
  try { ensureQueryLogActivation(db, now) } catch { /* logging remains non-critical */ }
  // Retention is enforced automatically for rows written under this policy; pre-activation rows stay untouched.
  try { clearQueryLog(db, { scope: 'expired', now, retentionDays: cfg?.logging?.queryLogRetentionDays ?? 30, confirm: true }) } catch { /* logging must not break the tool call */ }
  return logQuery(db, entry)
}

/** Count-only inspection; never returns query text, note, ids or session fields. */
export function inspectQueryLogPolicy(db, options = {}) {
  const now = normalizeNow(options.now)
  const scope = normalizeScope(options.scope)
  const retentionDays = normalizeRetentionDays(options.retentionDays)
  const cutoffAt = now - retentionDays * DAY_MS
  const activationAt = readActivation(db)
  const totalRows = Number(db.prepare('SELECT COUNT(*) AS c FROM query_log').get()?.c ?? 0)
  const beforeActivationRows = Number(db.prepare('SELECT COUNT(*) AS c FROM query_log WHERE at IS NULL OR at < ?').get(activationAt ?? 0)?.c ?? 0)
  let eligibleRows = totalRows
  if (scope === 'expired') {
    eligibleRows = activationAt === null ? 0 : Number(db.prepare('SELECT COUNT(*) AS c FROM query_log WHERE at IS NOT NULL AND at >= ? AND at < ?').get(activationAt, cutoffAt)?.c ?? 0)
  }
  return {
    ok: true, policyVersion: QUERY_LOG_POLICY_VERSION, scope, now, retentionDays, cutoffAt, activationAt,
    readOnly: true, totalRows, beforeActivationRows, eligibleRows,
  }
}

/** Deletes only from query_log after explicit confirmation. Does not touch meta/usage/recalls. */
export function clearQueryLog(db, options = {}) {
  const preview = inspectQueryLogPolicy(db, options)
  const confirm = options.confirm === true
  const snapshot = { ...preview, readOnly: !confirm, confirm }
  if (!confirm) return { ...snapshot, changed: false, deletedRows: 0 }
  if (preview.scope === 'all') {
    if (preview.totalRows === 0) return { ...snapshot, changed: false, deletedRows: 0, note: '没有查询日志可清。' }
    db.exec('BEGIN IMMEDIATE')
    let deleted = 0
    try {
      deleted = Number(db.prepare('DELETE FROM query_log').run()?.changes ?? 0)
      db.exec('COMMIT')
    } catch (e) { try { db.exec('ROLLBACK') } catch {} throw e }
    return { ...snapshot, changed: deleted > 0, deletedRows: deleted }
  }
  if (preview.eligibleRows === 0) return { ...snapshot, changed: false, deletedRows: 0, note: '没有到期的策略生效后查询日志。' }
  db.exec('BEGIN IMMEDIATE')
  let deleted = 0
  try {
    deleted = Number(db.prepare('DELETE FROM query_log WHERE at IS NOT NULL AND at >= ? AND at < ?').run(preview.activationAt, preview.cutoffAt)?.changes ?? 0)
    db.exec('COMMIT')
  } catch (e) { try { db.exec('ROLLBACK') } catch {} throw e }
  return { ...snapshot, changed: deleted > 0, deletedRows: deleted }
}
