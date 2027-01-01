/**
 * audience.js —— 受众门判定底座；世界判定公开入口（纯计算在 session-world.js）。
 *
 * 职责边界：
 *   - 群 / 私世界判定（frames.channel → frames.scene → 人 / 房间；只紧不松）；
 *   - 场景二分类与条目身份矩阵：群聊＝外人侧（guest）；私聊＝主人侧或外人侧（见下）；
 *   - 条目级可见性（黑名单 / 身份矩阵 / 白名单跨群 / 当前会话隔离）；
 *   - 目录门（gateAudience）：外人侧缺群目录拒、主人侧缺工作区目录拒。
 *
 * audienceOf 判定顺序（2026-12-21 定，写死）：
 *   1) frames.channel（有值才用；qq-group: → 群世界，qq-private: → 私聊世界；空 → 往下）；
 *   2) frames.scene（group → 群；private → 私聊）；
 *   3) cwd 按分段前缀落房间（只经归藏端口的 roomOfCwd（store/config.js）；落不进 → room=null）；
 *   4) 人：identity=owner 或 userId 在主人白名单 → 主人；identity=heard（或其它明确非 owner 身份）
 *      且 userId 不在白名单 → 外人；私聊里取不到身份信息时沿用旧兼容按主人侧。
 *   冲突取严（群 > 私聊）；channels.json 只补充、不许把 group 翻回 private；
 *   世界判不出时返回 fail-closed 的 guest 受众（side=guest、scene=unknown、world=unknown），
 *   由 hub/index.js 的源入口门统一拒绝（"null 就是关"）。
 *
 */

import { normalizeChannel, roomOfCwd, openReadOnly } from './store-port.js'
import { majorityValue, parseChannel, sessionWorldFromCounts } from './session-world.js'
export { channelWorld, parseChannel } from './session-world.js'

export const SIDE = { OWNER: 'owner', GUEST: 'guest' }

/** 人档：owner 主人侧 / whitelist 白名单熟人 / guest 普通群友 / blacklist 黑名单。 */
export const TIERS = { OWNER: 'owner', WHITELIST: 'whitelist', GUEST: 'guest', BLACKLIST: 'blacklist' }

/** 身份七档：owner 你说的 / heard 别人说的 / model 她回的 / auto 主动唤醒 / plugin 插件 / external 外部转述 / unknown 兜底。 */
const IDENTITIES = ['owner', 'heard', 'model', 'auto', 'plugin', 'external', 'unknown']

/** 可见矩阵：主人侧全档；外人侧仅 heard，其余隐藏。external（截图 / 转述 / 别处读到 / 回声回发 / 摘要）外人侧隐藏。 */
const VISIBLE = {
  [SIDE.OWNER]: Object.fromEntries(IDENTITIES.map((id) => [id, true])),
  [SIDE.GUEST]: {
    owner: false,
    heard: true,
    model: false,
    auto: false,
    plugin: false,
    external: false,
    unknown: false,
  },
}

/** 规整号数组：去空去重保序。 */
function normalizeIds(list) {
  if (!Array.isArray(list)) return []
  return [...new Set(list.map((x) => String(x ?? '').trim()).filter(Boolean))]
}

/** 解析条目携带的号数组（落库为 JSON 串，也可能已是数组）；坏件回空数组。 */
function parseEntryIds(raw) {
  if (Array.isArray(raw)) return normalizeIds(raw)
  if (!raw) return []
  try {
    const arr = JSON.parse(String(raw))
    return Array.isArray(arr) ? normalizeIds(arr) : []
  } catch {
    return []
  }
}

/** 场景二分类：group → 外人侧；其余 / 空 / 判不出 → 主人侧（宽松兜底）。scene 先去空格并小写归一。 */
export function classifySide(scene) {
  const s = String(scene ?? '').trim().toLowerCase()
  return s === 'group' ? SIDE.GUEST : SIDE.OWNER
}

/** 判定问话人在该侧别下的人档；主人侧直接 owner。 */
function tierOf(side, userId, whitelist, blacklist) {
  if (side === SIDE.OWNER) return TIERS.OWNER
  if (!userId) return TIERS.GUEST
  if (blacklist.includes(userId)) return TIERS.BLACKLIST
  if (whitelist.includes(userId)) return TIERS.WHITELIST
  return TIERS.GUEST
}

