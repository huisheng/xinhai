/**
 * offsite-drill.test.mjs —— F3（0.6.1）：异地帧库包带上 index.db / seam-texts.db，drill 真验手写本库。
 *
 * 覆盖（需要本机有 7zr/7z；没有则跳过，不假装通过）：
 *   - offsite-upload --kind frames 把快照目录里的 frames.db + index.db + seam-texts.db 一起打包；
 *   - drill-restore 能解出三库并真验 book_docs 可读（默认要验手写本库）；
 *   - 旧式只带 frames.db 的包 drill 默认失败（缺手写本库），显式 --no-books 才跳过；
 *   - 数据真检索仍用随包 index.db。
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
const offsiteScript = fileURLToPath(new URL('../scripts/offsite-upload.mjs', import.meta.url))
const drillScript = fileURLToPath(new URL('../scripts/drill-restore.mjs', import.meta.url))
const TS = 1733452800000
const sevenZip = [process.env.XINHAI_7Z, join(process.env.LOCALAPPDATA ?? '', 'xinhai-tools', '7zr.exe'), 'C:\\Program Files\\7-Zip\\7z.exe']
  .filter(Boolean)
  .find((p) => existsSync(p))
const noZipSkip = sevenZip ? false : '本机没有 7zr/7z，跳过异地包的端到端演练测试'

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
    env: { ...process.env, XINHAI_OFFSITE_PASS: '', ...env },
    timeout: 90_000,
  })
}

function seedFrames(dataDir) {
  mkdirSync(dataDir, { recursive: true })
  const store = openDb(join(dataDir, 'frames.db'))
  const lines = [
    JSON.stringify({ type: 'session', id: 'session-drill', createdAt: TS, cwd: 'C:/x', agentPreset: 'desktop', data: {} }),
    JSON.stringify({ type: 'turn/start', seq: 1, time: TS, data: { turn: 1 } }),
    JSON.stringify({ type: 'user/message', seq: 2, time: TS + 1000, data: { source: { kind: 'user' }, content: [{ type: 'text', text: '记忆库 检索 怎么用' }] } }),
    JSON.stringify({ type: 'assistant/message', seq: 4, time: TS + 2000, data: { turn: 1, message: { content: [{ type: 'text', text: '直接问就行，检索会先找相关记忆。' }] } } }),
  ]
  const res = ingestSession(store.db, parseSession(lines.join('\n'), { id: 'session-drill' }))
  store.close?.()
  assert.equal(res.indexed, true)
  assert.ok(existsSync(join(dataDir, 'index.db')))
}

function makeSeam(dataDir) {
  const db = new DatabaseSync(join(dataDir, 'seam-texts.db'))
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
}

function prepare(root, { withSeam }) {
  const dataDir = join(root, 'xinhai')
  seedFrames(dataDir)
  if (withSeam) makeSeam(dataDir)
  const passFile = join(root, 'pass.txt')
  writeFileSync(passFile, 'drill-pass\n')
  const dest = join(root, 'dest')
  const home = join(root, 'home')
  const fish = join(root, 'fish')
  mkdirSync(home, { recursive: true })
  mkdirSync(fish, { recursive: true })
  return { dataDir, passFile, dest, home, fish }
}

function packFrames(root, ctx) {
  const bak = run(backupScript, ['--data-dir', ctx.dataDir, '--keep', '1', '--label', 'drill'])
  assert.equal(bak.status, 0, bak.stderr || bak.stdout)
  const off = run(offsiteScript, [
    '--data-dir', ctx.dataDir, '--kind', 'frames', '--dest', ctx.dest,
    '--pass-file', ctx.passFile, '--sevenzip', sevenZip, '--keep', '2',
  ])
  assert.equal(off.status, 0, off.stderr || off.stdout)
  const archive = readdirSync(ctx.dest).find((f) => /^xinhai-frames-.*\.7z$/.test(f))
  assert.ok(archive, 'offsite-upload 应产出 xinhai-frames-*.7z')
  return { off, archive: join(ctx.dest, archive) }
}

function drill(root, ctx, archive, extra = []) {
  return run(
    drillScript,
    ['--archive', archive, '--pass-file', ctx.passFile, '--sevenzip', sevenZip, ...extra],
    { DSH_HOME: ctx.home, DSH_FISH_HOME: ctx.fish },
  )
}

test('offsite-upload + drill-restore：帧库包带上 index.db/seam-texts.db，手写本原文验得出', { skip: noZipSkip }, () => {
  const root = mkdtempSync(join(tmpdir(), 'xinhai-drill-seam-'))
  try {
    const ctx = prepare(root, { withSeam: true })
    const { off, archive } = packFrames(root, ctx)
    assert.match(off.stdout, /frames\.db \+ index\.db \+ seam-texts\.db/)

    const res = drill(root, ctx, archive, ['--no-thinking'])
    assert.equal(res.status, 0, res.stdout + res.stderr)
    assert.match(res.stdout, /恢复演练通过/)
    assert.match(res.stdout, /索引库：随包恢复 index\.db/)
    assert.match(res.stdout, /手写本库：seam-texts\.db · 1 篇 · quick_check ok · 首篇可读「手写本首篇正文，可读。」/)
    assert.match(res.stdout, /检索：「记忆库 检索」命中 [1-9]\d* /)
  } finally {
    cleanup(root)
  }
})

test('drill-restore：缺手写本库的旧包默认失败，显式 --no-books 才跳过', { skip: noZipSkip }, () => {
  const root = mkdtempSync(join(tmpdir(), 'xinhai-drill-noseam-'))
  try {
    const ctx = prepare(root, { withSeam: false })
    const { off, archive } = packFrames(root, ctx)
    assert.doesNotMatch(off.stdout, /seam-texts\.db/)

    const strict = drill(root, ctx, archive, ['--no-thinking'])
    assert.equal(strict.status, 1, strict.stdout + strict.stderr)
    assert.match(strict.stdout + strict.stderr, /没带手写本库 seam-texts\.db/)

    const loose = drill(root, ctx, archive, ['--no-thinking', '--no-books'])
    assert.equal(loose.status, 0, loose.stdout + loose.stderr)
    assert.match(loose.stdout, /恢复演练通过/)
    assert.match(loose.stdout, /手写本库：跳过（--no-books/)
  } finally {
    cleanup(root)
  }
})
