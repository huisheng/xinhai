/**
 * importance.js —— 条目重要度只读标签（T-85，治理侧派生口径）。
 *
 * 边界：
 *   - 只用库内已有结构信号（entries / frames），不调外部打分 / 嵌入模型，
 *     不读正文语义，不落任何新表 / 新列 / 新行；`labelEntries` 只做 SELECT。
 *   - 纯粹是治理侧诊断标签：**不进召回分、不改 GC 删除判据 / 排序 / 删除行为**。
 *     本模块不 import recall / gc / hub，也不被它们引用；输出只读快照，重算结果幂等。
 *   - 同一份输入（条目字段 + 帧归屋）得到同一份输出；核心 `gradeImportance`
 *     是无时钟、无随机、无 IO 的纯函数，不改入参。
 *   - 第二轮审阅 F-05：历史 recalls / query_log topIds / usage_samples 不再参与升档；
 *     调用方即使仍传 context.recalls / findHits 也完全忽略（不读、不加分、不封顶）。
 *     这些记录只在别处作不参与决策的诊断留档。
 *
 * 档位（level 0→3）：
 *   0 low       低    —— 非主人 / 非模型的低信任来源、空白正文等
 *   1 normal    常规  —— 群聊主人发言、群内他人 / 模型正文、未知来源兜底
 *   2 important 重要  —— 主人侧私聊的亲口发言（纯结构基线最高档）
 *   3 core      核心  —— 保留既有档位表 / 计数形状；无反馈抬档后纯结构基线不会产生 core
 *
 * 信号：
 *   1) base：role + identity（identity 缺列时按 sourceKind 保守回退）+ 会话侧别。
 *      - 主人侧（private / qq-private）的 inbound owner → important；
 *        群聊 / 判不出侧的 owner inbound → normal（保守不抬到重要）。
 *      - heard / model → normal；auto / plugin / external / unknown 入站 → low；
 *        未知身份但 role=outbound → normal 兜底。
 *      - 侧别取值序：entries.channel → frames.channel → frames.scene；认不出算 unknown（按非主人侧封顶）。
 *   2) 上限 / 降档（只由结构 / 标签 / 正文决定）：
 *      - 非主人侧：≤ important；标签 tags.risk 非空：≤ normal；tags.foreignGroup=true：≤ normal。
 *      - 正文为空 / 纯空白（含 thinking-only 壳）：强制 low。
 *      - tombstone=1：默认在 `labelEntries` 跳过（excluded / 已移除），不计入档位分布。
 *
 * 输出：`{ entryId, key, level, label, reasons }`
 *   key 为档位稳定键（low / normal / important / core，墓碑 excluded），label 为中文名，
 *   reasons 是逐项可复算的诊断串（base / world / tag / feedback-ignored / cap / blank）。
 */

export const IMPORTANCE_VERSION = 1

/** 数值档位（越大越重要）。 */
export const LEVELS = Object.freeze({
  LOW: 0,
  NORMAL: 1,
  IMPORTANT: 2,
  CORE: 3,
})

/** 档位表：下标即 level。 */
export const TIERS = Object.freeze([
  Object.freeze({ level: 0, key: 'low', label: '低' }),
  Object.freeze({ level: 1, key: 'normal', label: '常规' }),
  Object.freeze({ level: 2, key: 'important', label: '重要' }),
  Object.freeze({ level: 3, key: 'core', label: '核心' }),
])

/** 墓碑条目的只读占位档（默认不出现在 labelEntries 结果里）。 */
export const EXCLUDED_TIER = Object.freeze({ level: -1, key: 'excluded', label: '已移除' })

/** 历史 T-85 证据阈值（F-05 起已停用，不再抬档；保留导出只为旧导入兼容）。 */
export const EVIDENCE_LIFT_MIN = 3
/** 同上：历史核心档证据阈值，不参与档位。 */
export const EVIDENCE_CORE_MIN = 10

const EMPTY_COUNTS = () => ({ core: 0, important: 0, normal: 0, low: 0 })

/** 归一成小写去空白串，用于比对；不改变展示用原值之外的东西。 */
const norm = (value) => String(value ?? '').trim().toLowerCase()