/**
 * 规整受众上下文；缺省返回 null（内核直调兼容，按主人侧不过滤）。
 * @param {{side?:string, sessionId?:string, scene?:string, cwd?:string, userId?:string,
 *   whitelist?:string[], blacklist?:string[]}} [opts]
 */
export function buildAudience({ side, sessionId, scene, cwd, userId, whitelist, blacklist } = {}) {
  if (!side && !scene && !sessionId && !cwd && !userId) return null
  const resolvedSide = side || classifySide(scene)
  const finalSide = resolvedSide === SIDE.GUEST ? SIDE.GUEST : SIDE.OWNER
  const wl = normalizeIds(whitelist)
  const bl = normalizeIds(blacklist)
  const uid = String(userId ?? '').trim()
  return {
    side: finalSide,
    tier: tierOf(finalSide, uid, wl, bl),
    userId: uid,
    whitelist: wl,
    blacklist: bl,
    sessionId: String(sessionId ?? '').trim(),
    scene: String(scene ?? '').trim(),
    cwd: String(cwd ?? '').trim(),
  }
}

/** 某身份在该侧别是否可见（矩阵直查，未知身份按兜底 unknown）。 */
export function identityVisible(identity, side) {
  const id = IDENTITIES.includes(identity) ? identity : 'unknown'
  return Boolean(VISIBLE[side]?.[id])
}

/** 条目号是否命中黑名单（本人号或被 @ 的号命中黑名单，外人侧一律隐藏）。 */
function isBlacklisted(entry, audience) {
  const entryId = String(entry?.userId ?? '').trim()
  if (entryId && audience.blacklist.includes(entryId)) return true
  return parseEntryIds(entry?.mentionedUserIds).some((id) => audience.blacklist.includes(id))
}

/** 白名单豁免：本人别群发言，或本条 @ 到问话人。 */
function whitelistExempt(entry, audience) {
  const uid = audience.userId
  if (!uid) return false
  if (String(entry?.userId ?? '').trim() === uid) return true
  return parseEntryIds(entry?.mentionedUserIds).includes(uid)
}

/**
 * 单条目是否对当前受众可见。
 * 主人侧不过滤；外人侧先过黑名单与身份矩阵，再按问话人档判跨群 / 当前群。
 */
export function entryVisible(entry, audience) {
  if (!audience || audience.side !== SIDE.GUEST) return true
  if (isBlacklisted(entry, audience)) return false
  if (!identityVisible(entry?.identity, SIDE.GUEST)) return false

  // 白名单熟人：本人发言 / 被他 @ 的条目跨群可见；其余回落当前群 heard 规则。
  if (audience.tier === TIERS.WHITELIST && whitelistExempt(entry, audience)) return true

  if (!audience.sessionId) return false
  return entry?.sessionId === audience.sessionId
}

/**
 * 检索 / 写库前置门：返回拒绝原因字符串；放行返回 null。
 * - 外人侧：跨工作区（allWorkspaces）拒；取不到当前群目录拒。
 * - 主人侧：未显式跨区且取不到目录，硬拒绝，不退化全库防串区。
 * - 无 audience（直调 / 测试）放行。
 */
export function gateAudience(audience, { allWorkspaces = false, cwd = '' } = {}) {
  if (!audience) return null
  const dir = String(cwd ?? '').trim()

  if (audience.side === SIDE.GUEST) {
    if (allWorkspaces) return '群聊不允许翻全部工作区。'
    if (!dir) return '取不到当前群目录，已拦截防串区。'
    return null
  }

  // 主人侧：跨区显式允许；否则目录必填，取不到拒绝，不放开全库。
  if (!allWorkspaces && !dir) return '取不到当前工作区目录，已拦截防串区；主人侧可显式指定目录。'
  return null
}

// ── 世界判定（公开入口；多数/优先级/兜底/取严的纯规则在 session-world.js） ─────

/** 按会话读取一列的非空值计数；世界怎么定仍交给共享纯规则。 */
function majorityCounts(db, table, col, sessionId) {
  const rows = db.prepare(
    `SELECT ${col} AS v, COUNT(*) AS n FROM ${table}
      WHERE sessionId = ? AND ${col} IS NOT NULL AND ${col} <> ''
      GROUP BY ${col}`,
  ).all(sessionId)
  const counts = new Map()
  for (const row of rows ?? []) {
    const value = String(row.v)
    const n = Number(row.n) || 0
    if (value && n > 0) counts.set(value, n)
  }
  return counts
}

