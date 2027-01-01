/**
 * seam/runtime-port.js —— 观隙的运行时依赖端口（不 import hub/store，由中枢启或测试 helper 注入）。
 *
 * 本文件只做寻址与委托，不实现任何认屋/判群私/账本/落笔事实逻辑；
 * 取数、纯规则、状态仍归 hub 与 store，端口只把那份公共能力递给观隙自己的文件。
 * 热重载可能只清一部分模块缓存，完整的新端口可替换重绑；缺函数的对象仍拒绝，未配置明确报错。
 */

let configuredPort = null

function invalid(message) { throw new Error('观隙运行时端口不成立：' + message) }

export function configureSeamRuntimePort(port) {
  if (!port || typeof port !== 'object') invalid('需要端口对象')
  const groups = [
    [port.store?.config, ['isYmd', 'parseYmd', 'roomOfCwd', 'ymdOf', 'daysBetween', 'parseSeamConfig']],
    [port.store?.state, ['clearLegacyGapCounters', 'putRoomState', 'readState', 'roomStateOf', 'statePathFor', 'writeState', 'writeStateFacts']],
    [port.hub, ['recall', 'parseChannel', 'audienceOfSession', 'probeSessionWorld', 'seamAllowPrivateSessionHit', 'lastWriteFact', 'scanFact', 'daysFact', 'knownHerSessionsFact', 'sessionInfoFact']],
  ]
  for (const [group, names] of groups) {
    if (!group || typeof group !== 'object') invalid('缺少必要分组的端口')
    for (const name of names) if (typeof group[name] !== 'function') invalid('缺少函数 ' + name)
  }
  if (configuredPort === port) return configuredPort
  configuredPort = port
  return configuredPort
}

export function getSeamRuntimePort() {
  if (!configuredPort) throw new Error('观隙运行时端口未配置：请由中枢启或测试装配 helper 注入')
  return configuredPort
}

export function isSeamRuntimePortConfigured() { return configuredPort !== null }

export const isYmd = (...args) => getSeamRuntimePort().store.config.isYmd(...args)
export const parseYmd = (...args) => getSeamRuntimePort().store.config.parseYmd(...args)
export const roomOfCwd = (...args) => getSeamRuntimePort().store.config.roomOfCwd(...args)
export const ymdOf = (...args) => getSeamRuntimePort().store.config.ymdOf(...args)
export const daysBetween = (...args) => getSeamRuntimePort().store.config.daysBetween(...args)
export const parseSeamConfig = (...args) => getSeamRuntimePort().store.config.parseSeamConfig(...args)
export const clearLegacyGapCounters = (...args) => getSeamRuntimePort().store.state.clearLegacyGapCounters(...args)
export const putRoomState = (...args) => getSeamRuntimePort().store.state.putRoomState(...args)
export const readState = (...args) => getSeamRuntimePort().store.state.readState(...args)
export const roomStateOf = (...args) => getSeamRuntimePort().store.state.roomStateOf(...args)
export const statePathFor = (...args) => getSeamRuntimePort().store.state.statePathFor(...args)
export const writeState = (...args) => getSeamRuntimePort().store.state.writeState(...args)
export const writeStateFacts = (...args) => getSeamRuntimePort().store.state.writeStateFacts(...args)
export const recall = (...args) => getSeamRuntimePort().hub.recall(...args)
export const parseChannel = (...args) => getSeamRuntimePort().hub.parseChannel(...args)
export const audienceOfSession = (...args) => getSeamRuntimePort().hub.audienceOfSession(...args)
export const probeSessionWorld = (...args) => getSeamRuntimePort().hub.probeSessionWorld(...args)
export const seamAllowPrivateSessionHit = (...args) => getSeamRuntimePort().hub.seamAllowPrivateSessionHit(...args)
export const lastWriteFact = (...args) => getSeamRuntimePort().hub.lastWriteFact(...args)
export const scanFact = (...args) => getSeamRuntimePort().hub.scanFact(...args)
export const daysFact = (...args) => getSeamRuntimePort().hub.daysFact(...args)
export const knownHerSessionsFact = (...args) => getSeamRuntimePort().hub.knownHerSessionsFact(...args)
export const sessionInfoFact = (...args) => getSeamRuntimePort().hub.sessionInfoFact(...args)
