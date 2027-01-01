/**
 * derive/index-gate.js —— 派生段·索引使用前闸门（阶段 5 · T-167）。
 *
 * 读侧（hub 的 fast / exact 枝）在走索引前调一次 indexGate(db)：
 *   - 只读；轻量（不 COUNT entries，只读 index_meta 一小把键 + main meta['source.rev'] + MAX(entries.rowid)）；
 *   - 版本（分词口径 / 倒排结构 / 库布局）与水位（indexedThrough 对原文最新）任何一项不符 → 不走快枝，
 *     由调用方退慢路并把 code 放进 degraded（index-missing / index-stale / index-version / index-busy）。
 *
 * 优先级：index-missing（索引库 / 表 / 水位 / 倒排根本没有，或原文有条目而索引空）
 *       > index-version（rebuildNeeded / version / 规则不符）
 *       > index-stale（水位落后原文）
 *       > index-busy（库忙 / 锁住）
 *       > ok。
 *
 * 水位全量核对（entries / tombstones 计数）放报告口径（report.indexHealth），不在热路径做。
 */

import { INDEX_ALIAS } from '../../index-file.js'
import { INDEX_VERSION, INDEX_META_DEFAULTS } from './index-meta.js'
import { readIndexMetaMap, readSourceRev, readIndexedThrough } from './watermark.js'

/** 索引库必须具备的表；缺一张就当索引不可用（慢路）。block_notes 属可选（块注记缺席不算错）。 */
const REQUIRED_TABLES = ['index_meta', 'terms', 'trigrams', 'entities']
/** 版本 / 口径规则键：与 INDEX_META_DEFAULTS 比对。 */
const RULE_KEYS = ['index.version', 'index.termRule', 'index.trigramRule', 'index.termRef', 'index.layout']

const safeGet = (db, sql, ...params) => {
  try {
    return db.prepare(sql).get(...params) ?? null
  } catch {
    return null
  }
}

/** 索引库（ix）里现有的表名集合；没挂上 / 查不了给 null。 */
function indexTables(db) {
  try {
    const rows = db.prepare(`SELECT name FROM ${INDEX_ALIAS}.sqlite_master WHERE type = 'table'`).all()
    return new Set(rows.map((r) => String(r.name ?? '')))
  } catch {
    return null
  }
}

/** 索引 meta 里的口径规则（缺失键给 ''）。 */
export function indexRulesOf(metaMap) {
  const get = (key) => String(metaMap?.get?.(key) ?? '')
  const rules = {}
  for (const key of RULE_KEYS) rules[key] = get(key)
  return {
    version: rules['index.version'],
    termRule: rules['index.termRule'],
    trigramRule: rules['index.trigramRule'],
    termRef: rules['index.termRef'],
    layout: rules['index.layout'],
  }
}

/** 原文守卫：只取判定水位要用的轻量字段（版本号 + 最大行号），不做计数聚合。 */
export function readSourceGuard(db) {
  let maxRowid = 0
  const row = safeGet(db, 'SELECT COALESCE(MAX(rowid), 0) AS c FROM entries')
  if (row) {
    const n = Number(row.c)
    if (Number.isFinite(n)) maxRowid = n
  }
  return { rev: readSourceRev(db), maxRowid }
}

/**
 * 收尾刷新索引版本戳的条件（F2，0.6.1）：本批没有任何索引写失败（totals.indexFailed === 0），
 * 且此刻闸门是 ok。否则不 stamp——stampIndexBuilt 会连水位一起推进到当前原文，会把 index-stale 洗成 ok，
 * 快路就会命中旧索引漏新条目。
 * @param {import('node:sqlite').DatabaseSync} db
 * @param {{indexFailed?:number}|null|undefined} totals
 */
export function indexStampAllowed(db, totals) {
  return Number(totals?.indexFailed ?? 0) === 0 && indexGate(db).ok
}

