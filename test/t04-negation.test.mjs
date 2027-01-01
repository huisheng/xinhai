import '../support/hub-store.mjs'
/**
 * T-04 否定邻域降权测试（独立开关，出厂默认关）：
 *   - 默认关：features 默认契约不变、无新字段、分数/排序/结果与旧版一致；
 *   - 开关开：正例不误伤、否定对照软降权、无否定不降、双否定/A-不-A/例外词不误判；
 *   - 只压排序分 score（乘 1−negationPenalty），不动 gateScore / 门槛 / 召回，不硬删；
 *   - 降权分量与可解释标记随命中返回；同输入结果确定。
 */

import { test, before, after } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DEFAULTS, ALL_FEATURES_ON, FEATURES_ALL_OFF, resolveConfig, resolveCliFeatures } from '../lib/store/config.js'
import { analyzeNegation, termPolarity, negationAlignment, NEGATION_DEMOTE_LAMBDA } from '../lib/hub/text/negation.js'
import { scoreCandidate } from '../lib/hub/scan/score.js'
import { prepareQuery } from '../lib/hub/text/query.js'
import { search } from '../lib/hub/scan/exact.js'
import { openDb } from '../lib/store/raw/db/db.js'
import { parseSession } from '../lib/store/hinge/process/parse.js'
import { ingestSession } from '../lib/store/hinge/index.js'

const FEATURE_KEY = 'negationDownweightEnabled'

// ── 合成打分夹具 ────────────────────────────────────────────────────────────
const stats = {
  N: 100,
  avgLen: 40,
  idf: new Map([['星图', 2], ['环带', 2], ['喜欢', 1.5], ['欢星', 1], ['图环', 1], ['不喜', 1]]),
}
const SCORE_OFF = { ...ALL_FEATURES_ON, coverageDemoteEnabled: false, recallBoostEnabled: false, phraseBoostEnabled: false }
const SCORE_ON = { ...SCORE_OFF, [FEATURE_KEY]: true }
const FUSION_NO_TRIGRAM = { ...DEFAULTS.relevance.fusion, trigram: 0 }

function rowFor(text, features = SCORE_ON, q = prepareQuery('喜欢星图环带')) {
  const tfMap = new Map(q.contentTerms.filter((t) => text.includes(t)).map((t) => [t, 1]))
  const cand = {
    entryId: text,
    textNorm: text,
    firstSentence: text,
    identity: 'owner',
    chars: text.length,
    tfMap,
    recallBoost: 0,
  }
  return scoreCandidate(cand, q, stats, { features, fusion: FUSION_NO_TRIGRAM })
}

