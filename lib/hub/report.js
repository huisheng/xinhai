/**
 * report.js —— diag 体检三账（顺序 0：房间账 / 枝状态账 / 停摆账）。
 *
 * 原则（对齐《模块分层》§五）：
 *   - 只读：SELECT / stat / readFile；不写库、不写盘、不联网，不露 userId 等隐私字段；
 *   - 只报能取到的真实数据：没有数据源的列写 '—' 并在表头注明，不编数；
 *   - 降级如实：索引缺 / 版本不符 / 倒排或三元组为空 / 待重算未清 → 标「降级/停摆」，
 *     绝不写「在跑」；
 *   - 房间与世界的口径跟 store/config.js、hub/audience.js 一致：认屋 / 房间表直接复用
 *     store/config.js 的唯一实现（阶段 3 起不再自带副本），diag 不依赖 lib/seam 是否存在
 *     （观隙卸载后照常出表），core 也不反向依赖 fish。
 */

import { statSync } from 'node:fs'
import { getStorePort, termFrequencies, configNormalizeCwd, roomOfCwd, roomSourceOf, readIndexMetaMap, readIndexedThrough, sourceSnapshot, watermarkDiffs, statePathFor, importanceReportLines, bookClean, booksDbPath } from './store-port.js'
import { decisionReportLines } from './decision-trace.js'
import { channelWorld as channelWorldOf, majorityValue, sessionWorldFromCounts } from './session-world.js'

// 渠道归一与世界判定的既有导出名保留；实现直接复用各自唯一正文。
export { channelWorldOf }
export { normalizeChannel } from './store-port.js'

/** 缺源占位符。 */
export const DASH = '—'

/** 枝状态账「最近命中 / 耗时」的统计窗口：7 天。 */
export const FIND_WINDOW_MS = 7 * 24 * 60 * 60 * 1000
/** 停摆账·进料阈值：超过 24 小时没有新帧 / 新批次算停摆（T-161 验收口径：进料停一天要响）。 */
export const FEED_STALL_MS = 24 * 60 * 60 * 1000
/** 停摆账·设（状态）阈值：超过 30 天没有配置 / 状态 / 对账 / 写库记录算停摆。 */
export const SET_STALL_MS = 30 * 24 * 60 * 60 * 1000

const COMMITTED = "f.batchId IN (SELECT batchId FROM ingest_batches WHERE status='committed')"

// ── 小工具 ────────────────────────────────────────────────────────────────────

function isPlainObject(value) {
  return !!value && typeof value === 'object' && !Array.isArray(value)
}

/** 单行化展示文本：防换行破坏「一行一条」，限长防超宽。 */
function oneLine(value, max = 48) {
  return String(value ?? '').replace(/\s+/g, ' ').trim().slice(0, max)
}

/** 毫秒或 ISO 时间串 → 毫秒；认不出返回 null。 */
function parseTime(value) {
  if (value == null || value === '') return null
  const n = Number(value)
  if (Number.isFinite(n) && n > 0) return n
  const t = Date.parse(String(value))
  return Number.isFinite(t) ? t : null
}

/** 距今文案：刚刚 / N分前 / N小时前 / N天前。 */
function formatAge(at, now = Date.now()) {
  if (at == null || !Number.isFinite(Number(at))) return DASH
  const diff = Math.max(0, Number(now) - Number(at))
  if (diff < 60_000) return '刚刚'
  const mins = Math.floor(diff / 60_000)
  if (mins < 60) return `${mins}分前`
  const hours = Math.floor(mins / 60)
  if (hours < 24) return `${hours}小时前`
  return `${Math.floor(hours / 24)}天前`
}

function safeGet(db, sql, ...params) {
  try {
    return db.prepare(sql).get(...params) ?? null
  } catch {
    return null
  }
}

function safeAll(db, sql, ...params) {
  try {
    return db.prepare(sql).all(...params)
  } catch {
    return null
  }
}

function safeCount(db, sql, ...params) {
  const row = safeGet(db, sql, ...params)
  return row ? Number(row.c ?? 0) : null
}

/**
 * 表在不在（跨 main 与已挂载的 index.db）：阶段 5 起 terms/trigrams/entities/block_notes/index_meta 住 index.db（别名 ix），
 * 只用 main 的 sqlite_master 会恒判缺失。返回 true / false / null（读不出）。
 */
