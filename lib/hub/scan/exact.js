/**
 * exact.js —— 精确枝（阶段 6）：在主干候选行之上算相关性、过门槛、融合、排序与分页。
 *
 * 流程：prepareQuery 归一 → fast 枝经 scanBase 取候选并水合 → 可见性裁决（先筛出本次可见候选）
 * → 统计 / 特征 / 打分 → 门槛（空则放宽一轮） → 同簇折叠 → 同档 tie-break → 已确认候选的出口折叠 → 截页。
 * （原「路由块加成 / 路由块优先填页」已撤，2026-12-23；见归档 staging\撤下代码-路由加成。）
 *
 * **判定就在本文件里**（2026-12-23 定）：现在是单选一条管线，门槛、放宽、截页都由本函数决定，
 * 文档里的「中枢」是未来多条独立检索路线并列时的预留名，尚未独立成模块；要收也只收成本文件内的一个纯函数，不新起目录。
 *
 * 打分公式、门槛判定、融合权重、排序规则沿用原检索管线；候选结构、可见性裁决与出口形状不变。
 * 主干（scan/base.js）返回 degraded / cost；本枝按 degraded 是否为空决定分支行为并原样带出。
 *
 * T-104：features 段的 trigram 覆盖度正常快路按已水合的 cand.textNorm 直算，不再批量装载
 * ix.trigrams 大表；仅查询 trigram 含代理对码元 / U+FFFD 时保留旧的批量装载 fallback。
 */

import { prepareQuery, trigrams } from '../text/query.js'
import { recallCandidates } from './fast.js'
import { scoreCandidate } from './score.js'
import { collapseClusters } from './cluster.js'
import { applyApprovedFolds } from './approved-fold.js'
import { getStorePort, relevanceTierFor, termHits, entryFacts, readLibraryMeta, aggregateLibraryStats, indexGate } from '../store-port.js'

const placeholders = (n) => Array.from({ length: n }, () => '?').join(',')

/**
 * T-104：查询 trigram 里有没有代理对码元（U+D800–U+DFFF）或 U+FFFD。
 * 这类查询（CJK 扩展 B 等）仍走旧的 ix.trigrams 批量装载 / 集合交集，保住严格等价。
 * 泛词停用开关下实际打分用 scoreTrigramSet，普通路径用 trigramSet——两套都看（保守）。
 * @param {object} query prepareQuery 的返回
 * @returns {boolean}
 */
export function trigramNeedsLegacyLoad(query) {
  for (const set of [query?.trigramSet, query?.scoreTrigramSet]) {
    if (!set) continue
    for (const g of set) {
      for (let i = 0; i < g.length; i++) {
        const c = g.charCodeAt(i)
        if ((c >= 0xd800 && c <= 0xdfff) || c === 0xfffd) return true
      }
    }
  }
  return false
}

/**
 * 慢路实体集合：索引不可用时的兜底。
 *
 * T-534（2026-12-23）：不在这里另外写一套抽取规则，也不直接引 `derive/entities.js`——
 * 那等于溯流侧自建第二个人口。改走户枢的派生入口 `derive/entry.js` 的 `entryFacts`，
 * 与入库（`process/ingest.js`）和索引重建（`derive/index-sync.js`）同一个函数、同一个开关口径。
 * 多算一遍词频只是慢路上的浪费，换来的是「只有一处定口径」。
 * speaker 由已水合候选携带（非枚举字段，不增对外 hits）；不再另查 entries，避免同一批候选多一轮大 IN。
 */
function entityMapFromTable(candidates, entitiesEnabled) {
  const map = new Map()
  for (const c of candidates) {
    const s = new Set()
    const { ents } = entryFacts(c.textNorm, c.speaker ?? '', { entitiesEnabled })
    for (const e of ents) {
      if (e?.normalized) s.add(e.normalized)
    }
    map.set(c.entryId, s)
  }
  return map
}
/**
 * 快路统计：N / avgLen 优先读 meta 缓存，失效回退聚合；df 读 index.db 倒排表。
 * 与慢路统计保持同一口径（全库 committed 活条目的词项文档频率），保证同查询快 / 慢路打分一致。
 */
