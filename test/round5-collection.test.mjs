/** 第五轮 P0/P1：采集闸门 / 冷却恢复 / 回挂语义 / 对账留档 / 索引误隔离 / frameCount 回归。 */

import { test } from 'node:test'
import assert from 'node:assert/strict'
import {
  mkdtempSync, mkdirSync, writeFileSync, readFileSync, existsSync, rmSync, statSync,
  readdirSync, openSync, writeSync, closeSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createHash } from 'node:crypto'
import { zstdCompressSync, zstdDecompressSync } from 'node:zlib'
import { spawnSync } from 'node:child_process'
import { DatabaseSync } from 'node:sqlite'
import { resolvePaths, ALL_FEATURES_ON } from '../lib/store/config.js'
import { openDb } from '../lib/store/raw/db/db.js'
import { collectRun, importAll, writeSession } from '../lib/store/hinge/index.js'
import { planBatch } from '../lib/store/hinge/intake/plan.js'
import { defaultKnownIds } from '../lib/store/hinge/intake/known.js'
import { recordCollectFailure, MAX_FAILED_BATCHES_PER_SESSION } from '../lib/store/hinge/process/ingest.js'
import { parseSession } from '../lib/store/hinge/process/parse.js'
import { attachBridgeIds } from '../lib/store/hinge/intake/bridge-history.js'
import { describeColdFile, copyToCold } from '../lib/store/hinge/intake/collect.js'
import { reconcileOnStartup } from '../lib/store/hinge/reconcile.js'
import { listRawVersions, captureRawSource } from '../lib/store/raw-archive.js'
import { defaultErasureRoot, erasureLedgerPath } from '../lib/governance/erasure-ledger.js'
import { isSessionErasureBlocked } from '../lib/governance/index.js'

const TS = 1733452800000
const sha256 = (bytes) => createHash('sha256').update(bytes).digest('hex')

function baseCfg() {
  return { features: ALL_FEATURES_ON, collect: { scope: [] }, custom: {} }
}

function v4Text(id, text, cwd) {
  const body = text ?? (id + ' 原始留档测试')
  return [
    JSON.stringify({ type: 'session', id, createdAt: TS, cwd: cwd ?? '', agentPreset: 'desktop', data: {} }),
    JSON.stringify({ type: 'turn/start', seq: 1, time: TS, data: { turn: 1 } }),
    JSON.stringify({ type: 'user/message', seq: 2, time: TS + 1000, data: { source: { kind: 'user' }, content: [{ type: 'text', text: body }] } }),
    JSON.stringify({ type: 'assistant/message', seq: 4, time: TS + 2000, data: { turn: 1, message: { content: [{ type: 'text', text: '收到' }] } } }),
  ].join('\n')
}

function sourceFile(dshHome, id) {
  return join(dshHome, 'sessions', 'cwd-a', id, 'session.v4.jsonl.zstd')
}

function addSource(dshHome, fishRoot, id, text) {
  const dir = join(dshHome, 'sessions', 'cwd-a', id)
  mkdirSync(dir, { recursive: true })
  const file = sourceFile(dshHome, id)
  writeFileSync(file, zstdCompressSync(Buffer.from(v4Text(id, text, fishRoot))))
  return file
}

function appendSourceMessage(file, id) {
  const cur = zstdDecompressSync(readFileSync(file)).toString('utf8')
  const line = JSON.stringify({ type: 'user/message', seq: 6, time: TS + 3000, data: { source: { kind: 'user' }, content: [{ type: 'text', text: id + ' 新增发言 ' + Date.now() }] } })
  writeFileSync(file, zstdCompressSync(Buffer.from(cur + '\n' + line)))
}

function writeLedger(paths, actions) {
  const root = defaultErasureRoot(paths.root)
  mkdirSync(root, { recursive: true })
  writeFileSync(erasureLedgerPath(root), JSON.stringify({ v: 1, actions }))
}

function writeColdSession(coldDir, id, text) {
  const dir = join(coldDir, id)
  mkdirSync(dir, { recursive: true })
  const file = join(dir, 'session.v4.jsonl.zstd')
  writeFileSync(file, zstdCompressSync(Buffer.from(v4Text(id, text))))
  return file
}

function rawVersions(paths) {
  return listRawVersions({ root: paths.root, retainDays: 0 }).versions
}