function tableExists(db, name) {
  try {
    let dbs = ['main']
    try {
      const rows = db.prepare('PRAGMA database_list').all()
      for (const row of rows) {
        const s = String(row?.name ?? '')
        if (s && !dbs.includes(s)) dbs.push(s)
      }
    } catch {
      /* 取不到 database_list 就只查 main */
    }
    for (const schema of dbs) {
      const hit = db.prepare(`SELECT 1 AS x FROM ${schema}.sqlite_master WHERE type = 'table' AND name = ?`).get(name)
      if (hit) return true
    }
    return false
  } catch {
    return null
  }
}

function hasAnyRow(db, table) {
  try {
    return Boolean(db.prepare(`SELECT 1 AS x FROM ${table} LIMIT 1`).get())
  } catch {
    return null
  }
}

function metaValue(db, key) {
  const row = safeGet(db, 'SELECT value FROM meta WHERE key = ?', key)
  return row ? String(row.value ?? '') : null
}

function fileMtime(file) {
  if (!file) return null
  try {
    const st = statSync(file)
    return st.isFile() ? st.mtimeMs : null
  } catch {
    return null
  }
}

// ── 房间 / 世界口径（归一化 / 认屋 / 房间表解析都复用 store/config.js 的唯一实现） ──

/**
 * 解析房间表（只取账本需要的 name + cwdKey）：缺 name / cwd 的项跳过并计数。
 * 与 store/config.js 的 parseSeamConfig 一样，name 与 cwd 都有效才算一间屋。
 */
export function parseRooms(raw) {
  const src = roomSourceOf(raw)
  const rooms = []
  let invalid = 0
  for (const item of src.rooms) {
    if (!isPlainObject(item)) {
      invalid++
      continue
    }
    const name = bookClean(item.name)
    const cwdKey = configNormalizeCwd(bookClean(item.cwd))
    if (!name || !cwdKey) {
      invalid++
      continue
    }
    rooms.push({ name, cwdKey })
  }
  return { configured: src.rooms.length, rooms, invalid, source: src.source, conflict: src.conflict }
}

/**
 * 会话世界判定器（只读）：批量读取每会话的渠道/场次计数，世界规则只调 session-world.js。
 * 读取方式仍保留全表分组查询；旧库缺 channel 列时查询失败即跳过、scene 兜底。
 */
function sessionWorldResolver(db) {
  const channelCounts = new Map()
  const channelRows = safeAll(
    db,
    "SELECT sessionId AS sid, channel AS v, COUNT(*) AS n FROM frames WHERE channel IS NOT NULL AND channel <> '' GROUP BY sessionId, channel",
  )
  if (channelRows) {
    for (const row of channelRows) {
      const sid = String(row.sid ?? '')
      if (!channelCounts.has(sid)) channelCounts.set(sid, new Map())
      channelCounts.get(sid).set(String(row.v), Number(row.n) || 0)
    }
  }
  const sceneCounts = new Map()
  const sceneRows = safeAll(
    db,
    "SELECT sessionId AS sid, scene AS v, COUNT(*) AS n FROM frames WHERE scene IS NOT NULL AND scene <> '' GROUP BY sessionId, scene",
  )
  if (sceneRows) {
    for (const row of sceneRows) {
      const sid = String(row.sid ?? '')
      if (!sceneCounts.has(sid)) sceneCounts.set(sid, new Map())
      sceneCounts.get(sid).set(String(row.v), Number(row.n) || 0)
    }
  }
  return (sessionId) => {
    const sid = String(sessionId ?? '')
    return sessionWorldFromCounts(channelCounts.get(sid) ?? [], sceneCounts.get(sid) ?? []).world
  }
}

// ── 第一张账：房间账 ──────────────────────────────────────────────────────────

/**
 * 房间账计算（只读）。数据口径：
 *   - 会话按 frames.cwd → roomOf 分段前缀归屋（同一会话可因帧的 cwd 不同出现在多间屋，分别计）；
 *   - 条目数 = 该屋帧下的 entries 里 tombstone=0 的条数；括号里另列墓碑数（条目不混入）；
 *   - 判不出世界 = 该屋条目所属会话的会话世界为 unknown 的条目数（口径同 audience.js）；
 *   - 未匹配 = 不属任何房间的帧/活条目 + 孤儿活条目（frameId 指不到帧）。
 * 无 rooms 时 rooms=null（渲染只出一行说明）；读取失败时 error 非空。
 */
