/**
 * collect-skips-store.test.mjs —— 采集范围留痕落账回归。
 *
 * 口径：同一会话多轮被排除只留一行、hits 累加、reason/cwd/size 取最新；
 * 坏输入（空 id / 非数组）不落账也不抛，留痕不能反过来阻断采集。
 */

import { test, before, after } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { openDb } from '../lib/store/raw/db/db.js'
import { recordCollectSkips } from '../lib/store/hinge/intake/skips.js'

let tmp
before(() => {
  tmp = mkdtempSync(join(tmpdir(), 'xinhai-skips-'))
})
after(() => {
  rmSync(tmp, { recursive: true, force: true })
})

function rows(db) {
  return db.prepare('SELECT * FROM collect_skips ORDER BY sessionId').all()
}

test('同一会话多轮只留一行，hits 累加，字段取最新', () => {
  const { db, close } = openDb(join(tmp, 's1.db'))
  try {
    const t1 = 1_700_000_000_000
    assert.equal(recordCollectSkips(db, [{ id: 'session-a', reason: 'out-of-scope', cwd: 'c:/x', size: 100 }], t1), 1)
    assert.equal(recordCollectSkips(db, [{ id: 'session-a', reason: 'cwd-missing', cwd: '', size: 120 }], t1 + 1000), 1)
    const r = rows(db)
    assert.equal(r.length, 1)
    assert.equal(r[0].sessionId, 'session-a')
    assert.equal(r[0].reason, 'cwd-missing')
    assert.equal(r[0].cwd, '')
    assert.equal(r[0].size, 120)
    assert.equal(r[0].hits, 2)
    assert.equal(r[0].firstAt, t1)
    assert.equal(r[0].lastAt, t1 + 1000)
  } finally {
    close()
  }
})

test('多个会话分别落账', () => {
  const { db, close } = openDb(join(tmp, 's2.db'))
  try {
    recordCollectSkips(db, [
      { id: 'session-a', reason: 'out-of-scope', cwd: 'c:/x' },
      { id: 'session-b', reason: 'out-of-scope', cwd: 'c:/y' },
      { id: 'session-c', reason: 'cwd-missing', cwd: '' },
    ])
    assert.deepEqual(rows(db).map((r) => r.sessionId), ['session-a', 'session-b', 'session-c'])
  } finally {
    close()
  }
})

test('空数组 / 非数组 / 空 id 不落账也不抛', () => {
  const { db, close } = openDb(join(tmp, 's3.db'))
  try {
    assert.equal(recordCollectSkips(db, []), 0)
    assert.equal(recordCollectSkips(db, null), 0)
    assert.equal(recordCollectSkips(db, [null, {}, { id: '   ' }]), 0)
    assert.equal(rows(db).length, 0)
  } finally {
    close()
  }
})
