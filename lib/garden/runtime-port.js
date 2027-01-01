/**
 * garden/runtime-port.js —— 花园的运行时依赖端口（不 import hub/store，由中枢启或测试 helper 注入）。
 *
 * 本文件只做寻址与委托；认屋、配置房间表、主人侧/群例外判定仍归 store 与 hub 的唯一实现。
 * 热重载可能只清一部分模块缓存，完整的新端口可替换重绑；缺函数的对象仍拒绝，未配置明确报错。
 */

let configuredPort = null

function invalid(message) { throw new Error('花园运行时端口不成立：' + message) }

export function configureGardenRuntimePort(port) {
  if (!port || typeof port !== 'object') invalid('需要端口对象')
  const groups = [
    [port.store, ['roomsFromConfig', 'roomOfCwd', 'isYmd']],
    [port.hub, ['audienceOfSession', 'parseChannel', 'seamAllowPrivateSessionHit']],
  ]
  for (const [group, names] of groups) {
    if (!group || typeof group !== 'object') invalid('缺少必要分组的端口')
    for (const name of names) if (typeof group[name] !== 'function') invalid('缺少函数 ' + name)
  }
  if (configuredPort === port) return configuredPort
  configuredPort = port
  return configuredPort
}

export function getGardenRuntimePort() {
  if (!configuredPort) throw new Error('花园运行时端口未配置：请由中枢启或测试装配 helper 注入')
  return configuredPort
}

export function isGardenRuntimePortConfigured() { return configuredPort !== null }

export const roomsFromConfig = (...args) => getGardenRuntimePort().store.roomsFromConfig(...args)
export const roomOfCwd = (...args) => getGardenRuntimePort().store.roomOfCwd(...args)
export const isYmd = (...args) => getGardenRuntimePort().store.isYmd(...args)
export const audienceOfSession = (...args) => getGardenRuntimePort().hub.audienceOfSession(...args)
export const parseChannel = (...args) => getGardenRuntimePort().hub.parseChannel(...args)
export const seamAllowPrivateSessionHit = (...args) => getGardenRuntimePort().hub.seamAllowPrivateSessionHit(...args)
