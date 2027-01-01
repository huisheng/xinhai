/**
 * fast.js —— 快通道前置收池枝（阶段 6）：在真主干 scanBase 之上收池并水合候选。
 *
 * 职责：
 *   - 把召回词项（原词 + 同义 / 别名 / 语境扩展）与作用域交给 scanBase；
 *   - 保留 S4-5 quickPool 开关语义：开时调用一次 resolveScope(filters) 收池，关时直接用 filters；
 *   - 在主干 rows 之上做调用方侧收池（identities / visibleSession / requireCwd / allowSingle）
 *     并按 entryId 回取候选条目全字段，交 exact 枝做相关性判断、门槛与排序。
 *     scene 不在收池条件里（T-137：scene 整个退出召回条件），可见性只由 exact 的 visible 裁决判一次。
 *
 * 本枝不做相关性判断、不读阈值；索引在不在由主干决定并回报 degraded / cost。
 */

import { scanBase } from './base.js'
import { resolveScope } from './scope.js'
import { getStorePort, isStopSingle, normalizeCwd, normalizeCwdPrefixes, termHits } from '../store-port.js'

const placeholders = (n) => Array.from({ length: n }, () => '?').join(',')
/** 收候选时一次性多取：真主干按 seq 全量出候选，limit 给一个足够大的上界。 */
const ALL_ROWS = 1_000_000_000
const HYDRATE_CHUNK = 400

const CAND_COLUMNS = `e.entryId, e.rowid AS entryRowId, e.frameId, e.sessionId, e.role, e.identity, e.sourceKind, e.speaker,
  e.userId, e.mentionedUserIds, e.date, e.ts, e.chars, e.textNorm, e.hasThinking, e.thinkingChars, e.clusterId,
  json_extract(e.tags,'$.groupEnvelope') AS groupEnvelope,
  f.firstSentence, f.title, f.scene, f.cwd`

/** 解析落库的号数组 JSON；坏件 / 空值回空数组，不阻断召回。 */
function parseIdList(raw) {
  if (Array.isArray(raw)) return [...new Set(raw.map((x) => String(x ?? '').trim()).filter(Boolean))]
  if (!raw) return []
  try {
    const arr = JSON.parse(String(raw))
    return Array.isArray(arr) ? [...new Set(arr.map((x) => String(x ?? '').trim()).filter(Boolean))] : []
  } catch {
    return []
  }
}

/** 条目投影（倒排下推路 / 表扫描路共用；字段与旧候选投影一致）。 */
function newCandidate(r) {
  const cand = {
    entryId: r.entryId,
    rowId: Number(r.entryRowId),
    frameId: r.frameId,
    sessionId: r.sessionId,
    role: r.role,
    identity: r.identity,
    sourceKind: r.sourceKind,
    userId: String(r.userId ?? '').trim(),
    mentionedUserIds: parseIdList(r.mentionedUserIds),
    date: r.date,
    ts: r.ts,
    chars: r.chars,
    textNorm: r.textNorm,
    firstSentence: r.firstSentence ?? '',
    title: r.title ?? '',
    scene: r.scene ?? '',
    // 条级群证据（T-35 的 GUEST_GROUP_EVIDENCE_SQL 同口径）：外人侧交付裁决要判"这条群消息有没有
    // groupEnvelope 证据"。带上来只为裁决，不参与召回与打分。
    groupEnvelope: Number(r.groupEnvelope) === 1,
    cwd: r.cwd ?? '',
    hasThinking: r.hasThinking,
    thinkingChars: r.thinkingChars,
    clusterId: r.clusterId,
    tfMap: new Map(),
    hitContent: false,
    hitSingle: false,
    recallBoost: 0,
  }
  // speaker 只供慢路按同一候选重算实体；不增 hits 对外字段（spread / JSON 均不会带上）。
  Object.defineProperty(cand, 'speaker', { value: r.speaker ?? '' })
  return cand
}

/** 按 entryId 批量回取候选条目的完整字段（rows 只带前 500 字与命中词项）。 */
function hydrate(db, entryIds) {
  const map = new Map()
  for (let i = 0; i < entryIds.length; i += HYDRATE_CHUNK) {
    const chunk = entryIds.slice(i, i + HYDRATE_CHUNK)
    const rows = db
      .prepare(
        `SELECT ${CAND_COLUMNS}
           FROM entries e JOIN frames f ON f.frameId = e.frameId
          WHERE e.entryId IN (${placeholders(chunk.length)})`,
      )
      .all(...chunk)
    for (const r of rows) map.set(r.entryId, r)
  }
  return map
}

/**
 * 快通道召回：经真主干 scanBase 拿候选行，收池后水合为旧候选投影。
 * @param {import('node:sqlite').DatabaseSync} db
 * @param {object} query prepareQuery 的输出
 * @param {object} [options] 与旧 search 入参同形（session/scene/cwd/cwdPrefixes/identities/...）
 * @param {object} [features]
 * @returns {{candidates:object[], recallTerms:string[], allowSingle:boolean, degraded:string,
 *   path:'index'|'table', scanned:number, cost:object}}
 */
/**
 * T-169：渠道条件是否下推。
 * 主路径不注人渠道锚（条目侧渠道是来源渠道，查询侧没有同域锚），所以缺渠道就不窄——
 * 收窄只在调用方明确给出渠道时生效，避免把「该召没召」换成绩效数字好看。
 * @param {object|null} features 运行时开关
 * @param {{channel?:string}} scope 归一后的作用域
 * @returns {string|undefined} 要下推的渠道；undefined 表示不收窄
 */
