/**
 * 重明 · pre-step 统一投递（日期时间行、当前天气、节日节气、观隙日记断档提醒、花园未读）。
 *
 * 默认关；只有显式 features.chongmingEnabled=true 时中枢启才挂本 handler。
 * 本模块只产出 handler（宿主钩子由中枢门注册）；重明只做投递：先问各来源
 * 「有没有、给什么」，再按固定顺序编排、做本层节流、先写自己的 chongming-state.json，再插入本轮临时 user 消息。
 * 不读记忆库、不查账本、不判群私：日期资格由 resolveTarget 的现有受众判断给出；
 * 日记资格与原句由启动接线提供的 diarySource（观隙 gap-source）给出；
 * 花园未读资格与原句由启动接线提供的 gardenSource（花园模块，沿用花园自己的门）给出；
 * 花园的已报标记由花园自己维护，确认投递前才提交。本模块不 import 观隙/花园/存储层。
 */
import { randomUUID } from 'node:crypto'
import { CHONGMING_DATE_TIME_FORM, CHONGMING_SOURCE_KIND, evaluateChongmingDateLine, renderDateTimeLine, CHONGMING_FEATURE_KEY } from './date-line.js'
import { readClockFacts } from './clock-source.js'
import { festivalLineForDateKey } from './festival.js'
import { readWeatherLine } from './weather.js'
import { isRealUserTurn, isTopLevelSession, sessionCwdOf, sessionIdOf } from './turn.js'
import {
  chongmingStatePath,
  dateLineBucket,
  mergeLegacyDiaryDelivery,
  planDateLineClaim,
  planDiaryGapDelivery,
  readChongmingState,
  writeChongmingState,
} from './state.js'

const CHONGMING_DIARY_GAP_SOURCE_KIND = 'plugin:xh-seam'
const CHONGMING_DIARY_GAP_FORM = 'seam-reminder'
const CHONGMING_WEATHER_FORM = 'weather'
const CHONGMING_FESTIVAL_FORM = 'festival'
const CHONGMING_GARDEN_UNREAD_SOURCE_KIND = 'plugin:xh-garden'
const CHONGMING_GARDEN_UNREAD_FORM = 'unread'

export { CHONGMING_DATE_TIME_FORM, CHONGMING_FEATURE_KEY, CHONGMING_SOURCE_KIND, evaluateChongmingDateLine, renderDateTimeLine }
export {
  CHONGMING_NO_ROOM_BUCKET,
  CHONGMING_STATE_FILE,
  CHONGMING_STATE_VERSION,
  MAX_REPORTS_PER_GAP,
  chongmingStatePath,
  emptyChongmingState,
  claimDateLine,
  dateLineBucket,
  mergeLegacyDiaryDelivery,
  planDateLineClaim,
  planDiaryGapDelivery,
  readChongmingState,
  writeChongmingState,
} from './state.js'
export { readClockFacts } from './clock-source.js'
/** 运行时端口装配：完整新端口可替换（热重载重新绑定），同对象幂等。 */
export { configureChongmingRuntimePort } from './runtime-port.js'
export {
  WEATHER_CACHE_FILE,
  WEATHER_FRESH_MS,
  WEATHER_MAX_AGE_MS,
  WEATHER_REFRESH_MS,
  WEATHER_SOURCE_NAME,
  createWeatherRefresher,
  readWeatherCache,
  readWeatherLine,
  weatherCachePath,
  weatherCityHash,
} from './weather.js'

/**
 * 生成唯一的 agent/pre-step handler（由中枢门注册，启负责装配与停用）。每轮重读配置；
 * 同轮顺序：日期时间 → 当前天气 → 节日节气 → 日记断档 → 花园未读。
 * 关闭/异常/状态写失败按源各自规则处理：日期行严格（先写成功才投），日记提醒宽容（写失败仍可投一次），
 * 花园未读独立走花园标记（写不下标记就不投）；坏 chongming-state 不覆盖，日期/日记不投，花园仍可独立投。options:
 *   resolveTarget(payload) => {ok:true, sessionId, roomName}  // 日期行资格（由中枢启用受众判据给）
 *   diarySource = { probe(payload,{now,timeZone,today}) → {...}, clearLegacy() } | null
 *   gardenSource = { probe({sessionId,cwd,today}) → probeResult|null, commit(probeResult) → boolean } | null
 *   getPaths() => {root, timeZone}
 */