// ── 开关：出厂默认关，独立于 ALL_FEATURES_ON / --features on ─────────────────
test('T-04 开关默认关：不改既有 features 键表 / 默认契约，显式 true 才可枚举地打开', () => {
  assert.equal(DEFAULTS.features[FEATURE_KEY], false)
  assert.equal(Object.prototype.propertyIsEnumerable.call(DEFAULTS.features, FEATURE_KEY), false)
  assert.equal(Object.keys(DEFAULTS.features).includes(FEATURE_KEY), false)

  const base = resolveConfig({}).features
  assert.equal(base[FEATURE_KEY], false)
  assert.equal(Object.keys(base).includes(FEATURE_KEY), false)
  assert.equal(Object.keys(base).length, Object.keys(DEFAULTS.features).length)
  // 既有三项 + 第三轮审阅后默认关闭的两项召回诊断；其余可枚举项保持默认开。
  const offKeys = Object.keys(base).filter((k) => !base[k]).sort()
  assert.deepEqual(offKeys, ['audienceNoCtxOwnerEnabled', 'recallBoostEnabled', 'tagMultiCharOnlyEnabled', 'tagStopwordFloorEnabled', 'usageLogEnabled'])

  // 独立开关：--features on / ALL_FEATURES_ON / FEATURES_ALL_OFF 都不暗中打开它。
  assert.equal(ALL_FEATURES_ON[FEATURE_KEY], false)
  assert.equal(Object.keys(ALL_FEATURES_ON).includes(FEATURE_KEY), false)
  assert.equal(FEATURES_ALL_OFF[FEATURE_KEY], false)
  assert.equal(Object.keys(FEATURES_ALL_OFF).includes(FEATURE_KEY), false)
  assert.equal(resolveCliFeatures('on')[FEATURE_KEY], false)
  assert.equal(resolveCliFeatures('off')[FEATURE_KEY], false)
  assert.equal(resolveCliFeatures(undefined)[FEATURE_KEY], false)

  const on = resolveConfig({ features: { [FEATURE_KEY]: true } }).features
  assert.equal(on[FEATURE_KEY], true)
  assert.equal(Object.prototype.propertyIsEnumerable.call(on, FEATURE_KEY), true)
  assert.equal(Object.keys(on).includes(FEATURE_KEY), true)
  assert.equal({ ...on }[FEATURE_KEY], true, '打开后展开 features 仍能透传开关')
  assert.equal(resolveConfig({ features: { [FEATURE_KEY]: 'true' } }).features[FEATURE_KEY], true)
  assert.equal(resolveConfig({ xinhai: { features: { [FEATURE_KEY]: true } } }).features[FEATURE_KEY], true)
  const off = resolveConfig({ features: { [FEATURE_KEY]: false } }).features
  assert.equal(off[FEATURE_KEY], false)
  assert.equal(Object.keys(off).includes(FEATURE_KEY), false)
})

