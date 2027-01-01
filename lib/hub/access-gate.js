/**
 * actions 共用的访问与可见性门：条目/会话认短号、群证据、受众入口与上下文相邻轮。
 *
 * 只承载判据与查询辅助，不执行动作、不读写业务状态。actions.js 保有原导出名，
 * 调用方无需改 import。
 */

import { entryVisible, gateAudience, SIDE } from './audience.js'

export const committedOnly = `f.batchId IN (SELECT batchId FROM ingest_batches WHERE status='committed')`

export const GUEST_GROUP_EVIDENCE_SQL = `(
  json_extract(e.tags, '$.groupEnvelope') = 1
  OR (f.scene = 'group' AND NOT EXISTS (
        SELECT 1 FROM entries g
         WHERE g.sessionId = e.sessionId
           AND json_extract(g.tags, '$.groupEnvelope') = 1))
)`

/**
 * 群证据门的唯一 JS 判据（与 GUEST_GROUP_EVIDENCE_SQL 逐句对齐）：
 * - 条自身带 groupEnvelope → 放行；
 * - 否则只有 legacy 群会话 scene=group 且该会话从未出现过 GE 标记才放行；
 * - groupEnvelopeSessions 传 null 表示“无法确认该会话有没有 GE”（装载失败），此时
 *   不走 legacy 兜底（fail-closed）；逐条明确带 GE 的行仍可见。
 * 会话集合必须包含墓碑条上的 GE 标记：墓碑不作可见证据，但它的标记仍阻止整间回退。
 */
export function guestGroupEvidence(row, groupEnvelopeSessions = null) {
  if (Number(row?.groupEnvelope) === 1) return true
  if (row?.scene !== 'group') return false
  return groupEnvelopeSessions instanceof Set && !groupEnvelopeSessions.has(String(row?.sessionId ?? ''))
}

/**
 * 外人侧唯一组合可见判据：entryVisible（身份 / 名单 / 会话墙）+ 群证据门。
 * 主人侧与无 audience 直调等价于原来的 entryVisible；外人侧另外永不放行 tombstone 行。
 */
export function guestVisible(row, audience, groupEnvelopeSessions = null) {
  if (!entryVisible(row, audience)) return false
  if (audience?.side !== SIDE.GUEST) return true
  if (Number(row?.tombstone ?? 0) !== 0) return false
  return guestGroupEvidence(row, groupEnvelopeSessions)
}

/** 每个动作建一个 gate；第一个 guest 行到来时才装载会话集合（只读一次），失败按 null 收紧。 */
export function visibilityGate(db, audience) {
  const guest = audience?.side === SIDE.GUEST
  let loaded = false
  let groupEnvelopeSessions = null
  return (row) => {
    if (!guest) return guestVisible(row, audience)
    if (!loaded) {
      loaded = true
      try {
        const rows = db
          .prepare(`SELECT DISTINCT sessionId AS sid FROM entries WHERE json_extract(tags,'$.groupEnvelope') = 1`)
          .all()
        groupEnvelopeSessions = new Set(rows.map((r) => String(r.sid ?? '')))
      } catch {
        groupEnvelopeSessions = null
      }
    }
    return guestVisible(row, audience, groupEnvelopeSessions)
  }
}

/** 受众上下文：适配层解析后经 args.__audience 传入；直调 / 测试未传则 null（主人侧兼容）。 */
export function audienceOfArgs(args) {
  const a = args?.__audience
  return a && typeof a === 'object' ? a : null
}

/**
 * R4-16：诊断账（recall 抬权 / usage 样本 / read 排名）只在主人侧写。
 * 显式打开 recallBoostEnabled / usageLogEnabled 也一样：访客侧只读，不留下
 * 任何可被主人随后读到的调用痕迹。无 audience 直调仍按旧兼容视作主人侧。
 */
export function diagnosticWriter(audience) {
  return !audience || audience.side === SIDE.OWNER
}

/** 调用通道：tool=本体 MCP 工具面；panel=本机面板；cli=命令行；direct=内核直调 / 测试。 */
export const CHANNELS = { TOOL: 'tool', PANEL: 'panel', CLI: 'cli', DIRECT: 'direct' }

/** 管理动作：归属 / 冷存清理 / 诊断标定等写改删类；撤出本体工具面，只走面板 / CLI / 主人通道。 */
export const MANAGEMENT_ACTIONS = new Set(['orphans', 'reassign', 'gc', 'diag', 'usage-report', 'delete-entry', 'review-queue', 'review-done'])

/** 解析调用通道；未传或非法值回退 direct（内核直调 / 测试兼容放行）。 */
export function channelOfArgs(args) {
  const c = String(args?.__channel ?? '').trim().toLowerCase()
  return Object.values(CHANNELS).includes(c) ? c : CHANNELS.DIRECT
}

/** 前置门：跨区 / 缺目录按侧别拒绝；放行返回 null。 */
export function gateBlock(args) {
  const audience = audienceOfArgs(args)
  const all = args?.allWorkspaces === true || args?.allWorkspaces === 'true'
  return gateAudience(audience, { allWorkspaces: all, cwd: args?.cwd })
}

