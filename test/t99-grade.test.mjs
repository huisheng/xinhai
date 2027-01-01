import '../support/hub-store.mjs'
/**
 * T-99 弱命中分档出口：只降措辞，不改命中、顺序、status 或分数。
 */

import { test, before, after } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { openDb } from '../lib/store/raw/db/db.js'
import { parseSession } from '../lib/store/hinge/process/parse.js'
import { ingestSession } from '../lib/store/hinge/index.js'
import { refreshLibraryMeta } from '../lib/store/state.js'
import { search } from '../lib/hub/scan/exact.js'
import { runAction, findEvidenceGrade, findEvidenceNotice, hitVerdict } from '../lib/hub/actions.js'
import { BudgetTracker } from '../lib/hub/budget.js'
import { DEFAULTS, ALL_FEATURES_ON } from '../lib/store/config.js'

let tmp
let store
let db

const line = (obj) => JSON.stringify(obj)
const makeSession = (id, userText, assistantText, ts) => parseSession([
  line({ type: 'session', id, createdAt: ts, cwd: 'C:/x', agentPreset: 'desktop', data: {} }),
  line({ type: 'turn/start', seq: 1, time: ts, data: { turn: 1 } }),
  line({ type: 'user/message', seq: 2, time: ts + 1000, data: { source: { kind: 'user' }, content: [{ type: 'text', text: userText }] } }),
  line({ type: 'assistant/message', seq: 3, time: ts + 2000, data: { turn: 1, message: { content: [{ type: 'text', text: assistantText }] } } }),
].join('\n'), { id })

const features = (more = {}) => ({ ...ALL_FEATURES_ON, recallBoostEnabled: false, usageLogEnabled: false, ...more })
const budget = () => new BudgetTracker(DEFAULTS.budget)

before(() => {
  tmp = mkdtempSync(join(tmpdir(), 'xinhai-t99-'))
  store = openDb(join(tmp, 'frames.db'))
  db = store.db
  ingestSession(db, makeSession('t99-a', '帮我看下星图的环带结构', '好的，环带分内外两层。', 1733452800000))
  ingestSession(db, makeSession('t99-b', '今天中午吃饭了', '记下了。', 1733452810000))
  ingestSession(db, makeSession('t99-c', '星图环带在秋天更清楚，外环偏暖，内环偏冷，轨道倾角变化很小。', '外环偏暖。', 1733452820000))
  ingestSession(db, makeSession('t99-d', '我比较关心环带的宽度和颜色', '记下了。', 1733452830000))
  refreshLibraryMeta(db)
})

after(() => {
  try { store?.close() } catch { /* 已关 */ }
  try { rmSync(tmp, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }) } catch { /* Windows 残留连接 */ }
})

const one = (extra = {}) => ({ total: 1, hits: [{ gateScore: 0.35, cover: 1 }], topGateScore: 0.35, relaxed: false, ...extra })

test('T-99 纯函数：none / 贴线 weak / 过带 pass，随两档相对线变化而非固定 .42/.46', () => {
  assert.deepEqual(findEvidenceGrade({ total: 0, hits: [] }, { minScore: 0.3, weakBand: 1.4 }), { grade: 'none', reasons: [] })
  assert.deepEqual(findEvidenceGrade(one(), { minScore: 0.3, weakBand: 1.4, weakBatch: true }), { grade: 'none', reasons: [] })
  assert.deepEqual(findEvidenceGrade(one({ topGateScore: 0.419 }), { minScore: 0.3, weakBand: 1.4 }), { grade: 'weak', reasons: ['top-in-weak-band'] })
  assert.deepEqual(findEvidenceGrade(one({ topGateScore: 0.42 }), { minScore: 0.3, weakBand: 1.4 }), { grade: 'pass', reasons: [] })
  assert.deepEqual(findEvidenceGrade(one({ topGateScore: 0.13 }), { minScore: 0.12, weakBand: 1.2 }), { grade: 'weak', reasons: ['top-in-weak-band'] })
  assert.deepEqual(findEvidenceGrade(one({ topGateScore: 0.144 }), { minScore: 0.12, weakBand: 1.2 }), { grade: 'pass', reasons: [] })
  assert.deepEqual(findEvidenceGrade(one({ topGateScore: 0.35, relaxed: true }), { minScore: 0.3, weakBand: 1.4 }), { grade: 'weak', reasons: ['relaxed', 'top-in-weak-band'] })
  assert.deepEqual(findEvidenceGrade(one({ relaxed: true, topGateScore: 0.9 }), { minScore: 0.3, weakBand: 1.4 }), { grade: 'weak', reasons: ['relaxed'] })
})

