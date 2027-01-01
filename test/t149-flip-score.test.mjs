import '../support/hub-store.mjs'
/**
 * T-149：flip 回补（score-only 词频槽）单测。
 *
 * 口径：prepareQuery 产独立 flipExpansions；fast 只给已入选候选补 flip 词频（recallTerms / 候选池不动）；
 * score 把 flip 并进 weightedTerms（tagN 分子 + 有 idf 时的 bm25），但 tagDenom 只数可召回词项。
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
import { recallCandidates } from '../lib/hub/scan/fast.js'
import { termHits } from '../lib/store/hinge/derive/terms.js'
import { ALL_FEATURES_ON } from '../lib/store/config.js'

const QUERY = '我们一起歇一会儿'

function flipFixture() {
  const dir = mkdtempSync(join(tmpdir(), 'xinhai-t149-'))
  const opened = openDb(join(dir, 'frames.db'))
  const TS = 1733452800000
  const line = (o) => JSON.stringify(o)
  const mk = (id, text) => [
    line({ type: 'session', id, createdAt: TS, cwd: 'C:/x', agentPreset: 'desktop', data: {} }),
    line({ type: 'turn/start', seq: 1, time: TS, data: { turn: 1 } }),
    line({ type: 'user/message', seq: 2, time: TS + 1000, data: { source: { kind: 'user' }, content: [{ type: 'text', text }] } }),
  ].join('\n')
  ingestSession(opened.db, parseSession(mk('s0', '我们一起歇一歇'), { id: 's0' }))
  ingestSession(opened.db, parseSession(mk('s1', '你们一起歇一歇'), { id: 's1' }))
  // 只有翻称词「你们」、不含任何查询实词：不得因 flip 进候选池。
  ingestSession(opened.db, parseSession(mk('s2', '你们好'), { id: 's2' }))
  return { db: opened.db, close() { opened.close(); rmSync(dir, { recursive: true, force: true }) } }
}

function tfMapOf(text, terms) {
  const m = new Map()
  for (const h of termHits(text, new Set(terms))) m.set(h.term, (m.get(h.term) ?? 0) + 1)
  return m
}

test('T-149-1 prepareQuery：默认产独立 flipExpansions，不混进 expansions；无称代词不产 flip', () => {
  const q = prepareQuery(QUERY)
  assert.deepEqual(q.flipExpansions, [{ term: '你们', weight: 0.5, kind: 'flip' }])
  assert.ok(!q.expansions.some((e) => e.kind === 'flip' || e.term === '你们'), 'flip 不进 expansions')
  assert.deepEqual(q.pronouns, ['我们'])
  // 咱们 → 你们同样进独立槽
  assert.deepEqual(prepareQuery('咱们一起歇一会儿').flipExpansions.map((e) => e.term), ['你们'])
  // 无称代词 / 单字人称（仍按旧单字停用口径）都不产 flip
  assert.deepEqual(prepareQuery('一起歇一会儿').flipExpansions, [])
  assert.deepEqual(prepareQuery('后来').flipExpansions, [])
  assert.deepEqual(prepareQuery('你 后来').flipExpansions, [])
})

test('T-149-2 query→search：flip 只抬分翻序，recallTerms 不加 flip、候选池不变', () => {
  const { db, close } = flipFixture()
  try {
    const q = prepareQuery(QUERY)
    const rec = recallCandidates(db, q, {}, ALL_FEATURES_ON)
    assert.ok(rec.recallTerms.includes('一起'))
    assert.ok(!rec.recallTerms.includes('你们'), 'flip 词不进 recallTerms')
    assert.equal(rec.recallTerms.length, 10, 'recall 词项仍是 10 个原查询词，没有被 flip 扩一条')

    const on = search(db, QUERY, { features: ALL_FEATURES_ON, minScore: 0, limit: 10, debugInternals: true })
    const off = search(db, QUERY, { features: ALL_FEATURES_ON, minScore: 0, limit: 10, debugInternals: true, flipScore: false })
    assert.deepEqual(on.internals.candidateIds, off.internals.candidateIds, 'ON/OFF 候选池逐项一致')
    assert.equal(on.internals.candidateIds.length, 2)
    assert.ok(!on.internals.candidateIds.includes('s2:2'), '只有「你们」的条目不进候选池')
    assert.ok(!on.hits.some((h) => h.sessionId === 's2'))
    assert.equal(on.hits.length, off.hits.length)

    // OFF：原词候选 s0 第一；ON：flip 命中的 s1 从第二翻到第一。
    assert.ok(off.hits[0].textNorm.includes('我们一起歇一歇'))
    assert.ok(on.hits[0].textNorm.includes('你们一起歇一歇'))
    const onY = on.hits.find((h) => h.textNorm.includes('你们一起歇一歇'))
    const offY = off.hits.find((h) => h.textNorm.includes('你们一起歇一歇'))
    assert.equal(onY.tag, offY.tag + 1, 'flip 命中多计 1 个 tag 分子')
    assert.equal(Number(offY.tagN.toFixed(4)), 0.7)
    assert.equal(Number(onY.tagN.toFixed(4)), 0.8, 'tagDenom 仍是 10，只加分子')
    assert.ok(onY.score > offY.score && onY.gateScore > offY.gateScore)
    assert.equal(onY.cover, offY.cover)
    const onO = on.hits.find((h) => h.textNorm.includes('我们一起歇一歇'))
    const offO = off.hits.find((h) => h.textNorm.includes('我们一起歇一歇'))
    assert.equal(onO.score, offO.score, '没命中 flip 的原词候选分不变')

    // 无称代词的相近查询：默认与 flipScore:false 完全同结果（不误触发 flip）
    assert.deepEqual(prepareQuery('一起歇一会儿').flipExpansions, [])
    const onN = search(db, '一起歇一会儿', { features: ALL_FEATURES_ON, minScore: 0, limit: 10, debugInternals: true })
    const offN = search(db, '一起歇一会儿', { features: ALL_FEATURES_ON, minScore: 0, limit: 10, debugInternals: true, flipScore: false })
    assert.deepEqual(onN.internals.scoredAll, offN.internals.scoredAll)
    assert.deepEqual(onN.hits.map((h) => [h.entryId, h.score]), offN.hits.map((h) => [h.entryId, h.score]))
  } finally {
    close()
  }
})

test('T-149-3 denom：flip 进 weightedTerms 不进 tagDenom；未命中不稀释，命中只加分子', () => {
  const q = prepareQuery(QUERY)
  assert.equal(q.contentTerms.length, 10)
  const stats = { N: 20, avgLen: 12, idf: new Map([...q.contentTerms.map((t) => [t, 1]), ['你们', 0.8]]) }
  const textNorm = '你们 我们一起歇一歇'
  const tf = tfMapOf(textNorm, q.contentTerms)
  const cand = (tfMap) => ({ entryId: 'c-t149', textNorm, firstSentence: textNorm, identity: 'user', chars: textNorm.length, recallBoost: 0, tfMap })
  const plainQ = { ...q, flipExpansions: [] }
  const plain = scoreCandidate(cand(tf), plainQ, stats)
  const miss = scoreCandidate(cand(tf), q, stats)
  assert.equal(plain.tag, 7)
  assert.equal(Number(plain.tagN.toFixed(4)), 0.7)
  assert.deepEqual(miss, plain, 'flip 未命中：同分、同 tagN（分母没被稀释）')

  const hitTf = new Map(tf)
  hitTf.set('你们', 1)
  const hit = scoreCandidate(cand(hitTf), q, stats)
  assert.equal(hit.tag, plain.tag + 1)
  assert.equal(Number(hit.tagN.toFixed(4)), 0.8, 'denom 仍为 10（不含 flip），只给分子 +1')
  assert.ok(hit.score > plain.score)

  // flipScore:false 与根本没有 flipExpansions 字段的旧查询对象：都是旧行为
  const off = scoreCandidate(cand(hitTf), q, stats, { features: ALL_FEATURES_ON, flipScore: false })
  assert.deepEqual(off, plain)
  const legacy = { ...q }
  delete legacy.flipExpansions
  assert.deepEqual(scoreCandidate(cand(hitTf), legacy, stats, { features: ALL_FEATURES_ON }), plain)
})

test('T-149-4 手塞 flip 兼容：自动槽与手塞同词不重复计分，旧语义（不稀释 / 命中加分）不变', () => {
  const q = prepareQuery('我们 后来')
  assert.deepEqual(q.flipExpansions, [{ term: '你们', weight: 0.5, kind: 'flip' }])
  const stats = { N: 10, avgLen: 10, idf: new Map([['后来', 1.5], ['们', 0.4], ['你们', 0.8]]) }
  const makeCand = (keys) => ({
    entryId: 'c-flip', textNorm: '后来 你们 后来', firstSentence: '后来 你们',
    identity: 'user', chars: 9, recallBoost: 0, tfMap: new Map(keys.map((k) => [k, 1])),
  })
  const plainQ = { ...q, flipExpansions: [] }
  const handFlip = { ...q, expansions: [...q.expansions, { term: '你们', weight: 0.5, kind: 'flip' }] }
  const plain = scoreCandidate(makeCand(['后来']), plainQ, stats)
  const missFlip = scoreCandidate(makeCand(['后来']), handFlip, stats)
  assert.equal(missFlip.tag, 1)
  assert.equal(Number(missFlip.tagN.toFixed(4)), 0.5, '分母只计可召回词项（们/后来）')
  assert.ok(Math.abs(missFlip.score - plain.score) < 1e-12, '未命中的 flip 不改分')
  const hitHand = scoreCandidate(makeCand(['后来', '你们']), handFlip, stats)
  const hitAuto = scoreCandidate(makeCand(['后来', '你们']), q, stats)
  assert.equal(hitHand.tag, 2, '手塞的 flip 只计一次，自动槽不重复计分子')
  assert.equal(hitHand.tagN, 1)
  assert.deepEqual(hitHand, hitAuto, '手塞与自动槽同分')
  assert.ok(hitHand.score > missFlip.score)
})

test('T-149-5 smallTalk / 泛词停用关闭回退：flip 不绕过 noScoreTerms，也不被 smallTalk 计入', () => {
  const q = prepareQuery(QUERY)
  const stats = { N: 20, avgLen: 12, idf: new Map([...q.contentTerms.map((t) => [t, 1]), ['你们', 0.8]]) }
  const textNorm = '你们 我们一起歇一歇'
  const tf = tfMapOf(textNorm, q.contentTerms)
  tf.set('你们', 1)
  const cand = { entryId: 'c-t149', textNorm, firstSentence: textNorm, identity: 'user', chars: textNorm.length, recallBoost: 0, tfMap: tf }

  // smallTalk 整段清零：带不带 flip 都一样，全 0 判定分。
  const st = scoreCandidate(cand, { ...q, smallTalk: true }, stats, { features: ALL_FEATURES_ON })
  assert.equal(st.gateScore, 0)
  assert.equal(st.tag, 0)
  assert.equal(st.tagN, 0)
  assert.deepEqual(st, scoreCandidate(cand, { ...q, smallTalk: true, flipExpansions: [] }, stats, { features: ALL_FEATURES_ON }))

  // 只有 flip、没有实词 / 原 expansions：noScoreTerms 仍为真，不给它单靠翻称过门。
  const onlyFlip = {
    ...q, contentTerms: [], expansions: [], entityTerms: [], phrases: [], pronouns: ['我们'],
    flipExpansions: [{ term: '你们', weight: 0.5, kind: 'flip' }],
    norm: '我们', scoreNorm: '我们', trigramSet: new Set(), scoreTrigramSet: new Set(),
  }
  const onlyCand = { ...cand, tfMap: new Map([['你们', 1]]) }
  const only = scoreCandidate(onlyCand, onlyFlip, stats, { features: ALL_FEATURES_ON })
  assert.equal(only.tag, 0)
  assert.equal(only.tagN, 0)
  assert.equal(only.gateScore, 0, 'flip 不能单独开过门')
  assert.deepEqual(only, scoreCandidate(onlyCand, { ...onlyFlip, flipExpansions: [] }, stats, { features: ALL_FEATURES_ON }))

  // genericTermStopEnabled 关：smallTalk 不再清零，回旧口径；flip 仍照常只补打分。
  const featOff = { ...ALL_FEATURES_ON, genericTermStopEnabled: false }
  const oldSmall = scoreCandidate(cand, { ...q, smallTalk: true }, stats, { features: featOff })
  assert.ok(oldSmall.gateScore > 0 && oldSmall.tag > 0)
  const oldSmallNoFlip = scoreCandidate(cand, { ...q, smallTalk: true, flipExpansions: [] }, stats, { features: featOff })
  assert.equal(oldSmall.tag, oldSmallNoFlip.tag + 1)

  // 泛词（那个）开关关：回到旧口径照常计 tag，flip 仍加 1 分子。
  const gq = prepareQuery('那个 我们一起歇一会儿')
  assert.ok(gq.contentTerms.includes('那个'))
  const gText = '那个 我们一起歇一歇'
  const gc = { ...cand, textNorm: gText, firstSentence: gText, tfMap: tfMapOf(gText, gq.contentTerms), chars: gText.length }
  const gOn = scoreCandidate(gc, gq, stats, { features: ALL_FEATURES_ON })
  const gOff = scoreCandidate(gc, gq, stats, { features: featOff })
  assert.equal(gOff.tag, gOn.tag + 1, '泛词停用开时「那个」不计 tag；关时回旧口径多计它')
})
