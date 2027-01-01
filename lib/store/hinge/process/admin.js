/**
 * process/admin.js —— 加工段·管理员维护写口（会话归屋 / 条目复核标签）。
 *
 * 边界：写的是原文库的随行事实列（frames.cwd / entries.tags），归户枢写者；
 * hub 管理动作（reassign / review-done）经 hinge/index.js 调这里，不自己写库。
 */

/** admin reassign：把某会话所有 committed 帧改归到目标 cwd；返回改动帧数。 */
export function reassignSessionCwd(db, sessionId, cwd) {
  const info = db
    .prepare(
      `UPDATE frames SET cwd = ?
        WHERE sessionId = ?
          AND batchId IN (SELECT batchId FROM ingest_batches WHERE status='committed')`,
    )
    .run(cwd, sessionId)
  return Number(info?.changes ?? 0)
}

/** 写回条目 tags JSON（风险复核标记）；返回改动条数。 */
export function setEntryTags(db, entryId, tagsJson) {
  const info = db.prepare('UPDATE entries SET tags = ? WHERE entryId = ?').run(tagsJson, entryId)
  return Number(info?.changes ?? 0)
}
