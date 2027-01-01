import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync as readPortTestFile } from 'node:fs'
import { ensureVisitorId as canonicalEnsureVisitorId, latestFindSample as canonicalLatestFindSample, insertUsageSample as canonicalInsertUsageSample, latestOpenFindSampleId as canonicalLatestOpenFindSampleId, setUsageOpenRank as canonicalSetUsageOpenRank, markPrevFindRetried as canonicalMarkPrevFindRetried, recordRecall as canonicalRecordRecall } from '../lib/store/ledger.js'
import { tombstoneEntry as canonicalTombstoneEntry } from '../lib/store/hinge/gc.js'
import { vacuum as canonicalVacuum, openReadOnly as canonicalOpenReadOnly } from '../lib/store/raw/db/db.js'
import { syncBooks as canonicalSyncBooks } from '../lib/store/hinge/intake/books.js'
import { normalizeBookDate as canonicalNormalizeBookDate, normalizeDateRange as canonicalNormalizeDateRange, normalizeNow as canonicalNormalizeNow } from '../lib/store/hinge/derive/books.js'
import { reassignSessionCwd as canonicalReassignSessionCwd, setEntryTags as canonicalSetEntryTags } from '../lib/store/hinge/index.js'
import {
  configureHubStorePort, getStorePort, isStorePortConfigured,
  normalizeCwd, normalizeCwdPrefixes, buildCwdClause, trigrams, splitTerms, termHits,
  termFrequencies, isStopSingle, splitDateTime, normalizeTimeZone, entryFacts, normalizeChannel,
} from '../lib/hub/store-port.js'
import { HUB_STORE_PORT } from '../lib/store/index.js'
import {
  normalizeCwd as canonicalNormalizeCwd, normalizeCwdPrefixes as canonicalNormalizeCwdPrefixes,
  buildCwdClause as canonicalBuildCwdClause, trigrams as canonicalTrigrams,
} from '../lib/store/hinge/derive/normalize.js'
import {
  splitTerms as canonicalSplitTerms, termHits as canonicalTermHits, termFrequencies as canonicalTermFrequencies,
} from '../lib/store/hinge/derive/terms.js'
import { STOP_SINGLE as canonicalStopSingle, isStopSingle as canonicalIsStopSingle } from '../lib/store/hinge/derive/stopwords.js'
import { entryFacts as canonicalEntryFacts } from '../lib/store/hinge/derive/entry.js'
import { splitDateTime as canonicalSplitDateTime, normalizeTimeZone as canonicalNormalizeTimeZone } from '../lib/store/hinge/derive/text.js'
import { normalizeChannel as canonicalNormalizeChannel } from '../lib/store/hinge/process/text.js'
import { trigrams as queryTrigrams } from '../lib/hub/text/query.js'
import { dateBoundToMs } from '../lib/hub/filters.js'
import {
  relevanceForLibrary, relevanceTierFor, roomOfCwd, workspaceAllowlistForCwd,
  roomSourceOf, configNormalizeCwd, isYmd, ymdOf,
} from '../lib/hub/store-port.js'
import {
  DEFAULTS as canonicalDEFAULTS, ALL_FEATURES_ON as canonicalALL_FEATURES_ON,
  relevanceForLibrary as canonicalRelevanceForLibrary, relevanceTierFor as canonicalRelevanceTierFor,
  roomOfCwd as canonicalRoomOfCwd, workspaceAllowlistForCwd as canonicalWorkspaceAllowlistForCwd,
  roomSourceOf as canonicalRoomSourceOf, normalizeCwd as canonicalConfigNormalizeCwd,
  isYmd as canonicalIsYmd, ymdOf as canonicalYmdOf,
} from '../lib/store/config.js'
import { statePathFor as canonicalStatePathFor } from '../lib/store/state.js'
import { importanceReportLines as canonicalImportanceReportLines } from '../lib/store/hinge/importance.js'
import { booksDbPath as canonicalBooksDbPath, clean as canonicalBookClean } from '../lib/store/raw/books.js'
import { resolveWithinRoot as canonicalResolveWithinRoot, isWithinRootRealSync as canonicalIsWithinRootRealSync } from '../lib/store/path-guard.js'
import {
  statePathFor, importanceReportLines, booksDbPath, bookClean, resolveWithinRoot, isWithinRootRealSync,
} from '../lib/hub/store-port.js'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

test('未配置端口时明确报错，不静默回退；非法端口被拒', () => {
  assert.equal(isStorePortConfigured(), false)
  assert.throws(() => getStorePort(), /未配置/)
  assert.throws(() => normalizeCwd('C:/x'), /未配置/)
  assert.throws(() => configureHubStorePort(null), /不成立/)
  assert.throws(() => configureHubStorePort('port'), /不成立/)
  assert.equal(isStorePortConfigured(), false)
})