/** level → 档位 key（诊断串用）。 */
function levelKey(level) {
  return TIERS[level]?.key ?? 'low'
}

/** 解析 tags（对象 / JSON 串 / 坏件），坏件回空对象不抛。 */
export function parseImportanceTags(raw) {
  if (raw && typeof raw === 'object' && !Array.isArray(raw)) return raw
  if (typeof raw !== 'string' || !raw.trim()) return {}
  try {
    const value = JSON.parse(raw)
    return value && typeof value === 'object' && !Array.isArray(value) ? value : {}
  } catch {
    return {}
  }
}

/** 会话侧别（纯函数）：优先条目级 channel，其次帧 channel，再次帧 scene；认不出即 unknown。 */
export function resolveImportanceWorld(entry = {}, frame = {}) {
  const e = entry && typeof entry === 'object' ? entry : {}
  const f = frame && typeof frame === 'object' ? frame : {}
  const entryChannel = norm(e.channel)
  const frameChannel = norm(f.channel)
  const scene = norm(f.scene)
  let world = 'unknown'
  let from = 'none'
  if (entryChannel.startsWith('qq-group:')) { world = 'group'; from = 'entry.channel' }
  else if (entryChannel.startsWith('qq-private:')) { world = 'owner'; from = 'entry.channel' }
  else if (frameChannel.startsWith('qq-group:')) { world = 'group'; from = 'frame.channel' }
  else if (frameChannel.startsWith('qq-private:')) { world = 'owner'; from = 'frame.channel' }
  else if (scene === 'group') { world = 'group'; from = 'frame.scene' }
  else if (scene === 'private') { world = 'owner'; from = 'frame.scene' }
  return { world, from, entryChannel, frameChannel, scene }
}

/** 外部显式 world 的归一：认 owner / private 为主人侧，group / guest 为群侧，其余 unknown。 */
function normalizeWorld(value) {
  const w = norm(value)
  if (w === 'owner' || w === 'private' || w === 'owner-side' || w === 'owner_side') return 'owner'
  if (w === 'group' || w === 'guest') return 'group'
  return 'unknown'
}

function resolveWorld(entry, context) {
  const ctx = context && typeof context === 'object' ? context : {}
  if (ctx.world !== undefined && ctx.world !== null && String(ctx.world).trim() !== '') {
    const world = normalizeWorld(ctx.world)
    const resolved = resolveImportanceWorld(entry, ctx.frame)
    return { ...resolved, world, from: 'context.world', rawWorld: norm(ctx.world) }
  }
  return resolveImportanceWorld(entry, ctx.frame)
}

/** identity 缺列 / 空值时按 sourceKind 保守回退（owner 仅主人侧 user 才认）。 */
function deriveIdentityFromKind(sourceKind, world) {
  const sk = norm(sourceKind)
  if (sk === 'user') return world === 'owner' ? 'owner' : 'heard'
  if (sk === 'model') return 'model'
  if (sk === 'qq' || sk === 'wechat') return 'heard'
  if (['fish-wake', 'fish', 'proactive', 'auto'].includes(sk)) return 'auto'
  if (sk.startsWith('plugin:')) return 'plugin'
  if (['external', 'quote', 'relay', 'screenshot', 'summary', 'snapshot', 'transcribe'].includes(sk)) return 'external'
  return ''
}

/** 正文是否为空 / 纯空白；DB 适配层给 blank，纯函数入参可用 text 或 blank。 */
function isBlankEntry(entry) {
  const e = entry && typeof entry === 'object' ? entry : {}
  if (e.blank === true || e.blank === 1) return true
  if (e.blank === false || e.blank === 0) return false
  if (typeof e.text === 'string') return e.text.trim() === ''
  return false
}

/**
 * 纯函数：给一条条目定重要度档。
 * @param {object} entry 条目（entryId / role / identity / sourceKind / tags / channel / text|blank / tombstone）
 * @param {object} [context] 只读上下文：{ world?, frame?:{scene,channel} }；旧 recalls/findHits 字段忽略
 * @returns {{entryId:string,key:string,level:number,label:string,reasons:string[]}}
 */
