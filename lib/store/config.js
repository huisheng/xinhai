/**
 * store/config.js —— 心海配置：起步阈值常量 + 宿主目录路径推导。
 *
 * 阈值只存与宿主无关的预算 / 衰减 / 相关度起步值（D14 / B1）；
 * 路径按宿主目录约定推导：心海自己的数据落 `~/.dsh-fish/xinhai/`，
 * 对宿主目录只读，不在宿主会话活动时直接打开 / 解压宿主原文件。
 * 认屋 roomOfCwd() 阶段 2 起已并入本文件（唯一实现）；阶段 3 观隙的 rooms.js 已删，
 * 房间表解析（parseSeamConfig 等）与日期小工具（isYmd / parseYmd / ymdOf / daysBetween）也归这里。
 */
import {
  copyFileSync,
  existsSync,
  mkdirSync,
  readFileSync,
  renameSync,
  writeFileSync,
} from 'node:fs'
import { homedir } from 'node:os'
import { dirname, join } from 'node:path'
import { isAbsoluteLike, isValidRoot, resolveWithinRoot } from './path-guard.js'
import { normalizeProvider } from './raw/provider.js'
import { normalizeCwdPrefixes } from './hinge/derive/normalize.js'
import { normalizeTimeZone } from './hinge/derive/text.js'
import { readSettingsFile } from './settings-read.js'

