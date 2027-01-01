import '../support/hub-store.mjs'
import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { resolveConfig, DEFAULTS } from '../lib/store/config.js'
import { openDb } from '../lib/store/raw/db/db.js'
import { runAction } from '../lib/hub/actions.js'
import { BudgetTracker } from '../lib/hub/budget.js'
import { FileStore } from '../lib/store/settings.js'

const REMOVED = ['nicknameIdAttachEnabled', 'bridgeIdAttachEnabled', 'thinkingReadEnabled']

test('旧配置仍带三个已移除开关：加载忽略、不报错且行为不变', () => {
  const fresh = resolveConfig({})
  for (const value of [true, false]) {
    const legacy = resolveConfig({ features: Object.fromEntries(REMOVED.map((k) => [k, value])) })
    for (const key of REMOVED) {
      assert.equal(Object.hasOwn(fresh.features, key), false, '默认配置不再含 '+key)
      assert.equal(Object.hasOwn(legacy.features, key), false, '旧键不进入解析结果 '+key)
    }
    assert.deepEqual(legacy.features, fresh.features)
  }
  assert.equal(Object.keys(DEFAULTS.features).length, 31)
  assert.equal(Object.values(DEFAULTS.features).filter(Boolean).length, 26)
  const wrapped = resolveConfig({ xinhai: { features: { bridgeIdAttachEnabled: true, nicknameIdAttachEnabled: false, thinkingReadEnabled: true } } })
  assert.deepEqual(wrapped.features, fresh.features)
})

test('旧配置加载后的 list 与干净配置同输出（缺省空库）', () => {
  const tmp = mkdtempSync(join(tmpdir(), 'xinhai-legacy-switches-'))
  const { db, close } = openDb(join(tmp, 'frames.db'))
  try {
    const fresh = resolveConfig({})
    const legacy = resolveConfig({ features: { bridgeIdAttachEnabled: true, nicknameIdAttachEnabled: true, thinkingReadEnabled: true } })
    const run = (cfg) => runAction(db, 'list', {}, new BudgetTracker(DEFAULTS.budget), cfg)
    const pick = (r) => ({ ok: r.ok, status: r.status, text: r.text, hits: r.hits, total: r.total })
    assert.deepEqual(pick(run(legacy)), pick(run(fresh)))
    assert.equal(run(legacy).ok, true)
  } finally { close(); rmSync(tmp, { recursive: true, force: true }) }
})

test('设置覆盖层下次正常保存时剥除三个失效旧键，保留未知字段和其他值', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'xinhai-retired-settings-'))
  try {
    const settingsFile = join(dir, 'settings.json')
    writeFileSync(settingsFile, JSON.stringify({
      features: { recallEnabled: false, nicknameIdAttachEnabled: true, bridgeIdAttachEnabled: true, thinkingReadEnabled: true, thirdPartyFlag: true },
      xinhai: { features: { thinkingReadEnabled: true, keepThis: true }, other: { x: 1 } },
      other: { keep: true },
    }))
    const store = new FileStore({ dir, file: 'settings.json' })
    const got = await store.mutate((current) => ({ ...current, features: { ...current.features, quickPoolEnabled: false } }))
    const onDisk = JSON.parse(readFileSync(settingsFile, 'utf8'))
    for (const target of [got, onDisk]) {
      for (const key of REMOVED) {
        assert.equal(Object.hasOwn(target.features, key), false, '正常保存后顶层旧键应剥除 '+key)
        assert.equal(Object.hasOwn(target.xinhai.features, key), false, '正常保存后嵌套旧键应剥除 '+key)
      }
      assert.equal(target.features.recallEnabled, false)
      assert.equal(target.features.quickPoolEnabled, false)
      assert.equal(target.features.thirdPartyFlag, true)
      assert.equal(target.xinhai.features.keepThis, true)
      assert.deepEqual(target.xinhai.other, { x: 1 })
      assert.deepEqual(target.other, { keep: true })
    }
    const again = await store.mutate((current) => ({ ...current, other: { keep: false } }))
    assert.equal(again.other.keep, false)
    assert.equal(Object.hasOwn(again.features, REMOVED[0]), false)
  } finally { rmSync(dir, { recursive: true, force: true }) }
})
