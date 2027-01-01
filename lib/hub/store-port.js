/**
 * hub/store-port.js —— 溯流取归藏能力的唯一端口（由中枢启在装配最前注入）。
 *
 * 不直接 import 归藏内部文件；未注入时 getStorePort 明确报错（不静默回退）。
 * 纯规则导出稳定包装函数：顶层只捕获包装，不读端口，调用时才取当前端口。
 * 热重载可能只清一部分模块缓存，启每次装配都注入完整端口；同对象幂等，完整新对象可替换以重新绑定，缺分组仍拒绝。
 */

let configuredPort = null

// 顶层分组；缺任何一组都不是可用端口，不能拿半截对象替换正在用的端口。
const REQUIRED_PORT_GROUPS = [
  'rules', 'config', 'state', 'watermark', 'index', 'diagnostics', 'serve',
  'books', 'db', 'ledger', 'gc', 'hinge', 'intakeBooks', 'bookDates', 'pathGuard', 'queryLog', 'settings',
]

export function configureHubStorePort(port) {
  if (!port || typeof port !== 'object') throw new Error('hub 归藏端口不成立：需要端口对象')
  const missing = REQUIRED_PORT_GROUPS.filter((name) => !port[name] || typeof port[name] !== 'object')
  if (missing.length > 0) throw new Error('hub 归藏端口不成立：缺少分组 ' + missing.join(','))
  if (configuredPort === port) return configuredPort
  configuredPort = port
  return configuredPort
}

export function getStorePort() {
  if (configuredPort === null) {
    throw new Error('hub 归藏端口未配置：请由中枢启或测试/脚本装配 helper 注入')
  }
  return configuredPort
}

export function isStorePortConfigured() {
  return configuredPort !== null
}

export function normalizeCwd(...args) { return getStorePort().rules.normalizeCwd(...args) }
export function normalizeCwdPrefixes(...args) { return getStorePort().rules.normalizeCwdPrefixes(...args) }
export function buildCwdClause(...args) { return getStorePort().rules.buildCwdClause(...args) }
export function trigrams(...args) { return getStorePort().rules.trigrams(...args) }
export function splitTerms(...args) { return getStorePort().rules.splitTerms(...args) }
export function termHits(...args) { return getStorePort().rules.termHits(...args) }
export function termFrequencies(...args) { return getStorePort().rules.termFrequencies(...args) }
export function isStopSingle(...args) { return getStorePort().rules.isStopSingle(...args) }
export function splitDateTime(...args) { return getStorePort().rules.splitDateTime(...args) }
export function normalizeTimeZone(...args) { return getStorePort().rules.normalizeTimeZone(...args) }
export function entryFacts(...args) { return getStorePort().rules.entryFacts(...args) }
export function normalizeChannel(...args) { return getStorePort().rules.normalizeChannel(...args) }
export function relevanceForLibrary(...args) { return getStorePort().config.relevanceForLibrary(...args) }
export function relevanceTierFor(...args) { return getStorePort().config.relevanceTierFor(...args) }
export const roomOfCwd = (...args) => getStorePort().config.roomOfCwd(...args)
export function workspaceAllowlistForCwd(...args) { return getStorePort().config.workspaceAllowlistForCwd(...args) }
export function roomSourceOf(...args) { return getStorePort().config.roomSourceOf(...args) }
export function configNormalizeCwd(...args) { return getStorePort().config.normalizeCwd(...args) }
export function isYmd(...args) { return getStorePort().config.isYmd(...args) }
export function ymdOf(...args) { return getStorePort().config.ymdOf(...args) }
export function readLibraryMeta(...args) { return getStorePort().state.readLibraryMeta(...args) }
export function aggregateLibraryStats(...args) { return getStorePort().state.aggregateLibraryStats(...args) }
export function statePathFor(...args) { return getStorePort().state.statePathFor(...args) }
export function readIndexMetaMap(...args) { return getStorePort().watermark.readIndexMetaMap(...args) }
export function readIndexedThrough(...args) { return getStorePort().watermark.readIndexedThrough(...args) }
export function sourceSnapshot(...args) { return getStorePort().watermark.sourceSnapshot(...args) }
export function watermarkDiffs(...args) { return getStorePort().watermark.watermarkDiffs(...args) }
export function indexGate(...args) { return getStorePort().index.indexGate(...args) }
export function importanceReportLines(...args) { return getStorePort().diagnostics.importanceReportLines(...args) }
export function days(...args) { return getStorePort().serve.days(...args) }
export function sessionInfo(...args) { return getStorePort().serve.sessionInfo(...args) }
export function lastWrite(...args) { return getStorePort().serve.lastWrite(...args) }
export function scan(...args) { return getStorePort().serve.scan(...args) }
export function knownHerSessions(...args) { return getStorePort().serve.knownHerSessions(...args) }
export function structConclusion(...args) { return getStorePort().serve.structConclusion(...args) }
export function bookClean(...args) { return getStorePort().books.clean(...args) }
export function booksDbPath(...args) { return getStorePort().books.booksDbPath(...args) }
export function filePresent(...args) { return getStorePort().books.filePresent(...args) }
export function openBooksReadOnly(...args) { return getStorePort().books.openBooksReadOnly(...args) }
export function resolveWithinRoot(...args) { return getStorePort().pathGuard.resolveWithinRoot(...args) }
export function isWithinRootRealSync(...args) { return getStorePort().pathGuard.isWithinRootRealSync(...args) }
export function recordRecall(...args) { return getStorePort().ledger.recordRecall(...args) }
export function ensureVisitorId(...args) { return getStorePort().ledger.ensureVisitorId(...args) }
export function latestFindSample(...args) { return getStorePort().ledger.latestFindSample(...args) }
export function insertUsageSample(...args) { return getStorePort().ledger.insertUsageSample(...args) }
export function latestOpenFindSampleId(...args) { return getStorePort().ledger.latestOpenFindSampleId(...args) }
export function setUsageOpenRank(...args) { return getStorePort().ledger.setUsageOpenRank(...args) }
export function markPrevFindRetried(...args) { return getStorePort().ledger.markPrevFindRetried(...args) }
export function openReadOnly(...args) { return getStorePort().db.openReadOnly(...args) }
export function vacuum(...args) { return getStorePort().db.vacuum(...args) }
export function tombstoneEntry(...args) { return getStorePort().gc.tombstoneEntry(...args) }
export function scanCold(...args) { return getStorePort().gc.scanCold(...args) }
export function planGc(...args) { return getStorePort().gc.planGc(...args) }
export function pruneCold(...args) { return getStorePort().gc.pruneCold(...args) }
export function deleteEntries(...args) { return getStorePort().gc.deleteEntries(...args) }
export function diagInfo(...args) { return getStorePort().gc.diagInfo(...args) }
export function reassignSessionCwd(...args) { return getStorePort().hinge.reassignSessionCwd(...args) }
export function setEntryTags(...args) { return getStorePort().hinge.setEntryTags(...args) }
export function syncBooks(...args) { return getStorePort().intakeBooks.syncBooks(...args) }
export function normalizeBookDate(...args) { return getStorePort().bookDates.normalizeBookDate(...args) }
export function normalizeDateRange(...args) { return getStorePort().bookDates.normalizeDateRange(...args) }
export function normalizeNow(...args) { return getStorePort().bookDates.normalizeNow(...args) }
