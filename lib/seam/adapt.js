/**
 * seam/adapt.js —— 观隙的取数适配边界：经本模块 runtime-port.js 取用启注入的 hub / store 能力，不直接跨模块引用。
 *
 * 对外接口（其余文件只经这里）：
 *   - sessionInfo(sessionId)            → {cwd, firstDate, lastDate, count} | null（hub lite 事实）
 *   - sessionWorld(sessionId)           → {ok:true, world:'group'|'private'|'unknown', ...} | {ok:false, error}
 *                                         （hub/audience.js 的 probeSessionWorld；channel → scene 只紧不松）
 *   - days({cwd, since, until})         → {days:[{date, entries, frames}]}（经 hub recall source=lite）
 *   - books({cwd, room, dateRange})     → 手写本清单（经 hub recall source=books → store/books）
 *   - book({cwd, room, name, date})     → 手写本单篇（经 hub recall source=books）
 *   - lastWrite(room) / scan(room)      → 落笔日 / 已落笔日期集（经 hub recall source=lite → store/books）
 *   - knownHerSessions()                → Set<string>（hub lite 读 fish 台账）
 *
 * 边界（阶段 3）：
 *   - 本文件不直连 SQLite、不写 SQL、不打开库、不写任何盘；
 *   - 取数一律经 hub（books / lite）；群 / 私结论只认 hub（audienceOf / probeSessionWorld）；
 *   - 认屋只调归藏 roomOfCwd()（经 runtime-port）；从未判过会话（旧直调 / 单测）才用 hub 的
 *     legacyOwner 兼容口取数（不再直读库）。
 */

import {
  parseSeamConfig, roomOfCwd, recall,
  audienceOfSession, parseChannel, probeSessionWorld, seamAllowPrivateSessionHit,
  daysFact, knownHerSessionsFact, sessionInfoFact,
} from './runtime-port.js'

/**
 * 会话 → 帧库里的出生目录与历史跨度（只读）。找不到 / 库不可用回 null。
 * gapwatch 用 cwd 匹配房间；firstDate 用于「是不是她早就存在的会话」判断。
 */
export function sessionInfo(dbPath, sessionId) {
  return sessionInfoFact({ dbPath, sessionId })
}

/**
 * 会话世界（判群私）：sessionId → frames.channel 多数 → 退 frames.scene 多数（hub 唯一实现）。
 * 库开不了 / 帧读不出 → {ok:false, error:'日期取不到'}；无记录 → {ok:true, world:'unknown'}。
 * @param {string} dbPath
 * @param {string} sessionId
 * @param {(db:object, sessionId:string)=>object} [impl]
 */
export function sessionWorld(dbPath, sessionId, impl) {
  return probeSessionWorld(dbPath, sessionId, impl)
}

/**
 * 按日期数有会话的帧（不读正文，不过滤群私）。库不可用 / 查询失败抛错。
 * @param {string} dbPath
 * @param {{cwd?:string, since?:string, until?:string}} query
 */
export function days(dbPath, query = {}) {
  return {
    days: daysFact({ dbPath, cwd: query?.cwd, since: query?.since, until: query?.until }),
  }
}

function cleanString(value) {
  return typeof value === 'string' ? value.trim() : ''
}

function resolveRoomFor(query, getConfig) {
  if (query?.room && typeof query.room === 'object') return query.room
  const config = typeof getConfig === 'function' ? getConfig() : null
  return roomOfCwd(query?.cwd, config) || null
}

/** 手写本清单：经 hub recall source=books（store/books 的 listBooks）。 */
export function books(query = {}, { paths = null, getConfig = null } = {}) {
  const room = resolveRoomFor(query, getConfig)
  if (!room) return { ok: false, error: '这不是任何一间屋' }
  return recall({
    source: 'books',
    action: 'books',
    cwd: room.cwd || query?.cwd || '',
    room,
    paths,
    dbPath: query?.dbPath,
    dateRange: query?.dateRange,
    now: query?.now,
    today: query?.today,
    timeZone: query?.timeZone || paths?.timeZone || '',
    legacyOwner: true,
  })
}

/** 手写本单篇：经 hub recall source=books（store/books 的 readBook）。 */
export function book(query = {}, { paths = null, getConfig = null } = {}) {
  const room = resolveRoomFor(query, getConfig)
  if (!room) return { ok: false, error: '这不是任何一间屋' }
  return recall({
    source: 'books',
    action: 'books read',
    cwd: room.cwd || query?.cwd || '',
    room,
    paths,
    dbPath: query?.dbPath,
    name: query?.name,
    date: query?.date,
    now: query?.now,
    today: query?.today,
    timeZone: query?.timeZone || paths?.timeZone || '',
    legacyOwner: true,
  })
}

