/**
 * action-find.js —— 检索动作 find：短摘录、证据强弱、门槛说明与可选诊断记录。
 *
 * 从 actions.js 原样移出；本模块只执行这个动作，分发仍由 actions.js 持有。
 * 可见性、参数、查询与折叠规则不变；原有可选诊断记录行为照旧，不改原话条目。
 */

import { search } from './scan/exact.js'
import { collectTrust, missSentence } from './scan/trust.js'
import { clipAround, sanitize } from './scan/excerpt.js'
import { autoFoldSuffix } from './scan/cluster.js'
import { approvedFoldSuffix, loadApprovedFoldRules } from './scan/approved-fold.js'
import { SIDE, TIERS } from './audience.js'
import { recordFindSample, usageScopeKeyFor } from './usage.js'
import { neighborLine } from './scan/neighbors.js'
import { annotateRelativeDates } from './text/reldate.js'
import { resolveTimeAnchor, timeAnchorNote, timeAnchorFallbackNote } from './text/time-anchor.js'
import { getStorePort, relevanceForLibrary, splitDateTime, readLibraryMeta, aggregateLibraryStats, recordRecall } from './store-port.js'
import { parseEntryFilters, dateBoundToMs } from './filters.js'
import { blockNotesFor, blockNoteSuffix } from './scan/blocknote.js'
import { resolveLimit, scopeArgs, scopeCwd } from './action-params.js'
import { scopeStats, guestScopeStats, scopeLine, involvedSessions } from './action-scope.js'
import { ACTION_STATUS } from './status.js'
import { visibilityGate, audienceOfArgs, diagnosticWriter, gateBlock, resolveSessionId, contextFlags } from './access-gate.js'
import { TRUNCATED_HINT, reldateOptions, lineMark, weakTag, findEvidenceGrade, findEvidenceNotice, originTag, queryLine, hitVerdict } from './evidence-format.js'

/** 阶段 5（T-167）：索引降级码 → 出口人话（只给码不给中文的规矩归出口；真主干阶段 6 接入后沿用同一码表）。 */
const DEGRADED_TEXT = {
  'index-missing': '索引缺失',
  'index-stale': '索引水位落后',
  'index-version': '索引版本不符',
  'index-busy': '索引正忙',
  'blocks-missing': '块注记缺失',
}
function degradedNote(code) {
  if (!code) return ''
  return `（${DEGRADED_TEXT[code] ?? code}，这次走的是慢路）`
}

/**
 * T-97：零命中时回查词项索引，分清「库里没这个词」与「词在、这轮没召到」。
 * 只查 terms 的 df，不读正文；外人侧只认"有没有"，不带条数（不泄露隔壁规模）。
 * @param {import('node:sqlite').DatabaseSync} db
 * @param {{terms?:string[], expansions?:{term:string}[]}} query
 * @param {{guest?:boolean}} [opts]
 * @returns {{kind:'absent', term:string}|{kind:'present', term:string, df:number}|{kind:'hidden'}|null}
 */
function termProbe(db, query, { guest = false } = {}) {
  // R-01：访客不再探测全库词表；absent 与 hidden 必须不可区分，返回同一个 null。
  if (guest) return null
  const terms = [...new Set([
    ...(query?.terms ?? []),
    ...(query?.expansions ?? []).map((e) => e.term),
  ].map((t) => String(t ?? '').trim()).filter((t) => t.length >= 2))].slice(0, 6)
  if (!terms.length) return null
  let rows = []
  try {
    const marks = terms.map(() => '?').join(',')
    rows = db.prepare(`SELECT term, COUNT(*) AS c FROM terms WHERE term IN (${marks}) GROUP BY term ORDER BY c DESC`).all(...terms)
  } catch {
    return null
  }
  if (!rows.length) return { kind: 'absent', term: terms[0] }
  const top = rows[0]
  return { kind: 'present', term: String(top.term), df: Number(top.c) || 0 }
}