export function buildRoomLedger(db, settings) {
  const parsed = parseRooms(settings)
  const out = {
    configured: parsed.configured,
    source: parsed.source,
    conflict: parsed.conflict,
    invalid: parsed.invalid,
    rooms: null,
    unmatched: null,
    error: '',
  }
  if (!parsed.rooms.length) return out

  const acc = parsed.rooms.map((room) => ({
    name: room.name,
    cwdKey: room.cwdKey,
    sessions: new Set(),
    entries: 0,
    tombstones: 0,
    unknownWorld: 0,
  }))
  const matchCache = new Map()
  const roomIndex = (cwd) => {
    const key = configNormalizeCwd(cwd)
    if (matchCache.has(key)) return matchCache.get(key)
    const matched = roomOfCwd(key, parsed.rooms)
    const best = matched ? parsed.rooms.indexOf(matched) : -1
    matchCache.set(key, best)
    return best
  }

  const cwdRows = safeAll(
    db,
    `SELECT f.cwd AS cwd,
            SUM(CASE WHEN e.entryId IS NOT NULL AND e.tombstone = 0 THEN 1 ELSE 0 END) AS live,
            SUM(CASE WHEN e.entryId IS NOT NULL AND e.tombstone = 1 THEN 1 ELSE 0 END) AS tombs
       FROM frames f
       LEFT JOIN entries e ON e.frameId = f.frameId
      GROUP BY f.cwd`,
  )
  if (!cwdRows) {
    out.error = 'frames/entries 读不出'
    return out
  }

  const unmatched = { sessions: new Set(), entries: 0, orphans: 0 }
  for (const row of cwdRows) {
    const idx = roomIndex(row.cwd)
    const live = Number(row.live) || 0
    const tombs = Number(row.tombs) || 0
    if (idx >= 0) {
      acc[idx].entries += live
      acc[idx].tombstones += tombs
    } else {
      unmatched.entries += live
    }
  }

  // 会话数：distinct sessionId 按帧 cwd 落屋（没有条目的会话也算）。
  const sessionRows = safeAll(db, 'SELECT DISTINCT f.sessionId AS sid, f.cwd AS cwd FROM frames f')
  let sessionsKnown = Boolean(sessionRows)
  if (sessionRows) {
    for (const row of sessionRows) {
      const idx = roomIndex(row.cwd)
      if (idx >= 0) acc[idx].sessions.add(row.sid)
      else if (row.sid != null) unmatched.sessions.add(row.sid)
    }
  }

  // 判不出世界：按会话世界（同受众世界口径）逐屋累活条目。
  const worlds = sessionWorldResolver(db)
  const sessionCwdRows = safeAll(
    db,
    `SELECT f.sessionId AS sid, f.cwd AS cwd, COUNT(*) AS n
       FROM frames f JOIN entries e ON e.frameId = f.frameId
      WHERE e.tombstone = 0
      GROUP BY f.sessionId, f.cwd`,
  )
  if (sessionCwdRows) {
    for (const row of sessionCwdRows) {
      const idx = roomIndex(row.cwd)
      if (idx >= 0 && worlds(row.sid) === 'unknown') acc[idx].unknownWorld += Number(row.n) || 0
    }
  } else {
    for (const room of acc) room.unknownWorld = null
  }

  // 孤儿条目（frameId 指不到帧）：算未匹配，并计入未匹配会话。
  const orphanRows = safeAll(
    db,
    `SELECT e.sessionId AS sid, COUNT(*) AS n
       FROM entries e LEFT JOIN frames f ON f.frameId = e.frameId
      WHERE f.frameId IS NULL AND e.tombstone = 0
      GROUP BY e.sessionId`,
  )
  if (orphanRows) {
    for (const row of orphanRows) {
      const n = Number(row.n) || 0
      unmatched.entries += n
      unmatched.orphans += n
      if (row.sid != null) unmatched.sessions.add(row.sid)
    }
  } else {
    unmatched.sessions = null
    sessionsKnown = false
  }

  out.rooms = acc.map((room) => ({
    name: room.name,
    cwdKey: room.cwdKey,
    sessions: sessionsKnown ? room.sessions.size : null,
    entries: room.entries,
    tombstones: room.tombstones,
    unknownWorld: room.unknownWorld,
  }))
  out.unmatched = {
    sessions: unmatched.sessions === null ? null : unmatched.sessions.size,
    entries: unmatched.entries,
    orphans: unmatched.orphans,
  }
  return out
}