/** fish 落盘台账里「她自己的会话」集合（只读，hub lite 事实）。 */
export function knownHerSessions(paths = {}) {
  return knownHerSessionsFact(paths)
}

/**
 * 供 attachSeam / 测试注入的适配对象。
 *
 * 阶段 3：取数 / 判群私 / 认屋全走 hub 与 store/config 的唯一实现——
 *   - sessionWorld 走 hub/audience.js 的 probeSessionWorld（channel 优先、scene 回退）；
 *   - 判过世界（private / group / unknown）后，books / book / days / lastWrite / scan
 *     一律经 hub/index.js 的 recall 取数，入口门先过（群 / 私聊外人 / 无房间 / 判不出都拒）；
 *   - 从未判过会话（独立单测 / 旧直调）沿用 hub 的 legacyOwner 兼容口，不直读库。
 */
export function createAdapt({ paths, getConfig = null } = {}) {
  const dbPath = paths?.db || ''
  let lastAudience = null
  let judged = false

  const readConfig = () => {
    try {
      return parseSeamConfig(typeof getConfig === 'function' ? getConfig() : null)
    } catch {
      return null
    }
  }

  // 用只读句柄按溯流 audienceOf 结论定世界 / 房间；开不出库则记 null（入口按判不出拒）。
  const captureAudience = (sessionId) => {
    try {
      const info = sessionInfo(dbPath, sessionId)
      const raw = typeof getConfig === 'function' ? getConfig() : null
      const cfg = parseSeamConfig(raw)
      let aud = audienceOfSession({
        dbPath,
        sessionId,
        cwd: info?.cwd ?? '',
        rooms: Array.isArray(cfg?.rooms) ? cfg.rooms : [],
        audienceCfg: raw?.audience ?? raw?.xinhai?.audience ?? null,
      })
      // 观隙放行名单（2026-12-21）：点名过的群在这里折算成私聊口径再交给 hub。
      // 门本身不动（hub 仍按群拒），只换观隙这一条路上的世界结论；没点名的一律照旧。
      const allow = Array.isArray(cfg?.seamAllow) ? cfg.seamAllow.map((v) => String(v ?? '').trim()).filter(Boolean) : []
      const groupId = parseChannel(String(aud?.channel ?? '')).id
      if (aud && aud.world === 'group' && groupId && allow.includes(groupId)) {
        aud = { ...aud, world: 'private', scene: 'private', side: 'owner', tier: 'owner', seamAllowHit: true }
      } else if (aud && aud.world === 'private' && aud.side !== 'owner'
        && seamAllowPrivateSessionHit({ dbPath, sessionId, allow })) {
        // 2026-12-27：群信封改条级后，示例房甲这类点名的群房场次回 private；旧式「点名群 ≥2 位说话人」证据仍在时
        // 沿用 seamAllow 视同主人私聊，只补 side，不改世界渠道。
        aud = { ...aud, side: 'owner', tier: 'owner', seamAllowHit: true }
      }
      lastAudience = aud
    } catch {
      lastAudience = null
    }
  }

  // 判过世界（含判不出）就一律走溯流入口：入口门会替我们拒 group、私聊外人、无房间、判不出。
  // 从未判过（旧直调 / 单测）返回 null，调用方用 legacyOwner 兼容口。
  const judgedAudience = (room) => {
    if (!judged) return null
    const safeRoom = room && typeof room === 'object' ? room : null
    if (lastAudience && lastAudience.world && lastAudience.world !== 'unknown') {
      return {
        ...lastAudience,
        room: safeRoom,
        roomName: safeRoom?.name ?? '',
        cwd: safeRoom?.cwd || lastAudience.cwd || '',
      }
    }
    return {
      side: 'guest',
      sessionId: '',
      scene: 'unknown',
      world: 'unknown',
      cwd: safeRoom?.cwd || lastAudience?.cwd || '',
      room: safeRoom,
      roomName: safeRoom?.name ?? '',
    }
  }

  // R-17：观隙断档提醒只允许真正的「主人私聊」。这里用原始受众判定，
  // 不沿用上面给观隙开会话的 seamAllow 群例外，也不猜默认主人。
  const ownerPrivate = (sessionId) => {
    try {
      const sid = String(sessionId ?? '').trim()
      if (!sid) return false
      const info = sessionInfo(dbPath, sid)
      const raw = typeof getConfig === 'function' ? getConfig() : null
      const cfg = parseSeamConfig(raw)
      const aud = audienceOfSession({
        dbPath,
        sessionId: sid,
        cwd: info?.cwd ?? '',
        rooms: Array.isArray(cfg?.rooms) ? cfg.rooms : [],
        audienceCfg: raw?.audience ?? raw?.xinhai?.audience ?? null,
      })
      return !!(aud && aud.side === 'owner' && aud.world === 'private')
    } catch {
      return false
    }
  }

  const callLite = (action, room, extra = {}) => {
    const aud = judgedAudience(room)
    const input = {
      source: 'lite',
      action,
      cwd: room?.cwd || extra.cwd || '',
      room,
      dbPath,
      ...extra,
    }
    if (aud) input.audience = aud
    else input.legacyOwner = true
    return recall(input)
  }

  return {
    dbPath,
    sessionInfo: (sessionId) => sessionInfo(dbPath, sessionId),
    ownerPrivate,
    sessionWorld: (sessionId, impl) => {
      const res = sessionWorld(dbPath, sessionId, impl)
      if (res?.ok) {
        judged = true
        if (res.world !== 'unknown') captureAudience(sessionId)
        else lastAudience = null
      }
      return res
    },
    days: (query = {}) => {
      const cfg = readConfig()
      const room = query?.room || roomOfCwd(query?.cwd, cfg) || null
      const aud = judgedAudience(room)
      const hasRooms = Array.isArray(cfg?.rooms) && cfg.rooms.length > 0
      // 缺省单测 / 旧直调（无 rooms 可选、也没判过）保持主人侧兼容口；
      // 判过世界后一律过入口门（群 / 外人 / 判不出 / 有 rooms 却落不进都拒）。
      const legacy = !aud || (!room && aud.world === 'private' && aud.side === 'owner' && !hasRooms)
      const input = {
        source: 'lite',
        action: 'days',
        cwd: room?.cwd || query?.cwd || '',
        room,
        dbPath,
        since: query?.since,
        until: query?.until,
      }
      if (legacy) input.legacyOwner = true
      else input.audience = aud
      const res = recall(input)
      if (res?.ok) return { days: res.days ?? [] }
      throw new Error(res?.error || res?.note || '日期取不到')
    },
    books: (query = {}) => {
      const cfg = readConfig()
      const room = query?.room || roomOfCwd(query?.cwd, cfg) || null
      if (!room) return { ok: false, error: '这不是任何一间屋' }
      const aud = judgedAudience(room)
      const input = {
        source: 'books',
        action: 'books',
        cwd: room.cwd || query?.cwd || '',
        room,
        paths,
        dbPath: query?.dbPath,
        dateRange: query?.dateRange,
        now: query?.now,
        today: query?.today,
        timeZone: query?.timeZone || paths?.timeZone || '',
      }
      if (aud) input.audience = aud
      else input.legacyOwner = true
      return recall(input)
    },
    book: (query = {}) => {
      const cfg = readConfig()
      const room = query?.room || roomOfCwd(query?.cwd, cfg) || null
      if (!room) return { ok: false, error: '这不是任何一间屋' }
      const aud = judgedAudience(room)
      const input = {
        source: 'books',
        action: 'books read',
        cwd: room.cwd || query?.cwd || '',
        room,
        paths,
        dbPath: query?.dbPath,
        name: query?.name,
        date: query?.date,
        now: query?.now,
        today: query?.today,
        timeZone: query?.timeZone || paths?.timeZone || '',
      }
      if (aud) input.audience = aud
      else input.legacyOwner = true
      return recall(input)
    },
    lastWrite: (room, opts = {}) => {
      const res = callLite('lastWrite', room, { today: opts?.today ?? opts?.todayStr ?? '', timeZone: opts?.timeZone ?? '' })
      if (res?.lastWrite && typeof res.lastWrite === 'object') return res.lastWrite
      return { ok: false, error: res?.error || 'unreadable' }
    },
    scan: (room, opts = {}) => {
      const res = callLite('scan', room, { today: opts?.today ?? opts?.todayStr ?? '', timeZone: opts?.timeZone ?? '' })
      if (res?.scan && typeof res.scan === 'object') return res.scan
      return { ok: false, error: res?.error || 'unreadable' }
    },
    knownHerSessions: () => knownHerSessions(paths),
  }
}
