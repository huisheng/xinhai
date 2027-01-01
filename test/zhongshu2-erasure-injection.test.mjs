/** 中枢第二步：彻底清除的原始留档失效器必须显式注入；缺失/异常 fail-closed，成功后确实失效。 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, mkdirSync, writeFileSync, existsSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, dirname } from 'node:path'
import { spawnSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import { openDb } from '../lib/store/raw/db/db.js'
import { eraseEntry, defaultErasureRoot, readErasureLedger, restoreBlockReason, isSessionErasureBlocked } from '../lib/governance/erasure-ledger.js'
import { captureRawSource, invalidateRawForSession, listRawVersions, rawArchivePaths } from '../lib/store/index.js'

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..')
const TS = 1735689600000

function withTmp(prefix, fn) {
  const tmp = mkdtempSync(join(tmpdir(), prefix))
  try { return fn(tmp) } finally { try { rmSync(tmp, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }) } catch {} }
}

function fixture(tmp) {
  const dataRoot = join(tmp, 'xinhai'); mkdirSync(dataRoot, { recursive: true })
  const store = openDb(join(dataRoot, 'frames.db'))
  try {
    store.db.prepare('INSERT INTO entries (entryId,frameId,sessionId,seq,role,text,textNorm,textHash,tombstone,ts,createdAt) VALUES (?,?,?,?,?,?,?,?,?,?,?)')
      .run('s1:1', 'f1', 's1', 1, 'user', 'secret raw body', 'secret raw body', 'h-s1-1', 0, TS, TS)
  } finally { store.close() }
  const src = join(tmp, 'source.bin'); writeFileSync(src, 'RAW-SECRET-BYTES-STEP2')
  const cap = captureRawSource({ root: dataRoot, sourcePath: src, sessionId: 's1', now: new Date(TS) })
  assert.equal(cap.ok, true, JSON.stringify(cap))
  const sha = cap.record.sha256
  const blob = join(rawArchivePaths(dataRoot).blobs, sha.slice(0, 2), sha + '.zst')
  assert.equal(existsSync(blob), true, '夹具原始留档 blob 已落盘')
  return { dataRoot, sha, blob }
}

test('清除账注入失效器：缺失或抛错均 fail-closed（rawArchive.ok=false、停在 erasing、恢复被拦），显式注入后原始留档失效并可收口', () => {
  withTmp('xh-zs2-inject-', (tmp) => {
    const { dataRoot, blob } = fixture(tmp)
    const erasureRoot = defaultErasureRoot(dataRoot)

    const missing = eraseEntry({ dataRoot, entryId: 's1:1', confirm: true })
    assert.equal(missing.ok, false, '未注入失效器不得静默成功')
    assert.equal(missing.status, 'erasing')
    assert.deepEqual(missing.steps.rawArchive, { ok: false })
    assert.equal(missing.steps.entries, 1, '原有清除步骤仍执行并保留返回形状')
    assert.match(String(missing.error || ''), /部分层需重试/)
    assert.equal(existsSync(blob), true, '未注入时原始留档未被误报为已失效')
    assert.equal(listRawVersions({ root: dataRoot, retainDays: 0 }).versions.some((v) => v.sessionId === 's1'), true)
    let led = readErasureLedger(erasureRoot)
    assert.equal(led.ok, true); assert.equal(led.actions.length, 1); assert.equal(led.actions[0].status, 'erasing')
    assert.deepEqual(led.actions[0].steps.rawArchive, { ok: false })
    assert.match(restoreBlockReason(erasureRoot), /彻底清除记录/)
    assert.equal(isSessionErasureBlocked(dataRoot, 's1'), true, 'erasing 仍被统一闸门拦住')

    const thrown = eraseEntry({ dataRoot, entryId: 's1:1', confirm: true, invalidateRaw: () => { throw new Error('inject boom') } })
    assert.equal(thrown.ok, false)
    assert.equal(thrown.status, 'erasing')
    assert.deepEqual(thrown.steps.rawArchive, { ok: false })
    assert.equal(existsSync(blob), true, '失效器异常时未误报成功，原始留档尚在')
    led = readErasureLedger(erasureRoot)
    assert.equal(led.actions[0].status, 'erasing')
    assert.deepEqual(led.actions[0].steps.rawArchive, { ok: false })

    const retried = eraseEntry({ dataRoot, entryId: 's1:1', confirm: true, invalidateRaw: invalidateRawForSession })
    assert.equal(retried.ok, true, JSON.stringify(retried))
    assert.equal(retried.status, 'erased')
    assert.equal(retried.steps.rawArchive?.ok, true)
    assert.equal(retried.steps.rawArchive?.invalidated, 1)
    assert.equal(existsSync(blob), false, '注入的归藏失效器确已删除独占原始留档对象')
    assert.equal(listRawVersions({ root: dataRoot, retainDays: 0 }).versions.some((v) => v.sessionId === 's1'), false)
    led = readErasureLedger(erasureRoot)
    assert.equal(led.actions[0].status, 'erased')
    assert.equal(led.actions[0].steps.rawArchive.ok, true)
    assert.equal(isSessionErasureBlocked(dataRoot, 's1'), true, 'erased 后仍拦截恢复')
  })
})

test('CLI erase-entry confirm 显式注入归藏失效器：清除成功且原始留档确实失效', () => {
  withTmp('xh-zs2-cli-', (tmp) => {
    const { dataRoot, blob } = fixture(tmp)
    const r = spawnSync(process.execPath, [join(ROOT, 'scripts', 'erase-entry.mjs'), 'confirm', '--entry-id', 's1:1', '--root', dataRoot, '--confirm', '--json'], { cwd: ROOT, encoding: 'utf8' })
    assert.equal(r.status, 0, r.stderr + r.stdout)
    const out = JSON.parse(r.stdout)
    assert.equal(out.ok, true, JSON.stringify(out))
    assert.equal(out.status, 'erased')
    assert.equal(out.steps.rawArchive?.ok, true)
    assert.equal(out.steps.rawArchive?.invalidated, 1)
    assert.equal(existsSync(blob), false)
    assert.equal(listRawVersions({ root: dataRoot, retainDays: 0 }).versions.some((v) => v.sessionId === 's1'), false)
    const led = readErasureLedger(defaultErasureRoot(dataRoot))
    assert.equal(led.actions[0].status, 'erased')
  })
})