test('R4-02 collectRun：erased / erasing 会话停采零写，新发言不复活；坏账 fail closed', async () => {
  const tmp = mkdtempSync(join(tmpdir(), 'xinhai-r5-erase-'))
  try {
    const fishRoot = join(tmp, 'fish')
    const dshHome = join(tmp, 'home')
    mkdirSync(fishRoot, { recursive: true })
    mkdirSync(dshHome, { recursive: true })
    const paths = resolvePaths({ fishRoot, dshHome, dataDir: join(tmp, 'data') })
    addSource(dshHome, fishRoot, 's-erased')
    addSource(dshHome, fishRoot, 's-erasing')
    addSource(dshHome, fishRoot, 's-ok')
    writeLedger(paths, [
      { id: 'e1', status: 'erased', sessionId: 's-erased' },
      { id: 'e2', status: 'erasing', sessionId: 's-erasing' },
    ])

    const s = openDb(paths.db)
    try {
      const cfg = baseCfg()
      const run = await collectRun({ db: s.db, paths, cfg, args: { batchSize: 5 }, yieldFn: async () => {}, isSessionErasureBlocked })
      assert.equal(run.ok, true)
      assert.equal(run.erasureSkipped, 2)
      assert.equal(run.okCount, 1)
      assert.deepEqual(run.files.map((f) => f.id), ['s-ok'])
      assert.deepEqual(run.errors, [])
      assert.deepEqual(
        s.db.prepare('SELECT DISTINCT sessionId FROM entries ORDER BY sessionId').all().map((r) => r.sessionId),
        ['s-ok'],
      )
      assert.deepEqual(rawVersions(paths).map((v) => v.sessionId), ['s-ok'])
      assert.equal(existsSync(join(paths.cold, 's-erased')), false)
      assert.equal(existsSync(join(paths.cold, 's-erasing')), false)

      // 新发言也不自动收录（默认停采，无复活开关）
      appendSourceMessage(sourceFile(dshHome, 's-erased'), 's-erased')
      const run2 = await collectRun({ db: s.db, paths, cfg, args: { batchSize: 5 }, yieldFn: async () => {}, isSessionErasureBlocked })
      assert.equal(run2.erasureSkipped, 2)
      assert.equal(run2.okCount, 0)
      assert.equal(rawVersions(paths).length, 1)

      // 坏账 fail closed：所有会话都拒采
      addSource(dshHome, fishRoot, 's-later')
      writeFileSync(erasureLedgerPath(defaultErasureRoot(paths.root)), '{坏账')
      assert.equal(isSessionErasureBlocked(paths.root, 's-ok'), true)
      const run3 = await collectRun({ db: s.db, paths, cfg, args: { batchSize: 5 }, yieldFn: async () => {}, isSessionErasureBlocked })
      assert.equal(run3.okCount, 0)
      assert.equal(run3.erasureSkipped, 4)
      assert.equal(rawVersions(paths).length, 1)
    } finally {
      s.close()
    }
  } finally {
    rmSync(tmp, { recursive: true, force: true })
  }
})

