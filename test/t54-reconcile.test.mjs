/**
 * t54-reconcile.test.mjs —— T-54 启动对账：纯缺口分类、冷存枚举、真实补采/补录/补归档、
 * 幂等、失败隔离、autoGc 跳过、索引水位自愈与预算上限。
 */

import { test, before, after } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync, mkdirSync, writeFileSync, readFileSync, existsSync, statSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { zstdCompressSync } from 'node:zlib'
import { resolvePaths, ALL_FEATURES_ON } from '../lib/store/config.js'
import { openDb } from '../lib/store/raw/db/db.js'
import { parseSession } from '../lib/store/hinge/process/parse.js'
import { ingestSession } from '../lib/store/hinge/index.js'
import { indexGate } from '../lib/store/hinge/derive/index-gate.js'
import {
  COLD_SESSION_FILE,
  listColdSessionFiles,
  detectReconcileGaps,
  reconcileOnStartup,
} from '../lib/store/hinge/reconcile.js'

let tmp
before(() => { tmp = mkdtempSync(join(tmpdir(), 'xinhai-t54-reconcile-')) })
after(() => { rmSync(tmp, { recursive: true, force: true }) })

const TS = 1733452800000
const line = (obj) => JSON.stringify(obj)
function sessionText(id, cwd) {
  return [
    line({ type: 'session', id, createdAt: TS, cwd, agentPreset: 'desktop', data: {} }),
    line({ type: 'turn/start', seq: 1, time: TS, data: { turn: 1 } }),
    line({ type: 'user/message', seq: 2, time: TS + 1000, data: { source: { kind: 'user' }, content: [{ type: 'text', text: id + ' 启动对账请补上星图环带的内外层次' }] } }),
    line({ type: 'assistant/message', seq: 4, time: TS + 2000, data: { turn: 1, message: { content: [{ type: 'text', text: '好的，已把这段星图环带补入归档。' }] } } }),
  ].join('\n')
}
function writeZstd(file, content) {
  mkdirSync(join(file, '..'), { recursive: true })
  writeFileSync(file, zstdCompressSync(Buffer.from(content)))
  return file
}
function rawSessionFile(dshHome, cwd, id, cwdValue) {
  return writeZstd(join(dshHome, 'sessions', cwd, id, 'session.v4.jsonl.zstd'), sessionText(id, cwdValue))
}

test('listColdSessionFiles：目录缺失返回空；只收完整冷存会话并按 id 排序', async () => {
  const base = join(tmp, 'cold-list')
  assert.deepEqual(await listColdSessionFiles(join(base, 'missing')), [])
  const cold = join(base, 'cold')
  writeZstd(join(cold, 'b-sess', COLD_SESSION_FILE), 'bbb')
  writeZstd(join(cold, 'a-sess', COLD_SESSION_FILE), 'aa')
  mkdirSync(join(cold, 'no-file'), { recursive: true })
  mkdirSync(join(cold, 'file-file'), { recursive: true })
  writeFileSync(join(cold, 'file-file', COLD_SESSION_FILE), 'x')
  writeFileSync(join(cold, 'not-a-dir.txt'), 'x')
  const list = await listColdSessionFiles(cold)
  assert.deepEqual(list.map((f) => f.id), ['a-sess', 'b-sess', 'file-file'])
  assert.equal(list[0].file, join(cold, 'a-sess', COLD_SESSION_FILE))
  assert.equal(list[0].dir, join(cold, 'a-sess'))
  assert.equal(list[0].cwd, '')
  assert.equal(list[0].size, statSync(join(cold, 'a-sess', COLD_SESSION_FILE)).size)
  assert.equal(list[1].size, statSync(join(cold, 'b-sess', COLD_SESSION_FILE)).size)
})

