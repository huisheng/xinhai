/**
 * store/yield.js —— 长回填 / 补采热循环的事件循环让出口（T-54）。
 *
 * 统一走 setImmediate：每处理 batchSize / yieldEvery 份后主动让出一轮，
 * 避免大库回填 / 冷存补录长期占住事件循环；正常产出与返回结构不变。
 */

/** 让出一轮事件循环（可被测试注入替身）。 */
export function yieldToEventLoop() {
  return new Promise((resolve) => setImmediate(resolve))
}

/** 归一让出间隔：非有限值回落 fallback；至少 1；向下取整。 */
export function normalizeYieldEvery(value, fallback = 1) {
  const fb = Number.isFinite(Number(fallback)) ? Math.max(1, Math.trunc(Number(fallback))) : 1
  if (value === undefined || value === null || value === '') return fb
  const n = Number(value)
  if (!Number.isFinite(n)) return fb
  return Math.max(1, Math.trunc(n))
}