export const DEFAULTS = Object.freeze({
  budget: {
    list: 1500,
    find: 2000,
    read: 4000,
    state: 3000,
    /** 10 分钟滑动窗口累计兜底（字符）。 */
    windowMs: 10 * 60 * 1000,
    windowMaxChars: 12000,
    /** read 单条摘录字数起步值（待真机标定）。 */
    readClip: 160,
    /** read 展开一轮时每轮先给的条数，超出标「还有 N 条」按需再展开。 */
    readPerTurn: 2,
    /** list/find/quote 默认返回条数；args.limit 未传时用它。 */
    resultLimit: 10,
    /** list/find 条数硬顶；args.limit 也不得超过它。 */
    resultLimitMax: 50,
    /** list 目录行摘录字数。 */
    listClip: 60,
    /** find 命中行摘录字数。 */
    findClip: 120,
    /** state 引用行摘录字数。 */
    refClip: 120,
    /** read around 方向下限（-1 = 可带下一轮；0 = 只本条）。 */
    aroundMin: -1,
    /** read around 方向上限（2 = 前后两轮都带；1 = 上一轮）。 */
    aroundMax: 2,
    /**
     * find 检索时间预算（毫秒，T-539）：超了只跳可选抬权段（实体 / 三元组 / 回声），
     * 召回 + 统计 + 打分照做，结果只会少一点抬权、不会变空。0 = 不限时。
     */
    findMs: 800,
    /** quote（原话精确查）出口字数上限：只给命中行 + 同轮邻居，比 find 短。 */
    quote: 2500,
    /** quote 命中行正文摘录字数：原话要看全，给得比 find（120）宽。 */
    quoteClip: 200,
  },
  relevance: {
    /**
     * 绝对相关度门槛（判定分口径，gateScore）。
     * 满库标定值 0.42（正例 120 全过、负例误召 7/48）——但真机检验里 0.42 会把「观隙 缺口」(0.406)、「本子 私账」(0.294)
     * 这类短查询挡空：判定分是绝对分，高频词查询天然低分，单靠一个数字必是二选一。折中落 0.30 硬门槛 + weakBand 1.4（0.30–0.42 标「勉强对」）。
     * 出厂仍留 0.12：全量回归证明合成小库 / 新装空库判定分整体偏低，0.30 会挂 36 条功能测试；
     * T-175（2026-12-26）：门槛按库 entry_count 自动取档（RELEVANCE_TIERS：<8000 出厂档，≥8000 满库档），
     * 显式写出的 relevance 项仍优先。本机 settings 明确写了 .30/1.4/1 时继续按那份走。
     */
    minScore: 0.12,
    /** BM25 饱和变换 K。 */
    satK: 1.8,
    /** 同档 tie-break 带宽（待标定，0 = 不启用）：融合分落在同一条该宽度的档内时，改用未归一的原始 BM25 分次排；只改同档内先后，不动权重、不动门槛。本机自用库实测 0.005 比 0.01 的指代类 R@1 高一条，仅为单机读数，不是通用标定。 */
    tieEps: 0.005,
    /** 压线带上限倍率：判定分 ∈ [minScore, minScore×weakBand) 判「勉强对」；判定分同门槛口径（gateScore）。满库取 1.4（0.30×1.4=0.42 对齐标定值），出厂 1.2；T-175 满库档自动取 1.4。 */
    weakBand: 1.2,
    /** 首末分差拉开阈值（待标定）：折叠集首条与末条分差 ≥ marginGap 判「首条突出」，否则「多条接近」。 */
    marginGap: 0.25,
    /** 覆盖率来路标注下限（待标定）：本条命中原查询词占比低于该值才挂「对上 x/n」来路句；只标注不过滤。 */
    coverageTagFloor: 0.3,
    /** 覆盖率硬线（T-138，2026-12-19 标定）：**前 K 页里没有一条整句覆盖率达到该值 → 判「不够」**，只回一句等于没有。
     *  标定口径见 2026-12-19 覆盖率硬线记录（原离线标定脚本已随整理移入归档）：30 条正例页内最高覆盖 p1 = 0.636、最低 0.56，
     *  取 0.5（低于最低正例，0/30 误判），保守值，不许凭感觉挪。只判页内，不看整批尾部。 */
    coverageHardLine: 0.5,
    /** 覆盖率软降权强度（待标定）：coverageDemoteEnabled 开时，排序分乘 1−λ·(1−cover)；cover=1 不打折，cover=0 打到 1−λ。只压排序，不踢池、不进门槛（T-112 后门槛判定用 gateScore，在 demote 之前算，口径已一致）。 */
    coverageDemoteLambda: 0.3,
    /** 回声分量兜底基线（待标定）：raw 回声次数压到 [base,1]；base=0 不兜底（现状，零回声记 0），调高后零回声也保基础分，回声只上抬、不往下压。**只进排序，不进门槛**——T-112 起门槛用扣掉常值 base 的 gateScore，否则 base>0.48 会把零内容候选顶过 minScore。 */
    recallBoostBase: 0,
    /** 整段子串分量泛段下限（待标定，0 = 不压制）：段内双字最大 idf 低于该值视为到处都有的泛段，不给 phrase 加成。 */
    phraseIdfFloor: 0,
    /** tag 首句命中泛词下限（待标定，0 = 不压制）：首句碰中的词 idf 低于该值视为到处都有的泛词，不计 tag 加成；仅 tagStopwordFloorEnabled 开时生效。 */
    tagIdfFloor: 0,
    /**
     * 放宽轮系数：首轮空候选时，门槛降到 minScore×relaxFactor；1 = 不放宽。
     * 满库取 1（0.6 会把 0.30 的有效门槛拉回 0.18，负例误召 19→25/48）；出厂 0.6 保小库不被挡空。T-175 满库档自动取 1。
     */
    relaxFactor: 0.6,
    /**
     * BM25 起步参数（待真机分布标定）：k1 词频饱和、b 长度归一。
     * 仅作起步默认；样本够了再按命中 / 无关反馈回调。
     */
    bm25: { k1: 1.5, b: 0.75 },
    /**
     * 融合分量起步权重（待标定）：trigram 字符覆盖、tag 首句命中、
     * identity 身份加权、recall 回声抬权、entity 实体命中、phrase 整段子串命中。
     */
    fusion: { trigram: 0.2, tag: 0.4, identity: 1.0, recall: 1.0, entity: 0.8, phrase: 0.6 },
    /** 身份类型起步权重（待标定）。本机自用库实测 model 与 owner 同权（1.0）比 0.85 的指代类 R@1 更高，仅为单机读数，不是通用标定。 */
    identity: { owner: 1.0, heard: 0.95, model: 1.0, auto: 0.6, plugin: 0.6, external: 0.5, unknown: 0.8 },
    /**
     * 原话精确入口的命中条数闸 K（2026-12-24 起，缺口二 V1）。
     * 命中条数超过它就不再报「第几级命中」，只报「这几个字在 N 条里都有」——
     * 闸门不是第五级，它不参与比字，只在命中之后决定说法。
     * 定 8：实库（committed 8556 条）标定——整句原话（30–120 字）命中 1~2 条且**不保证唯一**
     * （12 条样本里 3 条命中 2 条，重复消息所致），所以 K 不能取 1；3–4 字片段命中 0~811 条、
     * 中位 8（45 条样本），取 8 正好让半数短片段走闸门、长句一条不误伤。
     */
    quoteHitGate: 8,
  },
  /** 自动采集调度：三条触发源（压缩落定 / 轮次落定 / 静止轮询）。出厂值与本体运行配置一致。 */
  autoCollect: {
    /** 压缩落定（compaction/end 无 error）后单补该会话。 */
    onCompaction: true,
    /** 轮次落定（turn/end）后按会话去抖补采；trillion 接管压缩层后这是主链路。 */
    onTurnEnd: true,
    /** turn/end 去抖窗口（秒）：同一会话在该窗口内的多次落定只采一次；0 = 关（等价 onTurnEnd 无效）。 */
    eventTriggerSeconds: 180,
    /** 静止轮询兜底：定时扫未归档会话，文件静止超阈值后采集。 */
    onIdleScan: true,
    /** 静止阈值（小时）：超过这么久没动才纳入兜底采集。 */
    idleHours: 1,
    /** 轮询间隔（毫秒）。 */
    scanIntervalMs: 30 * 60 * 1000,
    /** 自动采集单批份数。 */
    batchSize: 5,
    /**
     * 自动冷存清理：只清冷存副本，绝不自动删库内条目；库条目连带删除只能主人手动显式带参触发。
     * 关则不跑；阈值 0 = 不按该维度清。
     */
    gc: {
      /** 自动清理总开关；关则采集收尾后不跑冷存清理。 */
      autoGcEnabled: false,
      /** 冷存总量阈值（MB），0 = 不按大小清。 */
      gcMaxBytesMb: 0,
      /** 保留天数，早于 cutoff 的会话冷存纳入候选；0 = 不按日期清。 */
      gcOlderDays: 0,
    },
  },
  /**
   * 功能开关：出厂即按本体装配全开（自用口径，2026-12-20 主人定）。
   * 早前"出厂全关、由主人逐项打开"的外发口径已作废：本插件自用，不替外人设想默认档；
   * 唯一例外是三项保持关：两项尚未做基线验证的收紧类开关（tagStopwordFloor / tagMultiCharOnly）
   * 与默认关的 fail-closed 放宽开关（audienceNoCtxOwnerEnabled）。
   * 关 = 对应入口不注册 / 对应管线步骤跳过 / 对应打分分量不叠加。
   *
   * A 入口：
   *   recallEnabled   检索工具 xh_suliu（list/find/state/read）
   *   collectEnabled  自动采集钩子（压缩落定 / 静止兜底）；手动归档并入 xh_suliu 的 collect 动作，不单独注册工具
   *   audienceGateEnabled 受众门：场景二分类 + 身份可见矩阵（外人侧仅当前群 heard）；独立开关，不随 recallEnabled 绑死
   * B 入库管线（只影响新采集，存量需 refresh 重采）：
   *   thinkingColdEnabled  reasoning 原文落 cold 冷存 + 指针
   *   toolTraceEnabled     工具调用痕迹配对落 toolRefs
   *   entitiesEnabled      规则实体抽取入 entities 表
   *   clusterEnabled       完全重复条目归簇 + 同簇折叠
   *   trivialFilterEnabled  短应答 / 表情 / 标点条剔除
   *   bridgeUnwrapEnabled  群聊桥接信封剥壳、拆说话人
   * C 召回打分（只影响查询当下重排，不动库）：
   *   entityBoostEnabled    实体命中加分分量
   *   recallBoostEnabled   默认 false；显式开才把命中写 recalls 作诊断，不参与打分/门槛/排序/重要度
   *   identityBoostEnabled 身份类型差异化权重
   *   coverageDemoteEnabled 覆盖率软降权：低覆盖条目排序下沉（只压序，不过滤）
   *   phraseBoostEnabled  整段子串命中加分分量：连续 CJK 段在正文整段包含（只抬序，不开召回、不进门槛）
   *   dropCoveredSingleEnabled 被查询内双字相邻覆盖的非停用单字不再单独进召回/打分词项；独立单字保留，入库倒排不动
   *   tagStopwordFloorEnabled tag 首句命中泛词剔除：首句碰中但 idf 低于 tagIdfFloor 的泛词不计 tag 加成（只压序，不开召回、不进门槛）
   *   tagMultiCharOnlyEnabled tag 首句命中只认双字及以上词项：单字首句浮层不计 tag 加成（对齐召回多字才成立口径；只压序，不开召回、不进门槛）
   * D 展示出口（只影响返回文本，即时生效，不动库）：
   *   markersEnabled        行内小标记（思 / ↑ / ↓）+ read 的 model 时效注
   *   evidenceTagEnabled     检索证据标注：find 的「勉强对」弱证据标 + 覆盖率来路句（对上 x%）；与行内小标记解耦，结论 verdict 行不挂此开关
   *   toolTraceLineEnabled  read 每轮末尾「本轮工具：…」痕迹行
   *   latencyLineEnabled    返回末尾本次耗时行
   *   relativeDateNoteEnabled 摘录里的相对日期按该条自身日期补内联括号（昨天（=2026-12-17））；只染色不改库，假设句 / 引号内 / 过去叙述跳过
   *   timeAnchorEnabled     T-543 收池注锚：find 的查询里带时间词（昨天 / 上周 / 12 月 …）时按它多压一道日期条件；
   *                         拿不准的说法不锚，区间按配置时区切日界，与 since/until、from/to 取交集；设为 false 一键关（只影响 find，不改查询词与打分）
   * E 标定样本（只落脱敏骨架，不存原句 / 正文 / 身份）：
   *   usageLogEnabled      默认 false；显式开才写 usage_samples 骨架与 open_rank 诊断（带 scope_key，不参与打分/重要度）
   *   usageExportEnabled   仅控制诊断样本是否把双字词项写入 terms；false 时只存词数/长度（默认 true，不为线上只读感开 usageLogEnabled）
   */
  features: {
    recallEnabled: true,
    collectEnabled: true,
    audienceGateEnabled: true,
    // S4-2：tool 通道判不出执行上下文时默认 fail-closed 成 guest；打开此开关临时放宽回主人侧兼容（默认关，不得默认开）。
    audienceNoCtxOwnerEnabled: false,
    thinkingColdEnabled: true,
    toolTraceEnabled: true,
    entitiesEnabled: true,
    clusterEnabled: true,
    trivialFilterEnabled: true,
    bridgeUnwrapEnabled: true,
    entityBoostEnabled: true,
    recallBoostEnabled: false,
    identityBoostEnabled: true,
    coverageDemoteEnabled: true,
    coverageFragDenomEnabled: true,
    phraseBoostEnabled: true,
    dropCoveredSingleEnabled: true,
    // S4-5：快通道前置收池 V0（显式作用域经 resolveScope 先收池）；等价验收通过后默认开，关掉回退旧召回路径。
    quickPoolEnabled: true,
    // T-169：候选池先按元数据（房间 / 时间窗 / 身份 / 渠道）收一遍再打分；关掉回旧路径（渠道不收窄）。
    metaNarrowEnabled: true,
    // T-168：泛词（这个 / 那个 / 怎么 …）在打分侧停用，召回不动；本体口径默认开，关掉回旧行为。
    genericTermStopEnabled: true,
    tagStopwordFloorEnabled: false,
    tagMultiCharOnlyEnabled: false,
    markersEnabled: true,
    evidenceTagEnabled: true,
    toolTraceLineEnabled: true,
    latencyLineEnabled: true,
    relativeDateNoteEnabled: true,
    // T-543：查询里时间词 → 额外日期筛选条件（默认开；可一键关）。
    timeAnchorEnabled: true,
    usageLogEnabled: false,
    usageExportEnabled: true,
    // T-126 块注记：只在出口行尾标「｜块 xxx「主题」」，不参与排序、不占候选池。
    // 默认开（2026-12-19 主人定）：有注记总比没有好，覆盖率低只是"有的行带、有的行不带"，不误导。
    // 前提是 block_notes 已建过（scripts/block-note-build.mjs）；没建就只有 find 照常、无注记，read --block 会报没这个块。
    blockNoteEnabled: true,
  },
  /**
   * 采集范围边界：只归档白名单工作区目录树下的会话，避免把其他 workspace 的私聊拷进冷存 / 帧库。
   * scope 为真实 cwd 前缀数组；空数组 = 默认只采 fishRoot 目录树下的会话（由适配层注入 fishRoot）。
   */
  collect: {
    scope: [],
    /**
     * 主人侧入站条目的发言人标签（T-144「谁说的」）。
     * 只给主人自己的话填一个角色标签，**不猜昵称、不动外人条目**；填空串 = 不落。
     * 存量不回填：老条目 speaker 空就仍是空。
     */
    ownerSpeaker: '主人',
  },
  /**
   * 检索可见目录白名单（T-39）：只放宽主人侧检索能翻到哪些工作区目录，与采集 collect.scope 各管各的。
   * 目录前缀匹配（树下都算）；空数组 = 只看当前目录（保守回落，不放成全库）。外人侧不享受本名单，仍只认当前群。
   * allWorkspaces（T-158）：主人侧跨区总闸，从查询参数搬到这里——放在 cordis 配置 / settings 覆盖层，
   * 模型工具面传同名键不再生效。出厂 false；外人侧永远按 false 办。
   */
  workspace: {
    allowlist: [],
    allWorkspaces: false,
  },
  /**
   * 受众名单：只认稳定 userId（QQ 号），昵称仅显示不参与匹配；出厂都为空。
   * - whitelist 白名单：除当前群 heard 外，可跨群看到本人发言与被 @ 的条目。
   * - blacklist 黑名单：外人侧一律隐藏其条目。
   * 名单为号数组，空 = 不启用对应档。
   */
  audience: {
    whitelist: [],
    blacklist: [],
  },
  /** 归簇回填延迟（毫秒）：开库后延迟一次性触发，不挡首查；仅调谐用，非功能开关。 */
  reclusterDelayMs: 1500,
  /**
   * 本机追加词表：只叠加，不动内置停用单字表 / 同义组。
   * - stopSingle：追加停用单字（仅收单字），入库切词与查询侧共用；只影响新采集，存量需 refresh 重采。
   * - synonyms：追加同义改述组 [基准, ...扩展词]，只在查询侧扩展召回。
   */
  custom: {
    stopSingle: [],
    synonyms: [],
    aliases: [],
  },
  /**
   * 档案来源门面（T-62）：unset/local/trillion/both。第一版只落 local；
   * trillion/both 适配器留空未接，不双写、不读对方内部库。
   */
  archive: {
    provider: 'unset',
  },
  /** Query-log policy (round 3): independent from retrieval/usage switches. */
  logging: {
    queryLogEnabled: false,
    queryLogRetentionDays: 30,
  },
})

