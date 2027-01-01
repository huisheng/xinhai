import '../support/hub-store.mjs'
/**
 * T-168 / T-169：泛词停用与元数据收窄。
 *
 * T-168 口径：泛词只在打分侧停用（BM25 词集 / tag 分子分母 / 覆盖率分母），
 *   召回词项不动；IDF 权重沿用既有 bm25（stats.idf 本来就乘）。
 *   验收看行为：命中泛词不再抬分，且同一条命中实词的候选与只命中泛词的候选不再拉开差距。
 * T-169 口径：渠道条件原先写死不下推，现在按开关下推；主路径不注人渠道锚，
 *   所以「收窄」只在调用方明确给出渠道时生效，默认池子不变（不制造该召没召）。
 */

import test from 'node:test'
import assert from 'node:assert/strict'

import { DEFAULTS, resolveConfig } from '../lib/store/config.js'
import { prepareQuery } from '../lib/hub/text/query.js'
import { scoreCandidate } from '../lib/hub/scan/score.js'
import { isGenericTerm, GENERIC_TERMS } from '../lib/hub/text/generic-terms.js'
import { narrowChannel } from '../lib/hub/scan/fast.js'

const stats = {
  N: 10,
  avgLen: 50,
  idf: new Map([['房间', 1.2], ['名字', 1.1], ['那个', 0.05], ['怎么', 0.04]]),
}

function cand(entryId, terms, identity = 'owner') {
  return {
    entryId,
    textNorm: terms.join(' '),
    firstSentence: terms.join(' '),
    identity,
    chars: 40,
    tfMap: new Map(terms.map((t) => [t, 1])),
    recallBoost: 0,
  }
}

const ON = { ...DEFAULTS.features }

test('T-168 泛词表口径：只收指代 / 虚词套话，有实义的动词与名词不进表', () => {
  assert.equal(isGenericTerm('这个'), true)
  assert.equal(isGenericTerm('怎么'), true)
  assert.equal(isGenericTerm('  那个  '), true, '去空白后仍认得')
  assert.equal(isGenericTerm('知道'), false, '知道的「知道」算动作，不进泛词表')
  assert.equal(isGenericTerm('记得'), false)
  assert.equal(isGenericTerm('时间'), false)
  assert.equal(isGenericTerm(''), false)
  assert.ok(GENERIC_TERMS.size >= 20, '泛词表不至于只剩几个词')
})

/** 正文一致的候选：差别只在词频表里多不多一个泛词，排除字符层干扰。 */
function sameText(entryId, terms) {
  return {
    entryId,
    textNorm: '今天聊了房间和名字',
    firstSentence: '今天聊了房间和名字',
    identity: 'owner',
    chars: 12,
    tfMap: new Map(terms.map((t) => [t, 1])),
    recallBoost: 0,
  }
}

test('T-168 默认开：命中泛词不再抬分（含泛词的候选与只命中实词的候选同分）', () => {
  const q = prepareQuery('那个 房间')
  const withGeneric = scoreCandidate(sameText('a', ['那个', '房间']), q, stats, { features: ON })
  const onlyReal = scoreCandidate(sameText('b', ['房间']), q, stats, { features: ON })
  assert.equal(withGeneric.tagN, onlyReal.tagN, 'tag 分子与分母同步剔泛词，覆盖率不虚高')
  assert.equal(withGeneric.cover, onlyReal.cover, '覆盖率分母不含泛词')
  // 词级分量（BM25 / tag / 覆盖率）必须完全相等；trigram 是字符级形状相似度，不属 T-168 词级口径，
  // 仍可能因句子里多了两个字轻微变化，这里只要求涨幅可忽略。
  assert.equal(withGeneric.bm25, onlyReal.bm25, 'BM25 词集已剔泛词')
  assert.ok(Math.abs(withGeneric.score - onlyReal.score) < 1e-9, '泛词不再贡献排序分')
})

test('T-168 关掉开关回旧行为：命中泛词的那条分更高', () => {
  const q = prepareQuery('那个 房间')
  const off = { ...DEFAULTS.features, genericTermStopEnabled: false }
  const withGeneric = scoreCandidate(sameText('a', ['那个', '房间']), q, stats, { features: off })
  const onlyReal = scoreCandidate(sameText('b', ['房间']), q, stats, { features: off })
  assert.ok(withGeneric.score > onlyReal.score, '旧路径下多命中一个词就多拿分')
  assert.ok(withGeneric.bm25 > onlyReal.bm25, 'BM25 词集里还有泛词')
})

test('T-168 纯泛词查询：分母剔空时覆盖率记 1、门槛分归 0，不靠泛词过门', () => {
  const q = prepareQuery('那个 怎么')
  const hit = scoreCandidate(cand('a', ['那个', '怎么']), q, stats, { features: ON })
  assert.equal(hit.queryTermN, 0)
  assert.equal(hit.cover, 1)
  assert.equal(hit.gateScore, 0, '只有泛词命中时不给过门分')
})

test('T-169 渠道收窄：开关开且给了渠道才下推，缺渠道或关开关一律不窄', () => {
  assert.equal(narrowChannel(DEFAULTS.features, { channel: ' qq ' }), 'qq', '去空白后下推')
  assert.equal(narrowChannel(DEFAULTS.features, {}), undefined, '没给渠道就不窄（主路径默认）')
  assert.equal(narrowChannel({ ...DEFAULTS.features, metaNarrowEnabled: false }, { channel: 'qq' }), undefined, '关掉开关回旧路径')
  assert.equal(narrowChannel({ ...DEFAULTS.features, metaNarrowEnabled: false }, { channel: '' }), undefined, '空串不收窄')
})

test('T-169/T-168 出厂默认两键都开（本体口径：本机开的功能出厂即默认开）', () => {
  const cfg = resolveConfig({})
  assert.equal(DEFAULTS.features.genericTermStopEnabled, true)
  assert.equal(DEFAULTS.features.metaNarrowEnabled, true)
  assert.equal(cfg.features.genericTermStopEnabled, true)
  assert.equal(cfg.features.metaNarrowEnabled, true)
})
