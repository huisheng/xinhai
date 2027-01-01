import { test } from 'node:test'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { DatabaseSync } from 'node:sqlite'
import { fileURLToPath } from 'node:url'

const script = fileURLToPath(new URL('../scripts/backup-db.mjs', import.meta.url))

function makeDb(path) {
  const db = new DatabaseSync(path)
  db.exec('CREATE TABLE t (id INTEGER PRIMARY KEY, v TEXT)')
  db.exec("INSERT INTO t (v) VALUES ('x')")
  db.close()
}

function run(dataDir, keep, label) {
  const r = spawnSync(process.execPath, ['--experimental-sqlite', '--no-warnings', script, '--data-dir', dataDir, '--keep', String(keep), '--label', label], { encoding: 'utf8' })
  assert.equal(r.status, 0, r.stderr)
  return r.stdout
}

test('备份保留按标签分池：daily 与 weekly 各数各的，互不删', () => {
  const root = mkdtempSync(join(tmpdir(), 'xinhai-backup-keep-'))
  try {
    const dataDir = join(root, 'xinhai')
    mkdirSync(dataDir, { recursive: true })
    makeDb(join(dataDir, 'frames.db'))

    // 先来一份周快照，再来三份日常
    run(dataDir, 2, 'weekly')
    run(dataDir, 7, 'daily')
    run(dataDir, 7, 'daily')
    const out = run(dataDir, 7, 'daily')

    const names = readdirSync(join(dataDir, 'backup'))
    const weekly = names.filter((n) => /-weekly(-\d+)?$/.test(n))
    const daily = names.filter((n) => /-daily(-\d+)?$/.test(n))
    assert.equal(weekly.length, 1, 'daily 的保留不该动到 weekly')
    assert.equal(daily.length, 3, 'daily 未超上限时不该删')
    assert.match(out, /只数 -daily 这类/)

    // 再压到 1：只删 daily，weekly 还在
    run(dataDir, 1, 'daily')
    const after = readdirSync(join(dataDir, 'backup'))
    assert.equal(after.filter((n) => /-daily(-\d+)?$/.test(n)).length, 1)
    assert.equal(after.filter((n) => /-weekly(-\d+)?$/.test(n)).length, 1)
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('备份保留 keep 0：不清理任何快照', () => {
  const root = mkdtempSync(join(tmpdir(), 'xinhai-backup-keep0-'))
  try {
    const dataDir = join(root, 'xinhai')
    mkdirSync(dataDir, { recursive: true })
    makeDb(join(dataDir, 'frames.db'))
    run(dataDir, 0, 'manual')
    run(dataDir, 0, 'manual')
    const names = readdirSync(join(dataDir, 'backup')).filter((n) => /-manual(-\d+)?$/.test(n))
    assert.equal(names.length, 2)
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})