test('R4-02 importAll / reconcileOnStartup：已清除会话也被拦（onlySession 同样），零写', async () => {
  const tmp = mkdtempSync(join(tmpdir(), 'xinhai-r5-erase2-'))
  try {
    const fishRoot = join(tmp, 'fish')
    const dshHome = join(tmp, 'home')
    mkdirSync(fishRoot, { recursive: true })
    mkdirSync(dshHome, { recursive: true })
    const paths = resolvePaths({ fishRoot, dshHome, dataDir: join(tmp, 'data') })
    writeLedger(paths, [{ id: 'e1', status: 'erased', sessionId: 's-erased' }])

    const calls = []
    const res = await importAll({
      paths,
      features: ALL_FEATURES_ON,
      isSessionErasureBlocked,
      onlySession: 's-erased',
      listFiles: async () => [{ id: 's-erased', file: join(tmp, 'fake-src'), size: 10, mtimeMs: 0 }],
      captureRaw: () => { calls.push('raw'); return { ok: true, record: { sha256: 'x' } } },
      copyFile: async () => { calls.push('copy'); return { copy: 'x', sha256: 'x' } },
      ingest: async () => { calls.push('ingest'); return { session: { id: 's-erased' }, frames: [], stats: { injections: 0, badLines: 0 } } },
      writeThinking: async () => { calls.push('thinking'); return null },
      write: () => { calls.push('write'); return { frames: 1, entries: 1, updated: 0, thinkingShell: 0, terms: 0, entities: 0, skipped: 0 } },
    })
    assert.equal(res.ok, true)
    assert.equal(res.enumerated, 1)
    assert.equal(res.imported, 0)
    assert.equal(res.failed, 0)
    assert.equal(res.erasureSkipped, 1)
    assert.deepEqual(calls, [])

    const s = openDb(paths.db)
    try {
      let collectCalls = 0
      let importCalls = 0
      const out = await reconcileOnStartup({
        db: s.db,
        paths,
        cfg: baseCfg(),
        isSessionErasureBlocked,
        listFiles: async () => [{ id: 's-erased', file: join(tmp, 'fake-raw'), size: 10 }],
        listColdFiles: async () => [{ id: 's-erased', file: join(tmp, 'fake-cold'), size: 10 }],
        knownIds: new Map(),
        collectRun: async () => { collectCalls++; return { ok: true, okCount: 0, errors: [], plan: { slice: [] } } },
        importAll: async () => { importCalls++; return { ok: true, imported: 0, failed: 0, errors: [] } },
        yieldFn: async () => {},
      })
      assert.equal(out.erasureSkipped, 2)
      assert.equal(out.rawFiles, 0)
      assert.equal(out.coldFiles, 0)
      assert.equal(out.rawGaps, 0)
      assert.equal(out.coldGaps, 0)
      assert.equal(out.archiveGaps, 0)
      assert.equal(out.collected, 0)
      assert.equal(out.coldImported, 0)
      assert.equal(collectCalls, 0)
      assert.equal(importCalls, 0)
    } finally {
      s.close()
    }
  } finally {
    rmSync(tmp, { recursive: true, force: true })
  }
})

test('R4-07：写前失败也记冷却，不挡后一份；onlySession 同样遵守 known；冷却过期可重试', async () => {
  const tmp = mkdtempSync(join(tmpdir(), 'xinhai-r5-cooldown-'))
  try {
    const fishRoot = join(tmp, 'fish')
    const dshHome = join(tmp, 'home')
    mkdirSync(fishRoot, { recursive: true })
    mkdirSync(dshHome, { recursive: true })
    const paths = resolvePaths({ fishRoot, dshHome, dataDir: join(tmp, 'data') })
    const badFile = addSource(dshHome, fishRoot, 's-bad')
    addSource(dshHome, fishRoot, 's-good')
    const cfg = baseCfg()
    const s = openDb(paths.db)
    try {
      let failBad = true
      const attempts = []
      const captureRaw = (o) => {
        attempts.push(o.sessionId)
        if (o.sessionId === 's-bad' && failBad) return { ok: false, error: '模拟留档失败' }
        return captureRawSource(o)
      }

      const run1 = await collectRun({ db: s.db, paths, cfg, args: { session: 's-bad', batchSize: 5 }, captureRaw, yieldFn: async () => {}, isSessionErasureBlocked: () => false })
      assert.equal(run1.okCount, 0)
      assert.equal(run1.errors.length, 1)
      assert.match(run1.errors[0], /原始留档失败/)
      assert.deepEqual(attempts, ['s-bad'])
      const failed = s.db.prepare("SELECT status, size, reason FROM ingest_batches WHERE sessionId = 's-bad' AND status = 'failed'").get()
      assert.ok(failed)
      assert.equal(Number(failed.size), statSync(badFile).size)
      assert.match(String(failed.reason), /采集失败：原始留档失败/)
      assert.equal(rawVersions(paths).filter((v) => v.sessionId === 's-bad').length, 0)

      // onlySession 也遵守 failed 冷却：不再尝试
      attempts.length = 0
      const run2 = await collectRun({ db: s.db, paths, cfg, args: { session: 's-bad', batchSize: 5 }, captureRaw, yieldFn: async () => {}, isSessionErasureBlocked: () => false })
      assert.equal(run2.okCount, 0)
      assert.equal(run2.errors.length, 0)
      assert.equal(run2.onlySessionSettled, true)
      assert.equal(run2.onlySession, '')
      assert.deepEqual(attempts, [])

      // 坏头不会挡住后面：整轮直接采好会话
      const run3 = await collectRun({ db: s.db, paths, cfg, args: { batchSize: 5 }, captureRaw, yieldFn: async () => {}, isSessionErasureBlocked: () => false })
      assert.equal(run3.okCount, 1)
      assert.deepEqual(attempts, ['s-good'])
      assert.equal(run3.errors.length, 0)

      // 冷却过期 → 只补 session 能重试并成功
      const old = Date.now() - 2 * 3600 * 1000
      s.db.prepare("UPDATE ingest_batches SET updatedAt = ?, createdAt = ? WHERE sessionId = 's-bad' AND status = 'failed'").run(old, old)
      failBad = false
      attempts.length = 0
      const run4 = await collectRun({ db: s.db, paths, cfg, args: { session: 's-bad', batchSize: 5 }, captureRaw, yieldFn: async () => {}, isSessionErasureBlocked: () => false })
      assert.deepEqual(attempts, ['s-bad'])
      assert.equal(run4.okCount, 1)
      assert.equal(run4.errors.length, 0)
      assert.equal(rawVersions(paths).filter((v) => v.sessionId === 's-bad').length, 1)

      // 修好后再走 onlySession：已 committed 也遵守 known，不重复采
      attempts.length = 0
      const run5 = await collectRun({ db: s.db, paths, cfg, args: { session: 's-bad', batchSize: 5 }, captureRaw, yieldFn: async () => {}, isSessionErasureBlocked: () => false })
      assert.equal(run5.okCount, 0)
      assert.equal(run5.onlySessionSettled, true)
      assert.deepEqual(attempts, [])
    } finally {
      s.close()
    }
  } finally {
    rmSync(tmp, { recursive: true, force: true })
  }
})

