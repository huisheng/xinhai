/**
 * score.js —— 多线索打分（A2/A3/A4/A5/A8/O-14/O-15/O-17）。
 *
 * 各分量分列计算、分开标定权重再融合，不混成一个总分。
 * 第二轮审阅 F-05：历史 recalls / usage_samples / query_log topIds 不再进入打分。
 * 旧 recallBoost 字段只作兼容形状恒为 0；融合权重表仍保留 recall 权重（旧默认 1.0），
 * 只留在 fusionSum 归一化分母里维持旧量纲，不拼进分子，也不在 gateScore 扣任何常值。
 * 时间衰减 / 复现衰减只作软重排压力，不硬过滤（O-17）。
 */

import { trigrams } from '../text/query.js'
import { getStorePort } from '../store-port.js'
import { isGenericTerm } from '../text/generic-terms.js'
import { negationAlignment } from '../text/negation.js'


/** BM25 词面主分（原始加权和，仅作饱和变换输入；同义词权重在饱和项外乘回）。 */
function bm25(cand, weightedTerms, stats, { k1, b }) {
  const { avgLen, idf } = stats
  const normLen = 1 - b + b * (Math.max(1, cand.chars) / Math.max(1, avgLen))
  let score = 0
  const seen = new Set()
  for (const { term, weight } of weightedTerms) {
    if (seen.has(term)) continue
    seen.add(term)
    const tf0 = cand.tfMap.get(term) ?? 0
    if (!tf0) continue
    const idfV = idf.get(term) ?? 0
    const denom = tf0 + k1 * normLen
    // X3：饱和曲线只吃原词频 tf0；同义词 weight 提到饱和项外，干净乘到词项上。
    const termScore = idfV * ((tf0 * (k1 + 1)) / denom)
    score += weight * termScore
  }
  return score
}

/**
 * trigram 字符覆盖度（分母是查询，不是正文）。
 * T-104：健康索引的正常快路不再搬 ix.trigrams 大表；候选 triSet 为空时直接用已水合的
 * cand.textNorm 按 trigrams() 同口径（先去掉全部空白）逐项判包含，命中数与旧集合交集一致。
 * 外部注入 / 代理对查询 fallback 给的 triSet 仍优先走旧集合交集。
 * 长度 3 的查询项用去空白正文 includes；长度 <3 的项来自 trigrams() 的短文本分支，只能整串相等。
 */
function trigramCoverage(cand, qSet) {
  if (!qSet || qSet.size === 0) return 0
  if (cand.triSet != null) {
    let hit = 0
    for (const g of qSet) if (cand.triSet.has(g)) hit++
    return hit / qSet.size
  }
  const text = String(cand.textNorm ?? '').replace(/\s+/g, '')
  let hit = 0
  for (const g of qSet) {
    if (g.length === 3) {
      if (text.includes(g)) hit++
    } else if (text === g) {
      hit++
    }
  }
  return hit / qSet.size
}

/** 标签 / 首句命中分量（A3 起步：首句位置先给加权；tags / topic 列落库后再接）。返回原始命中数。
 *  口径约束：首句碰中词还须在正文 tfMap 真命中，否则泛词 / 别名只在首句浮一层不算 tag。
 *  tagFloor > 0 时，idf 低于下限的泛词首句命中不计 tag。
 *  multiOnly 时，单字词项首句浮层不计 tag，只认双字及以上，对齐召回多字才成立口径。 */
function tagScore(cand, queryTerms, stats, tagFloor, multiOnly) {
  if (!cand.firstSentence) return 0
  const first = cand.firstSentence.toLowerCase()
  const idf = stats?.idf ?? new Map()
  let hit = 0
  for (const { term } of queryTerms) {
    if (!first.includes(term) || !cand.tfMap.has(term)) continue
    if (multiOnly && term.length < 2) continue
    if (tagFloor > 0 && (idf.get(term) ?? 0) < tagFloor) continue
    hit++
  }
  return hit
}

/** 实体命中分量（O-14）：查询实词命中条目实体名；精确匹配或双向包含，命中数封顶 2。 */
function entityHit(cand, query) {
  const set = cand.entitySet
  if (!set || set.size === 0) return 0
  let hit = 0
  for (const t of query.entityTerms) {
    for (const en of set) {
      if (en === t || en.includes(t) || t.includes(en)) { hit++; break }
    }
  }
  return Math.min(2, hit)
}

