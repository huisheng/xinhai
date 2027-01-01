/**
 * 重明 · 当前天气（Open-Meteo 只读源 + 独立缓存 chongming-weather.json）。
 *
 * 边界：pre-step 投递只读缓存、绝不等网；联网只在后台刷新（createWeatherRefresher）。
 * 城市只从本机配置取，不写进缓存文件、提醒文本、上下文或日志；只向 Open-Meteo 发必要的位置查询。
 * 缓存三档：新鲜（≤60 分钟且同一本地日）正常显示；超过新鲜但 ≤24 小时显示旧值并带取用时间
 * （跨日带 MM-DD）；超过 24 小时、取不到、来源失败、城市为空或与缓存不匹配一律留空，不编造。
 * 来源名 Open-Meteo 始终保留，例如：多云 4~9℃·Open-Meteo（12:20 取）。
 */
import { createHash, randomBytes } from 'node:crypto'
import { closeSync, fsyncSync, mkdirSync, openSync, readFileSync, renameSync, unlinkSync, writeFileSync } from 'node:fs'
import { basename, dirname, join } from 'node:path'
import { readClockFacts } from './clock-source.js'
import { resolveWithinRoot } from './runtime-port.js'

export const WEATHER_CACHE_FILE = 'chongming-weather.json'
export const WEATHER_CACHE_VERSION = 1
export const WEATHER_SOURCE_NAME = 'Open-Meteo'
export const WEATHER_FRESH_MS = 60 * 60 * 1000
export const WEATHER_MAX_AGE_MS = 24 * 60 * 60 * 1000
export const WEATHER_REFRESH_MS = 30 * 60 * 1000
const FETCH_TIMEOUT_MS = 20000

// WMO 天气代码 → 简短中文；未知代码不猜（整段留空）。
const CONDITION_LABELS = new Map([
  [0, '晴'], [1, '晴间多云'], [2, '多云'], [3, '阴'],
  [45, '雾'], [48, '雾'],
  [51, '毛毛雨'], [53, '毛毛雨'], [55, '毛毛雨'], [56, '冻毛毛雨'], [57, '冻毛毛雨'],
  [61, '小雨'], [63, '中雨'], [65, '大雨'], [66, '冻雨'], [67, '冻雨'],
  [71, '小雪'], [73, '中雪'], [75, '大雪'], [77, '雪粒'],
  [80, '小阵雨'], [81, '中阵雨'], [82, '大阵雨'], [85, '阵雪'], [86, '阵雪'],
  [95, '雷暴'], [96, '雷暴伴冰雹'], [99, '雷暴伴冰雹'],
])

function isPlainObject(value) {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value)
}

function isFiniteNumber(value) {
  return typeof value === 'number' && Number.isFinite(value)
}

export function weatherConditionLabel(code) {
  if (!Number.isInteger(code)) return null
  return CONDITION_LABELS.get(code) ?? null
}

/** 城市指纹（SHA-256 十六进制）；空城市返回空串，不保留城市原文。 */
export function weatherCityHash(city) {
  const name = typeof city === 'string' ? city.trim() : ''
  if (!name) return ''
  return createHash('sha256').update(name, 'utf8').digest('hex')
}

/** 数据根内固定的天气缓存路径；根为空或越界时抛错。 */
export function weatherCachePath(pathsOrRoot) {
  const root = typeof pathsOrRoot === 'string' ? pathsOrRoot : pathsOrRoot?.root
  if (typeof root !== 'string' || !root.trim()) throw new Error('缺少心海数据根')
  const target = resolveWithinRoot(root, WEATHER_CACHE_FILE)
  if (!target) throw new Error('重明天气缓存路径越出数据根')
  return target
}

function validWeather(weather) {
  if (!isPlainObject(weather)) return false
  if (!weatherConditionLabel(weather.weatherCode)) return false
  if (!isFiniteNumber(weather.tempMin) || !isFiniteNumber(weather.tempMax)) return false
  if (weather.tempMin < -100 || weather.tempMin > 80 || weather.tempMax < -100 || weather.tempMax > 80) return false
  return true
}

/** 读取并校验缓存；缺失、坏 JSON、未知版本或字段不合法一律返回 null。 */
export function readWeatherCache(file) {
  if (typeof file !== 'string' || !file) return null
  let raw
  try { raw = readFileSync(file, 'utf8') } catch { return null }
  let parsed
  try { parsed = JSON.parse(raw) } catch { return null }
  if (!isPlainObject(parsed) || parsed.version !== WEATHER_CACHE_VERSION) return null
  if (typeof parsed.cityHash !== 'string' || !/^[0-9a-f]{64}$/.test(parsed.cityHash)) return null
  if (!Number.isInteger(parsed.fetchedAt) || parsed.fetchedAt <= 0) return null
  if (!validWeather(parsed.weather)) return null
  return {
    version: WEATHER_CACHE_VERSION,
    cityHash: parsed.cityHash,
    fetchedAt: parsed.fetchedAt,
    weather: { weatherCode: parsed.weather.weatherCode, tempMin: parsed.weather.tempMin, tempMax: parsed.weather.tempMax },
  }
}

