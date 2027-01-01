/**
 * cli-index-stamp.test.mjs —— F2（0.6.1）：索引写失败后，import-all / rebuild-from-cold 收尾不得
 * 无条件 stampIndexBuilt 把 index-stale 洗成 ok；CLI 汇总要显式报 indexFailed / indexError。
 *
 * 只写临时目录（mkdtemp），spawn 脚本时带隔离 DSH_FISH_HOME / DSH_HOME，不碰现役库。
 */

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { zstdCompressSync } from 'node:zlib'
import { openDb } from '../lib/store/raw/db/db.js'
import { parseSession } from '../lib/store/hinge/process/parse.js'
import { ingestSession } from '../lib/store/hinge/index.js'
import { indexGate } from '../lib/store/hinge/derive/index-gate.js'
import { readIndexMetaMap, readIndexedThrough, sourceSnapshot } from '../lib/store/hinge/derive/watermark.js'

const importScript = fileURLToPath(new URL('../scripts/import-all.mjs', import.meta.url))
const rebuildColdScript = fileURLToPath(new URL('../scripts/rebuild-from-cold.mjs', import.meta.url))
const rebuildIndexScript = fileURLToPath(new URL('../scripts/rebuild-index.mjs', import.meta.url))
const TRIGGER = "CREATE TRIGGER ix.block_terms BEFORE INSERT ON terms BEGIN SELECT RAISE(ABORT, 'inject-index-fail'); END"

function sessionText(id, cwd = 'C:/work') {
  const ts = 1733452800000
  return [
    JSON.stringify({ type: 'session', id, createdAt: ts, cwd, agentPreset: 'desktop', data: {} }),
    JSON.stringify({ type: 'turn/start', seq: 1, time: ts, data: { turn: 1 } }),
    JSON.stringify({ type: 'user/message', seq: 2, time: ts + 1000, data: { source: { kind: 'user' }, content: [{ type: 'text', text: '星图环带分内外两层怎么区分' }] } }),
    JSON.stringify({ type: 'assistant/message', seq: 4, time: ts + 2000, data: { turn: 1, message: { content: [{ type: 'text', text: '内环偏冷色，外环偏暖色。' }] } } }),
  ].join('\n')
}

function writeSession(dir, id, cwd = 'C:/work') {
  mkdirSync(dir, { recursive: true })
  writeFileSync(join(dir, 'session.v4.jsonl.zstd'), zstdCompressSync(Buffer.from(sessionText(id, cwd))))
}

function isolateEnv(root, extra = {}) {
  return {
    ...process.env,
    DSH_FISH_HOME: join(root, 'iso-fish'),
    DSH_HOME: join(root, 'iso-home'),
    ...extra,
  }
}

/**
 * 先健康地落一份会话（让倒排里已有词项、水位有效），使后续失败态是 index-stale 而不是「倒排空」。
 * 否则 index-missing 的优先序会盖过 stale，测不出 stamp 洗白。
 */
function seedDbFile(dbPath, id = 'session-f2-seed') {
  const store = openDb(dbPath)
  try {
    const res = ingestSession(store.db, parseSession(sessionText(id), { id }))
    assert.equal(res.indexed, true)
  } finally {
    store.close()
  }
}

function seedHealthy(dataDir, id = 'session-f2-seed') {
  mkdirSync(dataDir, { recursive: true })
  seedDbFile(join(dataDir, 'frames.db'), id)
}

/** 装 trigger 卡住所有倒排写入（此时库内已有词项，失败后应为 index-stale）。 */
function installFailTrigger(dataDir) {
  const store = openDb(join(dataDir, 'frames.db'))
  try {
    store.db.exec(TRIGGER)
  } finally {
    store.close()
  }
}

test('F2 import-all：索引写失败 → 汇总带 indexFailed/indexError、不 stamp、闸门保持 index-stale；清障后 rebuild 回快路', () => {
  const root = mkdtempSync(join(tmpdir(), 'xinhai-f2-import-'))
  try {
    const dataDir = join(root, 'xinhai')
    const dshHome = join(root, 'dsh')
    const fishRoot = join(root, 'fish')
    writeSession(join(dshHome, 'sessions', 'ws', 'session-f2-import'), 'session-f2-import')
    mkdirSync(fishRoot, { recursive: true })
    seedHealthy(dataDir)
    installFailTrigger(dataDir)

    const r = spawnSync(
      process.execPath,
      ['--experimental-sqlite', '--no-warnings', importScript, '--fish-root', fishRoot, '--dsh-home', dshHome, '--data-dir', dataDir, '--scope', 'C:/work', '--batch-size', '1'],
      { encoding: 'utf8', env: isolateEnv(root) },
    )
    assert.equal(r.status, 0, r.stderr || r.stdout)
    assert.match(r.stdout, /索引未跟上 1/, r.stdout)
    assert.match(r.stdout, /inject-index-fail/, r.stdout)
    assert.match(r.stdout, /跳过索引版本戳刷新/, r.stdout)

    const store = openDb(join(dataDir, 'frames.db'))
    const { db } = store
    try {
      assert.equal(db.prepare('SELECT COUNT(*) c FROM entries').get().c, 4, '原文照落（种子 2 + 新采 2）')
      assert.equal(indexGate(db).code, 'index-stale', 'stamp 没被调用：闸门仍指着旧水位')
      assert.ok(readIndexedThrough(db).rev < sourceSnapshot(db).rev)
      const meta = readIndexMetaMap(db)
      assert.ok(!String(meta.get('index.builtNote') ?? '').includes('import-all'), `不应写 import-all 版本戳：${meta.get('index.builtNote')}`)
      db.exec('DROP TRIGGER ix.block_terms')
    } finally {
      store.close()
    }

    // 清障后手动重建：水位追平，回快路。
    const rb = spawnSync(
      process.execPath,
      ['--experimental-sqlite', '--no-warnings', rebuildIndexScript, '--db', join(dataDir, 'frames.db'), '--index', join(dataDir, 'index.db')],
      { encoding: 'utf8', env: isolateEnv(root) },
    )
    assert.equal(rb.status, 0, rb.stderr || rb.stdout)
    const clean = openDb(join(dataDir, 'frames.db'))
    try {
      assert.equal(indexGate(clean.db).ok, true)
    } finally {
      clean.close()
    }
  } finally {
    rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 })
  }
})