test('端口装配：同对象幂等，完整新端口可替换（热重载重绑），缺分组拒绝；对象冻结', () => {
  const first = configureHubStorePort(HUB_STORE_PORT)
  assert.equal(first, HUB_STORE_PORT)
  assert.equal(configureHubStorePort(HUB_STORE_PORT), HUB_STORE_PORT)
  assert.throws(() => configureHubStorePort(Object.freeze({ rules: HUB_STORE_PORT.rules })), /不成立/)
  assert.equal(getStorePort(), HUB_STORE_PORT)
  assert.equal(isStorePortConfigured(), true)
  assert.equal(getStorePort().rules.STOP_SINGLE, canonicalStopSingle, '停用单字表同一对象，不复制')
  assert.throws(() => { HUB_STORE_PORT.rules = null }, TypeError)
  const replacement = Object.freeze({
    ...HUB_STORE_PORT,
    rules: Object.freeze({ ...HUB_STORE_PORT.rules, normalizeCwd: () => 'replacement-normalize' }),
  })
  assert.equal(configureHubStorePort(replacement), replacement)
  assert.equal(getStorePort(), replacement)
  assert.equal(normalizeCwd('C:/x'), 'replacement-normalize')
  assert.equal(configureHubStorePort(HUB_STORE_PORT), HUB_STORE_PORT)
  assert.equal(getStorePort(), HUB_STORE_PORT)
})

test('纯规则包装委托归藏唯一实现；顶层导入的包装不提前读端口', () => {
  const cwd = 'C:\\Users\\Test\\Room\\'
  assert.equal(normalizeCwd(cwd), canonicalNormalizeCwd(cwd))
  assert.deepEqual(normalizeCwdPrefixes([cwd, 'C:/x', '', cwd]), canonicalNormalizeCwdPrefixes([cwd, 'C:/x', '', cwd]))
  assert.deepEqual(buildCwdClause(cwd, ['C:/x']), canonicalBuildCwdClause(cwd, ['C:/x']))
  assert.deepEqual(trigrams('星图环带'), canonicalTrigrams('星图环带'))
  assert.deepEqual(queryTrigrams('星图环带'), canonicalTrigrams('星图环带'))
  assert.deepEqual(splitTerms('星图环带 abc'), canonicalSplitTerms('星图环带 abc'))
  assert.deepEqual(termHits('星图环带', new Set(['星图', '环带'])), canonicalTermHits('星图环带', new Set(['星图', '环带'])))
  assert.deepEqual(termFrequencies('星图环带 环带'), canonicalTermFrequencies('星图环带 环带'))
  assert.equal(isStopSingle('我'), canonicalIsStopSingle('我'))
  assert.equal(isStopSingle('星'), canonicalIsStopSingle('星'))
  assert.deepEqual(splitDateTime(1733452800000, 'Asia/Shanghai'), canonicalSplitDateTime(1733452800000, 'Asia/Shanghai'))
  assert.equal(normalizeTimeZone('Invalid/Zone'), canonicalNormalizeTimeZone('Invalid/Zone'))
  assert.deepEqual(entryFacts('星图环带分内外两层', '阿澄'), canonicalEntryFacts('星图环带分内外两层', '阿澄'))
  assert.equal(normalizeChannel(' qqb-g-42 '), canonicalNormalizeChannel(' qqb-g-42 '))
  assert.equal(dateBoundToMs('2026-01-02', 'to', 'UTC').value, Date.UTC(2026, 0, 2, 23, 59, 59, 999))
})