/** 段内双字最大 idf：泛段（到处都出现）双字 idf 普遍偏低，低于 floor 不作整段加成。 */
function phraseSegmentIdf(seg, idf) {
  let max = 0
  for (let i = 0; i + 2 <= seg.length; i++) {
    const v = idf.get(seg.slice(i, i + 2)) ?? 0
    if (v > max) max = v
  }
  return max
}

/**
 * 整段子串命中分量（A 口径）：查询连续 CJK 段在正文整段包含。
 * 段纯字面、不含标点，textNorm 又保留标点换行，includes 不可能跨句 / 跨标点假连续。
 * 只计数命中段数，归一在融合前做；不单独开召回、不进硬门槛。
 */
function phraseHit(cand, query, stats, floor) {
  const text = String(cand.textNorm ?? '').toLowerCase()
  const idf = stats.idf ?? new Map()
  let hit = 0
  for (const ph of query.phrases) {
    if (floor > 0 && phraseSegmentIdf(ph, idf) < floor) continue
    if (text.includes(ph)) hit++
  }
  return hit
}

/**
 * 打分一个候选条目。
 * 各分量先归一到 0–1 再加权融合（X2）；门槛与排序共用同一套归一融合分（X1）。
 * @param {object} cand 条目投影：{ entryId, textNorm, firstSentence, identity, chars, tfMap }
 *   （旧 recallBoost 字段若仍有调用方携带，一律忽略，不参与打分）
 * @param {ReturnType<import('../text/query.js').prepareQuery>} query
 * @param {{N:number, avgLen:number, idf:Map<string,number>}} stats
 * @param {{satK?:number, features?:object, bm25?:object, fusion?:object, identity?:object}} [opts]
 */
