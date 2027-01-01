/**
 * garden/actions.js —— 花园的门（房间 + 主人侧私聊）与 read / write 分发。
 *
 * 进门前不碰板：cwd 落不进任何一间屋 → 拒；sessionId 判不出 → 拒；
 * adapter.ownerSide(...) !== true → 拒。都回同一句「花园不是给客人的」。
 * 默认 ownerSide 调 hub/audience.js 的 audienceOfSession（库打不开 / null / 抛错都当不放行）。
 */

import { roomOfCwd, audienceOfSession, parseChannel, seamAllowPrivateSessionHit } from './runtime-port.js'
import { parseGardenConfig } from './config.js'
import {
  READ_ERROR,
  WRITE_ERROR,
  NOTE_NOT_OPEN,
  NOTE_EMPTY,
  NOTE_NONE_AFTER,
  READ_LIMIT,
  normalizeGardenText,
  readBoardFile,
  writeBoardState,
  writeGardenEntry,
  dateFromNow,
} from './board.js'

export const GATE_DENIED = '花园不是给客人的'
export const NO_SUCH_ACTION = '没有这个动作'
export const INVALID_AFTER = 'after 要给一个非负整数。'
export const EXEMPT_GROUP_ROOM = '示例房甲'
const EXEMPT_PRIVATE_ROOM = '示例房乙'

/** 从工具 exec / 会话对象取 cwd（与观隙 execCwdOf 同口径）。 */
export function execCwdOf(exec) {
  return String(
    exec?.agent?.session?.header?.cwd ??
      exec?.agent?.session?.cwd ??
      exec?.session?.header?.cwd ??
      exec?.session?.cwd ??
      '',
  ).trim()
}

/** 从工具 exec / 会话对象取 sessionId（与观隙 execSessionIdOf 同口径）。 */
export function execSessionIdOf(exec) {
  const session = exec?.agent?.session ?? exec?.session ?? null
  return String(exec?.sessionId ?? session?.header?.id ?? session?.id ?? '').trim()
}

/**
 * after 参数：undefined / null = 没给；非负整数（number 或纯数字字符串）才算给了。
 * @returns {{ok:boolean, has?:boolean, after?:number|null}}
 */
export function parseAfterValue(value) {
  if (value === undefined || value === null) return { ok: true, has: false, after: null }
  if (typeof value === 'number') {
    if (!Number.isInteger(value) || value < 0) return { ok: false }
    return { ok: true, has: true, after: value }
  }
  if (typeof value === 'string') {
    const text = value.trim()
    if (!/^\d+$/.test(text)) return { ok: false }
    const n = Number(text)
    if (!Number.isFinite(n) || !Number.isInteger(n)) return { ok: false }
    return { ok: true, has: true, after: n }
  }
  return { ok: false }
}

function readAudience({ sessionId, cwd, rooms, rawConfig, paths } = {}) {
  try {
    if (!sessionId) return null
    const dbPath = paths?.db
    if (!dbPath) return null
    const audienceCfg = rawConfig?.audience ?? rawConfig?.xinhai?.audience ?? null
    return audienceOfSession({
      dbPath,
      sessionId,
      cwd,
      rooms: Array.isArray(rooms) ? rooms : [],
      audienceCfg,
    })
  } catch {
    return null
  }
}

/**
 * 默认主人侧判定：audienceOfSession 读库只读判受众；只有 side==='owner' 且 world==='private' 才放行。
 * 没有 sessionId / 库打不开（null）/ 返回 null / 抛错 → 一律 false（fail-closed）。
 */
export function defaultOwnerSide(payload = {}) {
  const aud = readAudience(payload)
  return aud?.side === 'owner' && aud?.world === 'private'
}

/**
 * 示例房甲的群会话例外（2026-12-26 示例成员同意）：只限「示例房甲」这一间屋，
 * 且所在群的群号必须已在 `seam.seamAllow` 里被主人点名放行；视同主人侧。
 * 其余房间的群会话一律不放；群号认不出、名单空、库读不出都 false。
 */
export function defaultGroupException(payload = {}) {
  try {
    const roomName = payload?.room?.name
    if (roomName !== EXEMPT_GROUP_ROOM && roomName !== EXEMPT_PRIVATE_ROOM) return false
    const seam = payload?.rawConfig?.seam ?? payload?.rawConfig?.xinhai?.seam ?? null
    const allow = Array.isArray(seam?.seamAllow)
      ? seam.seamAllow.map((v) => String(v ?? '').trim()).filter(Boolean)
      : []
    if (allow.length === 0) return false
    const aud = readAudience(payload)
    if (aud?.world === 'private') {
      // 2026-12-27：示例房甲这类混合场场次回 private 后，只要会话里仍有 seamAllow 点名群 ≥2 位说话人的旧式群房证据，
      // 沿用示例房甲例外（仅示例房甲这间屋；其它屋 / 未点名群 / 单人信封一律不命中）。
      const dbPath = payload?.paths?.db
      if (payload?.room?.name === EXEMPT_GROUP_ROOM) {
        return seamAllowPrivateSessionHit({ dbPath, sessionId: payload?.sessionId, allow })
      }
      // 2026-12-28：示例房乙主会话（private 但夹 1 条点名群信封、主人条为主）单独开同一类例外：
      // 只限示例房乙这间屋 + 点名群有具名说话人证据 + 至少一条主人入站证据。
      if (payload?.room?.name === EXEMPT_PRIVATE_ROOM) {
        return seamAllowPrivateSessionHit({
          dbPath, sessionId: payload?.sessionId, allow, minSpeakers: 1, requireOwner: true,
        })
      }
      return false
    }
    if (aud?.world !== 'group') return false
    if (roomName !== EXEMPT_GROUP_ROOM) return false
    const channel = parseChannel(String(aud?.channel ?? ''))
    const groupId = channel.world === 'group' && channel.id && channel.id !== 'unknown' ? String(channel.id) : ''
    return !!groupId && allow.includes(groupId)
  } catch {
    return false
  }
}

