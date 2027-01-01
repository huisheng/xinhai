/**
 * settings-read.js —— 本机 settings.json 的纯同步读口（归藏内部唯一读实现）。
 *
 * 纯函数只读：不写盘、不缓存、不判权限、不打日志；成功读取时统一剥除已退役的功能键。
 * 两种显式模式：
 *   - strict：坏文件（读失败 / 坏 JSON / 不是普通对象）抛错，错误带 settingsReason 与 settingsFile；
 *   - lenient：坏文件返回 { ok:false, reason, error, raw:null }，由调用方决定回退。
 * 文件不存在在两种模式下都是 { ok:true, exists:false, raw:{} }（尚未从面板改过，空覆盖层合法）。
 * 路径布局与 stateDirectory() 同源；面板写链（settings.js 的 FileStore）复用它剥旧键与目录口径。
 */
import { readFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'

/** 包名：state 目录与面板路由都以它为根。 */
export const pkg = 'dsh-fish-xinhai'
const SETTINGS_FILE = 'settings.json'

/** 已彻底移除、不再生效的旧功能键；读取与下一次正常保存时均剥除。 */
const RETIRED_FEATURE_KEYS = Object.freeze(['nicknameIdAttachEnabled', 'bridgeIdAttachEnabled', 'thinkingReadEnabled'])

/** 返回清掉已废弃功能键的新配置对象；其他键与特征值保持不变，不原地修改输入。 */
export function stripRetiredSettings(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return raw
  const drop = (section) => {
    if (!section || typeof section !== 'object' || Array.isArray(section)) return section
    const features = section.features
    if (!features || typeof features !== 'object' || Array.isArray(features)) return section
    const cleaned = { ...features }
    for (const key of RETIRED_FEATURE_KEYS) delete cleaned[key]
    return { ...section, features: cleaned }
  }
  const next = drop({ ...raw })
  if (Object.hasOwn(raw, 'xinhai')) next.xinhai = drop(raw.xinhai)
  return next
}

/** 状态目录：$DSH_HOME/state/<pkg>（DSH_HOME 先 trim；空/全空白回落 ~/.dsh）。 */
export function stateDirectory() {
  const home = process.env.DSH_HOME && process.env.DSH_HOME.trim() !== ''
    ? process.env.DSH_HOME.trim()
    : join(homedir(), '.dsh')
  return join(home, 'state', pkg)
}

/** 由宿主目录推出 settings.json 的绝对路径（空 home 返回空串；不 trim 显式传入的 home）。 */
export function settingsPathFor(dshHome) {
  const home = String(dshHome ?? '')
  return home ? join(home, 'state', pkg, SETTINGS_FILE) : ''
}

function readFailure(base, reason, message, exists, cause) {
  const error = new Error(message)
  error.code = 'SETTINGS_READ_FAILED'
  error.settingsReason = reason
  error.settingsFile = base.file
  error.exists = exists
  if (cause !== undefined) error.cause = cause
  return { base, reason, message, exists, error }
}

/**
 * 读 settings.json；显式 mode=strict（默认）或 lenient。
 * @param {string} file settings.json 路径
 * @param {{mode?: 'strict'|'lenient'}} [options]
 */
export function readSettingsFile(file, { mode = 'strict' } = {}) {
  if (mode !== 'strict' && mode !== 'lenient') throw new Error('settings 读取模式无效：' + String(mode))
  const target = String(file ?? '')
  const base = { mode, file: target }
  if (!target) return { ...base, ok: true, exists: false, raw: {}, reason: 'missing' }
  let text
  try {
    text = readFileSync(target, 'utf8')
  } catch (cause) {
    if (cause?.code === 'ENOENT') return { ...base, ok: true, exists: false, raw: {}, reason: 'missing' }
    const failed = readFailure(base, 'read-error', String(cause?.message ?? cause), null, cause)
    if (mode === 'strict') throw failed.error
    return { ...base, ok: false, exists: null, raw: null, reason: failed.reason, error: failed.message }
  }
  let parsed
  try {
    parsed = JSON.parse(text)
  } catch (cause) {
    const failed = readFailure(base, 'parse-error', String(cause?.message ?? cause), true, cause)
    if (mode === 'strict') throw failed.error
    return { ...base, ok: false, exists: true, raw: null, reason: failed.reason, error: failed.message }
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    const failed = readFailure(base, 'not-object', 'settings.json 不是对象', true)
    if (mode === 'strict') throw failed.error
    return { ...base, ok: false, exists: true, raw: null, reason: failed.reason, error: failed.message }
  }
  return { ...base, ok: true, exists: true, raw: stripRetiredSettings(parsed), reason: 'ok' }
}
