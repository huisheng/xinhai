/**
 * Owner-only, default-off, per-real-user-turn recall hint trial.
 * 业务模块只产出 handler；宿主 agent/pre-step 由中枢门负责注册，发生停用由启调用 dispose。
 * The injected authorize(payload) may open the store (ensureOpen) to confirm
 * owner/private audience; this module itself writes no state, performs no
 * retrieval, and carries no candidate or original text.
 */
import { randomUUID } from 'node:crypto'

export const RECALL_HINT_SOURCE_KIND = 'plugin:xh-recall-hint'
const RECALL_HINT_FORM = 'recall-hint'
export const RECALL_HINT_TEXT = '（提示：想回看旧记录可调用 xh_suliu；不会自动查询。）'

function headerOf(payload) {
  const session = payload?.agent?.session ?? payload?.session ?? null
  return { session, header: session?.header && typeof session.header === 'object' ? session.header : {} }
}
function sessionIdOf(session, header) { return String(header?.id ?? session?.header?.id ?? session?.id ?? '').trim() }
function isSubagentOrSide(header, session) {
  const origin = String(header?.origin ?? session?.origin ?? '').trim().toLowerCase()
  if (origin === 'subagent' || origin === 'side' || origin === 'rewind') return true
  if (Number(header?.delegationDepth ?? session?.delegationDepth ?? 0) > 0) return true
  return Boolean(header?.parentSession || session?.parentSession)
}
function isGuestMessage(message) {
  const source = message?.source
  if (!source || typeof source !== 'object') return false
  if (source.guest === true) return true
  return Boolean(source.principal && typeof source.principal === 'object' && source.principal.kind === 'guest')
}

/** Pure policy check (authorize is injected so tests and host wiring stay explicit). */
export function evaluateRecallHint({ payload = null, decision = null, cfg = null, authorize = null } = {}) {
  try {
    if (cfg?.features?.recallHintEnabled !== true) return { insert: false, reason: 'disabled' }
    if (payload?.step !== 1) return { insert: false, reason: 'not-first-step' }
    if (decision?.kind !== 'enter' || !Array.isArray(decision.messages)) return { insert: false, reason: 'not-enter' }
    const { session, header } = headerOf(payload)
    const sessionId = sessionIdOf(session, header)
    if (!sessionId) return { insert: false, reason: 'no-session' }
    if (isSubagentOrSide(header, session)) return { insert: false, reason: 'not-owner-session' }
    const claimed = Array.isArray(payload?.messages) ? payload.messages : []
    if (claimed.some(isGuestMessage)) return { insert: false, reason: 'guest-message' }
    const userMessages = claimed.filter((m) => m && m.role === 'user' && m.source?.kind === 'user')
    if (userMessages.length === 0) return { insert: false, reason: 'not-real-user-turn' }
    if (typeof authorize !== 'function') return { insert: false, reason: 'unconfirmed-audience' }
    let allowed = false
    try { allowed = authorize(payload) === true } catch { allowed = false }
    if (!allowed) return { insert: false, reason: 'not-confirmed-owner-private' }
    return { insert: true, reason: 'confirmed', sessionId, turnKey: userMessages[0], claimed }
  } catch { return { insert: false, reason: 'error' } }
}

/**
 * Build the agent/pre-step handler. Registration/dispose of the host hook is done by 门/启.
 * getConfig is evaluated on every call (hot off switch). authorize(payload) must confirm
 * owner+private; missing/exception => no hint.
 */
export function createRecallHintHandler({ getConfig = null, logger = null, now = null, authorize = null } = {}) {
  const seenTurns = new WeakSet()
  let disposed = false
  const warn = (m) => { try { logger?.warn?.(m) } catch {} }
  const readCfg = () => { try { return typeof getConfig === 'function' ? getConfig() : getConfig } catch { return null } }
  const handler = async (payload, next) => {
    const decision = await next()
    if (disposed) return decision
    try {
      const out = evaluateRecallHint({ payload, decision, cfg: readCfg(), authorize })
      if (!out.insert) return decision
      if (out.turnKey && typeof out.turnKey === 'object') {
        if (seenTurns.has(out.turnKey)) return decision
        seenTurns.add(out.turnKey)
      }
      const messages = [...decision.messages]
      const claimed = out.claimed
      let last = -1
      if (claimed.length > 0) last = messages.findLastIndex((m) => claimed.includes(m))
      const at = last >= 0 ? last + 1 : messages.length
      messages.splice(at, 0, {
        id: randomUUID(), role: 'user',
        source: { kind: RECALL_HINT_SOURCE_KIND, form: RECALL_HINT_FORM },
        content: [{ type: 'text', text: RECALL_HINT_TEXT }],
      })
      return { ...decision, messages }
    } catch (e) { warn(`回看提示出错（本轮跳过）：${String(e?.message ?? e).slice(0, 140)}`); return decision }
  }
  return { handler, dispose() { disposed = true } }
}
