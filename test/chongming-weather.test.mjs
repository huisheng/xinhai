import '../support/hub-store.mjs'
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createChongmingHandler, weatherCachePath, weatherCityHash, WEATHER_CACHE_FILE, WEATHER_SOURCE_NAME } from '../lib/chongming/index.js'
import { createWeatherRefresher, parseWeatherForecast, readWeatherLine, weatherConditionLabel } from '../lib/chongming/weather.js'
import { apply } from '../lib/zhongshu/index.js'

const REMINDER = '（提醒：日记几天没写了。写不写都行，写点感受、情绪、想法就好，别写成账本。）'
function writeCache(root, { city = '上海', fetchedAt, weather = { weatherCode: 2, tempMin: 4, tempMax: 9 }, version = 1 } = {}) {
  const file = weatherCachePath(root)
  writeFileSync(file, JSON.stringify({ version, cityHash: weatherCityHash(city), fetchedAt, weather }), 'utf8')
  return file
}
function okJson(data) { return { ok: true, status: 200, async json() { return data } } }
function geoResponse(lat = 31.22222, lon = 121.45806) { return okJson({ results: [{ latitude: lat, longitude: lon, name: '上海' }] }) }
function forecastResponse(code = 2, lo = 3.6, hi = 9.4) { return okJson({ current: { weather_code: code, temperature_2m: 6.5 }, daily: { temperature_2m_max: [hi], temperature_2m_min: [lo] } }) }
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
async function waitFor(fn, ms = 2000) { const start = Date.now(); while (Date.now() - start < ms) { if (fn()) return true; await sleep(10) } return !!fn() }