test('F2 import-all：健康导入仍正常 stamp（防止修过头）', () => {
  const root = mkdtempSync(join(tmpdir(), 'xinhai-f2-ok-'))
  try {
    const dataDir = join(root, 'xinhai')
    const dshHome = join(root, 'dsh')
    const fishRoot = join(root, 'fish')
    writeSession(join(dshHome, 'sessions', 'ws', 'session-f2-ok'), 'session-f2-ok')
    mkdirSync(fishRoot, { recursive: true })

    const r = spawnSync(
      process.execPath,
      ['--experimental-sqlite', '--no-warnings', importScript, '--fish-root', fishRoot, '--dsh-home', dshHome, '--data-dir', dataDir, '--scope', 'C:/work'],
      { encoding: 'utf8', env: isolateEnv(root) },
    )
    assert.equal(r.status, 0, r.stderr || r.stdout)
    assert.match(r.stdout, /索引未跟上 0/)
    assert.doesNotMatch(r.stdout, /跳过索引版本戳刷新/)

    const store = openDb(join(dataDir, 'frames.db'))
    try {
      assert.equal(indexGate(store.db).ok, true)
      assert.match(String(readIndexMetaMap(store.db).get('index.builtNote') ?? ''), /import-all \+1/)
    } finally {
      store.close()
    }
  } finally {
    rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 })
  }
})

test('F2 rebuild-from-cold：索引写失败 → 汇总显示 未跟上 1 / indexError，不 stamp、闸门保持 index-stale', () => {
  const root = mkdtempSync(join(tmpdir(), 'xinhai-f2-cold-'))
  try {
    const dataDir = join(root, 'xinhai')
    const coldDir = join(root, 'cold')
    const fishRoot = join(root, 'fish')
    const targetDb = join(root, 'cold-rebuild.db')
    const dshHome = join(root, 'dsh')
    writeSession(join(coldDir, 'session-f2-cold'), 'session-f2-cold')
    mkdirSync(fishRoot, { recursive: true })
    mkdirSync(dshHome, { recursive: true })

    // 目标库先有一份健康数据（倒排已有词项），再装 trigger；重建新增的会话写索引失败。
    seedDbFile(targetDb, 'session-f2-seed')
    const pre = openDb(targetDb)
    try {
      pre.db.exec(TRIGGER)
    } finally {
      pre.close()
    }

    const r = spawnSync(
      process.execPath,
      ['--experimental-sqlite', '--no-warnings', rebuildColdScript, '--fish-root', fishRoot, '--data-dir', dataDir, '--cold', coldDir, '--db', targetDb, '--compare', join(root, 'no-such-baseline.db')],
      { encoding: 'utf8', env: isolateEnv(root, { DSH_HOME: dshHome }) },
    )
    assert.equal(r.status, 0, r.stderr || r.stdout)
    assert.match(r.stdout, /索引：已跟上 0 份 · 未跟上 1/, r.stdout)
    assert.match(r.stdout, /inject-index-fail/, r.stdout)
    assert.match(r.stdout, /重建结果：会话 2 · 帧 2 · 导入 1 份/, r.stdout)
    assert.match(r.stdout, /跳过索引版本戳刷新/, r.stdout)

    const store = openDb(targetDb)
    try {
      assert.equal(store.db.prepare('SELECT COUNT(*) c FROM entries').get().c, 4)
      assert.equal(indexGate(store.db).code, 'index-stale')
      assert.ok(readIndexedThrough(store.db).rev < sourceSnapshot(store.db).rev)
      assert.ok(!String(readIndexMetaMap(store.db).get('index.builtNote') ?? '').includes('rebuild-from-cold'))
    } finally {
      store.close()
    }
  } finally {
    rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 })
  }
})