export function gradeImportance(entry = {}, context = {}) {
  const e = entry && typeof entry === 'object' ? entry : {}
  const ctx = context && typeof context === 'object' ? context : {}
  const entryId = String(e.entryId ?? '')

  if (Number(e.tombstone) === 1 || e.tombstone === true) {
    return {
      entryId,
      key: EXCLUDED_TIER.key,
      level: EXCLUDED_TIER.level,
      label: EXCLUDED_TIER.label,
      reasons: ['tombstone:1->excluded'],
    }
  }

  const worldInfo = resolveWorld(e, ctx)
  const world = worldInfo.world
  // 保守口径：除主人侧外，群聊 / 判不出都按非主人侧处理（封顶 important）。
  const side = world === 'owner' ? 'owner' : 'group'
  const role = norm(e.role)
  const sourceKind = norm(e.sourceKind)
  const identityRaw = norm(e.identity)
  let identity = identityRaw
  let identityFrom = 'identity'
  if (!identity) {
    identity = deriveIdentityFromKind(sourceKind, world)
    identityFrom = identity ? 'sourceKind' : 'default'
    if (!identity) identity = 'unknown'
  }

  let base = LEVELS.LOW
  if (identity === 'owner') {
    base = role === 'inbound' && side === 'owner' ? LEVELS.IMPORTANT : LEVELS.NORMAL
  } else if (identity === 'model' || identity === 'heard') {
    base = LEVELS.NORMAL
  } else if (identity === 'unknown' && role === 'outbound') {
    base = LEVELS.NORMAL
  }

  const reasons = []
  const identityNote = identityFrom === 'identity' ? 'identity' : `${identityFrom}=${sourceKind || '-'}`
  reasons.push(`base:role=${role || '-'},identity=${identity}(${identityNote}),sourceKind=${sourceKind || '-'},side=${side}->${levelKey(base)}`)
  if (worldInfo.from === 'context.world') {
    reasons.push(`world:context.world=${worldInfo.rawWorld}->${world}`)
  } else {
    reasons.push(`world:entry.channel=${worldInfo.entryChannel || '-'},frame.channel=${worldInfo.frameChannel || '-'},frame.scene=${worldInfo.scene || '-'}->${world}`)
  }

  const tags = parseImportanceTags(e.tags)
  const risk = Array.isArray(tags.risk) ? tags.risk.map((x) => norm(x)).filter(Boolean) : []
  const foreignGroup = tags.foreignGroup === true || norm(tags.foreignGroup) === 'true'
  if (risk.length) reasons.push(`tag:risk=${risk.join('+')}`)
  if (foreignGroup) reasons.push('tag:foreignGroup=true')
  if (tags.groupEnvelope === true) reasons.push('tag:groupEnvelope=true')

  // F-05：历史 recalls / findHits 不再抬档或改封顶——不读 ctx.recalls / ctx.findHits。
  // 固定写一条可复算的说明：reasons 只随条目结构与帧归屋变化。
  reasons.push('feedback:historical recalls/findHits ignored（历史反馈已忽略，不参与档位）')
  let level = base

  if (side !== 'owner' && level > LEVELS.IMPORTANT) {
    level = LEVELS.IMPORTANT
    reasons.push('cap:non-owner-side<=important')
  }
  if (risk.length && level > LEVELS.NORMAL) {
    level = LEVELS.NORMAL
    reasons.push('cap:tag-risk<=normal')
  }
  if (foreignGroup && level > LEVELS.NORMAL) {
    level = LEVELS.NORMAL
    reasons.push('cap:tag-foreignGroup<=normal')
  }
  if (isBlankEntry(e)) {
    reasons.push(level === LEVELS.LOW ? 'blank:text->low' : `blank:text->low(was ${levelKey(level)})`)
    level = LEVELS.LOW
  }

  const tier = TIERS[level] ?? TIERS[LEVELS.LOW]
  return { entryId, key: tier.key, level: tier.level, label: tier.label, reasons }
}

/** `gradeImportance` 的别名，语义更贴「打一条标签」。 */
export function labelEntry(entry, context = {}) {
  return gradeImportance(entry, context)
}

const UNAVAILABLE = () => ({
  version: IMPORTANCE_VERSION,
  available: false,
  total: 0,
  tombstoned: 0,
  counts: EMPTY_COUNTS(),
  labels: [],
})

