/**
 * T-126 块层降级：只做「这段出自哪一块」的注记 + 块内原文回放。
 *
 * 结论来源 2026-12-18（T-135 只量不改）：块文档当独立检索通道，块级 R@1/3/5 = 3.3 / 6.7 / 10.0%、
 * 覆盖天花板 36.7%、净增 0 —— 瓶颈在覆盖不在排序。所以块**不参与排序、不占候选池**，
 * 只在出口当一个注记，并提供「按块回放」的只读入口。
 *
 * 数据边界（重要）：
 * - 本模块**不读 trillion 的内部 index.db**，也不复制块原文；只读心海自己的 `block_notes` 映射表。
 * - 映射表是**派生索引**（可整表重建）：`entryId → blockId / 块主题 / 块日期 / 块大小`，
 *   由离线脚本 `scripts/block-note-build.mjs` 用「正文锚点」建，失败就空着，绝不猜。
 * - 回放时取的是**心海已入库的条目**（按 ts/seq 排序），不是块原文；块里没入库的部分不补。
 */
import { clip } from './excerpt.js'

/** entryId → { blockId, topic, date }（批量；无表 / 无行返回空 Map，不抛）。 */
export function blockNotesFor(db, entryIds) {
  const ids = (entryIds ?? []).filter(Boolean)
  if (ids.length === 0) return new Map()
  try {
    const rows = db
      .prepare(
        `SELECT entryId, blockId, blockSession, blockTopic, blockDate FROM block_notes
          WHERE entryId IN (${ids.map(() => '?').join(',')})`,
      )
      .all(...ids)
    return new Map(
      rows.map((r) => [r.entryId, { blockId: String(r.blockId), session: r.blockSession || '', topic: r.blockTopic || '', date: r.blockDate || '' }]),
    )
  } catch {
    return new Map()
  }
}

/** 出口行尾注记：块 id 原样附上（便于定位，不截断）。 */
export function blockNoteSuffix(note) {
  if (!note?.blockId) return ''
  const id = String(note.blockId)
  const topic = note.topic ? `「${String(note.topic).slice(0, 24)}」` : ''
  return `｜块 ${id}${topic}`
}

/**
 * 块号候选：与 blockMeta 同一套匹配——精确命中优先，否则 ≥4 字符前缀的所有块号。
 * 只返回 blockId 列表，不返回条数；受众侧先按可见条目筛候选，再自己判唯一 / 撞号。
 */
export function blockMetaCandidates(db, blockId) {
  const id = String(blockId || '').trim()
  if (!id) return []
  try {
    // F-12：只把有 committed 条目的块当候选（未提交批的映射不算存在）。
    const committedJoin = `FROM block_notes bn JOIN entries e ON e.entryId = bn.entryId
      JOIN frames f ON f.frameId = e.frameId
      WHERE f.batchId IN (SELECT batchId FROM ingest_batches WHERE status = 'committed')`
    const exactRow = db.prepare(`SELECT bn.blockId ${committedJoin} AND bn.blockId = ? LIMIT 1`).get(id)
    if (exactRow) return [String(exactRow.blockId)]
    if (id.length >= 4) {
      return db
        .prepare(`SELECT DISTINCT bn.blockId ${committedJoin} AND bn.blockId LIKE ? ORDER BY bn.blockId`)
        .all(`${id}%`)
        .map((r) => String(r.blockId))
    }
    return []
  } catch {
    return []
  }
}

/** 块元信息：块号 / 主题 / 日期 / 映射进来的条目数。查不到返回 null。 */
export function blockMeta(db, blockId) {
  const ids = blockMetaCandidates(db, blockId)
  if (ids.length === 0) return null
  if (ids.length > 1) return { ambiguous: ids.length }
  try {
    const hit = db
      .prepare(
        `SELECT bn.blockId, bn.blockSession, bn.blockTopic, bn.blockDate, count(*) AS n FROM block_notes bn
          JOIN entries e ON e.entryId = bn.entryId
          JOIN frames f ON f.frameId = e.frameId
          WHERE bn.blockId = ? AND f.batchId IN (SELECT batchId FROM ingest_batches WHERE status = 'committed')
          GROUP BY bn.blockId`,
      )
      .get(ids[0])
    if (!hit) return null
    return { blockId: String(hit.blockId), session: hit.blockSession || '', topic: hit.blockTopic || '', date: hit.blockDate || '', entries: Number(hit.n) }
  } catch {
    return null
  }
}

/** 块内条目（心海已入库的那部分），按时间正序。cwd / scene 在 frames 上（entries 没有这两列）。 */
export function blockEntryRows(db, blockId, { limit = 200, offset = 0 } = {}) {
  try {
    const nLimit = Number.isFinite(Number(limit)) ? Math.max(-1, Math.min(1000, Math.trunc(Number(limit)))) : 200
    const nOffset = Number.isFinite(Number(offset)) ? Math.max(0, Math.trunc(Number(offset))) : 0
    return db
      .prepare(
        `SELECT e.entryId, e.seq, e.role, e.speaker, e.identity, e.text, e.date, e.ts,
                e.userId, e.mentionedUserIds, e.sessionId, e.frameId, e.tombstone,
                CASE WHEN json_valid(e.tags) THEN json_extract(e.tags, '$.groupEnvelope') END AS groupEnvelope,
                f.cwd, f.scene, f.title
           FROM block_notes bn JOIN entries e ON e.entryId = bn.entryId
           LEFT JOIN frames f ON f.frameId = e.frameId
          WHERE bn.blockId = ? AND e.tombstone = 0 AND e.textNorm != ''
            AND f.batchId IN (SELECT batchId FROM ingest_batches WHERE status = 'committed')
          ORDER BY e.ts ASC, e.seq ASC
          LIMIT ? OFFSET ?`,
      )
      .all(String(blockId), nLimit, nOffset)
  } catch {
    return []
  }
}

/** 注记覆盖率（diag 用）：映射进来多少条 / 在库条目多少条 / 涉及多少块。 */
export function blockCoverage(db) {
  try {
    const total = Number(db.prepare('SELECT count(*) AS n FROM entries WHERE tombstone = 0').get()?.n ?? 0)
    const noted = Number(db.prepare('SELECT count(*) AS n FROM block_notes').get()?.n ?? 0)
    const blocks = Number(db.prepare('SELECT count(DISTINCT blockId) AS n FROM block_notes').get()?.n ?? 0)
    return { total, noted, blocks, rate: total > 0 ? noted / total : 0 }
  } catch {
    return { total: 0, noted: 0, blocks: 0, rate: 0 }
  }
}

/** 写库入口归户枢派生段（store/hinge/derive/block-notes.js 的 upsertBlockNotes）；本模块只读，不再转出写口。 */

/** 回放正文一行：`日期 [身份] 摘录 (entryId)`；与 read 同形，便于模型接着用 entry 展开。
 *  块回放是一串条目并排看，换行会把一屏撑散，所以这里压成单行（read 单条仍保留原段落）。 */
export function blockReplayLine(row, clipChars = 160) {
  const id = row.identity ?? row.role ?? '?'
  const text = clip(row.text ?? '', clipChars).replace(/\s*\n+\s*/g, ' ')
  return `${row.date ?? ''} [${id}] ${text} (${row.entryId})`
}
