/**
 * query_log 单测（T-140）：补三列、长查询放宽、老库降级、迁移幂等。
 */

import { test, before, after } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { openDb } from '../lib/store/raw/db/db.js'
import { ensureQueryLogCols } from '../lib/store/raw/db/schema.js'
import { logQuery, QUERY_MAX_CHARS, TOP_IDS_MAX } from '../lib/store/log.js'

let tmp
before(() => {
  tmp = mkdtempSync(join(tmpdir(), 'xinhai-qlog-'))
})
after(() => {
  rmSync(tmp, { recursive: true, force: true })
})

const colsOf = (db) => db.prepare('PRAGMA table_info(query_log)').all().map((r) => String(r.name))

test('新库建表即带三列', () => {
  const store = openDb(join(tmp, 'fresh.db'))
  const cols = colsOf(store.db)
  for (const c of ['sessionId', 'side', 'topIds']) assert.ok(cols.includes(c), `缺列 ${c}`)
  store.db.close()
})

test('logQuery 写入会话 / 侧别 / Top K，长查询不再截成半句', () => {
  const store = openDb(join(tmp, 'write.db'))
  const longQuery = '为'.repeat(600)
  const ok = logQuery(store.db, {
    query: longQuery,
    action: 'find',
    hitCount: 3,
    latencyMs: 12,
    note: 'n',
    sessionId: 'session-abc',
    side: 'guest',
    topIds: ['e1', 'e2', 'e3'],
  })
  assert.equal(ok, true)
  const row = store.db.prepare('SELECT * FROM query_log ORDER BY id DESC LIMIT 1').get()
  assert.equal(row.sessionId, 'session-abc')
  assert.equal(row.side, 'guest')
  assert.equal(row.topIds, 'e1,e2,e3')
  assert.equal(row.query.length, 600, '600 字应完整保留')
  store.db.close()
})

test('超长查询截到 QUERY_MAX_CHARS；topIds 截到上限', () => {
  const store = openDb(join(tmp, 'clip.db'))
  logQuery(store.db, {
    query: 'x'.repeat(QUERY_MAX_CHARS + 500),
    action: 'find',
    hitCount: 0,
    latencyMs: 1,
    topIds: Array.from({ length: TOP_IDS_MAX + 5 }, (_, i) => `e${i}`),
  })
  const row = store.db.prepare('SELECT * FROM query_log ORDER BY id DESC LIMIT 1').get()
  assert.equal(row.query.length, QUERY_MAX_CHARS)
  assert.equal(row.topIds.split(',').length, TOP_IDS_MAX)
  store.db.close()
})

test('老表（无三列）迁移幂等，且迁移前写入降级不丢日志', () => {
  const path = join(tmp, 'old.db')
  const db = new DatabaseSync(path)
  db.exec(`CREATE TABLE query_log (
    id INTEGER PRIMARY KEY AUTOINCREMENT, at INTEGER, query TEXT, action TEXT,
    hitCount INTEGER, latencyMs INTEGER, note TEXT
  )`)
  // 迁移前：写入走降级分支，日志仍落库（三列丢弃）
  assert.equal(logQuery(db, { query: 'q', action: 'find', hitCount: 1, latencyMs: 2, sessionId: 's', side: 'guest', topIds: ['a'] }), true)
  assert.equal(db.prepare('SELECT count(*) c FROM query_log').get().c, 1)

  const r1 = ensureQueryLogCols(db)
  assert.equal(r1.migrated, true)
  assert.deepEqual(r1.added.sort(), ['sessionId', 'side', 'topIds'])
  const r2 = ensureQueryLogCols(db)
  assert.equal(r2.migrated, false)
  assert.equal(r2.reason, 'already-has-columns')

  // 迁移后：三列可写，老行仍为空
  logQuery(db, { query: 'q2', action: 'find', hitCount: 1, latencyMs: 2, sessionId: 's2', side: 'owner', topIds: ['a', 'b'] })
  const rows = db.prepare('SELECT sessionId, side, topIds FROM query_log ORDER BY id').all()
  assert.equal(rows[0].sessionId, null)
  assert.equal(rows[1].sessionId, 's2')
  assert.equal(rows[1].side, 'owner')
  assert.equal(rows[1].topIds, 'a,b')
  db.close()
})
