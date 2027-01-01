/**
 * round2-collect-index.test.mjs —— 第二轮 F-06 / F-07 定向回归。
 *
 * F-06：单个会话子目录 readdir 失败必须留下 read-failed 留痕（不丢 message），其他会话继续。
 * F-07：rebuildIndex 只索引 committed 批；BEGIN IMMEDIATE 下 rows 与水位同一快照；
 *       嵌套事务不误回滚外层、失败回滚保留旧索引、无连接不假成功。
 */

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs'
import { readdir as readdirAsync } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { listSessionFiles } from '../lib/store/hinge/intake/collect.js'
import { openDb } from '../lib/store/raw/db/db.js'
import { rebuildIndex } from '../lib/store/hinge/derive/index-sync.js'
import { indexGate } from '../lib/store/hinge/derive/index-gate.js'
import { readIndexedThrough, sourceSnapshot } from '../lib/store/hinge/derive/watermark.js'

const TS = 1764200000000

function tempDir(prefix) {
  return mkdtempSync(join(tmpdir(), prefix))
}

function cleanup(dir) {
  try {
    rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 })
  } catch {
    /* Windows 上残留句柄可能晚一步释放；不影响断言结论 */
  }
}

function insertBatchEntry(db, { key, status = 'committed', text, tombstone = 0 }) {
  const batchId = `batch-${key}`
  const sessionId = `session-${key}`
  const frameId = `frame-${key}`
  const entryId = `entry-${key}`
  db.prepare(
    `INSERT INTO ingest_batches (batchId, sessionId, status, reason, createdAt, updatedAt)
     VALUES (?, ?, ?, ?, ?, ?)`,
  ).run(batchId, sessionId, status, 'round2-fixture', TS, TS)
  const frame = {
    frameId, sessionId, seq: 1, ts: TS, date: '2025-11-27', time: '00:00:00', cwd: 'C:/round2',
    scene: 'private', title: text, firstSentence: text, topic: text, messageCount: 1,
    lengthBucket: 's', partial: 0, hash: `frame-hash-${key}`, toolRefs: '[]', injections: '[]',
    batchId, createdAt: TS,
  }
  const frameCols = Object.keys(frame)
  db.prepare(`INSERT INTO frames (${frameCols.join(', ')}) VALUES (${frameCols.map(() => '?').join(', ')})`)
    .run(...frameCols.map((col) => frame[col]))
  const entry = {
    entryId, frameId, sessionId, seq: 2, role: 'user', speaker: 'round2', identity: 'owner',
    sourceKind: 'user', channel: null, text, textNorm: text, tags: '{}', topic: text,
    date: '2025-11-27', ts: TS, chars: text.length, hasThinking: 0, thinkingChars: 0,
    toolRefs: '[]', injections: '[]', mentionedUserIds: '[]', quotedUserIds: '[]', msgId: null,
    tombstone, textHash: `entry-hash-${key}`, createdAt: TS,
  }
  const entryCols = Object.keys(entry)
  const info = db.prepare(`INSERT INTO entries (${entryCols.join(', ')}) VALUES (${entryCols.map(() => '?').join(', ')})`)
    .run(...entryCols.map((col) => entry[col]))
  return { batchId, sessionId, frameId, entryId, rowid: Number(info.lastInsertRowid) }
}

function termsForSession(db, sessionId) {
  return Number(db.prepare(
    `SELECT COUNT(*) AS c FROM ix.terms t JOIN entries e ON e.rowid = t.entry WHERE e.sessionId = ?`,
  ).get(sessionId).c)
}

/** 另一连接尝试提交一个 committed 新批次并推进 source.rev；锁住则返回 ok:false。 */
function tryCommitNewBatch(db, spec) {
  try {
    db.exec('BEGIN IMMEDIATE')
    insertBatchEntry(db, spec)
    const prev = Number(db.prepare("SELECT value FROM meta WHERE key = 'source.rev'").get()?.value ?? 0)
    db.prepare(
      "INSERT INTO meta (key, value) VALUES ('source.rev', ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value",
    ).run(String(prev + 1))
    db.exec('COMMIT')
    return { ok: true }
  } catch (error) {
    try {
      if (db.isTransaction) db.exec('ROLLBACK')
    } catch {
      /* 保留原始错误 */
    }
    return { ok: false, code: String(error?.code ?? ''), error: String(error?.message ?? error) }
  }
}

