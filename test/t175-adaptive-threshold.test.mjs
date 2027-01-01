import '../support/hub-store.mjs'
/**
 * T-175：相关度门槛按库规模分档。
 *
 * 纯函数：边界 / 显式覆盖 / 不可枚举记号不污染 DEFAULTS 对比。
 * 集成：search 与 find 在小库用 .12/.6，在 8000+ 库用 .30/1；显式配置仍优先。
 */

import { test, before, after } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { openDb } from '../lib/store/raw/db/db.js'
import { parseSession } from '../lib/store/hinge/process/parse.js'
import { ingestSession } from '../lib/store/hinge/index.js'
import { refreshLibraryMeta, readLibraryMeta } from '../lib/store/state.js'
import { search } from '../lib/hub/scan/exact.js'
import { runAction } from '../lib/hub/actions.js'
import { BudgetTracker } from '../lib/hub/budget.js'
import {
  DEFAULTS,
  ALL_FEATURES_ON,
  RELEVANCE_TIERS,
  relevanceForLibrary,
  relevanceTierFor,
  resolveConfig,
} from '../lib/store/config.js'

let tmp
let store
let db

const line = (obj) => JSON.stringify(obj)
const makeSession = (id, userText, assistantText, ts) =>
  parseSession(
    [
      line({ type: 'session', id, createdAt: ts, cwd: 'C:/x', agentPreset: 'desktop', data: {} }),
      line({ type: 'turn/start', seq: 1, time: ts, data: { turn: 1 } }),
      line({ type: 'user/message', seq: 2, time: ts + 1000, data: { source: { kind: 'user' }, content: [{ type: 'text', text: userText }] } }),
      line({ type: 'assistant/message', seq: 3, time: ts + 2000, data: { turn: 1, message: { content: [{ type: 'text', text: assistantText }] } } }),
    ].join('\n'),
    { id },
  )

const setCount = (n) => {
  if (n == null) refreshLibraryMeta(db)
  else db.prepare("UPDATE meta SET value = ? WHERE key = 'entry_count'").run(String(n))
}
const budget = () => new BudgetTracker(DEFAULTS.budget)
const close = (a, b, eps = 1e-12) => Math.abs(a - b) <= eps

before(() => {
  tmp = mkdtempSync(join(tmpdir(), 'xinhai-t175-'))
  store = openDb(join(tmp, 'frames.db'))
  db = store.db
  ingestSession(db, makeSession('t175-a', '帮我看下星图的环带结构', '好的，环带分内外两层。', 1733452800000))
  ingestSession(db, makeSession('t175-b', '今天中午吃饭了', '记下了。', 1733452810000))
  ingestSession(db, makeSession('t175-c', '星图环带在秋天更清楚，外环偏暖，内环偏冷，轨道倾角变化很小。', '外环偏暖。', 1733452820000))
  ingestSession(db, makeSession('t175-d', '我比较关心环带的宽度和颜色', '记下了。', 1733452830000))
  refreshLibraryMeta(db)
})

after(() => {
  try { store?.close() } catch { /* 已关 */ }
  try { rmSync(tmp, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }) } catch { /* Windows 残留连接 */ }
})

test('T-175 分档表只有 base/full 两档：边界 7999→base、8000→full、非法规模回 base', () => {
  assert.deepEqual(
    RELEVANCE_TIERS.map((t) => ({ id: t.id, minEntries: t.minEntries, minScore: t.minScore, weakBand: t.weakBand, relaxFactor: t.relaxFactor })),
    [
      { id: 'base', minEntries: 0, minScore: 0.12, weakBand: 1.2, relaxFactor: 0.6 },
      { id: 'full', minEntries: 8000, minScore: 0.30, weakBand: 1.4, relaxFactor: 1 },
    ],
  )
  for (const [n, id] of [[1, 'base'], [7999, 'base'], [8000, 'full'], [8775, 'full'], ['9000', 'full']]) {
    assert.equal(relevanceTierFor(n).id, id, `${n} → ${id}`)
  }
  for (const bad of [undefined, null, NaN, Infinity, -1, 0, 'abc', {}]) {
    assert.equal(relevanceTierFor(bad).id, 'base', `非法/空规模回 base：${String(bad)}`)
  }
})

test('T-175 resolveConfig 不破坏 DEFAULTS 对比：显式项藏不可枚举记号，按项优先其余取档', () => {
  const plain = resolveConfig()
  assert.deepEqual(plain.relevance, DEFAULTS.relevance)
  assert.deepEqual(Object.keys(plain.relevance).sort(), Object.keys(DEFAULTS.relevance).sort())
  const marks = Object.getOwnPropertySymbols(plain.relevance)
  assert.equal(marks.length, 1, '仅一个内部记号')
  assert.equal(Object.getOwnPropertyDescriptor(plain.relevance, marks[0]).enumerable, false, '记号不可枚举')
  assert.deepEqual(relevanceForLibrary(plain.relevance, 100), { tier: 'base', minScore: 0.12, weakBand: 1.2, relaxFactor: 0.6 })
  assert.deepEqual(relevanceForLibrary(plain.relevance, 8000), { tier: 'full', minScore: 0.30, weakBand: 1.4, relaxFactor: 1 })

  const one = resolveConfig({ xinhai: { relevance: { minScore: 0.27 } } })
  assert.deepEqual(relevanceForLibrary(one.relevance, 10000), { tier: 'full', minScore: 0.27, weakBand: 1.4, relaxFactor: 1 })
  const two = resolveConfig({ relevance: { weakBand: 1.3, relaxFactor: 0.8 } })
  assert.deepEqual(relevanceForLibrary(two.relevance, 10000), { tier: 'full', minScore: 0.30, weakBand: 1.3, relaxFactor: 0.8 })
  assert.deepEqual(relevanceForLibrary(two.relevance, 100), { tier: 'base', minScore: 0.12, weakBand: 1.3, relaxFactor: 0.8 })
})

