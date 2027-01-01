/**
 * action-list.js —— list：按日期分组的目录视图。
 * 从 actions.js 原样拆出；可见性门、折叠与预算口径不变。
 */

import { SIDE } from './audience.js'
import { getStorePort } from './store-port.js'
import { sanitize, clip } from './scan/excerpt.js'
import { annotateRelativeDates } from './text/reldate.js'
import { collapseClusters, autoFoldSuffix } from './scan/cluster.js'
import { applyApprovedFolds, approvedFoldSuffix, loadApprovedFoldRules } from './scan/approved-fold.js'
import { parseEntryFilters, applyEntryFilters } from './filters.js'
import { resolveLimit, pushDateConds, scopeClause } from './action-params.js'
import { committedOnly, GUEST_GROUP_EVIDENCE_SQL, visibilityGate, audienceOfArgs, gateBlock, sessionPrefix, contextFlags } from './access-gate.js'
import { scopeStats, guestScopeStats, scopeLine } from './action-scope.js'
import { TRUNCATED_HINT, reldateOptions, lineMark } from './evidence-format.js'

/** list：按日期分组的目录块。 */
function list(db, args, budget, cfg = {}) {
  const block = gateBlock(args)
  if (block) return { ok: false, note: block, text: '' }
  const audience = audienceOfArgs(args)
  const isVisible = visibilityGate(db, audience)
  const guest = audience?.side === SIDE.GUEST
  const f = cfg.features ?? getStorePort().config.ALL_FEATURES_ON
  const entryFilters = parseEntryFilters(args, cfg?.paths?.timeZone)
  if (!entryFilters.ok) return { ok: false, note: entryFilters.error, text: '' }
  const where = ['e.tombstone = 0', "e.textNorm != ''", committedOnly]
  const params = []
  // 会话定位：全串或短号前缀都认（不知道完整 id 也能翻）。
  if (args.session) {
    const sid = sessionPrefix(args.session)
    if (sid) {
      where.push('e.sessionId LIKE ?')
      params.push(`${sid}%`)
    }
  }
  // 外人侧群体裁（T-35）：按条目群证据给，不再整间按 scene 一刀切。
  if (audience?.side === SIDE.GUEST) where.push(GUEST_GROUP_EVIDENCE_SQL)
  const findScope = scopeClause(args)
  if (findScope.clause) {
    where.push(findScope.clause)
    params.push(...findScope.params)
  }
  pushDateConds(where, params, args)
  applyEntryFilters(where, params, entryFilters, 'e')

  // 翻会话要「从头看」，list 默认仍按最新在前；order=asc 改时间正序（整段连排，不参与打分）。
  const asc = String(args.order ?? '').trim().toLowerCase() === 'asc'
  const dir = asc ? 'ASC' : 'DESC'

  const rows = db
    .prepare(
      `SELECT e.entryId, e.sessionId, e.frameId, e.date, e.ts, e.identity, e.sourceKind,
              e.userId, e.mentionedUserIds,
              CASE WHEN json_valid(e.tags) THEN json_extract(e.tags, '$.groupEnvelope') END AS groupEnvelope,
              e.textNorm, e.hasThinking, e.clusterId, f.title, f.scene, f.cwd
         FROM entries e
         JOIN frames f ON f.frameId = e.frameId
         WHERE ${where.join(' AND ')}
         ORDER BY e.date ${dir}, e.ts ${dir}`,
    )
    .all(...params)

  // 受众门：外人侧仅当前群 heard；未归类（cwd 空）日常检索隐藏，仅主人侧 admin 动作列出。
  const visible = rows.filter((r) => r.cwd && isVisible(r))

  // 同簇折叠：同一件事的完全重复条目只显最新一条（clusterSize 记结果集内同簇条数）。clusterEnabled 关则不做同簇折叠。
  const baseReps = f.clusterEnabled ? collapseClusters(visible) : visible
  // 阶段 C：只对主人逐组确认过、且当前仍满足条件的跨会话完全重复再折一层。
  // 账本坏/缺/成员变了由 loader fail-closed 返回空，于是这里原样返回 baseReps。
  const approvedFoldRules = loadApprovedFoldRules(db, cfg?.paths?.root, cfg?.approvedFoldLoader)
  const reps = applyApprovedFolds(baseReps, approvedFoldRules)
  const ctxMap = contextFlags(db, reps, isVisible)
  const offset = Math.max(0, Number(args.offset) || 0)
  const b = cfg?.budget ?? {}
  const limitMax = b.resultLimitMax ?? getStorePort().config.DEFAULTS.budget.resultLimitMax
  const limitDefault = b.resultLimit ?? getStorePort().config.DEFAULTS.budget.resultLimit
  const listClip = b.listClip ?? getStorePort().config.DEFAULTS.budget.listClip
  const limit = resolveLimit(args.limit, limitDefault, limitMax)
  const remaining = budget.remaining('list')

  const lines = []
  let spent = 0
  let shown = 0
  let seen = 0
  let truncated = false
  for (const r of reps) {
    if (seen++ < offset) continue
    if (shown >= limit) break
    const head = sanitize(r.textNorm)
    // F-04：f.title 是会话级标题，可能来自未授权内容；guests 只从本行自己的可见正文出题。
    const topic = guest ? '' : sanitize(r.title || r.textNorm).slice(0, 24)
    const tag = r.scene === 'group' ? '群' : r.scene === 'private' ? '私' : ''
    const tagMark = tag ? `[${tag}]` : ''
    const mark = f.markersEnabled ? lineMark(r, ctxMap.get(r.frameId)) : ''
    // 相对日期按该条自己的日期注（T-118 ③）：翻旧账时「昨天」才有落点。
    const clipText = clip(head, listClip)
    const excerpt = f.relativeDateNoteEnabled ? annotateRelativeDates(clipText, r.date, reldateOptions(r, cfg)) : clipText
    const foldTag = approvedFoldSuffix(r) || autoFoldSuffix(r)
    const line = `${r.date} ${tagMark}[${r.identity ?? '?'}]${mark ? ` ${mark}` : ''} ${excerpt}${topic ? ` · ${topic}` : ''} (${r.entryId})${foldTag ? ` · ${foldTag}` : ''}`
    if (spent + line.length > remaining) { truncated = true; break }
    lines.push(line)
    spent += line.length
    budget.charge('list', line)
    shown++
  }

  // 外人侧一律走 guest 口径：全库条数、隔壁条数、壳条数都是「别处还有多少东西」，
  // 只有被门拦住时才不报是不够的——正常翻页时同样会带出规模（复核 0.5.22 指出）。
  const stats = guest ? guestScopeStats(db, audience, args, cfg?.paths?.timeZone) : scopeStats(db, args, cfg?.paths?.timeZone)
  // 空态按当前可见集合判空（R-12）：全隐藏与真空库给同一句话，不借 rows 的数量暗示存在性。
  // R4-18：访客翻页越界（visible 有但这一页没行）也走同一句，不再拿「心海目录为空」的库级文案。
  const head = lines.length
    ? lines.join('\n')
    : guest
      ? '这一圈没有对你可见的记忆。'
      : '心海目录为空：还没有归档进来的旧记忆。'
  const scopePart = guest ? '' : scopeLine(stats)
  const text = `${head}${scopePart ? `\n${scopePart}` : ''}${truncated ? `\n${TRUNCATED_HINT}` : ''}`
  return { ok: true, text, hits: reps.length, total: reps.length }
}

export { list }
