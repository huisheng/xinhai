/**
 * scan/base.js —— 真主干：底层扫描（阶段 6）。
 *
 * 只按传入条件从原文库取候选行，按 seq 升序、entryId 唯一化给 keyset 分页；
 * 不做相关性判断、不给相关性数值、不调门槛、不判可见性。索引（index.db）只当加速器：
 * 索引健康且给了词项时把词项条件下推进倒排，否则顺序扫原文；两条路返回结构完全一致。
 *
 * 新枝只许加文件，不许改主干签名。
 *
 * 签名：scanBase(db, { cwd?, rooms?, since?, until?, seqRange?, identity?, channel?,
 *                     sourceKind?, fromTs?, toTs?, terms?, useBlocks?, limit, cursor? })
 *   → { rows, cursor, hasMore, cost, degraded }
 * 说明：db 为连接句柄（storage 层传入）；也兼容把 db 放进第二参对象的 { db, ... } 写法。
 *
 * 约定：
 * - rows 字段固定：entryId / frameId / sessionId / seq / ts / role / speaker / userId /
 *   identity / channel / mentionedUserIds / quotedUserIds / cwd / text(前 500 字) / chars /
 *   hitTerms([{ term, field, pos }])；chars > text.length 表示截断，全文按 entryId 回取。
 * - terms 只吃归一化后的词项数组；空数组是正常用法（不加词面条件，hitTerms 为 []）。
 * - 排序键 seq（entryId 唯一化）；cursor 是 keyset。因库内 seq 是会话内事件序号、不同会话会重号，
 *   翻页边界落在同 seq 组中间时 cursor 返回 "seq|entryId" 复合键，下一段按 (seq, entryId) 续取；
 *   边界干净时 cursor 仍为上一页最后一条的 seq（数字）。输入接受数字 / 数字串 / 复合键。
 * - cost 恒为 { scanned, candidates, ms, path: 'index' | 'table' }；degraded 为 '' 或固定五码之一。
 * - 不读配置、不读阈值、不调其它 hub 模块；过滤只做传入条件的等值 / 范围比较。
 * - T-56 增补来源类型 / 毫秒时间上下界，并让 since / until 与动作面共用同一日期归一（含月日跨年）。
 */

import { getStorePort, termHits, indexGate } from '../store-port.js'

/** T-56：since / until 日界与出口同口径（完整年月日 / 紧凑日期 / 月日，双月日倒置按跨年）。主干不引入 hub 依赖。 */
function dateCond(raw, bound) {
  const s = String(raw ?? '').trim()
  if (!s) return null
  const cmp = bound === 'gte' ? '>=' : '<='
  let m = /^(\d{4})-(\d{1,2})-(\d{1,2})$/.exec(s)
  if (!m) m = /^(\d{4})(\d{2})(\d{2})$/.exec(s)
  if (m) return { kind: 'full', clause: `e.date ${cmp} ?`, param: `${m[1]}-${String(m[2]).padStart(2, '0')}-${String(m[3]).padStart(2, '0')}` }
  m = /^(\d{1,2})-(\d{1,2})$/.exec(s)
  if (m) return { kind: 'md', clause: `substr(e.date, 6) ${cmp} ?`, param: `${m[1].padStart(2, '0')}-${m[2].padStart(2, '0')}` }
  return null
}

function pushSinceUntilDate(where, params, since, until) {
  const from = dateCond(since, 'gte')
  const to = dateCond(until, 'lte')
  if (from && to && from.kind === 'md' && to.kind === 'md' && from.param > to.param) {
    where.push('(substr(e.date, 6) >= ? OR substr(e.date, 6) <= ?)')
    params.push(from.param, to.param)
    return
  }
  if (from) { where.push(from.clause); params.push(from.param) }
  if (to) { where.push(to.clause); params.push(to.param) }
}

/** limit 缺省兜底（显式给时按给定值；非有限 / ≤0 也回兜底）。 */
const DEFAULT_LIMIT = 200
/** rows.text 只带正文前 500 字；全文按 entryId 回取。 */
const TEXT_LIMIT = 500
const DEGRADED_CODES = new Set(['', 'index-missing', 'index-stale', 'index-version', 'index-busy', 'blocks-missing'])

const placeholders = (n) => Array.from({ length: n }, () => '?').join(',')

/** 解析落库的号数组（JSON 字符串 / 数组）；坏件回空数组，不阻断扫描。 */
function parseIdList(raw) {
  if (Array.isArray(raw)) return [...new Set(raw.map((x) => String(x ?? '').trim()).filter(Boolean))]
  if (!raw) return []
  try {
    const arr = JSON.parse(String(raw))
    return Array.isArray(arr) ? [...new Set(arr.map((x) => String(x ?? '').trim()).filter(Boolean))] : []
  } catch {
    return []
  }
}