test('detectReconcileGaps：未采 / 增量变化 / 冷存独有 / 补归档 / autoGc 跳过分类正确', () => {
  const rawFiles = [
    { id: 'r-new', size: 100 },
    { id: 'r-grow', size: 101 },
    { id: 'r-ok', size: 100 },
    { id: 'r-arch', size: 100 },
    { id: 'r-wrong', size: 100 },
  ]
  const coldFiles = [
    { id: 'r-grow', size: 50 },
    { id: 'r-ok', size: 100 },
    { id: 'r-wrong', size: 90 },
    { id: 'c-only', size: 50 },
    { id: 'c-settled', size: 70 },
  ]
  const known = new Map([['r-grow', 100], ['r-ok', 100], ['r-arch', 100], ['r-wrong', 100], ['c-settled', 70]])
  const off = detectReconcileGaps({ rawFiles, coldFiles, known, autoGcEnabled: false })
  assert.deepEqual(off.rawGaps.map((f) => f.id), ['r-new', 'r-grow'], '未入账 / size 变化都算漏采')
  assert.deepEqual(off.coldGaps.map((f) => f.id), ['c-only'], '冷存独有未入账；rawGapIds 里的不重复算冷存')
  assert.deepEqual(off.archiveGaps.map((f) => f.id), ['r-arch', 'r-wrong'], '已入账但冷存缺失或大小不符')
  assert.deepEqual(off.archiveSkipped, [])
  const on = detectReconcileGaps({ rawFiles, coldFiles, known, autoGcEnabled: true })
  assert.deepEqual(on.archiveGaps.map((f) => f.id), ['r-wrong'], 'autoGc 开着时缺失冷存不补，避免互相对抗')
  assert.deepEqual(on.archiveSkipped.map((f) => f.id), ['r-arch'])
  assert.deepEqual(on.rawGaps.map((f) => f.id), off.rawGaps.map((f) => f.id))
  assert.deepEqual(on.coldGaps.map((f) => f.id), off.coldGaps.map((f) => f.id))
  // Set 口径：只按 id 判已入账，不比 size；未入账的 raw / cold 仍归类。
  const setRes = detectReconcileGaps({ rawFiles: [{ id: 'x', size: 1 }, { id: 'y', size: 2 }], coldFiles: [{ id: 'y', size: 2 }, { id: 'z', size: 3 }], known: new Set(['y']) })
  assert.deepEqual(setRes.rawGaps.map((f) => f.id), ['x'])
  assert.deepEqual(setRes.coldGaps.map((f) => f.id), ['z'])
  assert.deepEqual(setRes.archiveGaps, [])
})

