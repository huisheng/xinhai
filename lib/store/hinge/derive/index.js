/**
 * derive/index.js —— 派生段入口：词项 / 三字组 / 实体 / 块笔记 / 落笔日期判定 / 索引元信息。
 *
 * 边界（§五）：派生不出货、不读原文库正文（只写派生表与索引元信息，落库调用方给连接）；
 * 落笔日期解析是纯判定，出货结论由 serve 段给；派生写套件由 hinge/index.js 注入加工段。
 */

export {
  normalizeText,
  splitSpeaker,
  firstSentence,
  lengthBucket,
  trigrams,
  isTrivial,
  normalizeCwd,
  normalizeCwdPrefixes,
  buildCwdClause,
  stripThinkTags,
} from './normalize.js'
export { STOP_SINGLE, isStopSingle } from './stopwords.js'
export { splitTerms, termFrequencies, topTerms } from './terms.js'
export { extractEntities, isBadPerson } from './entities.js'
export {
  splitDateTime,
  toEpochMs,
  normalizeTimeZone,
  contentText,
  hashText,
  looksLikeSecret,
} from './text.js'
export { entryFacts } from './entry.js'
export { createWriter } from './writer.js'
export { clusterKey, recluster, backfillTrigrams, backfillTrigramsAsync } from './maintenance.js'
export { upsertBlockNotes } from './block-notes.js'
export {
  migrateTermEntryToRowid,
  migrateIndexToFile,
  INDEX_VERSION,
  INDEX_META_DEFAULTS,
  ensureIndexMeta,
  stampIndexBuilt,
} from './index-meta.js'
export { indexGate, indexRulesOf, readSourceGuard } from './index-gate.js'
export { applyIndexOps, rebuildIndex, healIndexIfNeeded } from './index-sync.js'
export {
  SOURCE_REV_KEY,
  INDEXED_THROUGH_KEY,
  INDEXED_THROUGH_ALIAS_KEY,
  readIndexMetaMap,
  readSourceRev,
  bumpSourceRev,
  sourceSnapshot,
  readIndexedThrough,
  watermarkDiffs,
  writeIndexWatermark,
} from './watermark.js'
export {
  parseHeadingDates,
  latestMonthDay,
  normalizeToday,
  normalizeNow,
  dateFromFileName,
  bookDate,
  normalizeBookDate,
  normalizeDateRange,
} from './books.js'