test('天气表与渲染：WMO 映射、响应校验、新鲜/旧值/跨日/超 24 小时、城市指纹与开关', () => {
  assert.equal(weatherConditionLabel(0), '晴'); assert.equal(weatherConditionLabel(2), '多云'); assert.equal(weatherConditionLabel(48), '雾')
  assert.equal(weatherConditionLabel(61), '小雨'); assert.equal(weatherConditionLabel(71), '小雪'); assert.equal(weatherConditionLabel(95), '雷暴')
  assert.equal(weatherConditionLabel(42), null); assert.equal(weatherConditionLabel('2'), null); assert.equal(weatherConditionLabel(null), null)
  assert.equal(WEATHER_SOURCE_NAME, 'Open-Meteo')
  assert.equal(weatherCityHash(' 上海 '), weatherCityHash('上海')); assert.notEqual(weatherCityHash('上海'), weatherCityHash('北京')); assert.equal(weatherCityHash('  '), '')
  const validForecast = { current: { weather_code: 2 }, daily: { temperature_2m_max: [9.4], temperature_2m_min: [3.6] } }
  assert.deepEqual(parseWeatherForecast(validForecast), { weatherCode: 2, tempMin: 3.6, tempMax: 9.4 })
  assert.equal(parseWeatherForecast({ ...validForecast, current: { weather_code: 42 } }), null)
  assert.equal(parseWeatherForecast({ current: { weather_code: 2 }, daily: { temperature_2m_max: [3], temperature_2m_min: [9] } }), null)
  assert.equal(parseWeatherForecast({ current: { weather_code: 2 }, daily: {} }), null)
  assert.equal(parseWeatherForecast(null), null)

  const root = mkdtempSync(join(tmpdir(), 'xinhai-weather-render-'))
  try {
    const fetchedAt = Date.parse('2026-12-29T10:00:00Z') // 上海 18:00
    writeCache(root, { fetchedAt })
    const base = { root, timeZone: 'Asia/Shanghai', city: '上海' }
    assert.equal(readWeatherLine({ ...base, now: new Date('2026-12-29T10:30:00Z') }), '多云 4~9℃·Open-Meteo')
    assert.equal(readWeatherLine({ ...base, now: new Date('2026-12-29T11:00:00Z') }), '多云 4~9℃·Open-Meteo', '恰好 60 分钟仍新鲜')
    assert.equal(readWeatherLine({ ...base, now: new Date('2026-12-29T11:01:00Z') }), '多云 4~9℃·Open-Meteo（18:00 取）')
    assert.equal(readWeatherLine({ ...base, now: new Date('2026-12-30T10:00:00Z') }), '多云 4~9℃·Open-Meteo（12-29 18:00 取）', '恰好 24 小时且跨日仍带日期')
    assert.equal(readWeatherLine({ ...base, now: new Date(fetchedAt + 24 * 60 * 60 * 1000 + 1) }), null, '超过 24 小时留空')
    assert.equal(readWeatherLine({ ...base, now: new Date(fetchedAt - 1) }), null, '取用时间在将来按坏缓存留空')
    assert.equal(readWeatherLine({ ...base, now: new Date('2026-12-29T10:30:00Z'), city: '北京' }), null, '城市变了旧缓存不用')
    assert.equal(readWeatherLine({ ...base, now: new Date('2026-12-29T10:30:00Z'), city: '' }), null, '空城市留空')
    assert.equal(readWeatherLine({ ...base, now: new Date('2026-12-29T10:30:00Z'), enabled: false }), null, '开关关闭留空')
    assert.equal(readWeatherLine({ ...base, now: new Date('2026-12-29T10:30:00Z'), timeZone: 'Invalid/Zone' }), null)
    // 跨日但不足新鲜期：仍带取用日期和时间，避免把昨天傍晚当成今天早上
    const root2 = mkdtempSync(join(tmpdir(), 'xinhai-weather-cross-'))
    try {
      const f2 = Date.parse('2026-12-29T15:50:00Z') // 上海 23:50
      writeCache(root2, { fetchedAt: f2, weather: { weatherCode: 61, tempMin: 4.4, tempMax: 9.6 } })
      assert.equal(readWeatherLine({ root: root2, timeZone: 'Asia/Shanghai', city: '上海', now: new Date('2026-12-29T16:10:00Z') }), '小雨 4~10℃·Open-Meteo（12-29 23:50 取）')
      // 坏缓存、未知版本、非法天气码均留空
      writeFileSync(weatherCachePath(root2), '{bad', 'utf8')
      assert.equal(readWeatherLine({ root: root2, timeZone: 'Asia/Shanghai', city: '上海', now: new Date('2026-12-29T16:10:00Z') }), null)
      writeCache(root2, { fetchedAt: f2, version: 2 })
      assert.equal(readWeatherLine({ root: root2, timeZone: 'Asia/Shanghai', city: '上海', now: new Date('2026-12-29T16:10:00Z') }), null)
      writeCache(root2, { fetchedAt: f2, weather: { weatherCode: 42, tempMin: 1, tempMax: 2 } })
      assert.equal(readWeatherLine({ root: root2, timeZone: 'Asia/Shanghai', city: '上海', now: new Date('2026-12-29T16:10:00Z') }), null)
    } finally { rmSync(root2, { recursive: true, force: true }) }
  } finally { rmSync(root, { recursive: true, force: true }) }
})