/** 渲染房间账（纯函数）。无 rooms 只一行；有 rooms 时表头 + 每屋一行 + 未匹配一行。 */
export function roomLedgerLines(ledger) {
  if (!ledger) return ['房间账：—']
  if (ledger.error) return [`房间账：读取失败（${ledger.error}）`]
  if (ledger.rooms === null) {
    if (!ledger.configured) return ['房间账：无 rooms']
    return [`房间账：无有效 rooms（${ledger.invalid} 间缺 name/cwd）`]
  }
  const srcLabel = ledger.source === 'legacy' ? '旧 seam.rooms 回退' : 'settings 顶层 rooms[]'
  const extras = []
  if (ledger.conflict) extras.push('顶层与 seam.rooms 冲突，以顶层为准')
  if (ledger.invalid > 0) extras.push(`跳过 ${ledger.invalid} 间缺 name/cwd 的配置`)
  const head = `房间账（${srcLabel}；条目不含墓碑，括号内为墓碑数；判不出世界按会话世界计${extras.length ? `；${extras.join('；')}` : ''}）：`
  const lines = [head]
  for (const room of ledger.rooms) {
    const unknown = room.unknownWorld == null ? DASH : room.unknownWorld
    lines.push(
      `${oneLine(room.name, 40)} 会话 ${room.sessions ?? DASH}/条目 ${room.entries}（墓碑 ${room.tombstones}）/判不出世界 ${unknown}`,
    )
  }
  const un = ledger.unmatched ?? { sessions: 0, entries: 0, orphans: 0 }
  const orphanNote = un.orphans > 0 ? `（含孤儿 ${un.orphans}）` : ''
  lines.push(`判不出屋/未匹配：会话 ${un.sessions ?? DASH}/条目 ${un.entries}${orphanNote}`)
  return lines
}

// ── 索引健康（枝状态账与停摆账共用） ──────────────────────────────────────────

/**
 * 索引健康只读探测：条目/词项/三元组缺口、索引版本与重建标记。
 * 只认「能取到的真值」：取不出的字段给 null，不猜 0。
 * - entriesLive：committed、非墓碑、textNorm 非空的条目数（检索真正能看到的口径）；
 * - missingTerms：在库条目里缺词项行、但按切词规则确实应有词项的行数（纯标点/停用词行不算缺口）；
 * - missingTrigrams：在库条目里缺三元组行的条数。
 */