test('配置与度包装委托归藏；默认对象同源，度按库规模计算', () => {
  const port = getStorePort().config
  assert.equal(port.DEFAULTS, canonicalDEFAULTS)
  assert.equal(port.ALL_FEATURES_ON, canonicalALL_FEATURES_ON)
  assert.equal(relevanceTierFor(10), canonicalRelevanceTierFor(10))
  assert.equal(relevanceTierFor(10000), canonicalRelevanceTierFor(10000))
  assert.deepEqual(relevanceForLibrary(port.DEFAULTS.relevance, 25), canonicalRelevanceForLibrary(canonicalDEFAULTS.relevance, 25))
  const rooms = [{ name: '书房', cwd: 'C:/Books' }]
  assert.equal(roomOfCwd('C:/Books/a', rooms)?.name, '书房')
  assert.deepEqual(roomOfCwd('C:/Books/a', rooms), canonicalRoomOfCwd('C:/Books/a', rooms))
  assert.deepEqual(workspaceAllowlistForCwd('C:/Books/a', rooms, ['C:/Other']), canonicalWorkspaceAllowlistForCwd('C:/Books/a', rooms, ['C:/Other']))
  assert.deepEqual(workspaceAllowlistForCwd('C:/Elsewhere/a', rooms, ['C:/Other']), canonicalWorkspaceAllowlistForCwd('C:/Elsewhere/a', rooms, ['C:/Other']))
  assert.deepEqual(roomSourceOf({ rooms }), canonicalRoomSourceOf({ rooms }))
  assert.equal(configNormalizeCwd(' C:\A\B\ '), canonicalConfigNormalizeCwd(' C:\A\B\ '))
  assert.equal(isYmd('2026-02-28'), canonicalIsYmd('2026-02-28'))
  assert.equal(isYmd('2026-02-30'), canonicalIsYmd('2026-02-30'))
  const instant = new Date(Date.UTC(2026, 1, 28, 16, 0, 0))
  assert.equal(ymdOf(instant, 'Asia/Shanghai'), canonicalYmdOf(instant, 'Asia/Shanghai'))
})

test('只读有状态能力包装委托归藏；索引与状态文件仍走原实现', () => {
  const root = mkdtempSync(join(tmpdir(), 'xh-port-b3-'))
  try {
    const paths = { root, fishRoot: root, dshHome: root, booksDb: join(root, 'seam-texts.db') }
    assert.equal(statePathFor(paths), canonicalStatePathFor(paths))
    assert.equal(booksDbPath({ root }), canonicalBooksDbPath({ root }))
    assert.equal(bookClean(' 手写本.md '), canonicalBookClean(' 手写本.md '))
    assert.deepEqual(importanceReportLines(null), canonicalImportanceReportLines(null))
    assert.equal(resolveWithinRoot(root, 'a.txt'), canonicalResolveWithinRoot(root, 'a.txt'))
    const file = resolveWithinRoot(root, 'a.txt')
    writeFileSync(file, 'ok')
    assert.equal(isWithinRootRealSync(root, file), canonicalIsWithinRootRealSync(root, file))
    assert.equal(isWithinRootRealSync(root, file), true)
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('写库与编排能力只经端口；块注记写口不再从 hub 转出', () => {
  const port = HUB_STORE_PORT
  assert.equal(port.ledger.recordRecall, canonicalRecordRecall)
  assert.equal(port.ledger.ensureVisitorId, canonicalEnsureVisitorId)
  assert.equal(port.ledger.latestFindSample, canonicalLatestFindSample)
  assert.equal(port.ledger.insertUsageSample, canonicalInsertUsageSample)
  assert.equal(port.ledger.latestOpenFindSampleId, canonicalLatestOpenFindSampleId)
  assert.equal(port.ledger.setUsageOpenRank, canonicalSetUsageOpenRank)
  assert.equal(port.ledger.markPrevFindRetried, canonicalMarkPrevFindRetried)
  assert.equal(port.db.openReadOnly, canonicalOpenReadOnly)
  assert.equal(port.db.vacuum, canonicalVacuum)
  assert.equal(port.gc.tombstoneEntry, canonicalTombstoneEntry)
  assert.equal(port.hinge.reassignSessionCwd, canonicalReassignSessionCwd)
  assert.equal(port.hinge.setEntryTags, canonicalSetEntryTags)
  assert.equal(port.intakeBooks.syncBooks, canonicalSyncBooks)
  assert.equal(port.bookDates.normalizeBookDate, canonicalNormalizeBookDate)
  assert.equal(port.bookDates.normalizeDateRange, canonicalNormalizeDateRange)
  assert.equal(port.bookDates.normalizeNow, canonicalNormalizeNow)
  const hubPort = readPortTestFile(new URL('../lib/hub/store-port.js', import.meta.url), 'utf8')
  assert.doesNotMatch(hubPort, /from ['"][^'"]*store\//)
  for (const fn of ['recordRecall', 'vacuum', 'tombstoneEntry', 'reassignSessionCwd', 'syncBooks', 'normalizeBookDate']) {
    assert.match(hubPort, new RegExp('getStorePort\\(\\)\\.' + '[a-zA-Z]+\\.' + fn), '写库包装委托归藏 ' + fn)
  }
  const blocknote = readPortTestFile(new URL('../lib/hub/scan/blocknote.js', import.meta.url), 'utf8')
  assert.doesNotMatch(blocknote, /putBlockNotes/)
  assert.doesNotMatch(blocknote, /export\s+\{[^}]*upsertBlockNotes/)
  assert.match(blocknote, /本模块只读，不再转出写口/)
})