test('后台刷新器：城市为空不联网；成功只写缓存（不含城市名）；失败不覆盖旧缓存且日志不泄露位置', async () => {
  const root = mkdtempSync(join(tmpdir(), 'xinhai-weather-refresh-'))
  try {
    const logs = []
    const cfg = { features: { chongmingEnabled: true }, chongming: { weather: { enabled: true, city: '' } } }
    const now = new Date('2026-12-29T10:00:00Z')
    let calls = []
    const fetchImpl = async (url) => { calls.push(String(url)); return String(url).includes('geocoding') ? geoResponse() : forecastResponse() }
    const make = () => createWeatherRefresher({ getConfig: () => cfg, getPaths: () => ({ root, timeZone: 'Asia/Shanghai' }), logger: { warn: (m) => logs.push(String(m)) }, fetchImpl, now: () => now })
    const refresher = make()
    assert.equal((await refresher.refresh()).reason, 'not-configured')
    assert.equal(calls.length, 0, '空城市不联网')
    assert.equal(existsSync(weatherCachePath(root)), false)
    cfg.chongming.weather.city = '上海'
    cfg.chongming.weather.enabled = false
    assert.equal((await refresher.refresh()).reason, 'not-configured'); assert.equal(calls.length, 0, '天气关闭不联网')
    cfg.chongming.weather.enabled = true
    cfg.features.chongmingEnabled = false
    assert.equal((await refresher.refresh()).reason, 'not-configured'); assert.equal(calls.length, 0, '重明关闭不联网')
    cfg.features.chongmingEnabled = true
    const result = await refresher.refresh()
    assert.deepEqual(result, { ok: true, reason: 'updated' })
    assert.equal(calls.length, 2)
    assert.match(calls[0], /^https:\/\/geocoding-api\.open-meteo\.com\/v1\/search\?name=%E4%B8%8A%E6%B5%B7&count=1&language=zh&format=json$/)
    assert.match(calls[1], /^https:\/\/api\.open-meteo\.com\/v1\/forecast\?latitude=31\.22222&longitude=121\.45806&current=weather_code,temperature_2m&daily=temperature_2m_max,temperature_2m_min&timezone=auto&forecast_days=1$/)
    assert.equal(calls[1].includes('上海'), false, '天气查询不带城市名')
    const cacheFile = weatherCachePath(root)
    const raw = readFileSync(cacheFile, 'utf8')
    const cache = JSON.parse(raw)
    assert.deepEqual(cache, { version: 1, cityHash: weatherCityHash('上海'), fetchedAt: now.getTime(), weather: { weatherCode: 2, tempMin: 3.6, tempMax: 9.4 } })
    assert.equal(raw.includes('上海'), false, '缓存文件不存城市原文')
    assert.equal(readWeatherLine({ root, timeZone: 'Asia/Shanghai', city: '上海', now: new Date(now.getTime() + 10 * 60 * 1000) }), '多云 4~9℃·Open-Meteo')
    // 之后的失败刷新不覆盖旧缓存，日志不暴露城市/URL/坐标
    const before = readFileSync(cacheFile, 'utf8')
    let failingCalls = 0
    const badRefresher = createWeatherRefresher({ getConfig: () => cfg, getPaths: () => ({ root, timeZone: 'Asia/Shanghai' }), logger: { warn: (m) => logs.push(String(m)) }, fetchImpl: async (url) => { failingCalls++; throw new Error('网络错误 上海 ' + url) }, now: () => new Date(now.getTime() + 60000) })
    assert.equal((await badRefresher.refresh()).ok, false)
    assert.equal(failingCalls, 1); assert.equal(readFileSync(cacheFile, 'utf8'), before)
    assert.equal(logs.some((l) => l.includes('上海') || l.includes('http') || l.includes('121.45806') || l.includes('open-meteo')), false, '日志不得带城市/URL/坐标')
    assert.equal(logs.some((l) => l.includes('重明天气刷新失败')), true)
    // 位置查询失败与预报字段非法都留空且不写缓存
    const root2 = mkdtempSync(join(tmpdir(), 'xinhai-weather-bad-')); const file2 = weatherCachePath(root2)
    const badGeo = createWeatherRefresher({ getConfig: () => ({ features: { chongmingEnabled: true }, chongming: { weather: { enabled: true, city: '上海' } } }), getPaths: () => ({ root: root2, timeZone: 'Asia/Shanghai' }), logger: { warn: () => {} }, fetchImpl: async () => okJson({ results: [] }), now: () => now })
    assert.equal((await badGeo.refresh()).reason, 'geocode-empty'); assert.equal(existsSync(file2), false)
    const badFc = createWeatherRefresher({ getConfig: () => ({ features: { chongmingEnabled: true }, chongming: { weather: { enabled: true, city: '上海' } } }), getPaths: () => ({ root: root2, timeZone: 'Asia/Shanghai' }), logger: { warn: () => {} }, fetchImpl: async (url) => String(url).includes('geocoding') ? geoResponse() : okJson({ current: { weather_code: 2 }, daily: {} }), now: () => now })
    assert.equal((await badFc.refresh()).reason, 'forecast-invalid'); assert.equal(existsSync(file2), false)
    // 换城市：旧缓存立刻不用；刷新后新指纹生效
    const oldHash = weatherCityHash('上海')
    cfg.chongming.weather.city = '北京'
    assert.equal(readWeatherLine({ root, timeZone: 'Asia/Shanghai', city: '北京', now: new Date(now.getTime() + 10 * 60 * 1000) }), null)
    fetchImpl // keep
    let calls2 = []
    const bjRefresher = createWeatherRefresher({ getConfig: () => cfg, getPaths: () => ({ root, timeZone: 'Asia/Shanghai' }), logger: { warn: () => {} }, fetchImpl: async (url) => { calls2.push(String(url)); return String(url).includes('geocoding') ? geoResponse(39.9042, 116.4074) : forecastResponse(0, 1.2, 5.8) }, now: () => new Date(now.getTime() + 10 * 60 * 1000) })
    assert.equal((await bjRefresher.refresh()).ok, true)
    assert.equal(calls2.length, 2); assert.equal(calls2[0].includes(encodeURIComponent('北京')), true); assert.notEqual(weatherCityHash('北京'), oldHash)
    const newRaw = readFileSync(cacheFile, 'utf8'); assert.equal(newRaw.includes('北京'), false); assert.equal(newRaw.includes('上海'), false)
    assert.equal(readWeatherLine({ root, timeZone: 'Asia/Shanghai', city: '北京', now: new Date(now.getTime() + 20 * 60 * 1000) }), '晴 1~6℃·Open-Meteo')
    rmSync(root2, { recursive: true, force: true })
  } finally { rmSync(root, { recursive: true, force: true }) }
})