test('R4-07：committed 后增长失败在冷却期内覆盖 known；小失败不盖已提交大小；过期回落', async () => {
  const tmp = mkdtempSync(join(tmpdir(), 'xinhai-r5-grown-'))
  try {
    const fishRoot = join(tmp, 'fish')
    const dshHome = join(tmp, 'home')
    mkdirSync(fishRoot, { recursive: true })
    mkdirSync(dshHome, { recursive: true })
    const paths = resolvePaths({ fishRoot, dshHome, dataDir: join(tmp, 'data') })
    const s = openDb(paths.db)
    try {
      const w = writeSession(s.db, parseSession(v4Text('s-grow', undefined, fishRoot), { id: 's-grow' }), { size: 100 }, ALL_FEATURES_ON)
      assert.equal(w.frames, 1)
      assert.equal(defaultKnownIds(s.db).get('s-grow'), 100)

      const t0 = Date.now() + 1000
      assert.equal(recordCollectFailure(s.db, 's-grow', { size: 50, reason: '文件被占用', now: t0 }), true)
      assert.equal(defaultKnownIds(s.db).get('s-grow'), 100, '旧的小失败不能盖掉 committed 的 900 式指纹')

      assert.equal(recordCollectFailure(s.db, 's-grow', { size: 200, reason: '原始留档失败', now: t0 + 1000 }), true)
      assert.equal(defaultKnownIds(s.db).get('s-grow'), 200)
      assert.equal(planBatch([{ id: 's-grow', size: 200 }], defaultKnownIds(s.db), {}).total, 0, '增长后的失败在冷却期算已采')

      s.db.prepare("UPDATE ingest_batches SET updatedAt = ?, createdAt = ? WHERE sessionId = 's-grow' AND status = 'failed'").run(1000, 1000)
      assert.equal(defaultKnownIds(s.db).get('s-grow'), 100)
      assert.equal(planBatch([{ id: 's-grow', size: 200 }], defaultKnownIds(s.db), {}).total, 1, '冷却过期后回落 committed 指纹，放行重试')
    } finally {
      s.close()
    }
  } finally {
    rmSync(tmp, { recursive: true, force: true })
  }
})

