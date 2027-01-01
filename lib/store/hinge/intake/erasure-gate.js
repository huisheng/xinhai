/**
 * intake/erasure-gate.js —— R4-02 采集 / 导入 / 重建共用的清除账闸门。
 *
 * 清除账（governance/erasure-ledger.js 的 isSessionErasureBlocked）是唯一判据，
 * 由启（engine）显式注入，本模块不直接 import 治理账：
 *   - 账本缺失 → 不拦；同 sessionId 有 erasing / erased → 拦；账本坏 / 读不了 → 拦（fail closed）。
 *   - 未注入检查器时，对有 root 与 sessionId 的会话一律按拦截处理（fail closed）。
 * 这里只做只读包装，不写账本、不提供任何「复活」开关。
 * 所有会写原始档 / cold / reasoning 的采集、importAll、rebuild、恢复补档入口在写前调用；
 * 命中时一律在写任何一层之前拒绝（见 assertSessionNotErased 的 code=SESSION_ERASED）。
 */

/** 这个会话是否被清除账拦住；dataRoot / sessionId 缺失视为不拦（没有可判对象），未注入检查器则保守拦截。 */
export function isSessionErasureBlocked(dataRoot, sessionId, checker) {
  const root = String(dataRoot ?? '').trim()
  const sid = String(sessionId ?? '').trim()
  if (!root || !sid) return false
  if (typeof checker !== 'function') return true
  try {
    return checker(root, sid) === true
  } catch {
    // 判不了就保守拦：绝不因为闸门自身异常把已清除内容重新采回来。
    return true
  }
}

/** 把文件清单分成可采 / 被清除账拦住的两组（保持原顺序）。 */
export function partitionErasureBlocked(dataRoot, files = [], checker) {
  const allowed = []
  const blocked = []
  for (const file of files ?? []) {
    if (isSessionErasureBlocked(dataRoot, file?.id, checker)) blocked.push(file)
    else allowed.push(file)
  }
  return { allowed, blocked }
}

/** 写前断言：被清除账拦住就抛 SESSION_ERASED，调用方不得再写任何层。 */
export function assertSessionNotErased(dataRoot, sessionId, checker) {
  if (!isSessionErasureBlocked(dataRoot, sessionId, checker)) return
  const error = new Error(`会话 ${sessionId} 已被彻底清除（清除账在案），拒绝采集 / 恢复写入`)
  error.code = 'SESSION_ERASED'
  throw error
}
