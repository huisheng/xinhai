import '../support/hub-store.mjs'
/** 第二轮审阅 F-10：经动作出口的 find/read 也要按主人侧与会话隔离标定样本。 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { openDb } from '../lib/store/raw/db/db.js'
import { parseSession } from '../lib/store/hinge/process/parse.js'
import { ingestSession } from '../lib/store/hinge/index.js'
import { refreshLibraryMeta } from '../lib/store/state.js'
import { runAction } from '../lib/hub/actions.js'
import { BudgetTracker } from '../lib/hub/budget.js'
import { DEFAULTS, ALL_FEATURES_ON } from '../lib/store/config.js'

const line = (x) => JSON.stringify(x)
function makeSession(id, text, ts) {
  return parseSession([
    line({ type: 'session', id, createdAt: ts, cwd: 'C:/x', agentPreset: 'desktop', data: {} }),
    line({ type: 'turn/start', seq: 1, time: ts, data: { turn: 1 } }),
    line({ type: 'user/message', seq: 2, time: ts + 1000, data: { source: { kind: 'user' }, content: [{ type: 'text', text }] } }),
    line({ type: 'assistant/message', seq: 3, time: ts + 2000, data: { turn: 1, message: { content: [{ type: 'text', text: '记下了。' }] } } }),
  ].join('\n'), { id })
}

test('F10 动作出口：不同会话的 find 各记各的 scope，read 只能回挂本作用域样本', () => {
  const dir = mkdtempSync(join(tmpdir(), 'xinhai-round2-usage-action-'))
  const store = openDb(join(dir, 'frames.db'))
  try {
    const db = store.db
    ingestSession(db, makeSession('scope-a', '星图环带甲：暗纹在左边。', 1733452800000))
    ingestSession(db, makeSession('scope-b', '星图环带乙：暗纹在右边。', 1733452810000))
    refreshLibraryMeta(db)
    const features = { ...ALL_FEATURES_ON, recallBoostEnabled: false, usageLogEnabled: true, usageExportEnabled: false }
    const cfg = { features, relevance: { minScore: 0.0001, relaxFactor: 1 }, paths: { root: dir, timeZone: 'Asia/Shanghai' } }
    const actor = (sessionId) => ({ side: 'owner', world: 'private', sessionId })
    const call = (action, args) => runAction(db, action, { cwd: 'C:/x', ...args, __audience: actor(args.__scope) }, new BudgetTracker(DEFAULTS.budget), cfg)
    const fa = call('find', { query: '星图环带', limit: 5, __scope: 'scope-a' })
    const fb = call('find', { query: '星图环带', limit: 5, __scope: 'scope-b' })
    assert.equal(fa.ok, true); assert.equal(fb.ok, true)
    assert.ok(fa.hits.length > 0 && fb.hits.length > 0)
    const sample = (scope) => db.prepare('SELECT id, trace_id, round, scope_key, open_rank, adopted FROM usage_samples WHERE scope_key = ? ORDER BY id').get(scope)
    const a0 = sample('owner|scope-a'); const b0 = sample('owner|scope-b')
    assert.ok(a0 && b0)
    assert.notEqual(a0.trace_id, b0.trace_id)
    assert.equal(Number(a0.round), 1); assert.equal(Number(b0.round), 1)
    assert.equal(b0.open_rank, null)
    const targetB = fb.hits.find((h) => h.sessionId === 'scope-b') ?? fb.hits[0]
    // 用 A 的作用域点到 B 的命中，不应替 B 记点开。
    const cross = call('read', { entry: targetB.entryId, __scope: 'scope-a' })
    assert.equal(cross.ok, true)
    assert.equal(sample('owner|scope-b').open_rank, null)
    assert.equal(sample('owner|scope-b').adopted, null)
    // 用 B 自己读，才更新 B 的样本。
    const own = call('read', { entry: targetB.entryId, __scope: 'scope-b' })
    assert.equal(own.ok, true)
    const b1 = sample('owner|scope-b')
    assert.ok(Number(b1.open_rank) >= 1)
    assert.equal(Number(b1.adopted), 1)
  } finally {
    store.close()
    try { rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }) } catch {}
  }
})