test('后台刷新器启停与重载：空城市先不联网；填城市 reload 才启动；定时刷新可停', async () => {
  const root = mkdtempSync(join(tmpdir(), 'xinhai-weather-timer-'))
  try {
    const cfg = { features: { chongmingEnabled: true }, chongming: { weather: { enabled: true, city: '' } } }
    let calls = 0
    const fetchImpl = async (url) => { calls++; return String(url).includes('geocoding') ? geoResponse() : forecastResponse() }
    const refresher = createWeatherRefresher({ getConfig: () => cfg, getPaths: () => ({ root, timeZone: 'Asia/Shanghai' }), logger: { warn() {} }, fetchImpl, now: () => new Date('2026-12-29T10:00:00Z'), intervalMs: 25 })
    refresher.start()
    await sleep(40)
    assert.equal(calls, 0, '空城市即使 start 也不联网')
    assert.equal(existsSync(weatherCachePath(root)), false)
    cfg.chongming.weather.city = '上海'
    refresher.reload()
    assert.equal(await waitFor(() => existsSync(weatherCachePath(root))), true)
    assert.equal(calls >= 2, true)
    assert.equal(await waitFor(() => calls >= 4, 1000), true, '定时器应再次刷新')
    refresher.stop()
    const stoppedAt = calls; await sleep(80); assert.equal(calls, stoppedAt, 'stop 后不再后台取数')
    assert.equal(refresher.isActive(), false)
  } finally { rmSync(root, { recursive: true, force: true }) }
})