/**
 * 会话世界判定（只读）。返回结构：
 *   { sessionId, world:'group'|'private'|'unknown', channel, scene, source:'channel'|'scene'|'channel+scene'|'none' }
 * - channel 取 frames.channel 多数（会话世界渠道）；channel 在但前缀认不出 → 仍退 scene。
 * - scene 取 frames.scene 多数；只认 group / private，其余当 unknown。
 * - 旧库没有 channel 列（v4 直接只读打开）也安全：查列失败即退 scene。
 * 多数值、并列、渠道优先、场次兜底与冲突只紧的规则统一在 session-world.js。
 * @param {import('node:sqlite').DatabaseSync|{db?:import('node:sqlite').DatabaseSync}} db
 * @param {string} sessionId
 */
export function sessionWorld(db, sessionId) {
  const sid = String(sessionId ?? '').trim()
  const out = { sessionId: sid, world: 'unknown', channel: '', scene: '', source: 'none' }
  if (!db || !sid) return out
  const conn = db.db ?? db
  let channelCounts = new Map()
  let sceneCounts = new Map()
  try { channelCounts = majorityCounts(conn, 'frames', 'channel', sid) } catch { /* 旧库无 channel 列 / 表不在：退场次 */ }
  try { sceneCounts = majorityCounts(conn, 'frames', 'scene', sid) } catch { /* 无 frames 表：保持 unknown */ }
  const decided = sessionWorldFromCounts(channelCounts, sceneCounts)
  out.channel = decided.channel
  out.scene = decided.scene
  out.world = decided.world
  out.source = decided.source
  return out
}

/**
 * 按库路径探测会话世界（只读、不建库）：观隙 adapt.js 的 sessionWorld 唯一实现。
 * 与「unknown」区分开：
 *   - 库开不了 / 帧读不出（锁死、损坏、缺失）→ {ok:false, error:'日期取不到'}；
 *   - 库正常但会话没有帧 / 没有 channel 也没有 scene / 无 frames 表 → {ok:true, world:'unknown', source:'none'}。
 * @param {string} dbPath
 * @param {string} sessionId
 * @param {(db:object, sessionId:string)=>object} [impl]
 */
export function probeSessionWorld(dbPath, sessionId, impl = sessionWorld) {
  const sid = String(sessionId ?? '').trim()
  const unknown = { ok: true, sessionId: sid, world: 'unknown', channel: '', scene: '', source: 'none' }
  if (!sid) return unknown
  const db = openReadOnly(dbPath)
  if (!db) return { ok: false, error: '日期取不到' }
  try {
    // 先确认库真的读得动：锁死 / 损坏 / 没 frames 表，都要能与「会话无记录」分开。
    let hasFrames = false
    try {
      hasFrames = !!db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'frames'").get()
    } catch {
      return { ok: false, error: '日期取不到' }
    }
    if (!hasFrames) return unknown
    try {
      db.prepare('SELECT 1 FROM frames LIMIT 1').get()
    } catch {
      return { ok: false, error: '日期取不到' }
    }
    let info = null
    try {
      info = impl(db, sid)
    } catch {
      return { ok: false, error: '日期取不到' }
    }
    return {
      ok: true,
      sessionId: sid,
      world: info?.world === 'group' || info?.world === 'private' ? info.world : 'unknown',
      channel: String(info?.channel ?? ''),
      scene: String(info?.scene ?? ''),
      source: String(info?.source ?? 'none'),
    }
  } catch {
    return { ok: false, error: '日期取不到' }
  } finally {
    try { db.close?.() } catch { /* 关不掉不算故障 */ }
  }
}

/**
 * 按库路径给一个会话判受众（只读打开 → audienceOf → 关闭）。
 * 观隙 adapt.js 的 captureAudience 旧路径搬到这里，判定只在 hub。
 * 库开不了 / 判定抛错回 null（调用方按判不出拒）。
 * @param {{dbPath?:string, sessionId?:string, cwd?:string, rooms?:Array, audienceCfg?:object|null}} input
 */
/** 会话内入站条目给出的身份证据。唯一一种非空入站身份直接采用；私聊场次另允许
 *  owner + 仅带群信封的 heard（旧群回放残留），其余混合（无信封 heard / external / unknown 等）不猜。 */
