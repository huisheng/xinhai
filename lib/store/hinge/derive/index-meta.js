/**
 * derive/index-meta.js —— 派生段·索引元信息与存量迁移（阶段 5 · T-167：索引落独立 index.db）。
 *
 * 边界：raw/db/ 只留 DDL / 连接 / 原子写；索引元信息、倒排行号迁移、旧库 index.db 拆分迁移
 * 都是**数据迁移**，归派生段。原始库连接在 raw/db，由 hinge/index.js 接线在开库后调用。
 *
 * 索引元信息存 index.db 的 `index_meta(key, value)`（原 frames.db `meta` 里的 `index.*` 键）；
 * 水位（indexedThrough）在 watermark.js，写序见 watermark.js 顶部说明。
 */

import { INDEX_ALIAS } from '../../index-file.js'
import { readIndexMetaMap, writeIndexWatermark } from './watermark.js'

/** 当前连接里是否有 `ix`（索引库）挂载。 */
function hasIndexSchema(db) {
  try {
    return db.prepare('PRAGMA database_list').all().some((r) => String(r.name ?? '') === INDEX_ALIAS)
  } catch {
    return false
  }
}

const tableCols = (db, name, schema) => {
  try {
    const prefix = schema ? `${schema}.` : ''
    return db.prepare(`PRAGMA ${prefix}table_info(${name})`).all().map((r) => String(r.name ?? ''))
  } catch {
    return []
  }
}

const countRows = (db, name, schema = INDEX_ALIAS) => {
  try {
    return Number(db.prepare(`SELECT COUNT(*) AS c FROM ${schema}.${name}`).get()?.c ?? 0)
  } catch {
    return 0
  }
}

/** 选倒排迁移的目标 schema：优先 main（尚未拆库的老库），否则 ix（拆库后）。 */
function pickMigrateSchema(db) {
  const mainCols = tableCols(db, 'terms', 'main')
  if (mainCols.includes('entryId')) return 'main'
  if (hasIndexSchema(db)) {
    const ixCols = tableCols(db, 'terms', INDEX_ALIAS)
    if (ixCols.includes('entryId')) return INDEX_ALIAS
    if (ixCols.length > 0) return INDEX_ALIAS
  }
  return 'main'
}

/**
 * v3 → v4 增量迁移（T-108）：terms / trigrams 的 `entryId` 文本列换成 `entry` 整型（entries.rowid）。
 *
 * - 幂等：表里没有 `entryId` 列（新库 / 已迁过）直接返回，不动数据。
 * - 原子：建新表 → 关联回填 → 丢旧表 → 改名，全过程一个事务，失败整体回滚，不留半套。
 * - 指向已删条目的孤儿词项在回填时自然落不进来（JOIN 打空），等于顺手清掉，不影响检索。
 * - 不自动 VACUUM：迁移后旧页只是标记空闲，体积要到 VACUUM 才真正回落，交主人显式触发。
 * - 阶段 5 起倒排在 index.db（ATTACH 为 ix）：带 schema 前缀操作；直接开裸库时仍走 main。
 * @returns {{migrated:boolean, reason?:string, terms?:number, termsBefore?:number, trigrams?:number, trigramsBefore?:number, ms?:number}}
 */
