/**
 * t54-yield.test.mjs —— T-54 长回填 / 补采让出事件循环：可测小 batch/yield 接口 + 正常产出不变。
 * 热循环均注入 spy yieldFn 验证节奏；真实函数与临时库 / 临时文件为主。
 */

import { test, before, after } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync, mkdirSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { zstdCompressSync } from 'node:zlib'
import { yieldToEventLoop, normalizeYieldEvery } from '../lib/store/yield.js'
import { resolvePaths, ALL_FEATURES_ON } from '../lib/store/config.js'
import { openDb } from '../lib/store/raw/db/db.js'
import { parseSession } from '../lib/store/hinge/process/parse.js'
import { collectRun, importAll, ingestSession, backfillTrigramsAsync } from '../lib/store/hinge/index.js'
import { backfillTrigrams } from '../lib/store/hinge/derive/maintenance.js'
import { loadBridgeHistoryPool } from '../lib/store/hinge/intake/bridge-history.js'

let tmp
before(() => { tmp = mkdtempSync(join(tmpdir(), 'xinhai-t54-yield-')) })
after(() => { rmSync(tmp, { recursive: true, force: true }) })

const TS = 1733452800000
const line = (obj) => JSON.stringify(obj)
function sessionText(id, cwd = 'C:/work') {
  return [
    line({ type: 'session', id, createdAt: TS, cwd, agentPreset: 'desktop', data: {} }),
    line({ type: 'turn/start', seq: 1, time: TS, data: { turn: 1 } }),
    line({ type: 'user/message', seq: 2, time: TS + 1000, data: { source: { kind: 'user' }, content: [{ type: 'text', text: id + ' 请说明星图环带分内外两层怎么区分' }] } }),
    line({ type: 'assistant/message', seq: 4, time: TS + 2000, data: { turn: 1, message: { content: [{ type: 'text', text: '内环偏冷色，外环偏暖色，层次很清楚。' }] } } }),
  ].join('\n')
}

test('yieldToEventLoop 真让出一轮事件循环；normalizeYieldEvery 归一间隔', async () => {
  const order = []
  setImmediate(() => order.push('earlier-immediate'))
  const p = yieldToEventLoop().then(() => order.push('after-yield'))
  order.push('sync-after-call')
  await p
  assert.deepEqual(order, ['sync-after-call', 'earlier-immediate', 'after-yield'])
  assert.equal(normalizeYieldEvery(undefined, 7), 7)
  assert.equal(normalizeYieldEvery(null, 7), 7)
  assert.equal(normalizeYieldEvery('', 7), 7)
  assert.equal(normalizeYieldEvery('abc', 7), 7)
  assert.equal(normalizeYieldEvery(NaN, 7), 7)
  assert.equal(normalizeYieldEvery(0, 7), 1)
  assert.equal(normalizeYieldEvery(-3, 7), 1)
  assert.equal(normalizeYieldEvery(2.9, 7), 2)
  assert.equal(normalizeYieldEvery(Infinity, 7), 7)
  assert.equal(normalizeYieldEvery(undefined, 0), 1)
})