function writeWeatherCache(file, record) {
  const dir = dirname(file)
  const tmp = join(dir, `.${basename(file)}.${process.pid}.${randomBytes(8).toString('hex')}.tmp`)
  let fd = -1
  try {
    mkdirSync(dir, { recursive: true })
    fd = openSync(tmp, 'wx', 0o600)
    writeFileSync(fd, `${JSON.stringify(record, null, 2)}\n`, 'utf8')
    fsyncSync(fd)
    closeSync(fd)
    fd = -1
    renameSync(tmp, file)
    try {
      const dirFd = openSync(dir, 'r')
      try { fsyncSync(dirFd) } finally { closeSync(dirFd) }
    } catch { /* 目录 fsync 在部分平台不可用，尽力而为 */ }
    return true
  } catch {
    if (fd >= 0) { try { closeSync(fd) } catch {} }
    try { unlinkSync(tmp) } catch {}
    return false
  }
}

function formatRange(weather) {
  const lo = Math.round(weather.tempMin)
  const hi = Math.round(weather.tempMax)
  return `${lo}~${hi}℃`
}

function toMs(now) {
  if (now instanceof Date) return now.getTime()
  return new Date(now).getTime()
}

/**
 * 由缓存渲染当前天气行（纯只读、不等网、不写盘）。
 * 城市为空/开关关闭/缓存缺失或城市指纹不符/超 24 小时/日期或时区不可用/未知天气码 → null。
 */
export function readWeatherLine({ root, now = new Date(), timeZone, city, enabled = true } = {}) {
  try {
    if (enabled === false) return null
    const expectedHash = weatherCityHash(city)
    if (!expectedHash) return null
    const file = weatherCachePath(root)
    const cache = readWeatherCache(file)
    if (!cache || cache.cityHash !== expectedHash) return null
    const nowMs = toMs(now)
    if (!Number.isFinite(nowMs)) return null
    const age = nowMs - cache.fetchedAt
    if (age < 0 || age > WEATHER_MAX_AGE_MS) return null
    const condition = weatherConditionLabel(cache.weather.weatherCode)
    if (!condition) return null
    const fetchClock = readClockFacts({ now: new Date(cache.fetchedAt), timeZone })
    const nowClock = readClockFacts({ now: new Date(nowMs), timeZone })
    const crossDay = fetchClock.dateKey !== nowClock.dateKey
    const base = `${condition} ${formatRange(cache.weather)}·${WEATHER_SOURCE_NAME}`
    if (age <= WEATHER_FRESH_MS && !crossDay) return base
    const hhmm = `${String(fetchClock.hour).padStart(2, '0')}:${String(fetchClock.minute).padStart(2, '0')}`
    const suffix = crossDay
      ? `（${String(fetchClock.month).padStart(2, '0')}-${String(fetchClock.day).padStart(2, '0')} ${hhmm} 取）`
      : `（${hhmm} 取）`
    return base + suffix
  } catch { return null }
}

/** 解析当前天气响应；缺字段/非法值/未知天气码返回 null。 */
export function parseWeatherForecast(forecast) {
  if (!isPlainObject(forecast)) return null
  const code = forecast?.current?.weather_code
  if (!weatherConditionLabel(code)) return null
  const hi = forecast?.daily?.temperature_2m_max?.[0]
  const lo = forecast?.daily?.temperature_2m_min?.[0]
  if (!isFiniteNumber(lo) || !isFiniteNumber(hi)) return null
  if (lo < -100 || lo > 80 || hi < -100 || hi > 80 || lo > hi) return null
  return { weatherCode: code, tempMin: lo, tempMax: hi }
}

function parseGeocode(geo) {
  if (!isPlainObject(geo) || !Array.isArray(geo.results) || geo.results.length === 0) return null
  const first = geo.results[0]
  if (!isPlainObject(first)) return null
  const latitude = first.latitude
  const longitude = first.longitude
  if (!isFiniteNumber(latitude) || !isFiniteNumber(longitude)) return null
  if (latitude < -90 || latitude > 90 || longitude < -180 || longitude > 180) return null
  return { latitude, longitude }
}

/**
 * 后台刷新器：只在启动/配置重载/定时器里联网取数；pre-step 从不调用它。
 * 城市为空或天气/重明关闭时不联网、不起定时器；日志只记失败类别，不含城市、URL、坐标。
 */