// ── 独立、出厂默认关的隐藏开关（T-04 否定邻域降权 / 回看提示试验 / 重明日期时间行）──
// 不放进 DEFAULTS.features 的可枚举键表：既有 31 键 / 26 开 5 关默认契约（整理清减第四批移除三个已无消费者的旧占位键后）；
// 仍可显式打开，例如 resolveConfig({ features: { negationDownweightEnabled: true, recallHintEnabled: true, chongmingEnabled: true } })
// （打开时该键在返回的 features 上可枚举，便于展开 / 序列化透传）。
// ALL_FEATURES_ON / FEATURES_ALL_OFF 也保持它们为不可枚举 false：--features on 不暗中开启。
const NEGATION_FEATURE_KEY = 'negationDownweightEnabled'
const RECALL_HINT_FEATURE_KEY = 'recallHintEnabled'
const CHONGMING_FEATURE_KEY = 'chongmingEnabled'
for (const key of [NEGATION_FEATURE_KEY, RECALL_HINT_FEATURE_KEY, CHONGMING_FEATURE_KEY]) {
  Object.defineProperty(DEFAULTS.features, key, { value: false, enumerable: false, writable: false, configurable: false })
}

// ── 相关度门槛按库规模分档（T-175）────────────────────────────────────────────
// 库小判定分整体偏低，出厂低门槛 .12 保小库/合成测试不被挡空；库大到 8000 条以上，
// 改用满库标定档 .30 + weakBand 1.4 + relaxFactor 1（不放宽回 .18）。
// 只有两档是证据边界：中间档没有正/负两卷实测，不凭感觉补；后续抬档或补档先两卷复测。
const RELEVANCE_KEYS = ['minScore', 'weakBand', 'relaxFactor']
const EXPLICIT_RELEVANCE_KEYS = Symbol('xinhai.relevance.explicitKeys')

