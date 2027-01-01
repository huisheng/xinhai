/**
 * action-state.js —— state 动作：单条侧车/状态查询与主人侧作用域总览。
 * 从 actions.js 原样拆出；共用统计由 action-scope.js 提供。
 */

import { clip, sanitize } from './scan/excerpt.js'
import { getStorePort } from './store-port.js'
import { SIDE } from './audience.js'
import { committedOnly, visibilityGate, audienceOfArgs, gateBlock, resolveSessionId } from './access-gate.js'
import { scopeClause } from './action-params.js'
import { TRUNCATED_HINT } from './evidence-format.js'
import { scopeStats, syncLedger, scopeLine, syncLine, scopeContrast } from './action-scope.js'

/** state：侧车判断状态 + 基础元信息；不传 entry 时回当前作用域总览规模（条数 + 日期范围）。 */
function state(db, args, budget, cfg = {}) {
  const f = cfg?.features ?? getStorePort().config.ALL_FEATURES_ON
  const block = gateBlock(args)
  if (block) return { ok: false, note: block, text: '' }
  const audience = audienceOfArgs(args)
  const isVisible = visibilityGate(db, audience)
  const entryArg = String(args.entry ?? '').trim()
  if (!entryArg) {
    // P0-2：外人侧不给库规模、不给同步台账（那是主人侧的运维视角，还会带出失败批次数）。
    if (audience?.side === SIDE.GUEST) {
      // R4-18：无 entry 的访客总览与 list 的空态同一句，不再回空串。
      return { ok: true, text: '这一圈没有对你可见的记忆。', hits: 0, total: 0 }
    }
    const stats = scopeStats(db, args, cfg?.paths?.timeZone)
    const ledger = syncLedger(db)
    const parts = [scopeLine(stats, { verbose: true }), syncLine(stats, ledger), scopeContrast(db, cfg, args)].filter(Boolean)
    return { ok: true, text: parts.join('\n'), hits: 0, total: 0 }
  }

  // 工作区墙：与 read 同口径，当前目录 + 白名单前缀。
  const stateScope = scopeClause(args)
  const cwdWhere = stateScope.clause ? ` AND ${stateScope.clause}` : ''
  const cwdParam = [...stateScope.params]
  const selectEntry = `SELECT e.entryId, e.sessionId, e.identity, e.sourceKind, e.role, e.tombstone, e.hasThinking,
              e.userId, e.mentionedUserIds,
              e.thinkingChars, e.date, e.topic, e.clusterId,
              CASE WHEN json_valid(e.tags) THEN json_extract(e.tags, '$.groupEnvelope') END AS groupEnvelope, f.scene, f.cwd,
              s.type, s.verdict, s.refs, s.topic AS sideTopic
         FROM entries e
         JOIN frames f ON f.frameId = e.frameId
         LEFT JOIN sidecar s ON s.entryId = e.entryId
        WHERE 1=1 AND ${committedOnly}${cwdWhere}`
  // 回退查询：主人侧显式会话放开工作区等值墙，未归类条目可查状态；外人侧仍受 cwd 墙约束。
  const relaxCwdState = audience?.side !== SIDE.GUEST
  const fbSelectState = relaxCwdState ? selectEntry.replace(cwdWhere, '') : selectEntry
  const fbParamState = relaxCwdState ? [] : cwdParam
  let entry = db.prepare(`${selectEntry} AND e.entryId = ?`).get(...cwdParam, entryArg)
  if (!entry && /^\d+$/.test(entryArg) && args.session) {
    const sid = resolveSessionId(db, args.session, [], { audience, isVisible })
    if (!sid) return { ok: false, note: '会话号对不上（或有多份同前缀），用 sessions 列出的短号 / 全串再试。', text: '' }
    entry = db.prepare(`${fbSelectState} AND e.sessionId = ? AND e.seq = ?`).get(...fbParamState, sid, Number(entryArg))
  }
  if (!entry || !isVisible(entry) || (audience?.side === SIDE.GUEST && !entry.cwd)) {
    return { ok: false, note: '这条不在心海里（或已撤回）。', text: '' }
  }

  const rows = audience?.side === SIDE.GUEST
    ? [
        // 访客只看这条已可见记录的基础状态；思考字数、簇、侧车引用等旁证会
        // 暴露未授权历史或隐条存在，不属于外人需要的回看元数据。
        `条目: ${entry.entryId}`,
        `来源: ${entry.sourceKind ?? '?'} / ${entry.role ?? '?'}`,
        entry.tombstone ? '状态: 已撤回。' : '状态: 在库',
      ]
    : [
        `条目: ${entry.entryId}`,
        `身份: ${entry.identity ?? '?'}`,
        `来源: ${entry.sourceKind ?? '?'} / ${entry.role ?? '?'}`,
        entry.tombstone ? '状态: 已撤回（墓碑）' : '状态: 在库',
        entry.hasThinking
          ? `思考: ${entry.thinkingChars} 字；日常回看不再回捞冷存原文`
          : '思考: 无',
        entry.topic ? `话题: ${sanitize(entry.topic)}` : '',
        entry.clusterId ? `簇: ${entry.clusterId}` : '',
        entry.type ? `侧车: ${entry.type} / ${entry.verdict ?? '-'}` : '侧车: 未写判断',
        entry.refs ? `引用: ${clip(entry.refs, cfg?.budget?.refClip ?? getStorePort().config.DEFAULTS.budget.refClip)}` : '',
      ].filter(Boolean)

  const remaining = budget.remaining('state')
  const lines = []
  let spent = 0
  let truncated = false
  for (const l of rows) {
    if (spent + l.length > remaining) { truncated = true; break }
    lines.push(l)
    spent += l.length
    budget.charge('state', l)
  }
  const text = `${lines.join('\n')}${truncated ? `\n${TRUNCATED_HINT}` : ''}`
  return { ok: true, text, hits: 1, total: 1 }
}

export { state }
