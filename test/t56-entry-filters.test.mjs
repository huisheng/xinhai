import '../support/hub-store.mjs'
/**
 * T-56：kind / from / to / 日期过滤在 list / find / quote / state 同口径。
 * 活数据永不改；全部在临时库上。
 */
import { test, before, after } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { openDb } from '../lib/store/raw/db/db.js'
import { parseSession } from '../lib/store/hinge/process/parse.js'
import { ingestSession } from '../lib/store/hinge/index.js'
import { runAction } from '../lib/hub/actions.js'
import { BudgetTracker } from '../lib/hub/budget.js'
import { DEFAULTS } from '../lib/store/config.js'

let tmp, db, close
const budget = () => new BudgetTracker(DEFAULTS.budget)
const cfg = { paths: { timeZone: 'Asia/Shanghai' } }
function sessionAt(id, start, userText, assistantText) {
  const lines = [
    JSON.stringify({ type: 'session', id, createdAt: start, cwd: 'C:/x', agentPreset: 'desktop', data: {} }),
    JSON.stringify({ type: 'turn/start', seq: 1, time: start, data: { turn: 1 } }),
    JSON.stringify({ type: 'user/message', seq: 2, time: start + 1000, data: { source: { kind: 'user' }, content: [{ type: 'text', text: userText }] } }),
    JSON.stringify({ type: 'assistant/message', seq: 3, time: start + 2000, data: { turn: 1, message: { content: [{ type: 'text', text: assistantText }] } } }),
  ]
  return parseSession(lines.join('\n'), { id })
}
function idsOf(res) { return res.hits.map((h) => (typeof h === 'string' ? h : h.entryId)).sort() }
function listIds(res) { return [...res.text.matchAll(/\(([^()]+:[^()]+)\)/g)].map((m) => m[1]).sort() }
function stateCount(res) { const m = /（(\d+) 条/.exec(res.text); return m ? Number(m[1]) : 0 }
const JAN1_2330 = Date.parse('2025-01-01T15:30:00Z')
const JAN2_0030 = Date.parse('2025-01-01T16:30:00Z')
const JAN3_0400 = Date.parse('2025-01-02T20:00:00Z')

before(() => {
  tmp = mkdtempSync(join(tmpdir(), 'xinhai-t56-'))
  const opened = openDb(join(tmp, 'frames.db'))
  db = opened.db; close = opened.close
  ingestSession(db, sessionAt('session-jan1', JAN1_2330, '跨年星图环带 一号', '跨年星图环带 回答一'))
  ingestSession(db, sessionAt('session-jan2', JAN2_0030, '跨年星图环带 二号', '跨年星图环带 回答二'))
  ingestSession(db, sessionAt('session-jan3', JAN3_0400, '跨年星图环带 三号', '跨年星图环带 回答三'))
})
after(() => { close(); rmSync(tmp, { recursive: true, force: true }) })

test('kind 按来源类型：list / find / quote / state 同口径，无过滤与旧结果同', () => {
  const all = runAction(db, 'list', {}, budget(), cfg)
  const empty = runAction(db, 'list', { kind: '', from: null, to: '' }, budget(), cfg)
  assert.deepEqual(listIds(empty), listIds(all), '空参数等价无过滤')
  assert.equal(all.hits, 6)
  const users = runAction(db, 'list', { kind: 'user' }, budget(), cfg)
  const models = runAction(db, 'list', { kind: 'model' }, budget(), cfg)
  assert.equal(users.hits, 3, '三条入站 user')
  assert.equal(models.hits, 3, '三条模型 model')
  assert.equal(listIds(users).length, 3); assert.equal(listIds(models).length, 3)
  const allIds = new Set(listIds(all))
  for (const id of [...listIds(users), ...listIds(models)]) assert.ok(allIds.has(id))
  const u = runAction(db, 'find', { query: '星图环带', kind: 'user' }, budget(), cfg)
  const m = runAction(db, 'find', { query: '星图环带', kind: 'model' }, budget(), cfg)
  assert.equal(u.total, 3); assert.equal(m.total, 3)
  for (const h of u.hits) assert.equal(h.sourceKind, 'user')
  for (const h of m.hits) assert.equal(h.sourceKind, 'model')
  const q = runAction(db, 'quote', { query: '星图环带', kind: 'model' }, budget(), cfg)
  assert.equal(q.total, 3); for (const h of q.hits) assert.notEqual(h.identity, 'owner')
  assert.equal(q.text.includes('回答'), true, 'quote 只留下 model 的回复')
  assert.equal(stateCount(runAction(db, 'state', { kind: 'user' }, budget(), cfg)), 3)
  assert.equal(stateCount(runAction(db, 'state', { kind: 'model' }, budget(), cfg)), 3)
})