test('统一投递顺序与重明天气闸门：日期→天气→节日→日记→花园；开关/无缓存/城市不符不拖累其他源', async () => {
  const root = mkdtempSync(join(tmpdir(), 'xinhai-weather-handler-'))
  const NOW = new Date('2027-08-08T01:00:00.000Z') // 上海 2027-08-08 09:00 周日
  const user = { role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: '在吗' }] }
  const payload = { step: 1, messages: [user], agent: { session: { header: { id: 's-w', cwd: '/room' } } } }
  const decision = () => ({ kind: 'enter', messages: [{ role: 'assistant', source: { kind: 'model' }, content: [{ type: 'text', text: '上一句' }] }, user] })
  try {
    writeCache(root, { fetchedAt: Date.parse('2027-08-08T00:50:00Z'), weather: { weatherCode: 2, tempMin: 4.2, tempMax: 9.4 } })
    const cacheBefore = readFileSync(weatherCachePath(root), 'utf8')
    let committed = 0; let committedWith = null
    const gardenProbe = { ready: true, text: '花园有 2 条新的。' }
    const diary = { active: true, eligible: true, roomName: '书房', gapKey: '2027-08-05', text: REMINDER }
    const make = (cfg) => createChongmingHandler({
      getConfig: () => cfg, logger: { warn() {} }, now: () => NOW, getPaths: () => ({ root, timeZone: 'Asia/Shanghai' }),
      resolveTarget: () => ({ ok: true, sessionId: 's-w', roomName: '书房' }), diarySource: { probe: () => diary, clearLegacy: () => true },
      gardenSource: { probe: () => gardenProbe, commit: (p) => { committed++; committedWith = p; return true } },
    })
    const cfg = { features: { chongmingEnabled: true }, chongming: { festivalEnabled: true, weather: { enabled: true, city: '上海' } } }
    const globalFetch = globalThis.fetch
    globalThis.fetch = async () => { throw new Error('pre-step 不得联网') }
    let out
    try { out = await make(cfg).handler(payload, async () => decision()) } finally { globalThis.fetch = globalFetch }
    assert.deepEqual(out.messages.map((m) => m.source.kind), ['model', 'user', 'plugin:xh-chongming', 'plugin:xh-chongming', 'plugin:xh-chongming', 'plugin:xh-seam', 'plugin:xh-garden'])
    assert.deepEqual(out.messages.slice(2, 5).map((m) => m.source.form), ['date-time', 'weather', 'festival'])
    assert.deepEqual(out.messages.slice(2, 5).map((m) => m.content[0].text), ['08-08 周日 09:00', '多云 4~9℃·Open-Meteo', '节日：七夕；节气：立秋'])
    assert.equal(out.messages[5].content[0].text, REMINDER)
    assert.equal(out.messages[6].content[0].text, '花园有 2 条新的。')
    assert.equal(committed, 1); assert.equal(committedWith, gardenProbe)
    assert.equal(readFileSync(weatherCachePath(root), 'utf8'), cacheBefore, 'pre-step 不改天气缓存')
    assert.equal(readFileSync(join(root, 'chongming-state.json'), 'utf8').includes('2027-08-08'), true)

    // 天气开关关：order 只剩日期→节日→日记→花园；日期和节日照常
    const rootOff = mkdtempSync(join(tmpdir(), 'xinhai-weather-off-'))
    try {
      writeCache(rootOff, { fetchedAt: Date.parse('2027-08-08T00:50:00Z'), weather: { weatherCode: 2, tempMin: 4, tempMax: 9 } })
      const offHandler = createChongmingHandler({ getConfig: () => ({ features: { chongmingEnabled: true }, chongming: { festivalEnabled: true, weather: { enabled: false, city: '上海' } } }), logger: { warn() {} }, now: () => NOW, getPaths: () => ({ root: rootOff, timeZone: 'Asia/Shanghai' }), resolveTarget: () => ({ ok: true, sessionId: 's-w', roomName: '书房' }), diarySource: { probe: () => diary }, gardenSource: { probe: () => gardenProbe, commit: () => true } })
      const offOut = await offHandler.handler(payload, async () => decision())
      assert.deepEqual(offOut.messages.slice(2).map((m) => m.source.kind), ['plugin:xh-chongming', 'plugin:xh-chongming', 'plugin:xh-seam', 'plugin:xh-garden'])
      assert.deepEqual(offOut.messages.slice(2, 4).map((m) => m.content[0].text), ['08-08 周日 09:00', '节日：七夕；节气：立秋'])
    } finally { rmSync(rootOff, { recursive: true, force: true }) }

    // 没有缓存或城市不符：只是天气不亮，日期/节日/日记/花园照常。
    const rootNone = mkdtempSync(join(tmpdir(), 'xinhai-weather-none-'))
    try {
      const noneHandler = createChongmingHandler({ getConfig: () => cfg, logger: { warn() {} }, now: () => NOW, getPaths: () => ({ root: rootNone, timeZone: 'Asia/Shanghai' }), resolveTarget: () => ({ ok: true, sessionId: 's-w', roomName: '书房' }), diarySource: { probe: () => diary }, gardenSource: { probe: () => gardenProbe, commit: () => true } })
      const noneOut = await noneHandler.handler(payload, async () => decision())
      assert.deepEqual(noneOut.messages.slice(2).map((m) => m.source.form || m.source.kind), ['date-time', 'festival', 'seam-reminder', 'unread'])
      writeCache(rootNone, { city: '北京', fetchedAt: Date.parse('2027-08-08T00:50:00Z') })
      const mismatch = await noneHandler.handler(payload2(), async () => decision())
      assert.equal(mismatch.messages.some((m) => m.source?.form === 'weather'), false)
    } finally { rmSync(rootNone, { recursive: true, force: true }) }
  } finally { rmSync(root, { recursive: true, force: true }) }
  function payload2() { return { step: 1, messages: [user], agent: { session: { header: { id: 's-w', cwd: '/room2' } } } } }
})

