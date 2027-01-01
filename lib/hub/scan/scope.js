/**
 * scope.js —— 快通道前置收池 V0：显式作用域归一（S4-5）。
 *
 * 只认调用方显式给出的作用域上下文：session / cwd + cwdPrefixes / since / until / requireCwd。
 * 不读查询文本推维度，不判 scene / 身份（那些留给 visible / entryVisible 裁决）；V0 不新增
 * 任何召回维度，只是把原先散在 recallCandidates() 里的显式谓词条件收口到一处，供
 * search.js 的 quickPoolEnabled 开关在倒排召回前调用（池子只收不放，行为与旧路径等价）。
 *
 * 归一口径与现状一致：cwd 走 normalizeCwd（分隔符 / 尾斜杠 / Windows 小写）、cwdPrefixes 走
 * normalizeCwdPrefixes（逐项规整、去空去重）；其余字符串去首尾空白，空值 / 非字符串值不产生
 * 谓词，也不补任何隐式维度（非法值不会扩大范围）。
 */

import { normalizeCwd, normalizeCwdPrefixes } from '../store-port.js'

const ALLOWED_KEYS = ['session', 'cwd', 'cwdPrefixes', 'since', 'until', 'requireCwd']

/** 文本类作用域字段：只收字符串 / 有限数值，去首尾空白；空串、对象等一律当未给。 */
function scopeText(value) {
  if (typeof value === 'string') return value.trim()
  if (typeof value === 'number' && Number.isFinite(value)) return String(value)
  return ''
}

/**
 * 解析并归一显式作用域（S4-5 首版冻结接口）。
 * @param {object} [opts] 调用选项；只读取 session / cwd / cwdPrefixes / since / until / requireCwd，
 *   其它字段（scene / identities / visibleSession 等）一律忽略，不进入返回对象。
 * @returns {{session?:string, cwd?:string, cwdPrefixes?:string[], since?:string, until?:string, requireCwd?:boolean}}
 */
export function resolveScope(opts) {
  const src = opts && typeof opts === 'object' ? opts : {}
  const session = scopeText(src.session)
  const cwd = normalizeCwd(src.cwd)
  const cwdPrefixes = normalizeCwdPrefixes(src.cwdPrefixes)
  const since = scopeText(src.since)
  const until = scopeText(src.until)
  const requireCwd = Boolean(src.requireCwd)
  const out = {}
  // 只输出允许字段，且缺省 / 空值不落入对象：不允许调用方从这里拿到 scene / 身份 / 查询推断。
  if (session) out.session = session
  if (cwd) out.cwd = cwd
  if (cwdPrefixes.length > 0) out.cwdPrefixes = cwdPrefixes
  if (since) out.since = since
  if (until) out.until = until
  if (requireCwd) out.requireCwd = true
  return out
}

export { ALLOWED_KEYS as SCOPE_KEYS }