// ── 纯函数：否定提示、邻域、奇偶抵消、例外与 A-不-A ───────────────────────────
test('T-04 否定分析：复合提示词 / 窗口 / 例外词 / A-不-A / 双否定', () => {
  const cuesOf = (text, opts) => analyzeNegation(text, opts).cues.map((c) => c.cue)
  assert.deepEqual(cuesOf('不喜欢'), ['不'])
  assert.deepEqual(cuesOf('没有帮助'), ['没有'], '「没有」作为一个复合提示词，不拆成「没」+「有」')
  assert.deepEqual(cuesOf('无法想象'), ['无法'])
  assert.deepEqual(cuesOf('并非如此'), ['并非'])
  assert.deepEqual(cuesOf('别去'), ['别'])
  assert.deepEqual(cuesOf('未完成'), ['未'])
  assert.deepEqual(cuesOf('无须担心'), ['无须'])

  // 例外词里的提示字不表否定，不误伤正例。
  for (const ok of [
    '不断学习', '特别喜欢', '非常喜欢', '无论怎样', '别人说的', '没关系',
    '有别的小鱼', '是否喜欢', '能否喜欢', '否则喜欢', '不然喜欢', '不过喜欢',
    '不少喜欢', '不错的地方', '无意中喜欢', '无数喜欢', '无线网络', '非要喜欢',
  ]) {
    assert.equal(analyzeNegation(ok).cues.length, 0, `${ok} 不应产生否定提示词`)
  }
  assert.equal(termPolarity(analyzeNegation('有别的小鱼喜欢星图'), '喜欢').negated, false)
  assert.equal(termPolarity(analyzeNegation('是否可以外接一个记忆插件'), '记忆').negated, false)
  assert.equal(termPolarity(analyzeNegation('不过星图环带确实好看'), '星图').negated, false)
  assert.equal(termPolarity(analyzeNegation('这个不错的地方'), '地方').negated, false)
  assert.deepEqual(cuesOf('不断学习喜欢'), [], '「不断」掩码后不误标后面的「喜欢」')
  assert.deepEqual(cuesOf('特别喜欢'), [])
  assert.equal(termPolarity(analyzeNegation('不断学习'), '学习').negated, false)
  assert.equal(termPolarity(analyzeNegation('特别喜欢'), '喜欢').negated, false)
  assert.equal(termPolarity(analyzeNegation('非常喜欢'), '喜欢').negated, false)
  // 「要」不是单字否定提示（「又要强行」不能被误判成否定）；「休想」等复合词仍是否定。
  assert.deepEqual(cuesOf('又要强行带她来这个世界'), [])
  assert.equal(termPolarity(analyzeNegation('又要强行带她来'), '强行').negated, false)
  assert.deepEqual(cuesOf('休想离开'), ['休想'])
  assert.equal(termPolarity(analyzeNegation('休想离开'), '离开').negated, true)
  // A-没-A（有没有）与 A-不-A 一样记中性；不能把「有没有别的小鱼」当「没有别的小鱼」。
  assert.deepEqual(cuesOf('有没有别的小鱼'), [])
  assert.equal(termPolarity(analyzeNegation('有没有别的小鱼'), '小鱼').negated, false)
  assert.deepEqual(cuesOf('没有别的小鱼'), ['没有'])
  assert.equal(termPolarity(analyzeNegation('没有别的小鱼喜欢'), '小鱼').negated, true)

  // 邻域：默认向后 6 字，遇空白 / 标点即断；可选 window 覆盖。
  assert.equal(termPolarity(analyzeNegation('不喜欢'), '喜欢').negated, true)
  assert.equal(termPolarity(analyzeNegation('不喜欢', { window: 0 }), '喜欢').negated, false)
  assert.equal(termPolarity(analyzeNegation('不喜欢 喜欢'), '喜欢').kind, 'ambiguous', '空格断开邻域，两处极性相左记歧义')
  assert.equal(termPolarity(analyzeNegation('我不喜欢星图环带'), '星图').negated, true, '6 字窗口覆盖到第 6 个字')
  assert.equal(termPolarity(analyzeNegation('我不喜欢星图环带呀'), '环带').negated, true)
  const longAfter = analyzeNegation('不一二三四五六七喜欢')
  assert.equal(termPolarity(longAfter, '喜欢').negated, false, '窗口外不归否定邻域')

  // 奇偶：双否定抵消为肯定，三否定为否定。
  assert.equal(termPolarity(analyzeNegation('我不是不喜欢'), '喜欢').negated, false)
  assert.equal(termPolarity(analyzeNegation('没有不喜欢'), '喜欢').negated, false)
  assert.equal(termPolarity(analyzeNegation('不得不喜欢'), '喜欢').negated, false)
  assert.equal(termPolarity(analyzeNegation('不是不不喜欢'), '喜欢').negated, true)

  // A-不-A 反复问句：中性，不当作肯定或否定；其中的「喜欢」不参与极性对照。
  for (const a of ['喜不喜欢', '喜欢不喜欢']) {
    const an = analyzeNegation(a)
    assert.equal(an.cues.length, 0, `${a} 不产生否定提示词`)
    assert.notEqual(termPolarity(an, '喜欢').kind, 'content', `${a} 中词项记中性 / 跳过`)
  }
  assert.equal(negationAlignment('喜不喜欢猫', ['喜欢'], '我喜欢猫').penalty, 0)
  assert.equal(negationAlignment('喜不喜欢猫', ['喜欢'], '我不喜欢猫').penalty, 0)

  // 提示词本身不当普通词项比较：仅「没有」对上时 compared=0，不因否定词错杀。
  const cueOnly = negationAlignment('没有', ['没有'], '没有')
  assert.equal(cueOnly.compared, 0)
  assert.equal(cueOnly.penalty, 0)
  assert.equal(cueOnly.tag, '')
  const withObject = negationAlignment('没有帮助', ['没有', '有帮', '帮助'], '有帮助')
  assert.ok(withObject.compared > 0 && withObject.mismatch > 0, '对照来自实词「有帮 / 帮助」，不是提示词本身')
  assert.ok(withObject.penalty > 0)
})

