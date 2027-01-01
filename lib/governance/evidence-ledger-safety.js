/**
 * governance/evidence-ledger-safety.js —— T-43 活目录拒绝与路径规范比较（只读，不写任何东西）。
 *
 * 目标：输入 / 输出路径（含符号链接 / junction 的真实路径）只要落在线上 DSH / 心海数据目录，
 * 就以 REFUSE_LIVE_PATH 硬拒绝；输出与输入相同则以 REFUSE_SAME_PATH 拒绝。
 *
 * 实时目录来源：DSH_FISH_HOME / DSH_HOME 推导、fish config.json 的绝对自定义路径、
 * instance.json.dataDir、~/.dsh-fish-homes.json 登记的 fish roots、DSH_PROFILE_DIR、
 * EVIDENCE_LEDGER_LIVE_ROOTS、CLI --live-root。
 * 读取这些元数据只用于扩大拒绝面；解析失败不影响默认拒绝面。
 */

import { readFileSync, realpathSync, statSync } from 'node:fs'
import { homedir } from 'node:os'
import { basename, delimiter, dirname, isAbsolute, join, resolve } from 'node:path'

export const REFUSE_LIVE_PATH = 'REFUSE_LIVE_PATH'
export const REFUSE_SAME_PATH = 'REFUSE_SAME_PATH'

export class EvidencePathError extends Error {
  constructor(code, role, message) {
    super(message || code)
    this.name = 'EvidencePathError'
    this.code = code
    this.role = role || null
  }
}

/** 最近一个存在祖先的 realpath，再接回不存在的尾段（符号链接 / junction 都被解析）。 */
export function nearestRealPath(target) {
  let current = resolve(target)
  const tail = []
  for (;;) {
    try {
      const real = realpathSync(current)
      return tail.length ? join(real, ...tail.reverse()) : real
    } catch (error) {
      if (error?.code !== 'ENOENT' && error?.code !== 'ENOTDIR') return resolve(target)
      const parent = dirname(current)
      if (parent === current) return resolve(target)
      tail.push(basename(current))
      current = parent
    }
  }
}

function stripTrailingSeparators(value) {
  let text = value
  while (text.length > 1 && (text.endsWith('\\') || text.endsWith('/'))) text = text.slice(0, -1)
  return text
}

/** Windows 下大小写不敏感比较；其余平台保持大小写敏感。 */
function normalizeForCompare(target) {
  let text = resolve(target)
  if (process.platform === 'win32') text = text.toLowerCase()
  return stripTrailingSeparators(text)
}

export function isPathInside(parent, child) {
  const root = normalizeForCompare(parent)
  const target = normalizeForCompare(child)
  if (target === root) return true
  const separator = process.platform === 'win32' ? '\\' : '/'
  return target.startsWith(root.endsWith(separator) ? root : root + separator)
}

function readJsonSafe(path) {
  try {
    return JSON.parse(readFileSync(path, 'utf8'))
  } catch {
    return null
  }
}

/**
 * 计算全部线上目录（词法绝对路径）。只是读元数据，不扫描、不写、不打开数据库。
 * @returns {{path:string, reason:string}[]}
 */