/** 会话定位归一：认全串也认短号前缀；只留 id 合法字符，避免 % / _ 被当通配符。 */
export function sessionPrefix(raw) {
  return String(raw ?? '').trim().replace(/[^A-Za-z0-9-]/g, '')
}

/**
 * 短号 → 全串：只在唯一命中时回全串，命中多份回空让调用方提示消歧。
 * 用于所有按会话定位的动作（read / state / find / gc / reassign）；
 * extra 传库外已知的会话 id（比如冷存目录名），让只存在于冷存的会话也能认短号。
 */
export function resolveSessionId(db, raw, extra = [], opts = null) {
  const sid = sessionPrefix(raw)
  if (!sid) return ''
  const ids = new Set()
  try {
    for (const r of db.prepare('SELECT DISTINCT sessionId FROM frames').all()) ids.add(r.sessionId)
    for (const r of db.prepare('SELECT DISTINCT sessionId FROM entries').all()) ids.add(r.sessionId)
  } catch { /* 空库 / 单表缺失时退到 extra */ }
  for (const id of extra) if (id) ids.add(id)
  let hits = [...ids].filter((id) => String(id).startsWith(sid))
  // R4-17：访客只在「当前受众可见的条目」里认短号。只按库里有没有这个前缀 /
  // 整间会话存不存在来消歧，会把隐藏会话的存在性从「多前缀」提示里漏出去。
  if (opts?.audience?.side === SIDE.GUEST) {
    const isVisible = opts.isVisible
    hits = hits.filter((id) => sessionHasVisibleEntry(db, id, isVisible))
  }
  return hits.length === 1 ? hits[0] : ''
}

/** R4-17：某会话在当前受众下有没有至少一条可见条目（与 find/quote/read/state 用同一个 isVisible）。 */
function sessionHasVisibleEntry(db, sessionId, isVisible) {
  if (!sessionId || typeof isVisible !== 'function') return false
  try {
    const rows = db
      .prepare(
        `SELECT e.entryId, e.sessionId, e.frameId, e.date, e.ts, e.identity, e.sourceKind,
                e.userId, e.mentionedUserIds, e.tombstone, e.textNorm,
                CASE WHEN json_valid(e.tags) THEN json_extract(e.tags, '$.groupEnvelope') END AS groupEnvelope,
                f.scene, f.cwd
           FROM entries e JOIN frames f ON f.frameId = e.frameId
          WHERE e.sessionId = ? AND e.tombstone = 0 AND e.textNorm != '' AND ${committedOnly}`,
      )
      .all(String(sessionId))
    return rows.some((r) => Boolean(r.cwd) && isVisible(r))
  } catch {
    return false
  }
}

/**
 * 批量算一批条目各自所属帧在会话内的相邻轮：prev=有上一帧，next=有下一帧。
 * 一次性按涉及会话取帧序，避免每条目单独查库。
 */
export function contextFlags(db, items, isVisible = null) {
  const sessions = [...new Set(items.map((i) => i.sessionId).filter(Boolean))]
  const flags = new Map()
  if (sessions.length === 0) return flags
  // R-16：相邻轮标记只认真实提交、且至少有一条当前可见条目的帧；
  // 不能从隐藏帧或未提交帧的存在推出来有上一轮 / 下一轮。
  const rows = db
    .prepare(
      `SELECT f.frameId, f.sessionId, f.seq, f.cwd, f.scene,
              e.entryId, e.identity, e.userId, e.mentionedUserIds, e.tombstone,
              CASE WHEN json_valid(e.tags) THEN json_extract(e.tags, '$.groupEnvelope') END AS groupEnvelope
         FROM frames f JOIN entries e ON e.frameId = f.frameId
        WHERE f.sessionId IN (${sessions.map(() => '?').join(',')})
          AND f.batchId IN (SELECT batchId FROM ingest_batches WHERE status = 'committed')
          AND e.tombstone = 0 AND e.textNorm != ''
        ORDER BY f.sessionId ASC, f.seq ASC, e.seq ASC`,
    )
    .all(...sessions)
  const visibleFrames = new Set()
  const frames = []
  for (const r of rows) {
    if (visibleFrames.has(r.frameId)) continue
    if (isVisible && !(r.cwd && isVisible(r))) continue
    if (!isVisible && !r.cwd) continue
    visibleFrames.add(r.frameId)
    frames.push({ frameId: r.frameId, sessionId: r.sessionId, seq: r.seq })
  }
  const bySession = new Map()
  for (const f of frames) {
    const list = bySession.get(f.sessionId)
    if (list) list.push(f)
    else bySession.set(f.sessionId, [f])
  }
  for (const list of bySession.values()) {
    list.forEach((f, idx) => flags.set(f.frameId, { prev: idx > 0, next: idx < list.length - 1 }))
  }
  return flags
}
