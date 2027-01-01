/**
 * gc.js —— 冷存清理 + 库级级联删除 + 只读诊断口（批次 5 · N8 / N4 / N5）。
 *
 * 中立内核：路径由适配层传入，不绑宿主。贯穿基准：
 *  - 删除默认 dry-run，不真删；`withEntries` 默认 false，库条目连带删除必须显式带参并提醒不可恢复；
 *  - 自动档只清冷存副本，绝不删库内条目；库条目连带删除只能主人手动显式带参触发；
 *  - 能设开关设开关、能提醒提醒，不替主人选。
 */

import { readdirSync, statSync, existsSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { SCHEMA_VERSION } from '../raw/db/schema.js'
import { refreshLibraryMeta } from '../state.js'
import { bumpSourceRev, writeIndexWatermark } from './derive/watermark.js'
import { healIndexIfNeeded } from './derive/index-sync.js'
import { indexGate } from './derive/index-gate.js'
import { resolveWithinRoot, isWithinRootRealSync } from '../path-guard.js'

const DAY_MS = 24 * 60 * 60 * 1000

const round2 = (n) => Math.round(n * 100) / 100

/** 占位符列表：IN (?,?,...)。 */
const inClause = (list) => list.map(() => '?').join(',')

/** 递归汇总一个 cold 会话目录的大小 / 最新 mtime / 文件数；不可读跳过。 */
function summarizeDir(dir) {
  let size = 0
  let mtimeMs = 0
  let files = 0
  const walk = (d) => {
    for (const f of readdirSync(d, { withFileTypes: true })) {
      const p = join(d, f.name)
      if (f.isDirectory()) { walk(p); continue }
      try {
        const st = statSync(p)
        size += st.size
        mtimeMs = Math.max(mtimeMs, st.mtimeMs)
        files++
      } catch { /* 单文件 stat 失败不计入 */ }
    }
  }
  walk(dir)
  return { size, mtimeMs, files }
}

/**
 * 扫描 cold 根目录下每个会话目录。
 * @param {string} coldDir
 * @returns {{sessionId:string, dir:string, size:number, mtimeMs:number, files:number}[]}
 */
export function scanCold(coldDir) {
  const out = []
  let entries = []
  try {
    entries = readdirSync(coldDir, { withFileTypes: true })
  } catch {
    return out
  }
  for (const e of entries) {
    if (!e.isDirectory()) continue
    const dir = join(coldDir, e.name)
    let summary = { size: 0, mtimeMs: 0, files: 0 }
    try { summary = summarizeDir(dir) } catch { /* 目录不可读跳过 */ }
    out.push({ sessionId: e.name, dir, ...summary })
  }
  return out
}

/** 各会话库内 committed 非墓碑条目数 / 帧数；查询失败回空表。 */
function dbSessionCounts(db) {
  const map = new Map()
  if (!db) return map
  try {
    const entries = db
      .prepare(
        `SELECT e.sessionId, COUNT(*) c
           FROM entries e JOIN frames f ON f.frameId = e.frameId
          WHERE e.tombstone = 0
            AND f.batchId IN (SELECT batchId FROM ingest_batches WHERE status='committed')
          GROUP BY e.sessionId`,
      )
      .all()
    for (const r of entries) map.set(r.sessionId, { entries: Number(r.c), frames: 0 })
    const frames = db.prepare('SELECT sessionId, COUNT(*) c FROM frames GROUP BY sessionId').all()
    for (const r of frames) {
      const g = map.get(r.sessionId) ?? { entries: 0, frames: 0 }
      g.frames = Number(r.c)
      map.set(r.sessionId, g)
    }
  } catch { /* 库不可读时计数留 0，不阻断冷存计划 */ }
  return map
}

/**
 * 清理候选计划（纯计算，不删任何东西）。
 * - `session` 指定：只取该会话；
 * - `olderThanDays` > 0：只取 mtime 早于 cutoff 的会话；
 * - `maxBytesMb` > 0：候选总量超阈值时从最旧往上删到线以下；日期与大小条件取交集。
 * @param {Array} rows scanCold 结果
 * @param {object} db 帧库句柄（可空，计数留 0）
 * @param {{olderThanDays?:number, maxBytesMb?:number, session?:string, now?:number}} opts
 */
export function planGc(rows, db, { olderThanDays = 0, maxBytesMb = 0, session = '', now = Date.now() } = {}) {
  const counts = dbSessionCounts(db)
  let candidates = rows.map((r) => {
    const c = counts.get(r.sessionId) ?? { entries: 0, frames: 0 }
    return { ...r, entryCount: c.entries, frameCount: c.frames }
  })

  if (session) candidates = candidates.filter((r) => r.sessionId === session)

  if (olderThanDays > 0) {
    const cutoff = now - olderThanDays * DAY_MS
    candidates = candidates.filter((r) => r.mtimeMs < cutoff)
  }

  if (maxBytesMb > 0) {
    const threshold = maxBytesMb * 1024 * 1024
    const sorted = [...candidates].sort((a, b) => a.mtimeMs - b.mtimeMs)
    let total = sorted.reduce((s, r) => s + r.size, 0)
    if (total > threshold) {
      // 超阈值：从最旧往上删到线以下；剪下的进候选，保留较新的。
      const pruned = []
      for (const r of sorted) {
        if (total <= threshold) break
        pruned.push(r)
        total -= r.size
      }
      candidates = pruned
    } else {
      // 未超阈值：大小条件不触发清理，候选置空（与日期条件取交集；不因日期命中就整集进清理）。
      candidates = []
    }
  }

  const totalBytes = candidates.reduce((s, r) => s + r.size, 0)
  return { candidates, totalBytes, releasedBytes: totalBytes }
}

/**
 * 校验会话目录仍落在 coldDir 内：拒绝绝对路径、`..` 越界段；归一后路径必须是 coldDir 的直属 / 子级。
 * 返回安全绝对路径；不合规返回 null（调用方不得删除）。
 */
function safeColdTarget(coldDir, sid) {
  if (typeof sid !== 'string' || !sid.trim()) return null
  const target = resolveWithinRoot(coldDir, sid)
  if (!target) return null
  if (!isWithinRootRealSync(coldDir, target)) return null
  return target
}

/**
 * 真删候选会话的 cold 目录。返回已删 / 缺失 / 拒绝清单（目录缺失不报错，单列；越界输入拒绝且不删）。
 * @param {string} coldDir
 * @param {string[]} sessionIds
 */
export function pruneCold(coldDir, sessionIds) {
  const removed = []
  const missing = []
  const failed = []
  const rejected = []
  for (const sid of sessionIds) {
    const dir = safeColdTarget(coldDir, sid)
    if (!dir) { rejected.push(sid); continue }
    if (!existsSync(dir)) { missing.push(sid); continue }
    try {
      rmSync(dir, { recursive: true, force: true })
      removed.push(sid)
    } catch (err) {
      // 删不掉≠不存在：原来一律归进 missing，报告里看着像"本来就没有"。
      failed.push({ id: sid, error: String(err?.message ?? err).slice(0, 120) })
    }
  }
  return { removed, missing, failed, rejected }
}

/**
 * 采集收尾的自动清冷存（T-157）：删文件的动作留在存储侧，装载入口只发「这一轮采完了」这个信号。
 *
 * 行为与原先挂在采集收尾里那段一致：只清 cold 副本，绝不连带删库内条目；结果走日志，不进会话出口。
 * @param {object} db 现役帧库
 * @param {{cold?:string}} paths 适配层给的路径（只认 cold）
 * @param {{autoGcEnabled?:boolean, gcOlderDays?:number, gcMaxBytesMb?:number}} gcCfg
 * @param {{info?:(msg:string)=>void, warn?:(msg:string)=>void}} [log]
 * @returns {{ran:boolean, removed:number, releasedBytes:number, candidates:number, reason?:string}}
 */
export function autoGcAfterCollect(db, paths = {}, gcCfg = {}, log = {}) {
  const out = { ran: false, removed: 0, releasedBytes: 0, candidates: 0 }
  if (!gcCfg?.autoGcEnabled) { out.reason = 'disabled'; return out }
  if (!db || !paths?.cold) { out.reason = 'no-db-or-cold'; return out }
  out.ran = true
  try {
    const rows = scanCold(paths.cold)
    const plan = planGc(rows, db, {
      olderThanDays: gcCfg.gcOlderDays,
      maxBytesMb: gcCfg.gcMaxBytesMb,
    })
    out.candidates = plan.candidates.length
    if (plan.candidates.length > 0) {
      const pruned = pruneCold(paths.cold, plan.candidates.map((c) => c.sessionId))
      out.removed = pruned.removed.length
      out.releasedBytes = plan.releasedBytes
      const mb = (plan.releasedBytes / 1024 / 1024).toFixed(2)
      log.info?.(`自动清冷存 ${pruned.removed.length} 份，释放 ${mb} MB；库内条目未自动删除。`)
    }
  } catch (error) {
    out.reason = 'failed'
    log.warn?.(`自动冷存清理失败：${String(error?.message ?? error).slice(0, 120)}`)
  }
  return out
}

/**
 * 级联删库内指定会话数据：entries → terms / entities / sidecar / recalls → frames → ingest_batches。
 * 仅在主人手动显式 `withEntries` 时调用；自动档绝不走这里。
 * @param {object} db
 * @param {string[]} sessionIds
 * @param {{features?:object, custom?:object}} [options] 写侧自愈重建索引时沿用的特征开关与自定义词表
 *   （GLM 审核 2026-12-31 第 2 项：不传则按默认规则重建，与增量索引口径不一致）
 */
export function deleteEntries(db, sessionIds, options = {}) {
  const ids = [...new Set((sessionIds ?? []).filter(Boolean))]
  const empty = { entries: 0, terms: 0, entities: 0, sidecar: 0, recalls: 0, frames: 0, batches: 0 }
  if (ids.length === 0) return empty

  // 写侧自愈：删之前先把索引补齐（缺失 / 落后），否则索引段删完再写水位会把旧缺口「洗白」成已覆盖。
  let indexReady = false
  try {
    healIndexIfNeeded(db, { features: options.features, custom: options.custom, now: Date.now(), note: 'gc-heal' })
    indexReady = Boolean(indexGate(db).ok)
  } catch {
    /* 自愈失败：照常删原文，索引段不写水位 */
  }

  const entryRows = db.prepare(`SELECT entryId, rowid AS rid FROM entries WHERE sessionId IN (${inClause(ids)})`).all(...ids)
  const frameRows = db.prepare(`SELECT frameId FROM frames WHERE sessionId IN (${inClause(ids)})`).all(...ids)
  const entryIds = entryRows.map((r) => r.entryId)
  const rowIds = entryRows.map((r) => Number(r.rid))
  const frameIds = frameRows.map((r) => r.frameId)

  const runDel = (sql, list) => {
    if (list.length === 0) return 0
    const info = db.prepare(sql).run(...list)
    return Number(info?.changes ?? 0)
  }

  const counts = { ...empty }
  // 阶段 5 写序（T-167）：先原文（frames.db）单事务删 sidecar / recalls / entries / frames / batches + bump 原文版本号；
  // 中途失败整体回滚（不留半删状态）；索引（terms / trigrams / entities）随后在 index.db 事务里清 + 落水位。
  db.exec('BEGIN')
  try {
    counts.sidecar = entryIds.length
      ? runDel(`DELETE FROM sidecar WHERE entryId IN (${inClause(entryIds)})`, entryIds) : 0
    counts.recalls = entryIds.length
      ? runDel(`DELETE FROM recalls WHERE refType = 'entry' AND refId IN (${inClause(entryIds)})`, entryIds) : 0
    counts.entries = runDel(`DELETE FROM entries WHERE sessionId IN (${inClause(ids)})`, ids)
    counts.frames = runDel(`DELETE FROM frames WHERE sessionId IN (${inClause(ids)})`, ids)
    counts.batches = runDel(`DELETE FROM ingest_batches WHERE sessionId IN (${inClause(ids)})`, ids)
    bumpSourceRev(db)
    db.exec('COMMIT')
  } catch (err) {
    try { db.exec('ROLLBACK') } catch { /* 回滚失败交原错误上抛 */ }
    throw err
  }
  // 索引段：清倒排 / 三元组（按 entries.rowid）/ 实体 + 落水位；失败不抛（原文已删，水位留旧 → index-stale，下次 derive 自愈）。
  let indexed = true
  try {
    db.exec('BEGIN')
    try {
      if (rowIds.length) {
        counts.terms += runDel(`DELETE FROM terms WHERE entry IN (${inClause(rowIds)})`, rowIds)
        counts.terms += runDel(`DELETE FROM trigrams WHERE entry IN (${inClause(rowIds)})`, rowIds)
      }
      if (entryIds.length) {
        counts.entities += runDel(`DELETE FROM entities WHERE entryId IN (${inClause(entryIds)})`, entryIds)
      }
      if (frameIds.length) {
        counts.entities += runDel(`DELETE FROM entities WHERE frameId IN (${inClause(frameIds)})`, frameIds)
      }
      if (indexReady) writeIndexWatermark(db, { batch: 'gc', now: Date.now() })
      db.exec('COMMIT')
    } catch (err) {
      try { db.exec('ROLLBACK') } catch { /* 回滚失败不掩盖 */ }
      throw err
    }
  } catch (err) {
    indexed = false
    counts.indexError = String(err?.message ?? err).slice(0, 160)
  }
  counts.indexed = indexed
  // 库条目删完后重算统计 meta，避免缓存 N/avgLen 长期偏高；失败不阻断删除结果。
  try {
    refreshLibraryMeta(db)
  } catch {
    /* meta 回写失败不阻断 */
  }
  return counts
}

/**
 * 单条墓碑删除（主人手动动作，T-26）：按 entryId 清派生索引（terms / trigrams / entities /
 * sidecar / recalls），条目行打 tombstone=1 保留——检索不可见、重采 / 离线导入跳过，防回灌。
 * cold 副本整份保留不动。仅面板 / CLI 主人通道可调，tool 通道由动作门 fail-closed。
 * @param {object} db
 * @param {string} entryId
 * @param {{features?:object, custom?:object}} [options] 写侧自愈重建索引时沿用的特征开关与自定义词表（同 deleteEntries）
 */
export function tombstoneEntry(db, entryId, options = {}) {
  const id = String(entryId ?? '').trim()
  const empty = { entryId: id, tombstoned: false, already: false, derived: { terms: 0, trigrams: 0, entities: 0, sidecar: 0, recalls: 0 } }
  if (!id) return empty

  const row = db.prepare('SELECT rowid AS rid, tombstone FROM entries WHERE entryId = ?').get(id)
  if (!row) return { ...empty, missing: true }
  if (Number(row.tombstone) === 1) return { ...empty, already: true }

  // 写侧自愈：打墓碑前先把索引补齐，否则索引段写完水位会把旧缺口洗白。
  let indexReady = false
  try {
    healIndexIfNeeded(db, { features: options.features, custom: options.custom, now: Date.now(), note: 'tombstone-heal' })
    indexReady = Boolean(indexGate(db).ok)
  } catch {
    /* 自愈失败：索引段不写水位 */
  }

  const runDel = (sql, arg) => Number(db.prepare(sql).run(arg)?.changes ?? 0)
  // 阶段 5 写序（T-167）：先原文主事务——侧车 / 引用清掉、条目打墓碑 + bump 原文版本号；
  // 索引（terms / trigrams / entities）随后在 index.db 事务里清 + 落水位；索引段失败不抛，水位留旧等自愈。
  db.exec('BEGIN')
  try {
    empty.derived.sidecar = runDel('DELETE FROM sidecar WHERE entryId = ?', id)
    empty.derived.recalls = runDel(`DELETE FROM recalls WHERE refType = 'entry' AND refId = ?`, id)
    db.prepare('UPDATE entries SET tombstone = 1 WHERE entryId = ?').run(id)
    bumpSourceRev(db)
    db.exec('COMMIT')
  } catch (err) {
    try { db.exec('ROLLBACK') } catch { /* 回滚失败交原错误上抛 */ }
    throw err
  }
  empty.tombstoned = true
  let indexed = true
  try {
    db.exec('BEGIN')
    try {
      // 倒排 / 三元组按行号清（T-108），实体按 entryId。
      empty.derived.terms = runDel('DELETE FROM terms WHERE entry = ?', Number(row.rid))
      empty.derived.trigrams = runDel('DELETE FROM trigrams WHERE entry = ?', Number(row.rid))
      empty.derived.entities = runDel('DELETE FROM entities WHERE entryId = ?', id)
      if (indexReady) writeIndexWatermark(db, { batch: 'tombstone', now: Date.now() })
      db.exec('COMMIT')
    } catch (err) {
      try { db.exec('ROLLBACK') } catch { /* 回滚失败不掩盖 */ }
      throw err
    }
  } catch (err) {
    indexed = false
    empty.indexError = String(err?.message ?? err).slice(0, 160)
  }
  empty.indexed = indexed

  try {
    refreshLibraryMeta(db)
  } catch {
    /* meta 回写失败不阻断 */
  }
  return empty
}

/** Node 版本是否满足 >= min（major.minor.patch 数值比较）。 */
function nodeMeets(version, min) {
  const cur = String(version).split('.').map((n) => parseInt(n, 10) || 0)
  const req = String(min).split('.').map((n) => parseInt(n, 10) || 0)
  for (let i = 0; i < 3; i++) {
    if ((cur[i] ?? 0) > (req[i] ?? 0)) return true
    if ((cur[i] ?? 0) < (req[i] ?? 0)) return false
  }
  return true
}

/**
 * 只读诊断信息：路径存在性、库规模、开关状态、降级原因。不暴露 userId 等隐私字段。
 * @param {object} db 帧库句柄（可空）
 * @param {object} paths resolvePaths 结果
 * @param {{features?:object, storeReason?:string, nodeVersion?:string}} [opts]
 */
export function diagInfo(db, paths = {}, opts = {}) {
  const info = {
    paths: {},
    db: { fileBytes: 0, fileMb: 0, frames: 0, entries: 0, coldSessions: 0, coldBytes: 0, coldMb: 0 },
    features: opts.features ?? {},
    reasons: [],
  }

  for (const key of ['fishRoot', 'dshHome', 'root', 'db', 'cold', 'logs']) {
    info.paths[key] = paths[key] ? existsSync(paths[key]) : false
  }
  if (paths.index !== undefined) info.paths.index = paths.index ? existsSync(paths.index) : false

  if (paths.db && existsSync(paths.db)) {
    try { info.db.fileBytes = statSync(paths.db).size } catch { info.db.fileBytes = 0 }
  }
  info.db.fileMb = round2(info.db.fileBytes / 1024 / 1024)

  const count = (sql) => {
    if (!db) return 0
    try { return Number(db.prepare(sql).get()?.c ?? 0) } catch { return 0 }
  }
  info.db.frames = count('SELECT COUNT(*) c FROM frames')
  info.db.entries = count('SELECT COUNT(*) c FROM entries WHERE tombstone = 0')

  const cold = paths.cold ? scanCold(paths.cold) : []
  info.db.coldSessions = cold.length
  info.db.coldBytes = cold.reduce((s, r) => s + r.size, 0)
  info.db.coldMb = round2(info.db.coldBytes / 1024 / 1024)

  if (opts.storeReason) info.reasons.push(String(opts.storeReason))
  try {
    const v = Number(db?.prepare('PRAGMA user_version').get()?.user_version ?? 0)
    // v2 / v3 / v4 是 openDb 可增量升级的旧版本（老库打开时自动补列），不算版本不符。
    if (v !== 0 && v !== SCHEMA_VERSION && v !== 2 && v !== 3 && v !== 4) {
      info.reasons.push(`帧库 schema 版本不符：库 v${v}，当前代码 v${SCHEMA_VERSION}`)
    }
  } catch {
    info.reasons.push('帧库 schema 版本读不出')
  }
  const nodeVersion = opts.nodeVersion ?? process.versions.node ?? ''
  if (!nodeMeets(nodeVersion, '22.5.0')) {
    info.reasons.push(`Node 版本 ${nodeVersion || '未知'} 不足（需 ≥22.5.0）`)
  }
  return info
}
