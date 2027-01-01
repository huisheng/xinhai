import '../support/hub-store.mjs'
/** T-105：所有动作返回带 status；故障静默降级；旧字段不动。 */
import { test, before, after } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { openDb } from '../lib/store/raw/db/db.js'
import { parseSession } from '../lib/store/hinge/process/parse.js'
import { ingestSession } from '../lib/store/hinge/index.js'
import { runAction, ACTION_STATUS, UPSTREAM_ACTION_STATUSES } from '../lib/hub/actions.js'
import { INTERNAL_ACTION_STATUS, finalizeActionOutcome } from '../lib/hub/status.js'
import { apply } from '../lib/zhongshu/index.js'
import { BudgetTracker } from '../lib/hub/budget.js'
import { DEFAULTS, ALL_FEATURES_ON } from '../lib/store/config.js'

let tmp, db, close
const budget = () => new BudgetTracker(DEFAULTS.budget)
const cfg = { paths: { timeZone: 'Asia/Shanghai' } }
const START = Date.parse('2025-01-02T02:00:00Z')

before(() => {
  tmp = mkdtempSync(join(tmpdir(), 'xinhai-t105-'))
  const opened = openDb(join(tmp, 'frames.db'))
  db = opened.db; close = opened.close
  const lines = [
    JSON.stringify({ type: 'session', id: 'session-status', createdAt: START, cwd: 'C:/x', agentPreset: 'desktop', data: {} }),
    JSON.stringify({ type: 'turn/start', seq: 1, time: START, data: { turn: 1 } }),
    JSON.stringify({ type: 'user/message', seq: 2, time: START + 1000, data: { source: { kind: 'user' }, content: [{ type: 'text', text: '星图环带记着灯塔颜色' }] } }),
    JSON.stringify({ type: 'assistant/message', seq: 3, time: START + 2000, data: { turn: 1, message: { content: [{ type: 'text', text: '星图环带是青绿色' }] } } }),
  ]
  ingestSession(db, parseSession(lines.join('\n'), { id: 'session-status' }))
})
after(() => { close(); rmSync(tmp, { recursive: true, force: true }) })

test('六码契约：partial 只预留不发射，invalid 是内部扩展', () => {
  assert.deepEqual([...UPSTREAM_ACTION_STATUSES], ['hit', 'empty', 'unavailable', 'disabled', 'audience_denied', 'partial'])
  assert.equal(INTERNAL_ACTION_STATUS.INVALID, 'invalid')
  assert.equal(UPSTREAM_ACTION_STATUSES.includes('invalid'), false)
  assert.equal(ACTION_STATUS.HIT, 'hit')
  assert.equal(Object.isFrozen(ACTION_STATUS), true)
  assert.equal(Object.isFrozen(UPSTREAM_ACTION_STATUSES), true)
})

test('finalizeActionOutcome：命中 / 空 / 全弱 / 停用 / 未知码向后兼容，且不改原对象', () => {
  assert.equal(finalizeActionOutcome('find', { ok: true, hits: [{ id: 1 }], total: 1 }).status, 'hit')
  assert.equal(finalizeActionOutcome('find', { ok: true, hits: [], total: 0 }).status, 'empty')
  assert.equal(finalizeActionOutcome('find', { ok: true, hits: [{ id: 1 }], total: 1 }, { weakBatch: true }).status, 'empty')
  assert.equal(finalizeActionOutcome('state', { ok: true, hits: 0, total: 0, text: '规模 0 条' }).status, 'hit')
  assert.equal(finalizeActionOutcome('list', { ok: true, hits: 0, total: 0, text: '空' }).status, 'empty')
  assert.equal(finalizeActionOutcome('list', { ok: false, note: '取不到当前工作区目录，已拦截防串区；主人侧可显式指定目录。' }).status, 'audience_denied')
  assert.equal(finalizeActionOutcome('state', { ok: false, note: '认不出当前房间，已拒绝。' }).status, 'audience_denied', 'hub gateSource 认不出屋的固定拒绝不能报成故障')
  assert.equal(finalizeActionOutcome('list', { ok: false, note: '判不出世界，已拒绝。' }).status, 'audience_denied', 'hub gateSource 无受众 / 判不出世界的固定拒绝也是受众拒绝')
  assert.equal(finalizeActionOutcome('find', { ok: false, note: 'find 需要 query。' }).status, 'invalid')
  assert.equal(finalizeActionOutcome('gc', { ok: true, hits: 0, total: 0 }, { disabled: true }).status, 'disabled')
  const raw = { ok: true, hits: [], total: 0 }
  assert.equal(raw.status, undefined)
  assert.equal(finalizeActionOutcome('list', raw).status, 'empty')
  assert.equal(raw.status, undefined)
  assert.deepEqual({ ...finalizeActionOutcome('list', { ok: true, hits: [], total: 0 }), status: undefined }, { ok: true, hits: [], total: 0, status: undefined })
  assert.equal(finalizeActionOutcome('find', { ok: true, hits: [], total: 0, status: 'partial' }).status, 'partial', '不认识的新码由调用方保守处理，不擅自覆盖')
  assert.equal(finalizeActionOutcome('find', { ok: true, hits: [], total: 0, status: 'future_code' }).status, 'future_code')
})