test('reconcileOnStartup 真实链路：补采漏采、补录冷存独有、补归档缺失，之后幂等且原始文件不动', async () => {
  const fishRoot = join(tmp, 'rec-fish')
  const dshHome = join(tmp, 'rec-home')
  const dataDir = join(tmp, 'rec-data')
  const paths = resolvePaths({ fishRoot, dshHome, dataDir })
  mkdirSync(fishRoot, { recursive: true })
  const raw1 = rawSessionFile(dshHome, 'ws-a', 'rec-raw-1', fishRoot)
  const raw2 = rawSessionFile(dshHome, 'ws-a', 'rec-raw-2', fishRoot)
  const rawArch = rawSessionFile(dshHome, 'ws-a', 'rec-arch-1', fishRoot)
  const rawSnapshots = new Map([raw1, raw2, rawArch].map((f) => [f, readFileSync(f)]))
  // 冷存独有会话：原始侧不存在对应文件，只有已归档的 zstd 副本。
  const coldOnlyFile = writeZstd(join(paths.cold, 'rec-cold-1', COLD_SESSION_FILE), sessionText('rec-cold-1', fishRoot))
  const coldOnlySnapshot = readFileSync(coldOnlyFile)

  const cfg = { features: ALL_FEATURES_ON, collect: { scope: [] }, custom: {}, autoCollect: { gc: { autoGcEnabled: false } } }
  const s = openDb(paths.db)
  try {
    // 只把 rec-arch-1 预先入账（指纹按原始文件字节数），但不建冷存副本 → 形成补归档缺口。
    const archSize = statSync(rawArch).size
    const seeded = ingestSession(s.db, parseSession(sessionText('rec-arch-1', fishRoot), { id: 'rec-arch-1' }), { size: archSize })
    assert.equal(seeded.frames, 1)
    assert.equal(existsSync(join(paths.cold, 'rec-arch-1', COLD_SESSION_FILE)), false)
    assert.equal(indexGate(s.db).ok, true)

    const logs = []
    let yields = 0
    const out = await reconcileOnStartup({
      db: s.db, paths, cfg,
      isSessionErasureBlocked: () => false,
      log: (level, message) => logs.push({ level, message }),
      yieldEvery: 1,
      yieldFn: async () => { yields++ },
    })
    assert.equal(out.ok, true, 'errors=' + JSON.stringify(out.errors))
    assert.deepEqual(out.errors, [])
    assert.deepEqual(out.warnings, [])
    assert.equal(out.rawFiles, 3)
    assert.equal(out.coldFiles, 1)
    assert.equal(out.rawGaps, 2)
    assert.equal(out.coldGaps, 1)
    assert.equal(out.archiveGaps, 1)
    assert.equal(out.collected, 2)
    assert.equal(out.collectedFailed, 0)
    assert.equal(out.coldImported, 1)
    assert.equal(out.coldImportFailed, 0)
    assert.equal(out.archived, 1)
    assert.equal(out.archiveFailed, 0)
    assert.equal(out.remaining, 0)
    assert.equal(out.indexBefore, 'ok')
    assert.equal(out.indexAfter, 'ok')
    assert.equal(out.healed, false)
    assert.ok(yields >= 4, '补采 2 份 + 冷存补录 1 份 + 补归档 1 份，每份让出一次；实际 ' + yields)
    assert.ok(logs.some((x) => x.level === 'info' && /启动对账：原始 3 份 \/ 冷存 1 份/.test(x.message)), '应有一条中文对账汇总 info 日志')

    // 三本账落位：库内四份会话都在，entries = 4×2；冷存副本补齐；冷存独有副本未被改写。
    const ids = s.db.prepare('SELECT DISTINCT sessionId FROM entries ORDER BY sessionId').all().map((r) => r.sessionId)
    assert.deepEqual(ids, ['rec-arch-1', 'rec-cold-1', 'rec-raw-1', 'rec-raw-2'])
    assert.equal(s.db.prepare('SELECT COUNT(*) AS c FROM frames').get().c, 4)
    assert.equal(s.db.prepare('SELECT COUNT(*) AS c FROM entries WHERE tombstone=0').get().c, 8)
    for (const id of ['rec-raw-1', 'rec-raw-2', 'rec-arch-1', 'rec-cold-1']) {
      const copy = join(paths.cold, id, COLD_SESSION_FILE)
      assert.equal(existsSync(copy), true, '冷存副本应存在：' + id)
      assert.equal(statSync(copy).size > 0, true)
    }
    assert.equal(readFileSync(join(paths.cold, 'rec-raw-1', COLD_SESSION_FILE)).equals(rawSnapshots.get(raw1)), true)
    assert.equal(readFileSync(join(paths.cold, 'rec-arch-1', COLD_SESSION_FILE)).equals(rawSnapshots.get(rawArch)), true)
    assert.equal(readFileSync(coldOnlyFile).equals(coldOnlySnapshot), true, '冷存独有副本补录不改写原副本')
    for (const [file, before] of rawSnapshots) assert.equal(readFileSync(file).equals(before), true, '原始会话文件只读不动')
    assert.equal(indexGate(s.db).ok, true)

    // 第二次启动：全部已对平，不再采、不再归档、不让出，数据量不变。
    const logs2 = []
    let yields2 = 0
    const out2 = await reconcileOnStartup({
      db: s.db, paths, cfg,
      isSessionErasureBlocked: () => false,
      log: (level, message) => logs2.push({ level, message }),
      yieldEvery: 1, yieldFn: async () => { yields2++ },
    })
    assert.equal(out2.ok, true)
    assert.deepEqual(out2.errors, [])
    assert.equal(out2.rawFiles, 3)
    assert.equal(out2.coldFiles, 4)
    assert.equal(out2.rawGaps, 0)
    assert.equal(out2.coldGaps, 0)
    assert.equal(out2.archiveGaps, 0)
    assert.equal(out2.collected + out2.coldImported + out2.archived, 0)
    assert.equal(out2.remaining, 0)
    assert.equal(yields2, 0)
    assert.ok(logs2.some((x) => x.level === 'info' && /启动对账：原始 3 份/.test(x.message)))
    assert.equal(s.db.prepare('SELECT COUNT(*) AS c FROM frames').get().c, 4)
    assert.equal(s.db.prepare('SELECT COUNT(*) AS c FROM entries WHERE tombstone=0').get().c, 8)
    for (const [file, before] of rawSnapshots) assert.equal(readFileSync(file).equals(before), true, '第二次对账后原始文件仍不变')
  } finally { s.close() }
})