export function narrowChannel(features, scope) {
  if (features && features.metaNarrowEnabled === false) return undefined
  const c = typeof scope?.channel === 'string' ? scope.channel.trim() : ''
  return c === '' ? undefined : c
}
export function recallCandidates(db, query, options = {}, features) {
  const f = features ?? options.features ?? getStorePort().config.ALL_FEATURES_ON
  const recallTerms = [
    ...new Set([
      ...query.contentTerms,
      ...query.expansions
        .filter((e) => e.kind === 'synonym' || e.kind === 'alias' || e.kind === 'context')
        .map((e) => e.term),
    ]),
  ]
  // 查询不含双字实词（纯单字）时，允许非停用单字单独成立；否则单字重合不单独召回。
  const allowSingle = !query.contentTerms.some((t) => t.length > 1)
  if (recallTerms.length === 0) {
    return {
      candidates: [],
      recallTerms,
      allowSingle,
      degraded: '',
      path: 'table',
      scanned: 0,
      cost: { scanned: 0, candidates: 0, ms: 0, path: 'table' },
    }
  }

  const filters = {
    session: options.session,
    cwd: options.cwd,
    cwdPrefixes: options.cwdPrefixes,
    identities: options.identities,
    visibleSession: options.visibleSession,
    requireCwd: options.requireCwd,
    since: options.since,
    until: options.until,
    channel: options.channel,
  }

  // S4-5 快通道前置收池 V0：开关开才调用 resolveScope 归一显式作用域；关掉保留旧 filters 路径作回归对照。
  // options.quickPool 显式布尔值优先（内部对照用），否则看 features.quickPoolEnabled；options.resolveScope 仅供测试注入 spy。
  const poolOn = options.quickPool !== undefined
    ? (options.quickPool === true || options.quickPool === 'true')
    : f.quickPoolEnabled === true
  const scopeResolver = typeof options.resolveScope === 'function' ? options.resolveScope : resolveScope
  const poolScope = poolOn ? scopeResolver(filters) : filters

  const cwd = normalizeCwd(poolScope.cwd)
  const rooms = normalizeCwdPrefixes(poolScope.cwdPrefixes)
  const identities = Array.isArray(filters.identities)
    ? [...new Set(filters.identities.filter((x) => x !== undefined && x !== null && x !== ''))]
    : []

  const trunk = scanBase(db, {
    cwd,
    rooms,
    since: poolScope.since,
    until: poolScope.until,
    // T-56：来源类型 / 毫秒界是显式过滤，直接下推；quickPool 的 scope 接口不扩维，只保留原 since/until 归一。
    sourceKind: options.sourceKind,
    fromTs: options.fromTs,
    toTs: options.toTs,
    identity: identities.length > 0 ? identities : undefined,
    // T-169：渠道条件原先写死 undefined（等于永不收窄）。现在按开关下推：调用方给了渠道就只在这个渠道里取候选。
    channel: narrowChannel(f, poolScope),
    terms: recallTerms,
    useBlocks: false,
    limit: ALL_ROWS,
  })

  const session = poolScope.session
  const visibleSession = filters.visibleSession
  const requireCwd = Boolean(poolScope.requireCwd)

  // 主干只交字段不作判定；这里只做调用方传下来的收池条件（等价于旧 SQL 的会话 / 房间 / 可见性下推）。
  const kept = []
  for (const row of trunk.rows) {
    if (session && row.sessionId !== session) continue
    if (visibleSession && row.sessionId !== visibleSession) continue
    if (requireCwd && !row.cwd) continue
    let hitContent = false
    let hitSingle = false
    const tfMap = new Map()
    for (const hit of row.hitTerms) {
      tfMap.set(hit.term, (tfMap.get(hit.term) ?? 0) + 1)
      if (hit.term.length > 1) hitContent = true
      else if (!isStopSingle(hit.term)) hitSingle = true
    }
    if (!(hitContent || (allowSingle && hitSingle))) continue
    kept.push({ row, tfMap, hitContent, hitSingle })
  }

  // rows.text 只带前 500 字、无正文全字段；按 entryId 回取完整投影供打分与出口使用。
  const hydrated = hydrate(db, kept.map((k) => k.row.entryId))
  const candidates = []
  for (const item of kept) {
    const raw = hydrated.get(item.row.entryId)
    if (!raw) continue
    const cand = newCandidate(raw)
    cand.tfMap = item.tfMap
    cand.hitContent = item.hitContent
    cand.hitSingle = item.hitSingle
    candidates.push(cand)
  }
  // 候选池保持与旧表扫描路一致的稳定顺序（条目行号升序）；最终次序由 exact 枝打分后决定。
  candidates.sort((a, b) => a.rowId - b.rowId)

  // T-149：flip 只补词频，不增候选。recallTerms 与候选池此刻已定；只给已入选条目补 flip 词频
  // （tfMap 是打分侧词频来源），不把 flip 词加回 recallTerms / 扫描词项。options.flipScore === false
  // 是内部 ON/OFF 对照（不入配置）；false 时与旧结果逐项一致。
  const flipTerms = options.flipScore === false
    ? []
    : [...new Set((query.flipExpansions ?? []).map((e) => e.term))].filter((t) => !recallTerms.includes(t))
  if (flipTerms.length > 0 && candidates.length > 0) {
    const flipSet = new Set(flipTerms)
    for (const cand of candidates) {
      for (const hit of termHits(cand.textNorm, flipSet)) {
        cand.tfMap.set(hit.term, (cand.tfMap.get(hit.term) ?? 0) + 1)
      }
    }
  }

  return {
    candidates,
    recallTerms,
    allowSingle,
    degraded: trunk.degraded,
    path: trunk.cost.path,
    scanned: trunk.cost.scanned,
    cost: trunk.cost,
  }
}