function statsFromIndex(db, terms) {
  const cached = readLibraryMeta(db)
  const { N, avgLen } = cached ?? aggregateLibraryStats(db)
  const idf = new Map()
  if (terms.length > 0) {
    const dfRows = db
      .prepare(
        `SELECT term, COUNT(DISTINCT entry) AS df FROM ${getStorePort().index.INDEX_ALIAS}.terms
          WHERE term IN (${placeholders(terms.length)}) GROUP BY term`,
      )
      .all(...terms)
    for (const r of dfRows) idf.set(r.term, Math.log(1 + (N - r.df + 0.5) / (r.df + 0.5)))
  }
  return { N, avgLen, idf }
}

/**
 * 慢路统计（索引缺失 / 不可用时）：不读任何倒排表，按同一口径顺序扫原文算词项 df；
 * N / avgLen 仍走 meta 缓存回退聚合。结果与快路同一套统计口径，主枝两路返回结构才一致。
 */
function statsFromTable(db, terms) {
  const cached = readLibraryMeta(db)
  const { N, avgLen } = cached ?? aggregateLibraryStats(db)
  const idf = new Map()
  if (terms.length > 0) {
    const termSet = new Set(terms)
    const df = new Map()
    const rows = db
      .prepare(
        `SELECT e.textNorm FROM entries e JOIN frames f ON f.frameId = e.frameId
          WHERE e.tombstone = 0 AND e.textNorm IS NOT NULL AND e.textNorm != ''
            AND f.batchId IN (SELECT batchId FROM ingest_batches WHERE status = 'committed')`,
      )
      .iterate()
    for (const r of rows) {
      const seen = new Set()
      for (const hit of termHits(r.textNorm, termSet)) {
        if (seen.has(hit.term)) continue
        seen.add(hit.term)
        df.set(hit.term, (df.get(hit.term) ?? 0) + 1)
      }
    }
    for (const term of terms) {
      const n = df.get(term) ?? 0
      idf.set(term, Math.log(1 + (N - n + 0.5) / (n + 0.5)))
    }
  }
  return { N, avgLen, idf }
}

/**
 * 判定纯函数（T-535）：门槛 → 放宽 → 降级 的结论只在这里出，search 照结论办事。
 *
 * 只吃确定性量（数 / 布尔 / 枚举），不接 hits、正文或词项数组，不读环境 / 时钟 / 持久状态；
 * 同一组入参永远同一结论，事后可拿同一份判定分复算。阈值由度传入，本函数不另定值。
 *
 * @param {object} signal
 * @param {number} [signal.candidateCount] 候选条数
 * @param {number[]} [signal.gateScores]  每条候选的判定分（gateScore ?? score；纯数数组）
 * @param {string} [signal.degraded]      上游已给的降级码（'' = 未降级）
 * @param {boolean} [signal.fellBack]     本轮索引读失败后是否已回表兜底
 * @param {boolean} [signal.indexOk]      indexGate 是否放行（零实词早退时传）
 * @param {string} [signal.indexCode]     indexGate 的降级码（与 indexOk 同传）
 * @param {{minScore:number, relaxFactor:number}} thresholds 度里的阈值
 * @returns {{stop:boolean, relax:boolean, degrade:string}}
 *   stop   就地收口：按首轮门槛 minScore 筛（首轮已有人过门 / 没候选 / 放宽也无人过门）
 *   relax  走放宽轮：首轮空且有候选，minScore × relaxFactor 上有过门者
 *   degrade 最终降级码（'' = 不降级）；stop 与 relax 互斥
 */
export function evaluateGate(signal = {}, thresholds = {}) {
  const { candidateCount, gateScores = [], degraded = '', fellBack = false, indexOk, indexCode } = signal
  const minScore = thresholds?.minScore ?? getStorePort().config.DEFAULTS.relevance.minScore
  const relaxFactor = thresholds?.relaxFactor ?? getStorePort().config.DEFAULTS.relevance.relaxFactor
  const count = Number.isFinite(candidateCount) ? candidateCount : gateScores.length

  // 首轮：判定分达到 minScore 的条数。过门看 gateScore（无该字段才回落 score），与排序分无关。
  let strictPass = 0
  for (const gateScore of gateScores) if (gateScore >= minScore) strictPass += 1

  // 首轮空、还有候选 → 看放宽线（minScore × relaxFactor）上有没有人过门；仍无人过门不算放宽过。
  let relax = false
  if (strictPass === 0 && count > 0) {
    const floor = minScore * relaxFactor
    for (const gateScore of gateScores) {
      if (gateScore >= floor) { relax = true; break }
    }
  }

  // 降级码：上游已定的优先；索引读失败兜底记 index-missing；indexGate 不放行时按它的码。
  let degrade = typeof degraded === 'string' ? degraded : ''
  if (indexOk === false) degrade = String(indexCode ?? 'index-missing')
  else if (indexOk === true) degrade = ''
  else if (!degrade && fellBack === true) degrade = 'index-missing'

  return { stop: !relax, relax, degrade }
}