export function indexHealth(db) {
  const hasBatches = tableExists(db, 'ingest_batches') === true
  const commitClause = hasBatches ? COMMITTED : '1=1'
  const baseWhere = `e.tombstone = 0 AND e.textNorm IS NOT NULL AND e.textNorm != '' AND ${commitClause}`
  const entriesLive = safeCount(
    db,
    `SELECT COUNT(*) AS c FROM entries e JOIN frames f ON f.frameId = e.frameId WHERE ${baseWhere}`,
  )

  const termsTable = tableExists(db, 'terms')
  const trigramsTable = tableExists(db, 'trigrams')
  const termsAny = termsTable === true ? hasAnyRow(db, 'terms') : null
  const trigramsAny = trigramsTable === true ? hasAnyRow(db, 'trigrams') : null

  let missingTerms = null
  if (termsTable === true) {
    const gapRows = safeAll(
      db,
      `SELECT e.textNorm AS t
         FROM entries e JOIN frames f ON f.frameId = e.frameId
        WHERE ${baseWhere}
          AND NOT EXISTS (SELECT 1 FROM terms tm WHERE tm.entry = e.rowid)`,
    )
    if (gapRows) {
      missingTerms = 0
      for (const row of gapRows) {
        if (termFrequencies(String(row.t ?? '')).length > 0) missingTerms++
      }
    }
  }
  const missingTrigrams = trigramsTable === true
    ? safeCount(
      db,
      `SELECT COUNT(*) AS c
         FROM entries e JOIN frames f ON f.frameId = e.frameId
        WHERE ${baseWhere}
          AND NOT EXISTS (SELECT 1 FROM trigrams tg WHERE tg.entry = e.rowid)`,
    )
    : null

  // 阶段 5（T-167）：索引口径键（index.* / indexedThrough）住 index.db 的 index_meta 表，不再住 main meta。
  const indexMeta = readIndexMetaMap(db)
  const versionRaw = indexMeta.get('index.version') ?? null
  const version = versionRaw == null ? '' : String(versionRaw)
  const rebuildNeeded = String(indexMeta.get('index.rebuildNeeded') ?? '').trim()
  const builtAtRaw = indexMeta.get('index.builtAt') ?? null
  const builtAt = parseTime(builtAtRaw)
  const framesSinceBuild = builtAt != null
    ? safeCount(db, 'SELECT COUNT(*) AS c FROM frames WHERE createdAt > ?', builtAt)
    : null

  // 版本 + 水位（只读；index.db 缺失 / 水位落后要如实标降级，不写「在跑」）。
  const watermark = readIndexedThrough(db, indexMeta)
  let source = null
  try {
    source = sourceSnapshot(db)
  } catch {
    source = null
  }
  const wmDiffs = watermark && source ? watermarkDiffs(watermark, source) : []

  const shared = []
  if (rebuildNeeded) shared.push(`需重建（${rebuildNeeded}）`)
  else if (version && version !== String(getStorePort().index.INDEX_VERSION)) shared.push(`索引版本 v${version}≠v${getStorePort().index.INDEX_VERSION}`)
  if (entriesLive == null) shared.push('在库条目读不出')
  if (termsTable === false) shared.push('词项表缺失')
  else if (termsTable === null) shared.push('词项表读不出')
  else if (entriesLive != null && entriesLive > 0 && termsAny === false) shared.push('倒排为空')
  else if (missingTerms != null && missingTerms > 0) shared.push(`词项缺 ${missingTerms} 条`)
  // 新原因只在水位问题成立时追加在旧原因之后：缺水位且库里有正文 → 索引缺失；水位与原文快照不符 → 水位落后。
  if (entriesLive != null && entriesLive > 0) {
    if (!watermark) shared.push('索引缺失')
    else if (wmDiffs.length > 0) shared.push('索引水位落后')
  }

  const exactProblems = [...shared]
  if (trigramsTable === false) exactProblems.push('三元组表缺失')
  else if (trigramsTable === null) exactProblems.push('三元组表读不出')
  else if (entriesLive != null && entriesLive > 0 && trigramsAny === false) exactProblems.push('三元组为空')
  else if (missingTrigrams != null && missingTrigrams > 0) exactProblems.push(`三元组缺 ${missingTrigrams} 条`)

  return {
    entriesLive,
    termsTable,
    trigramsTable,
    termsAny,
    trigramsAny,
    missingTerms,
    missingTrigrams,
    version,
    rebuildNeeded,
    builtAt,
    builtAtRaw,
    framesSinceBuild,
    watermark,
    source,
    watermarkDiffs: wmDiffs,
    fastProblems: shared,
    exactProblems,
  }
}

// ── 第二张账：枝状态账 ────────────────────────────────────────────────────────

/** books 手写本库路径：paths.booksDb → paths.root/seam-texts.db → fishRoot/xinhai/seam-texts.db（同归藏 store/raw/books.js 的 booksDbPath 口径）。 */
function booksDbPathFor(paths) {
  if (!isPlainObject(paths)) return ''
  return booksDbPath({
    booksDb: bookClean(paths.booksDb),
    root: bookClean(paths.root),
    fishRoot: bookClean(paths.fishRoot),
  })
}

/** 解析 query_log.note 里的分段耗时（r=recall / sc=score，毫秒整数）。 */
function noteMs(note, key) {
  const m = new RegExp(`(?:^|[;,\\s])${key}=(\\d+(?:\\.\\d+)?)`).exec(String(note ?? ''))
  return m ? Number(m[1]) : null
}

/**
 * 枝状态账计算（只读）。六行固定：chat(主干) / fast(倒排) / exact(打分) / books / struct / lite。
 *   - chat：命中/耗时来自 query_log 里 action='find' 的近 7 天记录（chat=调用数/∑hitCount，耗时=均值 latencyMs）；
 *   - fast：命中无独立口径写 '—'；耗时=note 的 r= 均值；状态看倒排（terms）健康；
 *   - exact：命中无独立口径写 '—'；耗时=note 的 sc= 均值；状态看倒排+三元组健康；
 *   - books：只看 seam-texts.db 在不在（在=在跑，路径已知但不在=未建，路径未知='—'）；xh_seam 不落 query_log，命中/耗时='—'；
 *   - struct：户枢出货段尚未接结构取数，如实写「占位」；lite：观隙事实口已接入（seam adapt / hub lite 源在用），写「在跑」；
 *     两者都不落 query_log，命中/耗时='—'。
 * 没有真实数据源的列一律 '—'，不编数；有 query_log 数据时在表下加来源注。
 */
