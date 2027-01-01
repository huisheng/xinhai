/**
 * derive/index-sync.js —— 派生段·索引事务落库 / 整库重建 / 自愈（阶段 5 · T-167）。
 *
 * 写序（两库不能同事务原子）：
 *   - 原文（frames / entries / sidecar / ingest_batches / 墓碑）先在 frames.db 一个事务里提交，
 *     事务内 `bumpSourceRev` 把 `meta['source.rev']` +1；
 *   - 索引（terms / trigrams / entities）随后在 index.db 一个事务里重放，并在同一个索引事务里
 *     写水位 `indexedThrough`（覆盖到刚提交的原文快照）。
 *   - 崩在两个事务之间 → 水位落后原文（index-stale）；下一次 derive（ingest / gc）开头
 *     `healIndexIfNeeded` 从 frames.db 重建补齐，读侧在此之前走慢路。
 *
 * 索引缺失 / 落后时读侧不自动重建（删 index.db 后应能看见慢路）；自动重建只发生在写侧入口。
 */

import { INDEX_ALIAS } from '../../index-file.js'
import { ALL_FEATURES_ON } from '../../config.js'
import { entryFacts } from './entry.js'
import { createWriter } from './writer.js'
import { stampIndexBuilt } from './index-meta.js'
import { writeIndexWatermark } from './watermark.js'
import { indexGate } from './index-gate.js'

const errText = (error) => String(error?.message ?? error).slice(0, 200)

/**
 * 把一个 ingests 批次的索引操作在 index.db 里重放，并在同一事务里把水位覆盖到当前原文。
 * ops 里只含索引写（purge / write），不碰 sidecar（侧车随原文在主库事务里写）。
 * 失败回滚、不抛：原文已落库，水位留旧 → 读侧 index-stale，下次 derive 自愈重建。
 * @param {import('node:sqlite').DatabaseSync} db
 * @param {Array<{op:'purge'|'write', entryId:string, rowId?:number, frameId?:string,
 *   textNorm?:string, termList?:Array<{term:string,tf:number}>, ents?:Array, entitiesEnabled?:boolean}>} ops
 * @param {{batch?:string, seq?:number|null, now?:number}} [options]
 */
export function applyIndexOps(db, ops, { batch = '', seq = null, now = Date.now(), writeWatermark = true } = {}) {
  const t0 = Date.now()
  const list = Array.isArray(ops) ? ops : []
  let terms = 0
  let entities = 0
  try {
    const writer = createWriter(db)
    db.exec('BEGIN')
    try {
      for (const op of list) {
        if (op.op === 'purge') {
          writer.purgeIndex(op.entryId, op.rowId)
        } else if (op.op === 'write') {
          writer.purgeIndex(op.entryId, op.rowId)
          const written = writer.writeEntry(op.entryId, op.rowId, op.frameId, {
            textNorm: op.textNorm ?? '',
            termList: op.termList ?? [],
            ents: op.ents ?? [],
            entitiesEnabled: op.entitiesEnabled !== false,
          })
          terms += written.terms
          entities += written.entities
        }
      }
      // 水位只在索引覆盖完整原文时写；索引开头就不健康（版本不符 / 自愈失败 / busy）时不动水位，
      // 让读侧继续按 stale/missing/version 判降级，等真正重建。
      if (writeWatermark) writeIndexWatermark(db, { batch, seq, now })
      db.exec('COMMIT')
    } catch (error) {
      try {
        db.exec('ROLLBACK')
      } catch {
        /* 回滚失败不掩盖原始错误 */
      }
      throw error
    }
    return { ok: true, terms, entities, ops: list.length, ms: Date.now() - t0 }
  } catch (error) {
    return { ok: false, terms: 0, entities: 0, ops: list.length, error: errText(error), ms: Date.now() - t0 }
  }
}

/**
 * 整库重建索引（从 frames.db 的 entries 原文派生）：清空 index.db 的 terms / trigrams / entities，
 * 逐条 live（committed 批次、非墓碑、textNorm 非空）重算词项 / 三元组 / 实体，最后刷新版本戳+水位。
 * 单一 `BEGIN IMMEDIATE` 索引事务：写锁在读取 rows 之前取得，rows、派生写入、版本戳、水位在同一
 * 原文快照里完成（防并发提交后只索引旧行却写新水位）；只收真正 committed 的批次。失败回滚抛错
 *（由调用方决定是否吞）；当前连接已在事务中时拒绝嵌套，不 BEGIN / ROLLBACK 外层事务。
 * block_notes 不在此列（不是逐条派生，另由脚本建）。
 * @param {import('node:sqlite').DatabaseSync} db
 * @param {{note?:string, now?:number, features?:object, custom?:{stopSingle?:string[]}, reason?:string}} [options]
 * @returns {{ok:boolean, entries:number, terms:number, entities:number, ms:number}}
 */
