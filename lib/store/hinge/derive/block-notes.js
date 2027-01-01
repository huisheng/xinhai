/**
 * derive/block-notes.js —— 派生段·块笔记（block_notes 映射表写入）。
 *
 * 边界：块注记是派生索引（entryId → 块号 / 主题 / 日期 / 大小），由离线脚本按正文锚点建；
 * 写口只此一处在户枢派生段（hub 的 blocknote 只读；离线脚本经 store/ledger.js 转发名调本函数）。
 */

/**
 * 写 block_notes 映射（只给离线脚本 / 离线建表用；同一条目后来的块覆盖前面的）。
 * rows: [{ entryId, blockId, session, topic, date, size }]
 * @returns {number} 写入条数
 */
export function upsertBlockNotes(db, rows, { now = Date.now() } = {}) {
  const list = (rows ?? []).filter((r) => r?.entryId && r?.blockId)
  if (list.length === 0) return 0
  const st = db.prepare(
    `INSERT INTO block_notes (entryId, blockId, blockSession, blockTopic, blockDate, blockSize, updatedAt)
     VALUES (?,?,?,?,?,?,?)
     ON CONFLICT(entryId) DO UPDATE SET
       blockId = excluded.blockId, blockSession = excluded.blockSession, blockTopic = excluded.blockTopic,
       blockDate = excluded.blockDate, blockSize = excluded.blockSize, updatedAt = excluded.updatedAt`,
  )
  let n = 0
  for (const r of list) {
    st.run(String(r.entryId), String(r.blockId), r.session ?? '', r.topic ?? '', r.date ?? '', Number(r.size) || 0, now)
    n += 1
  }
  return n
}
