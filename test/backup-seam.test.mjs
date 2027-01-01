/**
 * backup-seam.test.mjs —— F3（0.6.1）：备份/周巡检把手写本原文库与索引库纳入同一条备份链。
 *
 * 覆盖：
 *   - backup-db 快照目录里同时有 frames.db / index.db / seam-texts.db，三份都可打开且 quick_check ok；
 *   - seam-texts.db 坏掉时 backup-db 不能假装成功：删掉这份快照、exit 1（手写本原文不可从帧库重建）；
 *   - weekly-maintenance [3/4] 对 index.db 做 quick_check、对 seam-texts.db 做存在 + quick_check + book_docs 计数；
 *   - 缺 seam-texts.db 或索引库坏时 weekly 判本地故障（exit 1），不能一路报「全部正常」。
 */

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { DatabaseSync } from 'node:sqlite'
import { openDb } from '../lib/store/raw/db/db.js'
import { parseSession } from '../lib/store/hinge/process/parse.js'
import { ingestSession } from '../lib/store/hinge/index.js'

const node = process.execPath
const backupScript = fileURLToPath(new URL('../scripts/backup-db.mjs', import.meta.url))
const weeklyScript = fileURLToPath(new URL('../scripts/weekly-maintenance.mjs', import.meta.url))
const TS = 1733452800000

function cleanup(dir) {
  try {
    rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 })
  } catch {
    /* Windows 上偶发文件句柄晚释放，不掩盖测试结论 */
  }
}

function run(script, argv, env = {}) {
  return spawnSync(node, ['--experimental-sqlite', '--no-warnings', script, ...argv], {
    encoding: 'utf8',
    env: { ...process.env, ...env },
    timeout: 60_000,
  })
}

function seedFrames(dataDir) {
  mkdirSync(dataDir, { recursive: true })
  const store = openDb(join(dataDir, 'frames.db'))
  const lines = [
    JSON.stringify({ type: 'session', id: 'session-seam', createdAt: TS, cwd: 'C:/x', agentPreset: 'desktop', data: {} }),
    JSON.stringify({ type: 'turn/start', seq: 1, time: TS, data: { turn: 1 } }),
    JSON.stringify({ type: 'user/message', seq: 2, time: TS + 1000, data: { source: { kind: 'user' }, content: [{ type: 'text', text: '备份链测试消息' }] } }),
    JSON.stringify({ type: 'assistant/message', seq: 4, time: TS + 2000, data: { turn: 1, message: { content: [{ type: 'text', text: '收到，备份链要包含手写本库。' }] } } }),
  ]
  const res = ingestSession(store.db, parseSession(lines.join('\n'), { id: 'session-seam' }))
  store.close?.()
  assert.equal(res.indexed, true)
  assert.ok(existsSync(join(dataDir, 'index.db')), 'openDb 应已建 index.db')
}

function makeSeam(dataDir) {
  const file = join(dataDir, 'seam-texts.db')
  const db = new DatabaseSync(file)
  db.exec(`CREATE TABLE book_docs (
    room TEXT NOT NULL,
    path TEXT NOT NULL,
    name TEXT NOT NULL,
    date TEXT,
    size INTEGER,
    hash TEXT,
    mtime INTEGER,
    ingestedAt TEXT,
    stale INTEGER NOT NULL DEFAULT 0,
    text TEXT,
    PRIMARY KEY (room, path)
  )`)
  db.prepare('INSERT INTO book_docs (room, path, name, text) VALUES (?,?,?,?)').run('room', 'a.md', 'a.md', '手写本首篇正文，可读。')
  db.close()
  return file
}

function backupDirs(dataDir) {
  const root = join(dataDir, 'backup')
  if (!existsSync(root)) return []
  return readdirSync(root).filter((x) => x.startsWith('frames.db-'))
}

test('backup-db：快照同目录包含 frames/index/seam 三库并各自 quick_check', () => {
  const root = mkdtempSync(join(tmpdir(), 'xinhai-seam-bak-'))
  try {
    const dataDir = join(root, 'xinhai')
    seedFrames(dataDir)
    makeSeam(dataDir)
    const res = run(backupScript, ['--data-dir', dataDir, '--keep', '3', '--label', 'seamtest'])
    assert.equal(res.status, 0, res.stderr || res.stdout)
    assert.match(res.stdout, /快照完成：/)
    assert.match(res.stdout, /手写本库快照完成：/)
    assert.match(res.stdout, /索引快照完成：/)
    const dirs = backupDirs(dataDir)
    assert.equal(dirs.length, 1)
    const snap = join(dataDir, 'backup', dirs[0])
    for (const f of ['frames.db', 'index.db', 'seam-texts.db']) {
      assert.ok(existsSync(join(snap, f)), `快照里应有 ${f}`)
    }
    const seam = new DatabaseSync(join(snap, 'seam-texts.db'), { readOnly: true })
    try {
      assert.equal(Object.values(seam.prepare('PRAGMA quick_check').get() ?? {})[0], 'ok')
      assert.equal(seam.prepare('SELECT COUNT(*) c FROM book_docs').get().c, 1)
    } finally {
      seam.close()
    }
  } finally {
    cleanup(root)
  }
})

