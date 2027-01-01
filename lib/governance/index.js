/**
 * governance/index.js —— 治理账公共入口（窄范围显式转出）。
 *
 * 清除账 / 重复治理账的写口与内部细节不由此暴露；当前只供启注入两项只读检查：
 *   - 重复折叠规则 loader（每次 list/find 现读账本，成员核验仍在 hub 做）；
 *   - 清除账检查器（store 采集 / 导入 / 对账闸门显式注入，未注入 fail-closed）。
 */

export { readApprovedFoldRules } from './duplicate-actions.js'
export { isSessionErasureBlocked } from './erasure-ledger.js'
export {
  benchReviewView, drawBenchReviewBatch, judgeBenchReview, undoBenchReview,
  sampleStratified, BENCH_VERDICTS, BENCH_SIZES, BENCH_BANK_SCHEMA, BENCH_LEDGER_SCHEMA,
} from './bench-review.js'