test('T-99 纯函数：缺 topGateScore 回落首条 gateScore 再回落 topScore；无分/缺阈值保守', () => {
  const { topGateScore, ...noTop } = one()
  assert.equal(topGateScore, 0.35)
  assert.deepEqual(findEvidenceGrade(noTop, { minScore: 0.3, weakBand: 1.4 }), { grade: 'weak', reasons: ['top-in-weak-band'] })
  assert.deepEqual(findEvidenceGrade({ total: 1, hits: [{ score: 0.2 }], topScore: 0.5 }, { minScore: 0.3, weakBand: 1.4 }), { grade: 'pass', reasons: [] })
  assert.deepEqual(findEvidenceGrade({ total: 1, hits: [{ score: 0.2 }] }, { minScore: 0.3, weakBand: 1.4 }), { grade: 'none', reasons: ['gate-unavailable'] })
  assert.deepEqual(findEvidenceGrade(one(), {}), { grade: 'none', reasons: ['gate-unavailable'] })
  assert.deepEqual(findEvidenceGrade(one(), { minScore: 0, weakBand: 1.4 }), { grade: 'none', reasons: ['gate-unavailable'] })
  assert.deepEqual(findEvidenceGrade(one({ hits: [], total: 1, relaxed: true }), { minScore: 0.3, weakBand: 1.4 }), { grade: 'none', reasons: [] })
})

test('T-99 文案：只对 weak 给出提示，三种理由可合并且不夸大 pass', () => {
  assert.equal(findEvidenceNotice({ grade: 'none', reasons: [] }), '')
  assert.equal(findEvidenceNotice({ grade: 'pass', reasons: [] }), '')
  assert.equal(findEvidenceNotice({ grade: 'weak', reasons: ['top-in-weak-band'] }), '证据偏弱：最高命中仍在贴线带，只作线索。')
  assert.equal(findEvidenceNotice({ grade: 'weak', reasons: ['relaxed'] }), '证据偏弱：本批走了放宽门槛，只作线索。')
  assert.equal(findEvidenceNotice({ grade: 'weak', reasons: ['relaxed', 'top-in-weak-band'] }), '证据偏弱：本批走了放宽门槛，最高分仍在贴线带，只作线索。')
})

