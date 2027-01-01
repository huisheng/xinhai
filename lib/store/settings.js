/**
 * settings.js —— 本机设置覆盖层（T-156：谁能写 settings.json 收进存储侧）。
 *
 * 权责：面板只拿到 `FileStore` 实例、调 `mutate()` 提交「改哪个键」，不自己拼路径、不自己落盘；
 * 状态目录布局、原子写、读-改-写串行都在这里。装载入口和面板共用同一个实例，谁写都走同一条链。
 *
 * 读失败不当空：文件在但内容坏了就抛错停手，宁可这次改不成，不把别人的覆盖层抹掉。
 */

import { mkdir, readFile } from 'node:fs/promises'
import { join } from 'node:path'
import { writeFileAtomic } from './raw/db/atomic.js'
import { pkg, stateDirectory, stripRetiredSettings } from './settings-read.js'

export { pkg, stateDirectory }

/** 只允许 settings.json 拥有的两组配置：特征开关与本机词表（同义词/别名也不走 patch）。 */
export const SETTINGS_ONLY_GROUPS = Object.freeze(['features', 'custom'])

function isPlainObject(value) {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value)
}

function cloneValue(value) {
  if (Array.isArray(value)) return value.map(cloneValue)
  if (isPlainObject(value)) {
    const out = {}
    for (const [key, item] of Object.entries(value)) out[key] = cloneValue(item)
    return out
  }
  return value
}

function stripSettingsGroups(obj) {
  const out = {}
  for (const [key, value] of Object.entries(obj)) {
    if (!SETTINGS_ONLY_GROUPS.includes(key)) out[key] = value
  }
  return out
}

/**
 * 从部署配置中剥掉 settings 专属组；其余段落原样保留。
 * 兼容顶层与 `{ xinhai: {...} }` 包装层，返回新对象，不改入参。
 */
export function stripPatchSettings(patchRaw) {
  if (!isPlainObject(patchRaw)) return {}
  const out = stripSettingsGroups(patchRaw)
  if (isPlainObject(out.xinhai)) out.xinhai = stripSettingsGroups(out.xinhai)
  return out
}

/** 列出 patch 里被忽略的 settings 专属键路径（只作告警/诊断，不参与生效配置）。 */
export function patchSettingPaths(patchRaw) {
  const cleaned = stripRetiredSettings(patchRaw)
  if (!isPlainObject(cleaned)) return []
  const paths = []
  const collect = (root, prefix) => {
    for (const group of SETTINGS_ONLY_GROUPS) {
      if (!Object.prototype.hasOwnProperty.call(root, group)) continue
      const value = root[group]
      if (isPlainObject(value)) {
        for (const key of Object.keys(value)) paths.push(`${prefix}${group}.${key}`)
      } else {
        paths.push(`${prefix}${group}`)
      }
    }
  }
  collect(cleaned, '')
  if (isPlainObject(cleaned.xinhai)) collect(cleaned.xinhai, 'xinhai.')
  return paths
}

/**
 * 把 patch 里 settings 缺失的键补进 settings 覆盖层；已有键（含空字符串/空数组）一律不动。
 * 只搬 features/custom 两组，兼容顶层与 xinhai 包装层；返回新对象，不改入参。
 * invalidGroups 列出 settings 中非对象、因而无法承接 patch 键的组（供调用方明确告警）。
 */
export function fillMissingSettings(current, patchRaw) {
  const base = isPlainObject(current) ? current : {}
  const next = cloneValue(base)
  const moved = []
  const invalidGroups = []
  const cleanedPatch = stripRetiredSettings(patchRaw)
  if (!isPlainObject(cleanedPatch)) return { next, moved, invalidGroups }
  const patchWrapped = isPlainObject(cleanedPatch.xinhai)
  const incomingRoot = patchWrapped ? cleanedPatch.xinhai : cleanedPatch
  const currentWrapped = isPlainObject(base.xinhai)
  const useWrapper = currentWrapped || patchWrapped
  if (useWrapper && Object.prototype.hasOwnProperty.call(base, 'xinhai') && !currentWrapped) {
    invalidGroups.push('xinhai')
    return { next, moved, invalidGroups }
  }
  let target = useWrapper ? (currentWrapped ? next.xinhai : null) : next
  const prefix = useWrapper ? 'xinhai.' : ''
  for (const group of SETTINGS_ONLY_GROUPS) {
    const incoming = incomingRoot[group]
    if (!isPlainObject(incoming)) continue
    const entries = Object.entries(incoming)
    if (entries.length === 0) continue
    const existing = target ? target[group] : undefined
    if (existing !== undefined && !isPlainObject(existing)) {
      invalidGroups.push(`${prefix}${group}`)
      continue
    }
    if (!target) target = {}
    const dest = isPlainObject(existing) ? existing : {}
    let changed = false
    for (const [key, value] of entries) {
      if (Object.prototype.hasOwnProperty.call(dest, key)) continue
      dest[key] = cloneValue(value)
      moved.push(`${prefix}${group}.${key}`)
      changed = true
    }
    if (changed) target[group] = dest
  }
  if (useWrapper && moved.length > 0 && next.xinhai !== target) next.xinhai = target
  return { next, moved, invalidGroups }
}

/**
 * 稀疏覆盖层文件：只存面板显式改过的键，缺省字段回落部署配置。
 * 读-改-写在同一条 promise 链上串行，两个并发改动不会互相覆盖。
 */
export class FileStore {
  constructor(location) {
    this.location = location
    this.pending = Promise.resolve()
    this.latest = null
  }

  get file() {
    return join(this.location.dir, this.location.file)
  }

  read() {
    const run = this.pending.then(async () => {
      if (this.latest !== null) return this.latest
      const value = await this.readRaw()
      this.latest = value
      return value
    })
    this.pending = run.then(() => undefined, () => undefined)
    return run
  }

  async readRaw() {
    let text
    try {
      text = await readFile(this.file, 'utf8')
    } catch (err) {
      // 文件不存在＝还没从面板改过，空覆盖层是合法状态。
      if (err?.code === 'ENOENT') return {}
      // 其它读失败（权限 / 被占用）不能当空：否则下一次保存会把已有覆盖层整份抹掉。
      throw err
    }
    try {
      const parsed = JSON.parse(text)
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) return stripRetiredSettings(parsed)
    } catch {
      /* 落到下面统一报错 */
    }
    // 文件在但内容不是对象：这是坏文件，不是空配置。上抛让读 / 写都停手，等人修。
    throw new Error(`覆盖层配置无法解析，已停止写入以免覆盖：${this.file}`)
  }

  mutate(mutator) {
    const run = this.pending.then(async () => {
      const current = this.latest ?? (await this.readRaw())
      const next = stripRetiredSettings(mutator(current) ?? current)
      await mkdir(this.location.dir, { recursive: true })
      await writeFileAtomic(this.file, JSON.stringify(next, null, 2) + '\n', 'utf8')
      this.latest = next
      return next
    })
    this.pending = run.then(() => undefined, () => undefined)
    return run
  }
}
