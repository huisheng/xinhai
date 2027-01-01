import '../support/hub-store.mjs'
/**
 * 第二轮审阅 F-05：历史召回 / 使用反馈断链回归测试。
 *
 * 旧代号的「回声」只允许作为不参与决策的诊断留档：
 * scoreCandidate 不读 cand.recallBoost / opts.recallBoostBase，recallBoost 恒 0；
 * importances 不因 recalls / findHits 抬档；labelEntries 不再查 recalls / query_log。
 * 同一查询 / 同一候选池注入任意旧 feedback 行后，score / gateScore / 排序 / 重要度档位完全不变。
 */

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { openDb } from '../lib/store/raw/db/db.js'
import { parseSession } from '../lib/store/hinge/process/parse.js'
import { ingestSession } from '../lib/store/hinge/index.js'
import { search } from '../lib/hub/scan/exact.js'
import { scoreCandidate } from '../lib/hub/scan/score.js'
import { prepareQuery } from '../lib/hub/text/query.js'
import { ALL_FEATURES_ON } from '../lib/store/config.js'
import { gradeImportance, labelEntries, importanceSummary } from '../lib/store/hinge/importance.js'

const stats = {
  N: 100,
  avgLen: 40,
  idf: new Map([
    ['星图', 2.0],
    ['环带', 2.0],
    ['图环', 1.0],
  ]),
}

const q = prepareQuery('星图环带')
const cand = {
  entryId: 'c-f05',
  textNorm: '星图环带备忘',
  firstSentence: '星图环带备忘',
  identity: 'owner',
  chars: 40,
  tfMap: new Map([['星图', 2], ['环带', 1]]),
  recallBoost: 0,
}

function searchFixture() {
  const dir = mkdtempSync(join(tmpdir(), 'xinhai-round2-f05-'))
  const opened = openDb(join(dir, 'frames.db'))
  const TS = 1733452800000
  const line = (o) => JSON.stringify(o)
  const mk = (id, text) => [
    line({ type: 'session', id, createdAt: TS, cwd: 'C:/x', agentPreset: 'desktop', data: {} }),
    line({ type: 'turn/start', seq: 1, time: TS, data: { turn: 1 } }),
    line({ type: 'user/message', seq: 2, time: TS + 1000, data: { source: { kind: 'user' }, content: [{ type: 'text', text }] } }),
  ].join('\n')
  ingestSession(opened.db, parseSession(mk('s-a', '星图环带甲：备忘在左边'), { id: 's-a' }))
  ingestSession(opened.db, parseSession(mk('s-b', '星图环带乙：备忘在右边'), { id: 's-b' }))
  return { db: opened.db, close() { opened.close(); rmSync(dir, { recursive: true, force: true }) } }
}

const searchOpts = { features: ALL_FEATURES_ON, minScore: 0, limit: 10, debugInternals: true }
const snapshot = (r) => ({
  candidateIds: r.internals.candidateIds,
  scoredAll: r.internals.scoredAll.map((s) => ({ entryId: s.entryId, score: s.score, gateScore: s.gateScore })),
  hits: r.hits.map((h) => ({ entryId: h.entryId, score: h.score, gateScore: h.gateScore })),
})

function injectFeedback(db, targetIds) {
  const now = Date.now()
  const insRecall = db.prepare('INSERT OR IGNORE INTO recalls(refType, refId, at) VALUES (?, ?, ?)')
  for (const id of targetIds) {
    for (let i = 0; i < 25; i++) insRecall.run('entry', id, now - i * 1000)
  }
  const insUse = db.prepare(
    "INSERT INTO usage_samples(at, visitor_id, trace_id, round, action, term_count, hit_count, candidate_k, top3, terms, scope_key, adopted) VALUES (?, 'v-f05', 't-f05', 1, 'find', 3, 2, 4, ?, '[]', 'owner|s-f05', 1)",
  )
  for (let i = 0; i < 12; i++) insUse.run(now - i, targetIds.join(','))
  const insLog = db.prepare(
    "INSERT INTO query_log(at, query, action, hitCount, latencyMs, note, sessionId, side, topIds) VALUES (?, '星图环带', 'find', ?, 1, '', 's-f05', 'owner', ?)",
  )
  for (let i = 0; i < 12; i++) insLog.run(now - i, targetIds.length, targetIds.join(','))
}