/**
 * 索引使用前闸门（只读，不抛）。
 * @param {import('node:sqlite').DatabaseSync} db
 * @returns {{ok:boolean, code:string, reason:string, meta:Map<string,string>,
 *   source:{rev:number,maxRowid:number}, watermark:object|null}}
 */
export function indexGate(db) {
  const fail = (code, reason, extra = {}) => ({
    ok: false, code, reason,
    meta: extra.meta ?? new Map(),
    source: extra.source ?? { rev: 0, maxRowid: 0 },
    watermark: extra.watermark ?? null,
  })

  let source = { rev: 0, maxRowid: 0 }
  try {
    source = readSourceGuard(db)
    const tables = indexTables(db)
    if (!tables) return fail('index-missing', '索引库未挂载', { source })
    const missingTable = REQUIRED_TABLES.filter((t) => !tables.has(t))
    if (missingTable.length) {
      return fail('index-missing', `索引表缺失（${missingTable.join('、')}）`, { source })
    }
    const meta = readIndexMetaMap(db)
    const watermark = readIndexedThrough(db, meta)

    // 索引内容是否为空（有正文原文却一条倒排都没有 = 索引缺失；只有空壳条目的库倒排本来就该为空）。
    let hasTerm = false
    let hasLiveText = false
    if (source.maxRowid > 0) {
      hasTerm = Boolean(safeGet(db, `SELECT 1 AS x FROM ${INDEX_ALIAS}.terms LIMIT 1`))
      if (!hasTerm) {
        hasLiveText = Boolean(safeGet(
          db,
          `SELECT 1 AS x FROM entries e JOIN frames f ON f.frameId = e.frameId
            WHERE e.tombstone = 0 AND e.textNorm IS NOT NULL AND e.textNorm != ''
              AND f.batchId IN (SELECT batchId FROM ingest_batches WHERE status = 'committed')
            LIMIT 1`,
        ))
      }
    }

    // 1) 缺失（优先级最高，先于版本 / 水位判定）：原文有可检索正文，但索引空 / 无水位。
    if (source.maxRowid > 0 && !hasTerm && hasLiveText) {
      return fail('index-missing', watermark ? '倒排为空' : '索引缺失（无水位）', { meta, source, watermark })
    }
    if (source.maxRowid > 0 && !watermark) {
      return fail('index-missing', '索引水位缺失', { meta, source, watermark })
    }

    // 2) 版本 / 口径：rebuildNeeded 或 version / 规则与代码不符 → 不走快枝，等重建。
    const rebuildNeeded = String(meta.get('index.rebuildNeeded') ?? '').trim()
    if (rebuildNeeded) {
      return fail('index-version', `需重建（${rebuildNeeded}）`, { meta, source, watermark })
    }
    for (const key of RULE_KEYS) {
      const want = String(INDEX_META_DEFAULTS[key] ?? '')
      const got = String(meta.get(key) ?? '')
      if (key === 'index.version') {
        if (got !== String(INDEX_VERSION)) {
          return fail('index-version', `索引版本 v${got || '?'}≠v${INDEX_VERSION}`, { meta, source, watermark })
        }
      } else if (got !== want) {
        return fail('index-version', `索引口径不符（${key}=${got || '缺失'}）`, { meta, source, watermark })
      }
    }

    // 3) 空原文 + 无水位：等价于覆盖空集（版本仍须相符，故放在版本判定之后）。
    if (!watermark) {
      return { ok: true, code: '', reason: '', meta, source, watermark: null }
    }

    // 4) 落后：原文版本号 / 最大行号与水位不一致。
    if (Number(watermark.rev) !== source.rev || Number(watermark.maxRowid ?? 0) !== source.maxRowid) {
      return fail('index-stale', '索引水位落后原文', { meta, source, watermark })
    }

    return { ok: true, code: '', reason: '', meta, source, watermark }
  } catch (error) {
    const msg = String(error?.message ?? error)
    const code = /busy|locked/i.test(msg) ? 'index-busy' : 'index-missing'
    return fail(code, msg.slice(0, 160), { source })
  }
}