test('R4-07：failed 批次按会话有界（<= MAX），committed 不动，同时刻不重复记', async () => {
  const tmp = mkdtempSync(join(tmpdir(), 'xinhai-r5-bound-'))
  try {
    const fishRoot = join(tmp, 'fish')
    const dshHome = join(tmp, 'home')
    mkdirSync(fishRoot, { recursive: true })
    mkdirSync(dshHome, { recursive: true })
    const paths = resolvePaths({ fishRoot, dshHome, dataDir: join(tmp, 'data') })
    const s = openDb(paths.db)
    try {
      const w = writeSession(s.db, parseSession(v4Text('s-bound', undefined, fishRoot), { id: 's-bound' }), { size: 100 }, ALL_FEATURES_ON)
      assert.equal(w.frames, 1)
      const base = 1700000000000
      for (let i = 0; i < MAX_FAILED_BATCHES_PER_SESSION + 8; i++) {
        assert.equal(recordCollectFailure(s.db, 's-bound', { size: 100 + i + 1, reason: '错误 #' + i, now: base + i }), true)
      }
      const rows = s.db.prepare("SELECT reason FROM ingest_batches WHERE sessionId = 's-bound' AND status = 'failed' ORDER BY updatedAt ASC").all()
      assert.equal(rows.length, MAX_FAILED_BATCHES_PER_SESSION)
      const expected = []
      for (let i = MAX_FAILED_BATCHES_PER_SESSION + 3; i < MAX_FAILED_BATCHES_PER_SESSION + 8; i++) expected.push('采集失败：错误 #' + i)
      assert.deepEqual(rows.map((r) => r.reason), expected)
      assert.equal(s.db.prepare("SELECT COUNT(*) AS c FROM ingest_batches WHERE sessionId = 's-bound' AND status = 'committed'").get().c, 1)

      const dup = recordCollectFailure(s.db, 's-bound', { size: 999, reason: '重复', now: base + 1000, since: base + MAX_FAILED_BATCHES_PER_SESSION + 7 })
      assert.equal(dup, false)
      assert.equal(s.db.prepare("SELECT COUNT(*) AS c FROM ingest_batches WHERE sessionId = 's-bound' AND status = 'failed'").get().c, MAX_FAILED_BATCHES_PER_SESSION)
    } finally {
      s.close()
    }
  } finally {
    rmSync(tmp, { recursive: true, force: true })
  }
})

test('R4-27：ingest frameCount 只计真实 INSERT，重采同帧不算新增', async () => {
  const tmp = mkdtempSync(join(tmpdir(), 'xinhai-r5-framecount-'))
  try {
    const fishRoot = join(tmp, 'fish')
    const dshHome = join(tmp, 'home')
    mkdirSync(fishRoot, { recursive: true })
    mkdirSync(dshHome, { recursive: true })
    const paths = resolvePaths({ fishRoot, dshHome, dataDir: join(tmp, 'data') })
    const s = openDb(paths.db)
    try {
      const text = v4Text('s-fc', undefined, fishRoot)
      const r1 = writeSession(s.db, parseSession(text, { id: 's-fc' }), { size: 100 }, ALL_FEATURES_ON)
      assert.equal(r1.frames, 1)
      assert.equal(s.db.prepare("SELECT COUNT(*) AS c FROM frames WHERE sessionId = 's-fc'").get().c, 1)

      const r2 = writeSession(s.db, parseSession(text, { id: 's-fc' }), { size: 120 }, ALL_FEATURES_ON)
      assert.equal(r2.frames, 0, 'ON CONFLICT DO UPDATE 不能计入新增帧')
      assert.equal(s.db.prepare("SELECT COUNT(*) AS c FROM frames WHERE sessionId = 's-fc'").get().c, 1)
      assert.ok(r2.skippedUnchanged >= 1, '重采确实走到 ingest 并识别了同一帧，不是没跑')
      assert.equal(r2.size, 120)
    } finally {
      s.close()
    }
  } finally {
    rmSync(tmp, { recursive: true, force: true })
  }
})

test('R4-08：桥历史同窗口包含只计数，不写 userId / mentionedUserIds；昵称 resolver 也不自动写号', async () => {
  const tmp = mkdtempSync(join(tmpdir(), 'xinhai-r5-bridge-'))
  try {
    const fishRoot = join(tmp, 'fish')
    const dshHome = join(tmp, 'home')
    mkdirSync(fishRoot, { recursive: true })
    mkdirSync(dshHome, { recursive: true })
    const paths = resolvePaths({ fishRoot, dshHome, dataDir: join(tmp, 'data') })
    const parsed = parseSession(v4Text('s-08', '好的', fishRoot), { id: 's-08' }, { channelMap: new Map([['s-08', 'group']]) })
    assert.equal(parsed.session.scene, 'group')
    const pool = { group: [{ userId: '222', norm: '好的谢谢', time: TS + 1000, atUserIds: ['333'] }], private: [] }
    const r = attachBridgeIds(parsed, pool)
    assert.equal(r.matched, 1)
    assert.equal(r.attached, 0)
    const inbound = parsed.frames[0].entries.find((e) => e.role === 'inbound')
    assert.equal(inbound.userId, '')
    assert.ok(!inbound.mentionedUserIds || inbound.mentionedUserIds.length === 0)

    const s = openDb(paths.db)
    try {
      writeSession(s.db, parsed, { size: 100 }, ALL_FEATURES_ON)
      const row = s.db.prepare("SELECT userId, mentionedUserIds FROM entries WHERE sessionId = 's-08' AND role = 'inbound'").get()
      assert.equal(row.userId, '')
      assert.ok(!String(row.mentionedUserIds || '').includes('333'))

      const p2 = parseSession(v4Text('s-08n', '你好', fishRoot), { id: 's-08n' }, { channelMap: new Map([['s-08n', 'group']]) })
      const e2 = p2.frames[0].entries.find((e) => e.role === 'inbound')
      e2.speaker = '阿七'
      writeSession(s.db, p2, { size: 100, nicknameIdResolver: () => '999' }, ALL_FEATURES_ON)
      const row2 = s.db.prepare("SELECT userId, speaker FROM entries WHERE sessionId = 's-08n' AND role = 'inbound'").get()
      assert.equal(row2.userId, '')
      assert.equal(row2.speaker, '阿七')
    } finally {
      s.close()
    }
  } finally {
    rmSync(tmp, { recursive: true, force: true })
  }
})