export function rebuildIndex(db, {
  note = '', now = Date.now(), features = ALL_FEATURES_ON,
  custom = {}, reason = 'rebuild',
} = {}) {
  const t0 = Date.now()
  const f = features ?? ALL_FEATURES_ON
  const extraStop = new Set(custom?.stopSingle ?? [])
  if (!db || typeof db.prepare !== 'function' || typeof db.exec !== 'function') {
    throw new Error('索引重建失败：数据库连接不可用')
  }
  let started = false
  try {
    // 外层已在事务中时直接拒绝（不碰外层事务）；更老的 node:sqlite 无 isTransaction 时，
    // BEGIN IMMEDIATE 的 'within a transaction' 错误发生在 started=true 之前，同样不会误回滚外层。
    if (db.isTransaction === true) throw new Error('当前连接已在事务中，拒绝嵌套重建')
    // 写锁必须先于 rows 读取：同一事务里 later 的 sourceSnapshot 不会被别的连接推进，
    // 否则 旧 rows + 新 watermark 会让 indexGate 误判健康。
    db.exec('BEGIN IMMEDIATE')
    started = true
    const rows = db.prepare(
      `SELECT e.rowid AS rid, e.entryId, e.frameId, e.textNorm, e.speaker
         FROM entries e
         JOIN frames f ON f.frameId = e.frameId
        WHERE e.tombstone = 0 AND e.textNorm IS NOT NULL AND e.textNorm != ''
          AND f.batchId IN (SELECT batchId FROM ingest_batches WHERE status = 'committed')
        ORDER BY e.rowid`,
    ).all()
    let terms = 0
    let entities = 0
    const writer = createWriter(db)
    db.exec(`DELETE FROM ${INDEX_ALIAS}.trigrams`)
    db.exec(`DELETE FROM ${INDEX_ALIAS}.entities`)
    db.exec(`DELETE FROM ${INDEX_ALIAS}.terms`)
    for (const row of rows) {
      const { termList, ents } = entryFacts(String(row.textNorm ?? ''), row.speaker ?? '', {
        entitiesEnabled: f.entitiesEnabled !== false,
        extraStop,
      })
      const written = writer.writeEntry(row.entryId, Number(row.rid), row.frameId, {
        textNorm: String(row.textNorm ?? ''),
        termList,
        ents,
        entitiesEnabled: f.entitiesEnabled !== false,
      })
      terms += written.terms
      entities += written.entities
    }
    // 版本戳 + 水位同一个索引事务里落；stampIndexBuilt 默认也会写水位，这里用自定义 batch/note。
    const stamped = stampIndexBuilt(db, { now, note, watermark: false })
    writeIndexWatermark(db, { batch: reason, now, note })
    if (!stamped) {
      // 版本戳写失败不阻断数据重建，但让调用方能看见（水位仍写）。
      writeIndexWatermark(db, { batch: reason, now, note: note ? `${note}·stamp-failed` : 'stamp-failed' })
    }
    db.exec('COMMIT')
    started = false
    return { ok: true, entries: rows.length, terms, entities, ms: Date.now() - t0 }
  } catch (error) {
    if (started) {
      try {
        db.exec('ROLLBACK')
      } catch {
        /* 回滚失败不掩盖原始错误 */
      }
    }
    throw new Error(`索引重建失败：${errText(error)}`)
  }
}

/**
 * 写侧自愈：gate 判 missing / stale、原文确实有条目时，从 frames.db 全量重建索引。
 * 不抛；version / busy 不自动重建（版本不符须显式重建，busy 交给下轮）。
 * @param {import('node:sqlite').DatabaseSync} db
 * @param {{features?:object, custom?:object, now?:number, note?:string}} [options]
 * @returns {{healed:boolean, gate?:object, result?:object, error?:string}}
 */
export function healIndexIfNeeded(db, {
  features = ALL_FEATURES_ON, custom = {}, now = Date.now(), note = 'derive-heal',
} = {}) {
  let gate
  try {
    gate = indexGate(db)
  } catch (error) {
    return { healed: false, error: errText(error) }
  }
  if (gate.ok) return { healed: false, gate }
  if (gate.code !== 'index-missing' && gate.code !== 'index-stale') return { healed: false, gate }
  const source = gate.source ?? {}
  const hasSource = Number(source.maxRowid ?? 0) > 0
  if (!hasSource) return { healed: false, gate }
  try {
    const result = rebuildIndex(db, { note, now, features, custom, reason: 'heal' })
    return { healed: true, gate, result }
  } catch (error) {
    return { healed: false, gate, error: errText(error) }
  }
}