test('T-99 find：贴线命中仍 hit，提示在结论前，原结果与顺序不变；高过带 pass 不出提示', () => {
  const probe = search(db, '星图环带', { limit: 50, minScore: 0.0001, weakBand: 1.2, relaxFactor: 1 })
  const top = probe.topGateScore
  assert.ok(top > 0.3 && top < 1, '夹具最高判定分')
  const weakCfg = { features: features(), relevance: { minScore: top * 0.95, weakBand: 1.1, relaxFactor: 1 } }
  const weak = runAction(db, 'find', { query: '星图环带', limit: 20 }, budget(), weakCfg)
  const plain = runAction(db, 'find', { query: '星图环带', limit: 20 }, budget(), { features: features({ evidenceTagEnabled: false }), relevance: weakCfg.relevance })
  assert.equal(weak.ok, true)
  assert.equal(weak.status, 'hit')
  assert.equal(weak.relaxed, false)
  assert.equal(weak.total, 1, '只有最高条在这个自定义门槛上过门')
  assert.equal(weak.hits.length, plain.hits.length)
  assert.deepEqual(weak.hits.map((h) => h.entryId), plain.hits.map((h) => h.entryId))
  assert.deepEqual(weak.hitGradeReasons, ['top-in-weak-band'])
  assert.equal(weak.hitGrade, 'weak')
  assert.match(weak.text, /^证据偏弱：最高命中仍在贴线带，只作线索。\n/)
  assert.match(weak.text, /\[勉强对\]/)
  assert.equal(plain.hitGrade, 'weak', '关开关只藏文案，结构化档位仍如实')
  assert.deepEqual(plain.hitGradeReasons, ['top-in-weak-band'])
  assert.doesNotMatch(plain.text, /证据偏弱|\[勉强对\]/)
  assert.match(plain.text, /命中 1；候选/, '关证据标仍有普通结论/统计')

  const passCfg = { features: features(), relevance: { minScore: top * 0.5, weakBand: 1.1, relaxFactor: 1 } }
  const pass = runAction(db, 'find', { query: '星图环带', limit: 20 }, budget(), passCfg)
  assert.equal(pass.ok, true)
  assert.equal(pass.status, 'hit')
  assert.equal(pass.hitGrade, 'pass')
  assert.deepEqual(pass.hitGradeReasons, [])
  assert.doesNotMatch(pass.text, /证据偏弱/)
  assert.match(pass.text, /· #/, '正常结论和清单照旧')
})

test('T-99 find：放宽轮不重复挂 [勉强对]，整批提示标弱；hits/total/status 仍保留', () => {
  const probe = search(db, '星图环带', { limit: 50, minScore: 0.0001, weakBand: 1.2, relaxFactor: 1 })
  const top = probe.topGateScore
  const cfg = { features: features(), relevance: { minScore: top * 1.25, weakBand: 1.2, relaxFactor: 0.7 } }
  const res = runAction(db, 'find', { query: '星图环带', limit: 20 }, budget(), cfg)
  assert.equal(res.ok, true)
  assert.equal(res.status, 'hit')
  assert.equal(res.relaxed, true)
  assert.ok(res.hits.length >= 1)
  assert.equal(res.hitGrade, 'weak')
  assert.deepEqual(res.hitGradeReasons, ['relaxed', 'top-in-weak-band'])
  assert.match(res.text, /^证据偏弱：本批走了放宽门槛，最高分仍在贴线带，只作线索。\n[\s\S]+已放宽/)
  assert.doesNotMatch(res.text, /\[勉强对\]/)
  assert.match(res.text, /命中 \d+；候选/, '放宽结果仍有原统计')
})

test('T-99 find：整批低覆盖仍走 weakBatch 的「等于没有」且 status=empty；零命中 none 不挂提示', () => {
  const other = openDb(join(tmp, 'weak.db'))
  try {
    const d = other.db
    ingestSession(d, makeSession('t99-w1', '讲讲鲸鱼', '鲸鱼沉在水底。', 1733452900000))
    ingestSession(d, makeSession('t99-w2', '说说灯塔', '灯塔立在海边。', 1733452901000))
    ingestSession(d, makeSession('t99-w3', '提到琥珀', '琥珀封住小虫。', 1733452902000))
    ingestSession(d, makeSession('t99-w4', '聊聊峡谷', '峡谷夹着河流。', 1733452903000))
    const weak = runAction(d, 'find', { query: '鲸鱼 灯塔 琥珀 峡谷' }, budget(), { features: features(), relevance: { minScore: 0, relaxFactor: 1, weakBand: 1.2 } })
    assert.equal(weak.ok, true)
    assert.ok(weak.total > 0)
    assert.equal(weak.status, 'empty')
    assert.equal(weak.hitGrade, 'none')
    assert.deepEqual(weak.hitGradeReasons, [])
    assert.match(weak.text, /最高只对上 25%/)
    assert.match(weak.text, /等于没有/)
    assert.doesNotMatch(weak.text, /证据偏弱/)
    const none = runAction(d, 'find', { query: '鲸鱼 灯塔 琥珀 峡谷' }, budget(), { features: features(), relevance: { minScore: 99, relaxFactor: 1, weakBand: 1.2 } })
    assert.equal(none.total, 0)
    assert.equal(none.status, 'empty')
    assert.equal(none.hitGrade, 'none')
    assert.deepEqual(none.hitGradeReasons, [])
    assert.doesNotMatch(none.text, /证据偏弱/)
  } finally {
    try { other.close() } catch { /* 已关 */ }
  }
})