// ── 打分侧：开启时软降权，关闭时零差异，gateScore 不动 ────────────────────────
test('T-04 关闭零差异：默认 features 与旧版等价 features 打分对象逐字段相同、无降权字段', () => {
  const defaultFeatures = resolveConfig({}).features
  const legacyFeatures = { ...defaultFeatures } // 展开会略去不可枚举的 T-04 默认关开关，等价改前对象
  assert.equal(Object.prototype.hasOwnProperty.call(legacyFeatures, FEATURE_KEY), false)
  for (const text of ['我喜欢星图环带', '我不喜欢星图环带', '我特别喜欢星图环带', '今天天气不错']) {
    const a = rowFor(text, defaultFeatures)
    const b = rowFor(text, legacyFeatures)
    assert.deepEqual(a, b, `${text}: 默认关闭应与旧版逐字段一致`)
    for (const key of ['negationPenalty', 'negationTag', 'negationMismatch', 'negationCompared']) {
      assert.equal(Object.prototype.hasOwnProperty.call(a, key), false, `关闭时不应带 ${key}`)
    }
  }
})

test('T-04 开启：正例不误伤 / 否定对照软降权 / 无否定不降 / gateScore 不变', () => {
  const pos = rowFor('我喜欢星图环带', SCORE_ON)
  const posOff = rowFor('我喜欢星图环带', SCORE_OFF)
  const emphatic = rowFor('我特别喜欢星图环带', SCORE_ON)
  const emphaticOff = rowFor('我特别喜欢星图环带', SCORE_OFF)
  for (const [on, off, label] of [[pos, posOff, '喜欢'], [emphatic, emphaticOff, '特别喜欢']]) {
    assert.equal(on.negationPenalty, 0, `${label}: 正例不降`)
    assert.equal(on.negationTag, '', `${label}: 无降权标记`)
    assert.equal(on.score, off.score, `${label}: 排序分不变`)
    assert.equal(on.gateScore, off.gateScore)
  }

  const neg = rowFor('我不喜欢星图环带', SCORE_ON)
  const negOff = rowFor('我不喜欢星图环带', SCORE_OFF)
  assert.equal(neg.negationPenalty, NEGATION_DEMOTE_LAMBDA)
  assert.equal(neg.negationMismatch, neg.negationCompared)
  assert.ok(neg.negationCompared > 0)
  assert.match(neg.negationTag, /^否定相左：查询肯定·候选否定$/)
  assert.ok(Math.abs(neg.score - negOff.score * (1 - neg.negationPenalty)) < 1e-12, '排序分乘 1−penalty')
  assert.ok(neg.score < negOff.score, '否定对照排序分下降')
  assert.equal(neg.gateScore, negOff.gateScore, 'gateScore 不随降权变化，门槛判定不受影响')
  assert.equal(neg.cover, negOff.cover, '覆盖率不动')
  // score 与 gateScore 解耦：同一候选带 penalty 后 score 低于 gateScore。
  assert.ok(neg.score < neg.gateScore)

  // 无否定查询：开启也不降任何项。
  const qPlain = prepareQuery('星图环带')
  const plainOn = rowFor('我喜欢星图环带', SCORE_ON, qPlain)
  const plainOff = rowFor('我喜欢星图环带', SCORE_OFF, qPlain)
  assert.equal(plainOn.negationPenalty, 0)
  assert.equal(plainOn.negationTag, '')
  assert.equal(plainOn.score, plainOff.score)
  assert.equal(plainOn.gateScore, plainOff.gateScore)
})

test('T-04 查询侧否定：查询否定时候选肯定者被降权、同极性否定候选不降', () => {
  const qNeg = prepareQuery('不喜欢星图环带')
  const negSame = rowFor('我不喜欢星图环带', SCORE_ON, qNeg)
  const negSameOff = rowFor('我不喜欢星图环带', SCORE_OFF, qNeg)
  assert.equal(negSame.negationPenalty, 0, '查询与候选都否定：极性一致不降')
  assert.equal(negSame.negationTag, '')
  assert.equal(negSame.score, negSameOff.score)
  assert.equal(negSame.gateScore, negSameOff.gateScore)

  const posOpp = rowFor('我喜欢星图环带', SCORE_ON, qNeg)
  const posOppOff = rowFor('我喜欢星图环带', SCORE_OFF, qNeg)
  assert.ok(posOpp.negationPenalty > 0)
  assert.equal(posOpp.negationTag, '否定相左：查询否定·候选肯定')
  assert.ok(posOpp.score < posOppOff.score)
  assert.equal(posOpp.gateScore, posOppOff.gateScore)
})