function safeAll(db, sql) {
  try {
    return db.prepare(sql).all()
  } catch {
    return null
  }
}

const tableCols = (db, table) => {
  const rows = safeAll(db, `PRAGMA table_info("${table}")`)
  return new Set((rows ?? []).map((r) => String(r.name ?? '')))
}

/**
 * 读库并给全部条目打标签（只读 SELECT，可重复调用；结果按 entryId 排序）。
 * 老库缺列 / 缺 frames：对应结构按既有兜底，不抛；不再查询 recalls / query_log。
 * @param {object} db 帧库句柄
 * @param {{includeTombstones?:boolean}} [options]
 * @returns {{version:number,available:boolean,total:number,tombstoned:number,counts:object,labels:object[]}}
 */
export function labelEntries(db, options = {}) {
  if (!db || typeof db.prepare !== 'function') return UNAVAILABLE()
  const includeTombstones = options?.includeTombstones === true
  const cols = tableCols(db, 'entries')
  if (!cols.has('entryId')) return UNAVAILABLE()

  const col = (name) => (cols.has(name) ? `"${name}"` : `'' AS "${name}"`)
  const blankExpr = cols.has('text')
    ? `CASE WHEN "text" IS NULL OR trim("text", char(32,9,10,11,12,13,160,12288)) = '' THEN 1 ELSE 0 END`
    : '1'
  const entrySql = `SELECT ${['entryId', 'frameId', 'role', 'identity', 'sourceKind', 'tags', 'channel', 'tombstone'].map(col).join(', ')}, ${blankExpr} AS "blank" FROM entries ORDER BY "entryId"`
  const rows = safeAll(db, entrySql)
  if (rows === null) return UNAVAILABLE()

  const frames = new Map()
  const frameCols = tableCols(db, 'frames')
  if (frameCols.has('frameId')) {
    const fScene = frameCols.has('scene') ? '"scene"' : `'' AS "scene"`
    const fChannel = frameCols.has('channel') ? '"channel"' : `'' AS "channel"`
    for (const r of safeAll(db, `SELECT "frameId", ${fScene}, ${fChannel} FROM frames`) ?? []) {
      frames.set(String(r.frameId ?? ''), { scene: r.scene, channel: r.channel })
    }
  }

  const labels = []
  const counts = EMPTY_COUNTS()
  let tombstoned = 0
  for (const row of rows) {
    const isTombstone = Number(row.tombstone) === 1
    if (isTombstone && !includeTombstones) {
      tombstoned++
      continue
    }
    const entryId = String(row.entryId ?? '')
    const label = gradeImportance(row, {
      frame: frames.get(String(row.frameId ?? '')),
    })
    if (label.key === 'excluded') {
      tombstoned++
      if (!includeTombstones) continue
      counts.excluded = (counts.excluded ?? 0) + 1
    } else if (label.key in counts) {
      counts[label.key]++
    }
    labels.push(label)
  }

  return {
    version: IMPORTANCE_VERSION,
    available: true,
    total: labels.length,
    tombstoned,
    counts,
    labels,
  }
}

/**
 * 汇总（给 diag / 面板）：不返回逐条 labels，只给档位分布与墓碑跳过数。
 * @param {object} db
 */
export function importanceSummary(db) {
  const res = labelEntries(db)
  return {
    version: res.version,
    available: res.available,
    total: res.total,
    tombstoned: res.tombstoned,
    counts: res.counts,
  }
}

/**
 * 诊断文本行（接在 diagReportLines 现有三账之后；只读、不泄 entryId / 正文 / userId）。
 * @param {object} db
 * @returns {string[]}
 */
export function importanceReportLines(db) {
  const s = importanceSummary(db)
  if (!s.available) return ['重要度标签（只读治理标签，不进召回/GC；v1）：无源']
  const c = s.counts
  const tomb = s.tombstoned > 0 ? `（墓碑跳过 ${s.tombstoned}）` : ''
  return [
    `重要度标签（只读治理标签，不进召回/GC；v${s.version}；条目 ${s.total}）：核心 ${c.core}｜重要 ${c.important}｜常规 ${c.normal}｜低 ${c.low}${tomb}`,
  ]
}
