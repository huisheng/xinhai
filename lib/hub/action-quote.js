/**
 * action-quote.js —— quote（原话精确入口）动作，由 actions.js 按动作面拆出。
 *
 * 规则、输出与依赖门均未改：只读快照/可见性筛选仍由 access-gate、filters 与 text/quote 负责；
 * 本模块不含候选召回与打分，也不写数据库。actions.js 保留分发和原返回口径。
 */

import { clip } from './scan/excerpt.js'
import { getStorePort } from './store-port.js'
import { prepareFragment, matchLevel, QUOTE_LEVEL_SAY } from './text/quote.js'
import { parseEntryFilters, applyEntryFilters } from './filters.js'
import { SIDE } from './audience.js'
import { committedOnly, GUEST_GROUP_EVIDENCE_SQL, visibilityGate, audienceOfArgs, gateBlock, resolveSessionId } from './access-gate.js'
import { resolveLimit, pushDateConds, cwdLabel, scopeArgs, scopeCwd, scopeClause } from './action-params.js'

/**
 * quote —— 原话精确入口（缺口二 V1，2026-12-24）。
 *
 * 与 find 是两种语义，所以是独立动作而不是 find 的开关：find 按相关性给一堆，可排序可截断；
 * 这条按原话给那一条，命中就是命中、零命中就是零，没有分数也不重排。
 *
 * 三级比、三级报（归一实现在 hub/text/quote.js，两侧跑同一套）：
 *   一 逐字命中 / 二 空白不同、文字一致 / 三 标点或字形不同、文字一致。没有第四级。
 * 命中条数超过 K 时不给级别，只报"这几个字在 N 条里都有"，把判断权交回去——
 * 闸门不是第五级，它不参与比字，只在命中之后决定怎么说。
 *
 * 三条硬约束（顺序有意）：
 *   1. **先收窄再取列**：tombstone / committed / 目录 / 日期 / 外人侧身份 / 群证据全在 SQL 的 WHERE 里，
 *      只 SELECT 该看的行，再进 JS 归一比对。不把全表 text 拉进内存再过滤——那样上限是库体积而不是命中数。
 *   2. **受众门两道**：SQL 下推 + 出口 entryVisible，判据与 find 同一套（含群证据常量）。
 *   3. **零命中就报零命中**，不做"差不多就给你"。
 *
 * 扫的是 entries.text（原话），不是 textNorm（归一串——路径和引用块在那里已经变成占位符了）。
 */
const QUOTE_FRAGMENT_MAX = 200

/** 出口单行化：把换行 / 连续空白压成一个空格。只改排版，不动文字。 */
function oneLine(text) {
  return String(text ?? '').replace(/\s+/g, ' ').trim()
}

