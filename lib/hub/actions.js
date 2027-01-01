/**
 * actions.js —— 动作面入口与分发。
 *
 * 具体动作分别在同目录 action-*.js；访问与可见性共用 access-gate.js。
 * 这里只保留统一入口、参数预检、管理动作通道门与分发；所有返回都带 status。
 */

import { parseEntryFilters } from './filters.js'
import { quote } from './action-quote.js'
import { orphans, reassign, deleteEntry, reviewQueue, reviewDone, gc, diag, usageReport } from './action-admin-review.js'
import { read } from './action-read.js'
import { list } from './action-list.js'
import { sessions } from './action-sessions.js'
import { state } from './action-state.js'
import { find } from './action-find.js'
import { ACTION_STATUS, INTERNAL_ACTION_STATUS, finalizeActionOutcome } from './status.js'
export { ACTION_STATUS, UPSTREAM_ACTION_STATUSES, INTERNAL_ACTION_STATUS, classifyActionFailure, finalizeActionOutcome } from './status.js'
import { CHANNELS, MANAGEMENT_ACTIONS, channelOfArgs } from './access-gate.js'
export { guestGroupEvidence, guestVisible, resolveSessionId } from './access-gate.js'
export { weakTag, findEvidenceGrade, findEvidenceNotice, originTag, queryLine, hitVerdict } from './evidence-format.js'

/** 动作面分发：所有返回都带 status；意外抛错也收成结构化 unavailable，不让工具层抛。 */
export function runAction(db, action, args, budget, cfg = {}) {
  try {
    return finalizeActionOutcome(action, runActionRaw(db, action, args, budget, cfg))
  } catch {
    return { ok: false, status: ACTION_STATUS.UNAVAILABLE, note: '心海暂不可用，回退本体回忆。', text: '' }
  }
}

function runActionRaw(db, action, args, budget, cfg) {
  if (['list', 'find', 'quote', 'state'].includes(action)) {
    const parsed = parseEntryFilters(args, cfg?.paths?.timeZone)
    if (!parsed.ok) return { ok: false, status: INTERNAL_ACTION_STATUS.INVALID, note: parsed.error, text: '', hits: 0, total: 0 }
  }
  // 通道门兜底：管理动作在本体工具面通道一律拒，即使各函数漏挂 adminBlock 也放不出去。
  if (MANAGEMENT_ACTIONS.has(action) && channelOfArgs(args) === CHANNELS.TOOL) {
    return { ok: false, status: ACTION_STATUS.DISABLED, note: '管理动作请走本机面板或命令行，本体工具面不开放。', text: '' }
  }
  switch (action) {
    case 'list':
      return list(db, args, budget, cfg)
    case 'sessions':
      return sessions(db, args, budget, cfg)
    case 'find':
      return find(db, args, budget, cfg)
    case 'quote':
      return quote(db, args, budget, cfg)
    case 'read':
      return read(db, args, budget, cfg)
    case 'state':
      return state(db, args, budget, cfg)
    case 'orphans':
      return orphans(db, args, budget)
    case 'reassign':
      return reassign(db, args)
    case 'delete-entry':
      return deleteEntry(db, args, budget, cfg)
    case 'review-queue':
      return reviewQueue(db, args)
    case 'review-done':
      return reviewDone(db, args)
    case 'gc':
      return gc(db, args, budget, cfg)
    case 'diag':
      return diag(db, args, budget, cfg)
    case 'usage-report':
      return usageReport(db, args, cfg)
    default:
      return { ok: false, status: INTERNAL_ACTION_STATUS.INVALID, note: `未知动作：${action}。`, text: '' }
  }
}