function sessionIdentityEvidence(db, sessionId, { privateWorld = false } = {}) {
  try {
    const conn = db?.db ?? db
    if (!conn || typeof conn.prepare !== 'function') return ''
    const sqlBase = `SELECT %s
      FROM entries e JOIN frames f ON f.frameId=e.frameId
      JOIN ingest_batches b ON b.batchId=f.batchId
      WHERE e.sessionId=? AND b.status='committed' AND COALESCE(e.tombstone,0)=0
        AND e.role='inbound'`
    let rows
    try {
      rows = conn.prepare(sqlBase.replace('%s', 'e.identity AS identity, e.tags AS tags')).all(String(sessionId || ''))
    } catch {
      // 精简/旧库可能没有 tags 列：仍支持唯一身份证据，混合身份因无法核对群信封标签按 fail-closed 不认主。
      rows = conn.prepare(sqlBase.replace('%s', 'e.identity AS identity')).all(String(sessionId || ''))
    }
    const ids = new Set()
    for (const row of rows) {
      const id = String(row?.identity ?? '').trim()
      if (id) ids.add(id)
    }
    if (ids.size === 1) return String([...ids][0])
    if (!privateWorld || !ids.has('owner')) return ''
    for (const row of rows) {
      const id = String(row?.identity ?? '').trim()
      if (!id) return ''
      if (id === 'owner') continue
      if (id !== 'heard') return ''
      let groupEnvelope = false
      try {
        const tags = row?.tags ? JSON.parse(String(row.tags)) : null
        groupEnvelope = tags?.groupEnvelope === true || tags?.groupEnvelope === 1
      } catch { groupEnvelope = false }
      if (!groupEnvelope) return ''
    }
    return 'owner'
  } catch { return '' }
}
/**
 * 会话里落库的群信封证据（只读）：按群号汇总「说过话的具名说话人」集合。
 * 仅给 seamAllow 兼容判断用：会话场次已改为只由来源定（private 房也带群信封条），
 * 观隙/花园点名的群号要看该会话里是否仍有该群 ≥2 位具名说话人的旧式「群房」证据。
 * 库开不了 / 旧库缺列 / 坏数据 → null（调用方按不命中处理）。
 * @param {string} dbPath
 * @param {string} sessionId
 * @returns {{groups: Map<string, Set<string>>, ownerInbound: number}|null}
 */
export function sessionGroupEnvelopeEvidence(dbPath, sessionId) {
  const sid = String(sessionId ?? '').trim()
  if (!dbPath || !sid) return null
  const db = openReadOnly(dbPath)
  if (!db) return null
  try {
    const rows = db.prepare(`SELECT e.channel AS channel, e.speaker AS speaker
      FROM entries e JOIN frames f ON f.frameId=e.frameId
      JOIN ingest_batches b ON b.batchId=f.batchId
      WHERE e.sessionId=? AND b.status='committed' AND COALESCE(e.tombstone,0)=0
        AND e.role='inbound' AND e.channel LIKE 'qq-group:%'`).all(sid)
    const groups = new Map()
    for (const row of rows) {
      const ch = normalizeChannel(row.channel)
      if (!ch.startsWith('qq-group:')) continue
      const id = ch.slice('qq-group:'.length)
      if (!id || id === 'unknown') continue
      if (!groups.has(id)) groups.set(id, new Set())
      const speaker = String(row.speaker ?? '').trim()
      if (speaker) groups.get(id).add(speaker)
    }
    const ownerRow = db.prepare(`SELECT COUNT(*) AS n
      FROM entries e JOIN frames f ON f.frameId=e.frameId
      JOIN ingest_batches b ON b.batchId=f.batchId
      WHERE e.sessionId=? AND b.status='committed' AND COALESCE(e.tombstone,0)=0
        AND e.role='inbound' AND e.identity='owner'`).get(sid)
    const ownerInbound = Number(ownerRow?.n ?? 0)
    return { groups, ownerInbound }
  } catch {
    return null
  } finally {
    try { db.close?.() } catch { /* 关不掉不算故障 */ }
  }
}

/**
 * seamAllow 点名群在「私聊场次」里的兼容命中（2026-12-27 场次口径修复后）：
 * 会话 world 已是 private，但该会话里仍带有 seamAllow 点名群的信封条、且该群有 ≥2 位不同具名说话人
 * （旧规则下这正是会被整屋升 group 的会话）。只有这种情况才沿用 seamAllow 视同私聊/主人侧；
 * 单人回放坨、未点名群、无 speaker 证据一律不命中。
 * @param {{dbPath:string, sessionId:string, allow:string[], minSpeakers?:number, requireOwner?:boolean}} input
 */
