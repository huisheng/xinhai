import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { DEFAULTS, resolveConfig } from '../lib/store/config.js'
import { QUERY_LOG_ACTIVATION_META_KEY, ensureQueryLogActivation, logQueryIfEnabled, inspectQueryLogPolicy, clearQueryLog, DAY_MS } from '../lib/store/query-log-policy.js'
import { main } from '../scripts/query-log-maintenance.mjs'

function makeDb() {
  const dir = mkdtempSync(join(tmpdir(), 'xinhai-qlog-r3-'))
  const file = join(dir, 'frames.db')
  const db = new DatabaseSync(file)
  db.exec('CREATE TABLE query_log(id INTEGER PRIMARY KEY AUTOINCREMENT, at INTEGER, query TEXT, action TEXT, hitCount INTEGER, latencyMs INTEGER, note TEXT, sessionId TEXT, side TEXT, topIds TEXT, decision TEXT)')
  db.exec('CREATE TABLE meta(key TEXT PRIMARY KEY, value TEXT)')
  db.exec('CREATE TABLE usage_samples(id INTEGER PRIMARY KEY, terms TEXT)')
  db.exec('CREATE TABLE recalls(id INTEGER PRIMARY KEY, entryId TEXT)')
  db.prepare('INSERT INTO usage_samples(id,terms) VALUES(1,?)').run('SECRET_TERM')
  db.prepare('INSERT INTO recalls(id,entryId) VALUES(1,?)').run('e1')
  return { db, file, dir }
}
function row(db, at, query='SECRET_QUERY') { db.prepare('INSERT INTO query_log(at,query,action,hitCount,latencyMs,note,sessionId,side,topIds) VALUES(?, ?, ?, 1, 2, ?, ?, ?, ?)').run(at, query, 'find', 'SECRET_NOTE', 'SECRET_SESSION', 'owner', 'e1') }

test('logging defaults: off and 30 days; retention clamped without affecting feature table', () => {
  assert.deepEqual(resolveConfig().logging, { queryLogEnabled: false, queryLogRetentionDays: 30 })
  assert.equal(DEFAULTS.logging.queryLogEnabled, false)
  assert.equal(resolveConfig({ logging: { queryLogEnabled: 'true', queryLogRetentionDays: 0 } }).logging.queryLogRetentionDays, 1)
  assert.equal(resolveConfig({ logging: { queryLogEnabled: true, queryLogRetentionDays: 9999 } }).logging.queryLogRetentionDays, 3650)
  assert.equal(resolveConfig({ features: { recallHintEnabled: true } }).features.recallHintEnabled, true)
})

test('disabled writes nothing; enabled activation watermark is permanent; low-level logQuery unchanged', () => {
  const { db } = makeDb()
  try {
    assert.equal(logQueryIfEnabled(db, { logging: { queryLogEnabled: false } }, { query: 'SECRET_QUERY', action: 'find' }), false)
    assert.equal(db.prepare('SELECT COUNT(*) c FROM query_log').get().c, 0)
    const first = ensureQueryLogActivation(db, 1000)
    assert.equal(first, 1000); assert.equal(ensureQueryLogActivation(db, 99999), 1000)
    assert.equal(db.prepare('SELECT value FROM meta WHERE key=?').get(QUERY_LOG_ACTIVATION_META_KEY).value, '1000')
    assert.equal(logQueryIfEnabled(db, { logging: { queryLogEnabled: true } }, { query: 'SECRET_QUERY', action: 'find', hitCount: 1 }, 5000), true)
    const r = db.prepare('SELECT at,query FROM query_log').get(); assert.ok(Number.isFinite(r.at)); assert.equal(r.query, 'SECRET_QUERY')
  } finally { db.close() }
})

