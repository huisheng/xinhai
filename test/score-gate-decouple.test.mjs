import '../support/hub-store.mjs'
/**
 * 门槛与排序解耦 + 第二轮 F-05 历史反馈断链单测：
 * - gateScore 取覆盖率降权前的内容融合分，score 才受覆盖率降权；
 * - cand.recallBoost / opts.recallBoostBase 不再抬分或扣门槛；
 * - fusionSum 仍按原权重表（含 legacy fusion.recall 旧默认 1.0）归一回旧量纲，不放松绝对门槛。
 */

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { scoreCandidate } from '../lib/hub/scan/score.js'
import { prepareQuery } from '../lib/hub/text/query.js'
import { weakTag } from '../lib/hub/actions.js'
import { ALL_FEATURES_ON, DEFAULTS } from '../lib/store/config.js'

const stats = {
  N: 100,
  avgLen: 40,
  idf: new Map([
    ['星图', 2.0],
    ['环带', 2.0],
    ['图环', 1.0],
  ]),
}

/** 与查询零重合的候选：只有正文长度，没有命中词。 */
function blankCand() {
  return {
    entryId: 'e0',
    textNorm: '今天中午吃饭了',
    firstSentence: '今天中午吃饭了',
    identity: 'owner',
    chars: 40,
    tfMap: new Map(),
    recallBoost: 0,
  }
}

test('F-05：cand.recallBoost 与 opts.recallBoostBase 不再抬分或扣门槛；零内容分恒 0', () => {
  const q = prepareQuery('星图环带')
  const noDemote = { ...ALL_FEATURES_ON, coverageDemoteEnabled: false }
  const clean = scoreCandidate(blankCand(), q, stats, { features: noDemote })
  const history = scoreCandidate({ ...blankCand(), recallBoost: 1 }, q, stats, { features: noDemote, recallBoostBase: 1 })
  assert.equal(clean.recallBoost, 0, '兼容字段恒 0，不再映射满回声')
  assert.equal(history.recallBoost, 0, '传满回声也恒 0')
  assert.deepEqual(history, clean, '旧召回计数 / 旧基座不得造成任何分差')
  assert.equal(clean.score, 0)
  assert.equal(clean.gateScore, 0)
  assert.ok(clean.gateScore < DEFAULTS.relevance.minScore)
})

test('F-05：零内容 + 覆盖率降权也不靠 legacy 基座产生地板分', () => {
  const q = prepareQuery('星图环带')
  const row = scoreCandidate(blankCand(), q, stats, { features: ALL_FEATURES_ON, recallBoostBase: 0.5 })
  assert.equal(row.score, 0, '旧 base=0.5 的 0.125 / 0.0875 地板必须消失')
  assert.equal(row.gateScore, 0)
})

test('F-05：未开覆盖率降权时 gateScore 与 score 同值；历史计数不再改任何分量', () => {
  const q = prepareQuery('星图环带')
  const cand = { ...blankCand(), tfMap: new Map([['星图', 2], ['环带', 1]]) }
  const f = { ...ALL_FEATURES_ON, coverageDemoteEnabled: false }
  const base = scoreCandidate(cand, q, stats, { features: f })
  const heavy = scoreCandidate({ ...cand, recallBoost: 1 }, q, stats, { features: f, recallBoostBase: 0.5 })
  assert.deepEqual(heavy, base, '只变历史 counts / 旧 base 时逐字段相等')
  assert.ok(base.score > 0)
  assert.ok(Math.abs(base.gateScore - base.score) < 1e-12)
})

test('F-05：旧 base 0→0.5、回声 0→1 对真实命中不抬排序分，也不再需要门槛扣减', () => {
  const q = prepareQuery('星图环带')
  const cand = { ...blankCand(), tfMap: new Map([['星图', 2], ['环带', 1]]) }
  const noDemote = { ...ALL_FEATURES_ON, coverageDemoteEnabled: false }
  const noBase = scoreCandidate(cand, q, stats, { features: noDemote, recallBoostBase: 0 })
  const withBase = scoreCandidate({ ...cand, recallBoost: 1 }, q, stats, { features: noDemote, recallBoostBase: 0.5 })
  assert.deepEqual(withBase, noBase)
  assert.equal(withBase.gateScore, noBase.score, 'gateScore 就是未降权内容分，无任何常值扣减')
})

test('覆盖率降权只动排序分，不动过门分（gate 只由当次查询/正文派生）', () => {
  const q = prepareQuery('星图环带穿越')
  // 只命中一个双字词 → cover 低，降权生效
  const cand = { ...blankCand(), tfMap: new Map([['星图', 1]]) }
  const on = scoreCandidate(cand, q, stats, { features: ALL_FEATURES_ON, demoteLambda: 0.3 })
  const off = scoreCandidate(cand, q, stats, {
    features: { ...ALL_FEATURES_ON, coverageDemoteEnabled: false },
    demoteLambda: 0.3,
  })
  assert.ok(on.cover < 1)
  assert.ok(on.score < off.score, '降权应压低排序分')
  assert.ok(Math.abs(on.gateScore - off.gateScore) < 1e-12, '过门分不应被降权影响')
  assert.equal(off.gateScore, off.score, '关闭降权时 gateScore 与 score 同值')
})

test('弱标口径跟随过门分，而不是排序分', () => {
  const minScore = DEFAULTS.relevance.minScore
  const weakBand = DEFAULTS.relevance.weakBand
  // 排序分看着过了线，但过门分没到 → 不该挂「勉强对」（它本来就不该进池）
  assert.equal(weakTag({ score: minScore * 1.5, gateScore: minScore * 0.9 }, minScore, weakBand), '')
  // 过门分刚好压线 → 挂「勉强对」
  assert.equal(weakTag({ score: minScore * 1.5, gateScore: minScore * 1.01 }, minScore, weakBand), '[勉强对]')
  // 只有排序分（旧对象）时回退，不炸
  assert.equal(weakTag({ score: minScore * 1.01 }, minScore, weakBand), '[勉强对]')
})