export function seamAllowPrivateSessionHit({ dbPath, sessionId, allow, minSpeakers = 2, requireOwner = false } = {}) {
  const ids = Array.isArray(allow) ? allow.map((v) => String(v ?? '').trim()).filter(Boolean) : []
  if (ids.length === 0) return false
  const ev = sessionGroupEnvelopeEvidence(dbPath, sessionId)
  if (!ev) return false
  if (requireOwner && !(ev.ownerInbound >= 1)) return false
  for (const id of ids) {
    const speakers = ev.groups.get(id)
    if (speakers && speakers.size >= minSpeakers) return true
  }
  return false
}

export function audienceOfSession(input = {}) {
  const db = openReadOnly(input.dbPath)
  if (!db) return null
  try {
    const aud = audienceOf({
      sessionId: input.sessionId,
      db,
      cwd: input.cwd ?? '',
      rooms: Array.isArray(input.rooms) ? input.rooms : [],
      audienceCfg: input.audienceCfg ?? null,
      identity: String(input.identity ?? '').trim(),
    })
    return aud || null
  } catch {
    return null
  } finally {
    try { db.close?.() } catch { /* 关不掉不算故障 */ }
  }
}

/** 从工具 exec / 会话对象里取 sessionId（真机形状：exec.agent.session.header.id 或 .id）。 */
export function sessionIdOfExec(exec) {
  const session = exec?.agent?.session ?? exec?.session ?? null
  return String(exec?.sessionId ?? session?.header?.id ?? session?.id ?? '').trim()
}

/**
 * 当前世界（只读）：exec → sessionId → sessionWorld。
 * 无 exec / 无 sessionId / 库里没记录 → world=unknown（调用方 fail-closed；不猜）。
 * @param {object} exec
 * @param {import('node:sqlite').DatabaseSync|{db?:import('node:sqlite').DatabaseSync}} db
 */
export function currentWorld(exec, db) {
  return sessionWorld(db, sessionIdOfExec(exec))
}

// ── 受众上下文（已收拢到本文件；旧 audience-ctx.js 转发口已删除） ─────────────

/**
 * 从库里已落库的帧反查这个会话是群还是私聊。
 * @returns {'group'|'private'|''} 查不到 / 查不动时回空串（交给调用方收紧）
 */
export function sceneFromDb(db, sessionId) {
  if (!db || !sessionId) return ''
  try {
    const row = db
      .prepare(
        `SELECT scene, COUNT(*) AS n FROM frames
          WHERE sessionId = ? AND scene IS NOT NULL AND scene != ''
          GROUP BY scene ORDER BY n DESC LIMIT 1`,
      )
      .get(sessionId)
    const s = String(row?.scene ?? '').trim().toLowerCase()
    return s === 'group' || s === 'private' ? s : ''
  } catch {
    return ''
  }
}

/**
 * S4-2：tool 通道判不出执行上下文时的 fail-closed 受众（无会话、场景未知）。
 * userId 留空 → 普通群友、不享白名单；没有 cwd 时 gateBlock 直接拒，不默认主人侧放行。
 * @param {string} [cwd] 当前工作区（判不出上下文时通常为空）
 */
export function guestAudience(cwd) {
  return buildAudience({ side: SIDE.GUEST, sessionId: '', scene: 'unknown', cwd })
}

const AUDIENCE_OPTION_KEYS = [
  'sessionId', 'channel', 'scene', 'cwd', 'exec', 'userId', 'identity', 'db', 'channelMap',
  'audienceCfg', 'rooms', 'roomOf', 'title', 'agentPreset', 'whitelist', 'blacklist', 'room',
]

function looksLikeAudienceOptions(value) {
  if (!value || typeof value !== 'object') return false
  if ('agent' in value || 'message' in value || 'session' in value) return false
  return AUDIENCE_OPTION_KEYS.some((key) => key in value)
}

/** 从 audience 结果读世界（world 字段优先；旧 buildAudience 结果退 scene）。 */
export function worldOfAudience(audience) {
  if (!audience || typeof audience !== 'object') return 'unknown'
  const w = String(audience.world ?? '').trim().toLowerCase()
  if (w === 'group' || w === 'private' || w === 'unknown') return w
  const s = String(audience.scene ?? '').trim().toLowerCase()
  if (s === 'group') return 'group'
  if (s === 'private') return 'private'
  return 'unknown'
}