export function migrateTermEntryToRowid(db, { schema = null } = {}) {
  const s = schema ?? pickMigrateSchema(db)
  const q = (name) => `${s}.${name}`
  const termCols = tableCols(db, 'terms', s)
  if (termCols.length === 0) return { migrated: false, reason: 'no-terms-table' }
  if (!termCols.includes('entryId')) return { migrated: false, reason: 'already-rowid' }

  const t0 = Date.now()
  const termsBefore = countRows(db, 'terms', s)
  const trigramsBefore = countRows(db, 'trigrams', s)
  db.exec('BEGIN')
  try {
    db.exec(`DROP TABLE IF EXISTS ${q('terms_v4')}`)
    db.exec(`CREATE TABLE ${q('terms_v4')} (term TEXT, entry INTEGER, tf INTEGER DEFAULT 1, PRIMARY KEY (term, entry))`)
    db.exec(`INSERT INTO ${q('terms_v4')} (term, entry, tf)
             SELECT t.term, e.rowid, t.tf FROM ${q('terms')} t JOIN entries e ON e.entryId = t.entryId`)
    db.exec(`DROP TABLE ${q('terms')}`)
    db.exec(`ALTER TABLE ${q('terms_v4')} RENAME TO terms`)

    let trigramsLeft = null
    const triCols = tableCols(db, 'trigrams', s)
    if (triCols.includes('entryId')) {
      db.exec(`DROP TABLE IF EXISTS ${q('trigrams_v4')}`)
      db.exec(`CREATE TABLE ${q('trigrams_v4')} (term TEXT, entry INTEGER, PRIMARY KEY (term, entry))`)
      db.exec(`INSERT INTO ${q('trigrams_v4')} (term, entry)
               SELECT t.term, e.rowid FROM ${q('trigrams')} t JOIN entries e ON e.entryId = t.entryId`)
      db.exec(`DROP TABLE ${q('trigrams')}`)
      db.exec(`ALTER TABLE ${q('trigrams_v4')} RENAME TO trigrams`)
      trigramsLeft = countRows(db, 'trigrams', s)
    }
    // DROP TABLE 会把旧表上的索引一起带走。initSchema 在本进程早于迁移跑过、不会回头补，
    // 所以这里必须就地重建——否则升级后首个进程的检索 / 删除会退化成百万行全表扫。
    // 索引名带 schema 前缀：未限定的 CREATE INDEX 会建到 main，而 main 已没有这些表。
    db.exec(`CREATE INDEX IF NOT EXISTS ${q('idx_terms_term')} ON terms(term)`)
    db.exec(`CREATE INDEX IF NOT EXISTS ${q('idx_terms_entry')} ON terms(entry)`)
    db.exec(`CREATE INDEX IF NOT EXISTS ${q('idx_trigrams_entry')} ON trigrams(entry)`)
    db.exec('COMMIT')
    return {
      migrated: true,
      terms: countRows(db, 'terms', s),
      termsBefore,
      trigrams: trigramsLeft,
      trigramsBefore,
      ms: Date.now() - t0,
    }
  } catch (error) {
    try {
      db.exec('ROLLBACK')
    } catch {
      /* 回滚失败就交给上层报错，不吞原始错误 */
    }
    throw new Error(`v3→v4 倒排行号迁移失败：${String(error?.message ?? error).slice(0, 160)}`)
  }
}

/**
 * 旧库拆分迁移（阶段 5 · T-167）：把仍在 frames.db（main）里的索引表与 `index.*` 元信息搬进 index.db。
 *
 * - 旧库首次打开时自动跑：main 的 terms / trigrams / entities / block_notes 按列交集搬进 ix，
 *   main 的 `meta` 里 `index.*` 键搬进 `ix.index_meta`；搬完删掉 main 里的旧表 / 旧键。
 * - 幂等：main 里没有这些表 / 键就什么都不做（返回 migrated:false）。
 * - v3 的 entryId 文本列先在 main 就地迁成 rowid（沿用 migrateTermEntryToRowid），再整体搬；
 *   返回的 `rowid` 就是本次（或上次）倒排迁移的状态，openDb 把它挂到 store.migration 上。
 * - 必须在 initSchema（main）+ initIndexSchema（ix）之后调。
 * @returns {{migrated:boolean, reason?:string, tables?:string[], metaKeys?:number, rowid?:object, ms?:number}}
 */
export function migrateIndexToFile(db) {
  const t0 = Date.now()
  if (!hasIndexSchema(db)) {
    return { migrated: false, reason: 'no-index-attached', tables: [], metaKeys: 0, rowid: migrateTermEntryToRowid(db) }
  }
  const legacyTables = ['terms', 'trigrams', 'entities', 'block_notes']
    .filter((t) => tableCols(db, t, 'main').length > 0)
  let legacyMetaKeys = []
  try {
    legacyMetaKeys = db.prepare("SELECT key, value FROM meta WHERE key LIKE 'index.%'").all()
      .map((r) => [String(r.key), String(r.value ?? '')])
  } catch {
    legacyMetaKeys = []
  }

  // 先在 main 上把 v3 倒排迁成 rowid（旧表还在 main，ix 里同名表此时是空的新结构）。
  let rowid = null
  if (legacyTables.includes('terms')) {
    rowid = migrateTermEntryToRowid(db, { schema: 'main' })
  }

  if (legacyTables.length === 0 && legacyMetaKeys.length === 0) {
    // 已拆过 / 新库：给 openDb 一个稳定的 migration 口径（新库 / 已迁库都报 already-rowid）。
    if (!rowid) rowid = migrateTermEntryToRowid(db, { schema: INDEX_ALIAS })
    return { migrated: false, reason: 'nothing-to-move', tables: [], metaKeys: 0, rowid, ms: Date.now() - t0 }
  }

  db.exec('BEGIN')
  try {
    for (const table of legacyTables) {
      const srcCols = tableCols(db, table, 'main')
      const dstCols = tableCols(db, table, INDEX_ALIAS)
      const common = dstCols.filter((c) => srcCols.includes(c))
      if (common.length > 0) {
        const cols = common.join(', ')
        db.exec(`INSERT INTO ${INDEX_ALIAS}.${table} (${cols}) SELECT ${cols} FROM main.${table}`)
      }
      db.exec(`DROP TABLE main.${table}`)
    }
    const upMeta = db.prepare(
      `INSERT INTO ${INDEX_ALIAS}.index_meta (key, value) VALUES (?, ?)
       ON CONFLICT(key) DO UPDATE SET value = excluded.value`,
    )
    for (const [key, value] of legacyMetaKeys) upMeta.run(key, value)
    if (legacyMetaKeys.length > 0) {
      db.prepare("DELETE FROM meta WHERE key LIKE 'index.%'").run()
    }
    db.exec('COMMIT')
  } catch (error) {
    try {
      db.exec('ROLLBACK')
    } catch {
      /* 回滚失败交给上层 */
    }
    throw new Error(`索引拆库迁移失败：${String(error?.message ?? error).slice(0, 160)}`)
  }

  return {
    migrated: true,
    tables: legacyTables,
    metaKeys: legacyMetaKeys.length,
    rowid,
    ms: Date.now() - t0,
  }
}