export function scoreCandidate(cand, query, stats, opts = {}) {
  const satK = opts.satK ?? getStorePort().config.DEFAULTS.relevance.satK
  // 打分分量开关缺省全开（内核直调兼容）；运行时由适配层传入 resolveConfig().features。
  const f = opts.features ?? getStorePort().config.ALL_FEATURES_ON
  // 起步默认值来自 config；宿主可在 relevance.bm25 / fusion / identity 段逐项覆盖。
  const bm25p = { ...getStorePort().config.DEFAULTS.relevance.bm25, ...(opts.bm25 ?? {}) }
  const fusion = { ...getStorePort().config.DEFAULTS.relevance.fusion, ...(opts.fusion ?? {}) }
  const identityW = { ...getStorePort().config.DEFAULTS.relevance.identity, ...(opts.identity ?? {}) }
  // T-168：泛词（这个 / 那个 / 怎么 …）只在打分侧停用，召回词项不动——照旧开门，只是不给它托分。
  const stopGeneric = f.genericTermStopEnabled !== false
  // T-174：整句纯寒暄（「早啊」「今天吃什么」「回头聊」）或通用即时任务 / 系统口令
  // （「列出目录下的文件」「当前系统时间是多少」）没有可检索的个人记忆内容；
  // 与泛词停用共用同一开关，关掉时回旧行为。
  const noMemoryQuery = stopGeneric && (query.smallTalk === true || query.genericTask === true)
  const scoreTerms = stopGeneric
    ? (noMemoryQuery ? [] : query.contentTerms.filter((t) => !isGenericTerm(t)))
    : query.contentTerms
  // T-149：人称翻转走独立打分槽 query.flipExpansions，只补 weightedTerms（bm25 词频 + tagN 分子），
  // 不进 recallTerms、不动候选池。smallTalk 仍整段清零；无该字段时与旧行为逐项一致。
  // opts.flipScore === false 仅供内部 ON/OFF 对照，不入配置、不是公开开关。
  // 与手塞 flip 兼容：调用方已把同词 flip 放进 expansions 时不再从独立槽重复计一次（tag 按条计分子）。
  const expansionTermSet = new Set(query.expansions.map((e) => e.term))
  const flipExpansions = opts.flipScore === false || !Array.isArray(query.flipExpansions)
    ? []
    : query.flipExpansions.filter((e) => !expansionTermSet.has(e.term))
  const scoreExpansions = noMemoryQuery ? [] : [...query.expansions, ...flipExpansions]
  // 一句里全是泛词（「那个呢」「怎么这样」）或整句纯寒暄 / 通用即时口令＝没有内容可判：其余分量一律归零，不靠句子形状过门。
  // T-149：flip 只补词频，不算「有内容」。只有 flip、没有实词 / 原 expansions 时仍按 noScoreTerms 归零，
  // 不给它单靠翻称过门的机会（weightedTerms 也清空，免得 bm25 / tag 拿 flip 抬分）。
  const contentExpansions = scoreExpansions.filter((e) => e.kind !== 'flip')
  const noScoreTerms = noMemoryQuery || (scoreTerms.length === 0 && contentExpansions.length === 0)
  const weightedTerms = noScoreTerms
    ? []
    : [
        ...scoreTerms.map((term) => ({ term, weight: 1 })),
        ...scoreExpansions,
      ]

  const bm25Score = bm25(cand, weightedTerms, stats, bm25p)
  // BM25 走饱和值，0–1；身份加权只压词面主项，不叠加到其余分量。
  const relevance = bm25Score / (bm25Score + satK)
  const identityBoost = f.identityBoostEnabled ? (identityW[cand.identity] ?? 1) : 1

  // trigram 权重为 0 时该分量对融合无贡献，跳过覆盖度计算；查询集合复用 prepareQuery 缓存。
  const trigramQ = stopGeneric
    ? (query.scoreTrigramSet ?? query.trigramSet ?? trigrams(query.norm))
    : (query.trigramSet ?? trigrams(query.norm))
  const trigram = fusion.trigram > 0 && !noScoreTerms ? trigramCoverage(cand, trigramQ) : 0
  const tagFloor = f.tagStopwordFloorEnabled ? (opts.tagIdfFloor ?? getStorePort().config.DEFAULTS.relevance.tagIdfFloor) : 0
  const tagRaw = tagScore(cand, weightedTerms, stats, tagFloor, f.tagMultiCharOnlyEnabled)
  // X2：首句命中按查询词数归一到 0–1，避免命中多个词就压过词面真命中。
  // A6 / T-149：flip 只作打分加权、不单独进召回；分母只计可召回词项（实词 + 同义/别名/语境），
  // 未命中的 flip 不再稀释 tagN；flip 若真命中（tfMap 有该词）分子仍照常计。
  const tagDenom = scoreTerms.length + scoreExpansions.filter((e) => e.kind !== 'flip').length
  const tagN = Math.min(1, tagRaw / Math.max(1, tagDenom))
  // F-05：历史回声/使用反馈已退场。不读 cand.recallBoost，也不读 opts.recallBoostBase；
  // 固定 recallBoost=0 只作兼容形状，不让任何历史计数进入分子或门槛扣减。
  const recallBoost = 0
  const entityBoost = f.entityBoostEnabled && !noMemoryQuery ? entityHit(cand, query) : 0
  // X2：实体命中封顶 2，归一到 0–1。
  const entityN = noScoreTerms ? 0 : entityBoost / 2

  const phraseFloor = opts.phraseIdfFloor ?? getStorePort().config.DEFAULTS.relevance.phraseIdfFloor
  const phraseRaw = f.phraseBoostEnabled && !noMemoryQuery ? phraseHit(cand, query, stats, phraseFloor) : 0
  // 按查询段数归一到 0–1；无连续段时为 0。
  const phraseN = query.phrases.length > 0 && !noScoreTerms ? Math.min(1, phraseRaw / query.phrases.length) : 0

  // 条目级词覆盖：只数双字及以上实词（单字滑窗不进覆盖率，仍参与打分）；原词对上几个、同义词扩展对上几个。
  const wordTerms = scoreTerms.filter((t) => t.length >= 2)
  // 碎片双字（两字皆停用功能字）：开关开时剔出覆盖率分母；命中仍计入分子，不误删对上的词。
  const stopSingle = getStorePort().rules.STOP_SINGLE
  const isFragTerm = (t) => t.length === 2 && stopSingle.has(t[0]) && stopSingle.has(t[1])
  const denomTerms = f.coverageFragDenomEnabled ? wordTerms.filter((t) => !isFragTerm(t)) : wordTerms
  const queryTermN = denomTerms.length
  const baseHits = wordTerms.filter((t) => cand.tfMap.has(t)).length
  const synTerms = new Set(scoreExpansions.filter((e) => e.kind === 'synonym').map((e) => e.term))
  const synHits = [...synTerms].filter((t) => cand.tfMap.has(t)).length
  // 覆盖率：无查询双字词（纯单字 / 分母剔空）视为 1，不打折；分子不超分母，钳到 1。
  const cover = queryTermN > 0 ? Math.min(1, baseHits / queryTermN) : 1

  // F-05：fusionSum 仍按原融合权重表求和（含 fusion.recall 的旧默认 1.0，旧量纲 4.0）。
  // 该 recall 权重只作归一化分母的遗留常量，不随历史反馈变化；
  // 分子没有 recall 项，gateScore 也不扣任何常值——历史变量与反馈常量都不参与加减。
  const fusionSum = 1 + fusion.trigram + fusion.tag + fusion.recall + fusion.entity + fusion.phrase
  const fusedRaw =
    identityBoost * relevance +
    fusion.trigram * trigram +
    fusion.tag * tagN +
    fusion.entity * entityN +
    fusion.phrase * phraseN
  let fused = fusedRaw / fusionSum

  // T-112 门槛与排序解耦：gateScore 取覆盖率软降权之前的同一内容融合分。
  // F-05：旧 recallBoostBase 的「抬排序、扣门槛」常量项已删除；gateScore 只由当次查询 / 正文派生，
  // 与未降权排序分同值，不另设隐藏基线常量；覆盖率降权仍只压排序、不动门槛。
  const gateScore = Math.max(0, fused)

  // 覆盖率软降权（只压排序，不踢池、不进门槛）：低覆盖条目乘折扣下沉；cover=1 不打折，纯单字不打折。
  if (f.coverageDemoteEnabled) {
    const lambda = Math.min(1, Math.max(0, opts.demoteLambda ?? getStorePort().config.DEFAULTS.relevance.coverageDemoteLambda))
    fused = fused * (1 - lambda * (1 - cover))
  }

  // T-04 否定邻域软降权（独立开关，出厂关）：查询与候选同词极性相左时只压排序分 fused；
  // gateScore 在 demote 之前已算好、召回与候选池也不动——不硬删，只改次序 / 软标。
  // 开关关闭时连统计都不算，返回对象与旧版逐字节一致。
  let negation = null
  if (f.negationDownweightEnabled === true) {
    negation = negationAlignment(query.norm ?? '', scoreTerms, cand.textNorm ?? '', {
      window: opts.negationWindow,
      lambda: opts.negationLambda,
    })
    if (negation.penalty > 0) fused = fused * (1 - negation.penalty)
  }

  const result = {
    entryId: cand.entryId,
    bm25: bm25Score,
    relevance,
    trigram,
    tag: tagRaw,
    tagN,
    identityBoost,
    // F-05：兼容字段，恒 0（历史反馈已忽略）。
    recallBoost,
    entityBoost,
    entityN,
    phraseRaw,
    phraseN,
    baseHits,
    synHits,
    queryTermN,
    cover,
    /** 过门判定分：与覆盖率降权前排序分同值，无历史反馈/常值扣减。 */
    gateScore,
    /** 排序分：只由当次查询/正文派生，含覆盖率降权（不含历史反馈）。 */
    score: fused,
  }
  if (negation) {
    /** T-04 否定邻域降权分量（0–1）：排序分乘 1−negationPenalty；不进 gateScore。 */
    result.negationPenalty = negation.penalty
    /** T-04 解释标记：仅实际降权时非空（否定相左：查询肯定·候选否定 / 查询否定·候选肯定）。 */
    result.negationTag = negation.tag
    /** 参与对照且极性相左的词项数 / 参与对照的词项数。 */
    result.negationMismatch = negation.mismatch
    result.negationCompared = negation.compared
  }
  return result
}
