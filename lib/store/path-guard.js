/**
 * store/path-guard.js —— 数据根边界守卫（T-54）。
 *
 * 集中收口：任何按 sessionId / 相对指针 / 冷存相对路径拼出来的落点，都必须先在词法上
 * 落在给定根目录内（拒绝绝对路径、盘符、UNC、NUL、`..` 越界段），并在需要时检查
 * 真实路径（realpath）不借符号链接 / 目录联接逃出根目录。
 *
 * 词法函数是纯函数：`resolveWithinRoot(root, candidate)` 合规返回规范化绝对路径，
 * 越界返回 null；`assertWithinRoot` 同口径但抛 PathGuardError（code=PATH_ESCAPE）。
 * 根目录本身由配置 / resolvePaths 决定，是可信边界；守卫只约束根内相对落点。
 */

import { lstatSync, realpathSync } from 'node:fs'
import { realpath } from 'node:fs/promises'
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from 'node:path'

export const PATH_ESCAPE = 'PATH_ESCAPE'

export class PathGuardError extends Error {
  constructor(message) {
    super(message)
    this.name = 'PathGuardError'
    this.code = PATH_ESCAPE
  }
}

/** 路径字符串本身是否可用作根（非空、无 NUL）。 */
export function isValidRoot(root) {
  return typeof root === 'string' && root.trim() !== '' && !root.includes('\0')
}

/** 绝对路径 / 盘符（含 C: 驱动器相对形式）/ UNC / 根相对，统一识别为“非根内相对”。 */
export function isAbsoluteLike(value) {
  if (typeof value !== 'string' || value === '') return false
  if (value.includes('\0')) return true
  if (/^[a-zA-Z]:/.test(value)) return true
  if (value.startsWith('/') || value.startsWith('\\')) return true
  if (isAbsolute(value)) return true
  try {
    if (dirname(value) === value && basename(value) === '') return true
  } catch {
    /* 非法路径按绝对处理由下面各段判定 */
  }
  return false
}

/**
 * 相对落点是否安全：非空字符串、无 NUL、不是绝对路径 / 盘符 / UNC / 根相对、
 * 分段（同时认 / 与 \\）里没有 `..`（含 Windows 会剥掉的尾随点 / 空格变体）。
 */
export function isSafeRelativePath(value) {
  if (typeof value !== 'string' || value.trim() === '' || value.includes('\0')) return false
  if (isAbsoluteLike(value)) return false
  // Windows 盘符相对路径 C:foo：前缀已被上面拦；冒号还可能用于 NTFS ADS，一并拒绝。
  if (value.includes(':')) return false
  for (const seg of value.split(/[\\/]+/)) {
    if (!seg) continue
    // Windows 会剥掉段尾的空格 / 点：'.. ' 也会解析为父目录，不能只比字面 '..'。
    const noSpace = seg.replace(/ +$/g, '')
    if (seg === '..' || noSpace === '..' || /^\.{2,}$/.test(noSpace)) return false
    // 归一后仍是盘符 / 设备前缀的段不接受。
    if (/^[a-zA-Z]:/.test(noSpace)) return false
  }
  return true
}

/** 目标是否在根内（词法）；allowEqual=true 时允许等于根本身。 */
export function isPathInside(root, target, { allowEqual = true } = {}) {
  if (!isValidRoot(root) || typeof target !== 'string' || target.trim() === '' || target.includes('\0')) return false
  const base = resolve(root)
  const abs = resolve(target)
  const rel = relative(base, abs)
  if (rel === '') return allowEqual
  if (rel === '..' || rel.startsWith('..' + sep) || rel.startsWith('../') || rel.startsWith('..\\')) return false
  if (isAbsolute(rel) || /^[a-zA-Z]:/.test(rel)) return false
  return true
}

/**
 * 把相对落点 candidate 解析到 root 内。
 * @param {string} root
 * @param {string} candidate
 * @param {{allowRoot?:boolean}} [options]
 * @returns {string|null} 规范化绝对路径；越界 / 非法输入返回 null
 */
export function resolveWithinRoot(root, candidate, { allowRoot = false } = {}) {
  if (!isValidRoot(root) || !isSafeRelativePath(candidate)) return null
  const base = resolve(root)
  const target = resolve(base, candidate)
  if (!isPathInside(base, target, { allowEqual: allowRoot })) return null
  if (!allowRoot && target === base) return null
  return target
}

/** 同 resolveWithinRoot，但越界直接抛 PathGuardError（message 带 label）。 */
export function assertWithinRoot(root, candidate, options = {}) {
  const target = resolveWithinRoot(root, candidate, options)
  if (!target) {
    const label = options.label ? `${options.label}：` : ''
    throw new PathGuardError(`${label}路径越出数据根（${String(root ?? '')}）：${String(candidate)}`)
  }
  return target
}

/** 找到真实路径：目标不存在时沿父级找最近存在祖先，再把剩余段接回（不解析不存在的尾段）。 */
function realPathNearestSync(target) {
  let cur = resolve(target)
  const tail = []
  for (;;) {
    try {
      const real = realpathSync(cur)
      return tail.length ? join(real, ...tail.reverse()) : real
    } catch (error) {
      if (error?.code !== 'ENOENT' && error?.code !== 'ENOTDIR') throw error
      const parent = dirname(cur)
      if (parent === cur) return resolve(target)
      tail.push(basename(cur))
      cur = parent
    }
  }
}

async function realPathNearest(target) {
  let cur = resolve(target)
  const tail = []
  for (;;) {
    try {
      const real = await realpath(cur)
      return tail.length ? join(real, ...tail.reverse()) : real
    } catch (error) {
      if (error?.code !== 'ENOENT' && error?.code !== 'ENOTDIR') throw error
      const parent = dirname(cur)
      if (parent === cur) return resolve(target)
      tail.push(basename(cur))
      cur = parent
    }
  }
}

/** 真实路径是否仍落在真实根内（跟随符号链接 / 目录联接）；任何异常按失败（false）处理。 */
export function isWithinRootRealSync(root, target) {
  try {
    if (!isPathInside(root, target, { allowEqual: true })) return false
    const realRoot = realPathNearestSync(root)
    const realTarget = realPathNearestSync(target)
    return isPathInside(realRoot, realTarget, { allowEqual: true })
  } catch {
    return false
  }
}

/** 异步版真实路径检查；失败 / 异常均返回 false。 */
async function isWithinRootReal(root, target) {
  try {
    if (!isPathInside(root, target, { allowEqual: true })) return false
    const realRoot = await realPathNearest(root)
    const realTarget = await realPathNearest(target)
    return isPathInside(realRoot, realTarget, { allowEqual: true })
  } catch {
    return false
  }
}

/** 词法 + 真实路径都通过才返回 target（调用方通常已拿到 resolveWithinRoot 的结果）；失败抛错。 */
export async function assertWithinRootReal(root, target, options = {}) {
  if (!isWithinRootRealSync(root, target) && !(await isWithinRootReal(root, target))) {
    const label = options.label ? `${options.label}：` : ''
    throw new PathGuardError(`${label}真实路径越出数据根（${String(root ?? '')}）：${String(target)}`)
  }
  return target
}

/** 便于诊断：真实路径最近的现有祖先（只读）。 */
export function existingRealPathSync(target) {
  return realPathNearestSync(target)
}
