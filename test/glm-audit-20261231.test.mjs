import '../support/hub-store.mjs'
/**
 * glm-audit-20261231.test.mjs —— 2026-12-31 只读审核（GLM 5.4）回归。
 *
 * 覆盖：
 *   - 审核问题 2：gc 的 deleteEntries / tombstoneEntry 触发自愈重建时，必须沿用调用方的 features / custom.stopSingle，
 *     否则增量索引与重建索引口径不一致（单字停用词在重建后又回到 terms 表）；
 *   - 审核问题 C：invalidateRawForSession 删不掉 blob 不再算完全成功（ok:false + blobsPending），
 *     下次调用（含同会话续清）补删上次留下的孤儿 blob；
 *   - 审核问题 D：erase-entry preview 的 impact 明说「会话级账本行按会话整体冻结」的口径。
 */

import { test, before, after } from 'node:test'
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { closeSync, existsSync, mkdirSync, mkdtempSync, openSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { openDb } from '../lib/store/raw/db/db.js'
import { ALL_FEATURES_ON } from '../lib/store/config.js'
import { parseSession } from '../lib/store/hinge/process/parse.js'
import { ingestSession } from '../lib/store/hinge/index.js'
import { deleteEntries } from '../lib/store/hinge/gc.js'
import { indexGate } from '../lib/store/hinge/derive/index-gate.js'
import { captureRawSource, rawArchivePaths, invalidateRawForSession } from '../lib/store/raw-archive.js'
import { previewErasure } from '../lib/governance/erasure-ledger.js'

let tmp
let seq = 0

before(() => {
  tmp = mkdtempSync(join(tmpdir(), 'xinhai-glm-audit-'))
})

after(() => {
  try {
    rmSync(tmp, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 })
  } catch {
    /* Windows 上残留连接会晚一步释放；临时目录清不掉不影响测试结论 */
  }
})

const TS = 1733452800000
const line = (obj) => JSON.stringify(obj)
const dirOf = (name) => {
  const dir = join(tmp, `${++seq}-${name}`)
  mkdirSync(dir, { recursive: true })
  return dir
}

function buildSession(id, userText, assistantText, cwd = 'C:/x', ts = TS) {
  const lines = [
    line({ type: 'session', id, createdAt: ts, cwd, agentPreset: 'desktop', data: {} }),
    line({ type: 'turn/start', seq: 1, time: ts, data: { turn: 1 } }),
    line({ type: 'user/message', seq: 2, time: ts + 1000, data: { source: { kind: 'user' }, content: [{ type: 'text', text: userText }] } }),
    line({ type: 'assistant/message', seq: 4, time: ts + 2000, data: { turn: 1, message: { content: [{ type: 'text', text: assistantText }] } } }),
  ]
  return parseSession(lines.join('\n'), { id })
}

/** 开一个临时库；返回 { db, dir, dbPath }，dir 即 erase-entry 口径的数据根（frames.db 所在目录）。 */
function openFresh(name) {
  const dir = dirOf(name)
  const dbPath = join(dir, 'frames.db')
  return { dir, dbPath, db: openDb(dbPath).db }
}

/** 把 source.rev 拨快一格：模拟「原文已提交、索引段没落」的写序中断，下一次 gc 自愈会走重建。 */
function makeIndexStale(dbPath) {
  const raw = new DatabaseSync(dbPath)
  raw.exec(`UPDATE meta SET value = CAST(value AS INTEGER) + 1 WHERE key = 'source.rev'`)
  raw.close()
}

const countTerm = (db, term) => Object.values(db.prepare(`SELECT COUNT(*) AS n FROM terms WHERE term = ?`).get(term))[0]