/**
 * 索引口径版本戳（T-111）。只写 index_meta 元数据，零检索行为变化、不加每次查询开销。
 *
 * 为什么要：分词口径 / 切分粒度 / 倒排结构现在都没有版本戳，将来换口径分不清
 * 「这份索引是按哪一版建的」，也就做不到重建与回退。embedding 模型名与维度先留空不填
 * （现在没有向量，不预建、不引依赖）。
 *
 * 口径：版本字段首建即定，**之后不被新代码静默改写**——代码版本与库里版本不一致时只写
 * `index.rebuildNeeded=1` 提示重建，不覆盖原值（防「静默漂移」）。真重建完成后由
 * `stampIndexBuilt()` 才刷新版本与时间。索引拆到 index.db 后，口径键多一个 `index.layout`。
 */
export const INDEX_VERSION = 1

export const INDEX_META_DEFAULTS = {
  'index.version': String(INDEX_VERSION),
  'index.termRule': 'cjk-stop-single+uni+bigram/v1',
  'index.trigramRule': 'cjk-3gram/v1',
  'index.termRef': 'entries.rowid/v4',
  'index.layout': 'index.db/v1',
  // 预留审计键，不是向量功能；当前检索不读也不生成嵌入
  'index.embeddingModel': '',
  'index.embeddingDim': '',
}

/** 首次建库补齐版本戳；版本不符只打 rebuildNeeded 标记，不改原值。幂等、失败不阻断。 */
export function ensureIndexMeta(db, { rebuild = false, now = Date.now() } = {}) {
  try {
    const cur = readIndexMetaMap(db)
    const ins = db.prepare(`INSERT OR IGNORE INTO ${INDEX_ALIAS}.index_meta (key, value) VALUES (?,?)`)
    for (const [k, v] of Object.entries(INDEX_META_DEFAULTS)) {
      if (!cur.has(k)) ins.run(k, v)
    }
    const stamped = Number(cur.get('index.version') ?? INDEX_VERSION)
    if (stamped !== INDEX_VERSION) {
      db.prepare(
        `INSERT INTO ${INDEX_ALIAS}.index_meta (key, value) VALUES ('index.rebuildNeeded', ?)
         ON CONFLICT(key) DO UPDATE SET value = excluded.value`,
      ).run(`code v${INDEX_VERSION} ≠ index v${stamped}`)
    }
    if (rebuild || !cur.has('index.builtAt')) stampIndexBuilt(db, { now, watermark: false })
  } catch {
    /* 元数据写失败不影响检索 */
  }
}

/**
 * 真做完重建（迁移 / 全量重导 / 从冷存重建）后调用：刷新版本戳与时间，并默认把水位
 * 覆盖到当前原文（水位与版本戳在同一个索引事务里落）。
 * `watermark:false` 只补版本戳不碰水位（ensureIndexMeta 首建时用，避免把空索引标成已覆盖有原文的库）。
 */
export function stampIndexBuilt(db, { now = Date.now(), note = '', watermark = true } = {}) {
  try {
    const up = db.prepare(
      `INSERT INTO ${INDEX_ALIAS}.index_meta (key, value) VALUES (?,?)
       ON CONFLICT(key) DO UPDATE SET value = excluded.value`,
    )
    for (const [k, v] of Object.entries({ ...INDEX_META_DEFAULTS, 'index.version': String(INDEX_VERSION) })) up.run(k, v)
    up.run('index.builtAt', new Date(now).toISOString())
    if (note) up.run('index.builtNote', String(note).slice(0, 120))
    db.prepare(`DELETE FROM ${INDEX_ALIAS}.index_meta WHERE key = 'index.rebuildNeeded'`).run()
    if (watermark) writeIndexWatermark(db, { batch: 'stamp', now, note })
    return true
  } catch {
    return false
  }
}