export const RELEVANCE_TIERS = Object.freeze([
  Object.freeze({
    id: 'base',
    minEntries: 0,
    minScore: DEFAULTS.relevance.minScore,
    weakBand: DEFAULTS.relevance.weakBand,
    relaxFactor: DEFAULTS.relevance.relaxFactor,
  }),
  Object.freeze({
    id: 'full',
    minEntries: 8000,
    minScore: 0.30,
    weakBand: 1.4,
    relaxFactor: 1,
  }),
])

/** 条目数（entry_count / entries）→ 对应门槛档；缺、非法或 <1 回 base 档。 */
export function relevanceTierFor(entryCount) {
  const n = Number(entryCount)
  if (!Number.isFinite(n) || n < 1) return RELEVANCE_TIERS[0]
  let tier = RELEVANCE_TIERS[0]
  for (const item of RELEVANCE_TIERS) {
    if (n >= item.minEntries) tier = item
  }
  return tier
}

function isExplicitRelevanceValue(value) {
  if (typeof value !== 'number' && typeof value !== 'string') return false
  if (typeof value === 'string' && value.trim() === '') return false
  return Number.isFinite(Number(value))
}

/** 哪些门槛项被用户显式写明：resolveConfig 的结果带不可枚举记号；原始未 resolve 的对象按 hasOwn 判。 */
function explicitRelevanceKeys(rel) {
  if (!rel || typeof rel !== 'object') return new Set()
  const marked = rel[EXPLICIT_RELEVANCE_KEYS]
  if (marked instanceof Set) return marked
  return new Set(
    RELEVANCE_KEYS.filter((key) => Object.prototype.hasOwnProperty.call(rel, key)
      && isExplicitRelevanceValue(rel[key])),
  )
}

/**
 * 给一次库规模选择门槛：用户显式写明的项优先，没写的项取该规模档值（T-175）。
 * 只返回门槛三项，不改其它 relevance 参数；解析不了规模按 base 档。
 */
export function relevanceForLibrary(rel, entryCount) {
  const tier = relevanceTierFor(entryCount)
  const explicit = explicitRelevanceKeys(rel)
  const value = (key) => (explicit.has(key) ? Number(rel[key]) : tier[key])
  return {
    tier: tier.id,
    minScore: value('minScore'),
    weakBand: value('weakBand'),
    relaxFactor: value('relaxFactor'),
  }
}

/**
 * 内核直调对照：features 缺省（适配层未传）视为全开，保留既有内核行为；
 * 运行时由适配层把 resolveConfig().features（出厂默认值见 DEFAULTS.features）显式传入。
 * 全开档只名义上"全开"：三项收紧类开关（会缩减查询词项集合、可能压低短文本召回分）
 * 与 S4-2 默认关的 fail-open 放宽开关仍保持关，避免离线基准 / 标定脚本悄无声息换了口径
 * （本体显式打开它们，那是使用者的选择）。
 */
const KEEP_OFF_UNDER_ALL_ON = new Set([
  'dropCoveredSingleEnabled',
  'tagStopwordFloorEnabled',
  'tagMultiCharOnlyEnabled',
  'audienceNoCtxOwnerEnabled',
])
function freezeWithNegationHiddenOff(obj) {
  for (const key of [NEGATION_FEATURE_KEY, RECALL_HINT_FEATURE_KEY, CHONGMING_FEATURE_KEY]) {
    Object.defineProperty(obj, key, { value: false, enumerable: false, writable: false, configurable: false })
  }
  return Object.freeze(obj)
}
export const ALL_FEATURES_ON = freezeWithNegationHiddenOff(
  Object.fromEntries(
    Object.keys(DEFAULTS.features).map((k) => [k, !KEEP_OFF_UNDER_ALL_ON.has(k)]),
  ),
)
/** 全关档：给"基线 / 关掉全部功能"这类对照场景用（自用口径下出厂即全开，测试要关基线就显式取这个）。 */
export const FEATURES_ALL_OFF = freezeWithNegationHiddenOff(
  Object.fromEntries(Object.keys(DEFAULTS.features).map((k) => [k, false])),
)

/**
 * CLI `--features on|off` 档位映射（F4，0.6.1）：
 *   - 显式 off → FEATURES_ALL_OFF（全关）；
*   - 显式 on  → ALL_FEATURES_ON（27 开 / 4 项收紧与放宽开关仍关，不是字面全开）；
*   - 未给（undefined / 空）→ DEFAULTS.features（出厂默认，26 开 / 5 关）。
 * 脚本帮助与 README 按这个口径写；别再让"未给"落进 off。
 * @param {string|undefined|null} preset
 */
export function resolveCliFeatures(preset) {
  const p = typeof preset === 'string' ? preset.trim().toLowerCase() : ''
  if (p === 'on') return ALL_FEATURES_ON
  if (p === 'off') return FEATURES_ALL_OFF
  return DEFAULTS.features
}

/** 用户配置里到底写没写这一项（写空串也算写了：那是「我不要这个标签」的意思）。 */
function hasOwn(obj, key) {
  return Boolean(obj) && typeof obj === 'object' && Object.prototype.hasOwnProperty.call(obj, key)
}

function finiteNumber(value, fallback) {
  const n = Number(value)
  return Number.isFinite(n) ? n : fallback
}

function boolFlag(value, fallback) {
  if (value === true || value === 'true') return true
  if (value === false || value === 'false') return false
  return fallback
}

function clampInt(value, fallback, min, max) {
  const n = finiteNumber(value, fallback)
  return Math.max(min, Math.min(max, Math.trunc(n)))
}

/** 嵌套数值表合并：每键独立回退默认；非法值回退默认项。 */
function mergeNested(base, override) {
  const out = {}
  for (const [key, fallback] of Object.entries(base)) {
    out[key] = finiteNumber(override?.[key], fallback)
  }
  return out
}

function clampNum(value, fallback, min, max) {
  const n = finiteNumber(value, fallback)
  return Math.min(max, Math.max(min, n))
}

/** 追加停用单字：只收单字，去空去重。 */
function parseStopSingle(list) {
  if (!Array.isArray(list)) return []
  return [...new Set(list.map((x) => String(x ?? '').trim()).filter((x) => x.length === 1))]
}

/** 追加同义组：每组去空去重，至少两个词才成组。 */
function parseSynGroups(list) {
  if (!Array.isArray(list)) return []
  return list
    .map((group) => (Array.isArray(group) ? group : [group]))
    .map((g) => [...new Set(g.map((x) => String(x ?? '').trim()).filter(Boolean))])
    .filter((g) => g.length >= 2)
}

/** 别名单：每组 [标准名, ...别名]，至少两个词，去空去重；与同义组同形，别名互通召回。 */
function parseAliases(list) {
  return parseSynGroups(list)
}

/** 采集 cwd 前缀白名单：只收非空字符串，去重保序。 */
function parseScope(list) {
  if (!Array.isArray(list)) return []
  return [...new Set(list.map((x) => String(x ?? '').trim()).filter(Boolean))]
}

/** 受众名单号数组：只收非空字符串号，去重保序。 */
function parseIdList(list) {
  if (!Array.isArray(list)) return []
  return [...new Set(list.map((x) => String(x ?? '').trim()).filter(Boolean))]
}