/** find：检索命中分布 + 短摘录。 */
export function find(db, args, budget, cfg) {
  const queryText = String(args.query ?? '').trim()
  if (!queryText) return { ok: false, note: 'find 需要 query。', text: '' }
  const block = gateBlock(args)
  if (block) return { ok: false, note: block, text: '' }
  const entryFilters = parseEntryFilters(args, cfg?.paths?.timeZone)
  if (!entryFilters.ok) return { ok: false, note: entryFilters.error, text: '', hits: [], total: 0 }
  const audience = audienceOfArgs(args)
  const diagOwner = diagnosticWriter(audience)
  const f = cfg?.features ?? getStorePort().config.ALL_FEATURES_ON
  // T-543 收池注锚：查询里带时间词（昨天 / 上周 / 12 月 …）时多压一道日期条件，
  // 只是额外筛选（与显式 from/to、since/until 取交集），不改查询词、不动打分；拿不准的说法不锚。
  let anchorFromTs = entryFilters.fromTs
  let anchorToTs = entryFilters.toTs
  let anchorNote = ''
  let anchor = { matched: false }
  let anchorFallback = false
  if (f.timeAnchorEnabled !== false) {
    const tzName = cfg?.paths?.timeZone || 'Asia/Shanghai'
    const nowMs = Number.isFinite(cfg?.nowMs) ? cfg.nowMs : Date.now()
    const { date: baseDate, time: baseTime } = splitDateTime(nowMs, tzName)
    const hour = Number(String(baseTime).slice(0, 2))
    anchor = resolveTimeAnchor(queryText, { baseDate, hour: Number.isInteger(hour) ? hour : undefined })
    if (anchor.matched) {
      const fromBound = dateBoundToMs(anchor.fromDate, 'from', tzName)
      const toBound = dateBoundToMs(anchor.toDate, 'to', tzName)
      const nextFrom = anchorFromTs === null || anchorFromTs === undefined ? (fromBound.ok ? fromBound.value : null) : Math.max(anchorFromTs, fromBound.ok ? fromBound.value : anchorFromTs)
      const nextTo = anchorToTs === null || anchorToTs === undefined ? (toBound.ok ? toBound.value : null) : Math.min(anchorToTs, toBound.ok ? toBound.value : anchorToTs)
      if (fromBound.ok && toBound.ok && nextFrom !== null && nextTo !== null && nextFrom <= nextTo) {
        anchorFromTs = nextFrom
        anchorToTs = nextTo
        anchorNote = timeAnchorNote(anchor)
      } else {
        // 锚与显式 from/to / since/until 交集为空：锚是启发式的，调用方给的边界优先，不拿锚把查询清空。
        anchor = { matched: false }
      }
    }
  }
  const started = Date.now()

  const offset = Math.max(0, Number(args.offset) || 0)
  const b = cfg?.budget ?? {}
  const limitMax = b.resultLimitMax ?? getStorePort().config.DEFAULTS.budget.resultLimitMax
  const limitDefault = b.resultLimit ?? getStorePort().config.DEFAULTS.budget.resultLimit
  const findClip = b.findClip ?? getStorePort().config.DEFAULTS.budget.findClip
  const limit = resolveLimit(args.limit, limitDefault, limitMax)
  const rel = cfg?.relevance ?? {}
  // T-175：门槛按当前库规模取档（显式写明的项优先）；同一次 find 的门限、放宽、弱带标注用同一组值。
  let libraryEntryCount = 1
  try { libraryEntryCount = readLibraryMeta(db)?.N ?? aggregateLibraryStats(db)?.N ?? 1 } catch { libraryEntryCount = 1 }
  const effRelevance = relevanceForLibrary(rel, libraryEntryCount)
  // 受众可见性：身份档 / 会话墙仍下推到召回 SQL（先滤再分页，省池子）；
  // **scene 整个退出召回条件**（T-137）：原先 scene=group 下推 + entryVisible 两处逐条判定会打架，
  // 现在只在后置裁决里判一次，判掉的条目不再占页配额、不进 total。
  const visibleGuest = audience?.side === SIDE.GUEST
  // 白名单熟人跨群：本人发言 / 被他 @ 的条目放开会话墙，由裁决判豁免；其余外人仍限当前群。
  const wlCross = visibleGuest && audience.tier === TIERS.WHITELIST
  // 条目级裁决：只看池里已带的标签（identity / cwd / 会话 / userId / mentionedUserIds / groupEnvelope），不读正文。
  // T-35：召回已按 identity='heard' 下推（条级），不再要求整帧 scene='group'——混合会话里
  // 群消息那几条对群友可见、主人私聊那几条不可见，靠的就是这条不再看间级标签。
  //
  // 群证据门（T-540，2026-12-23 补齐）：现在 list / find / read / quote / state 都调
  // 同一个 visibilityGate → guestVisible；GE 会话集合含墓碑标记、装载失败则停用 legacy 兜底。
  const isVisible = visibilityGate(db, audience)
  const visible = visibleGuest
    ? (c) => Boolean(c.cwd) && isVisible(c)
    : undefined
  // 会话短号：各动作同口径，唯一命中才回全串，命中不唯一就让调用方补长一点。
  const sessionArg = String(args.session ?? '').trim()
  let sessionId = ''
  if (sessionArg) {
    sessionId = resolveSessionId(db, sessionArg, [], { audience, isVisible })
    if (!sessionId) {
      return { ok: false, note: `会话「${sessionArg}」没有唯一匹配（可能不存在或有多个同前缀），请给更长的短号或全串。`, text: '', hits: 0, total: 0 }
    }
  }
  // 阶段 C：本机已确认的跨会话重复折叠规则。只影响 list/find 出口；规则在入搜前从
  // 账本现读并按当前库成员再验，撤回/改库后下一次查询就回到原样。
  const approvedFoldRules = loadApprovedFoldRules(db, cfg?.paths?.root, cfg?.approvedFoldLoader)
  const searchOpts = {
    limit,
    offset,
    session: sessionId || undefined,
    // scene 不再下推（T-137）：可见性只在 visible 裁决里判一次。
    cwd: wlCross ? undefined : scopeCwd(args),
    cwdPrefixes: wlCross ? [] : scopeArgs(args).prefixes,
    identities: visibleGuest ? ['heard'] : undefined,
    visibleSession: visibleGuest && !wlCross ? audience.sessionId || '' : undefined,
    requireCwd: true,
    visible,
    since: args.since,
    until: args.until,
    sourceKind: entryFilters.kind || undefined,
    fromTs: anchorFromTs ?? undefined,
    toTs: anchorToTs ?? undefined,
    recall: cfg?.recall,
    minScore: effRelevance.minScore,
    satK: rel.satK,
    bm25: rel.bm25,
    fusion: rel.fusion,
    identity: rel.identity,
    demoteLambda: rel.coverageDemoteLambda,
    recallBoostBase: rel.recallBoostBase,
    phraseIdfFloor: rel.phraseIdfFloor,
    tieEps: rel.tieEps,
    relaxFactor: effRelevance.relaxFactor,
    custom: cfg?.custom,
    features: cfg?.features,
    approvedFoldRules,
    // 时间预算（T-539）：超时只跳可选抬权段，不改门槛。0 = 不限时。
    timeBudget: b.findMs ?? getStorePort().config.DEFAULTS.budget.findMs,
  }
  const runSearch = (fromTs, toTs) => search(db, queryText, { ...searchOpts, fromTs, toTs })
  let result = runSearch(anchorFromTs ?? undefined, anchorToTs ?? undefined)
  // T-543 空窗回退：按锚收窄后一条都没命中，就放开这道锚按调用方原边界重查一次，不死锁。
  // 实测基准正例里有 7 条是旧会话原话（「昨晚差不多的位置」这类），按今天去锚会全落空。
  if (anchor.matched && result.total === 0) {
    const plainFrom = entryFilters.fromTs ?? undefined
    const plainTo = entryFilters.toTs ?? undefined
    if (plainFrom !== (anchorFromTs ?? undefined) || plainTo !== (anchorToTs ?? undefined)) {
      const plain = runSearch(plainFrom, plainTo)
      if (plain.total > 0) {
        result = plain
        anchorFallback = true
        anchorNote = timeAnchorFallbackNote(anchor)
      }
    }
  }
  const tAfterSearch = Date.now()
  const degraded = String(result.degraded ?? '')

  // 受众权限双保险（2026-12-23 定为有意保留，不是冗余）：
  // 第一道在 search 内（可见性裁决在折叠 / 分页之前，判掉的条目不占页配额、不进 total）——
  //   注意它只在主人侧以外的场景真正生效：guest 侧才会把 visible 传进 search，主人侧内层不裁。
  // 第二道在这里（出口），防以后新增检索路径忘传 visible，或有人改了内层裁决。
  // 两道必须调同一套判据（entryVisible + 群证据门 guestGroupEvidence）——判据一旦分家，
  // 就会出现"内层放过、外层拒"的矛盾。
  // 已知结构隐患（T-538，2026-12-23 收口）：出口这道在分页之后，只删不补。
  // 正常路径这里必须 0 掉条（内层已在分页前裁完），所以真掉了就是结构不一致：
  // 内层没接 visible、或新增检索路径忘传。此时当场把 total 按掉条数扣回来并留标记，不静默虚高。
  const tPost0 = Date.now()
  const beforeExit = result.hits.length
  result.hits = result.hits.filter((h) => h.cwd && isVisible(h))
  const exitDropped = beforeExit - result.hits.length
  if (exitDropped > 0) {
    result.total = Math.max(0, (Number(result.total) || 0) - exitDropped)
    result.exitDropped = exitDropped
  }
  const tPost = Date.now() - tPost0

  const remaining = budget.remaining('find')
  const detail = args.detail === true || args.detail === 'true'
  const minScore = effRelevance.minScore
  const weakBand = effRelevance.weakBand
  const marginGap = rel.marginGap ?? getStorePort().config.DEFAULTS.relevance.marginGap
  const floor = rel.coverageTagFloor ?? getStorePort().config.DEFAULTS.relevance.coverageTagFloor
  const tMark0 = Date.now()
  const ctxMap = contextFlags(db, result.hits, isVisible)
  const tMark = Date.now() - tMark0
  // F-04：帧级 title 不随可见命中返回给访客（文本与结构化 hits 同清）。
  if (visibleGuest) for (const h of result.hits) h.title = ''
  // T-126 块注记：只查映射表（一条 IN），不读正文、不参与排序。表缺 / 映射缺 = 该行没有注记。
  const noteMap = f.blockNoteEnabled ? blockNotesFor(db, result.hits.map((h) => h.entryId)) : null
  // 命中窗口锚点：本次实词 + 各类扩展词；摘录以它们为中心取前后片段（T-18）。
  const anchorTerms = [
    ...(result.query?.terms ?? []),
    ...(result.query?.expansions ?? []).map((e) => e.term),
  ]
  const lines = []
  let spent = 0
  let truncated = false
  const showRank = result.total > 1
  const tLoop0 = Date.now()
  let tEcho = 0
  for (let idx = 0; idx < result.hits.length; idx++) {
    const h = result.hits[idx]
    if (diagOwner && f.recallBoostEnabled) {
      const e0 = Date.now()
      recordRecall(db, 'entry', h.entryId)
      tEcho += Date.now() - e0
    }
    const head = sanitize(h.textNorm)
    const mark = f.markersEnabled ? lineMark(h, ctxMap.get(h.frameId)) : ''
    const weak = f.evidenceTagEnabled ? weakTag(h, minScore, weakBand) : ''
    const origin = f.evidenceTagEnabled ? originTag(h, floor) : ''
    const scorePrefix = detail ? `[${h.relevance.toFixed(2)}|bm ${h.bm25.toFixed(2)}] ` : ''
    const rankIn = showRank ? ` · #${offset + idx + 1}` : ''
    // 相对日期按该条自身日期注（T-118 ③），与 list 同口径。
    const excerpt = clipAround(head, findClip, anchorTerms)
    const shownExcerpt = f.relativeDateNoteEnabled ? annotateRelativeDates(excerpt, h.date, reldateOptions(h, cfg)) : excerpt
    // 块注记挂在条目 id 之后：只是「这段出自哪一块」的标签，不影响分数与位次（T-126）。
    const note = noteMap?.get(h.entryId)
    // F-04：块主题来自整块摘要，可能跨到不可见条目；guest 只留块号/日期，不留 topic。
    const visibleNote = note ? (visibleGuest ? { blockId: note.blockId, date: note.date } : note) : null
    if (visibleNote) h.block = visibleNote
    const noteText = visibleNote ? ` ${blockNoteSuffix(visibleNote)}` : ''
    const foldTag = approvedFoldSuffix(h) || autoFoldSuffix(h)
    const line = `${scorePrefix}${h.date} [${h.identity ?? '?'}]${mark ? ` ${mark}` : ''} ${shownExcerpt} (${h.entryId}${rankIn})${noteText}${foldTag ? ` · ${foldTag}` : ''}${weak ? ` ${weak}` : ''}${origin ? ` ${origin}` : ''}`
    if (spent + line.length > remaining) { truncated = true; break }
    lines.push(line)
    spent += line.length
    budget.charge('find', line)
  }
  const tLoop = Date.now() - tLoop0

  const tStats0 = Date.now()
  // P0-2：外人侧只回自己的可见规模，全库 / 隔壁条数一律不报。
  const stats = visibleGuest ? guestScopeStats(db, audience, args, cfg?.paths?.timeZone) : scopeStats(db, args, cfg?.paths?.timeZone)
  const tStats = Date.now() - tStats0
  // T-138b 采集可信度分档：只判"本次查询涉及的会话"；判不了 / 未达标一律保守档。
  const trust = collectTrust(db, { sessions: involvedSessions({ audience, sessionId, result }) })
  const shown = lines.length
  const tPack0 = Date.now()
  const rest = result.total - shown
  const cand = result.totalCandidates ?? result.total
  // 三数按需省略：齐平不显「显出」（数行即知）；零命中不显 0/0，只留候选。
  const pool = lines.length === 0
    ? `候选 ${cand}`
    : shown === result.total
      ? `命中 ${result.total}；候选 ${cand}`
      : `显出 ${shown} / 命中 ${result.total}；候选 ${cand}`
  const verdict = hitVerdict(result, marginGap, floor)
  const tail = `${pool}${rest > 0 ? `，余 ${rest}（offset ${offset + shown}）` : ''}${result.relaxed ? '，已放宽' : ''}`
  // T-138 覆盖率硬线：判**前 K 页**里有没有一条过线，不看整批尾部（尾部一条弱命中不该把整批判活）。
  // 只在第一页判（offset=0）：续页看到的是"已经给过一批"的下一段，不重复下"不够"的结论。
  const hardLine = rel.coverageHardLine ?? getStorePort().config.DEFAULTS.relevance.coverageHardLine
  const pageCover = result.hits.reduce((m, h) => Math.max(m, Number(h.cover ?? 1)), 0)
  const firstPage = offset === 0
  const weakBatch = firstPage && hardLine > 0 && result.total > 0 && pageCover < hardLine
  // T-99：已有命中但最高分仍在贴线带 / 放宽轮时，把整批降为"只作线索"；
  // 这不是新门槛：不改 search、不筛 hits、不改 status，仍由调用方自己读结果。
  // 证据标开关关时只隐藏这句话；结构化 hitGrade 仍留给调用方/诊断，不藏事实。
  const grade = findEvidenceGrade(result, { minScore, weakBand, weakBatch })
  const gradeNotice = f.evidenceTagEnabled ? findEvidenceNotice(grade) : ''
  const topPct = Math.round(pageCover * 100)
  // T-97：只在真正零命中时回查词项——弱批次已经召到几条，说「没召到」会自相矛盾。
  const noResult = weakBatch || lines.length === 0
  const probe = lines.length === 0 ? termProbe(db, result.query, { guest: visibleGuest }) : null
  // 弱批不是零命中，不套用「库里没有 / 没召到」这类缺词话术：只保留弱批说明与统计。
  const miss = lines.length === 0 ? missSentence({ scanned: cand, total: stats.count, trust, probe }) : ''
  // 「词在、没召到」不给换词建议（换词也没用，是门槛 / 范围的事）。
  const advice = probe?.kind === 'present' || probe?.kind === 'hidden' ? '' : '换说法或换词。'
  const head = weakBatch
    ? `这批候选最高只对上 ${topPct}%，低于 ${Math.round(hardLine * 100)}% 的硬线，等于没有。（${pool}）`
    : lines.length
      ? `${gradeNotice ? `${gradeNotice}\n` : ''}${verdict}\n${lines.join('\n')}\n（${tail}）`
      : `${miss}${advice}（${pool}）`
  // 无结果 / 全弱时给近邻回声（仅主人侧）：最接近的实体叫法与条数，分清「没有」还是「没搜对词」。
  // 索引缺失 / 慢路时 entities 表不可靠（可能连表都没有），跳过近邻回声，免得把慢路再打崩。
  const nearLine = noResult && audience?.side !== SIDE.GUEST && !degraded
    ? neighborLine(db, queryText, { custom: cfg?.custom, limit: 2 })
    : ''
  const qLine = lines.length > 0 && !weakBatch ? queryLine(result) : ''
  const scopeTail = visibleGuest ? '' : scopeLine(stats)
  // 阶段 5：慢路 / 降级必须可见——出口明说这次走的是慢路，不让用户误把慢结果当满血。
  const slowTail = degraded ? `\n${degradedNote(degraded)}` : ''
  const text = `${head}${anchorNote ? `\n${anchorNote}` : ''}${qLine ? `\n${qLine}` : ''}${nearLine ? `\n${nearLine}。` : ''}${scopeTail ? `\n${scopeTail}` : ''}${slowTail}${truncated ? `\n${TRUNCATED_HINT}` : ''}`
  const tPack = Date.now() - tPack0
  // attach：search 六段之外的动作面开销——后滤 / 上下文标记 / 规模统计 / 近邻回声 / 文本拼装；观测记账不计入。
  const tAttach = Date.now() - tAfterSearch
  if (diagOwner && f.usageLogEnabled) {
    recordFindSample(db, {
      query: queryText,
      hits: result.hits,
      total: result.total,
      totalCandidates: result.totalCandidates,
      latencyMs: Date.now() - started,
      exportTerms: f.usageExportEnabled,
      scopeKey: usageScopeKeyFor(audience),
    })
  }
  return {
    ok: true, status: weakBatch ? ACTION_STATUS.EMPTY : ((result.hits.length > 0 || result.total > 0) ? ACTION_STATUS.HIT : ACTION_STATUS.EMPTY),
    text, hits: result.hits, total: result.total, relaxed: result.relaxed,
    hitGrade: grade.grade, hitGradeReasons: grade.reasons,
    totalCandidates: result.totalCandidates, topScore: result.topScore, tailScore: result.tailScore,
    // 出口兜底真掉了条才出现（T-538）：正常路径恒 undefined，出现即结构不一致，别再静默。
    exitDropped: result.exitDropped,
    ...(anchor.matched ? { timeAnchor: { phrases: anchor.phrases, fromDate: anchor.fromDate, toDate: anchor.toDate, fallback: anchorFallback } } : {}),
    ...(degraded ? { degraded, cost: result.cost } : {}),
    timings: {
      ...result.timings, attach: tAttach,
      attachPost: tPost, attachMark: tMark, attachEcho: tEcho, attachLoop: tLoop,
      attachStats: tStats, attachPack: tPack, attachShown: shown,
    },
  }
}