test('R4-09：对账 archiveGaps 先 captureRaw 留档再 copyToCold，按真实 sha 校验', async () => {
  const tmp = mkdtempSync(join(tmpdir(), 'xinhai-r5-archive-'))
  try {
    const fishRoot = join(tmp, 'fish')
    const dshHome = join(tmp, 'home')
    mkdirSync(fishRoot, { recursive: true })
    mkdirSync(dshHome, { recursive: true })
    const paths = resolvePaths({ fishRoot, dshHome, dataDir: join(tmp, 'data') })
    const file = addSource(dshHome, fishRoot, 's-arc')
    const size = statSync(file).size
    const s = openDb(paths.db)
    try {
      const order = []
      const out = await reconcileOnStartup({
        db: s.db,
        paths,
        cfg: baseCfg(),
        isSessionErasureBlocked: () => false,
        knownIds: new Map([['s-arc', size]]),
        captureRaw: (args) => { order.push('raw'); return captureRawSource(args) },
        copyToCold: async (...args) => { order.push('copy'); return copyToCold(...args) },
        yieldFn: async () => {},
      })
      assert.equal(out.archiveGaps, 1)
      assert.equal(out.archived, 1)
      assert.equal(out.archiveFailed, 0)
      assert.equal(out.rawGaps, 0)
      assert.equal(out.coldGaps, 0)
      assert.deepEqual(order, ['raw', 'copy'])
      const versions = rawVersions(paths).filter((v) => v.sessionId === 's-arc')
      assert.equal(versions.length, 1)
      assert.equal(versions[0].sha256, sha256(readFileSync(file)))
      const dest = join(paths.cold, 's-arc', 'session.v4.jsonl.zstd')
      assert.ok(existsSync(dest))
      assert.equal(sha256(readFileSync(dest)), versions[0].sha256)
      assert.deepEqual(out.errors, [])
    } finally {
      s.close()
    }
  } finally {
    rmSync(tmp, { recursive: true, force: true })
  }
})