test('collectRun：注入 yieldEvery/yieldFn 按份让出，库内产出与不设让出时一致', async () => {
  const fishRoot = join(tmp, 'collect-fish')
  const dshHome = join(tmp, 'collect-home')
  const ids = ['s-col-1', 's-col-2', 's-col-3', 's-col-4']
  for (const id of ids) {
    const dir = join(dshHome, 'sessions', 'cwd-a', id)
    mkdirSync(dir, { recursive: true })
    writeFileSync(join(dir, 'session.v4.jsonl.zstd'), zstdCompressSync(Buffer.from(sessionText(id, fishRoot))))
  }
  const cfg = { features: ALL_FEATURES_ON, collect: { scope: [] }, custom: {} }
  const paths1 = resolvePaths({ fishRoot, dshHome, dataDir: join(tmp, 'collect-data-1') })
  const s1 = openDb(paths1.db)
  const yields = []
  let events = []
  try {
    const run = await collectRun({
      db: s1.db, paths: paths1, cfg, args: { batchSize: 4 },
      yieldEvery: 2, yieldFn: async () => { yields.push(1); events.push('yield') },
      isSessionErasureBlocked: () => false,
    })
    assert.equal(run.ok, true)
    assert.equal(run.okCount, 4)
    assert.equal(run.plan.total, 4)
    assert.equal(run.plan.slice.length, 4)
    assert.deepEqual(run.errors, [])
    assert.equal(yields.length, 2, '4 份 / 每 2 份让出一次 = 2 次')
    assert.equal(run.totals.frames, 4)
    assert.equal(run.totals.entries, 8)
    assert.equal(s1.db.prepare('SELECT COUNT(*) AS c FROM entries WHERE tombstone=0').get().c, 8)
    assert.equal(s1.db.prepare('SELECT COUNT(*) AS c FROM frames').get().c, 4)
    // 正常产出对照：另一库用默认 yieldToEventLoop（默认每份让出），关键统计完全相同。
    const paths2 = resolvePaths({ fishRoot, dshHome, dataDir: join(tmp, 'collect-data-2') })
    const s2 = openDb(paths2.db)
    try {
      const run2 = await collectRun({ db: s2.db, paths: paths2, cfg, args: { batchSize: 4 }, isSessionErasureBlocked: () => false })
      assert.equal(run2.ok, true)
      assert.equal(run2.okCount, run.okCount)
      assert.equal(run2.plan.total, run.plan.total)
      assert.equal(run2.totals.frames, run.totals.frames)
      assert.equal(run2.totals.entries, run.totals.entries)
      assert.equal(run2.totals.terms, run.totals.terms)
      assert.equal(run2.totals.entities, run.totals.entities)
      assert.equal(s2.db.prepare('SELECT COUNT(*) AS c FROM entries WHERE tombstone=0').get().c, 8)
    } finally { s2.close() }
    // 再跑一次幂等：全部按指纹跳过，不再让出、不再重复落库。
    const again = await collectRun({ db: s1.db, paths: paths1, cfg, args: { batchSize: 4 }, yieldEvery: 2, yieldFn: async () => { events.push('yield-again') }, isSessionErasureBlocked: () => false })
    assert.equal(again.okCount, 0)
    assert.equal(again.plan.total, 0)
    assert.deepEqual(events.filter((x) => x === 'yield-again'), [])
    assert.equal(s1.db.prepare('SELECT COUNT(*) AS c FROM entries WHERE tombstone=0').get().c, 8)
  } finally { s1.close() }
})

test('importAll：逐份落库后按 yieldEvery 让出，产出与 batchSize 正常；注入假依赖', async () => {
  const ids = ['imp-1', 'imp-2', 'imp-3', 'imp-4', 'imp-5']
  const files = ids.map((id) => ({ id, file: '/fake/' + id, size: 10, mtimeMs: 0 }))
  const events = []
  const result = await importAll({
    paths: { fishRoot: '/fake/fish', cold: '/fake/cold', dshHome: '/fake/home', bridgeHistory: '' },
    isSessionErasureBlocked: () => false,
    db: {},
    features: {},
    channelMap: new Map(),
    listFiles: async () => files,
    copyFile: async (src, coldDir, id) => ({ copy: '/fake/cold/' + id, size: 10, mtimeMs: 0, sha256: 'x' }),
    captureRaw: () => ({ ok: true, record: { sha256: 'x' } }),
    ingest: async (copy, meta) => ({ session: { id: meta.id }, frames: [], stats: { injections: 0, badLines: 0 } }),
    writeThinking: async () => null,
    write: (db, parsed) => {
      events.push('write:' + parsed.session.id)
      return { frames: 1, entries: 2, updated: 0, thinkingShell: 0, terms: 3, entities: 1, skipped: 0, indexed: true }
    },
    knownIds: new Set(),
    batchSize: 5,
    yieldEvery: 2,
    yieldFn: async () => events.push('yield'),
  })
  assert.equal(result.ok, true)
  assert.equal(result.imported, 5)
  assert.equal(result.failed, 0)
  assert.equal(result.batches, 1)
  assert.equal(result.total, 5)
  assert.deepEqual(result.errors, [])
  assert.equal(result.totals.entries, 10)
  assert.equal(result.totals.frames, 5)
  assert.deepEqual(events, [
    'write:imp-1', 'write:imp-2', 'yield',
    'write:imp-3', 'write:imp-4', 'yield',
    'write:imp-5',
  ])
  // 同一输入、yieldEvery=1（0 被归一成 1）：逐份让出，产出不变。
  const events2 = []
  const result2 = await importAll({
    paths: { fishRoot: '/fake/fish', cold: '/fake/cold', dshHome: '/fake/home', bridgeHistory: '' },
    isSessionErasureBlocked: () => false,
    db: {}, features: {}, channelMap: new Map(),
    listFiles: async () => files.slice(0, 3),
    copyFile: async (src, coldDir, id) => ({ copy: '/fake/cold/' + id, size: 10, mtimeMs: 0, sha256: 'x' }),
    captureRaw: () => ({ ok: true, record: { sha256: 'x' } }),
    ingest: async (copy, meta) => ({ session: { id: meta.id }, frames: [], stats: { injections: 0, badLines: 0 } }),
    writeThinking: async () => null,
    write: (db, parsed) => { events2.push('write:' + parsed.session.id); return { frames: 1, entries: 1, indexed: true } },
    knownIds: new Set(), batchSize: 2, yieldEvery: 0,
    yieldFn: async () => events2.push('yield'),
  })
  assert.equal(result2.ok, true)
  assert.equal(result2.imported, 3)
  assert.equal(result2.batches, 2, 'batchSize=2 时 3 份分两批')
  assert.deepEqual(events2, ['write:imp-1', 'yield', 'write:imp-2', 'yield', 'write:imp-3', 'yield'])
})

