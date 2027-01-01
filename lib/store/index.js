/**
 * store/index.js —— 归藏公共入口：只做窄范围显式转出，不暴露整库内部。
 * 跨模块（含启/门）取归藏能力只从这里进；内部文件不对外直接引用。
 */

// 原始留档：独立、不可变、按整份源字节保存的底账（不并入 frames.db）。
export {
  DEFAULT_RAW_RETENTION_DAYS, RAW_CLEAN_RULE_VERSION,
  rawArchivePaths, captureRawSource, listRawVersions,
  pruneRawArchive, backupRawArchive, invalidateRawForSession, decryptRawBackupFile,
} from './raw-archive.js'

// 启动对账与自动采集调度：归藏沉淀编排，由启调用、门负责宿主事件注册。
export { registerAutoCollect } from './hinge/auto-collect.js'
export { reconcileOnStartup } from './hinge/reconcile.js'

// 装配面使用的窄范围归藏能力：开库、配置、索引/对账、采集入口与频道载入。
export {
  resolvePaths, resolveConfig, roomsFromConfig, roomOfCwd, migrateLegacyRooms,
  workspaceAllowlistForCwd, relevanceForLibrary, DEFAULTS,
} from './config.js'
export { openDb, probeDb, reclaimWal } from './raw/db/db.js'
export { recluster, backfillTrigramsAsync, planBatch } from './hinge/index.js'
export { createCollectService } from './collect.js'
export { loadChannelMapsSync } from './hinge/intake/channels.js'
export { setOwnChannelScene, clearOwnChannelScene, summarizeChannelLoad } from './channel-admin.js'
export { readLibraryMeta, libraryCounts } from './state.js'
export {
  FileStore, pkg, stateDirectory,
  stripPatchSettings, patchSettingPaths, fillMissingSettings,
} from './settings.js'
export { readSettingsFile, settingsPathFor, stripRetiredSettings } from './settings-read.js'
export { diagInfo } from './hinge/gc.js'
export { importanceSummary } from './hinge/importance.js'
export { logQueryIfEnabled } from './query-log-policy.js'

// 给溯流注入的只读端口对象（启装配时传给 hub；归藏内部仍是唯一权威）。
export { HUB_STORE_PORT } from './hub-port.js'

// 给观隙 / 花园 / 重明注入的窄口能力（启装配时传给对应模块；归藏内部仍是唯一实现）。
export { SEAM_STORE_PORT, GARDEN_STORE_PORT, CHONGMING_STORE_PORT } from './aux-ports.js'