function quote(db, args, budget, cfg) {
  const fragment = String(args.query ?? args.fragment ?? '').trim()
  if (!fragment) return { ok: false, note: 'quote 需要 query（要查的原话片段）。', text: '' }
  if (fragment.length > QUOTE_FRAGMENT_MAX) {
    return { ok: false, note: `片段 ${fragment.length} 字，超过原话查上限 ${QUOTE_FRAGMENT_MAX} 字；整段找回请用 find。`, text: '' }
  }
  const block = gateBlock(args)
  if (block) return { ok: false, note: block, text: '' }
  const entryFilters = parseEntryFilters(args, cfg?.paths?.timeZone)
  if (!entryFilters.ok) return { ok: false, note: entryFilters.error, text: '', hits: [], total: 0 }
  const audience = audienceOfArgs(args)
  const visibleGuest = audience?.side === SIDE.GUEST
  const isVisible = visibilityGate(db, audience)
  const started = Date.now()

  const b = cfg?.budget ?? {}
  const rel = cfg?.relevance ?? {}
  const limit = resolveLimit(args.limit, b.resultLimit ?? getStorePort().config.DEFAULTS.budget.resultLimit, b.resultLimitMax ?? getStorePort().config.DEFAULTS.budget.resultLimitMax)
  const gateK = Math.max(1, Number(rel.quoteHitGate ?? getStorePort().config.DEFAULTS.relevance.quoteHitGate) || 1)
  const bodyClip = Number(b.quoteClip) || Number(b.readClip) || getStorePort().config.DEFAULTS.budget.readClip

  const frag = prepareFragment(fragment)

  // ① 收窄：能下推的条件全在 SQL 里。
  const where = [
    'e.tombstone = 0',
    `e.textNorm IS NOT NULL AND e.textNorm != ''`,
    committedOnly,
  ]
  const params = []
  const scope = scopeClause(args)
  if (scope.clause) {
    where.push(scope.clause)
    params.push(...scope.params)
  }
  pushDateConds(where, params, args)
  applyEntryFilters(where, params, entryFilters, 'e')
  if (visibleGuest) {
    // 身份矩阵外人侧只有 heard；其余档（owner / model / auto / plugin / external / unknown）一律不取。
    where.push(`e.identity = 'heard'`)
    // 群证据门与 find 同一条常量：条级标记，或整间老数据按 f.scene='group' 兜底。
    where.push(`(${GUEST_GROUP_EVIDENCE_SQL})`)
  }
  const sessionArg = String(args.session ?? '').trim()
  if (sessionArg) {
    const sid = resolveSessionId(db, sessionArg, [], { audience, isVisible })
    if (!sid) {
      return { ok: false, note: `会话「${sessionArg}」没有唯一匹配（可能不存在或有多个同前缀），请给更长的短号或全串。`, text: '', hits: [], total: 0 }
    }
    where.push('e.sessionId = ?')
    params.push(sid)
  }

  // 取列只取判定与出口要用的（实测 1.66 万条：全列 116ms → 裁剪后 94ms，省 19%）。
  // 外人侧 `entryVisible` 还要 userId / mentionedUserIds / sessionId（黑名单、白名单豁免、跨群墙），主人侧不用；
  // seq / speaker / tags / cwd 全流程不读，一律不取。JOIN frames 留着——committed 判定要走 f.batchId。
  const cols = visibleGuest
    ? `e.entryId, e.sessionId, e.frameId, e.text, e.ts, e.date, e.role, e.identity, e.userId, e.mentionedUserIds,
       e.tombstone, CASE WHEN json_valid(e.tags) THEN json_extract(e.tags, '$.groupEnvelope') END AS groupEnvelope, f.scene`
    : 'e.entryId, e.frameId, e.text, e.ts, e.date, e.role, e.identity'
  const sql = `SELECT ${cols}
                 FROM entries e JOIN frames f ON f.frameId = e.frameId
                WHERE ${where.join(' AND ')}`

  // ② 逐行比。全量记下命中（F-11：先截断再按时间排会漏最新），排完再取前 keepMax。
  const keepMax = Math.max(gateK, limit)
  const allMatched = []
  let matched = 0
  let scanned = 0
  let hidden = 0
  try {
    for (const row of db.prepare(sql).iterate(...params)) {
      // 第二道受众门：SQL 已下推身份与群证据，这里补会话墙 / 黑名单 / 白名单豁免与统一群证据门。
      if (!isVisible(row)) { hidden += 1; continue }
      // F-03：scanned 只数真正过了受众门的行，别把 JS 侧挡下的也算给访客。
      scanned += 1
      const level = matchLevel(row.text, frag)
      if (!level) continue
      matched += 1
      allMatched.push({ row, level })
    }
  } catch (error) {
    return { ok: false, note: `原话查失败：${String(error?.message ?? error).slice(0, 120)}`, text: '' }
  }
  const tScan = Date.now() - started

  // 时间倒序：原话入口按"最近说过"排，不按分数（它没有分数）。
  allMatched.sort((a, b2) => (Number(b2.row.ts) || 0) - (Number(a.row.ts) || 0))
  const kept = allMatched.slice(0, keepMax)
  const gated = matched > gateK

  // 出口范围尾注：说清查的是哪一块，别让人误以为翻了全库。
  const scopeBits = []
  if (sessionArg) scopeBits.push(`会话 ${sessionArg}`)
  else if (scopeArgs(args).all) scopeBits.push('全部工作区')
  else if (scopeCwd(args)) scopeBits.push(cwdLabel(scopeCwd(args)))
  if (args.since || args.until) scopeBits.push(`${args.since || '最早'}~${args.until || '最新'}`)
  if (entryFilters.kind) scopeBits.push(`kind=${entryFilters.kind}`)
  if (entryFilters.fromTs !== null || entryFilters.toTs !== null) scopeBits.push(`${args.from ?? '最早'}~${args.to ?? '最新'}`)
  const scopeText = scopeBits.length ? scopeBits.join(' · ') : '全部目录'

  // 展示：未过闸按级别从窄到宽分组；过闸已不报级别，按时间取最新 limit 条（F-11）。
  const shown = []
  if (gated) {
    shown.push(...kept.slice(0, limit))
  } else {
    for (const lv of [1, 2, 3]) {
      for (const it of kept) {
        if (it.level !== lv) continue
        if (shown.length >= limit) break
        shown.push(it)
      }
      if (shown.length >= limit) break
    }
  }

  // 同轮邻居：一次批量取，供"前后各一条"；不为了上下文再逐条查库。
  const frameIds = [...new Set(shown.map((x) => x.row.frameId).filter(Boolean))]
  const byFrame = new Map()
  if (frameIds.length > 0) {
    try {
      const rows = db
        .prepare(
          `SELECT e.frameId, e.entryId, e.seq, e.identity, e.text,
                  e.sessionId, e.userId, e.mentionedUserIds, e.tombstone,
                  CASE WHEN json_valid(e.tags) THEN json_extract(e.tags, '$.groupEnvelope') END AS groupEnvelope, f.scene
             FROM entries e JOIN frames f ON f.frameId = e.frameId
            WHERE e.frameId IN (${frameIds.map(() => '?').join(',')}) AND e.tombstone = 0
            ORDER BY e.seq ASC`,
        )
        .all(...frameIds)
      for (const r of rows) {
        const list = byFrame.get(r.frameId) ?? []
        list.push(r)
        byFrame.set(r.frameId, list)
      }
    } catch { /* 取不到邻居就当没有上下文，不影响命中本身 */ }
  }
  const aroundOf = (row) => {
    const list = (byFrame.get(row.frameId) ?? []).filter((r) => isVisible(r))
    const i = list.findIndex((r) => r.entryId === row.entryId)
    if (i < 0) return ''
    const bits = []
    if (i > 0) bits.push(`前「${oneLine(clip(list[i - 1].text, 28))}」`)
    if (i < list.length - 1) bits.push(`后「${oneLine(clip(list[i + 1].text, 28))}」`)
    return bits.length > 0 ? `　　↳ 同轮 ${bits.join(' · ')}` : ''
  }

  const remaining = budget.remaining('quote')
  const lines = []
  let spent = 0
  let truncated = false
  const push = (line) => {
    if (spent + line.length > remaining) { truncated = true; return false }
    lines.push(line)
    spent += line.length
    budget.charge('quote', line)
    return true
  }

  const costText = `${scanned} 条 · ${scopeText} · ${Date.now() - started}ms`
  if (matched === 0) {
    return {
      ok: true,
      text: visibleGuest
        ? `原话查：当前可见范围内没找到「${clip(fragment, 60)}」。（${costText}）`
        : `原话查：库里没有「${clip(fragment, 60)}」。（${costText}）`,
      hits: [],
      total: 0,
      matched: 0,
      gated: false,
      cost: { scanned, matched: 0, ms: Date.now() - started, path: 'table' },
    }
  }

  if (gated) {
    // 闸门：给了太多条就不判级别，只报包含关系，附前 limit 条供人自己看。
    // 每条压成一行、只截 60 字：这一档是"让你认出是哪条"，不是给你读全文——贴 200 字×10 条会刷屏。
    push(`「${clip(fragment, 60)}」在 ${matched} 条里都有，超过判定闸 ${gateK} 条，不判是不是原话：`)
    for (const it of shown) {
      const id = it.row.identity ?? it.row.role ?? '?'
      push(`  ▶ ${it.row.date} [${id}] ${oneLine(clip(it.row.text, Math.min(bodyClip, 60)))} (${it.row.entryId})`)
    }
    if (matched > shown.length) push(`（还有 ${matched - shown.length} 条没列）`)
    push(`（要筛到具体那条：给更长的片段，或配 session / since / until。${costText}）`)
    return {
      ok: true,
      text: lines.join('\n'),
      hits: shown.map((x) => x.row),
      total: matched,
      matched,
      gated: true,
      cost: { scanned, matched, ms: Date.now() - started, path: 'table' },
    }
  }

  // 未超闸：按级别分组，每级一句自己的说法。
  const counts = { 1: 0, 2: 0, 3: 0 }
  for (const it of kept) counts[it.level] += 1
  const headBits = []
  for (const lv of [1, 2, 3]) if (counts[lv] > 0) headBits.push(`${QUOTE_LEVEL_SAY[lv]} ${counts[lv]} 条`)
  push(`命中 ${matched} 条：${headBits.join('；')}`)
  for (const lv of [1, 2, 3]) {
    const group = shown.filter((it) => it.level === lv)
    if (group.length === 0) continue
    push(`［${QUOTE_LEVEL_SAY[lv]}］`)
    for (const it of group) {
      const id = it.row.identity ?? it.row.role ?? '?'
      // 单行化：原话里常带换行，一行一条才好数；正文本身一个字不删，只把空白压成一个空格。
      if (!push(`  ▶ ${it.row.date} [${id}] ${oneLine(clip(it.row.text, bodyClip))} (${it.row.entryId})`)) break
      const around = aroundOf(it.row)
      if (around) push(around)
    }
  }
  if (matched > shown.length) push(`（还有 ${matched - shown.length} 条没列）`)
  push(`（${costText}）`)

  return {
    ok: true,
    text: lines.join('\n'),
    hits: shown.map((x) => x.row),
    total: matched,
    matched,
    gated: false,
    levels: counts,
    truncated,
    cost: { scanned, matched, ms: Date.now() - started, path: 'table', scan: tScan, ...(visibleGuest ? {} : { hidden }) },
  }
}
export { quote }