/** 预算与出口密度档位：动作额度保留原有限合并，条数 / 摘录 / 翻轮键带范围钳制。 */
function resolveBudget(override) {
  const b = DEFAULTS.budget
  const o = override ?? {}
  const out = {
    list: finiteNumber(o.list, b.list),
    find: finiteNumber(o.find, b.find),
    read: finiteNumber(o.read, b.read),
    state: finiteNumber(o.state, b.state),
    windowMs: finiteNumber(o.windowMs, b.windowMs),
    windowMaxChars: finiteNumber(o.windowMaxChars, b.windowMaxChars),
    readClip: clampInt(o.readClip, b.readClip, 20, 500),
    readPerTurn: clampInt(o.readPerTurn, b.readPerTurn, 1, 20),
    resultLimit: clampInt(o.resultLimit, b.resultLimit, 1, 100),
    listClip: clampInt(o.listClip, b.listClip, 20, 500),
    findClip: clampInt(o.findClip, b.findClip, 20, 500),
    refClip: clampInt(o.refClip, b.refClip, 20, 500),
    aroundMin: clampInt(o.aroundMin, b.aroundMin, -1, 0),
    aroundMax: clampInt(o.aroundMax, b.aroundMax, 0, 2),
    // 0 = 不限时；给个上限，免得误填一个天文数字当"永远有钱"。
    findMs: clampInt(o.findMs, b.findMs, 0, 60000),
    // 原话精确入口（quote）的出口额度与摘录字数。
    quote: finiteNumber(o.quote, b.quote),
    quoteClip: clampInt(o.quoteClip, b.quoteClip, 20, 1000),
  }
  out.resultLimitMax = clampInt(o.resultLimitMax, b.resultLimitMax, 1, 100)
  if (out.resultLimitMax < out.resultLimit) out.resultLimitMax = out.resultLimit
  if (out.aroundMax < out.aroundMin) out.aroundMax = out.aroundMin
  return out
}

/**
 * 合并宿主传入的阈值覆盖；缺项 / 非法值回退 DEFAULTS。
 * config 可直接给 `{ budget, relevance, autoCollect }`，也可包一层 `{ xinhai: {...} }`。
 * @param {{budget?:object, recall?:object, relevance?:object, autoCollect?:object, xinhai?:object}} [overrides]
 */
function mergeFeatures(base, override) {
  const out = {}
  for (const key of Object.keys(base)) {
    out[key] = boolFlag(override?.[key], base[key])
  }
  // 隐藏开关：默认关且不可枚举（不改变既有默认键表）；显式打开时改为可枚举，
  // 让 `{ ...cfg.features }` 这类透传能把开关带下去。
  for (const key of [NEGATION_FEATURE_KEY, RECALL_HINT_FEATURE_KEY, CHONGMING_FEATURE_KEY]) {
    const on = boolFlag(override?.[key], base?.[key] === true)
    Object.defineProperty(out, key, { value: on, enumerable: on, writable: false, configurable: true })
  }
  return out
}

export function resolveConfig(overrides = {}) {
  const o = overrides?.xinhai ?? overrides ?? {}
  const ac = o.autoCollect ?? {}
  const relevance = {
    minScore: finiteNumber(o.relevance?.minScore, DEFAULTS.relevance.minScore),
    satK: finiteNumber(o.relevance?.satK, DEFAULTS.relevance.satK),
    weakBand: finiteNumber(o.relevance?.weakBand, DEFAULTS.relevance.weakBand),
    marginGap: finiteNumber(o.relevance?.marginGap, DEFAULTS.relevance.marginGap),
    coverageTagFloor: finiteNumber(o.relevance?.coverageTagFloor, DEFAULTS.relevance.coverageTagFloor),
    coverageHardLine: clampNum(o.relevance?.coverageHardLine, DEFAULTS.relevance.coverageHardLine, 0, 1),
    coverageDemoteLambda: finiteNumber(o.relevance?.coverageDemoteLambda, DEFAULTS.relevance.coverageDemoteLambda),
    recallBoostBase: clampNum(o.relevance?.recallBoostBase, DEFAULTS.relevance.recallBoostBase, 0, 1),
    phraseIdfFloor: finiteNumber(o.relevance?.phraseIdfFloor, DEFAULTS.relevance.phraseIdfFloor),
    tagIdfFloor: finiteNumber(o.relevance?.tagIdfFloor, DEFAULTS.relevance.tagIdfFloor),
    relaxFactor: clampNum(o.relevance?.relaxFactor, DEFAULTS.relevance.relaxFactor, 0.1, 1),
    tieEps: clampNum(o.relevance?.tieEps, DEFAULTS.relevance.tieEps, 0, 0.2),
    bm25: mergeNested(DEFAULTS.relevance.bm25, o.relevance?.bm25),
    fusion: mergeNested(DEFAULTS.relevance.fusion, o.relevance?.fusion),
    identity: mergeNested(DEFAULTS.relevance.identity, o.relevance?.identity),
    // 原话精确入口的命中条数闸 K（1 起步：小于 1 会让「一条就过闸」永不成立）。
    quoteHitGate: clampInt(o.relevance?.quoteHitGate, DEFAULTS.relevance.quoteHitGate, 1, 1000),
  }
  // T-175：记住用户显式写明的门槛项（不可枚举，不影响对象字面量比较）；没写明的按库规模取档。
  Object.defineProperty(relevance, EXPLICIT_RELEVANCE_KEYS, {
    value: new Set(RELEVANCE_KEYS.filter((key) => isExplicitRelevanceValue(o.relevance?.[key]))),
    enumerable: false,
  })
  return {
    budget: resolveBudget(o.budget),
    relevance,
    autoCollect: {
      onCompaction: boolFlag(ac.onCompaction, DEFAULTS.autoCollect.onCompaction),
      onTurnEnd: boolFlag(ac.onTurnEnd, DEFAULTS.autoCollect.onTurnEnd),
      eventTriggerSeconds: clampInt(ac.eventTriggerSeconds, DEFAULTS.autoCollect.eventTriggerSeconds, 0, 3600),
      onIdleScan: boolFlag(ac.onIdleScan, DEFAULTS.autoCollect.onIdleScan),
      idleHours: clampInt(ac.idleHours, DEFAULTS.autoCollect.idleHours, 1, 168),
      scanIntervalMs: clampInt(ac.scanIntervalMs, DEFAULTS.autoCollect.scanIntervalMs, 5 * 60 * 1000, 12 * 60 * 60 * 1000),
      batchSize: clampInt(ac.batchSize, DEFAULTS.autoCollect.batchSize, 1, 50),
      gc: {
        autoGcEnabled: boolFlag(ac.gc?.autoGcEnabled, DEFAULTS.autoCollect.gc.autoGcEnabled),
        gcMaxBytesMb: clampInt(ac.gc?.gcMaxBytesMb, DEFAULTS.autoCollect.gc.gcMaxBytesMb, 0, 1024 * 1024),
        gcOlderDays: clampInt(ac.gc?.gcOlderDays, DEFAULTS.autoCollect.gc.gcOlderDays, 0, 3650),
      },
    },
    features: mergeFeatures(DEFAULTS.features, o.features),
    reclusterDelayMs: clampInt(o.reclusterDelayMs, DEFAULTS.reclusterDelayMs, 100, 60000),
    collect: {
      scope: parseScope(o.collect?.scope),
      ownerSpeaker: String(o.collect?.ownerSpeaker ?? DEFAULTS.collect.ownerSpeaker).trim().slice(0, 20),
      /**
       * 称呼标签的来源（T-37）：config = 用户在配置里显式写了；default = 没写、用出厂值。
       * 只作启动告警与面板展示用，不参与任何判定。显式留空（""）算「不要这个标签」，不是 default。
       */
      ownerSpeakerSource: hasOwn(o.collect, 'ownerSpeaker') ? 'config' : 'default',
    },
    workspace: {
      allowlist: normalizeCwdPrefixes(o.workspace?.allowlist),
      allWorkspaces: boolFlag(o.workspace?.allWorkspaces, DEFAULTS.workspace.allWorkspaces),
    },
    audience: {
      whitelist: parseIdList(o.audience?.whitelist),
      blacklist: parseIdList(o.audience?.blacklist),
    },
    logging: {
      queryLogEnabled: boolFlag(o.logging?.queryLogEnabled, DEFAULTS.logging.queryLogEnabled),
      queryLogRetentionDays: clampInt(o.logging?.queryLogRetentionDays, DEFAULTS.logging.queryLogRetentionDays, 1, 3650),
    },
    custom: {
      stopSingle: parseStopSingle(o.custom?.stopSingle),
      synonyms: parseSynGroups(o.custom?.synonyms),
      aliases: parseAliases(o.custom?.aliases),
    },
    archive: {
      provider: normalizeProvider(o.archive?.provider),
    },
    // 重明（投递层）的本地开关；总闸仍是隐藏 features.chongmingEnabled。
    // 节日节气默认开、纯本地表；天气默认开，但 city 为空时不联网、整段留空（城市只存本机 settings）。
    chongming: {
      festivalEnabled: boolFlag(o.chongming?.festivalEnabled, true),
      weather: {
        enabled: boolFlag(o.chongming?.weather?.enabled, true),
        city: typeof o.chongming?.weather?.city === 'string' ? o.chongming.weather.city.trim().slice(0, 120) : '',
      },
    },
  }
}


