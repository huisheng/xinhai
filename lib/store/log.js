/**
 * log.js —— 查询日志（O-10）：本地记一次动作面调用，便于回看检索命中率与延迟。
 *
 * 只落心海自己的 query_log 表，不回写本体 events。写日志失败不影响主流程。
 *
 * T-140：补 `sessionId` / `side` / `topIds` 三列——会话级采集准入、外人侧单独统计、
 * 反例集与"漏升"度量都要靠它们。老库若还没迁列，退回老写法（只丢三列，不丢这条日志）。
 * T-86：补 `decision` 列——find 的结构化判定理由（只存码与数值，零原句零正文）。
 * 老库没迁这一列时只丢判定留痕，仍保 T-140 的列；再不行退六列老写法。
 */

/** `query` 保留长度：200 会把长查询截成半句，反例集判不了，放到 2000。 */
export const QUERY_MAX_CHARS = 2000
/** `note` 保持 200：那是指纹与一句话备注，不需要长。 */
const NOTE_MAX_CHARS = 200
/** `topIds` 最多记多少个条目 id：够判"前 K 有没有"，再多无意义。 */
export const TOP_IDS_MAX = 10
/** 判定留痕 JSON 上限；超出只留最简头部，绝不切半段 JSON。 */
const DECISION_MAX_CHARS = 8000

function clipIds(topIds) {
  if (!Array.isArray(topIds)) return String(topIds ?? '')
  return topIds.slice(0, TOP_IDS_MAX).map((v) => String(v ?? '')).filter(Boolean).join(',')
}

function clipDecision(decision) {
  if (!decision || typeof decision !== 'object' || Array.isArray(decision)) return null
  try {
    const text = JSON.stringify(decision)
    if (text.length <= DECISION_MAX_CHARS) return text
    const brief = { v: decision.v, action: decision.action, status: decision.status, reasons: decision.reasons, truncated: true }
    const fallback = JSON.stringify(brief)
    return fallback.length <= DECISION_MAX_CHARS ? fallback : null
  } catch {
    return null
  }
}

/**
 * @param {import('node:sqlite').DatabaseSync} db
 * @param {{query?:string, action:string, hitCount:number, latencyMs:number, note?:string,
 *          sessionId?:string, side?:string, topIds?:string[], decision?:object}} entry
 */
export function logQuery(db, entry) {
  const query = String(entry.query ?? '').slice(0, QUERY_MAX_CHARS)
  const note = String(entry.note ?? '').slice(0, NOTE_MAX_CHARS)
  const sessionId = String(entry.sessionId ?? '').slice(0, 80)
  const side = String(entry.side ?? '').slice(0, 16)
  const topIds = clipIds(entry.topIds).slice(0, 500)
  const decision = clipDecision(entry.decision)
  const legacy9 = () => db.prepare(
    'INSERT INTO query_log(at, query, action, hitCount, latencyMs, note, sessionId, side, topIds) VALUES(?, ?, ?, ?, ?, ?, ?, ?, ?)',
  ).run(Date.now(), query, entry.action, Number(entry.hitCount) || 0, Number(entry.latencyMs) || 0, note, sessionId, side, topIds)
  try {
    if (decision !== null) {
      db.prepare(
        'INSERT INTO query_log(at, query, action, hitCount, latencyMs, note, sessionId, side, topIds, decision) VALUES(?, ?, ?, ?, ?, ?, ?, ?, ?, ?)',
      ).run(Date.now(), query, entry.action, Number(entry.hitCount) || 0, Number(entry.latencyMs) || 0, note, sessionId, side, topIds, decision)
    } else {
      legacy9()
    }
    return true
  } catch {
    try {
      // 缺 decision 列：只丢判定留痕，保留 T-140 的列。
      legacy9()
      return true
    } catch {
      try {
        // 更老库连 T-140 三列也没有：退回六列写法，这条日志照记。
        db.prepare(
          'INSERT INTO query_log(at, query, action, hitCount, latencyMs, note) VALUES(?, ?, ?, ?, ?, ?)',
        ).run(Date.now(), query, entry.action, Number(entry.hitCount) || 0, Number(entry.latencyMs) || 0, note)
        return true
      } catch {
        /* 日志落库失败不算检索故障 */
        return false
      }
    }
  }
}
