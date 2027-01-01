/**
 * 重明 · 日期时间行（首期）：只读判定与成句，不写状态、不读记忆库、不判受众。
 *
 * 资格：由调用方注入 resolveTarget(payload) 用现有受众判断确认主人私聊顶层会话；
 * 本文件只验证触发条件、本次会话 id、真实用户末条与时钟事实。
 */
import { readClockFacts } from './clock-source.js'
import { isGuestMessage, isSubagentOrSide, sessionIdOf } from './turn.js'

export const CHONGMING_FEATURE_KEY = 'chongmingEnabled'
export const CHONGMING_SOURCE_KIND = 'plugin:xh-chongming'
export const CHONGMING_DATE_TIME_FORM = 'date-time'

/** 把本地日历事实排成一行：普通日 MM-DD 周几 HH:mm；跨年窗口带四位年份。 */
export function renderDateTimeLine(facts) {
  if (!facts || typeof facts !== 'object') throw new Error('日期时间事实缺失')
  const dm = typeof facts.dateKey === 'string' ? /^(\d{4})-(\d{2})-(\d{2})$/.exec(facts.dateKey) : null
  if (!dm) throw new Error('日期事实不合法')
  const dy = Number(dm[1]); const dmo = Number(dm[2]); const dd = Number(dm[3])
  const dcheck = new Date(Date.UTC(dy, dmo - 1, dd))
  if (dy < 1 || dy > 9999 || dmo < 1 || dmo > 12 || dd < 1 || dd > 31 || dcheck.getUTCFullYear() !== dy || dcheck.getUTCMonth() !== dmo - 1 || dcheck.getUTCDate() !== dd) throw new Error('日期事实不合法')
  if (typeof facts.weekdayLabel !== 'string' || !facts.weekdayLabel) throw new Error('星期事实不合法')
  if (!Number.isInteger(facts.hour) || facts.hour < 0 || facts.hour > 23) throw new Error('小时事实不合法')
  if (!Number.isInteger(facts.minute) || facts.minute < 0 || facts.minute > 59) throw new Error('分钟事实不合法')
  const datePart = facts.inCrossYearWindow === true ? facts.dateKey : facts.dateKey.slice(5)
  return `${datePart} ${facts.weekdayLabel} ${String(facts.hour).padStart(2, '0')}:${String(facts.minute).padStart(2, '0')}`
}

/**
 * 纯策略判定 + 行程结果（不落状态）。resolveTarget 只在所有触发条件满足后才调用。
 * @returns {{insert:boolean, reason:string, sessionId?:string, roomName?:string, dateKey?:string, line?:string, insertAt?:number}}
 */
export function evaluateChongmingDateLine({ payload = null, decision = null, cfg = null, resolveTarget = null, now = new Date(), timeZone = '' } = {}) {
  try {
    if (cfg?.features?.chongmingEnabled !== true) return { insert: false, reason: 'disabled' }
    if (payload?.step !== 1) return { insert: false, reason: 'not-first-step' }
    if (decision?.kind !== 'enter' || !Array.isArray(decision.messages)) return { insert: false, reason: 'not-enter' }
    const sessionId = sessionIdOf(payload)
    if (!sessionId) return { insert: false, reason: 'no-session' }
    if (isSubagentOrSide(payload)) return { insert: false, reason: 'not-owner-session' }
    const claimed = Array.isArray(payload?.messages) ? payload.messages : []
    if (claimed.length === 0) return { insert: false, reason: 'no-claimed-messages' }
    if (claimed.some(isGuestMessage)) return { insert: false, reason: 'guest-message' }
    const lastClaimed = claimed[claimed.length - 1]
    if (!lastClaimed || lastClaimed.role !== 'user' || lastClaimed.source?.kind !== 'user') {
      return { insert: false, reason: 'last-claimed-not-real-user' }
    }
    const at = decision.messages.lastIndexOf(lastClaimed)
    if (at < 0) return { insert: false, reason: 'claimed-not-in-decision' }
    if (typeof resolveTarget !== 'function') return { insert: false, reason: 'no-target-resolver' }
    let target = null
    try { target = resolveTarget(payload) } catch { return { insert: false, reason: 'target-error' } }
    if (!target || target.ok !== true) return { insert: false, reason: 'not-confirmed-owner-private' }
    if (String(target.sessionId ?? '') !== sessionId) return { insert: false, reason: 'target-session-mismatch' }
    let roomName = ''
    if (target.roomName !== undefined && target.roomName !== null) {
      if (typeof target.roomName !== 'string') return { insert: false, reason: 'invalid-target-room' }
      roomName = target.roomName.trim()
    }
    let facts; let line
    try {
      facts = readClockFacts({ now, timeZone })
      line = renderDateTimeLine(facts)
    } catch { return { insert: false, reason: 'clock-unavailable' } }
    return { insert: true, reason: 'confirmed', sessionId, roomName, dateKey: facts.dateKey, line, insertAt: at + 1 }
  } catch { return { insert: false, reason: 'error' } }
}
