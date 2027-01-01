/**
 * action-params.js —— 动作面共用的参数/作用域小工具（从 actions.js 抽出，行为不变）。
 *
 * 只做限额归整、日期界与目录范围拼装、目录标签，不查库、不写状态、不改打分。
 * 供 actions.js 与按动作面拆出的模块共用，避免动作模块互相 import。
 */

import { normalizeCwd, normalizeCwdPrefixes, buildCwdClause } from './store-port.js'
import { pushSinceUntil } from './filters.js'

/** limit 统一口径：非有限数 / ≤0 回默认限额；正数向下取整并 clamp 到条数硬顶。 */
export function resolveLimit(raw, fallback, max) {
  const n = Number(raw)
  const want = Number.isFinite(n) && n > 0 ? Math.floor(n) : fallback
  return Math.min(max, Math.max(1, want))
}

/** since / until 日界；T-56 起与扫描主干的同一实现共用。 */
export function pushDateConds(where, params, args) {
  pushSinceUntil(where, params, args, 'e')
}

/** 目录标签：只露末尾两段，够认出是哪个工作区，不甩整条路径。 */
export function cwdLabel(cwd) {
  const parts = String(cwd ?? '').split('/').filter(Boolean)
  return parts.length ? parts.slice(-2).join('/') : '-'
}

export function scopeArgs(args) {
  const all = args?.allWorkspaces === true || args?.allWorkspaces === 'true'
  const prefixes = normalizeCwdPrefixes(args?.__workspaceAllowlist)
  return { all, prefixes }
}

/** 工作区隔离：显式 allWorkspaces 才跨区；否则按当前目录过滤（空 cwd 退化为不过滤，供离线/降级）。 */
export function scopeCwd(args) {
  const { all } = scopeArgs(args)
  return all ? '' : normalizeCwd(args?.cwd)
}

/** 目录过滤片段：all 或空作用域返回空 clause（不限目录）；否则当前目录等值 + 白名单前缀。 */
export function scopeClause(args) {
  const { all, prefixes } = scopeArgs(args)
  if (all) return { clause: '', params: [] }
  return buildCwdClause(args?.cwd, prefixes)
}