test('F-05-1 scoreCandidate：不读 recallBoost / recallBoostBase，recallBoost 恒 0，无隐藏地板', () => {
  const noDemote = { ...ALL_FEATURES_ON, coverageDemoteEnabled: false }
  const base = scoreCandidate(cand, q, stats, { features: noDemote })
  assert.ok(base.score > 0 && base.gateScore > 0)
  assert.equal(base.recallBoost, 0)
  assert.equal(base.gateScore, base.score, '未降权时 gateScore 就是当前内容分，无旧基线常量扣减')

  for (const recallBoost of [0, 0.5, 1, 99]) {
    for (const recallBoostBase of [0, 0.5, 1]) {
      const s = scoreCandidate({ ...cand, recallBoost }, q, stats, { features: noDemote, recallBoostBase })
      assert.equal(s.recallBoost, 0, `raw=${recallBoost},base=${recallBoostBase}`)
      assert.deepEqual(s, base, `历史值 raw=${recallBoost},base=${recallBoostBase} 不得改动任何打分字段`)
    }
  }

  // 没有任何当次词面命中时，旧基座也不能把分数托成地板或让零内容过门。
  const zero = { ...cand, tfMap: new Map(), textNorm: '今天中午吃饭了', firstSentence: '今天中午吃饭了' }
  for (const recallBoostBase of [0, 0.5, 1]) {
    const s = scoreCandidate({ ...zero, recallBoost: 1 }, q, stats, { features: ALL_FEATURES_ON, recallBoostBase })
    assert.equal(s.score, 0)
    assert.equal(s.gateScore, 0)
  }
})

test('F-05-2 同一查询同一候选池：注入 recalls / usage_samples / query_log topIds 后搜索快照逐字段不变', () => {
  const { db, close } = searchFixture()
  try {
    const before = search(db, '星图环带', searchOpts)
    assert.ok(before.totalCandidates >= 2, `夹具候选应≥2，实际 ${before.totalCandidates}`)
    assert.ok(before.hits.length >= 2, `夹具命中应≥2，实际 ${before.hits.length}`)
    const beforeSnap = snapshot(before)
    const targetIds = before.internals.candidateIds

    injectFeedback(db, targetIds)
    assert.ok(Number(db.prepare('SELECT COUNT(*) c FROM recalls').get().c) > 0)
    assert.ok(Number(db.prepare('SELECT COUNT(*) c FROM usage_samples').get().c) > 0)
    assert.ok(Number(db.prepare('SELECT COUNT(*) c FROM query_log').get().c) > 0)

    const after = search(db, '星图环带', searchOpts)
    assert.deepEqual(snapshot(after), beforeSnap, '候选 / 分数 / gateScore / 排序完全不变')
    assert.deepEqual(after.internals.candidateIds, before.internals.candidateIds, '候选池严格不变')
    assert.ok(!JSON.stringify(snapshot(after)).includes('recallBoost'))
  } finally {
    close()
  }
})

test('F-05-3 labelEntries：注入历史反馈前后档位逐字段相同，且 SQL 不再查 recalls / query_log / usage_samples', () => {
  const { db, close } = searchFixture()
  try {
    const before = labelEntries(db)
    assert.equal(before.available, true)
    assert.ok(before.total >= 2)
    assert.equal(before.counts.core, 0, '纯结构基线不再因反馈产出 core')
    const ids = db.prepare('SELECT entryId FROM entries ORDER BY entryId').all().map((r) => r.entryId)
    assert.ok(ids.length >= 2)

    injectFeedback(db, ids)

    const seenSql = []
    const spy = { prepare(sql) { seenSql.push(String(sql)); return db.prepare(sql) } }
    const after = labelEntries(spy)
    assert.deepEqual(after, before, '反馈计数变化不得改变任何 label / reasons / 分布')
    assert.ok(seenSql.length > 0)
    assert.ok(!seenSql.some((s) => /\b(recalls|query_log|usage_samples)\b/i.test(s)), 'labelEntries 不得再查询历史反馈表')
    assert.deepEqual(importanceSummary(spy), {
      version: before.version,
      available: true,
      total: before.total,
      tombstoned: before.tombstoned,
      counts: before.counts,
    })
    assert.ok(after.labels.every((l) => l.reasons.some((r) => r.startsWith('feedback:') && r.includes('ignored'))))
    assert.ok(after.labels.every((l) => !l.reasons.some((r) => r.startsWith('evidence:'))))
  } finally {
    close()
  }
})

test('F-05-4 gradeImportance：同一条目无论 recalls/findHits 多少都同档同 reasons（纯结构）', () => {
  const owner = { entryId: 'e-f05', role: 'inbound', identity: 'owner', sourceKind: 'user', text: '主人私聊原话' }
  const base = gradeImportance(owner, { world: 'private' })
  assert.equal(base.level, 2)
  assert.equal(base.key, 'important')
  assert.ok(base.reasons.some((r) => r.startsWith('feedback:') && r.includes('历史反馈已忽略')))
  assert.ok(!base.reasons.some((r) => r.startsWith('evidence:')))
  for (const n of [1, 2, 3, 9, 10, 100, 100000]) {
    for (const ctx of [
      { world: 'private', recalls: n },
      { world: 'private', findHits: n },
      { world: 'private', recalls: n, findHits: n, usageSamples: n },
    ]) assert.deepEqual(gradeImportance(owner, ctx), base, `n=${n}`)
  }
  const groupOwner = gradeImportance(owner, { frame: { scene: 'group' }, recalls: 1000, findHits: 1000 })
  assert.equal(groupOwner.level, 1, '群聊主人的主人身份仍只到 normal；历史强反馈抬不动')
  assert.equal(groupOwner.key, 'normal')
})
