import '../support/hub-store.mjs'
/** 第三轮审阅 P0-R02：诊断记录（recalls / usage_samples）默认停写，只有显式开启才记；默认查询仍可用。 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { openDb } from '../lib/store/raw/db/db.js'
import { parseSession } from '../lib/store/hinge/process/parse.js'
import { ingestSession } from '../lib/store/hinge/index.js'
import { runAction } from '../lib/hub/actions.js'
import { BudgetTracker } from '../lib/hub/budget.js'
import { DEFAULTS, ALL_FEATURES_ON, resolveConfig } from '../lib/store/config.js'
const TS = 1766700000000, line = (o) => JSON.stringify(o)
const text = [line({ type: 'session', id: 'session-diag', createdAt: TS, cwd: 'C:/x', agentPreset: 'desktop', data: {} }), line({ type: 'turn/start', seq: 1, time: TS, data: { turn: 1 } }), line({ type: 'user/message', seq: 2, time: TS + 1000, data: { source: { kind: 'user' }, content: [{ type: 'text', text: '星图环带记着坐标' }] } }), line({ type: 'assistant/message', seq: 4, time: TS + 2000, data: { turn: 1, message: { content: [{ type: 'text', text: '星图环带答复' }] } } })].join('\n')
const count = (db, table) => db.prepare('SELECT COUNT(*) AS n FROM ' + table).get().n
test('R02：默认 features 诊断两项关；默认 find/read 不写 recalls/usage_samples，显式开才写', () => {
  const tmp = mkdtempSync(join(tmpdir(), 'xh-r02-'))
  try {
    const cfgDefault = resolveConfig({}); assert.equal(cfgDefault.features.recallBoostEnabled, false); assert.equal(cfgDefault.features.usageLogEnabled, false)
    assert.equal(DEFAULTS.features.recallBoostEnabled, false); assert.equal(DEFAULTS.features.usageLogEnabled, false); assert.equal(ALL_FEATURES_ON.recallBoostEnabled, true); assert.equal(ALL_FEATURES_ON.usageLogEnabled, true)
    const { db, close } = openDb(join(tmp, 'frames.db'))
    try {
      ingestSession(db, parseSession(text, { id: 'session-diag' }))
      const find = runAction(db, 'find', { query: '星图环带', cwd: 'C:/x' }, new BudgetTracker(DEFAULTS.budget), cfgDefault)
      assert.equal(find.ok, true); assert.ok(find.hits.length > 0, '默认只停止诊断，不停止检索')
      assert.equal(count(db, 'recalls'), 0); assert.equal(count(db, 'usage_samples'), 0)
      const read = runAction(db, 'read', { entry: find.hits[0].entryId, cwd: 'C:/x' }, new BudgetTracker(DEFAULTS.budget), cfgDefault)
      assert.equal(read.ok, true); assert.equal(count(db, 'usage_samples'), 0, '默认 read 也不回写诊断')
      const cfgOn = resolveConfig({ features: { recallBoostEnabled: true, usageLogEnabled: true } }); assert.equal(cfgOn.features.recallBoostEnabled, true); assert.equal(cfgOn.features.usageLogEnabled, true)
      const hit = runAction(db, 'find', { query: '星图环带', cwd: 'C:/x' }, new BudgetTracker(DEFAULTS.budget), cfgOn)
      assert.equal(hit.ok, true); assert.ok(count(db, 'recalls') > 0); assert.ok(count(db, 'usage_samples') > 0)
      const open = db.prepare('SELECT adopted, open_rank FROM usage_samples ORDER BY id DESC LIMIT 1').get()
      const rr = runAction(db, 'read', { entry: hit.hits[0].entryId, cwd: 'C:/x' }, new BudgetTracker(DEFAULTS.budget), cfgOn)
      assert.equal(rr.ok, true); const after = db.prepare('SELECT adopted, open_rank FROM usage_samples ORDER BY id DESC LIMIT 1').get()
      assert.equal(after.open_rank, 1); assert.equal(after.adopted, 1)
    } finally { close() }
  } finally { rmSync(tmp, { recursive: true, force: true }) }
})