test('T-04 只改次序不硬删：排序反转、同输入确定性（软降权排序层）', () => {
  const qPos = prepareQuery('喜欢星图环带')
  const pos = rowFor('我特别喜欢星图环带', SCORE_ON, qPos)
  const neg = rowFor('我不喜欢星图环带', SCORE_ON, qPos)
  const posOff = rowFor('我特别喜欢星图环带', SCORE_OFF, qPos)
  const negOff = rowFor('我不喜欢星图环带', SCORE_OFF, qPos)
  // 降权前否定候选因正文更短略高；降权后落到肯定候选之后。
  assert.ok(negOff.score > posOff.score, '关闭时旧排序：否定候选在前')
  assert.ok(pos.score > neg.score, '开启后否定候选被软压到肯定候选之后')
  assert.equal(negOff.score > posOff.score ? negOff.gateScore > posOff.gateScore : true, true)
  assert.equal(pos.gateScore, posOff.gateScore)
  assert.equal(neg.gateScore, negOff.gateScore)
  // 两条都还在（软降权不是过滤），且同输入重复打分完全一致。
  const again = rowFor('我不喜欢星图环带', SCORE_ON, qPos)
  assert.deepEqual(again, neg)
  assert.deepEqual([pos, neg].map((r) => r.entryId).sort(), ['我不喜欢星图环带', '我特别喜欢星图环带'].sort())
})

// ── 检索集成：真实 search 管线的召回 / 门槛 / 排序 / 命中标记 ─────────────────
let tmp
let db
let closeDb
const TS = 1733452800000
const DOCS = [
  ['pos', '我喜欢星图环带'],
  ['neg', '我不喜欢星图环带'],
  ['neg2', '我不喜欢星图环带这种东西'],
  ['pos2', '我特别喜欢星图环带'],
  ['negLead', '我不喜欢户外运动，不过星图环带确实好看'],
]
function makeSession(id, text) {
  const line = (o) => JSON.stringify(o)
  const payload = [
    line({ type: 'session', id, createdAt: TS, cwd: 'C:/x', agentPreset: 'desktop', data: {} }),
    line({ type: 'turn/start', seq: 1, time: TS, data: { turn: 1 } }),
    line({ type: 'user/message', seq: 2, time: TS + 1000, data: { source: { kind: 'user' }, content: [{ type: 'text', text }] } }),
    line({ type: 'assistant/message', seq: 4, time: TS + 2000, data: { turn: 1, message: { content: [{ type: 'text', text: '好的，记下了。' }] } } }),
  ].join('\n')
  return parseSession(payload, { id })
}

before(() => {
  tmp = mkdtempSync(join(tmpdir(), 'xinhai-t04-'))
  const opened = openDb(join(tmp, 'negation.db'))
  db = opened.db
  closeDb = opened.close
  for (const [id, text] of DOCS) ingestSession(db, makeSession(id, text))
})
after(() => {
  try { closeDb?.() } finally { rmSync(tmp, { recursive: true, force: true }) }
})

const SEARCH_OFF = { ...ALL_FEATURES_ON, coverageDemoteEnabled: false, recallBoostEnabled: false, phraseBoostEnabled: false }
const SEARCH_ON = { ...SEARCH_OFF, [FEATURE_KEY]: true }
const TAGS_KEYS = ['negationPenalty', 'negationTag', 'negationMismatch', 'negationCompared']