/** 词项入参：去空、去重、只留字符串；不替调用方做改写 / 归一化。 */
function parseTerms(raw) {
  if (!Array.isArray(raw)) return []
  const out = []
  const seen = new Set()
  for (const item of raw) {
    if (typeof item !== 'string') continue
    const term = item.trim()
    if (!term || seen.has(term)) continue
    seen.add(term)
    out.push(term)
  }
  return out
}

/** identity 入参：单值等值；数组走 IN（去空去重）。 */
function parseIdentity(raw) {
  const list = Array.isArray(raw) ? raw : raw === undefined || raw === null ? [] : [raw]
  const out = []
  const seen = new Set()
  for (const item of list) {
    if (item === undefined || item === null) continue
    const v = String(item).trim()
    if (!v || seen.has(v)) continue
    seen.add(v)
    out.push(v)
  }
  return out
}

/**
 * seqRange 入参归一为闭区间上下界（null 表示该端不限）：
 * 接受 [lo, hi]、{ from,to } / { gte,lte } / { min,max } / { start,end } / { lo,hi } / { begin,end }，
 * 字符串 "lo-hi" / "lo..hi"，单数字 / 数字串按只限下界处理。
 */
function parseSeqRange(raw) {
  const out = { lo: null, hi: null }
  if (raw === undefined || raw === null || raw === '') return out
  const num = (v) => {
    if (v === undefined || v === null || v === '') return null
    const n = Number(v)
    return Number.isFinite(n) ? n : null
  }
  if (Array.isArray(raw)) {
    out.lo = num(raw[0])
    out.hi = raw.length > 1 ? num(raw[1]) : null
    return out
  }
  if (typeof raw === 'number') {
    out.lo = Number.isFinite(raw) ? raw : null
    return out
  }
  if (typeof raw === 'string') {
    const s = raw.trim()
    const m = /^(-?\d+)\s*(?:\.\.|-|~|,|:)\s*(-?\d+)$/.exec(s)
    if (m) {
      out.lo = Number(m[1])
      out.hi = Number(m[2])
      return out
    }
    out.lo = num(s)
    return out
  }
  if (typeof raw === 'object') {
    if (Array.isArray(raw.values)) return parseSeqRange(raw.values)
    out.lo = num(raw.from ?? raw.gte ?? raw.min ?? raw.start ?? raw.lo ?? raw.begin ?? raw.low)
    out.hi = num(raw.to ?? raw.lte ?? raw.max ?? raw.end ?? raw.hi ?? raw.until ?? raw.high)
  }
  return out
}

/**
 * cursor 解析：数字 / 数字串 → 只按 seq 续取；"<seq>|<entryId>" → 同 seq 内按 entryId 续取。
 * 无效值按无 cursor 处理。
 */
function parseCursor(raw) {
  if (raw === undefined || raw === null || raw === '') return null
  if (typeof raw === 'number') return Number.isFinite(raw) ? { seq: raw, entryId: null } : null
  const s = String(raw).trim()
  if (!s) return null
  const bar = s.indexOf('|')
  if (bar > 0) {
    const seqPart = s.slice(0, bar)
    const entryId = s.slice(bar + 1)
    if (/^-?\d+$/.test(seqPart) && entryId) return { seq: Number(seqPart), entryId }
  }
  if (/^-?\d+$/.test(s)) return { seq: Number(s), entryId: null }
  return null
}

/** 入参归一。cwd / rooms / since / until 原样比较（认屋与日期归一化由调用方做好）。 */
function normalizeParams(raw) {
  const p = raw && typeof raw === 'object' ? raw : {}
  const cwd = typeof p.cwd === 'string' ? p.cwd : ''
  const roomsRaw = Array.isArray(p.rooms) ? p.rooms : typeof p.rooms === 'string' ? [p.rooms] : []
  const rooms = []
  const seenRooms = new Set()
  for (const item of roomsRaw) {
    if (typeof item !== 'string' || !item || seenRooms.has(item)) continue
    seenRooms.add(item)
    rooms.push(item)
  }
  const since = p.since === undefined || p.since === null || p.since === '' ? null : p.since
  const until = p.until === undefined || p.until === null || p.until === '' ? null : p.until
  const sourceKind = typeof p.sourceKind === 'string' ? p.sourceKind.trim() : ''
  const fromTs = Number.isFinite(p.fromTs) ? p.fromTs : null
  const toTs = Number.isFinite(p.toTs) ? p.toTs : null
  const seq = parseSeqRange(p.seqRange)
  const reqLimit = Number(p.limit)
  const limit = Number.isFinite(reqLimit) && reqLimit > 0 ? Math.floor(reqLimit) : DEFAULT_LIMIT
  const channel = typeof p.channel === 'string' ? p.channel.trim() : p.channel === undefined || p.channel === null ? '' : String(p.channel).trim()
  return {
    cwd,
    rooms,
    since,
    until,
    sourceKind,
    fromTs,
    toTs,
    seqLo: seq.lo,
    seqHi: seq.hi,
    identity: parseIdentity(p.identity),
    channel,
    terms: parseTerms(p.terms),
    useBlocks: p.useBlocks === true || p.useBlocks === 'true',
    limit,
    cursor: parseCursor(p.cursor),
    rawCursor: p.cursor,
  }
}

