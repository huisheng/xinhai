import '../support/hub-store.mjs'
/**
 * T-44 线上接线：list / find 把条目自己的本地小时传给日期注记。
 * 凌晨 0–5 点的「明天」有歧义，守卫要生效；白天同句照常注。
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
import { runAction } from '../lib/hub/actions.js'
import { BudgetTracker } from '../lib/hub/budget.js'
import { DEFAULTS, ALL_FEATURES_ON } from '../lib/store/config.js'

let tmp
let store
let db
const line = (obj) => JSON.stringify(obj)
const makeSession = (id, userText, ts) => parseSession([
  line({ type: 'session', id, createdAt: ts, cwd: 'C:/x', agentPreset: 'desktop', data: {} }),
  line({ type: 'turn/start', seq: 1, time: ts, data: { turn: 1 } }),
  line({ type: 'user/message', seq: 2, time: ts + 1000, data: { source: { kind: 'user' }, content: [{ type: 'text', text: userText }] } }),
  line({ type: 'assistant/message', seq: 3, time: ts + 2000, data: { turn: 1, message: { content: [{ type: 'text', text: '记下了，明天要开会讨论方案。' }] } } }),
].join('\n'), { id })
const budget = () => new BudgetTracker(DEFAULTS.budget)
const cfg = {
  paths: { timeZone: 'Asia/Shanghai' },
  features: { ...ALL_FEATURES_ON, relativeDateNoteEnabled: true, recallBoostEnabled: false, usageLogEnabled: false },
}

before(() => {
  tmp = mkdtempSync(join(tmpdir(), 'xinhai-t44-wire-'))
  store = openDb(join(tmp, 'frames.db'))
  db = store.db
  // 同一个上海日历日 2025-12-26：凌晨 02:00 与白天 10:00。
  ingestSession(db, makeSession('t44-night', '夜里记下明天要开会讨论方案', Date.UTC(2025, 11, 25, 18, 0, 0)))
  ingestSession(db, makeSession('t44-day', '白天记下明天要开会讨论方案', Date.UTC(2025, 11, 26, 2, 0, 0)))
  refreshLibraryMeta(db)
})

after(() => {
  try { store?.close() } catch { /* 已关 */ }
  try { rmSync(tmp, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }) } catch { /* Windows 残留 */ }
})

test('T-44 list 接线：同一天凌晨条目跳过歧义「明天」，白天条目照常注', () => {
  const res = runAction(db, 'list', {}, budget(), cfg)
  assert.equal(res.ok, true)
  assert.match(res.text, /夜里记下明天要开会/, '凌晨条目仍应列出')
  assert.match(res.text, /白天记下明天（=2025-12-27）要开会/, '白天条目照常注')
  assert.doesNotMatch(res.text, /夜里记下明天（=/, '凌晨条目不应把「明天」注成日历日')
})

test('T-44 find 接线：命中的同一天条目也按各自小时判凌晨守卫', () => {
  const res = runAction(db, 'find', { query: '开会' }, budget(), cfg)
  assert.equal(res.ok, true)
  assert.ok(res.hits.length >= 1, '应有命中')
  assert.match(res.text, /夜里记下明天要开会/, '凌晨命中仍应显示')
  assert.match(res.text, /白天记下明天（=2025-12-27）要开会/, '白天命中照常注')
  assert.doesNotMatch(res.text, /夜里记下明天（=/, '凌晨命中不应注成日历日')
})