export function buildBranchLedger(db, { paths = {}, now = Date.now(), health = null } = {}) {
  const h = health ?? indexHealth(db)
  const fastReason = h.fastProblems.length ? h.fastProblems.join('、') : DASH
  const exactReason = h.exactProblems.length ? h.exactProblems.join('、') : DASH

  let totalFind = 0
  let recent = []
  try {
    totalFind = Number(db.prepare("SELECT COUNT(*) AS c FROM query_log WHERE action = 'find'").get()?.c ?? 0)
    recent = db.prepare(
      "SELECT at, hitCount, latencyMs, note FROM query_log WHERE action = 'find' AND at >= ?",
    ).all(now - FIND_WINDOW_MS)
  } catch {
    totalFind = 0
    recent = []
  }

  let hitSum = 0
  let latencySum = 0
  let rSum = 0
  let rN = 0
  let scSum = 0
  let scN = 0
  for (const row of recent) {
    hitSum += Number(row.hitCount) || 0
    latencySum += Number(row.latencyMs) || 0
    const r = noteMs(row.note, 'r')
    if (r != null) {
      rSum += r
      rN++
    }
    const sc = noteMs(row.note, 'sc')
    if (sc != null) {
      scSum += sc
      scN++
    }
  }
  const avgMs = (sum, n) => (n > 0 ? `均${Math.round(sum / n)}ms` : DASH)

  const booksFile = booksDbPathFor(paths)
  let booksStatus = DASH
  let booksReason = DASH
  if (booksFile) {
    let exists = false
    try {
      exists = statSync(booksFile).isFile()
    } catch {
      exists = false
    }
    booksStatus = exists ? '在跑' : '未建'
  } else {
    booksReason = '路径未给'
  }

  const rows = [
    {
      key: 'chat',
      label: 'chat（主干）',
      hits: recent.length ? `${recent.length}次/${hitSum}条` : DASH,
      latency: recent.length ? avgMs(latencySum, recent.length) : DASH,
      status: '在跑',
      reason: DASH,
    },
    {
      key: 'fast',
      label: 'fast（倒排）',
      hits: DASH,
      latency: avgMs(rSum, rN),
      status: h.fastProblems.length ? '降级' : '在跑',
      reason: fastReason,
    },
    {
      key: 'exact',
      label: 'exact（打分）',
      hits: DASH,
      latency: avgMs(scSum, scN),
      status: h.exactProblems.length ? '降级' : '在跑',
      reason: exactReason,
    },
    { key: 'books', label: 'books', hits: DASH, latency: DASH, status: booksStatus, reason: booksReason },
    { key: 'struct', label: 'struct', hits: DASH, latency: DASH, status: '占位', reason: DASH },
    { key: 'lite', label: 'lite', hits: DASH, latency: DASH, status: '在跑', reason: DASH },
  ]

  const notes = []
  if (totalFind > 0) {
    if (recent.length > 0) {
      notes.push('注：命中/耗时来自 query_log.find 近7天；chat=调用数/回传条数（∑hitCount）与 latencyMs 均值；fast/exact=note 的 r/sc 均值。')
    } else {
      notes.push(`注：近7天无 find 记录（query_log 有旧记录 ${totalFind} 条），命中/耗时记 —。`)
    }
  }
  if (booksStatus === '在跑') {
    notes.push('注：books 按 seam-texts.db 存在判在跑；xh_seam 不落 query_log，命中/耗时无源。')
  }

  return {
    rows,
    notes,
    health: h,
    find: { total: totalFind, recent: recent.length },
  }
}

/** 渲染枝状态账（纯函数，一行一条；表头注明 '—' 的含义）。 */
export function branchLedgerLines(ledger) {
  const lines = ['枝状态账（命中/耗时/状态/原因；—=无源）：']
  for (const row of ledger.rows) {
    lines.push(`${row.label}${row.hits}/${row.latency}/${row.status}/${row.reason}`)
  }
  lines.push(...(ledger.notes ?? []))
  return lines
}

// ── 第三张账：停摆账 ──────────────────────────────────────────────────────────

/**
 * 停摆账计算（只读）：进料 / 派生（索引）/ 设（状态）三段，每段最后动过、积压、状态。
 *   - 进料：最后动过 = max(frames.createdAt, ingest_batches.updatedAt/createdAt)；
 *           积压 = 未完成批（pending/running）批次数；阈值 24h；failed 为终态，单列计数、不进积压 / 停摆；
 *   - 派生：最后动过 = index.builtAt（只作展示，不因它旧单独判停——增量入库本来就不刷 builtAt）；
 *           积压 = 待重算词项缺口数 · 建后帧数；状态看重建标记 / 词项·三元组缺失或为空 / 待重算；
 *   - 设（状态）：最后动过 = max(settings.json mtime, seam-state.json mtime, meta last_audit_at, last_meter_at)；
 *           阈值 30 天；取不到全写 '—'。
 * 状态只出 在跑 / 停摆 / '—'（无数据）；停摆时括号里带触发原因与阈值。
 */