const ROW_COLUMNS = `e.entryId, e.frameId, e.sessionId, e.seq, e.ts, e.role, e.speaker, e.userId,
  e.identity, e.channel AS entryChannel, f.channel AS frameChannel,
  e.mentionedUserIds, e.quotedUserIds, f.cwd, e.textNorm`

const BASE_WHERE = [
  'e.tombstone = 0',
  "e.textNorm IS NOT NULL AND e.textNorm != ''",
  "f.batchId IN (SELECT batchId FROM ingest_batches WHERE status = 'committed')",
]

/** 拼 WHERE（条件全部参数化）。indexTerms 为 true 时叠加倒排下推（仅索引路）。 */
function buildWhere(p, cursor, indexTerms) {
  const where = [...BASE_WHERE]
  const args = []

  // 房间条件：cwd 与 rooms 是并集（当前目录或任一所认房间 / 前缀树下）。
  const roomParts = []
  if (p.cwd) {
    roomParts.push('f.cwd = ?')
    args.push(p.cwd)
  }
  for (const room of p.rooms) {
    roomParts.push('f.cwd = ?', 'f.cwd LIKE ?')
    args.push(room, `${room}/%`)
  }
  if (roomParts.length > 0) where.push(`(${roomParts.join(' OR ')})`)
  pushSinceUntilDate(where, args, p.since, p.until)
  if (p.sourceKind) {
    where.push('e.sourceKind = ?')
    args.push(p.sourceKind)
  }
  if (p.fromTs !== null) {
    where.push('e.ts >= ?')
    args.push(p.fromTs)
  }
  if (p.toTs !== null) {
    where.push('e.ts <= ?')
    args.push(p.toTs)
  }
  if (p.seqLo !== null) {
    where.push('e.seq >= ?')
    args.push(p.seqLo)
  }
  if (p.seqHi !== null) {
    where.push('e.seq <= ?')
    args.push(p.seqHi)
  }
  if (p.identity.length === 1) {
    where.push('e.identity = ?')
    args.push(p.identity[0])
  } else if (p.identity.length > 1) {
    where.push(`e.identity IN (${placeholders(p.identity.length)})`)
    args.push(...p.identity)
  }
  if (p.channel) {
    where.push("COALESCE(NULLIF(e.channel, ''), f.channel, '') = ?")
    args.push(p.channel)
  }
  if (cursor) {
    if (cursor.entryId === null) {
      where.push('e.seq > ?')
      args.push(cursor.seq)
    } else {
      where.push('(e.seq > ? OR (e.seq = ? AND e.entryId > ?))')
      args.push(cursor.seq, cursor.seq, cursor.entryId)
    }
  }
  if (indexTerms) {
    where.push(`e.rowid IN (SELECT t.entry FROM ${getStorePort().index.INDEX_ALIAS}.terms t WHERE t.term IN (${placeholders(p.terms.length)}))`)
    args.push(...p.terms)
  }
  return { clause: where.join(' AND '), args }
}

/** 索引下推路：按倒排命中条目（IN 子查询自然去重），同时给出命中的候选条目行数。 */
function scanIndex(db, p) {
  const { clause, args } = buildWhere(p, p.cursor, true)
  const countRow = db
    .prepare(`SELECT COUNT(*) AS c FROM entries e JOIN frames f ON f.frameId = e.frameId WHERE ${clause}`)
    .get(...args)
  const scanned = Number(countRow?.c ?? 0)
  const raw = db
    .prepare(
      `SELECT ${ROW_COLUMNS}
         FROM entries e JOIN frames f ON f.frameId = e.frameId
        WHERE ${clause}
        ORDER BY e.seq ASC, e.entryId ASC
        LIMIT ?`,
    )
    .all(...args, p.limit + 1)
  return { raw, scanned, withHits: false }
}

/**
 * 表扫描路：顺序扫原文（entries + frames），按 seq,entryId 升序。
 * - terms 非空：逐行用与入库同一套切词口径判命中，收够 limit+1 条即停；scanned 记实际扫过的行数。
 * - terms 为空：不加词面条件，直接 SQL LIMIT limit+1 取行。
 */