/**
 * 推导心海数据目录与各子路径。
 * @param {{fishRoot?:string, dshHome?:string, dataDir?:string, timeZone?:string}} [config]
 */
export function resolvePaths(config = {}) {
  // 环境变量与 stateDirectory() 同口径：先 trim；全空白视同未设，回落家目录缺省。
  const envFishRoot = String(process.env.DSH_FISH_HOME ?? '').trim()
  const envDshHome = String(process.env.DSH_HOME ?? '').trim()
  const fishRoot = String(config.fishRoot || envFishRoot || join(homedir(), '.dsh-fish'))
  const dshHome = String(config.dshHome || envDshHome || join(homedir(), '.dsh'))
  const root = String(config.dataDir || join(fishRoot, 'xinhai'))
  // T-54：数据根必须可用；相对 indexPath 必须解析在数据根内（显式绝对 indexPath 覆盖仍合法）。
  if (!isValidRoot(fishRoot) || !isValidRoot(dshHome) || !isValidRoot(root)) {
    throw new Error('心海数据目录配置无效（路径为空或含 NUL）')
  }
  let index = join(root, 'index.db')
  if (config.indexPath) {
    const rawIndex = String(config.indexPath)
    if (!isValidRoot(rawIndex)) throw new Error('indexPath 配置无效（空或含 NUL）')
    if (isAbsoluteLike(rawIndex)) {
      index = rawIndex
    } else {
      const safeIndex = resolveWithinRoot(root, rawIndex)
      if (!safeIndex) throw new Error(`indexPath 越出数据根：${rawIndex}`)
      index = safeIndex
    }
  }
  const timeZone = normalizeTimeZone(config.timeZone)
  // 桥本地历史目录：可显式配置；缺省按桥插件约定位置找。找不到回挂自动跳过，不依赖它。
  const bridgeHistory = String(config.bridgeHistoryDir || join(dshHome, 'plugins', 'qq-bridge-lite', 'state', 'history'))

  return {
    fishRoot,
    dshHome,
    root,
    db: join(root, 'frames.db'),
    /** 阶段 5（T-167）：派生索引独立文件（同目录 index.db；可用 config.indexPath 覆盖）。 */
    index,
    /** 原始 v4 zstd 副本 + 离线解析副本（双份留存，主稿 6.3）。 */
    cold: join(root, 'cold'),
    logs: join(root, 'logs'),
    /** fish 落盘的场次记录（群 / 私权威映射），只读；缺文件时场景判定走兜底规则。 */
    channels: join(fishRoot, 'channels.json'),
    /** 心海自持的场次映射（可选；首版只读不写）：存在则读，覆盖 fish 同一会话。 */
    channelsXinhai: join(root, 'channels.json'),
    /** 桥本地聊天历史（可选回挂发送者号用）；缺失时回挂跳过。 */
    bridgeHistory,
    timeZone,
  }
}

// ── 认屋：cwd → 房间（阶段 2 自 seam/rooms.js 收进 store/config.js，唯一实现） ──

/**
 * cwd 归一化：去空白、反斜杠转正斜杠、折叠重复斜杠、去尾斜杠、整体小写。
 * 例：`C:\Users\X\隔壁\` → `c:/users/x/隔壁`。空值返回空串。
 */
export function normalizeCwd(value) {
  let s = String(value ?? '').trim()
  if (!s) return ''
  s = s.replace(/\\/g, '/').replace(/\/+/g, '/')
  // 根 '/' 保留；其余去掉结尾斜杠（`c:/` → `c:`，后面按 `c:/` 前缀匹配）。
  if (s === '/') return '/'
  s = s.replace(/\/+$/, '')
  return s.toLowerCase()
}

/**
 * 按 cwd 找房间（唯一认屋入口）：归一化后做分段前缀匹配；多间同时命中取 cwdKey 最长的那间。
 * 分段匹配保证 `…/隔壁` 不认 `…/隔壁旧`；落不进任何房间返回 null（不猜默认屋）。
 * @param {string} cwd
 * @param {{rooms?:Array}|Array} configOrRooms
 */
export function roomOfCwd(cwd, configOrRooms) {
  const key = normalizeCwd(cwd)
  if (!key) return null
  const rooms = Array.isArray(configOrRooms)
    ? configOrRooms
    : Array.isArray(configOrRooms?.rooms)
      ? configOrRooms.rooms
      : []
  let best = null
  let bestLen = -1
  for (const room of rooms) {
    if (!room || typeof room !== 'object') continue
    const base = room.cwdKey || normalizeCwd(room.cwd)
    if (!base) continue
    const matched = key === base || key.startsWith(base === '/' ? '/' : `${base}/`)
    if (!matched) continue
    if (base.length > bestLen) {
      best = room.cwdKey ? room : { ...room, cwdKey: base }
      bestLen = base.length
    }
  }
  return best
}