export function buildStallLedger(db, { paths = {}, now = Date.now(), health = null } = {}) {
  const h = health ?? indexHealth(db)

  // 进料
  const frameMax = safeGet(db, 'SELECT MAX(createdAt) AS m FROM frames')
  const batchMax = safeGet(db, 'SELECT MAX(updatedAt) AS m, MAX(createdAt) AS c FROM ingest_batches')
  const feedTimes = [parseTime(frameMax?.m), parseTime(batchMax?.m), parseTime(batchMax?.c)].filter((v) => v != null)
  const feedLast = feedTimes.length ? Math.max(...feedTimes) : null
  const batchGroups = safeAll(db, 'SELECT status AS s, COUNT(*) AS c FROM ingest_batches GROUP BY status')
  let backlog = null
  let failed = null
  if (batchGroups) {
    backlog = 0
    failed = 0
    for (const group of batchGroups) {
      const status = String(group.s ?? '')
      const count = Number(group.c) || 0
      // F6：只有 pending / running 算未完成积压；failed 是终态空批 / 失败批，单独计数但永不触发「停摆（积压）」。
      if (status === 'pending' || status === 'running') backlog += count
      else if (status === 'failed') failed += count
    }
  }
  let feedState = 'unknown'
  let feedReason = ''
  if (feedLast != null) {
    const old = now - feedLast > FEED_STALL_MS
    const hasBacklog = (backlog ?? 0) > 0
    if (old || hasBacklog) {
      feedState = 'stalled'
      feedReason = old && hasBacklog ? '>24h·积压' : old ? '>24h' : '积压'
    } else {
      feedState = 'running'
    }
  } else if ((backlog ?? 0) > 0) {
    feedState = 'stalled'
    feedReason = '积压'
  }

  // 派生（索引）
  const deriveProblems = []
  if (h.rebuildNeeded) deriveProblems.push('需重建')
  else if (h.version && h.version !== String(getStorePort().index.INDEX_VERSION)) deriveProblems.push(`索引版本 v${h.version}≠v${getStorePort().index.INDEX_VERSION}`)
  if (h.entriesLive == null) deriveProblems.push('在库条目读不出')
  if (h.termsTable === false) deriveProblems.push('词项表缺失')
  else if (h.termsTable === null) deriveProblems.push('词项表读不出')
  else if (h.entriesLive != null && h.entriesLive > 0 && h.termsAny === false) deriveProblems.push('倒排为空')
  else if (h.missingTerms != null && h.missingTerms > 0) deriveProblems.push(`词项缺 ${h.missingTerms} 条`)
  if (h.trigramsTable === false) deriveProblems.push('三元组表缺失')
  else if (h.trigramsTable === null) deriveProblems.push('三元组表读不出')
  else if (h.entriesLive != null && h.entriesLive > 0 && h.trigramsAny === false) deriveProblems.push('三元组为空')
  else if (h.missingTrigrams != null && h.missingTrigrams > 0) deriveProblems.push(`三元组缺 ${h.missingTrigrams} 条`)
  // 阶段 5：水位问题（索引缺失 / 水位落后）追加在旧原因之后，文案与枝状态账同口径。
  if (h.entriesLive != null && h.entriesLive > 0) {
    if (!h.watermark) deriveProblems.push('索引缺失')
    else if ((h.watermarkDiffs ?? []).length > 0) deriveProblems.push('索引水位落后')
  }
  const deriveState = deriveProblems.length ? 'stalled' : 'running'
  const deriveReason = deriveProblems.join('、')

  // 设（状态）：配置文件 / 观隙状态 / meta 巡检写库记录，取最近一条
  const setTimes = []
  const settingsAt = fileMtime(settingsPathFor(paths))
  if (settingsAt != null) setTimes.push(settingsAt)
  const root = bookClean(paths?.root)
  const stateAt = fileMtime(root ? statePathFor(paths) : '')
  if (stateAt != null) setTimes.push(stateAt)
  const auditAt = parseTime(metaValue(db, 'last_audit_at'))
  if (auditAt != null) setTimes.push(auditAt)
  const meterAt = parseTime(metaValue(db, 'last_meter_at'))
  if (meterAt != null) setTimes.push(meterAt)
  const setLast = setTimes.length ? Math.max(...setTimes) : null
  let setState = 'unknown'
  let setReason = ''
  if (setLast != null) {
    if (now - setLast > SET_STALL_MS) {
      setState = 'stalled'
      setReason = '>30d'
    } else {
      setState = 'running'
    }
  }

  return {
    now,
    feed: { lastAt: feedLast, backlog, failed, state: feedState, reason: feedReason },
    derive: {
      builtAt: h.builtAt,
      missingTerms: h.missingTerms,
      framesSinceBuild: h.framesSinceBuild,
      rebuildNeeded: h.rebuildNeeded,
      state: deriveState,
      reason: deriveReason,
    },
    set: { lastAt: setLast, state: setState, reason: setReason },
  }
}