function searchRows(query, features, extra = {}) {
  const res = search(db, query, { features, minScore: 0, relaxFactor: 1, limit: 20, ...extra })
  return { res, rows: new Map(res.hits.map((h) => [h.textNorm, h])) }
}
function stableResult(res) {
  return {
    hits: res.hits.map((h) => ({
      entryId: h.entryId, score: h.score, gateScore: h.gateScore, bm25: h.bm25, cover: h.cover,
      negationPenalty: h.negationPenalty, negationTag: h.negationTag,
      negationMismatch: h.negationMismatch, negationCompared: h.negationCompared,
    })),
    total: res.total, totalCandidates: res.totalCandidates, relaxed: res.relaxed,
    topScore: res.topScore, topGateScore: res.topGateScore, tailScore: res.tailScore,
  }
}

test('T-04 检索默认关闭零差异：同库同查询命中/分数/次序/门槛结果与旧特征对象相同，且无降权字段', () => {
  const defaultFeatures = resolveConfig({}).features
  const legacyFeatures = { ...defaultFeatures }
  for (const q of ['喜欢星图环带', '不喜欢星图环带', '星图环带']) {
    const base = searchRows(q, defaultFeatures)
    const legacy = searchRows(q, legacyFeatures)
    for (const h of base.res.hits) {
      for (const k of TAGS_KEYS) assert.equal(Object.prototype.hasOwnProperty.call(h, k), false, `默认关不应带 ${k}`)
    }
    assert.deepEqual(stableResult(base.res), stableResult(legacy.res))
  }
})

test('T-04 检索开启：正例不降、否定对照降权改序、无否定不降', () => {
  // 查询肯定：正例（含「特别喜欢」例外词）不降，否定候选降权并掉到肯定候选之后。
  const off = searchRows('喜欢星图环带', SEARCH_OFF)
  const on = searchRows('喜欢星图环带', SEARCH_ON)
  const offOrder = off.res.hits.map((h) => h.textNorm)
  const onOrder = on.res.hits.map((h) => h.textNorm)
  assert.ok(offOrder.indexOf('我不喜欢星图环带') < offOrder.indexOf('我特别喜欢星图环带'), `关闭旧序应否定候选在前：${offOrder}`)
  assert.ok(onOrder.indexOf('我不喜欢星图环带') > onOrder.indexOf('我特别喜欢星图环带'), `开启后应被软压到后：${onOrder}`)
  for (const positive of ['我喜欢星图环带', '我特别喜欢星图环带']) {
    const a = off.rows.get(positive)
    const b = on.rows.get(positive)
    assert.equal(b.negationPenalty, 0, `${positive}: 正例不降`)
    assert.equal(b.negationTag, '')
    assert.equal(b.score, a.score, `${positive}: 排序分不变`)
    assert.equal(b.gateScore, a.gateScore)
  }
  for (const negative of ['我不喜欢星图环带', '我不喜欢星图环带这种东西', '我不喜欢户外运动，不过星图环带确实好看']) {
    const a = off.rows.get(negative)
    const b = on.rows.get(negative)
    assert.ok(a && b, `${negative} 应在两侧命中里`)
    assert.ok(b.negationPenalty > 0, `${negative}: 否定对照应降权`)
    assert.match(b.negationTag, /^否定相左：查询肯定·候选否定$/)
    assert.ok(b.score < a.score)
    assert.equal(b.gateScore, a.gateScore, '降权不改 gateScore')
  }
  // 查询否定：同极性否定候选不降并居前，肯定候选被降权改序。
  const negOff = searchRows('不喜欢星图环带', SEARCH_OFF)
  const negOn = searchRows('不喜欢星图环带', SEARCH_ON)
  for (const same of ['我不喜欢星图环带', '我不喜欢星图环带这种东西']) {
    const a = negOff.rows.get(same)
    const b = negOn.rows.get(same)
    assert.equal(b.negationPenalty, 0)
    assert.equal(b.score, a.score)
    assert.equal(b.gateScore, a.gateScore)
  }
  assert.ok(negOn.res.hits.findIndex((h) => h.textNorm === '我不喜欢星图环带') < negOn.res.hits.findIndex((h) => h.textNorm === '我喜欢星图环带'))
  for (const opp of ['我喜欢星图环带', '我特别喜欢星图环带']) {
    const a = negOff.rows.get(opp)
    const b = negOn.rows.get(opp)
    assert.ok(b.negationPenalty > 0, `${opp}: 查询否定而候选肯定应降权`)
    assert.equal(b.negationTag, '否定相左：查询否定·候选肯定')
    assert.ok(b.score < a.score)
    assert.equal(b.gateScore, a.gateScore)
  }
  // 中性 / 无否定查询对上无否定候选：零降权、分数与关闭逐项相同；
  // 候选侧否定（「星图环带」对上「我不喜欢星图环带」）则按候选侧邻域软降，gateScore 仍不动。
  const plainOff = searchRows('星图环带', SEARCH_OFF)
  const plainOn = searchRows('星图环带', SEARCH_ON)
  for (const same of ['我喜欢星图环带', '我特别喜欢星图环带']) {
    const h = plainOn.rows.get(same)
    assert.equal(h.negationPenalty, 0)
    assert.equal(h.negationTag, '')
    assert.equal(h.score, plainOff.rows.get(h.textNorm).score)
    assert.equal(h.gateScore, plainOff.rows.get(h.textNorm).gateScore)
  }
  for (const negated of ['我不喜欢星图环带', '我不喜欢星图环带这种东西']) {
    const h = plainOn.rows.get(negated)
    assert.ok(h.negationPenalty > 0, `${negated}: 查询中性、候选侧否定命中词邻域应软降`)
    assert.equal(h.negationTag, '否定相左：查询肯定·候选否定')
    assert.ok(h.score < plainOff.rows.get(negated).score)
    assert.equal(h.gateScore, plainOff.rows.get(negated).gateScore)
  }
})

