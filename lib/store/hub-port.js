/**
 * store/hub-port.js —— 归藏交给溯流的只读端口对象（由启装配并注入）。
 *
 * 只做显式转出与冻结，不参与判断、不读配置、不写状态。归藏内部实现仍是唯一权威；
 * 溯流通过 ./hub/store-port.js 的稳定包装取用，不直接 import 归藏内部文件。
 */

import {
  normalizeCwd as deriveNormalizeCwd, normalizeCwdPrefixes, buildCwdClause, trigrams,
} from './hinge/derive/normalize.js'
import { splitTerms, termHits, termFrequencies } from './hinge/derive/terms.js'
import { STOP_SINGLE, isStopSingle } from './hinge/derive/stopwords.js'
import { entryFacts } from './hinge/derive/entry.js'
import { splitDateTime, normalizeTimeZone } from './hinge/derive/text.js'
import { normalizeChannel } from './hinge/process/text.js'
import {
  DEFAULTS, RELEVANCE_TIERS, relevanceTierFor, relevanceForLibrary,
  ALL_FEATURES_ON, FEATURES_ALL_OFF, resolveConfig, resolvePaths,
  normalizeCwd as configNormalizeCwd, roomOfCwd, workspaceAllowlistForCwd,
  extractSeamSection, roomSourceOf, parseSeamConfig, isYmd, parseYmd, formatYmd,
  ymdOf, daysBetween, roomsFromConfig, normalizeRooms,
} from './config.js'
import { readLibraryMeta, aggregateLibraryStats, statePathFor } from './state.js'
import { readIndexMetaMap, readIndexedThrough, sourceSnapshot, watermarkDiffs } from './hinge/derive/watermark.js'
import { INDEX_FILE, INDEX_ALIAS } from './index-file.js'
import { INDEX_VERSION } from './hinge/derive/index-meta.js'
import { indexGate } from './hinge/derive/index-gate.js'
import { importanceReportLines } from './hinge/importance.js'
import { days, sessionInfo, knownHerSessions } from './hinge/serve/lite.js'
import { lastWrite, scan } from './hinge/serve/books.js'
import { structConclusion } from './hinge/serve/struct.js'
import {
  NOT_READY_BOOKS, UNREADABLE_BOOKS, clean, filePresent, booksDbPath, openBooksReadOnly,
} from './raw/books.js'
import { syncBooks } from './hinge/intake/books.js'
import { normalizeToday, normalizeNow, normalizeBookDate, normalizeDateRange } from './hinge/derive/books.js'
import { openReadOnly, vacuum } from './raw/db/db.js'
import {
  recordRecall, ensureVisitorId, latestFindSample, insertUsageSample,
  latestOpenFindSampleId, setUsageOpenRank, markPrevFindRetried,
} from './ledger.js'
import { scanCold, planGc, pruneCold, deleteEntries, tombstoneEntry, diagInfo } from './hinge/gc.js'
import { reassignSessionCwd, setEntryTags } from './hinge/index.js'
import { resolveWithinRoot, isWithinRootRealSync } from './path-guard.js'
import { logQueryIfEnabled } from './query-log-policy.js'
import { readSettingsFile, settingsPathFor, stripRetiredSettings } from './settings-read.js'

const freeze = (obj) => Object.freeze(obj)

/** 归藏端口：只读引用与函数集合；由启在装配最前注入给溯流（见 hub/store-port.js）。 */
export const HUB_STORE_PORT = freeze({
  rules: freeze({
    normalizeCwd: deriveNormalizeCwd, normalizeCwdPrefixes, buildCwdClause, trigrams,
    splitTerms, termHits, termFrequencies, STOP_SINGLE, isStopSingle, entryFacts,
    splitDateTime, normalizeTimeZone, normalizeChannel,
  }),
  config: freeze({
    DEFAULTS, RELEVANCE_TIERS, relevanceTierFor, relevanceForLibrary,
    ALL_FEATURES_ON, FEATURES_ALL_OFF, resolveConfig, resolvePaths,
    normalizeCwd: configNormalizeCwd, roomOfCwd, workspaceAllowlistForCwd,
    extractSeamSection, roomSourceOf, parseSeamConfig, isYmd, parseYmd, formatYmd,
    ymdOf, daysBetween, roomsFromConfig, normalizeRooms,
  }),
  state: freeze({ readLibraryMeta, aggregateLibraryStats, statePathFor }),
  watermark: freeze({ readIndexMetaMap, readIndexedThrough, sourceSnapshot, watermarkDiffs }),
  index: freeze({ INDEX_FILE, INDEX_ALIAS, INDEX_VERSION, indexGate }),
  diagnostics: freeze({ importanceReportLines }),
  serve: freeze({ days, sessionInfo, knownHerSessions, lastWrite, scan, structConclusion }),
  books: freeze({ NOT_READY_BOOKS, UNREADABLE_BOOKS, clean, filePresent, booksDbPath, openBooksReadOnly }),
  intakeBooks: freeze({ syncBooks }),
  bookDates: freeze({ normalizeToday, normalizeNow, normalizeBookDate, normalizeDateRange }),
  db: freeze({ openReadOnly, vacuum }),
  ledger: freeze({
    recordRecall, ensureVisitorId, latestFindSample, insertUsageSample,
    latestOpenFindSampleId, setUsageOpenRank, markPrevFindRetried,
  }),
  gc: freeze({ scanCold, planGc, pruneCold, deleteEntries, tombstoneEntry, diagInfo }),
  hinge: freeze({ reassignSessionCwd, setEntryTags }),
  pathGuard: freeze({ resolveWithinRoot, isWithinRootRealSync }),
  queryLog: freeze({ logQueryIfEnabled }),
  settings: freeze({ readSettingsFile, settingsPathFor, stripRetiredSettings }),
})