function stallStatus(state, reason) {
  if (state === 'running') return '在跑'
  if (state === 'stalled') return reason ? `停摆（${reason}）` : '停摆'
  return DASH
}

/** 渲染停摆账（纯函数）：一行三段，段间用「；」。 */
export function stallLedgerLines(ledger, { now = ledger?.now ?? Date.now() } = {}) {
  if (!ledger) return [`停摆账（最后/积压/状态）：${DASH}/${DASH}/${DASH}`]
  const feed = ledger.feed
  const derive = ledger.derive
  const set = ledger.set
  const feedBacklog = feed.backlog == null ? DASH : `未完成批${feed.backlog}`
  // F6：failed 是终态批，独立列示（「·失败N」），不并进「未完成批」也不参与积压判据。
  const feedFailed = Number(feed.failed) > 0 ? `·失败${feed.failed}` : ''
  const feedRow = `进料 ${formatAge(feed.lastAt, now)}/${feedBacklog}${feedFailed}/${stallStatus(feed.state, feed.reason)}`
  const backlogParts = [`待重算${derive.missingTerms == null ? DASH : derive.missingTerms}`]
  if (derive.framesSinceBuild != null) backlogParts.push(`建后帧${derive.framesSinceBuild}`)
  const deriveLast = derive.builtAt != null ? `建库${formatAge(derive.builtAt, now)}` : DASH
  const deriveRow = `派生 ${deriveLast}/${backlogParts.join('·')}/${stallStatus(derive.state, derive.reason)}`
  const setRow = `设 ${formatAge(set.lastAt, now)}/${DASH}/${stallStatus(set.state, set.reason)}`
  return [`停摆账（最后/积压/状态）：${feedRow}；${deriveRow}；${setRow}`]
}

// ── settings 只读回退 · 三账总装 ─────────────────────────────────────────────

/** settings.json 路径（与 store/settings.js 的 stateDirectory 同布局：$DSH_HOME/state/dsh-fish-xinhai/settings.json）。 */
export function settingsPathFor(paths) {
  const home = bookClean(paths?.dshHome)
  return home ? getStorePort().settings.settingsPathFor(home) : ''
}

/** 只读回退读 settings.json（CLI / 直调测试拿不到适配层 cfg.settings 时用）；读不到返回 null。 */
export function readDiagSettings(paths) {
  const file = settingsPathFor(paths)
  if (!file) return null
  const got = getStorePort().settings.readSettingsFile(file, { mode: 'lenient' })
  return got.ok && got.exists ? got.raw : null
}

/**
 * 产出三账的文本行（不 join，由 diag 拼到现有 diag 文本之后）。
 * settings：优先用适配层传入的原始配置（cfg.settings）；缺省时只读回退 settings.json。
 */
export function diagReportLines(db, { settings = null, paths = {}, now = Date.now() } = {}) {
  const rawSettings = settings == null ? readDiagSettings(paths) : settings
  const health = indexHealth(db)
  return [
    ...roomLedgerLines(buildRoomLedger(db, rawSettings)),
    ...branchLedgerLines(buildBranchLedger(db, { paths, now, health })),
    ...stallLedgerLines(buildStallLedger(db, { paths, now, health }), { now }),
    // T-85：条目重要度只读标签分布（治理侧派生，不进召回 / GC）。
    ...importanceReportLines(db),
    // T-86：最近几条 find 判定留痕（只出码，不出原句 / 正文 / 条目 id）。
    ...decisionReportLines(db),
  ]
}