test('backup-db：手写本库坏时删快照并 exit 1，不留半份成功备份', () => {
  const root = mkdtempSync(join(tmpdir(), 'xinhai-seam-bad-'))
  try {
    const dataDir = join(root, 'xinhai')
    seedFrames(dataDir)
    writeFileSync(join(dataDir, 'seam-texts.db'), Buffer.alloc(4096, 0xff))
    const res = run(backupScript, ['--data-dir', dataDir, '--keep', '3', '--label', 'seamtest'])
    assert.equal(res.status, 1, res.stderr || res.stdout)
    assert.match(res.stdout + res.stderr, /手写本库快照失败/)
    assert.match(res.stdout + res.stderr, /已删除这份不完整快照/)
    assert.deepEqual(backupDirs(dataDir), [])
  } finally {
    cleanup(root)
  }
})

test('weekly-maintenance：手写本库与索引库都完好时巡检全绿', () => {
  const root = mkdtempSync(join(tmpdir(), 'xinhai-seam-weekly-'))
  try {
    const dataDir = join(root, 'xinhai')
    const dshHome = join(root, 'dsh')
    mkdirSync(dshHome, { recursive: true })
    seedFrames(dataDir)
    makeSeam(dataDir)
    const res = run(
      weeklyScript,
      ['--data-dir', dataDir, '--dsh-home', dshHome, '--no-offsite', '--keep', '1'],
      { DSH_HOME: dshHome, DSH_FISH_HOME: root },
    )
    assert.equal(res.status, 0, res.stdout + res.stderr)
    assert.match(res.stdout, /索引 quick_check ok/)
    assert.match(res.stdout, /手写本库 seam-texts\.db：1 篇 · quick_check ok/)
    assert.match(res.stdout, /巡检结束：全部正常/)
  } finally {
    cleanup(root)
  }
})

test('weekly-maintenance：缺 seam-texts.db 判本地故障（exit 1）', () => {
  const root = mkdtempSync(join(tmpdir(), 'xinhai-seam-missing-'))
  try {
    const dataDir = join(root, 'xinhai')
    const dshHome = join(root, 'dsh')
    mkdirSync(dshHome, { recursive: true })
    seedFrames(dataDir)
    const res = run(
      weeklyScript,
      ['--data-dir', dataDir, '--dsh-home', dshHome, '--no-offsite', '--keep', '1'],
      { DSH_HOME: dshHome, DSH_FISH_HOME: root },
    )
    assert.equal(res.status, 1, res.stdout + res.stderr)
    assert.match(res.stdout, /手写本库不存在/)
    assert.match(res.stdout, /有异常/)
  } finally {
    cleanup(root)
  }
})

test('weekly-maintenance：index.db 坏时索引 quick_check 判失败（exit 1）', () => {
  const root = mkdtempSync(join(tmpdir(), 'xinhai-seam-badix-'))
  try {
    const dataDir = join(root, 'xinhai')
    const dshHome = join(root, 'dsh')
    mkdirSync(dshHome, { recursive: true })
    seedFrames(dataDir)
    makeSeam(dataDir)
    writeFileSync(join(dataDir, 'index.db'), Buffer.alloc(4096, 0xff))
    for (const suffix of ['-wal', '-shm']) rmSync(join(dataDir, `index.db${suffix}`), { force: true })
    const res = run(
      weeklyScript,
      ['--data-dir', dataDir, '--dsh-home', dshHome, '--no-offsite', '--keep', '1'],
      { DSH_HOME: dshHome, DSH_FISH_HOME: root },
    )
    assert.equal(res.status, 1, res.stdout + res.stderr)
    assert.match(res.stdout, /索引 quick_check (未过|打不开)/)
    assert.match(res.stdout, /手写本库 seam-texts\.db：1 篇 · quick_check ok/)
  } finally {
    cleanup(root)
  }
})