/**
 * 按房间收紧检索范围：cwd 落在某个配置房间内时，只允许该房间自己的工作区（cwd 及其子目录），
 * 不叠加全局 workspace.allowlist；落不进任何房间时才沿用全局 allowlist。
 * 用于主人侧房间会话的检索（xh_suliu / chat 源 / state 等），避免一个房间翻到别屋。
 */
export function workspaceAllowlistForCwd(cwd, rooms, configuredAllowlist) {
  const list = Array.isArray(rooms) ? rooms : []
  const room = roomOfCwd(cwd, list)
  if (room) return [room.cwdKey || room.cwd].filter(Boolean)
  return Array.isArray(configuredAllowlist) ? configuredAllowlist : []
}

// ── 观隙配置（阶段 3 自 seam/rooms.js 收进 store/config.js，唯一实现） ────────

export const DEFAULT_WORD = '账本'
const DEFAULT_THRESHOLD_DAYS = 1
const MAX_THRESHOLD_DAYS = 3650

const cleanText = (value) => (typeof value === 'string' ? value.trim() : '')

function isPlainObject(value) {
  return !!value && typeof value === 'object' && !Array.isArray(value)
}

/**
 * 配置段提取：支持顶层 `seam`、外层包 `xinhai.seam`，以及直接传入 seam 段本身。
 * 都找不到返回 null（调用方按「未启用」降级）。
 * 注意：顶层 `rooms[]` 不是 seam 段的一部分（归记忆库），由 roomSourceOf 单独读。
 */
export function extractSeamSection(config) {
  if (!isPlainObject(config)) return null
  if (isPlainObject(config.seam)) return config.seam
  const inner = config.xinhai
  if (isPlainObject(inner)) {
    if (isPlainObject(inner.seam)) return inner.seam
    if ('enabled' in inner || 'thresholdDays' in inner || 'word' in inner || 'briefHint' in inner || 'gapReminderEnabled' in inner) return inner
  }
  if ('enabled' in config || 'thresholdDays' in config || 'word' in config || 'briefHint' in config || 'gapReminderEnabled' in config) return config
  return null
}

/** 房间列表来源：顶层 rooms[] 权威；没有顶层时回退旧 seam.rooms；两边都有记为冲突（以顶层为准）。 */
export function roomSourceOf(raw) {
  const roots = []
  if (isPlainObject(raw)) {
    roots.push(raw)
    if (isPlainObject(raw.xinhai)) roots.push(raw.xinhai)
  }
  const top = roots.map((root) => root.rooms).find((value) => Array.isArray(value)) || null
  const section = extractSeamSection(raw)
  const legacy = section && Array.isArray(section.rooms) ? section.rooms : null
  if (top) {
    const conflict = !!legacy && legacy !== top
    return { rooms: top, source: 'top', conflict }
  }
  if (legacy) return { rooms: legacy, source: 'legacy', conflict: false }
  return { rooms: [], source: 'none', conflict: false }
}

function readThresholdDays(value) {
  const n = Number(value)
  if (!Number.isFinite(n)) return DEFAULT_THRESHOLD_DAYS
  return Math.max(0, Math.min(Math.trunc(n), MAX_THRESHOLD_DAYS))
}

/**
 * 解析配置为运行时结构（enabled / thresholdDays / rooms + 来源标记）。
 * 每屋必填 name + cwd；ledger / form 缺失时仍算一间屋（动作侧会回「未配置账本目录」），
 * diary 可选：配了就把日记的落笔日当断档提醒依据（没配按 ledger）；form 只描述 ledger，diary 的形态按路径自动认。
 * word 默认「账本」（seam.word 可作全局默认，rooms[].word 优先；0.6.4 后提醒句固定日记版、不再用 word），
 * briefHint 同理；books 缺省 null（不设白名单），显式 [] 表示白名单为空。
 *
 * 开关口径：`seam` 段整个删掉、顶层 `rooms[]` 留着时按「有房间配置即启用」处理（books 仍能列）；
 * `seam.enabled: false` 仍是显式关闭；既没有 rooms 也没有 seam 段（没配置）→ 未启用，核心侧安全降级不注册。
 * `seam.gapReminderEnabled` 只控制日记断档提醒的资格（默认 true，仅显式 false 关），不影响观隙工具。
 */
export function parseSeamConfig(raw) {
  const section = extractSeamSection(raw)
  const source = roomSourceOf(raw)
  const enabled = section
    ? (section.enabled === undefined ? source.rooms.length > 0 : section.enabled === true)
    : source.rooms.length > 0
  const thresholdDays = readThresholdDays(section?.thresholdDays)
  const globalWord = cleanText(section?.word)
  const globalBriefHint = typeof section?.briefHint === 'string' && section.briefHint.trim() ? section.briefHint.trim() : ''
  const rooms = []
  for (const item of source.rooms) {
    if (!isPlainObject(item)) continue
    const name = cleanText(item.name)
    const cwdRaw = cleanText(item.cwd)
    const cwdKey = normalizeCwd(cwdRaw)
    if (!name || !cwdKey) continue
    const form = item.form === 'single-file' || item.form === 'daily-files' ? item.form : ''
    rooms.push({
      name,
      cwd: cwdRaw,
      cwdKey,
      ledger: cleanText(item.ledger),
      diary: cleanText(item.diary),
      form,
      word: cleanText(item.word) || globalWord || DEFAULT_WORD,
      briefHint: typeof item.briefHint === 'string' && item.briefHint.trim()
        ? item.briefHint.trim()
        : globalBriefHint,
      books: Array.isArray(item.books)
        ? item.books.filter((b) => typeof b === 'string' && b.trim()).map((b) => b.trim())
        : null,
    })
  }
  return {
    enabled,
    thresholdDays,
    // 只关日记断档提醒的投递资格；观隙工具、重明日期行都不受它影响。默认开，仅显式 false 关。
    gapReminderEnabled: section?.gapReminderEnabled !== false,
    rooms,
    configSource: source.source,
    conflict: source.conflict,
    // 观隙放行名单（2026-12-21）：只认群号（不带 qq-group: 前缀），出厂为空 = 不放开。
    // 名单里的群视同私聊读手写本；群锁在 audience.groupLock（世界判定侧），两者分工不同。
    seamAllow: parseIdList(section?.seamAllow),
  }
}

/** 房间的字眼（默认「账本」）。 */
export function wordOf(room) {
  return cleanText(room?.word) || DEFAULT_WORD
}

// ── 日期小工具（全部按日历日计算，不跨时区漂；阶段 3 自 seam/rooms.js 收进） ──

const YMD_RE = /^(\d{4})-(\d{2})-(\d{2})$/

function daysInMonth(year, month) {
  return new Date(Date.UTC(year, month, 0)).getUTCDate()
}

/** 严格校验一个 YYYY-MM-DD 日历日。 */
export function isYmd(value) {
  const m = YMD_RE.exec(String(value ?? ''))
  if (!m) return false
  const year = Number(m[1])
  const month = Number(m[2])
  const day = Number(m[3])
  if (month < 1 || month > 12) return false
  return day >= 1 && day <= daysInMonth(year, month)
}