function scanTable(db, p) {
  const useTerms = p.terms.length > 0
  const { clause, args } = buildWhere(p, p.cursor, false)
  if (!useTerms) {
    const raw = db
      .prepare(
        `SELECT ${ROW_COLUMNS}
           FROM entries e JOIN frames f ON f.frameId = e.frameId
          WHERE ${clause}
          ORDER BY e.seq ASC, e.entryId ASC
          LIMIT ?`,
      )
      .all(...args, p.limit + 1)
    return { raw, scanned: raw.length, withHits: false }
  }

  const termSet = new Set(p.terms)
  const kept = []
  let scanned = 0
  const stmt = db.prepare(
    `SELECT ${ROW_COLUMNS}
       FROM entries e JOIN frames f ON f.frameId = e.frameId
      WHERE ${clause}
      ORDER BY e.seq ASC, e.entryId ASC`,
  )
  for (const row of stmt.iterate(...args)) {
    scanned += 1
    const hits = termHits(row.textNorm, termSet)
    if (hits.length === 0) continue
    kept.push({ row, hits })
    if (kept.length > p.limit) break
  }
  return { raw: kept, scanned, withHits: true }
}

/** 原文行 → rows 条目（固定字段；text 只给前 500 字，chars 为正文真实长度）。 */
function buildRow(row, hits) {
  const textNorm = String(row.textNorm ?? '')
  const channel = String(row.entryChannel ?? '').trim() || String(row.frameChannel ?? '').trim()
  return {
    entryId: row.entryId,
    frameId: row.frameId,
    sessionId: row.sessionId,
    seq: row.seq,
    ts: row.ts,
    role: row.role,
    speaker: row.speaker,
    userId: String(row.userId ?? '').trim(),
    identity: row.identity,
    channel,
    mentionedUserIds: parseIdList(row.mentionedUserIds),
    quotedUserIds: parseIdList(row.quotedUserIds),
    cwd: row.cwd ?? '',
    text: textNorm.slice(0, TEXT_LIMIT),
    chars: textNorm.length,
    hitTerms: hits,
  }
}

/**
 * 真主干入口。
 * @param {import('node:sqlite').DatabaseSync} db
 * @param {object} [params]
 * @returns {{rows:object[], cursor:number|string|null, hasMore:boolean,
 *   cost:{scanned:number,candidates:number,ms:number,path:'index'|'table'}, degraded:string}}
 */
export function scanBase(db, params = {}) {
  const t0 = Date.now()
  // 兼容 scanBase({ db, ... }) 写法：连接句柄也可放在第二参对象里。
  if (db && typeof db.prepare !== 'function' && db.db && typeof db.db.prepare === 'function') {
    params = db
    db = db.db
  }
  if (!db || typeof db.prepare !== 'function') throw new TypeError('scanBase 需要数据库连接句柄')
  const p = normalizeParams(params)

  let degraded = ''
  let path = 'table'
  let scanned = 0
  let outcome = null

  if (p.useBlocks) {
    // 块下推尚未上线：只回约定降级码，落表扫描路保证仍出候选。
    degraded = 'blocks-missing'
  } else {
    let gate = null
    try {
      gate = indexGate(db)
    } catch {
      gate = { ok: false, code: 'index-missing' }
    }
    const gateOk = gate?.ok === true
    degraded = gateOk ? '' : String(gate?.code ?? 'index-missing')
    if (!DEGRADED_CODES.has(degraded)) degraded = 'index-missing'
    if (gateOk && p.terms.length > 0) {
      try {
        outcome = scanIndex(db, p)
        path = 'index'
      } catch (error) {
        const msg = String(error?.message ?? error)
        degraded = /busy|locked/i.test(msg) ? 'index-busy' : 'index-missing'
        outcome = null
      }
    }
  }

  if (!outcome) {
    outcome = scanTable(db, p)
    path = 'table'
  }
  scanned = outcome.scanned

  const items = outcome.withHits
    ? outcome.raw
    : outcome.raw.map((row) => ({
        row,
        hits: p.terms.length > 0 ? termHits(row.textNorm, new Set(p.terms)) : [],
      }))

  const hasMore = items.length > p.limit
  const page = items.slice(0, p.limit)
  const rows = page.map((item) => buildRow(item.row, item.hits))

  let cursor = null
  if (rows.length > 0) {
    const last = rows[rows.length - 1]
    const nextRaw = hasMore ? items[p.limit].row : null
    if (nextRaw && Number(nextRaw.seq) === Number(last.seq)) {
      // 同 seq 组在页边界被切开：带上 entryId 作同组内续取键，避免下一页漏掉同 seq 行。
      cursor = `${last.seq}|${last.entryId}`
    } else {
      cursor = Number(last.seq)
    }
  } else if (p.rawCursor !== undefined && p.rawCursor !== null && p.rawCursor !== '') {
    cursor = p.rawCursor
  }

  return {
    rows,
    cursor,
    hasMore,
    cost: { scanned, candidates: rows.length, ms: Date.now() - t0, path },
    degraded,
  }
}