test('reconcileOnStartup 失败隔离与预算：单阶段失败只记 errors、不抛不破坏库；maxSessions=0 不动作；autoGc 跳过补归档', async () => {
  const s = openDb(join(tmp, 'failure-reconcile.db'))
  try {
    const paths = { fishRoot: join(tmp, 'mock-fish'), dshHome: join(tmp, 'mock-home'), cold: join(tmp, 'mock-cold') }
    const raw = [
      { id: 'm1', file: join(tmp, 'mock', 'm1.zstd'), size: 10 },
      { id: 'm2', file: join(tmp, 'mock', 'm2.zstd'), size: 10 },
      { id: 'm3', file: join(tmp, 'mock', 'm3.zstd'), size: 10 },
    ]
    const coldFiles = [{ id: 'c1', dir: join(tmp, 'mock-cold', 'c1'), file: join(tmp, 'mock-cold', 'c1', COLD_SESSION_FILE), cwd: '', size: 5, mtimeMs: 0 }]
    const known = new Map([['m2', 10], ['m3', 10]])
    const cfg = { features: ALL_FEATURES_ON, collect: {}, custom: {}, autoCollect: { gc: { autoGcEnabled: false } } }
    const calls = { collect: 0, importTodos: [], archive: [] }
    const deps = {
      db: s.db, paths, cfg, knownIds: known,
      isSessionErasureBlocked: () => false,
      listFiles: async () => raw,
      listColdFiles: async () => coldFiles,
      yieldFn: async () => {},
      collectRun: async () => { calls.collect++; return { ok: false, error: '模拟采集失败' } },
      importAll: async (o) => {
        const todo = await o.listFiles(paths.dshHome, {})
        calls.importTodos.push(...todo.map((f) => f.id))
        return { ok: true, imported: 0, failed: 1, errors: ['c1: 坏副本'] }
      },
      copyToCold: async (file, dir, sid) => { calls.archive.push(sid); throw new Error('模拟归档失败') },
      // R4-09：补归档前先留档；这个失败隔离用例的假文件不在盘上，注入假的留档结果。
      captureRaw: () => ({ ok: true, record: { sha256: 'x' } }),
    }
    const out = await reconcileOnStartup({ ...deps, maxSessions: 3 })
    assert.equal(out.ok, false)
    assert.equal(out.rawFiles, 3)
    assert.equal(out.coldFiles, 1)
    assert.equal(out.collected, 0)
    assert.equal(out.coldImported, 0)
    assert.equal(out.archived, 0)
    assert.equal(out.collectedFailed, 0)
    assert.equal(out.coldImportFailed, 1)
    assert.equal(out.archiveFailed, 2)
    assert.equal(out.rawRemaining, 1, '失败的原始缺口仍未采')
    assert.equal(out.remaining, 1)
    assert.equal(calls.collect, 1)
    assert.deepEqual(calls.importTodos, ['c1'])
    assert.deepEqual(calls.archive, ['m2', 'm3'])
    assert.equal(out.errors.length, 4, '400; 采集失败 1 + 冷存补录失败 1 + 补归档失败 2: ' + JSON.stringify(out.errors))
    assert.ok(out.errors.some((x) => /启动对账补采失败：模拟采集失败/.test(x)))
    assert.ok(out.errors.some((x) => /冷存补录失败：c1: 坏副本/.test(x)))
    assert.ok(out.errors.some((x) => /补归档失败（m2）：模拟归档失败/.test(x)))
    assert.ok(out.errors.some((x) => /补归档失败（m3）：模拟归档失败/.test(x)))
    assert.equal(s.db.prepare('SELECT COUNT(*) AS c FROM entries').get().c, 0, '失败阶段不写坏已有库')

    // maxSessions=0：只体检不动作，全部缺口计入剩余。
    const noop = await reconcileOnStartup({ ...deps, maxSessions: 0 })
    assert.equal(noop.ok, true)
    assert.equal(noop.rawGaps, 1)
    assert.equal(noop.coldGaps, 1)
    assert.equal(noop.archiveGaps, 2)
    assert.equal(noop.collected + noop.coldImported + noop.archived, 0)
    assert.equal(noop.remaining, 4)
    assert.equal(calls.collect, 1, 'maxSessions=0 不再调用采集')
    assert.deepEqual(calls.importTodos, ['c1'])
    assert.deepEqual(calls.archive, ['m2', 'm3'])

    // autoGc 开着：已入账但冷存缺失的 raw 不补归档，也不调用 copyToCold。
    const gcCfg = { ...cfg, autoCollect: { gc: { autoGcEnabled: true } } }
    let gcArchiveCalls = 0
    const gcOut = await reconcileOnStartup({
      db: s.db, paths, cfg: gcCfg,
      isSessionErasureBlocked: () => false,
      knownIds: new Map([['g1', 10]]),
      listFiles: async () => [{ id: 'g1', file: join(tmp, 'mock', 'g1.zstd'), size: 10 }],
      listColdFiles: async () => [],
      yieldFn: async () => {},
      copyToCold: async () => { gcArchiveCalls++ },
    })
    assert.equal(gcOut.ok, true)
    assert.equal(gcOut.archiveGaps, 0)
    assert.equal(gcOut.archiveSkipped, 1)
    assert.equal(gcOut.archived, 0)
    assert.equal(gcArchiveCalls, 0)

    // 枚举失败同样只进 errors，不抛；cold 枚举失败也不影响返回结构。
    const badEnum = await reconcileOnStartup({
      db: s.db, paths, cfg, knownIds: new Map(),
      isSessionErasureBlocked: () => false,
      listFiles: async () => { throw new Error('原始枚举坏') },
      listColdFiles: async () => { throw new Error('冷存枚举坏') },
      yieldFn: async () => {},
    })
    assert.equal(badEnum.ok, false)
    assert.equal(badEnum.errors.length, 2)
    assert.ok(badEnum.errors.some((x) => /枚举原始会话失败：原始枚举坏/.test(x)))
    assert.ok(badEnum.errors.some((x) => /枚举冷存失败：冷存枚举坏/.test(x)))
    assert.equal(badEnum.rawFiles, 0)
    assert.equal(badEnum.coldFiles, 0)
    // 无 db 也不抛：直接给出明确错误。
    const noDb = await reconcileOnStartup({ paths, isSessionErasureBlocked: () => false })
    assert.equal(noDb.ok, false)
    assert.match(noDb.errors[0], /无可用帧库/)
  } finally { s.close() }
})

