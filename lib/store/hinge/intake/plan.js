/**
 * intake/plan.js —— 进料段·批次编排（纯函数，去重 / 跳过 / 按 offset 切批）。
 *
 * 进料只决定「这一轮采哪几份、切哪一批」，不解析、不写库。
 */

/**
 * 只补指定会话的候选：认全串，也认唯一短号前缀（对账输出里的 `session-1a2b` 可直接粘）。
 * 前缀命中多份时不猜，按「没匹配到」处理，避免误采别的会话。
 */
export function matchOnlySessionFiles(files, onlySession) {
  const exact = files.filter((f) => f.id === onlySession)
  if (exact.length) return exact
  const prefixed = files.filter((f) => f.id.startsWith(onlySession))
  return prefixed.length === 1 ? prefixed : []
}

/**
 * 分批编排：过滤已归档（除 refresh），按 offset 切一批。
 * `known` 兼容两种口径：
 *   - Map<sessionId, size>：增量指纹——无记录或文件字节数变化才重采，一致跳过；
 *   - Set<sessionId>：旧口径，按已归档 id 整份跳过。
 * R4-07：onlySession 也走同一套 known / failed 冷却，不再绕过去重复采；
 * 只有显式 refresh 才强制重扫已归档会话。
 * 返回 { list, total, slice, done, remaining }；纯函数便于单测。
 */
export function planBatch(files, known, { onlySession, refresh, offset, batchSize } = {}) {
  let list = files
  const isMap = known instanceof Map
  if (onlySession) list = matchOnlySessionFiles(list, onlySession)
  if (!refresh) {
    list = list.filter((f) => {
      if (isMap) {
        const prev = known.get(f.id)
        return prev === undefined || prev !== f.size
      }
      return !known.has(f.id)
    })
  }
  const total = list.length
  const start = Math.max(0, Number(offset) || 0)
  const slice = list.slice(start, start + batchSize)
  const done = start + slice.length
  return { list, total, slice, done, remaining: Math.max(0, total - done) }
}