test('from / to 毫秒整数：闭区间且 list / find / quote / state 对齐', () => {
  const from = JAN2_0030 + 1000 // user/message 的 ts
  const to = JAN2_0030 + 2000 // assistant/message 的 ts
  const list = runAction(db, 'list', { from, to }, budget(), cfg)
  assert.equal(list.hits, 2)
  const find = runAction(db, 'find', { query: '星图环带', from, to }, budget(), cfg)
  assert.equal(find.total, 2)
  const quote = runAction(db, 'quote', { query: '星图环带', from, to }, budget(), cfg)
  assert.equal(quote.total, 2)
  assert.equal(stateCount(runAction(db, 'state', { from, to }, budget(), cfg)), 2)
  const onlyHelper = runAction(db, 'find', { query: '星图环带', kind: 'model', from, to }, budget(), cfg)
  assert.equal(onlyHelper.total, 1)
  assert.equal(onlyHelper.hits[0].sourceKind, 'model')
})

test('纯日期按配置时区切日界：凌晨边界、from/to 日期与 ISO 同义', () => {
  const jan1 = runAction(db, 'list', { to: '2025-01-01' }, budget(), cfg)
  const jan2 = runAction(db, 'list', { from: '2025-01-02', to: '2025-01-02' }, budget(), cfg)
  assert.equal(jan1.hits, 2, '本地 1 月 1 日 23:30 的会话归 Jan1')
  assert.equal(jan2.hits, 2, 'UTC 还是 1 日的本地 2 日凌晨归 Jan2')
  const jan2Ids = listIds(jan2)
  assert.equal(jan2Ids.length, 2); assert.match(jan2.text, /2025-01-02/)
  const ids1 = new Set(listIds(jan1)); for (const id of jan2Ids) assert.equal(ids1.has(id), false, 'Jan1 / Jan2 两批不重叠')
  const isoZ = runAction(db, 'list', { from: '2025-01-01T16:00:00Z', to: '2025-01-01T16:00:00Z' }, budget(), cfg)
  assert.equal(isoZ.hits, 0, '16:00Z = 本地 2 日零点，不含 00:30')
  const offset = runAction(db, 'list', { from: '2025-01-02T00:00:00+08:00', to: '2025-01-02' }, budget(), cfg)
  assert.equal(offset.hits, 2)
  const localNaive = runAction(db, 'list', { from: '2025-01-02 00:00', to: '2025-01-02 23:59:59' }, budget(), cfg)
  assert.equal(localNaive.hits, 2)
  const numericString = runAction(db, 'list', { from: String(JAN2_0030 + 1000), to: String(JAN2_0030 + 2000) }, budget(), cfg)
  assert.equal(numericString.hits, 2)
})

test('月日格式在四个入口一致，并与 since/until、from/to 交集', () => {
  const list = runAction(db, 'list', { since: '01-02', until: '01-02' }, budget(), cfg)
  assert.equal(list.hits, 2); assert.match(list.text, /2025-01-02/)
  const find = runAction(db, 'find', { query: '星图环带', since: '01-02', until: '01-02' }, budget(), cfg)
  assert.equal(find.total, 2)
  const quote = runAction(db, 'quote', { query: '星图环带', since: '01-02', until: '01-02' }, budget(), cfg)
  assert.equal(quote.total, 2)
  assert.equal(stateCount(runAction(db, 'state', { since: '01-02', until: '01-02' }, budget(), cfg)), 2)
  const both = runAction(db, 'find', { query: '星图环带', since: '2025-01-01', until: '2025-01-03', from: JAN2_0030 + 2000, to: JAN3_0400 + 2000 }, budget(), cfg)
  assert.equal(both.total, 3, 'Jan2 回复 + Jan3 两条，交集而不是任取')
  const none = runAction(db, 'find', { query: '星图环带', from: JAN3_0400, to: JAN1_2330 }, budget(), cfg)
  assert.equal(none.ok, true); assert.equal(none.total, 0, 'from > to 是空集不是错')
})

test('非法 kind / from / to 四入口明确报错；不静默全库', () => {
  for (const action of ['list', 'find', 'quote', 'state']) {
    const args = action === 'find' || action === 'quote' ? { query: '星图环带', kind: 'heard' } : { kind: 'heard' }
    const res = runAction(db, action, args, budget(), cfg)
    assert.equal(res.ok, false, `${action} 拒非法 kind`)
    assert.match(res.note, /kind/)
  }
  for (const bad of [{ from: 'not-a-date' }, { to: '2025-02-30' }, { from: {} }, { to: [] }]) {
    const res = runAction(db, 'list', bad, budget(), cfg)
    assert.equal(res.ok, false, JSON.stringify(bad))
    assert.match(res.note, /时间参数|from|to/)
  }
})
