import '../support/hub-store.mjs'
/** 第三轮审阅 P1 回归：留档引用计数、采集续跑、离线留档、索引占用、最近月日。 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, mkdirSync, writeFileSync, existsSync, readFileSync, readdirSync, rmSync, unlinkSync, rmdirSync, statSync } from 'node:fs'
import { createHash } from 'node:crypto'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { spawnSync } from 'node:child_process'
import { DatabaseSync } from 'node:sqlite'
import { zstdCompressSync } from 'node:zlib'
import { captureRawSource, listRawVersions, pruneRawArchive, rawArchivePaths } from '../lib/store/raw-archive.js'
import { collectRun, importAll } from '../lib/store/hinge/index.js'
import { openDb } from '../lib/store/raw/db/db.js'
import { resolvePaths, ALL_FEATURES_ON } from '../lib/store/config.js'
import { annotateRelativeDatesDetailed } from '../lib/hub/text/reldate.js'

const TS = 1733452800000
function makeSource(tmp, id) {
  const fishRoot = join(tmp, 'fish-' + id), dshHome = join(tmp, 'home-' + id), dir = join(dshHome, 'sessions', 'cwd-a', id); mkdirSync(dir, { recursive: true })
  const rows = [
    { type: 'session', id, createdAt: TS, cwd: fishRoot, agentPreset: 'desktop', data: {} },
    { type: 'turn/start', seq: 1, time: TS, data: { turn: 1 } },
    { type: 'user/message', seq: 2, time: TS + 1000, data: { source: { kind: 'user' }, content: [{ type: 'text', text: id + ' 原始字节测试' }] } },
    { type: 'assistant/message', seq: 4, time: TS + 2000, data: { turn: 1, message: { content: [{ type: 'text', text: '收到' }] } } },
  ].map(JSON.stringify).join('\n')
  const file = join(dir, 'session.v4.jsonl.zstd'); writeFileSync(file, zstdCompressSync(Buffer.from(rows)))
  return { fishRoot, dshHome, file }
}

test('R08：同字节跨会话共享留档，一个版本到期不删共享原始字节，全部到期才删一次', () => {
  const tmp = mkdtempSync(join(tmpdir(), 'xh-r08-'))
  try {
    const root = join(tmp, 'xinhai'), src = join(tmp, 'same.zst'); writeFileSync(src, 'SAME-SOURCE-BYTES')
    const t0 = new Date('2026-01-01T00:00:00Z'), t1 = new Date('2026-02-01T00:00:00Z')
    const a = captureRawSource({ root, sourcePath: src, sessionId: 's-early', now: t0 })
    const b = captureRawSource({ root, sourcePath: src, sessionId: 's-late', now: t1 })
    assert.equal(a.record.sha256, b.record.sha256)
    const blob = join(rawArchivePaths(root).blobs, a.record.sha256.slice(0, 2), a.record.sha256 + '.zst')
    const first = pruneRawArchive({ root, now: new Date('2027-01-02T00:00:00Z'), retainDays: 365, confirm: true })
    assert.equal(first.ok, true); assert.equal(first.deleted, 1); assert.equal(first.blobsDeleted, 0, 's-late 未到期，不删共享 blob')
    assert.equal(existsSync(blob), true)
    const mid = listRawVersions({ root, now: new Date('2027-01-02T00:00:00Z'), retainDays: 365 })
    assert.deepEqual(mid.versions.map(v => v.sessionId), ['s-late']); assert.equal(mid.versions[0].intact, true)
    const last = pruneRawArchive({ root, now: new Date('2028-02-02T00:00:00Z'), retainDays: 365, confirm: true })
    assert.equal(last.deleted, 1); assert.equal(last.blobsDeleted, 1); assert.equal(existsSync(blob), false)
  } finally { rmSync(tmp, { recursive: true, force: true }) }
})

test('R05：collectRun 不接受旧 offset；逐批取当前未归档的前 N 份，不跳项', async () => {
  const tmp = mkdtempSync(join(tmpdir(), 'xh-r05-'))
  try {
    const src = makeSource(tmp, 's-a')
    const bDir = join(src.dshHome, 'sessions', 'cwd-a', 's-b'); mkdirSync(bDir, { recursive: true })
    const bRows = [
      { type: 'session', id: 's-b', createdAt: TS, cwd: src.fishRoot, agentPreset: 'desktop', data: {} },
      { type: 'turn/start', seq: 1, time: TS, data: { turn: 1 } },
      { type: 'user/message', seq: 2, time: TS + 1000, data: { source: { kind: 'user' }, content: [{ type: 'text', text: '第二份原始字节测试' }] } },
      { type: 'assistant/message', seq: 4, time: TS + 2000, data: { turn: 1, message: { content: [{ type: 'text', text: '收到' }] } } },
    ].map(JSON.stringify).join('\n')
    writeFileSync(join(bDir, 'session.v4.jsonl.zstd'), zstdCompressSync(Buffer.from(bRows)))
    const paths = resolvePaths({ fishRoot: src.fishRoot, dshHome: src.dshHome, dataDir: join(tmp, 'data') })
    const store = openDb(paths.db)
    try {
      const cfg = { features: ALL_FEATURES_ON, collect: { scope: [] }, custom: {} }
      const first = await collectRun({ db: store.db, paths, cfg, args: { batchSize: 1, offset: 1 }, isSessionErasureBlocked: () => false })
      assert.equal(first.ok, true); assert.equal(first.okCount, 1); assert.equal(first.batchSize, 1); assert.equal(first.plan.remaining, 1)
      const second = await collectRun({ db: store.db, paths, cfg, args: { batchSize: 1, offset: 2 }, isSessionErasureBlocked: () => false })
      assert.equal(second.okCount, 1, '第二轮仍取当前未归档的第一份；旧 offset 不会跳过余项')
      const ids = store.db.prepare('SELECT DISTINCT sessionId FROM entries ORDER BY sessionId').all().map(r => r.sessionId)
      assert.deepEqual(ids, ['s-a', 's-b'])
    } finally { store.close() }
  } finally { rmSync(tmp, { recursive: true, force: true }) }
})

test('R09/R10：离线 importAll 也先留档，并拒绝留档与冷存副本哈希不一致', async () => {
  const calls = []; let writes = 0
  const base = {
    db: {}, knownIds: new Map(), paths: { root: 'R', cold: 'C', fishRoot: 'F', dshHome: 'D', channels: '', channelsXinhai: '', bridgeHistory: '' }, features: {},
    isSessionErasureBlocked: () => false,
    listFiles: async () => [{ id: 'sid', file: 'F/sid/session.zst', cwd: 'F', size: 10 }], channelMap: new Map(),
    ingest: async () => ({ stats: { injections: 0, badLines: 0 } }), writeThinking: async () => null, write: () => { writes++; return { frames: 1, entries: 1 } }, yieldFn: async () => {},
  }
  const ok = await importAll({ ...base, captureRaw: (o) => { calls.push(['raw', o.root, o.sourcePath]); return { ok: true, record: { sha256: 'aaa' } } }, copyFile: async () => { calls.push(['copy']); return { copy: 'C/copy', sha256: 'aaa' } } })
  assert.equal(ok.imported, 1); assert.equal(calls[0][0], 'raw'); assert.equal(calls[0][1], 'R'); assert.equal(calls[1][0], 'copy'); assert.equal(writes, 1)
  const bad = await importAll({ ...base, captureRaw: () => ({ ok: true, record: { sha256: 'aaa' } }), copyFile: async () => ({ copy: 'C/copy', sha256: 'bbb' }) })
  assert.equal(bad.imported, 0); assert.equal(bad.failed, 1); assert.match(bad.errors[0], /不一致/); assert.equal(writes, 1, '不一致绝不入库')
})

test('R14：索引库被占用（BUSY）时初始化失败但绝不隔离或改名健康 index.db', () => {
  const dbUrl = new URL('../lib/store/raw/db/db.js', import.meta.url).href
  const child = [
    "import { mkdtempSync, readdirSync, existsSync, rmSync } from 'node:fs'",
    "import { tmpdir } from 'node:os'",
    "import { join } from 'node:path'",
    "import { DatabaseSync } from 'node:sqlite'",
    `const m = await import(${JSON.stringify(dbUrl)})`,
    "const tmp = mkdtempSync(join(tmpdir(), 'xh-r14-child-')); const dbp=join(tmp,'frames.db'), idx=join(tmp,'index.db')",
    "try {",
    "  const a=m.openDb(dbp); a.close(); const lock=new DatabaseSync(idx); lock.exec('PRAGMA busy_timeout=100'); lock.exec('DROP TABLE IF EXISTS terms; BEGIN IMMEDIATE')",
    "  let msg=''; try { const s=m.openDb(dbp); s?.close?.() } catch(e) { msg=e.message }",
    "  const names=readdirSync(tmp); lock.exec('ROLLBACK'); lock.close()",
    "  if (!msg || !/索引库.*初始化失败|locked|busy/i.test(msg) || !existsSync(idx) || names.some(n=>n.includes('.corrupt-'))) { console.error(JSON.stringify({msg,names})); process.exitCode=2 }",
    "  else console.log(JSON.stringify({ msg, quarantined:names.some(n=>n.includes('.corrupt-')), indexExists:existsSync(idx) }))",
    "} finally { setTimeout(()=>{ rmSync(tmp,{recursive:true,force:true}) },500).unref?.() }",
  ].join('\n')
  const r = spawnSync(process.execPath, ['--input-type=module', '-e', child], { encoding: 'utf8', timeout: 20000 })
  assert.equal(r.status, 0, r.stderr + r.stdout)
  const out = JSON.parse(r.stdout.trim().split(/\r?\n/).pop())
  assert.match(out.msg, /索引库.*初始化失败|locked|busy/i); assert.equal(out.indexExists, true); assert.equal(out.quarantined, false)
})

test('R18：月日取离基准日最近的合法日期，跨年两端对称、闰日不硬塞当年', () => {
  const at = (text, base) => { const d = annotateRelativeDatesDetailed(text, base, { maxNotes: 64 }); assert.equal(d.hits.length, 1, text); return d.hits[0].value }
  assert.equal(at('12月25日', '2027-01-01'), '2026-12-25', '刚过的去年底比十一个月后更近')
  assert.equal(at('12月25日', '2026-12-18'), '2026-12-25', '未来数天仍为当年')
  assert.equal(at('1月5日', '2026-12-18'), '2027-01-05')
  assert.equal(at('2月29日', '2027-01-01'), '2028-02-29', '非闰年跳到最近闰年')
  assert.equal(at('2月29日', '2027-03-01'), '2028-02-29', '闰日只选真实存在的日期')
})

function snapshotTree(dir) {
  const out = {}
  const walk = (abs, rel) => {
    for (const ent of readdirSync(abs, { withFileTypes: true }).sort((x, y) => x.name.localeCompare(y.name))) {
      const key = rel ? rel + '/' + ent.name : ent.name
      const at = join(abs, ent.name)
      if (ent.isDirectory()) walk(at, key)
      else out[key] = statSync(at).size + ':' + createHash('sha256').update(readFileSync(at)).digest('hex')
    }
  }
  if (existsSync(dir)) walk(dir, '')
  return out
}

test('R03 低优先：erase-entry confirm 未带 --confirm 明确失败，真清除入口零写（整根目录哈希不变）', () => {
  const root = join(import.meta.dirname, '..')
  const tmp = mkdtempSync(join(tmpdir(), 'xh-r03-'))
  try {
    const dataRoot = join(tmp, 'xinhai'), erasureRoot = join(tmp, 'xinhai-erasure')
    mkdirSync(dataRoot, { recursive: true })
    // 真造一份数据根：有这条待清除条目，去掉 confirm 守卫就真的会改到它/写清除账。
    const store = openDb(join(dataRoot, 'frames.db'))
    try {
      store.db.prepare('INSERT INTO entries (entryId, frameId, sessionId, seq, role, identity, sourceKind, text, textNorm, textHash, tombstone, ts, createdAt) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?)')
        .run('s:1', 'f:1', 'sess_r03', 1, 'inbound', 'owner', 'user', 'R03 待清除正文', 'R03 待清除正文', 'hash-r03', 0, TS, TS)
    } finally { store.close() }
    const args = ['scripts/erase-entry.mjs', 'confirm', '--entry-id', 's:1', '--root', dataRoot, '--erasure-root', erasureRoot]
    const before = snapshotTree(tmp)
    const r = spawnSync(process.execPath, args, { cwd: root, encoding: 'utf8' })
    assert.equal(r.status, 1); assert.match(r.stderr + r.stdout, /--confirm|确认/)
    assert.deepEqual(snapshotTree(tmp), before, '零写：数据根与清除根逐文件字节哈希不变、无新文件')
    assert.equal(existsSync(join(erasureRoot, 'erasure-actions.json')), false, '清除账未创建')
    // 账本已存在时同样一个字节都不许动。
    mkdirSync(erasureRoot, { recursive: true })
    writeFileSync(join(erasureRoot, 'erasure-actions.json'), '{"v":1,"actions":[]}\n')
    const withLedger = snapshotTree(tmp)
    const r2 = spawnSync(process.execPath, args, { cwd: root, encoding: 'utf8' })
    assert.equal(r2.status, 1); assert.match(r2.stderr + r2.stdout, /--confirm|确认/)
    assert.deepEqual(snapshotTree(tmp), withLedger, '已有清除账也零写（未重写、未加锁文件、未新增条目）')
  } finally { rmSync(tmp, { recursive: true, force: true }) }
})