test('boot 接线：开启重明且填了城市才在后台刷新；pre-step 只读缓存；关闭后停刷新', async () => {
  const root = mkdtempSync(join(tmpdir(), 'xinhai-weather-boot-'))
  const prevHome = process.env.DSH_HOME
  process.env.DSH_HOME = join(root, 'dsh-home'); mkdirSync(process.env.DSH_HOME, { recursive: true })
  const globalFetch = globalThis.fetch
  const calls = []; const logs = { info: [], warn: [] }
  globalThis.fetch = async (url) => { calls.push(String(url)); return String(url).includes('geocoding') ? geoResponse() : forecastResponse() }
  const hooks = []; const registered = []
  const ctx = { logger: { info: (m) => logs.info.push(String(m)), warn: (m) => logs.warn.push(String(m)), error: () => {} }, tools: { register(def) { registered.push(def); return () => {} } }, on(ev, handler, opts) { const h = { ev, handler, opts }; hooks.push(h); return () => {} } }
  try {
    const dataDir = join(root, 'xinhai'); const fishRoot = join(root, 'fish')
    const app = apply(ctx, { dataDir, fishRoot, dshHome: process.env.DSH_HOME, timeZone: 'Asia/Shanghai', features: { chongmingEnabled: true, collectEnabled: false }, chongming: { weather: { enabled: true, city: '上海' } }, seam: { enabled: false } })
    try {
      assert.equal(await waitFor(() => hooks.some((h) => h.ev === 'agent/pre-step')), true)
      const cacheFile = weatherCachePath(dataDir)
      assert.equal(await waitFor(() => existsSync(cacheFile)), true, 'boot 后应后台刷新并写缓存')
      const cache = JSON.parse(readFileSync(cacheFile, 'utf8'))
      assert.equal(cache.cityHash, weatherCityHash('上海')); assert.equal(cache.weather.weatherCode, 2)
      assert.equal(calls.length >= 2, true)
      assert.equal(logs.warn.some((l) => l.includes('上海') || l.includes('http') || l.includes('open-meteo')), false)
      assert.equal(hooks.filter((h) => h.ev === 'agent/pre-step').length, 1)
      assert.equal(existsSync(join(dataDir, 'chongming-state.json')), false, '后台刷新不写投递状态也不触发提醒')
    } finally { app.close() }
  } finally { globalThis.fetch = globalFetch; if (prevHome === undefined) delete process.env.DSH_HOME; else process.env.DSH_HOME = prevHome; rmSync(root, { recursive: true, force: true }) }
})
