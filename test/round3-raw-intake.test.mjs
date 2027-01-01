/** 第三轮：正式采集链路自动写入原始留档（整份源字节），失败不得把本份内容写成已采。 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, existsSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createHash } from 'node:crypto'
import { zstdCompressSync } from 'node:zlib'
import { resolvePaths, ALL_FEATURES_ON } from '../lib/store/config.js'
import { openDb } from '../lib/store/raw/db/db.js'
import { collectRun } from '../lib/store/hinge/index.js'
import { listRawVersions, rawArchivePaths, RAW_CLEAN_RULE_VERSION } from '../lib/store/raw-archive.js'

const TS = 1733452800000
function makeSource(tmp, id) {
  const fishRoot = join(tmp, 'fish-' + id), dshHome = join(tmp, 'home-' + id)
  const dir = join(dshHome, 'sessions', 'cwd-a', id); mkdirSync(dir, { recursive: true })
  const lines = [
    { type: 'session', id, createdAt: TS, cwd: fishRoot, agentPreset: 'desktop', data: {} },
    { type: 'turn/start', seq: 1, time: TS, data: { turn: 1 } },
    { type: 'user/message', seq: 2, time: TS + 1000, data: { source: { kind: 'user' }, content: [{ type: 'text', text: id + ' 原始留档测试' }] } },
    { type: 'assistant/message', seq: 4, time: TS + 2000, data: { turn: 1, message: { content: [{ type: 'text', text: '收到' }] } } },
  ].map(JSON.stringify).join('\n')
  const file = join(dir, 'session.v4.jsonl.zstd'); const bytes = zstdCompressSync(Buffer.from(lines)); writeFileSync(file, bytes)
  return { fishRoot, dshHome, file, bytes }
}
const cfg = { features: ALL_FEATURES_ON, collect: { scope: [] }, custom: {} }

test('collectRun 自动留档整份源字节、元数据带规则版本，重复采集幂等', async () => {
  const tmp = mkdtempSync(join(tmpdir(), 'xinhai-r3-intake-'))
  try {
    const src = makeSource(tmp, 's-raw'); const paths = resolvePaths({ fishRoot: src.fishRoot, dshHome: src.dshHome, dataDir: join(tmp, 'data') }); const s = openDb(paths.db)
    try {
      const run = await collectRun({ db: s.db, paths, cfg, args: { batchSize: 4 }, isSessionErasureBlocked: () => false })
      assert.equal(run.ok, true); assert.equal(run.okCount, 1); assert.deepEqual(run.errors, [])
      const l = listRawVersions({ root: paths.root, retainDays: 0 })
      assert.equal(l.versions.length, 1)
      const v = l.versions[0]; const sha = createHash('sha256').update(src.bytes).digest('hex')
      assert.equal(v.sha256, sha); assert.equal(v.bytes, src.bytes.length); assert.equal(v.sessionId, 's-raw'); assert.equal(v.cleanVersion, RAW_CLEAN_RULE_VERSION); assert.equal(v.wholeFile === undefined || v.wholeFile === true, true)
      assert.deepEqual(readFileSync(rawArchivePaths(paths.root).blobs + '/' + sha.slice(0,2) + '/' + sha + '.zst'), src.bytes)
      const again = await collectRun({ db: s.db, paths, cfg, args: { batchSize: 4 }, isSessionErasureBlocked: () => false })
      assert.equal(again.okCount, 0); assert.equal(listRawVersions({ root: paths.root, retainDays: 0 }).versions.length, 1)
    } finally { s.close() }
  } finally { rmSync(tmp, { recursive: true, force: true }) }
})

test('原始留档失败：本份中止、不入库、不创建冷存副本，下一份照常', async () => {
  const tmp = mkdtempSync(join(tmpdir(), 'xinhai-r3-intake-fail-'))
  try {
    const src = makeSource(tmp, 's-fail'); const paths = resolvePaths({ fishRoot: src.fishRoot, dshHome: src.dshHome, dataDir: join(tmp, 'data') }); const s = openDb(paths.db)
    try {
      const run = await collectRun({ db: s.db, paths, cfg, args: { batchSize: 4 }, captureRaw: () => ({ ok: false, error: 'simulated archive failure' }), isSessionErasureBlocked: () => false })
      assert.equal(run.ok, true); assert.equal(run.okCount, 0); assert.equal(run.errors.length, 1); assert.ok(run.errors[0].includes('原始留档失败'))
      assert.equal(s.db.prepare('SELECT COUNT(*) AS c FROM entries').get().c, 0)
      assert.equal(s.db.prepare('SELECT COUNT(*) AS c FROM frames').get().c, 0)
      assert.equal(existsSync(join(paths.cold, 's-fail')), false)
    } finally { s.close() }
  } finally { rmSync(tmp, { recursive: true, force: true }) }
})
