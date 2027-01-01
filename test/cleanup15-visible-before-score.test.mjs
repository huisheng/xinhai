import '../support/hub-store.mjs'
/** 清减第十五批：可见候选先筛出，隐藏条目不进入特征装载或打分。 */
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
  tmp = mkdtempSync(join(tmpdir(), 'xinhai-c15-visible-'))
  store = openDb(join(tmp, 'frames.db'))
  db = store.db
  ingestSession(db, make('c15-a', '帮我看下星图的环带结构', '好的，环带分内外两层。', 1733452800000))
  ingestSession(db, make('c15-b', '今天中午吃饭了', '记下了。', 1733452810000))
  ingestSession(db, make('c15-c', '星图环带在秋天更清楚', '外环偏暖。', 1733452820000))
})
after(() => {
  try { store?.close() } catch {}
  try { rmSync(tmp, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }) } catch {}
})

test('C15：visible 发生在特征装载与打分之前；只给可见候选计数与打分', () => {
  let seen = 0
  let accepted = 0
  let hiddenReads = 0
  const hidden = []
  const got = search(db, '星图环带', {
    limit: 50,
    debugInternals: true,
    minScore: 0.001,
    relaxFactor: 0.5,
    visible: (cand) => {
      seen += 1
      assert.equal(Object.hasOwn(cand, 'entitySet'), false, '裁决时还没装实体特征')
      assert.equal(Object.hasOwn(cand, 'triSet'), false, '裁决时还没装三元组特征')
      if (cand.textNorm.includes('秋天')) {
        const text = cand.textNorm
        Object.defineProperty(cand, 'textNorm', { configurable: true, get() { hiddenReads += 1; return text } })
        hidden.push(cand)
        return false
      }
      accepted += 1
      return true
    },
  })
  assert.ok(seen >= 3, '三会话应有足够候选')
  assert.ok(accepted >= 2 && accepted < seen, '夹具应同时有可见与隐藏候选')
  assert.equal(hiddenReads, 0, '隐藏候选裁决之后再未被评分或取特征')
  assert.deepEqual(hidden.map((c) => Object.hasOwn(c, 'entitySet')), hidden.map(() => false))
  assert.deepEqual(hidden.map((c) => Object.hasOwn(c, 'triSet')), hidden.map(() => false))
  assert.equal(got.totalCandidates, accepted)
  assert.equal(got.cost.candidates, accepted)
  assert.equal(got.cost.scanned, accepted)
  assert.equal(got.internals.candidateIds.length, accepted)
  assert.equal(got.internals.scoredAll.length, accepted)
  assert.equal(got.internals.candidateIds.includes('c15-c:2'), false)
  assert.equal(got.internals.scoredAll.some((s) => s.entryId === 'c15-c:2'), false)
  assert.ok(got.hits.length > 0 && got.hits.every((h) => !h.textNorm.includes('秋天')))
})

test('C15：全部不可见时不装特征、不装载三元组、不放宽、计数为零', () => {
  let seen = 0
  const got = search(db, '星图环带', {
    limit: 50, debugInternals: true, timeBudget: 1, minScore: 0.001, relaxFactor: 0.5,
    visible: (cand) => {
      seen += 1
      assert.equal(Object.hasOwn(cand, 'entitySet'), false)
      assert.equal(Object.hasOwn(cand, 'triSet'), false)
      return false
    },
  })
  assert.ok(seen >= 3)
  assert.equal(got.total, 0)
  assert.equal(got.hits.length, 0)
  assert.equal(got.totalCandidates, 0)
  assert.equal(got.relaxed, false)
  assert.deepEqual(got.internals.candidateIds, [])
  assert.deepEqual(got.internals.scoredAll, [])
  assert.deepEqual(got.budgetCut, [], '空可见集不触发实体或三元组装载')
  assert.equal(got.cost.candidates, 0)
  assert.equal(got.cost.scanned, 0)
})