test('R4-09：captureRaw 失败不覆盖旧 cold 也不留档；空哈希 copy 注入被 importAll 拒绝', async () => {
  const tmp = mkdtempSync(join(tmpdir(), 'xinhai-r5-archive-fail-'))
  try {
    const fishRoot = join(tmp, 'fish')
    const dshHome = join(tmp, 'home')
    mkdirSync(fishRoot, { recursive: true })
    mkdirSync(dshHome, { recursive: true })
    const paths = resolvePaths({ fishRoot, dshHome, dataDir: join(tmp, 'data') })
    const file = addSource(dshHome, fishRoot, 's-keep')
    const size = statSync(file).size
    const cdir = join(paths.cold, 's-keep')
    mkdirSync(cdir, { recursive: true })
    const sentinel = Buffer.from('OLD-COLD-SENTINEL')
    writeFileSync(join(cdir, 'session.v4.jsonl.zstd'), sentinel)

    const s = openDb(paths.db)
    try {
      let copyCalls = 0
      const out = await reconcileOnStartup({
        db: s.db,
        paths,
        cfg: baseCfg(),
        isSessionErasureBlocked: () => false,
        knownIds: new Map([['s-keep', size]]),
        captureRaw: () => ({ ok: false, error: '模拟留档失败' }),
        copyToCold: async () => { copyCalls++; throw new Error('不应调用') },
        yieldFn: async () => {},
      })
      assert.equal(out.archiveFailed, 1)
      assert.equal(out.archived, 0)
      assert.equal(copyCalls, 0)
      assert.ok(out.errors.some((e) => e.includes('补归档失败（s-keep）') && e.includes('原始留档失败')))
      assert.deepEqual(readFileSync(join(cdir, 'session.v4.jsonl.zstd')), sentinel)
      assert.equal(rawVersions(paths).filter((v) => v.sessionId === 's-keep').length, 0)
    } finally {
      s.close()
    }

    // importAll：注入 copyFile 也必须给真实非空 sha；空 / 缺哈希一律拒绝（不再因注入而绕过）
    for (const variant of ['missing', 'empty']) {
      const touched = []
      const res = await importAll({
        paths,
        features: ALL_FEATURES_ON,
        isSessionErasureBlocked: () => false,
        listFiles: async () => [{ id: 's-nohash', file: join(tmp, 'fake'), size: 1, mtimeMs: 0 }],
        captureRaw: () => ({ ok: true, record: { sha256: 'x' } }),
        copyFile: async (src) => (variant === 'missing' ? { copy: src } : { copy: src, sha256: '' }),
        ingest: async () => { touched.push('ingest'); return { session: { id: 's-nohash' }, frames: [], stats: { injections: 0, badLines: 0 } } },
        writeThinking: async () => { touched.push('thinking'); return null },
        write: () => { touched.push('write'); return { frames: 0, entries: 0, updated: 0, thinkingShell: 0, terms: 0, entities: 0, skipped: 0 } },
      })
      assert.equal(res.imported, 0)
      assert.equal(res.failed, 1)
      assert.match(res.errors[0], /冷存副本缺少可核验哈希/)
      assert.deepEqual(touched, [])
    }
  } finally {
    rmSync(tmp, { recursive: true, force: true })
  }
})

test('R4-09：reconcile coldGaps 用 describeColdFile 真实 sha 校验后补录（不再空哈希假 copyFile）', async () => {
  const tmp = mkdtempSync(join(tmpdir(), 'xinhai-r5-coldhash-'))
  try {
    const fishRoot = join(tmp, 'fish')
    const dshHome = join(tmp, 'home')
    mkdirSync(fishRoot, { recursive: true })
    mkdirSync(dshHome, { recursive: true })
    const paths = resolvePaths({ fishRoot, dshHome, dataDir: join(tmp, 'data') })
    const coldFile = writeColdSession(paths.cold, 's-cold')
    const bytes = readFileSync(coldFile)
    const desc = await describeColdFile(coldFile)
    assert.equal(desc.sha256, sha256(bytes))
    assert.equal(desc.size, bytes.length)

    const s = openDb(paths.db)
    try {
      const out = await reconcileOnStartup({ db: s.db, paths, cfg: baseCfg(), yieldFn: async () => {}, isSessionErasureBlocked: () => false })
      assert.equal(out.coldGaps, 1)
      assert.equal(out.coldImported, 1)
      assert.equal(out.coldImportFailed, 0)
      assert.deepEqual(out.errors, [])
      assert.ok(s.db.prepare("SELECT COUNT(*) AS c FROM entries WHERE sessionId = 's-cold'").get().c > 0)
      const vs = rawVersions(paths).filter((v) => v.sessionId === 's-cold')
      assert.equal(vs.length, 1)
      assert.equal(vs[0].sha256, desc.sha256)
    } finally {
      s.close()
    }
  } finally {
    rmSync(tmp, { recursive: true, force: true })
  }
})

