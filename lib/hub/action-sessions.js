/**
 * action-sessions.js —— sessions：按最近活动排列的可见会话目录。
 * 从 actions.js 原样拆出；可见性、聚合与预算口径不变。
 */

import { SIDE } from './audience.js'
import { sanitize, clip } from './scan/excerpt.js'
import { getStorePort } from './store-port.js'
import { resolveLimit, cwdLabel, scopeClause } from './action-params.js'
import { committedOnly, GUEST_GROUP_EVIDENCE_SQL, visibilityGate, audienceOfArgs, gateBlock } from './access-gate.js'
import { scopeStats, guestScopeStats, scopeLine } from './action-scope.js'
import { TRUNCATED_HINT } from './evidence-format.js'

/**
 * sessions：会话清单——不知道 sessionId 时先从这里挑，再 list 按会话翻。
 * 只列「有话可翻」的会话（有正文、未墓碑、批次已提交），按最近活动排。
 * 纯目录视图：不打分、不参与检索，条目原文仍要 list / read 去取。
 */
function sessions(db, args, budget, cfg = {}) {
  const block = gateBlock(args)
  if (block) return { ok: false, note: block, text: '' }
  const audience = audienceOfArgs(args)
  const guest = audience?.side === SIDE.GUEST
  const isVisible = visibilityGate(db, audience)
  const where = ['e.tombstone = 0', "e.textNorm != ''", committedOnly]
  const params = []
  // 外人侧群墙：只列当前这个群。原来只按 scene='group' 过滤，等于把别的群也报出来
  // （会话目录会暴露"别处还有一个群在聊"），连开头一句都带出来。
  if (audience?.side === SIDE.GUEST) {
    if (!audience.sessionId) {
      return { ok: true, text: '这一圈没有对你可见的会话。', hits: 0, total: 0 }
    }
    where.push(GUEST_GROUP_EVIDENCE_SQL)
    where.push('e.sessionId = ?')
    params.push(audience.sessionId)
    // P0-2：条数也只数你听得见的（原先行里 2541 条里 1643 条是 model 条目）。
    where.push("e.identity = 'heard'")
  }
  const scoped = scopeClause(args)
  if (scoped.clause) {
    where.push(scoped.clause)
    params.push(...scoped.params)
  }

  // F-02：汇总与首句必须来自同一批过 isVisible 的行（不能再用 SQL 聚合绕开黑名单）。
  const candidates = db
    .prepare(
      `SELECT e.sessionId, e.frameId, e.date, e.ts, e.identity,
              e.userId, e.mentionedUserIds, e.textNorm, f.scene, f.cwd,
              CASE WHEN json_valid(e.tags) THEN json_extract(e.tags, '$.groupEnvelope') END AS groupEnvelope
         FROM entries e
         JOIN frames f ON f.frameId = e.frameId
         WHERE ${where.join(' AND ')}
         ORDER BY e.ts ASC, e.seq ASC`,
    )
    .all(...params)
  const visibleRows = candidates.filter((r) => isVisible(r) && (!guest || r.cwd))
  const grouped = new Map()
  for (const r of visibleRows) {
    let g = grouped.get(r.sessionId)
    if (!g) {
      g = { sid: r.sessionId, n: 0, frameIds: new Set(), firstDate: r.date, lastDate: r.date, lastTs: 0, cwd: r.cwd, head: r }
      grouped.set(r.sessionId, g)
    }
    g.n += 1
    g.frameIds.add(r.frameId)
    if (r.date != null && (g.firstDate == null || r.date < g.firstDate)) g.firstDate = r.date
    if (r.date != null && (g.lastDate == null || r.date > g.lastDate)) g.lastDate = r.date
    g.lastTs = Math.max(g.lastTs, Number(r.ts) || 0)
    if (g.cwd == null || (r.cwd != null && String(r.cwd) > String(g.cwd))) g.cwd = r.cwd
  }
  const rows = [...grouped.values()]
    .map((g) => ({ ...g, frames: g.frameIds.size }))
    .sort((a, b2) => b2.lastTs - a.lastTs)

  const b = cfg?.budget ?? {}
  const limitMax = b.resultLimitMax ?? getStorePort().config.DEFAULTS.budget.resultLimitMax
  const listClip = b.listClip ?? getStorePort().config.DEFAULTS.budget.listClip
  const limit = resolveLimit(args.limit, 12, limitMax)
  const offset = Math.max(0, Number(args.offset) || 0)
  const page = rows.slice(offset, offset + limit)
  const remaining = budget.remaining('list')

  const lines = []
  let spent = 0
  let truncated = false
  for (const r of page) {
    const short = String(r.sid).slice(0, 14)
    const span = r.firstDate === r.lastDate ? r.firstDate : `${String(r.firstDate).slice(5)}→${String(r.lastDate).slice(5)}`
    // 开头一句压成单行：摘要行不能被正文里的换行撕开。
    // 首句同样取过滤后的最早可见行；隐藏行既不能计数，也不能当摘要。
    const head = sanitize(r.head?.textNorm ?? '').replace(/\s+/g, ' ')
    // R4-18：访客的行不露工作区目录（群名/路径末两段）；主人侧仍带 cwdLabel。
    const cwdPart = guest ? '' : ` · ${cwdLabel(r.cwd)}`
    const line = `${short} ${span} ${r.n}条/${r.frames}轮${cwdPart} · ${clip(head, listClip)}`
    if (spent + line.length > remaining) { truncated = true; break }
    lines.push(line)
    spent += line.length
    budget.charge('list', line)
  }

  // R4-18：访客空页（全隐藏 / 真空库 / offset 越界 / 预算不足）统一一句空态，
  // 不再附「共 N 个会话」或主人侧目录提示。total 仍是可见会话数，hits 是这一页行数。
  if (guest && lines.length === 0) {
    return { ok: true, text: '这一圈没有对你可见的会话。', hits: 0, total: rows.length }
  }

  const stats = guest ? guestScopeStats(db, audience, args, cfg?.paths?.timeZone) : scopeStats(db, args, cfg?.paths?.timeZone)
  const scopePart = guest ? '' : scopeLine(stats)
  const rangePart = rows.length
    ? `共 ${rows.length} 个会话${rows.length > page.length + offset ? `，这次给第 ${offset + 1}–${offset + lines.length} 个` : ''}；翻某个从头看：action=list session=<前面的短号> order=asc`
    : ''
  const body = lines.length
    ? lines.join('\n')
    : guest
      ? '这一圈没有对你可见的会话。'
      : '还没有可翻的会话：库里没有正文条目（要么还没采集，要么都在别的目录）。'
  const tail = [rangePart, scopePart].filter(Boolean).join('\n')
  const text = `${body}${tail ? `\n${tail}` : ''}${truncated ? `\n${TRUNCATED_HINT}` : ''}`
  return { ok: true, text, hits: page.length, total: rows.length }
}

export { sessions }
