/**
 * T-111 索引口径版本戳：首建补齐、重开不重复写、版本不符只打标记不覆盖原值、stampIndexBuilt 收口。
 * 全是 meta 元数据，不碰检索行为。
 */

import { test, before, after } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { openDb } from '../lib/store/raw/db/db.js'
import { INDEX_VERSION, ensureIndexMeta, stampIndexBuilt } from '../lib/store/hinge/derive/index-meta.js'

let tmp
before(() => {
  tmp = mkdtempSync(join(tmpdir(), 'xinhai-idxmeta-'))
})
after(() => {
  rmSync(tmp, { recursive: true, force: true })
})

// 阶段 5（T-167）：索引口径键住 index.db 的 index_meta 表（同连接未限定名可解析到 ix）。
const metaOf = (db) =>
  Object.fromEntries(db.prepare('SELECT key, value FROM index_meta').all().map((r) => [String(r.key), String(r.value)]))

test('新库首建补齐版本戳，向量字段留空', () => {
  const store = openDb(join(tmp, 'a.db'))
  const m = metaOf(store.db)
  assert.equal(m['index.version'], String(INDEX_VERSION))
  assert.equal(m['index.termRule'], 'cjk-stop-single+uni+bigram/v1')
  assert.equal(m['index.trigramRule'], 'cjk-3gram/v1')
  assert.equal(m['index.termRef'], 'entries.rowid/v4')
  assert.equal(m['index.embeddingModel'], '')
  assert.equal(m['index.embeddingDim'], '')
  assert.ok(m['index.builtAt'], 'builtAt 必须有值')
  assert.equal(m['index.rebuildNeeded'], undefined)
  store.close()
})

test('重开不重复写 builtAt（幂等，不抖动）', () => {
  const path = join(tmp, 'b.db')
  const s1 = openDb(path)
  const t1 = metaOf(s1.db)['index.builtAt']
  s1.close()
  const s2 = openDb(path)
  const t2 = metaOf(s2.db)['index.builtAt']
  assert.equal(t2, t1)
  assert.equal(metaOf(s2.db)['index.version'], t2 === t1 ? String(INDEX_VERSION) : '')
  s2.close()
})

test('版本不符只打 rebuildNeeded，不覆盖原版本值', () => {
  const store = openDb(join(tmp, 'c.db'))
  // 模拟"库是旧口径建的"
  store.db.prepare("UPDATE index_meta SET value = '999' WHERE key = 'index.version'").run()
  expectRebuildFlag(store.db)
  const m = metaOf(store.db)
  assert.equal(m['index.version'], '999', '不能被新代码静默改写')
  assert.match(m['index.rebuildNeeded'], /999/)
  store.close()
})

function expectRebuildFlag(db) {
  ensureIndexMeta(db)
  assert.equal(metaOf(db)['index.rebuildNeeded'].includes('999'), true)
}

test('stampIndexBuilt 刷新版本与时间并清掉待重建标记', () => {
  const store = openDb(join(tmp, 'd.db'))
  store.db.prepare("UPDATE index_meta SET value = '999' WHERE key = 'index.version'").run()
  ensureIndexMeta(store.db)
  assert.ok(metaOf(store.db)['index.rebuildNeeded'])
  stampIndexBuilt(store.db, { note: 'test-rebuild' })
  const m = metaOf(store.db)
  assert.equal(m['index.version'], String(INDEX_VERSION))
  assert.equal(m['index.rebuildNeeded'], undefined)
  assert.equal(m['index.builtNote'], 'test-rebuild')
  assert.ok(Date.parse(m['index.builtAt']) > 0)
  store.close()
})

test('store.stampIndexBuilt 门面可用（脚本走这条）', () => {
  const store = openDb(join(tmp, 'e.db'))
  assert.equal(typeof store.stampIndexBuilt, 'function')
  assert.equal(store.stampIndexBuilt('script'), true)
  assert.equal(metaOf(store.db)['index.builtNote'], 'script')
  store.close()
})
