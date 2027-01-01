/**
 * seam/gap-source.js —— 观隙 A1 断档提醒的供数边界：资格、账本事实与固定原句。
 *
 * 本模块不挂 agent/pre-step、不插入消息、不管每天次数或同一断档的提醒上限——
 * 投递、节流、排序与插入全部由重明（lib/chongming）统一负责。
 * 这里只做：
 *   1. 认定会话是主人私聊顶层、落进某间有日记/账本的屋；
 *   2. 读日记（房间配了 diary 用日记，没配按 ledger）的最近落笔日；
 *   3. 算出断档是否达到 seam.thresholdDays 门槛，并给出固定原句；
 *   4. 把落笔日事实写回 seam-state.json（旧版曾在这里的提醒计数在迁移前原样保留）。
 *
 * seam.gapReminderEnabled:false 只关日记断档提醒；观隙工具与重明日期时间行不受影响。
 * 重明关闭时本模块虽然可被调用，但不会插任何东西；观隙不再自己挂 pre-step。
 */

import {
  daysBetween, isYmd, parseSeamConfig, roomOfCwd, ymdOf, lastWriteFact,
  clearLegacyGapCounters, putRoomState, readState, roomStateOf, statePathFor, writeState, writeStateFacts,
} from './runtime-port.js'

/** 断档提醒用 hub lite 的落笔日事实：按日记轨读（房间配了 diary 用日记，没配回退 ledger）。 */
function defaultLedgerFn(room, opts = {}) {
  return lastWriteFact({ room, today: opts?.today ?? '', timeZone: opts?.timeZone ?? '', track: 'diary' })
}

export function reminderText(room) {
  return '（提醒：日记几天没写了。写不写都行，写点感受、情绪、想法就好，别写成账本。）'
}

/** 从 agent.session 取会话 id（与 fish 的 sidOf 同口径）。 */
export function sessionIdOf(session) {
  return String(
    session?.header?.id ??
      session?.session?.header?.id ??
      session?.id ??
      '',
  ).trim()
}

/** 明确的客人侧标记才拒（本机 her 会话的正常消息没有这些字段）。 */
export function isGuestMessage(message) {
  const source = message?.source
  if (!source || typeof source !== 'object') return false
  if (source.guest === true) return true
  if (source.principal && typeof source.principal === 'object' && source.principal.kind === 'guest') return true
  return false
}

function safeLog(log, message) {
  if (typeof log !== 'function') return
  try { log(message) } catch { /* 日志失败不阻断 */ }
}

function isSubagentSession(session, header) {
  const origin = String(header?.origin ?? session?.origin ?? '')
  if (origin === 'subagent' || origin === 'side' || origin === 'rewind') return true
  if (Number(header?.delegationDepth ?? session?.delegationDepth ?? 0) > 0) return true
  if (header?.parentSession || session?.parentSession) return true
  return false
}

/** 旧 seam-state 里仍带提醒计数的房间。字段名与旧格式一致；迁移完成后由调用方清理。 */
function legacyRoomsOf(state) {
  const legacy = []
  if (!state || typeof state !== 'object' || !state.rooms || typeof state.rooms !== 'object' || Array.isArray(state.rooms)) return legacy
  for (const [roomName] of Object.entries(state.rooms)) {
    const entry = roomStateOf(state, roomName)
    if (entry.reportCount > 0 || isYmd(entry.lastReportDate)) {
      legacy.push({
        roomName,
        gapKey: isYmd(entry.lastWriteSeen) ? entry.lastWriteSeen : null,
        lastReportDate: isYmd(entry.lastReportDate) ? entry.lastReportDate : null,
        reportCount: entry.reportCount,
      })
    }
  }
  return legacy
}

/**
 * 断档供数的纯判定 + 更新传入 state 的落笔事实（不写盘、不决定每日/封顶、不拼消息）。
 * 返回 { active, eligible, reason, roomName?, text?, gapKey?, gapDays?, lastWrite?, factsChanged, legacyRooms }。
 * eligible=true 只表示「日差已达到门槛」，仍要由重明按自己的投递状态做每日一次/同一断档最多两次。
 */