/** 把 audience 结果补齐世界 / 渠道 / 房间字段（不改变既有 side/scene/sessionId 语义）。 */
function withWorld(audience, extra) {
  return {
    ...audience,
    world: extra.world,
    channel: extra.channel ?? '',
    channelSource: extra.source ?? 'none',
    room: extra.room ?? null,
    roomName: extra.room?.name ?? '',
  }
}

/**
 * 从执行上下文或显式参数推受众上下文（世界判定唯一实现）。
 *
 * 兼容两种调用：
 *   audienceOf(exec, cwd, channelMap, audienceCfg, db[, { rooms, roomOf }])  —— 旧位置签名
 *   audienceOf({ sessionId, channel, scene, cwd, db, exec, userId, identity,
 *                channelMap, audienceCfg, rooms, roomOf, title, agentPreset, whitelist, blacklist })
 *
 * 返回 buildAudience 结果 + world / channel / channelSource / room / roomName。
 * 旧语义：完全没有执行上下文（exec=null / 无 session 且无 message）→ null（内核按主人侧兼容）；
 * 运行时有上下文但世界判不出 → guest + scene='unknown' + world='unknown'（入口层按 fail-closed 拒）。
 */
export function audienceOf(execOrOptions, cwdArg, channelMapArg, audienceCfgArg, dbArg, extraArg) {
  const isOptions = looksLikeAudienceOptions(execOrOptions)
  const inp = isOptions
    ? execOrOptions
    : {
        exec: execOrOptions,
        cwd: cwdArg,
        channelMap: channelMapArg,
        audienceCfg: audienceCfgArg,
        db: dbArg,
        ...(extraArg && typeof extraArg === 'object' ? extraArg : {}),
      }
  const exec = inp.exec ?? null
  const session = exec?.agent?.session ?? exec?.session ?? null
  if (!isOptions) {
    if (!session && !exec?.message) return null
  } else if (!exec && !session && inp.sessionId == null && inp.channel == null && inp.scene == null && inp.cwd == null) {
    return null
  }

  const header = session?.header ?? {}
  const msg = exec?.message ?? {}
  const sessionId = inp.sessionId != null
    ? String(inp.sessionId).trim()
    : String(header.id ?? session?.id ?? '').trim()
  const cwd = String(inp.cwd ?? '').trim()
  // title / agentPreset 仍收，但不再参与世界判定（T-155：标题关键词 / 预设名那两档已删）。
  const cfg = inp.audienceCfg ?? {}
  const whitelist = cfg.whitelist ?? inp.whitelist
  const blacklist = cfg.blacklist ?? inp.blacklist
  let userId = String(
    inp.userId ?? msg.userId ?? msg.senderId ?? msg.peerId ?? msg.from ?? header.userId ?? '',
  ).trim()
  let identity = String(inp.identity ?? msg.identity ?? header.identity ?? '').trim()

  // 房间：只调 store/config.js 的唯一认屋函数；可注入 roomOf 便于测试 / 换线。
  let room = inp.room && typeof inp.room === 'object' ? inp.room : null
  if (!room) {
    try {
      if (typeof inp.roomOf === 'function') room = inp.roomOf(cwd, inp.rooms ?? null) || null
      else if (inp.rooms !== undefined || inp.roomOf === undefined) room = roomOfCwd(cwd, inp.rooms ?? null)
    } catch {
      room = null
    }
  }

  // 1) 库内世界（frames.channel 优先 → frames.scene；只紧不松）。
  const wi = sessionId
    ? sessionWorld(inp.db, sessionId)
    : { sessionId: '', world: 'unknown', channel: '', scene: '', source: 'none' }
  let world = wi.world
  let channel = wi.channel
  let scene = wi.scene
  let source = wi.source

  // 显式 channel（调用方交上来的这一批渠道）：只在更严或补充时生效。
  if (inp.channel) {
    const pc = parseChannel(inp.channel)
    if (pc.world === 'group' || pc.world === 'private') {
      if (world === 'unknown') {
        world = pc.world
        channel = pc.channel
        scene = scene || pc.world
        source = 'channel'
      } else if (pc.world === 'group' && world !== 'group') {
        world = 'group'
        channel = pc.channel
        scene = scene || 'group'
        source = 'channel+scene'
      } else if (!channel) {
        channel = pc.channel
      }
    }
  }

  // 显式 scene（group / private）：只紧不松。
  const explicitScene = String(inp.scene ?? '').trim().toLowerCase()
  if (explicitScene === 'group' || explicitScene === 'private') {
    if (world === 'unknown') {
      world = explicitScene
      scene = scene || explicitScene
      source = 'scene'
    } else if (explicitScene === 'group' && world !== 'group') {
      world = 'group'
      scene = scene || 'group'
      source = 'channel+scene'
    } else if (!scene) {
      scene = explicitScene
    }
  }

  // 会话 id 上的桥前缀（qqb-g- / qqb-p- / qq-group: / qq-private:）：这是桥写进会话名的约定，
  // 照认；与标题关键词、agentPreset 那两档软猜不是一回事（那两档 T-155 已删）。
  if (world === 'unknown') {
    const byId = parseChannel(sessionId)
    if (byId.world === 'group' || byId.world === 'private') {
      world = byId.world
      channel = channel || byId.channel
      scene = scene || byId.world
      source = source === 'none' ? 'session-id' : source
    }
  }

  // 判群私只留这几档（T-155）：frames.channel（上文）→ frames.scene（上文）→ 会话名桥前缀（上一步）
  // → channels.json 映射 → 判不出就当关。
  // 只紧不松：映射只许把 unknown 补成 group / private，不许把已判出的 group 翻回 private。
  let guessed = 'unknown'
  try {
    if (sessionId) {
      const cm = inp.channelMap
      const channelMap = cm && typeof cm.get === 'function'
        ? cm
        : cm && typeof cm === 'object'
          ? new Map(Object.entries(cm))
          : null
      const mapped = channelMap ? channelMap.get(sessionId) : null
      const m = mapped == null ? '' : String(mapped).trim().toLowerCase()
      if (m === 'group' || m === 'private') guessed = m
    }
  } catch {
    guessed = 'unknown'
  }
  if (guessed === 'group' && world !== 'group') {
    world = 'group'
    scene = scene || 'group'
    if (source === 'none') source = 'scene'
  } else if (guessed === 'private' && world === 'unknown') {
    world = 'private'
    scene = scene || 'private'
    if (source === 'none') source = 'scene'
  }

  // 私聊世界只把明确的主人身份、或已确认在白名单中的号认作主人侧。
  // R-06（主人 2026-12-27 明确覆盖）：没有 identity、也没有可信白名单号的私聊不再默认主人，按 guest 收紧。
  if (!userId && world === 'private') {
    const pc = parseChannel(channel)
    if (pc.world === 'private' && pc.id && pc.id !== 'unknown') userId = pc.id
  }
  // R-06（2026-12-28 修订）：调用方没给显式身份时，仅 private 世界用库内入站证据补认主；
  // 群世界、显式非 owner 身份、无证据 / 混合其他身份都不补。
  if (!identity && world === 'private' && sessionId && inp.db) {
    identity = sessionIdentityEvidence(inp.db, sessionId, { privateWorld: true })
  }
  const wlList = normalizeIds(whitelist)
  const base = { cwd, userId, whitelist, blacklist }

  if (!world || world === 'unknown') {
    const aud = buildAudience({
      side: SIDE.GUEST,
      sessionId: sessionId || '',
      scene: 'unknown',
      ...base,
    })
    return withWorld(aud, { world: 'unknown', channel, source: source || 'none', room })
  }

  if (world === 'group') {
    const aud = buildAudience({ sessionId, scene: 'group', ...base })
    return withWorld({ ...aud, side: SIDE.GUEST, tier: tierOf(SIDE.GUEST, userId, wlList, normalizeIds(blacklist)) },
      { world: 'group', channel, source, room })
  }

  // world === 'private'：默认外人；只有明确 owner 身份，或白名单明确包含该 userId 才放主人侧。
  // 空 identity + 空 userId、空 identity + 不在白名单/白名单为空，全部 fail-closed。
  const side = (identity === 'owner' || (!!userId && wlList.includes(userId))) ? SIDE.OWNER : SIDE.GUEST
  const aud = buildAudience({ side, sessionId, scene: 'private', ...base })
  return withWorld(aud, { world: 'private', channel, source, room })
}