/**
 * 检索主入口（精确枝）。
 * @param {import('node:sqlite').DatabaseSync} db
 * @param {string} queryText
 * @param {{limit?:number, offset?:number, minScore?:number, session?:string, since?:string, until?:string, satK?:number,
 *   bm25?:{k1?:number,b?:number}, fusion?:object, identity?:object,
 *   visible?:(cand:object)=>boolean}} [options]
 *
 * `visible`：条目级可见性裁决（T-137 两级取）。给了就在打分、特征装载与门槛决策之前先筛；
 * 被裁决掉的候选不进入后续打分 / 门槛 / 排序 / 折叠 / 分页，也不计入任何计数。
 */
export function search(db, queryText, options = {}) {
  const t0 = Date.now()
  // 时间预算（T-539）：只在本枝段间判「还有没有时间做可选特征」，不打断必需段。
  // 必需段是召回 + 统计 + 打分 + 排序——统计一缺 idf 就全 0 分，宁可慢也不能跳；
  // 可选段是实体集合 / 三元组预存 / 复现回声三处抬权，超时就跳，分数只会低一点，不会给出假命中。
  // 超了记进 budgetCut 随结果带出，供上层说明「这次是降级答的」，不写进 degraded（那是索引语义）。
  const budgetMs = Number(options.timeBudget) > 0 ? Number(options.timeBudget) : 0
  const deadline = budgetMs > 0 ? t0 + budgetMs : Infinity
  const budgetCut = []
  const overBudget = () => Date.now() > deadline
  // 打分 / 折叠开关缺省全开（内核直调兼容）；运行时由适配层传入 resolveConfig().features。
  const f = options.features ?? getStorePort().config.ALL_FEATURES_ON
  const query = prepareQuery(queryText, options.custom, { dropCoveredSingle: f.dropCoveredSingleEnabled })
  // 判定阈值读自度（options 可覆盖；缺省在 stats 算出后按库规模档取），evaluateGate 不另定值。
  // 无实词早退没有候选，先只用显式值 / 默认值，不必为取档额外读库统计。
  let minScore = options.minScore ?? getStorePort().config.DEFAULTS.relevance.minScore
  let relaxFactor = options.relaxFactor ?? getStorePort().config.DEFAULTS.relevance.relaxFactor
  // 纯代词 / 无实词查询不产生候选；同义与翻转扩展只在实词召回后作打分加权，不单独开召回。
  if (query.contentTerms.length === 0) {
    const gate = indexGate(db)
    const useIndex = gate.ok === true
    const decision = evaluateGate(
      { indexOk: useIndex, indexCode: gate.code },
      { minScore, relaxFactor },
    )
    return {
      hits: [], total: 0, totalCandidates: 0, relaxed: false, topScore: null, tailScore: null,
      degraded: decision.degrade,
      budgetCut: [],
      cost: { scanned: 0, candidates: 0, ms: Date.now() - t0, path: useIndex ? 'index' : 'table' },
      timings: { query: Date.now() - t0, recall: 0, stats: 0, features: 0, score: 0, rank: 0 },
    }
  }
  const tQuery = Date.now() - t0

  // 召回候选：经 fast 枝走真主干 scanBase（索引健康=倒排下推，否则表扫描；两路结构一致）。
  const t1 = Date.now()
  const recall = recallCandidates(db, query, options, f)
  // 可见性裁决前置：只保留本次可见的候选，后面所有特征装载、打分、门槛与计数只看这一份。
  // 隐藏条目不消耗打分/特征预算，也不进入门槛、放宽、排序、内参与总数。
  const visible = typeof options.visible === 'function' ? options.visible : null
  const candidates = visible ? recall.candidates.filter((c) => visible(c)) : recall.candidates
  const useIndex = recall.path === 'index'
  let degraded = recall.degraded
  const tRecall = Date.now() - t1

  const t2 = Date.now()
  // 索引分支的统计 / 特征读取一律兜住（2026-12-23）：候选已经在内存里，索引在「取完候选、读完统计」
  // 之间被锁或表结构异常时，不许把异常冒到上层变 ok:false——改走表算还能答，degraded 记索引不可用。
  let stats
  let idxFellBack = false
  try {
    stats = useIndex ? statsFromIndex(db, recall.recallTerms) : statsFromTable(db, recall.recallTerms)
  } catch {
    stats = statsFromTable(db, recall.recallTerms)
    idxFellBack = true
  }
  const tStats = Date.now() - t2
  // T-175：门槛缺省时按当前库规模取档（小库 .12/.6，满库 8000+ 为 .30/1）；
  // options.minScore 显式给出时保持旧口径（relaxFactor 没给仍是 getStorePort().config.DEFAULTS .6），不暗中换语义。
  // 复用刚取的 stats.N：meta 失效时 aggregateLibraryStats 只回退跑这一遍，不再提前额外聚合。
  if (options.minScore === undefined || options.minScore === null) {
    const automaticGate = relevanceTierFor(stats?.N ?? 1)
    minScore = automaticGate.minScore
    if (options.relaxFactor === undefined || options.relaxFactor === null) relaxFactor = automaticGate.relaxFactor
  }

  // O-14 实体集合：批量载入候选条目实体，供打分实体命中分量（只抬权，不单独开召回）。
  // 快路读 index.db 的 entities；慢路走户枢派生入口 entryFacts 现算（T-534），两边打分一致。
  const t3 = Date.now()
  const entityMap = new Map()
  if (f.entityBoostEnabled && candidates.length > 0 && overBudget()) budgetCut.push('entity')
  else if (f.entityBoostEnabled && candidates.length > 0) {
    if (useIndex) {
      try {
        const ids = candidates.map((c) => c.entryId)
        const ents = db
          .prepare(`SELECT entryId, normalized FROM ${getStorePort().index.INDEX_ALIAS}.entities WHERE entryId IN (${placeholders(ids.length)})`)
          .all(...ids)
        for (const r of ents) {
          let s = entityMap.get(r.entryId)
          if (!s) { s = new Set(); entityMap.set(r.entryId, s) }
          s.add(r.normalized)
        }
      } catch {
        idxFellBack = true
        if (query.entityTerms.length > 0) {
          for (const [entryId, s] of entityMapFromTable(candidates, f.entitiesEnabled !== false)) entityMap.set(entryId, s)
        }
      }
    } else if (query.entityTerms.length > 0) {
      for (const [entryId, s] of entityMapFromTable(candidates, f.entitiesEnabled !== false)) entityMap.set(entryId, s)
    }
  }
  for (const c of candidates) c.entitySet = entityMap.get(c.entryId) ?? new Set()

  // T-104 三元组覆盖度：健康快路的正常查询不再 SELECT ix.trigrams 大表（最大头），
  // 候选 triSet 留 null，打分侧直接用已水合的 cand.textNorm 按 trigrams() 同口径直算覆盖度。
  // 严格保真 fallback：查询 trigram 含代理对码元或 U+FFFD 时，仍走旧的批量装载（含预算 / 兜底语义）。
  const legacyTrigram = trigramNeedsLegacyLoad(query)
  if (useIndex && candidates.length > 0 && legacyTrigram) {
    const triMap = new Map()
    if (overBudget()) budgetCut.push('trigram')
    else {
      try {
        const rowIds = candidates.map((c) => c.rowId).filter((x) => Number.isInteger(x))
        const tris = rowIds.length > 0
          ? db
            .prepare(`SELECT entry, term FROM ${getStorePort().index.INDEX_ALIAS}.trigrams WHERE entry IN (${placeholders(rowIds.length)})`)
            .all(...rowIds)
          : []
        for (const r of tris) {
          let s = triMap.get(r.entry)
          if (!s) { s = new Set(); triMap.set(r.entry, s) }
          s.add(r.term)
        }
      } catch {
        idxFellBack = true
      }
    }
    // 装载不到（超预算 / 缺行 / 读失败）时旧路径由 score 按正文现算集合；这里显式挂上同口径集合，
    // 让代理对查询在保真 fallback 里始终走旧集合交集。
    for (const c of candidates) c.triSet = triMap.get(c.rowId) ?? trigrams(c.textNorm)
  } else if (legacyTrigram) {
    // 慢路没有批量装载；旧行为是 score 内按正文现算集合，这里同口径挂上走旧集合交集。
    for (const c of candidates) c.triSet = trigrams(c.textNorm)
  } else {
    for (const c of candidates) c.triSet = null
  }

  // 第二轮审阅 F-05：历史 recalls / usage_samples / query_log 只作不参与决策的诊断留档。
  // 不再批量取回历史回声，也不把次数挂进候选或预算切割；分数/gateScore 仅由本次查询和正文决定。
  for (const cand of candidates) cand.recallBoost = 0
  const tFeatures = Date.now() - t3

  // 只给已通过可见性裁决的候选算一份分数；门槛为空走放宽轮时复用同一批分数，不重复打分。
  const t4 = Date.now()
  const scoredAll = candidates.map((cand) =>
    scoreCandidate(cand, query, stats, {
      satK: options.satK,
      features: f,
      bm25: options.bm25,
      fusion: options.fusion,
      identity: options.identity,
      demoteLambda: options.demoteLambda,
      recallBoostBase: options.recallBoostBase,
      phraseIdfFloor: options.phraseIdfFloor,
      tagIdfFloor: options.tagIdfFloor,
      // T-04 否定邻域软降权：仅在 features.negationDownweightEnabled 开时由 scoreCandidate 生效；
      // 这里只透传可调窗口 / 强度（缺省用 negation.js 默认 6 字 / 0.35），默认关时零影响。
      negationWindow: options.negationWindow,
      negationLambda: options.negationLambda,
      // T-149：内部 ON/OFF 对照用（false 只关 flip 打分，候选 / 召回 / 门槛不动）；不入配置、不是公开开关。
      flipScore: options.flipScore,
    }),
  )
  const tScore = Date.now() - t4

  const t5 = Date.now()
  // T-112：门槛判定用 gateScore（不含覆盖率降权），排序仍用 score。
  const gateOf = (s) => s.gateScore ?? s.score
  const byId = new Map(candidates.map((c) => [c.entryId, c]))
  // 第二轮审阅 F-01 前置到召回后：隐藏候选没经过特征装载或 scoreCandidate，不会进入门槛分母、
  // 放宽判定、排序、总数或诊断内参；可见条目仍按原公式打分，不改分、不改门槛。
  const decision = evaluateGate(
    { candidateCount: candidates.length, gateScores: scoredAll.map(gateOf), degraded, fellBack: idxFellBack },
    { minScore, relaxFactor },
  )
  degraded = decision.degrade
  let scored
  let relaxed = false
  if (decision.stop) {
    scored = scoredAll.filter((s) => gateOf(s) >= minScore)
  } else if (decision.relax) {
    scored = scoredAll.filter((s) => gateOf(s) >= minScore * relaxFactor)
    relaxed = true
  } else {
    scored = []
  }

  scored.sort((a, b) => b.score - a.score || b.ts - a.ts)

  for (const s of scored) s.clusterId = byId.get(s.entryId)?.clusterId

  // 到这里所有参与门槛、排序、折叠、分页的条目都已经过同一道可见性裁决。
  // 不再向调用方暴露被隐藏条目的 id 或数量（旧字段保留形状，恒为空 / 0）。
  const admitted = scored
  const droppedIds = []
  const visibleDropped = 0

  // O-7 同簇折叠：同会话正文完全相同（clusterId 相同）的候选只保留最高分代表，
  // 代表挂 clusterSize（本次命中集内同簇条数）；无簇条目各自成组。折叠在分页前做，避免同簇挤一页。
  // clusterEnabled 关：不折叠，条目各自成组、不挂 clusterSize。
  const collapsed = f.clusterEnabled ? collapseClusters(admitted, (s) => byId.get(s.entryId)) : [...admitted]
  // 同档 tie-break（可关，eps=0 不启用）：融合分落在同一条 eps 宽的档内时，改用未归一的原始 BM25 分做次级排序。
  // 只影响同档内先后，不动权重、不动门槛判定、不动折叠口径。
  const tieEps = Math.max(0, options.tieEps ?? getStorePort().config.DEFAULTS.relevance.tieEps ?? 0)
  const bandOf = (s) => Math.floor(s.score / tieEps + 1e-9)
  collapsed.sort((a, b) => {
    if (tieEps > 0) {
      const ba = bandOf(a)
      const bb = bandOf(b)
      if (ba !== bb) return bb - ba
      const dBm25 = (b.bm25 ?? 0) - (a.bm25 ?? 0)
      if (dBm25 !== 0) return dBm25
    }
    return b.score - a.score || b.ts - a.ts
  })
  // 阶段 C：只对主人逐组确认过的跨会话完全重复做额外出口折叠。
  // 放在受众裁决 / 同簇折叠 / 同档 tie-break 之后、分页与 total/top/tail 计算之前，
  // 保证命中的条数、续页和头部统计都按真正生效的结果算。无有效规则时原样返回。
  const folded = applyApprovedFolds(collapsed, options.approvedFoldRules)

  // 查询侧路由块已撤（2026-12-23）：不再加成、不再优先填页。识别器原件在归档 staging 里，缝一落地时按「范围提示」重接。
  const ordered = folded

  // 整批最高词覆盖：折叠全批（非当前页）上取；**诊断/测试用**，动作面整批判弱用的是对 result.hits
  // 现算的 pageCover，不读本字段（2026-12-23 核清，原注释「供动作面整批判弱」属失实）。纯单字查询 cover 记 1，不打折。
  const maxCover = folded.reduce((m, c) => Math.max(m, c.cover ?? 1), 0)

  const offset = options.offset ?? 0
  // limit 归一：非有限数 / ≤0 回默认限额，避免负值被 slice 当成「从尾部倒数」截掉末条。
  const reqLimit = Number(options.limit)
  const limit = Number.isFinite(reqLimit) && reqLimit > 0 ? Math.floor(reqLimit) : getStorePort().config.DEFAULTS.budget.resultLimit
  const page = ordered.slice(offset, offset + limit)

  // 把分量并回条目投影，供动作面出口组装。
  const hits = page.map((s) => ({ ...byId.get(s.entryId), ...s }))
  const tRank = Date.now() - t5

  // 离线诊断内参（默认不带出）：候选池 id、门槛前打分全集、折叠后 id 序，供只读分桶定位召回/门槛/排序责任。
  const internals = options.debugInternals
    ? {
        candidateIds: candidates.map((c) => c.entryId),
        scoredAll: scoredAll.map((s) => ({ entryId: s.entryId, score: s.score, gateScore: gateOf(s), cover: s.cover ?? 1, queryTermN: s.queryTermN ?? 0, clusterId: s.clusterId })),
        collapsedIds: folded.map((c) => c.entryId),
        admittedIds: admitted.map((a) => a.entryId),
        droppedIds,
        visibleDropped,
        relaxedThreshold: minScore * relaxFactor,
        minScore,
      }
    : undefined

  return {
    hits,
    total: folded.length,
    totalCandidates: candidates.length,
    relaxed,
    topScore: folded[0]?.score,
    // 判定分（gateScore 口径）：基准卷的「过门 / 误召」必须量这个，量 score 会把召回基线的常值也算进去。
    topGateScore: folded[0] ? gateOf(folded[0]) : null,
    tailScore: folded[folded.length - 1]?.score,
    maxCover,
    internals,
    degraded,
    // 时间预算的降级账（T-539）：空数组＝本次没跳任何可选段；有值＝这次是省着答的。
    budgetCut,
    cost: { scanned: candidates.length, candidates: candidates.length, ms: Date.now() - t0, path: useIndex ? 'index' : 'table' },
    query: {
      terms: query.contentTerms,
      expansions: query.expansions.map((e) => ({ term: e.term, kind: e.kind })),
      // T-81：别名歧义名单随检索结果透传，动作面出口才能点名「不互通」。
      aliasAmbiguous: query.aliasAmbiguous ?? [],
    },
    timings: { query: tQuery, recall: tRecall, stats: tStats, features: tFeatures, score: tScore, rank: tRank },
  }
}