export function evaluateDiaryGapSource({
  payload = null,
  seam = null,
  state = null,
  today = '',
  timeZone = '',
  adapt = null,
  ledgerFn = null,
  log = null,
} = {}) {
  try {
    if (!seam?.enabled) return { active: false, eligible: false, reason: 'disabled', factsChanged: false, legacyRooms: [] }
    if (seam.gapReminderEnabled === false) return { active: false, eligible: false, reason: 'reminder-disabled', factsChanged: false, legacyRooms: [] }
    const todayStr = isYmd(today) ? today : ymdOf(new Date(), timeZone)
    if (!todayStr) return { active: false, eligible: false, reason: 'no-today', factsChanged: false, legacyRooms: [] }

    const session = payload?.agent?.session ?? payload?.session ?? null
    const header = session?.header && typeof session.header === 'object' ? session.header : {}
    const sessionId = sessionIdOf(session)
    if (!sessionId) return { active: false, eligible: false, reason: 'no-session', factsChanged: false, legacyRooms: [] }
    if (isSubagentSession(session, header)) return { active: false, eligible: false, reason: 'not-owner', factsChanged: false, legacyRooms: [] }

    const claimed = Array.isArray(payload?.messages) ? payload.messages : []
    if (claimed.some(isGuestMessage)) return { active: false, eligible: false, reason: 'guest-side', factsChanged: false, legacyRooms: [] }

    // 必须由适配层按溯流权限给出明确「主人 + 私聊」。缺方法、异常、群、访客一律 fail-closed。
    let ownerPrivate = false
    try { ownerPrivate = typeof adapt?.ownerPrivate === 'function' && adapt.ownerPrivate(sessionId) === true } catch { ownerPrivate = false }
    if (!ownerPrivate) return { active: false, eligible: false, reason: 'not-owner-private', factsChanged: false, legacyRooms: [] }

    if (typeof adapt?.sessionInfo !== 'function') return { active: false, eligible: false, reason: 'no-room', factsChanged: false, legacyRooms: [] }
    let info = null
    try { info = adapt.sessionInfo(sessionId) } catch { info = null }
    if (!info || !info.cwd) return { active: false, eligible: false, reason: 'no-room', factsChanged: false, legacyRooms: [] }
    const room = roomOfCwd(info.cwd, seam)
    if (!room) return { active: false, eligible: false, reason: 'no-room', factsChanged: false, legacyRooms: [] }

    // 她会话判定：fish 落盘台账正证优先；其次看「今天新建的顶层会话」是否已有历史帧。
    let herSessions = null
    try { if (typeof adapt?.knownHerSessions === 'function') herSessions = adapt.knownHerSessions() } catch { herSessions = null }
    const variants = [sessionId]
    if (sessionId.startsWith('session-')) variants.push(sessionId.slice('session-'.length))
    else variants.push(`session-${sessionId}`)
    const knownHer = !!herSessions && typeof herSessions.has === 'function' && variants.some((id) => herSessions.has(id))
    if (!knownHer) {
      const createdSource = header.createdAt ?? session?.createdAt
      const createdDay = createdSource != null ? ymdOf(createdSource, timeZone) : ''
      if (createdDay && createdDay >= todayStr) {
        const firstDay = String(info.firstDate ?? '')
        if (!(firstDay && firstDay < todayStr)) return { active: false, eligible: false, reason: 'new-session-today', factsChanged: false, legacyRooms: [] }
      }
    }

    const rootState = state && typeof state === 'object' ? state : { version: 1, rooms: {} }
    if (!rootState.rooms || typeof rootState.rooms !== 'object' || Array.isArray(rootState.rooms)) rootState.rooms = {}

    let lw = null
    const readLedger = typeof ledgerFn === 'function' ? ledgerFn : defaultLedgerFn
    try { lw = readLedger(room, { today: todayStr, timeZone }) } catch { lw = { ok: false, error: 'unreadable' } }
    if (!lw || lw.ok !== true || !isYmd(lw.date)) {
      const code = String(lw?.error ?? 'unreadable')
      if (code === 'unreadable') safeLog(log, `读不出账本（${room.name}）：读不出账本`)
      else if (code === 'unconfigured') safeLog(log, `读不出账本（${room.name}）：未配置账本目录`)
      return {
        active: true,
        eligible: false,
        roomName: room.name,
        reason: code === 'unconfigured' ? 'ledger-unconfigured' : code === 'empty' ? 'ledger-empty' : 'ledger-unreadable',
        factsChanged: false,
        legacyRooms: legacyRoomsOf(rootState),
      }
    }

    const st = roomStateOf(rootState, room.name)
    let factsChanged = false
    if (st.lastWriteSeen !== lw.date) {
      // 账本往前走了（补账）或第一次见：断档键换新。旧版计数在这里清零，仅为未迁移的旧 seam-state 保持兼容；
      // 正式的每日/封顶计数在重明状态里，由重明按 gapKey 变化自行清零。
      st.reportCount = 0
      st.lastWriteSeen = lw.date
      st.lastWriteSource = lw.source || null
      putRoomState(rootState, room.name, st)
      factsChanged = true
    }

    const threshold = Number.isFinite(Number(seam.thresholdDays))
      ? Math.max(0, Math.trunc(Number(seam.thresholdDays)))
      : 1
    const gap = daysBetween(lw.date, todayStr)
    const legacyRooms = legacyRoomsOf(rootState)
    const base = {
      active: true,
      eligible: false,
      reason: 'no-gap',
      roomName: room.name,
      gapKey: lw.date,
      gapDays: gap,
      lastWrite: lw,
      factsChanged,
      legacyRooms,
    }
    if (gap === null || gap < threshold + 1) return base
    return {
      ...base,
      eligible: true,
      reason: 'gap-due',
      text: reminderText(room),
    }
  } catch (error) {
    safeLog(log, `断档供数出错（本轮跳过）：${String(error?.message ?? error).slice(0, 200)}`)
    return { active: false, eligible: false, reason: 'error', factsChanged: false, legacyRooms: [] }
  }
}