export function createWeatherRefresher({ getConfig = null, getPaths = null, logger = null, fetchImpl = null, now = () => new Date(), intervalMs = WEATHER_REFRESH_MS } = {}) {
  let active = false
  let timer = null
  let inFlight = false
  let rerun = false
  const warn = (m) => { try { logger?.warn?.(m) } catch {} }
  const readCfg = () => { try { return typeof getConfig === 'function' ? getConfig() : getConfig } catch { return null } }
  const readPaths = () => { try { return typeof getPaths === 'function' ? getPaths() : getPaths } catch { return null } }
  function eligibleTarget() {
    const cfg = readCfg()
    if (cfg?.features?.chongmingEnabled !== true) return null
    const w = cfg?.chongming?.weather
    if (w?.enabled === false) return null
    const city = typeof w?.city === 'string' ? w.city.trim() : ''
    if (!city) return null
    const paths = readPaths()
    if (!paths || typeof paths.root !== 'string' || !paths.root || typeof paths.timeZone !== 'string' || !paths.timeZone) return null
    return { root: paths.root, timeZone: paths.timeZone, city }
  }
  function stopTimer() {
    if (timer !== null) { try { clearInterval(timer) } catch {} ; timer = null }
  }
  function armTimer() {
    stopTimer()
    if (!active || !eligibleTarget()) return
    timer = setInterval(() => { void refresh() }, intervalMs)
    if (timer && typeof timer.unref === 'function') timer.unref()
  }
  async function runOnce() {
    const target = eligibleTarget()
    if (!target) return { ok: false, reason: 'not-configured' }
    const fetchFn = fetchImpl ?? globalThis.fetch
    if (typeof fetchFn !== 'function') { warn('重明天气刷新失败（没有可用的网络取数口），本轮留空'); return { ok: false, reason: 'no-fetch' } }
    const timeout = typeof AbortSignal?.timeout === 'function' ? AbortSignal.timeout(FETCH_TIMEOUT_MS) : undefined
    const options = timeout ? { signal: timeout, headers: { accept: 'application/json' } } : { headers: { accept: 'application/json' } }
    try {
      const geoUrl = `https://geocoding-api.open-meteo.com/v1/search?name=${encodeURIComponent(target.city)}&count=1&language=zh&format=json`
      const geoRes = await fetchFn(geoUrl, options)
      if (!geoRes || geoRes.ok !== true) { warn('重明天气刷新失败（位置查询不可用），本轮留空'); return { ok: false, reason: 'geocode-http' } }
      let geo = null
      try { geo = await geoRes.json() } catch { geo = null }
      const place = parseGeocode(geo)
      if (!place) { warn('重明天气刷新失败（位置查询无结果），本轮留空'); return { ok: false, reason: 'geocode-empty' } }
      const forecastUrl = `https://api.open-meteo.com/v1/forecast?latitude=${encodeURIComponent(String(place.latitude))}&longitude=${encodeURIComponent(String(place.longitude))}&current=weather_code,temperature_2m&daily=temperature_2m_max,temperature_2m_min&timezone=auto&forecast_days=1`
      const fcRes = await fetchFn(forecastUrl, options)
      if (!fcRes || fcRes.ok !== true) { warn('重明天气刷新失败（天气查询不可用），本轮留空'); return { ok: false, reason: 'forecast-http' } }
      let fc = null
      try { fc = await fcRes.json() } catch { fc = null }
      const weather = parseWeatherForecast(fc)
      if (!weather) { warn('重明天气刷新失败（天气源返回异常），本轮留空'); return { ok: false, reason: 'forecast-invalid' } }
      const fetchedMs = toMs(typeof now === 'function' ? now() : now)
      if (!Number.isFinite(fetchedMs)) { warn('重明天气刷新失败（时钟不可用），本轮留空'); return { ok: false, reason: 'clock' } }
      const currentTarget = eligibleTarget()
      if (!currentTarget || currentTarget.city !== target.city) return { ok: false, reason: 'config-changed' }
      const record = { version: WEATHER_CACHE_VERSION, cityHash: weatherCityHash(target.city), fetchedAt: fetchedMs, weather }
      let file = ''
      try { file = weatherCachePath(target.root) } catch { file = '' }
      if (!file || !writeWeatherCache(file, record)) { warn('重明天气缓存写入失败，本轮留空'); return { ok: false, reason: 'write-failed' } }
      return { ok: true, reason: 'updated' }
    } catch {
      warn('重明天气刷新失败（网络或天气源不可用），本轮留空')
      return { ok: false, reason: 'network' }
    }
  }
  async function refresh() {
    if (inFlight) { rerun = true; return { ok: false, reason: 'busy' } }
    inFlight = true
    try {
      let result = { ok: false, reason: 'not-configured' }
      do { rerun = false; result = await runOnce() } while (rerun)
      return result
    } finally { inFlight = false }
  }
  function start() { active = true; armTimer(); if (eligibleTarget()) void refresh() }
  function reload() { if (!active) return; armTimer(); if (eligibleTarget()) void refresh() }
  function stop() { active = false; rerun = false; stopTimer() }
  return { start, stop, reload, refresh, dispose: stop, isActive: () => active }
}