test('审核问题 2：gc 自愈重建沿用调用方 features / custom.stopSingle，单字停用词不会在重建后复活', () => {
  const { db, dbPath } = openFresh('gc-heal')
  const custom = { stopSingle: ['鹤'] }
  const sid = 'glm-audit-gc-heal'
  const sidKeep = 'glm-audit-gc-keep'
  ingestSession(db, buildSession(sid, '鹤唳一声惊起满滩鸥鹭', '华亭的鹤唳，后来再也没人听过。'), {}, { features: ALL_FEATURES_ON, custom })
  ingestSession(db, buildSession(sidKeep, '鹤影掠过湖面', '湖面只剩涟漪。'), {}, { features: ALL_FEATURES_ON, custom })
  assert.equal(countTerm(db, '鹤'), 0, '增量索引按 custom.stopSingle 丢掉单字「鹤」')

  makeIndexStale(dbPath)
  assert.equal(indexGate(db).code, 'index-stale', '拨快 source.rev 后应判 index-stale')

  // 只删 sid；sidKeep 的原文仍含「鹤」，重建时若丢了 custom.stopSingle 它就会回到 terms 表。
  deleteEntries(db, [sid], { features: ALL_FEATURES_ON, custom })
  assert.equal(indexGate(db).ok, true, '删除后自愈重建完成，闸门恢复 ok')
  assert.equal(countTerm(db, '鹤'), 0, '自愈重建必须沿用 custom.stopSingle：单字「鹤」不得复活')

  // 对照：不传 options 的调用方（旧口径）重建时按默认规则——这正是修法要堵的差异，用对照组把它钉住。
  makeIndexStale(dbPath)
  // 删一个不存在的会话也会走自愈重建（gc 的口径），用这次重建观察默认规则下的 terms 表。
  deleteEntries(db, ['glm-audit-no-such-session'])
  assert.equal(indexGate(db).ok, true)
  assert.ok(countTerm(db, '鹤') > 0, '不传 custom 的重建按默认规则会收下「鹤」（对照组：证明两种口径确实不同）')
})

test('审核问题 C：blob 删不掉 → ok:false + blobsPending；同会话续清时补删上次留下的孤儿', async () => {
  const root = dirOf('raw-invalidate')
  const source = join(root, 'source.jsonl')
  writeFileSync(source, line({ type: 'session', id: 'glm-audit-raw' }) + '\n')
  const captured = captureRawSource({ root, sourcePath: source, sessionId: 'glm-audit-raw' })
  assert.equal(captured.ok, true)
  const paths = rawArchivePaths(root)
  const sha = captured.record.sha256
  const blob = join(paths.blobs, sha.slice(0, 2), sha + '.zst')
  assert.ok(existsSync(blob), '留档 blob 已落盘')

  // 先把 blob 内容读出来，后面要「假装上次没删掉」。
  const bytes = readFileSync(blob)

  // 第一次失效：Windows 上用子进程独占句柄挡住 unlink。
  let holder = null
  if (process.platform === 'win32') {
    holder = spawn('powershell', ['-NoProfile', '-Command', `$f=[IO.File]::Open('${blob.replace(/'/g, "''")}','Open','Read','None'); Start-Sleep -Seconds 20; $f.Close()`], { stdio: 'ignore' })
    // 等子进程真的拿到句柄：试着以独占方式打开，成功说明它还没来。
    for (let i = 0; i < 50; i++) {
      await new Promise((r) => setTimeout(r, 100))
      try {
        closeSync(openSync(blob, 'r+'))
      } catch { break }
    }
  }
  const first = invalidateRawForSession({ root, sessionId: 'glm-audit-raw' })
  if (holder) {
    const exited = new Promise((r) => holder.once('exit', r))
    holder.kill()
    await exited
  }
  if (process.platform === 'win32' && first.ok === true) {
    // 子进程没抢到句柄（调度问题）：本条只验证不崩，下面的孤儿补删路径由 second 覆盖。
    assert.deepEqual(first.blobsPending, [])
  } else {
    assert.equal(first.ok, false, 'blob 仍在时不得报完全成功')
    assert.deepEqual(first.blobsPending, [sha])
    assert.equal(existsSync(blob), true, '被挡住的 blob 不应被当作已删除')
  }

  // 崩溃 / 失败残留：意图已落盘、blob 仍在（这里直接把字节放回去模拟）。
  mkdirSync(join(paths.blobs, sha.slice(0, 2)), { recursive: true })
  writeFileSync(blob, bytes)
  const second = invalidateRawForSession({ root, sessionId: 'glm-audit-raw' })
  assert.equal(second.ok, true, '续清应补删孤儿 blob')
  assert.equal(existsSync(blob), false, '孤儿 blob 已删除')
  assert.ok(second.blobsDeleted >= 1)
})

test('审核问题 D：erase-entry preview 明说会话级账本行按会话整体冻结', () => {
  const { db, dir: dataRoot } = openFresh('erasure-preview')
  const sid = 'glm-audit-erasure'
  ingestSession(db, buildSession(sid, 'hello', 'world'))
  const row = db.prepare(`SELECT entryId FROM entries WHERE sessionId = ? LIMIT 1`).get(sid)
  assert.ok(row, '应已入库')
  const preview = previewErasure({ dataRoot, entryId: row.entryId })
  assert.equal(preview.ok, true)
  assert.equal(preview.sessionId, sid)
  assert.ok(preview.impact.sessionScopedLedgerRows, 'impact 应带 sessionScopedLedgerRows 说明')
  assert.match(String(preview.impact.sessionScopedLedgerRows), /ingest_batches/)
})