/** 解析 YYYY-MM-DD；非法返回 null。 */
export function parseYmd(value) {
  if (!isYmd(value)) return null
  const m = YMD_RE.exec(String(value))
  return { y: Number(m[1]), m: Number(m[2]), d: Number(m[3]) }
}

/** 拼 YYYY-MM-DD（内部用，不校验）。 */
export function formatYmd(year, month, day) {
  return `${String(year).padStart(4, '0')}-${String(month).padStart(2, '0')}-${String(day).padStart(2, '0')}`
}

/**
 * 把一个时刻（Date / 毫秒数 / 可解析字符串）按给定时区格式化成 YYYY-MM-DD。
 * 时区非法或缺省时退回本机本地时区。
 */
export function ymdOf(value, timeZone = '') {
  if (typeof value === 'string' && isYmd(value)) return value
  const date = value instanceof Date ? value : new Date(value ?? Date.now())
  if (Number.isNaN(date.getTime())) return ''
  if (timeZone) {
    try {
      const parts = new Intl.DateTimeFormat('en-CA', {
        timeZone,
        year: 'numeric',
        month: '2-digit',
        day: '2-digit',
      }).formatToParts(date)
      const pick = (type) => parts.find((p) => p.type === type)?.value || ''
      const y = pick('year')
      const m = pick('month')
      const d = pick('day')
      if (y && m && d) return formatYmd(Number(y), Number(m), Number(d))
    } catch {
      /* 时区名不认就退本地 */
    }
  }
  return formatYmd(date.getFullYear(), date.getMonth() + 1, date.getDate())
}

/** 日历日差：to - from（天）。任一非法返回 null。 */
export function daysBetween(fromYmd, toYmd) {
  const a = parseYmd(fromYmd)
  const b = parseYmd(toYmd)
  if (!a || !b) return null
  const ams = Date.UTC(a.y, a.m - 1, a.d)
  const bms = Date.UTC(b.y, b.m - 1, b.d)
  return Math.round((bms - ams) / 86400000)
}

// ── 房间清单（阶段 4 自 store/books.js 收进：房间清单一律 store/config.js 一处读） ──

function normalizeRoomItem(item) {
  if (!isPlainObject(item)) return null
  const name = cleanText(item.name)
  const cwd = cleanText(item.cwd)
  const cwdKey = normalizeCwd(cwd)
  if (!name || !cwdKey) return null
  const form = item.form === 'single-file' || item.form === 'daily-files' ? item.form : ''
  return {
    name,
    cwd,
    cwdKey,
    ledger: cleanText(item.ledger),
    form,
    books: Array.isArray(item.books)
      ? item.books.filter((b) => typeof b === 'string' && b.trim()).map((b) => b.trim())
      : null,
  }
}

/** 从原始配置取房间表：顶层 rooms（或 xinhai.rooms）优先，否则回退旧 seam.rooms。 */
export function roomsFromConfig(raw) {
  if (!isPlainObject(raw)) return []
  const roots = [raw]
  if (isPlainObject(raw.xinhai)) roots.push(raw.xinhai)
  let list = null
  for (const root of roots) {
    if (Array.isArray(root.rooms)) {
      list = root.rooms
      break
    }
  }
  if (!list) {
    for (const root of roots) {
      const seam = root.seam
      if (isPlainObject(seam) && Array.isArray(seam.rooms)) {
        list = seam.rooms
        break
      }
    }
  }
  if (!list) return []
  return list.map(normalizeRoomItem).filter(Boolean)
}

/** 规整已解析 / 配置里的房间列表（缺字段的再走一遍归一）。 */
export function normalizeRooms(rooms) {
  if (!Array.isArray(rooms)) return []
  return rooms.map((item) => (item && item.name && item.cwdKey ? item : normalizeRoomItem(item))).filter(Boolean)
}

// ── 迁移旧配置（settings.json 写盘归配置一处） ─────────────────────────────────

function topRoomsOf(raw) {
  const roots = [raw]
  if (isPlainObject(raw.xinhai)) roots.push(raw.xinhai)
  for (const root of roots) if (Array.isArray(root.rooms)) return { where: root, rooms: root.rooms }
  return null
}

function legacyRoomsOf(raw) {
  const roots = [raw]
  if (isPlainObject(raw.xinhai)) roots.push(raw.xinhai)
  for (const root of roots) {
    const seam = root.seam
    if (isPlainObject(seam) && Array.isArray(seam.rooms)) return { where: root, seam, rooms: seam.rooms }
  }
  return null
}

/**
 * 迁移旧 `seam.rooms`：没有顶层 rooms 而旧段在 → 备份 settings.json(.bak 已存在则不覆盖) →
 * 原样搬顶层 rooms → 删旧段 → 原子写 + 一行日志。新旧并存只报冲突、以顶层为准、不删不合并。
 * 不抛；settings 不存在/坏 JSON 只回原因。
 */
export function migrateLegacyRooms({ settingsPath = '', logger = null, dryRun = false } = {}) {
  const file = cleanText(settingsPath)
  if (!file) return { ok: false, reason: 'no-settings-path' }
  if (!existsSync(file)) return { ok: true, migrated: false, reason: 'no-settings' }
  let raw
  try {
    raw = readSettingsFile(file, { mode: 'strict' }).raw
  } catch {
    return { ok: false, reason: 'bad-settings' }
  }
  const top = topRoomsOf(raw)
  const legacy = legacyRoomsOf(raw)
  if (top) {
    if (legacy) {
      try {
        logger?.warn?.('观隙：新旧配置并存（顶层 rooms 与 seam.rooms），已忽略旧段，不删不合并')
      } catch {
        /* 日志失败不影响 */
      }
      return { ok: true, migrated: false, conflict: true, reason: 'conflict' }
    }
    return { ok: true, migrated: false, reason: 'already-top' }
  }
  if (!legacy) return { ok: true, migrated: false, reason: 'no-legacy' }
  const backupPath = `${file}.bak`
  if (dryRun) return { ok: true, migrated: false, wouldMigrate: true, backupPath, rooms: legacy.rooms.length }
  try {
    if (!existsSync(backupPath)) copyFileSync(file, backupPath)
    const next = { ...raw }
    next.rooms = legacy.rooms
    if (legacy.where === raw) {
      if (isPlainObject(raw.seam)) {
        const seam = { ...raw.seam }
        delete seam.rooms
        next.seam = seam
      }
    } else {
      const inner = { ...raw.xinhai }
      const seam = { ...inner.seam }
      delete seam.rooms
      inner.seam = seam
      next.xinhai = inner
    }
    mkdirSync(dirname(file), { recursive: true })
    const tmp = `${file}.tmp-${process.pid}-${Date.now()}`
    writeFileSync(tmp, JSON.stringify(next, null, 2) + '\n', 'utf8')
    renameSync(tmp, file)
    try {
      logger?.info?.('观隙：旧版 seam.rooms 已迁到顶层 rooms（已备份 settings.json.bak）')
    } catch {
      /* 日志失败不影响 */
    }
    return { ok: true, migrated: true, rooms: legacy.rooms.length, backupPath }
  } catch (error) {
    return { ok: false, reason: 'write-failed', error: String(error?.message ?? error).slice(0, 120) }
  }
}