test('F-06 单会话目录 readdir 失败：记 read-failed 留痕且不泄露 message，其他会话继续', async () => {
  const home = tempDir('xinhai-r2-f06-')
  try {
    const cwd = join(home, 'sessions', 'workspace-alpha')
    const goodA = join(cwd, 'session-good-a')
    const bad = join(cwd, 'session-bad')
    const busy = join(cwd, 'session-busy')
    const goodB = join(cwd, 'session-good-b')
    for (const dir of [goodA, bad, busy, goodB]) {
      mkdirSync(dir, { recursive: true })
      writeFileSync(join(dir, 'session.v4.jsonl.zstd'), 'fixture')
    }
    const denied = Object.assign(new Error(`EACCES: permission denied, scandir '${bad}'`), { code: 'EACCES' })
    const secretMsg = 'EBUSY: resource busy or locked, scandir C:/Users/private-secret/sessions/session-busy'
    const busyError = Object.assign(new Error(secretMsg), { code: 'EBUSY' })
    const readdir = async (path, options) => {
      if (String(path) === bad) throw denied
      if (String(path) === busy) throw busyError
      return readdirAsync(path, options)
    }
    const skips = []
    const files = await listSessionFiles(home, { skips, readdir })
    assert.deepEqual(files.map((f) => f.id).sort(), ['session-good-a', 'session-good-b'], '坏目录不影响其他会话')
    assert.equal(files.length, 2)
    assert.equal(skips.length, 2, '两个失败会话都应留痕')
    const byId = Object.fromEntries(skips.map((s) => [s.id, s]))
    for (const [id, code] of [['session-bad', 'EACCES'], ['session-busy', 'EBUSY']]) {
      const skip = byId[id]
      assert.ok(skip, `${id} 应从 skips 消失`)
      assert.equal(skip.reason, 'read-failed')
      assert.equal(skip.error, code, '只记录错误码')
      assert.equal(skip.size, 0)
      assert.equal(skip.cwd, '')
      assert.equal(Object.hasOwn(skip, 'file'), false)
    }
    const serialized = JSON.stringify(skips)
    assert.ok(!serialized.includes('private-secret'), '不得带出错误 message 里的本机路径')
    assert.ok(!serialized.includes(denied.message), '不得带出原始错误 message')
    // 旧调用方式（未传 skips）仍返回正常的文件清单，不因失败目录中断。
    const noSkips = await listSessionFiles(home, { readdir })
    assert.deepEqual(noSkips.map((f) => f.id).sort(), ['session-good-a', 'session-good-b'])
  } finally {
    cleanup(home)
  }
})

test('F-07 重建只索引 committed 批；pending / failed 批不进倒排', () => {
  const dir = tempDir('xinhai-r2-f07-committed-')
  const store = openDb(join(dir, 'frames.db'))
  try {
    const db = store.db
    insertBatchEntry(db, { key: 'committed', status: 'committed', text: '琥珀色的星图坐标用于核对' })
    insertBatchEntry(db, { key: 'pending', status: 'pending', text: '待提交的青铜罗盘标记' })
    insertBatchEntry(db, { key: 'failed', status: 'failed', text: '失败批次的琉璃灯塔标记' })
    const rb = rebuildIndex(db, { note: 'round2-committed-only' })
    assert.equal(rb.ok, true)
    assert.equal(rb.entries, 1, '只应数 committed 批的 1 条')
    assert.ok(rb.terms > 0)
    assert.equal(termsForSession(db, 'session-committed') > 0, true)
    assert.equal(termsForSession(db, 'session-pending'), 0, 'pending 不应有倒排')
    assert.equal(termsForSession(db, 'session-failed'), 0, 'failed 不应有倒排')
    const indexed = db.prepare(
      `SELECT DISTINCT e.sessionId AS s FROM ix.terms t JOIN entries e ON e.rowid = t.entry ORDER BY e.sessionId`,
    ).all().map((r) => r.s)
    assert.deepEqual(indexed, ['session-committed'])
    assert.equal(indexGate(db).ok, true)
  } finally {
    store.close()
    cleanup(dir)
  }
})

