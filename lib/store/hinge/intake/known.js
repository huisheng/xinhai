/**
 * intake/known.js —— 进料段·已采会话指纹（去重口径，读 ingest_batches / frames）。
 *
 * 收进户枢进料段：`defaultKnownIds`（运行时 / 自动采集 / 单补共用，带冷却与终态封口）与
 * `knownSessionSizes`（离线导入口径，只认终态失败）；两处读同两张表，别处不再抄 SQL。
 */

/** 终态失败：内容层面「这份流水里没有可入库的对话」，重试多少次都是同一结果。 */
export const TERMINAL_FAIL_REASON = '批次无有效条目'

/**
 * 已采过会话指纹表：sessionId → 文件字节数。
 *
 * 三段口径：
 *   - committed 且真有帧：正常跳过（与运行时的增量指纹同口径）；
 *   - failed「无有效条目」（终态）：不看冷却，永久算「已采」——空会话 / 全是注入的流水
 *     重试多少次都是同一结果，只会在批次表里堆废行（2026-12-19 实测：一份空会话从
 *     12-11 起被每 1.5 h 重试一次，攒了 30 条失败记录）。文件 size 一变自动解封；
 *   - 其它 failed：只在冷却期内算「已采」，超时后放出来重试。
 *     原来 failed 永久算已采，一次瞬时失败（文件被占用 / 解析中断）就让这个会话再也不进库。
 *     冷却默认 1 小时，避免坏会话每轮空转。
 *
 * P1-4：同一会话**已经有 committed 有帧的批次**时，失败批次一律不再参与——
 * 原来两条分支 UNION 后后者覆盖前者，同一会话的 committed 指纹（比如 900）会被
 * 一条更晚的失败批次（405）盖掉，文件一长大就判"没采过"，每轮重采、批表只增。
 *
 * 库不可用时返回空表。
 */
export function defaultKnownIds(db, { retryFailedAfterMs = 3600 * 1000, now = Date.now() } = {}) {
  if (!db) return new Map()
  try {
    const cutoff = now - Math.max(0, Number(retryFailedAfterMs) || 0)
    const known = new Map(
      db.prepare(
        `SELECT b.sessionId, b.size FROM ingest_batches b
          WHERE b.status = 'committed'
            AND b.batchId IN (SELECT batchId FROM frames)
            AND b.updatedAt = (
              SELECT MAX(x.updatedAt) FROM ingest_batches x
               WHERE x.sessionId = b.sessionId AND x.status = 'committed'
            )
         UNION ALL
         SELECT b.sessionId, b.size FROM ingest_batches b
          WHERE b.status = 'failed'
            AND (b.updatedAt >= ? OR b.reason LIKE '%${TERMINAL_FAIL_REASON}%')
            AND b.sessionId NOT IN (
              SELECT c.sessionId FROM ingest_batches c
               WHERE c.status = 'committed' AND c.batchId IN (SELECT batchId FROM frames)
            )
            AND b.updatedAt = (
              SELECT MAX(x.updatedAt) FROM ingest_batches x
               WHERE x.sessionId = b.sessionId AND x.status = 'failed'
            )`,
      ).all(cutoff).map((r) => [r.sessionId, Number(r.size) || 0]),
    )
    // R4-07：已 committed 的会话后来长大了，重采在写批次前失败（留档 / 拷贝 / 解析抛错）时，
    // 也要有冷却，不能因为「有 committed 有帧就不看 failed」而每轮重试、永久占住队首。
    // 只认「失败指纹比已 committed 的更大、且不早于它」的失败：P1-4 的旧小失败（405 / 410）
    // 仍不能盖掉 committed 的 900；冷却过期后回到 900 → 当前 size 不匹配 → 放行重试。
    const grownFailed = db.prepare(
      `SELECT f.sessionId, f.size FROM ingest_batches f
        WHERE f.status = 'failed'
          AND (f.updatedAt >= ? OR f.reason LIKE '%${TERMINAL_FAIL_REASON}%')
          AND f.updatedAt = (
            SELECT MAX(x.updatedAt) FROM ingest_batches x
             WHERE x.sessionId = f.sessionId AND x.status = 'failed'
          )
          AND f.size > COALESCE((
            SELECT c.size FROM ingest_batches c
             WHERE c.sessionId = f.sessionId AND c.status = 'committed'
               AND c.batchId IN (SELECT batchId FROM frames)
             ORDER BY c.updatedAt DESC, c.createdAt DESC, c.rowid DESC LIMIT 1
          ), -1)
          AND f.updatedAt >= COALESCE((
            SELECT MAX(c.updatedAt) FROM ingest_batches c
             WHERE c.sessionId = f.sessionId AND c.status = 'committed'
               AND c.batchId IN (SELECT batchId FROM frames)
          ), -1)`,
    ).all(cutoff)
    for (const r of grownFailed) known.set(r.sessionId, Number(r.size) || 0)
    return known
  } catch {
    return new Map()
  }
}

/**
 * 增量指纹：每个会话「最近一批已 committed 批次」的文件字节数（离线导入口径）。
 *
 * 必须与运行时采集同一口径：按 size 比对，文件长大就重采。早前这里用的是"已归档 id 集合"，
 * 一个还在长的活跃会话只要采过一次就再也不会被补采。与 defaultKnownIds 的差异只在
 * failed 分支：离线导入只认「无有效条目」终态、没有冷却期。
 */
export function knownSessionSizes(db) {
  return new Map(
    db
      .prepare(
        `SELECT b.sessionId, b.size FROM ingest_batches b
          WHERE b.status = 'committed'
            AND b.batchId IN (SELECT batchId FROM frames)
            AND b.updatedAt = (
              SELECT MAX(x.updatedAt) FROM ingest_batches x
               WHERE x.sessionId = b.sessionId AND x.status = 'committed'
            )
          UNION ALL
          SELECT b.sessionId, b.size FROM ingest_batches b
           WHERE b.status = 'failed'
             AND b.reason LIKE '%${TERMINAL_FAIL_REASON}%'
             AND b.sessionId NOT IN (
               SELECT c.sessionId FROM ingest_batches c
                WHERE c.status = 'committed' AND c.batchId IN (SELECT batchId FROM frames)
             )
             AND b.updatedAt = (
               SELECT MAX(x.updatedAt) FROM ingest_batches x
                WHERE x.sessionId = b.sessionId AND x.status = 'failed'
             )`,
      )
      .all()
      .map((r) => [r.sessionId, Number(r.size) || 0]),
  )
}
