/**
 * intake/skips.js —— 进料段·采集范围留痕（collect_skips 写口）。
 *
 * 采集范围排除 / cwd 读不出的会话按会话记一行，避免"静默不采"看不见。
 * 留痕归进料段（扫档案的同一条链路）；失败不抛，不能反过来阻断采集主链路。
 */

/**
 * 把本轮被排除的会话写进 `collect_skips`（按会话 upsert、hits 累加）。
 * @param {import('node:sqlite').DatabaseSync} db
 * @param {Array<{id:string, cwd?:string, reason?:string, size?:number}>} skips
 * @param {number} [now] 本轮时间戳（毫秒）
 * @returns {number} 落账条数
 */
export function recordCollectSkips(db, skips, now = Date.now()) {
  if (!db || !Array.isArray(skips) || skips.length === 0) return 0
  let written = 0
  try {
    const stmt = db.prepare(
      `INSERT INTO collect_skips (sessionId, reason, cwd, size, firstAt, lastAt, hits)
       VALUES (?, ?, ?, ?, ?, ?, 1)
       ON CONFLICT(sessionId) DO UPDATE SET
         reason = excluded.reason,
         cwd    = excluded.cwd,
         size   = excluded.size,
         lastAt = excluded.lastAt,
         hits   = collect_skips.hits + 1`,
    )
    for (const s of skips) {
      const id = String(s?.id ?? '').trim()
      if (!id) continue
      stmt.run(id, String(s.reason ?? ''), String(s.cwd ?? ''), Number(s.size) || 0, now, now)
      written++
    }
  } catch {
    return written
  }
  return written
}
