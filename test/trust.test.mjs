import '../support/hub-store.mjs'
/**
 * 出口措辞分档（T-138b / 理念 §4 缝三）：
 * "没找到"能不能说成"库里没有"，只由**本次查询涉及的会话**的三条采集指标决定；
 * 判不了 / 未达标 / 会话还在活跃窗内 → 一律"库里没有；采集可能不全"。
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
import { collectTrust, missSentence, TRUST } from '../lib/hub/scan/trust.js'
import { DEFAULTS } from '../lib/store/config.js'

let tmp
before(() => { tmp = mkdtempSync(join(tmpdir(), 'xinhai-trust-')) })
after(() => { rmSync(tmp, { recursive: true, force: true }) })

const TS = 1733452800000
const line = (obj) => JSON.stringify(obj)
const NOW = 1_800_000_000_000

function buildSession(id, userText, assistantText, cwd = 'C:/x') {
  return [
    line({ type: 'session', id, createdAt: TS, cwd, agentPreset: 'desktop', data: {} }),
    line({ type: 'turn/start', seq: 1, time: TS, data: { turn: 1 } }),
    line({ type: 'user/message', seq: 2, time: TS + 1000, data: { source: { kind: 'user' }, content: [{ type: 'text', text: userText }] } }),
    line({ type: 'assistant/message', seq: 4, time: TS + 2000, data: { turn: 1, message: { content: [{ type: 'text', text: assistantText }] } } }),
  ].join('\n')
}

function setMeta(db, kv) {
  const w = db.prepare('INSERT INTO meta (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value')
  for (const [k, v] of Object.entries(kv)) w.run(k, String(v))
}

const GREEN = {
  last_meter_at: NOW - 60000,
  last_meter_backlog_ratio: '0.4000',
  last_meter_backlog_judgeable: '1',
  last_meter_stale_warns: 0,
  last_meter_sessions: JSON.stringify({ 's-ok': { u: 0, j: 120, ts: NOW - 10 * 3600e3 } }),
}

test('没留痕 → 保守档（no-meter）', () => {
  const { db, close } = openDb(join(tmp, 't1.db'))
  try {
    const t = collectTrust(db, { sessions: ['s-ok'], now: NOW })
    assert.equal(t.tier, TRUST.UNKNOWN)
    assert.ok(t.reasons.includes('no-meter'))
  } finally { close() }
})

test('三条全达标 → 可以说"库里没有"', () => {
  const { db, close } = openDb(join(tmp, 't2.db'))
  try {
    setMeta(db, GREEN)
    const t = collectTrust(db, { sessions: ['s-ok'], now: NOW })
    assert.equal(t.tier, TRUST.OK)
    assert.deepEqual(t.reasons, [])
  } finally { close() }
})

test('会话有不可解释残差 → 保守档（session-gap）', () => {
  const { db, close } = openDb(join(tmp, 't3.db'))
  try {
    setMeta(db, { ...GREEN, last_meter_sessions: JSON.stringify({ 's-ok': { u: 2, j: 120, ts: NOW - 10 * 3600e3 } }) })
    const t = collectTrust(db, { sessions: ['s-ok'], now: NOW })
    assert.equal(t.tier, TRUST.UNKNOWN)
    assert.ok(t.reasons.includes('session-gap'))
  } finally { close() }
})

test('会话还在活跃窗内 → 保守档（session-active）', () => {
  const { db, close } = openDb(join(tmp, 't3b.db'))
  try {
    setMeta(db, { ...GREEN, last_meter_sessions: JSON.stringify({ 's-ok': { u: 0, j: 120, ts: NOW - 5 * 60e3 } }) })
    const t = collectTrust(db, { sessions: ['s-ok'], now: NOW })
    assert.equal(t.tier, TRUST.UNKNOWN)
    assert.ok(t.reasons.includes('session-active'))
  } finally { close() }
})

test('指名不了会话 → 保守档（no-session），即便大盘全绿', () => {
  const { db, close } = openDb(join(tmp, 't4.db'))
  try {
    setMeta(db, GREEN)
    const t = collectTrust(db, { sessions: [], now: NOW })
    assert.equal(t.tier, TRUST.UNKNOWN)
    assert.ok(t.reasons.includes('no-session'))
  } finally { close() }
})

test('堆积比超门 / 样本不足 / 有最长未采报警 / 留痕过期 → 保守档', () => {
  const { db, close } = openDb(join(tmp, 't5.db'))
  try {
    setMeta(db, { ...GREEN, last_meter_backlog_ratio: '156.87' })
    assert.ok(collectTrust(db, { sessions: ['s-ok'], now: NOW }).reasons.includes('backlog-over'))

    // T-146：实时样本不足 100 时不许说达标，也不许说超门。
    setMeta(db, { ...GREEN, last_meter_backlog_ratio: '1.33', last_meter_backlog_judgeable: '0' })
    assert.ok(collectTrust(db, { sessions: ['s-ok'], now: NOW }).reasons.includes('backlog-unjudged'))

    setMeta(db, { ...GREEN, last_meter_stale_warns: 1 })
    assert.ok(collectTrust(db, { sessions: ['s-ok'], now: NOW }).reasons.includes('stale-warn'))

    setMeta(db, { ...GREEN, last_meter_at: NOW - 48 * 3600e3 })
    assert.ok(collectTrust(db, { sessions: ['s-ok'], now: NOW }).reasons.includes('meter-stale'))
  } finally { close() }
})

test('措辞只两种：达标说"库里没有"，未达标带"采集可能不全"', () => {
  const ok = missSentence({ scanned: 37, total: 10187, trust: { tier: TRUST.OK } })
  const unknown = missSentence({ scanned: 0, total: 10187, trust: { tier: TRUST.UNKNOWN } })
  assert.equal(ok, '扫了 37/10187，库里没有。')
  assert.equal(unknown, '扫了 0/10187，库里没有；采集可能不全。')
  assert.doesNotMatch(ok + unknown, /确实没有|肯定没说过|你没提过/)
})

test('T-97 措辞分档：词不存在才说"库里没有这个词"，词在则说"没召到"', () => {
  const absent = missSentence({ scanned: 0, total: 10, trust: { tier: TRUST.OK }, probe: { kind: 'absent', term: '紫晶' } })
  assert.equal(absent, '扫了 0/10，库里没有这个词。')

  const present = missSentence({ scanned: 0, total: 10, trust: { tier: TRUST.OK }, probe: { kind: 'present', term: '天气', df: 3 } })
  assert.match(present, /库里有提到「天气」的 3 条/)
  assert.match(present, /但这轮没召到/)
  assert.doesNotMatch(present, /库里没有/)

  const hidden = missSentence({ scanned: 0, total: 10, trust: { tier: TRUST.OK }, probe: { kind: 'hidden' } })
  assert.equal(hidden, '扫了 0/10，这轮没召到。')
  assert.doesNotMatch(hidden, /库里没有|条/)

  const weak = missSentence({ scanned: 0, total: 10, trust: { tier: TRUST.UNKNOWN }, probe: { kind: 'present', term: '天气', df: 3 } })
  assert.match(weak, /采集可能不全/)
})

test('出口：会话达标时零命中说"库里没有这个词"，活跃会话强制保守档', () => {
  const { db, close } = openDb(join(tmp, 't6.db'))
  try {
    ingestSession(db, parseSession(buildSession('s-ok', '今天天气不错', '记下了。'), { id: 's-ok' }))
    ingestSession(db, parseSession(buildSession('s-live', '刚聊完一句', '嗯。'), { id: 's-live' }))
    setMeta(db, {
      ...GREEN,
      last_meter_sessions: JSON.stringify({
        's-ok': { u: 0, j: 120, ts: Date.now() - 10 * 3600e3 },
        's-live': { u: 0, j: 3, ts: Date.now() - 60e3 },
      }),
    })
    const miss = runAction(db, 'find', { query: '紫晶螺旋欧米伽矩阵', session: 's-ok' }, new BudgetTracker(DEFAULTS.budget))
    assert.match(miss.text, /库里没有这个词。/)
    assert.doesNotMatch(miss.text, /采集可能不全/)

    const live = runAction(db, 'find', { query: '紫晶螺旋欧米伽矩阵', session: 's-live' }, new BudgetTracker(DEFAULTS.budget))
    assert.match(live.text, /库里没有这个词；采集可能不全/)
  } finally { close() }
})
