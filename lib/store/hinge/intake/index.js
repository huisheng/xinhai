/**
 * intake/index.js —— 进料段入口：扫档案 / 桥历史、批次 / 去重 / 跳过记录、手写本收录。
 *
 * 边界（§五）：进料不解析、不写帧库 / 派生表；只枚举、拷贝、留痕、编排批次与手写本收录写口。
 */

export {
  listSessionFiles,
  copyToCold,
  ingestFile,
  ingestBuffer,
} from './collect.js'
export { loadChannelMap, loadFishChannelMap, loadChannelMaps, loadChannelMapsSync } from './channels.js'
export { loadBridgeHistoryPool, attachBridgeIds } from './bridge-history.js'
export { planBatch } from './plan.js'
export { defaultKnownIds, knownSessionSizes, TERMINAL_FAIL_REASON } from './known.js'
export { recordCollectSkips } from './skips.js'
export { syncBooks, openBooksDb, BOOKS_DB_FILE } from './books.js'
