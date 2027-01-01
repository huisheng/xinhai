/**
 * derive/maintenance.js —— 派生段·存量回填（归簇键 clusterId 补齐 / 三字组存量补算）。
 *
 * 都是幂等增量写：只补 NULL / 缺派生的行；不整表重写。可延迟到开库后异步跑（boot 装载延迟触发）。
 */

import { trigrams } from './normalize.js'
import { indexGate } from './index-gate.js'
import { yieldToEventLoop, normalizeYieldEvery } from '../../yield.js'

/**
 * 归簇键（O-7 口径①：只归完全重复）：同会话正文 textHash 相同 → 同一簇。
 * 无 textHash / 空正文壳返回 null，不参与归簇折叠。近重复（不同措辞复述）留待样本够后再上。
 */
export function clusterKey(sessionId, textHash) {
  if (!textHash) return null
  return `c_${sessionId}:${textHash}`
}

/**
 * 存量回填：把 clusterId 仍为 null 的正文条目按 (sessionId, textHash) 补归簇键。
 * 幂等；空正文思考壳不参与。仅补 NULL 行，已落键的不重写。
 */
export function recluster(db) {
  db.prepare(
    `UPDATE entries
       SET clusterId = 'c_' || sessionId || ':' || textHash
     WHERE clusterId IS NULL AND tombstone = 0
       AND textNorm != '' AND textHash IS NOT NULL AND textHash != ''`,
  ).run()
}

/**
 * 三元组存量回填：给入库时还没预存 trigrams 的正文条目按 textNorm 补算入库。
 * 幂等；只补 trigrams 表无记录的条目，已落三元组的不重写。空正文壳不参与。
 */
export function backfillTrigrams(db) {
  // 阶段 5：索引缺失 / 版本不符 / 水位落后时不往 index.db 里补写（半套索引比没有更糟）；
  // 调用方 boot 的定时回填和 scripts 都可安全跳过；索引重建由 rebuildIndex / ingest 自愈负责。
  const gate = indexGate(db)
  if (!gate.ok) return { backfilled: 0, terms: 0, skipped: true, gate: gate.code }
  const rows = db.prepare(
    `SELECT rowid AS rid, textNorm FROM entries
      WHERE tombstone = 0 AND textNorm != ''
        AND NOT EXISTS (SELECT 1 FROM trigrams WHERE entry = entries.rowid)`,
  ).all()
  if (rows.length === 0) return { backfilled: 0, terms: 0 }
  const insert = db.prepare('INSERT OR IGNORE INTO trigrams (term, entry) VALUES (?,?)')
  let terms = 0
  for (const row of rows) {
    for (const tri of trigrams(row.textNorm)) {
      terms += insert.run(tri, row.rid).changes
    }
  }
  return { backfilled: rows.length, terms }
}

/**
 * T-54：异步版三元组存量回填——语义 / 返回值与同步 backfillTrigrams 一致，
 * 每处理 batchSize 条后主动让出一轮事件循环，避免大库回填占住事件循环。
 * @param {object} db
 * @param {{batchSize?:number, yieldEvery?:number, yieldFn?:Function}} [opts]
 */
export async function backfillTrigramsAsync(db, opts = {}) {
  const yieldFn = opts.yieldFn ?? yieldToEventLoop
  const every = normalizeYieldEvery(opts.yieldEvery ?? opts.batchSize, 200)
  const gate = indexGate(db)
  if (!gate.ok) return { backfilled: 0, terms: 0, skipped: true, gate: gate.code }
  const rows = db.prepare(
    `SELECT rowid AS rid, textNorm FROM entries
      WHERE tombstone = 0 AND textNorm != ''
        AND NOT EXISTS (SELECT 1 FROM trigrams WHERE entry = entries.rowid)`,
  ).all()
  if (rows.length === 0) return { backfilled: 0, terms: 0 }
  const insert = db.prepare('INSERT OR IGNORE INTO trigrams (term, entry) VALUES (?,?)')
  let terms = 0
  let sinceYield = 0
  for (const row of rows) {
    for (const tri of trigrams(row.textNorm)) {
      terms += insert.run(tri, row.rid).changes
    }
    sinceYield++
    if (sinceYield >= every) {
      sinceYield = 0
      await yieldFn()
    }
  }
  return { backfilled: rows.length, terms }
}
