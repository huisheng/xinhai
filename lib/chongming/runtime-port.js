/**
 * chongming/runtime-port.js —— 重明的运行时依赖端口（不 import store，由中枢启或测试 helper 注入）。
 *
 * 重明只经这里拿路径校验（解析数据根内的自身状态文件）；不读账本、不查库。
 * 热重载可能只清一部分模块缓存，完整的新端口可替换重绑；缺函数的对象仍拒绝，未配置明确报错。
 */

let configuredPort = null

function invalid(message) { throw new Error('重明运行时端口不成立：' + message) }

export function configureChongmingRuntimePort(port) {
  if (!port || typeof port !== 'object') invalid('需要端口对象')
  const store = port.store
  if (!store || typeof store !== 'object' || typeof store.resolveWithinRoot !== 'function') invalid('缺少函数 resolveWithinRoot')
  if (configuredPort === port) return configuredPort
  configuredPort = port
  return configuredPort
}

export function getChongmingRuntimePort() {
  if (!configuredPort) throw new Error('重明运行时端口未配置：请由中枢启或测试装配 helper 注入')
  return configuredPort
}

export function isChongmingRuntimePortConfigured() { return configuredPort !== null }

export const resolveWithinRoot = (...args) => getChongmingRuntimePort().store.resolveWithinRoot(...args)