test('reconcileOnStartup 索引水位自愈：水位缺失时先 heal，indexBefore→indexAfter=ok，已有原文不丢', async () => {
  const fishRoot = join(tmp, 'heal-fish')
  const dshHome = join(tmp, 'heal-home')
  const paths = resolvePaths({ fishRoot, dshHome, dataDir: join(tmp, 'heal-data') })
  mkdirSync(dshHome, { recursive: true })
  const s = openDb(paths.db)
  try {
    ingestSession(s.db, parseSession(sessionText('heal-1', fishRoot), { id: 'heal-1' }), { size: 123 })
    assert.equal(indexGate(s.db).ok, true)
    s.db.prepare("DELETE FROM ix.index_meta WHERE key='indexedThrough'").run()
    assert.equal(indexGate(s.db).code, 'index-missing')
    const logs = []
    const out = await reconcileOnStartup({
      db: s.db, paths,
      cfg: { features: ALL_FEATURES_ON, collect: {}, custom: {}, autoCollect: { gc: { autoGcEnabled: false } } },
      isSessionErasureBlocked: () => false,
      log: (level, message) => logs.push({ level, message }),
      yieldFn: async () => {},
    })
    assert.equal(out.ok, true, JSON.stringify(out.errors))
    assert.equal(out.indexBefore, 'index-missing')
    assert.equal(out.healed, true)
    assert.equal(out.indexAfter, 'ok')
    assert.equal(indexGate(s.db).ok, true)
    assert.equal(s.db.prepare('SELECT COUNT(*) AS c FROM entries WHERE tombstone=0').get().c, 2, '自愈重建索引不丢原文')
    assert.ok(s.db.prepare('SELECT COUNT(*) AS c FROM terms').get().c > 0, '自愈后倒排恢复')
    assert.ok(logs.some((x) => x.level === 'info' && /索引 index-missing→ok（已自愈）/.test(x.message)), '汇总日志应标明索引已自愈：' + JSON.stringify(logs))
  } finally { s.close() }
})