test('R4-10：主库 frames.db 迁移阶段损坏 → 抛帧库损坏，不隔离健康 index.db', async () => {
  const tmp = mkdtempSync(join(tmpdir(), 'xinhai-r5-maincorrupt-'))
  try {
    const fishRoot = join(tmp, 'fish')
    const dshHome = join(tmp, 'home')
    mkdirSync(fishRoot, { recursive: true })
    mkdirSync(dshHome, { recursive: true })
    const paths = resolvePaths({ fishRoot, dshHome, dataDir: join(tmp, 'data') })
    const s = openDb(paths.db)
    writeSession(s.db, parseSession(v4Text('s-corrupt', undefined, fishRoot), { id: 's-corrupt' }), { size: 100 }, ALL_FEATURES_ON)
    s.close()

    // 造 legacy 状态：main 里还残留旧索引表（同时 index.db 健康存在）。
    const raw = new DatabaseSync(paths.db)
    raw.exec("ATTACH DATABASE '" + paths.index.replaceAll("'", "''") + "' AS ix")
    raw.exec('CREATE TABLE main.terms AS SELECT * FROM ix.terms')
    raw.exec('DETACH DATABASE ix')
    const meta = raw.prepare("SELECT rootpage FROM sqlite_master WHERE type = 'table' AND name = 'terms'").get()
    const pageSize = Number(raw.prepare('PRAGMA page_size').get().page_size)
    raw.exec('PRAGMA wal_checkpoint(TRUNCATE)')
    raw.close()

    const before = readFileSync(paths.index)
    const beforeDb = new DatabaseSync(paths.index, { readOnly: true })
    let beforeCount = 0
    try {
      beforeCount = beforeDb.prepare('SELECT COUNT(*) AS c FROM terms').get().c
    } finally {
      beforeDb.close()
    }
    assert.ok(Number(beforeCount) > 0)

    // 把 main.terms 的 root page 抹坏：迁移读 main 旧表时会报 malformed。
    const fd = openSync(paths.db, 'r+')
    try {
      const junk = Buffer.alloc(2048, 0xee)
      writeSync(fd, junk, 0, junk.length, (Number(meta.rootpage) - 1) * pageSize)
    } finally {
      closeSync(fd)
    }

    assert.throws(() => openDb(paths.db), /帧库.*损坏.*未隔离健康索引库/)
    const names = readdirSync(paths.root)
    assert.equal(names.some((n) => n.startsWith('index.db.corrupt-')), false, '不得隔离健康 index.db')
    assert.ok(existsSync(paths.index))
    assert.deepEqual(readFileSync(paths.index), before, '健康 index.db 应原样保留')
    const check = new DatabaseSync(paths.index, { readOnly: true })
    try {
      assert.equal(Number(check.prepare('SELECT COUNT(*) AS c FROM terms').get().c), Number(beforeCount))
    } finally {
      check.close()
    }
  } finally {
    rmSync(tmp, { recursive: true, force: true })
  }
})

test('R4-02/R4-09：rebuild-from-cold 真哈希导入正常会话，跳过清除账在案的 cold 会话', async () => {
  const tmp = mkdtempSync(join(tmpdir(), 'xinhai-r5-rebuild-'))
  try {
    const fishRoot = join(tmp, 'fish')
    const dshHome = join(tmp, 'home')
    const dataDir = join(tmp, 'data')
    const coldDir = join(tmp, 'cold')
    const targetDb = join(tmp, 'rebuild.db')
    mkdirSync(fishRoot, { recursive: true })
    mkdirSync(dshHome, { recursive: true })
    const paths = resolvePaths({ fishRoot, dshHome, dataDir })
    writeColdSession(coldDir, 's-erased')
    writeColdSession(coldDir, 's-ok')
    writeLedger(paths, [{ id: 'e1', status: 'erased', sessionId: 's-erased' }])

    const script = join(process.cwd(), 'scripts', 'rebuild-from-cold.mjs')
    assert.ok(existsSync(script), 'cwd 应为 round5-work')
    const r = spawnSync(process.execPath, [
      script, '--fish-root', fishRoot, '--data-dir', dataDir, '--cold', coldDir, '--db', targetDb,
    ], { cwd: process.cwd(), env: { ...process.env, DSH_HOME: dshHome }, encoding: 'utf8', timeout: 120000 })
    assert.equal(r.status, 0, 'rebuild-from-cold 应正常退出：' + String(r.stderr || '').slice(0, 500))
    assert.match(r.stdout, /cold 会话副本 2 份/)
    assert.match(r.stdout, /重建结果：会话 1 · 帧 1 · 导入 1 份 · 失败 0/)

    const db = new DatabaseSync(targetDb, { readOnly: true })
    try {
      const ids = db.prepare('SELECT DISTINCT sessionId FROM frames ORDER BY sessionId').all().map((x) => x.sessionId)
      assert.deepEqual(ids, ['s-ok'])
      assert.equal(db.prepare("SELECT COUNT(*) AS c FROM entries WHERE sessionId = 's-erased'").get().c, 0)
    } finally {
      db.close()
    }
    assert.deepEqual(rawVersions(paths).map((v) => v.sessionId).sort(), ['s-ok'])
  } finally {
    rmSync(tmp, { recursive: true, force: true })
  }
})