export function createChongmingHandler({ getConfig = null, logger = null, now = () => new Date(), resolveTarget = null, getPaths = null, diarySource = null, gardenSource = null } = {}) {
  let disposed = false
  const warn = (m) => { try { logger?.warn?.(m) } catch {} }
  const readCfg = () => { try { return typeof getConfig === 'function' ? getConfig() : getConfig } catch { return null } }
  const handler = async (payload, next) => {
    const decision = await next()
    if (disposed) return decision
    try {
      if (payload?.step !== 1 || decision?.kind !== 'enter' || !Array.isArray(decision.messages)) return decision
      const config = readCfg()
      if (config?.features?.chongmingEnabled !== true) return decision
      if (!isTopLevelSession(payload)) return decision
      let paths = null
      try { paths = typeof getPaths === 'function' ? getPaths() : getPaths } catch { paths = null }
      if (!paths || typeof paths.root !== 'string' || !paths.root) return decision
      const nowValue = typeof now === 'function' ? now() : (now ?? new Date())
      const timeZone = paths.timeZone
      let clock = null
      try { clock = readClockFacts({ now: nowValue, timeZone }) } catch {
        warn('重明时钟不可用（本轮跳过）')
        return decision
      }
      let statePath = ''
      let stateOk = false
      let loadedReason = ''
      try { statePath = chongmingStatePath(paths.root) } catch { statePath = ''; loadedReason = 'invalid-path' }
      let workingState = null
      if (statePath) {
        const loaded = readChongmingState(statePath)
        if (loaded.ok) { stateOk = true; workingState = loaded.state } else loadedReason = loaded.reason || 'unknown'
      }
      if (!stateOk) warn(`重明状态不可用（${loadedReason}），本轮跳过日期时间行与日记提醒`)
      let stateChanged = false

      // 观隙供数：仅负责资格、落笔事实与固定原句；坏重明状态时不做（避免日记计数丢档）。
      let diary = null
      if (stateOk && typeof diarySource?.probe === 'function') {
        try {
          diary = diarySource.probe(payload, { now: nowValue, timeZone, today: clock.dateKey })
        } catch (e) {
          warn(`观隙断档供数失败（本轮跳过日记提醒）：${String(e?.message ?? e).slice(0, 120)}`)
          diary = null
        }
      }
      const legacyRooms = Array.isArray(diary?.legacyRooms) ? diary.legacyRooms : []
      if (stateOk && legacyRooms.length > 0) {
        const merged = mergeLegacyDiaryDelivery(workingState, legacyRooms)
        if (merged.changed) {
          workingState = merged.state
          stateChanged = true
        }
      }

      // 日期源：资格与时间都过了才计划占用；先不写盘。
      let dateMessage = null
      let dateInsertAt = 0
      let datePlanned = false
      if (stateOk) {
        const dateVerdict = evaluateChongmingDateLine({ payload, decision, cfg: config, resolveTarget, now: nowValue, timeZone })
        if (dateVerdict.insert === true) {
          const plan = planDateLineClaim(workingState, dateLineBucket(dateVerdict.roomName), dateVerdict.dateKey)
          if (plan.ok) {
            workingState = plan.state
            stateChanged = true
            datePlanned = true
            dateInsertAt = dateVerdict.insertAt
            dateMessage = {
              id: randomUUID(),
              role: 'user',
              source: { kind: CHONGMING_SOURCE_KIND, form: CHONGMING_DATE_TIME_FORM },
              content: [{ type: 'text', text: dateVerdict.line }],
            }
          }
        }
      }

      // 日记源：观隙说「日差已到门槛」后，由重明做每日一次与同一断档两次上限。
      let diaryMessage = null
      if (stateOk && diary?.active === true && diary?.eligible === true && typeof diary?.text === 'string' && diary.text && diary.gapKey) {
        const plan = planDiaryGapDelivery(workingState, { roomName: diary.roomName, gapKey: diary.gapKey, today: clock.dateKey })
        if (plan.ok) {
          if (plan.changed) {
            workingState = plan.state
            stateChanged = true
          }
          if (plan.insert) {
            diaryMessage = {
              id: randomUUID(),
              role: 'user',
              source: { kind: CHONGMING_DIARY_GAP_SOURCE_KIND, form: CHONGMING_DIARY_GAP_FORM },
              content: [{ type: 'text', text: diary.text }],
            }
          }
        }
      }

      // 先落盘，再投递：日期行必须写成功；日记提醒写失败也按旧宽容口径投一次，不覆盖坏档。
      let stateSaved = false
      if (stateOk) {
        if (stateChanged) {
          stateSaved = writeChongmingState(statePath, workingState)
          if (!stateSaved) warn('重明状态写入失败：日期时间行本轮不投；日记提醒照常一次')
        } else {
          stateSaved = true
        }
      }
      const dateAllowed = datePlanned && stateSaved

      // 当前天气：只随当天日期行的首次投递读缓存（绝不在 pre-step 等网）；城市为空/缓存过期/城市改了
      // 都留空，失败不拖累日期与其它来源。
      let weatherMessage = null
      if (dateAllowed && config?.chongming?.weather?.enabled !== false) {
        try {
          const line = readWeatherLine({
            root: paths.root, now: nowValue, timeZone,
            city: config?.chongming?.weather?.city,
            enabled: config?.chongming?.weather?.enabled !== false,
          })
          if (line) {
            weatherMessage = {
              id: randomUUID(),
              role: 'user',
              source: { kind: CHONGMING_SOURCE_KIND, form: CHONGMING_WEATHER_FORM },
              content: [{ type: 'text', text: line }],
            }
          }
        } catch { weatherMessage = null }
      }

      // 节日节气：只随当天日期行的首次投递（同一房间/无房桶每日一次）；纯本地表按当天日期算，
      // 开关关闭、表外年份或无节日节气都不出声，不影响日期行与其它来源。
      let festivalMessage = null
      if (dateAllowed && config?.chongming?.festivalEnabled !== false) {
        const line = festivalLineForDateKey(clock.dateKey)
        if (line) {
          festivalMessage = {
            id: randomUUID(),
            role: 'user',
            source: { kind: CHONGMING_SOURCE_KIND, form: CHONGMING_FESTIVAL_FORM },
            content: [{ type: 'text', text: line }],
          }
        }
      }

      // 旧 seam-state 计数已经完整进入重明状态（写入成功或本来就在档中）才清理，失败留待下次。
      if (stateOk && stateSaved && legacyRooms.length > 0 && typeof diarySource?.clearLegacy === 'function') {
        const allMigrated = legacyRooms.every((item) => {
          const name = typeof item?.roomName === 'string' ? item.roomName.trim() : ''
          if (!name) return true
          return Boolean(workingState.diaryGap[dateLineBucket(name)])
        })
        if (allMigrated) {
          try { diarySource.clearLegacy() } catch { /* 清理失败下次再试，不阻断投递 */ }
        }
      }

      // 花园未读：独立于重明状态；仅真实用户轮、顶层会话、花园门放行且有未读时给句。
      let gardenMessage = null
      let gardenProbe = null
      if (isRealUserTurn(payload) && typeof gardenSource?.probe === 'function' && typeof gardenSource?.commit === 'function') {
        const sid = sessionIdOf(payload)
        const cwd = sessionCwdOf(payload)
        if (sid && cwd) {
          try { gardenProbe = gardenSource.probe({ sessionId: sid, cwd, today: clock.dateKey }) } catch { gardenProbe = null }
          if (gardenProbe?.ready === true && typeof gardenProbe.text === 'string' && gardenProbe.text) {
            gardenMessage = {
              id: randomUUID(),
              role: 'user',
              source: { kind: CHONGMING_GARDEN_UNREAD_SOURCE_KIND, form: CHONGMING_GARDEN_UNREAD_FORM },
              content: [{ type: 'text', text: gardenProbe.text }],
            }
          }
        }
      }

      if (!dateAllowed && !diaryMessage && !gardenMessage) return decision
      const messages = [...decision.messages]
      const ordered = []
      if (dateAllowed) ordered.push(dateMessage)
      if (weatherMessage) ordered.push(weatherMessage)
      if (festivalMessage) ordered.push(festivalMessage)
      if (diaryMessage) ordered.push(diaryMessage)
      if (gardenMessage) ordered.push(gardenMessage)
      let at = messages.length
      if (dateAllowed) {
        at = Math.min(Math.max(dateInsertAt, 0), messages.length)
      } else {
        const claimed = Array.isArray(payload?.messages) ? payload.messages : []
        let last = -1
        if (claimed.length > 0) last = messages.findLastIndex((message) => claimed.includes(message))
        at = last >= 0 ? last + 1 : messages.length
      }
      messages.splice(at, 0, ...ordered)
      if (gardenMessage) {
        let committed = false
        try { committed = gardenSource.commit(gardenProbe) === true } catch { committed = false }
        if (!committed) {
          const idx = messages.indexOf(gardenMessage)
          if (idx >= 0) messages.splice(idx, 1)
          if (!dateAllowed && !diaryMessage) return decision
        }
      }
      return { ...decision, messages }
    } catch (e) {
      warn(`重明投递出错（本轮跳过）：${String(e?.message ?? e).slice(0, 140)}`)
      return decision
    }
  }
  return { handler, dispose() { disposed = true } }
}

/** 兼容首期名字：现在统一投递日期时间、天气、节日节气、日记断档与花园未读。 */
export const createChongmingDateLineHandler = createChongmingHandler