test('loadBridgeHistoryPool：长历史每 yieldEvery 行 + 每文件让出，池内容与不让出完全一致', async () => {
  const dir = join(tmp, 'bridge-history')
  mkdirSync(dir, { recursive: true })
  const mk = (rows) => rows.map((r) => JSON.stringify(r)).join('\n') + '\n'
  writeFileSync(join(dir, 'a.jsonl'), mk([
    { key: 'group:1', userId: 'u1', plain: '星图怎么画', time: 1000, atUserIds: ['u2', 'u2'] },
    { key: 'private:u3', userId: 'u3', text: '晚饭吃面', time: 2000 },
    { key: 'group:1', userId: 'u4', plain: '明天去公园', time: 3000, atUserIds: [] },
  ]))
  writeFileSync(join(dir, 'b.jsonl'), mk([
    { key: 'group:2', userId: 'u5', plain: '周末看电影', time: 4000 },
    { key: 'private:u6', userId: 'u6', text: '晚安好梦', time: 5000 },
    { key: 'private:u7', userId: 'u7', text: '早上好呀', time: 6000 },
  ]))
  const baseline = await loadBridgeHistoryPool(dir, { yieldFn: null })
  assert.equal(baseline.group.length, 3)
  assert.equal(baseline.private.length, 3)
  assert.deepEqual(baseline.group[0], { userId: 'u1', norm: '星图怎么画', time: 1000, atUserIds: ['u2'] })
  let yields = 0
  const iter = await loadBridgeHistoryPool(dir, { yieldEvery: 2, yieldFn: async () => { yields++ } })
  // 每个文件 split('\\n') 得 4 行（含末尾空行）：行 2、行 4 后各让一次，文件末尾再让一次。
  assert.equal(yields, 6, '两个文件各 3 次让出（含末尾换行与文件收尾）')
  assert.deepEqual(iter, baseline)
  assert.deepEqual(await loadBridgeHistoryPool('', { yieldFn: async () => { throw new Error('空目录不应让出') } }), { group: [], private: [] })
})

test('backfillTrigramsAsync：分批让出，结果与同步 backfillTrigrams 一致，幂等二次为零', async () => {
  const mkText = (id) => sessionText(id, 'C:/work')
  const pathA = join(tmp, 'tri-a.db')
  const pathB = join(tmp, 'tri-b.db')
  const sA = openDb(pathA)
  const sB = openDb(pathB)
  try {
    for (const s of [sA, sB]) {
      ingestSession(s.db, parseSession(mkText('tri-1'), { id: 'tri-1' }))
      ingestSession(s.db, parseSession(mkText('tri-2'), { id: 'tri-2' }))
      s.db.prepare('DELETE FROM trigrams').run()
      assert.equal(s.db.prepare('SELECT COUNT(*) AS c FROM trigrams').get().c, 0)
    }
    const rowCount = sA.db.prepare("SELECT COUNT(*) AS c FROM entries WHERE tombstone=0 AND textNorm != ''").get().c
    assert.equal(rowCount, 4)
    const syncResult = backfillTrigrams(sB.db)
    assert.equal(syncResult.backfilled, rowCount)
    assert.ok(syncResult.terms > 0)
    let yields = 0
    const asyncResult = await backfillTrigramsAsync(sA.db, { batchSize: 1, yieldFn: async () => { yields++ } })
    assert.deepEqual(asyncResult, syncResult)
    assert.equal(yields, rowCount, 'batchSize=1 时每条让出一次')
    const termsA = sA.db.prepare('SELECT term, entry FROM trigrams ORDER BY term, entry').all()
    const termsB = sB.db.prepare('SELECT term, entry FROM trigrams ORDER BY term, entry').all()
    assert.deepEqual(termsA, termsB)
    assert.ok(termsA.length > 0)
    const yieldsBefore = yields
    const again = await backfillTrigramsAsync(sA.db, { batchSize: 1, yieldFn: async () => { yields++ } })
    assert.deepEqual(again, { backfilled: 0, terms: 0 })
    assert.equal(yields, yieldsBefore, '没有缺口不再让出')
  } finally {
    sA.close()
    sB.close()
  }
})