export function collectLiveRoots({ env = process.env, home = homedir(), extra = [] } = {}) {
  const roots = []
  const seen = new Set()
  const add = (candidate, reason) => {
    if (typeof candidate !== 'string') return
    const text = candidate.trim()
    if (!text || text.includes('\0')) return
    let absolute
    try { absolute = resolve(text) } catch { return }
    const key = normalizeForCompare(absolute)
    if (seen.has(key)) return
    seen.add(key)
    roots.push({ path: absolute, reason })
  }

  const fishRoot = env.DSH_FISH_HOME && env.DSH_FISH_HOME.trim() ? env.DSH_FISH_HOME.trim() : join(home, '.dsh-fish')
  const dshHome = env.DSH_HOME && env.DSH_HOME.trim() ? env.DSH_HOME.trim() : join(home, '.dsh')
  add(fishRoot, 'fish-root')
  add(join(fishRoot, 'xinhai'), 'xinhai-data')
  add(dshHome, 'dsh-home')
  add(join(dshHome, 'state', 'dsh-fish-xinhai'), 'dsh-fish-state')
  add(join(dshHome, 'sessions'), 'dsh-sessions')
  if (env.DSH_PROFILE_DIR && env.DSH_PROFILE_DIR.trim()) add(env.DSH_PROFILE_DIR.trim(), 'dsh-profile')

  const envExtra = typeof env.EVIDENCE_LEDGER_LIVE_ROOTS === 'string' ? env.EVIDENCE_LEDGER_LIVE_ROOTS : ''
  for (const part of envExtra.split(delimiter)) add(part, 'env-live-root')
  if (Array.isArray(extra)) for (const part of extra) add(part, 'cli-live-root')

  // fish 自己的 config / instance 里若写了绝对自定义路径，也算线上目录。
  const fishConfig = readJsonSafe(join(fishRoot, 'config.json'))
  if (fishConfig && typeof fishConfig === 'object') {
    for (const key of ['fishRoot', 'dshHome', 'dataDir', 'indexPath']) {
      const value = fishConfig[key]
      if (typeof value === 'string' && isAbsolute(value)) {
        add(value, 'fish-config:' + key)
        if (key === 'indexPath') add(dirname(value), 'fish-config:index-dir')
      }
    }
  }
  const instance = readJsonSafe(join(fishRoot, 'instance.json'))
  if (instance && typeof instance === 'object' && typeof instance.dataDir === 'string' && isAbsolute(instance.dataDir)) {
    add(instance.dataDir, 'fish-instance-dataDir')
  }

  // fish 多 home 登记簿（~/.dsh-fish-homes.json）：结构可能随版本变化，宽松取值。
  const registry = readJsonSafe(join(home, '.dsh-fish-homes.json'))
  if (registry && typeof registry === 'object') {
    const candidates = []
    if (typeof registry.lastRoot === 'string') candidates.push(registry.lastRoot)
    if (Array.isArray(registry.homes)) candidates.push(...registry.homes)
    else if (registry.homes && typeof registry.homes === 'object') candidates.push(...Object.values(registry.homes))
    for (const item of candidates) {
      if (typeof item === 'string') add(item, 'fish-homes-registry')
      else if (item && typeof item === 'object') {
        for (const key of ['root', 'path', 'fishRoot', 'home']) {
          if (typeof item[key] === 'string') add(item[key], 'fish-homes-registry')
        }
      }
    }
  }

  return roots
}

/** 命中返回 { root, reason }，否则 null。词法路径与 realpath 两条都查。 */
function findLiveConflict(candidate, roots) {
  if (typeof candidate !== 'string' || !candidate.trim()) return null
  const absolute = resolve(candidate)
  const real = nearestRealPath(absolute)
  for (const root of roots || []) {
    const rootPath = typeof root === 'string' ? root : root?.path
    if (typeof rootPath !== 'string' || !rootPath) continue
    const rootAbsolute = resolve(rootPath)
    if (isPathInside(rootAbsolute, absolute) || isPathInside(nearestRealPath(rootAbsolute), real)) {
      return { root: rootAbsolute, reason: typeof root === 'object' ? root.reason ?? null : null }
    }
  }
  return null
}

export function assertNotLivePath(candidate, roots, role = 'path') {
  const hit = findLiveConflict(candidate, roots)
  if (hit) {
    throw new EvidencePathError(REFUSE_LIVE_PATH, role, role + ' path is inside a live DSH / Fish data directory')
  }
  return candidate
}

/** 输入与输出（canonical realpath，含符号链接）必须不是同一文件。 */
export function assertDistinctIO(inputPath, outputPath) {
  const inputReal = nearestRealPath(inputPath)
  const outputReal = nearestRealPath(outputPath)
  if (normalizeForCompare(inputReal) === normalizeForCompare(outputReal)) {
    throw new EvidencePathError(REFUSE_SAME_PATH, 'output', 'output path must not equal input path')
  }
  // 还有硬链接：路径不同但 inode 相同，同样会把输入文件写坏，必须拒绝。
  let inputStat = null
  let outputStat = null
  try { inputStat = statSync(inputReal) } catch { /* 输入缺失由读输入阶段报错 */ }
  try { outputStat = statSync(outputReal) } catch { /* 输出不存在则正常新建 */ }
  if (inputStat && outputStat && inputStat.dev === outputStat.dev && inputStat.ino === outputStat.ino) {
    if (inputStat.ino !== 0 || outputStat.ino !== 0) {
      throw new EvidencePathError(REFUSE_SAME_PATH, 'output', 'output path refers to the same file as input path')
    }
  }
}