/**
 * 门：cwd → room（roomOfCwd，唯一认屋）；sessionId；adapter.ownerSide 严格 === true。
 * 不通过时调用方只回「花园不是给客人的」，不读也不写板。
 */
export function gateOf(input, config) {
  const cwd = execCwdOf(input?.exec)
  const rooms = Array.isArray(config?.rooms) ? config.rooms : []
  const room = roomOfCwd(cwd, rooms)
  if (!room) return { ok: false }
  const sessionId = execSessionIdOf(input?.exec)
  if (!sessionId) return { ok: false }

  const payload = {
    sessionId,
    cwd,
    room,
    rooms,
    rawConfig: input?.rawConfig ?? null,
    paths: input?.paths ?? null,
  }
  let allowed = false
  let via = ''
  try {
    const adapter = input?.adapter
    const ownerCheck = adapter && typeof adapter.ownerSide === 'function' ? adapter.ownerSide : defaultOwnerSide
    allowed = ownerCheck(payload) === true
    if (allowed) via = 'owner'
    if (!allowed) {
      const groupCheck = adapter
        ? (typeof adapter.groupException === 'function' ? adapter.groupException : null)
        : defaultGroupException
      if (typeof groupCheck === 'function') allowed = groupCheck(payload) === true
      if (allowed) via = 'group'
    }
  } catch {
    allowed = false
    via = ''
  }
  if (allowed !== true) return { ok: false }
  // R4-13：提醒标记的 scope 按实际放行方式定：主人私聊走旧 'owner'；
  // 授权群走独立 group-<sessionId>，绝不占主人当日标记。
  const scope = via === 'owner' ? 'owner' : `group-${sessionId}`
  return { ok: true, room, cwd, sessionId, via, scope }
}

/**
 * read 的实际执行部分（已过门、已校验 after）。
 * after === null：最近 20 条并推进 state；after 是数字：取所有 no > after 的，不碰 state。
 */
export function readGardenNow({ boardPath, roomName, after = null, logger = null } = {}) {
  const board = readBoardFile(boardPath)
  if (!board.ok) return { ok: false, error: READ_ERROR }
  const all = Array.isArray(board.items) ? board.items : []

  if (board.missing) {
    return { ok: true, action: 'read', room: roomName, items: [], note: NOTE_NOT_OPEN }
  }

  if (after === null) {
    if (all.length === 0) {
      return { ok: true, action: 'read', room: roomName, items: [], note: NOTE_EMPTY }
    }
    const shown = all.length > READ_LIMIT ? all.slice(all.length - READ_LIMIT) : all.slice()
    let maxNo = 0
    for (const item of shown) if (item.no > maxNo) maxNo = item.no
    writeBoardState({ boardPath, roomName, maxNo, logger })
    return { ok: true, action: 'read', room: roomName, items: shown }
  }

  const newer = all.filter((item) => item.no > after)
  if (newer.length === 0) {
    return { ok: true, action: 'read', room: roomName, items: [], note: NOTE_NONE_AFTER }
  }
  return { ok: true, action: 'read', room: roomName, items: newer }
}

/**
 * 统一动作入口。input 需要：action / args / rawConfig（或 config 已解析结果）/
 * exec / adapter / paths / logger / now，以及可注入的锁选项（lockTimeoutMs 等）。
 * 任何情况只回结构化结果，不抛异常。
 */
export async function runGardenAction(input = {}) {
  const inp = input && typeof input === 'object' ? input : {}
  const args = inp.args && typeof inp.args === 'object' && !Array.isArray(inp.args) ? inp.args : {}
  const rawAction = inp.action ?? args.action
  const action = typeof rawAction === 'string' ? rawAction.trim().toLowerCase() : ''
  const fail = (error) => ({ ok: false, error })

  if (action !== 'read' && action !== 'write') return fail(NO_SUCH_ACTION)

  try {
    const config =
      inp.config && typeof inp.config === 'object' ? inp.config : parseGardenConfig(inp.rawConfig ?? null)
    if (!config?.enabled || typeof config.path !== 'string' || !config.path) return fail(NOTE_NOT_OPEN)

    const gate = gateOf(inp, config)
    if (!gate.ok) return fail(GATE_DENIED)

    if (action === 'read') {
      const afterInfo = parseAfterValue(args.after)
      if (!afterInfo.ok) return fail(INVALID_AFTER)
      return readGardenNow({
        boardPath: config.path,
        roomName: gate.room.name,
        after: afterInfo.has ? afterInfo.after : null,
        logger: inp.logger ?? null,
      })
    }

    const normalized = normalizeGardenText(args.text)
    if (!normalized.ok) return fail(normalized.error)

    return await writeGardenEntry({
      boardPath: config.path,
      roomName: gate.room.name,
      text: normalized.text,
      nowDate: dateFromNow(inp.now),
      logger: inp.logger ?? null,
      lockTimeoutMs: inp.lockTimeoutMs,
      staleLockMs: inp.staleLockMs,
      lockRetryMs: inp.lockRetryMs,
      clock: inp.clock,
      sleep: inp.sleep,
      pid: inp.pid,
    })
  } catch {
    return fail(action === 'write' ? WRITE_ERROR : READ_ERROR)
  }
}
