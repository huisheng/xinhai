/**
 * garden/config.js —— 花园的配置解析：只认 garden.path 与 garden.unreadReminderEnabled。
 *
 * 支持顶层 garden（以及 xinhai.garden 包裹）；房间表一律沿用归藏 store/config.js 的
 * roomsFromConfig（经本模块 runtime-port.js 取用；顶层 rooms / xinhai.rooms / 旧 seam.rooms 回退），不另开名字配置，
 * 也不依赖 seam.enabled。garden.unreadReminderEnabled 只控制主动未读提醒资格，默认 true、仅显式布尔 false 关；
 * 不影响 xh_garden 工具本身。
 */

import { roomsFromConfig } from './runtime-port.js'

const isPlainObject = (value) => !!value && typeof value === 'object' && !Array.isArray(value)

function gardenSectionOf(raw) {
  if (!isPlainObject(raw)) return null
  if (isPlainObject(raw.garden)) return raw.garden
  if (isPlainObject(raw.xinhai) && isPlainObject(raw.xinhai.garden)) return raw.xinhai.garden
  return null
}

/** 受众配置：顶层 audience 优先，回退 xinhai.audience。 */
function audienceConfigOf(raw) {
  if (!isPlainObject(raw)) return null
  return raw.audience ?? raw.xinhai?.audience ?? null
}

/**
 * @returns {{enabled:boolean, path:string, unreadReminderEnabled:boolean, rooms:Array, audienceCfg:object|null}}
 * enabled = garden.path 是非空字符串（只 trim 来判空，路径本身原样用）。
 * unreadReminderEnabled = 主动未读提醒开关，默认 true，仅 garden.unreadReminderEnabled === false 时关。
 */
export function parseGardenConfig(raw) {
  const config = isPlainObject(raw) ? raw : null
  const section = gardenSectionOf(config)
  const rawPath = section?.path
  const enabled = typeof rawPath === 'string' && rawPath.trim().length > 0
  let rooms = []
  try {
    rooms = roomsFromConfig(config)
  } catch {
    rooms = []
  }
  return {
    enabled,
    path: enabled ? rawPath : '',
    unreadReminderEnabled: section?.unreadReminderEnabled !== false,
    rooms,
    audienceCfg: audienceConfigOf(config),
  }
}
