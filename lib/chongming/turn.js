/**
 * 重明 · 本轮触发事实（纯函数，无 IO/配置/权限判断）。
 * 统一取会话头、顶层会话、访客与「最后一条是真实用户消息」的口径，供日期行、花园未读与后续来源共用。
 */

export function headerOf(payload) {
  const session = payload?.agent?.session ?? payload?.session ?? null
  const header = session?.header && typeof session.header === 'object' ? session.header : {}
  return { session, header }
}

export function sessionIdOf(payload) {
  const { session, header } = headerOf(payload)
  return String(header?.id ?? session?.header?.id ?? session?.id ?? '').trim()
}

export function sessionCwdOf(payload) {
  const { session, header } = headerOf(payload)
  return String(header?.cwd ?? session?.header?.cwd ?? session?.cwd ?? '').trim()
}

export function isSubagentOrSide(payload) {
  const { session, header } = headerOf(payload)
  const origin = String(header?.origin ?? session?.origin ?? '').trim().toLowerCase()
  if (origin === 'subagent' || origin === 'side' || origin === 'rewind') return true
  if (Number(header?.delegationDepth ?? session?.delegationDepth ?? 0) > 0) return true
  return Boolean(header?.parentSession || session?.parentSession)
}

export function isTopLevelSession(payload) {
  return !isSubagentOrSide(payload)
}

export function isGuestMessage(message) {
  const source = message?.source
  if (!source || typeof source !== 'object') return false
  if (source.guest === true) return true
  return Boolean(source.principal && typeof source.principal === 'object' && source.principal.kind === 'guest')
}

export function isRealUserTurn(payload) {
  const claimed = Array.isArray(payload?.messages) ? payload.messages : []
  if (claimed.length === 0) return false
  if (claimed.some(isGuestMessage)) return false
  const last = claimed[claimed.length - 1]
  return Boolean(last && last.role === 'user' && last.source?.kind === 'user')
}