test('动作面：命中与查无仍保留旧结构，只多 status', () => {
  const f = runAction(db, 'find', { query: '星图环带' }, budget(), cfg)
  assert.equal(f.ok, true); assert.ok(f.hits.length > 0); assert.equal(f.status, 'hit'); assert.equal(typeof f.text, 'string')
  const l = runAction(db, 'list', {}, budget(), cfg)
  assert.equal(l.ok, true); assert.equal(l.hits, 2); assert.equal(l.status, 'hit')
  const q = runAction(db, 'quote', { query: '灯塔颜色' }, budget(), cfg)
  assert.equal(q.ok, true); assert.ok(q.total > 0); assert.equal(q.status, 'hit')
  const empty = runAction(db, 'find', { query: '火星极光鲸' }, budget(), cfg)
  assert.equal(empty.ok, true); assert.equal(empty.hits.length, 0); assert.equal(empty.status, 'empty')
  const q0 = runAction(db, 'quote', { query: '火星极光鲸' }, budget(), cfg)
  assert.equal(q0.ok, true); assert.equal(q0.total, 0); assert.equal(q0.status, 'empty')
  const l0 = runAction(db, 'list', { kind: 'model', until: '2020-01-01' }, budget(), cfg)
  assert.equal(l0.ok, true); assert.equal(l0.hits, 0); assert.equal(l0.status, 'empty')
  const missing = runAction(db, 'read', { entry: 'not-exist' }, budget(), cfg)
  assert.equal(missing.ok, false); assert.equal(missing.status, 'empty')
  const state = runAction(db, 'state', {}, budget(), cfg)
  assert.equal(state.ok, true); assert.equal(state.status, 'hit')
})

test('拒绝与故障：受众拒绝 / 能力停用 / 参数不合法 / 意外抛错各有其码', () => {
  const denied = runAction(db, 'list', { __audience: { side: 'owner' } }, budget(), cfg)
  assert.equal(denied.ok, false); assert.equal(denied.status, 'audience_denied')
  const guestDeny = runAction(db, 'find', { query: '星图环带', __audience: { side: 'guest' }, allWorkspaces: true }, budget(), cfg)
  assert.equal(guestDeny.ok, false); assert.equal(guestDeny.status, 'audience_denied')
  const disabled = runAction(db, 'gc', { __channel: 'tool' }, budget(), cfg)
  assert.equal(disabled.ok, false); assert.equal(disabled.status, 'disabled')
  const invalid = runAction(db, 'find', {}, budget(), cfg)
  assert.equal(invalid.ok, false); assert.equal(invalid.status, 'invalid')
  const badFilter = runAction(db, 'list', { kind: 'owner' }, budget(), cfg)
  assert.equal(badFilter.ok, false); assert.equal(badFilter.status, 'invalid')
  const thrown = runAction(null, 'list', {}, budget(), cfg)
  assert.equal(thrown.ok, false); assert.equal(thrown.status, 'unavailable'); assert.equal(typeof thrown.note, 'string')
})

test('工具面透传 status：正常空 / 参数错 / 停用 / 开库失败都不抛', async () => {
  const registered = []
  const ctx = { logger: { warn() {}, info() {}, error() {} }, tools: { register(def) { registered.push(def) } } }
  const app = apply(ctx, { dataDir: join(tmp, 'tool-data'), features: ALL_FEATURES_ON })
  try {
    const def = registered.find((d) => d.name === 'xh_suliu'); assert.ok(def)
    const exec = { agent: { session: { id: 'qqb-p-t105', header: { id: 'qqb-p-t105', cwd: 'C:/x', agentPreset: 'standard' } } } }
    const empty = await def.execute({ action: 'list' }, exec)
    assert.equal(empty.ok, true); assert.equal(empty.status, 'empty'); assert.equal(typeof empty.text, 'string')
    const invalid = await def.execute({ action: 'find' }, exec)
    assert.equal(invalid.ok, false); assert.equal(invalid.status, 'invalid')
    const disabled = await def.execute({ action: 'gc' }, exec)
    assert.equal(disabled.ok, false); assert.equal(disabled.status, 'disabled')
    assert.ok(def.output.schema.properties.status)
    assert.ok(def.output.schema.required.includes('status'))
  } finally { app.close() }
  const ctx2 = { logger: { warn() {}, info() {}, error() {} }, tools: { register(def) { registered.push(def) } } }
  const app2 = apply(ctx2, { openStore: () => { throw new Error('boom') }, features: ALL_FEATURES_ON })
  try {
    const def = registered[registered.length - 1]
    const out = await def.execute({ action: 'find', query: '测试' })
    assert.equal(out.ok, false); assert.equal(out.status, 'unavailable'); assert.ok(out.note.length > 0)
  } finally { app2.close() }
})