test('T-04 检索开启不硬删：降权项仍在池/命中里，门槛只认 gateScore', () => {
  const minScore = 0.28
  const off = searchRows('喜欢星图环带', SEARCH_OFF, { minScore })
  const on = searchRows('喜欢星图环带', SEARCH_ON, { minScore })
  assert.equal(on.res.total, off.res.total, '降权不得减少命中数')
  assert.equal(on.res.totalCandidates, off.res.totalCandidates, '降权不得改变候选池')
  assert.deepEqual([...on.rows.keys()].sort(), [...off.rows.keys()].sort(), '同一批命中条目全部保留')
  const neg = on.rows.get('我不喜欢星图环带')
  assert.ok(neg, '降权后的否定候选仍在命中里')
  assert.ok(neg.negationPenalty > 0)
  assert.ok(neg.score < minScore, '排序分已被压到显式门槛之下')
  assert.ok(neg.gateScore >= minScore, 'gateScore 未降、仍过门（门槛与排序解耦）')
  assert.equal(neg.gateScore, off.rows.get('我不喜欢星图环带').gateScore)
  // 与直接打分口径一致：score = 旧 score × (1 − penalty)。
  const oldScore = off.rows.get('我不喜欢星图环带').score
  assert.ok(Math.abs(neg.score - oldScore * (1 - neg.negationPenalty)) < 1e-12)
})

test('T-04 检索开启同输入确定性：重复调用 hits 分量 / 次序 / 标记完全一致', () => {
  const first = searchRows('喜欢星图环带', SEARCH_ON)
  const second = searchRows('喜欢星图环带', SEARCH_ON)
  assert.deepEqual(stableResult(first.res), stableResult(second.res))
  assert.deepEqual([...first.rows.keys()], [...second.rows.keys()])
  const top = first.res.hits.find((h) => h.textNorm === '我不喜欢星图环带')
  assert.equal(typeof top.negationPenalty, 'number')
  assert.equal(typeof top.negationTag, 'string')
  assert.equal(top.negationTag, '否定相左：查询肯定·候选否定')
})