/**
 * 为观隙/重明接线创建供数器。probe(payload,{now,timeZone}) 只在资格通过后读账本；
 * 把落笔事实写回 seam-state.json。它不插消息、不计数、不挂任何钩子。
 * 迁移前 old counters 仍随事实写保留；重明持久化旧计数后调用 clearLegacy() 才剥除。
 */
export function createDiaryGapSource({
  paths = null,
  getConfig = null,
  logger = null,
  adapter = null,
  now = null,
  statePath = '',
  ledgerFn = null,
} = {}) {
  const stateFile = statePath || statePathFor(paths)
  const note = (message) => { try { logger?.warn?.(message) } catch { /* 日志失败不算故障 */ } }
  const readConfig = () => {
    try {
      const value = typeof getConfig === 'function' ? getConfig() : getConfig
      return value && typeof value === 'object' ? parseSeamConfig(value) : null
    } catch { return null }
  }

  function probe(payload, options = {}) {
    const seam = readConfig()
    if (!seam?.enabled) return { active: false, eligible: false, reason: seam ? 'disabled' : 'unconfigured', factsChanged: false, legacyRooms: [] }
    if (seam.gapReminderEnabled === false) return { active: false, eligible: false, reason: 'reminder-disabled', factsChanged: false, legacyRooms: [] }
    const timeZone = String(options?.timeZone ?? paths?.timeZone ?? '')
    const when = options?.now ?? (typeof now === 'function' ? now() : new Date())
    const today = isYmd(options?.today) ? options.today : ymdOf(when, timeZone)
    if (!today) return { active: false, eligible: false, reason: 'no-today', factsChanged: false, legacyRooms: [] }
    const state = readState(stateFile)
    const out = evaluateDiaryGapSource({
      payload,
      seam,
      state,
      today,
      timeZone,
      adapt: adapter,
      ledgerFn,
      log: note,
    })
    if (out.factsChanged) {
      const saved = out.legacyRooms.length > 0
        ? writeState(stateFile, state)
        : writeStateFacts(stateFile, state)
      if (!saved) note(`观隙状态写入失败（${stateFile}），本轮照常`)
    }
    return out
  }

  function clearLegacy() {
    try {
      const saved = clearLegacyGapCounters(stateFile)
      if (!saved) note(`观隙旧提醒计数清理失败（${stateFile}），下次再试`)
      return saved
    } catch { return false }
  }

  return { probe, clearLegacy, stateFile }
}
