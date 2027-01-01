/**
 * sources/chat.js —— chat 源适配器：说过的话（原文库）。
 *
 * 当前：薄包 hub/actions.js 的现有动作面 runAction（其检索走 scan/fast + exact 两枝与真主干 scan/base.js）。
 * 受众门已在 hub/index.js 入口过；本适配器只按入口给的受众结论套上原有目录 / 可见范围规则，
 * 不重新判群私、不重新判人档。
 */

import { runAction } from '../actions.js'
import { BudgetTracker } from '../budget.js'
import { SIDE } from '../audience.js'
import { getStorePort, roomOfCwd, workspaceAllowlistForCwd } from '../store-port.js'

const CHAT_ACTIONS = new Set(['sessions', 'list', 'find', 'quote', 'state', 'read'])

/** 归一 chat 动作：search 是 find 的旧别名。 */
function normalizeChatAction(action) {
  const a = String(action ?? '').trim().toLowerCase()
  if (a === 'search') return 'find'
  return a
}

/**
 * chat 源唯一取数入口（由 hub/index.js 调用）。
 * @param {object} input recall 入参（已带 audience / cwd / allWorkspaces / db / args / budget / cfg）
 */
export function recall(input = {}) {
  const args = { ...(input.args && typeof input.args === 'object' ? input.args : {}) }
  let action = normalizeChatAction(input.action ?? args.action ?? (input.query != null ? 'find' : 'list'))
  if (!CHAT_ACTIONS.has(action)) {
    return { ok: false, status: 'invalid', source: 'chat', note: `chat 源不支持动作：${action || '(空)'}。`, text: '', hits: [] }
  }
  if (input.query != null && args.query == null) args.query = String(input.query)

  const audience = input.audience && typeof input.audience === 'object' ? input.audience : null
  const cwd = String(input.cwd ?? '').trim() || String(audience?.cwd ?? '').trim()
  const roomList = Array.isArray(input.rooms) ? input.rooms : []
  const roomScoped = audience?.side !== SIDE.GUEST && !!roomOfCwd(cwd, roomList)
  const all = (input.allWorkspaces === true || input.allWorkspaces === 'true') && !roomScoped

  // 与 boot 工具面同口径：外人侧不认传入目录 / 跨区；主人侧缺目录补当前目录；
  // 房间会话即使外部传入 allWorkspaces 也强制收回本房间工作区（只当前目录及子目录）。
  if (audience?.side === SIDE.GUEST) {
    args.allWorkspaces = false
    // 外人侧目录只认入口给的 cwd；取不到就把传入的 cwd 删掉（不给外人侧指定目录）。
    if (cwd) args.cwd = cwd
    else delete args.cwd
  } else if (roomScoped) {
    args.allWorkspaces = false
    if (cwd) args.cwd = cwd
  } else if (!args.cwd && !all && cwd) {
    args.cwd = cwd
  }
  args.__audience = audience
  if (audience?.side !== SIDE.GUEST) {
    // 房间会话只许本房间工作区；非房间会话才沿用全局 allowlist（与 boot 同一判据）。
    args.__workspaceAllowlist = workspaceAllowlistForCwd(cwd, roomList, input.cfg?.workspace?.allowlist ?? [])
  }

  const budget = input.budget ?? new BudgetTracker(input.cfg?.budget ?? getStorePort().config.DEFAULTS.budget)
  const res = runAction(input.db, action, args, budget, input.cfg ?? {})
  return { ...res, source: 'chat', action }
}