test('T-175 relevanceForLibrary：未 resolve 的 raw 对象按自有键认显式；坏值不覆盖档值', () => {
  assert.deepEqual(relevanceForLibrary({ minScore: 0.21 }, 9000), { tier: 'full', minScore: 0.21, weakBand: 1.4, relaxFactor: 1 })
  assert.deepEqual(relevanceForLibrary({ relaxFactor: 0.5 }, 9000), { tier: 'full', minScore: 0.30, weakBand: 1.4, relaxFactor: 0.5 })
  assert.deepEqual(relevanceForLibrary({ minScore: 'bad', weakBand: null }, 9000), { tier: 'full', minScore: 0.30, weakBand: 1.4, relaxFactor: 1 })
  assert.deepEqual(relevanceForLibrary({}, 500), { tier: 'base', minScore: 0.12, weakBand: 1.2, relaxFactor: 0.6 })
  assert.deepEqual(relevanceForLibrary(null, 500), { tier: 'base', minScore: 0.12, weakBand: 1.2, relaxFactor: 0.6 })
})

test('T-175 search：小库默认门槛 .12/.072 四命中；库报 8000+ 默认 .30/.30 收成两命中', () => {
  refreshLibraryMeta(db)
  assert.equal(readLibraryMeta(db).N, 8)
  const small = search(db, '星图环带', { limit: 50, debugInternals: true })
  assert.equal(small.internals.minScore, 0.12)
  assert.ok(close(small.internals.relaxedThreshold, 0.072))
  assert.equal(small.hits.length, 4)
  assert.equal(small.relaxed, false)

  setCount(8000)
  assert.equal(readLibraryMeta(db).N, 8000)
  const full = search(db, '星图环带', { limit: 50, debugInternals: true })
  assert.equal(full.internals.minScore, 0.30)
  assert.ok(close(full.internals.relaxedThreshold, 0.30), '满库档不放宽，门槛不落到 .18')
  assert.equal(full.hits.length, 2, 'gateScore 在 [.12,.30) 的候选被满库档挡住')
  assert.equal(small.hits.length, 4)
  const gates = full.internals.scoredAll.map((s) => s.gateScore)
  assert.equal(gates.filter((g) => g >= 0.30).length, 2)
  assert.equal(gates.filter((g) => g >= 0.12).length, 4)
  assert.equal(full.relaxed, false)
})

test('T-175 search 显式 options：只给 minScore 仍沿用旧 relaxFactor .6；单给 relaxFactor 时门槛仍取满库档', () => {
  setCount(8000)
  const explicit = search(db, '星图环带', { limit: 50, debugInternals: true, minScore: 0.12 })
  assert.equal(explicit.internals.minScore, 0.12)
  assert.ok(close(explicit.internals.relaxedThreshold, 0.072), '显式 minScore 未给 relaxFactor → 旧默认 .6')
  assert.equal(explicit.hits.length, 4, '显式低门槛放回四条')
  const both = search(db, '星图环带', { limit: 50, debugInternals: true, minScore: 0.12, relaxFactor: 0.5 })
  assert.ok(close(both.internals.relaxedThreshold, 0.06))
  const relaxOnly = search(db, '星图环带', { limit: 50, debugInternals: true, relaxFactor: 0.5 })
  assert.equal(relaxOnly.internals.minScore, 0.30)
  assert.ok(close(relaxOnly.internals.relaxedThreshold, 0.15))
  assert.equal(relaxOnly.hits.length, 2)
})

test('T-175 find 动作同口径：小库四条且无弱标；满库两条且压线那条挂勉强对；显式覆盖回四条', () => {
  refreshLibraryMeta(db)
  // 关掉会写回声/使用日志的特征，避免小库那次 find 的回声抬权改变上一次请求的分数。
  const testCfg = { features: { ...ALL_FEATURES_ON, recallBoostEnabled: false, usageLogEnabled: false } }
  const small = runAction(db, 'find', { query: '星图环带' }, budget(), testCfg)
  assert.equal(small.ok, true)
  assert.equal(small.hits.length, 4)
  assert.equal(small.relaxed, false)
  assert.doesNotMatch(small.text, /\[勉强对\]/, '小库 weakBand 1.2 无压线命中')

  setCount(8000)
  const full = runAction(db, 'find', { query: '星图环带' }, budget(), testCfg)
  assert.equal(full.ok, true)
  assert.equal(full.hits.length, 2)
  assert.equal(full.relaxed, false)
  assert.ok(full.hits.some((h) => h.gateScore >= 0.30 && h.gateScore < 0.30 * 1.4), '应有一条位于满库弱带')
  assert.match(full.text, /\[勉强对\]/, '满库 weakBand 1.4 的压线标生效')

  const explicit = runAction(db, 'find', { query: '星图环带' }, budget(), {
    ...testCfg,
    relevance: { minScore: 0.12, weakBand: 1.2, relaxFactor: 0.6 },
  })
  assert.equal(explicit.ok, true)
  assert.equal(explicit.hits.length, 4, '显式写的三个门槛项仍优先于档值')
  assert.doesNotMatch(explicit.text, /\[勉强对\]/)
})