test('F-07 重建持写锁取快照：交错提交不成功，不写假健康水位，提交后 gate 转 stale', () => {
  const dir = tempDir('xinhai-r2-f07-race-')
  const dbPath = join(dir, 'frames.db')
  const store = openDb(dbPath)
  const db = store.db
  let other = null
  try {
    insertBatchEntry(db, { key: 'base', status: 'committed', text: '起始的星图基线记录' })
    const base = rebuildIndex(db, { note: 'round2-race-baseline' })
    assert.equal(base.ok, true)
    assert.equal(base.entries, 1)
    assert.equal(indexGate(db).ok, true)

    other = new DatabaseSync(dbPath)
    other.exec('PRAGMA busy_timeout = 30')
    const spec = { key: 'interleaved', status: 'committed', text: '并发提交的靛蓝观测记录' }
    const originalPrepare = db.prepare
    let armed = true
    let injected = false
    let interleaved = null
    db.prepare = function patchedPrepare(sql) {
      const stmt = originalPrepare.call(this, sql)
      if (armed && typeof stmt.all === 'function'
        && /FROM entries e\b/i.test(sql) && /JOIN frames f/i.test(sql) && /ingest_batches/i.test(sql)) {
        const originalAll = stmt.all
        stmt.all = function patchedAll(...args) {
          const rows = originalAll.apply(this, args)
          if (armed && !injected) {
            injected = true
            armed = false
            // 在 rows 刚读完、派生写入/水位尚未发生时，让另一连接尝试提交并推进 source.rev。
            interleaved = tryCommitNewBatch(other, spec)
          }
          return rows
        }
      }
      return stmt
    }
    let rb
    try {
      rb = rebuildIndex(db, { note: 'round2-race-rebuild' })
    } finally {
      db.prepare = originalPrepare
    }
    assert.equal(injected, true, '交错点应被触发')
    assert.equal(interleaved?.ok, false, `重建持写锁时另一连接不应提交成功：${JSON.stringify(interleaved)}`)
    assert.match(String(interleaved?.error ?? ''), /locked|busy/i)
    assert.equal(rb.entries, 1)
    const wm = readIndexedThrough(db)
    const snap = sourceSnapshot(db)
    assert.equal(wm.rev, 0, '水位只能覆盖读 rows 时的快照 rev')
    assert.equal(wm.entries, 1)
    assert.equal(wm.maxRowid, snap.maxRowid)
    assert.equal(wm.rev, snap.rev)
    assert.equal(indexGate(db).ok, true)
    assert.equal(termsForSession(db, 'session-interleaved'), 0)

    // 重建释放锁后再提交：原文前进而索引/水位没跟上 → gate 必须转 stale，不能仍报健康。
    const retry = tryCommitNewBatch(other, spec)
    assert.equal(retry.ok, true, `释放锁后重试应可提交：${retry.error ?? ''}`)
    const gate = indexGate(db)
    assert.equal(gate.ok, false)
    assert.equal(gate.code, 'index-stale')
    const rb2 = rebuildIndex(db, { note: 'round2-race-after' })
    assert.equal(rb2.entries, 2)
    assert.equal(indexGate(db).ok, true)
    assert.ok(termsForSession(db, 'session-interleaved') > 0, '再次重建应收进新 committed 批')
  } finally {
    try { other?.close() } catch { /* ignore */ }
    store.close()
    cleanup(dir)
  }
})

test('F-07 嵌套事务不误回滚外层、失败回滚保留旧索引、无 DB 不假成功', () => {
  const dir = tempDir('xinhai-r2-f07-txn-')
  const store = openDb(join(dir, 'frames.db'))
  try {
    const db = store.db
    assert.throws(() => rebuildIndex(null), /索引重建失败：数据库连接不可用/)
    assert.throws(() => rebuildIndex({}), /索引重建失败：数据库连接不可用/)
    insertBatchEntry(db, { key: 'guard', status: 'committed', text: '事务边界的星图记录' })
    const base = rebuildIndex(db, { note: 'round2-txn-baseline' })
    assert.equal(base.ok, true)
    const termsBefore = Number(db.prepare('SELECT COUNT(*) AS c FROM ix.terms').get().c)
    assert.ok(termsBefore > 0)

    // 连接已在事务中：拒绝嵌套，isTransaction 必须仍为 true（外层事务未被我们的 ROLLBACK 结束）。
    db.exec('BEGIN IMMEDIATE')
    db.prepare("INSERT INTO meta (key, value) VALUES ('round2.nested', '1') ON CONFLICT(key) DO UPDATE SET value = excluded.value").run()
    assert.throws(() => rebuildIndex(db), /拒绝嵌套重建/)
    assert.equal(db.isTransaction, true, '外层事务应保持打开')
    db.exec('ROLLBACK')
    assert.equal(db.prepare("SELECT 1 AS x FROM meta WHERE key = 'round2.nested'").get(), undefined)

    // 旧版 node:sqlite 无 isTransaction 时：BEGIN 失败发生在 started=true 之前，同样不碰外层事务。
    const bare = { prepare: db.prepare.bind(db), exec: db.exec.bind(db) }
    db.exec('BEGIN IMMEDIATE')
    assert.throws(() => rebuildIndex(bare), /索引重建失败/)
    assert.equal(db.isTransaction, true, 'BEGIN 失败不应触发 ROLLBACK')
    db.exec('ROLLBACK')

    // 事务中途失败：旧倒排/水位应整体回滚，不能留下清空到一半的索引。
    db.exec("CREATE TRIGGER ix.round2_fail_terms BEFORE INSERT ON terms BEGIN SELECT RAISE(ABORT, 'round2 boom'); END")
    assert.throws(() => rebuildIndex(db), /索引重建失败：.*round2 boom/)
    assert.equal(db.isTransaction, false, '失败后不应遗留未结束事务')
    assert.equal(Number(db.prepare('SELECT COUNT(*) AS c FROM ix.terms').get().c), termsBefore, '旧倒排应完整回滚')
    assert.equal(indexGate(db).ok, true, '回滚后旧水位仍与原文一致')
  } finally {
    store.close()
    cleanup(dir)
  }
})
