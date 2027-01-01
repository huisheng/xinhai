/**
 * derive/watermark.js —— 派生段·索引写序与水位（阶段 5 · T-167）。
 *
 * 写序（两库不能同事务原子）：
 *   1. 先写原文（frames.db：frames / entries / sidecar / ingest_batches / 墓碑），事务里顺手
 *      把 `meta['source.rev']` +1（同一事务提交，原文每动一次改动数必增）；
 *   2. 再写索引（index.db：terms / trigrams / entities），同一个索引事务里落水位
 *      `index_meta['indexedThrough']`（JSON：{rev,entries,maxRowid,tombstones,batch,seq,at}）。
 * 崩在两者之间 → 水位落后原文 → 读侧用前比对判 `index-stale` 走慢路；下次 derive 自愈重建。
 *
 * 水位口径：
 *   - rev：原文改动版本号（frames.db meta['source.rev']，只在影响索引的原文写事务里 +1）；
 *   - entries / maxRowid / tombstones：随原文条目的行数 / 最大 rowid / 墓碑数，补 rev 之外的
 *     结构性核对（外部脚本直接改行也能被看出来）；
 *   - batch / seq：覆盖到的批次与 seq（可读性 / 排障用，不是判定键）。
 */

import { INDEX_ALIAS } from '../../index-file.js'

/** 原文改动版本号（frames.db meta）。 */
export const SOURCE_REV_KEY = 'source.rev'
/** 水位键（index.db index_meta）：规范口径名 `indexedThrough`。 */
export const INDEXED_THROUGH_KEY = 'indexedThrough'
/**
 * 旧库兼容键：0.6.0 落码初期曾与规范键同值双写（`index.*` 命名族）。
 * 现只保留只读回退（readIndexedThrough 先读规范键、再读它），不再写入。
 */
export const INDEXED_THROUGH_ALIAS_KEY = 'index.indexedThrough'

function safeGet(db, sql, ...params) {
  try {
    return db.prepare(sql).get(...params) ?? null
  } catch {
    return null
  }
}

function safeCount(db, sql, ...params) {
  const row = safeGet(db, sql, ...params)
  const n = row ? Number(row.c ?? 0) : 0
  return Number.isFinite(n) ? n : 0
}

/** 索引 meta 表全量（key → value）；索引库没挂上 / 表不存在给空 Map。 */
export function readIndexMetaMap(db) {
  const out = new Map()
  try {
    const rows = db.prepare(`SELECT key, value FROM ${INDEX_ALIAS}.index_meta`).all()
    for (const r of rows) out.set(String(r.key), String(r.value ?? ''))
  } catch {
    /* 索引缺失 / 老库未迁：当空元信息，由 gate 判 index-missing */
  }
  return out
}

/** 原文改动版本号（取不到当 0；老库没有该键也是 0）。 */
export function readSourceRev(db) {
  const row = safeGet(db, 'SELECT value FROM meta WHERE key = ?', SOURCE_REV_KEY)
  const n = Number(row?.value ?? 0)
  return Number.isFinite(n) ? n : 0
}

/**
 * 原文改动版本号 +1（必须在 frames.db 的写事务内调，和原文改动同进同退）。
 * @returns {number} 新版本号
 */
export function bumpSourceRev(db, delta = 1) {
  const next = readSourceRev(db) + Math.max(0, Number(delta) || 0)
  db.prepare('INSERT INTO meta (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value')
    .run(SOURCE_REV_KEY, String(next))
  return next
}

/**
 * 原文当前快照（判定水位是否覆盖到原文最新）。只读。
 * @returns {{rev:number, entries:number, maxRowid:number, tombstones:number}}
 */
export function sourceSnapshot(db) {
  return {
    rev: readSourceRev(db),
    entries: safeCount(db, 'SELECT COUNT(*) AS c FROM entries'),
    maxRowid: safeCount(db, 'SELECT COALESCE(MAX(rowid), 0) AS c FROM entries'),
    tombstones: safeCount(db, 'SELECT COUNT(*) AS c FROM entries WHERE tombstone = 1'),
  }
}

/**
 * 读水位。返回解析后的对象；缺失 / 坏 JSON 返回 null（由 gate / 报表按缺失或落后处理）。
 * @param {object} [metaMap] 已读好的索引 meta（热路径少查一次 index_meta）
 */
export function readIndexedThrough(db, metaMap = null) {
  const map = metaMap ?? readIndexMetaMap(db)
  const raw = map.get(INDEXED_THROUGH_KEY) ?? map.get(INDEXED_THROUGH_ALIAS_KEY) ?? ''
  if (!raw) return null
  try {
    const obj = JSON.parse(raw)
    return obj && typeof obj === 'object' && !Array.isArray(obj) ? obj : null
  } catch {
    return null
  }
}

/** 当前水位覆盖的原文快照是否与 source 一致；返回差异键列表。 */
export function watermarkDiffs(watermark, source) {
  if (!watermark || typeof watermark !== 'object') return ['watermark']
  const diffs = []
  for (const key of ['rev', 'entries', 'maxRowid', 'tombstones']) {
    if (Number(watermark[key] ?? NaN) !== Number(source?.[key] ?? NaN)) diffs.push(key)
  }
  return diffs
}

/**
 * 写水位：以当前原文快照为准，把覆盖到的批次 / seq 一并记下。必须在索引写事务内调。
 * 只写规范键 `indexedThrough`（旧库同值的 `index.indexedThrough` 仅保留只读回退，不再写）。
 */
export function writeIndexWatermark(db, { batch = '', seq = null, now = Date.now(), note = '' } = {}) {
  const snap = sourceSnapshot(db)
  const payload = {
    ...snap,
    batch: String(batch ?? ''),
    seq: Number.isFinite(Number(seq)) && seq !== null ? Number(seq) : null,
    at: new Date(now).toISOString(),
  }
  if (note) payload.note = String(note).slice(0, 120)
  const text = JSON.stringify(payload)
  const up = db.prepare(
    `INSERT INTO ${INDEX_ALIAS}.index_meta (key, value) VALUES (?, ?)
     ON CONFLICT(key) DO UPDATE SET value = excluded.value`,
  )
  up.run(INDEXED_THROUGH_KEY, text)
  return payload
}