test('expiry preview is read-only and count-only; confirm clears only eligible post-activation rows', () => {
  const { db } = makeDb()
  try {
    row(db, 1000, 'OLD_SECRET')
    const activated = 10 * DAY_MS
    db.prepare('INSERT INTO meta(key,value) VALUES(?,?)').run(QUERY_LOG_ACTIVATION_META_KEY, String(activated))
    row(db, activated + 1, 'EARLY_SECRET'); row(db, activated + 2, 'EARLY_SECRET_2'); row(db, 50 * DAY_MS, 'NEW_SECRET')
    const now = 60 * DAY_MS
    const pre = inspectQueryLogPolicy(db, { now, retentionDays: 30 })
    assert.equal(pre.eligibleRows, 2); assert.equal(pre.beforeActivationRows, 1); assert.equal(pre.totalRows, 4)
    const pj = JSON.stringify(pre); for (const bad of ['OLD_SECRET','EARLY_SECRET','NEW_SECRET','SECRET_SESSION','SECRET_NOTE']) assert.equal(pj.includes(bad), false)
    assert.equal(db.prepare('SELECT COUNT(*) c FROM query_log').get().c, 4)
    const noConfirm = clearQueryLog(db, { now, retentionDays: 30 }); assert.equal(noConfirm.changed, false); assert.equal(db.prepare('SELECT COUNT(*) c FROM query_log').get().c, 4)
    const done = clearQueryLog(db, { now, retentionDays: 30, confirm: true })
    assert.equal(done.deletedRows, 2); assert.equal(done.changed, true)
    assert.deepEqual(db.prepare('SELECT query FROM query_log ORDER BY at').all().map(r => r.query), ['OLD_SECRET','NEW_SECRET'])
    assert.equal(db.prepare('SELECT COUNT(*) c FROM usage_samples').get().c, 1); assert.equal(db.prepare('SELECT COUNT(*) c FROM recalls').get().c, 1)
    assert.equal(db.prepare('SELECT value FROM meta WHERE key=?').get(QUERY_LOG_ACTIVATION_META_KEY).value, String(activated))
  } finally { db.close() }
})

test('manual all-scope requires confirm and clears only query_log; CLI preview/confirm and no-confirm guard', () => {
  const { db, file } = makeDb()
  try {
    row(db, 1000, 'LEGACY_SECRET'); row(db, 99999999, 'NEW_SECRET')
    const p = inspectQueryLogPolicy(db, { scope: 'all' }); assert.equal(p.eligibleRows, 2)
    const nc = clearQueryLog(db, { scope: 'all' }); assert.equal(nc.changed, false); assert.equal(db.prepare('SELECT COUNT(*) c FROM query_log').get().c, 2)
  } finally { db.close() }
  let out = '', err = ''; const io = { stdout: { write(s) { out += s } }, stderr: { write(s) { err += s } } }
  assert.equal(main(['prune', '--db', file, '--confirm'], io), 0); // no activation marker: nothing eligible
  assert.equal(main(['preview', '--scope', 'all', '--db', file, '--json'], io), 0)
  assert.equal(out.includes('LEGACY_SECRET'), false); assert.equal(out.includes('SECRET_SESSION'), false)
  assert.equal(main(['prune', '--scope', 'all', '--db', file], io), 1); assert.ok(err.includes('--confirm'))
  assert.equal(main(['prune', '--scope', 'all', '--db', file, '--confirm', '--json'], io), 0)
  const check = new DatabaseSync(file); try { assert.equal(check.prepare('SELECT COUNT(*) c FROM query_log').get().c, 0); assert.equal(check.prepare('SELECT COUNT(*) c FROM usage_samples').get().c, 1); assert.equal(check.prepare('SELECT COUNT(*) c FROM recalls').get().c, 1) } finally { check.close() }
})

test('enabled logging automatically clears only expired post-activation rows before writing the next record; legacy rows stay', () => {
  const { db } = makeDb()
  try {
    const activation = Date.now() - 40 * DAY_MS
    ensureQueryLogActivation(db, activation)
    row(db, activation - 1000, 'LEGACY_SECRET')
    row(db, activation + 1, 'EXPIRED_POLICY_SECRET')
    row(db, 1, 'EXPIRED_PRE_ACTIVATION_SECRET')
    const ok = logQueryIfEnabled(db, { logging: { queryLogEnabled: true, queryLogRetentionDays: 30 } }, { query: 'NEW_ROW_SECRET', action: 'find' }, activation + 40 * DAY_MS)
    assert.equal(ok, true)
    const left = db.prepare('SELECT query FROM query_log ORDER BY id').all().map(r => r.query)
    assert.equal(left.includes('EXPIRED_POLICY_SECRET'), false)
    assert.equal(left.includes('EXPIRED_PRE_ACTIVATION_SECRET'), true)
    assert.equal(left.includes('LEGACY_SECRET'), true)
    assert.equal(left.includes('NEW_ROW_SECRET'), true)
    assert.equal(db.prepare('SELECT COUNT(*) c FROM usage_samples').get().c, 1)
    assert.equal(db.prepare('SELECT COUNT(*) c FROM recalls').get().c, 1)
  } finally { db.close() }
})
