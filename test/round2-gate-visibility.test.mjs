import '../support/hub-store.mjs'
/** 第二轮审阅 F-01：隐藏候选不得进入门槛决策、计数或诊断内参。 */
import { test, before, after } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { openDb } from '../lib/store/raw/db/db.js'
import { parseSession } from '../lib/store/hinge/process/parse.js'
import { ingestSession } from '../lib/store/hinge/index.js'
import { search } from '../lib/hub/scan/exact.js'

let tmp, store, db
const line = (o) => JSON.stringify(o)
const make = (id, user, assistant, ts) => parseSession([
  line({ type: 'session', id, createdAt: ts, cwd: 'C:/x', agentPreset: 'desktop', data: {} }),
  line({ type: 'turn/start', seq: 1, time: ts, data: { turn: 1 } }),
  line({ type: 'user/message', seq: 2, time: ts + 1000, data: { source: { kind: 'user' }, content: [{ type: 'text', text: user }] } }),
  line({ type: 'assistant/message', seq: 3, time: ts + 2000, data: { turn: 1, message: { content: [{ type: 'text', text: assistant }] } } }),
].join('\n'), { id })

before(() => {
  tmp = mkdtempSync(join(tmpdir(), 'xinhai-r2-vis-'))
  store = openDb(join(tmp, 'frames.db'))
  db = store.db
  ingestSession(db, make('vis-a', '帮我看下星图的环带结构', '好的，环带分内外两层。', 1733452800000))
  ingestSession(db, make('vis-b', '今天中午吃饭了', '记下了。', 1733452810000))
  ingestSession(db, make('vis-c', '星图环带在秋天更清楚', '外环偏暖。', 1733452820000))
})
after(() => {
  try { store?.close() } catch {}
  try { rmSync(tmp, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }) } catch {}
})

test('F01：隐藏的高分候选不参与门槛/放宽判定，也不能从计数或内参泄露', () => {
  const base = search(db, '星图环带', { limit: 50, debugInternals: true })
  assert.ok(base.totalCandidates >= 3)
  assert.equal(base.totalCandidates, base.internals.candidateIds.length)
  assert.equal(base.cost.candidates, base.totalCandidates)
  const ranked = [...base.internals.scoredAll].sort((a, b) => b.gateScore - a.gateScore)
  const [high, low] = ranked
  assert.ok(high.gateScore > low.gateScore && low.gateScore > 0, 'fixture 应有两个不同正判定分')
  const minScore = low.gateScore + (high.gateScore - low.gateScore) * 0.25
  const relaxFactor = (low.gateScore / minScore) * 0.95
  // 旧逻辑：hidden 高分先让首轮 strictPass>0 → stop；再可见性裁掉 → 0 命中且 relaxed=false。
  // 新逻辑：门槛只看到可见候选 → 首轮空、放宽轮命中低分可见条，relaxed=true。
  const hideHigh = (c) => c.entryId !== high.entryId
  const got = search(db, '星图环带', { limit: 50, debugInternals: true, minScore, relaxFactor, visible: hideHigh })
  assert.equal(got.relaxed, true)
  assert.equal(got.totalCandidates, base.totalCandidates - 1)
  assert.equal(got.internals.candidateIds.length, got.totalCandidates)
  assert.equal(got.internals.scoredAll.length, got.totalCandidates)
  assert.equal(got.internals.candidateIds.includes(high.entryId), false)
  assert.equal(got.internals.scoredAll.some((x) => x.entryId === high.entryId), false)
  assert.equal(got.cost.candidates, got.totalCandidates)
  assert.equal(got.cost.scanned, got.totalCandidates)
  assert.deepEqual(got.internals.droppedIds, [])
  assert.equal(got.internals.visibleDropped, 0)
  assert.equal(got.internals.admittedIds.includes(high.entryId), false)
  assert.equal(JSON.stringify(got).includes(high.entryId), false, '返回值不得出现被隐藏条目的 id')
  assert.ok(got.hits.length > 0 && got.hits.every((h) => h.entryId !== high.entryId))
})

test('F01：全部候选不可见时零结果、不放宽、零计数，不泄露隐藏数量', () => {
  const got = search(db, '星图环带', { limit: 50, debugInternals: true, visible: () => false, minScore: 0.001, relaxFactor: 0.5 })
  assert.equal(got.total, 0)
  assert.equal(got.hits.length, 0)
  assert.equal(got.totalCandidates, 0)
  assert.equal(got.relaxed, false)
  assert.deepEqual(got.internals.candidateIds, [])
  assert.deepEqual(got.internals.scoredAll, [])
  assert.deepEqual(got.internals.droppedIds, [])
  assert.equal(got.internals.visibleDropped, 0)
  assert.equal(got.cost.candidates, 0)
  assert.equal(got.cost.scanned, 0)
})