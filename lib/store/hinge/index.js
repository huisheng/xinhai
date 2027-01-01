/**
 * store/hinge/index.js —— 户枢管线入口：按序串四段（进料 → 加工 → 派生 → 出货）。
 *
 * 规矩 3 / §五 / §六（阶段 4 户枢收口）：
 *   - 主链四段只由本文件按序串起：intake（进料）→ process（加工）→ derive（派生）→ serve（出货）；
 *     段与段不横向直调——跨段的整段编排（采集单份 / 批量导入 / 落库接线）只出现在这里；
 *     各段内部只复用上游纯函数（如加工用派生段的词法内核 / 派生写套件经这里注入）。
 *   - gc.js 是旁路（墓碑 / 冷存回收），不占主链段位，不在本文件的四段链上。
 *   - 写 frames / entries / ingest_batches 只在 process；写派生表只在 derive；
 *     本文件只做接线（注入派生写套件、组合 options），不自己拼 SQL。
 *   - 原文库唯一写者是户枢；本文件不判权（群私判定归 hub），不拼 hub 返回格式。
 *
 * 对外入口：
 *   - ingestSession / writeSession：加工 + 派生（同事务；派生写套件由本文件注入）；
 *   - collectOne / collectRun：进料 → 加工单份 / 批量采集编排（boot 只触发）；
 *   - importAll：离线存量一次性导入编排（本文件实现）；
 *   - syncBooks：手写本库收录（进料段 intake/books.js）；
 *   - planBatch / createBatchId / clusterKey / recluster / backfillTrigrams：管线入口与维护导出。
 */

import * as intake from './intake/index.js'
import * as process from './process/index.js'
import * as derive from './derive/index.js'
import * as serve from './serve/index.js'
import { ALL_FEATURES_ON } from '../config.js'
import { createWriter } from './derive/writer.js'
import { clusterKey, recluster, backfillTrigrams, backfillTrigramsAsync } from './derive/maintenance.js'
import { ingestSession as processIngest, createBatchId, recordCollectFailure } from './process/ingest.js'
import { unwrapBridge, stripSecretShell } from './process/text.js'
import { planBatch, matchOnlySessionFiles } from './intake/plan.js'
import { assertSessionNotErased, partitionErasureBlocked } from './intake/erasure-gate.js'
import { syncBooks } from './intake/books.js'
import { yieldToEventLoop, normalizeYieldEvery } from '../yield.js'
import { captureRawSource, RAW_CLEAN_RULE_VERSION } from '../raw-archive.js'

export { intake, process, derive, serve }
export { createBatchId, clusterKey, recluster, backfillTrigrams, backfillTrigramsAsync, planBatch, syncBooks }
export { reassignSessionCwd, setEntryTags } from './process/admin.js'

function clampInt(value, fallback, min, max) {
  const n = Number(value)
  if (!Number.isFinite(n)) return fallback
  return Math.max(min, Math.min(max, Math.trunc(n)))
}

/**
 * 加工 → 派生接线：给一个帧库连接建派生写套件并注入加工段入库主循环。
 * 兼容旧 `ingestSession(db, parsed, meta, options)` 签名。
 */
export function ingestSession(db, parsed, meta = {}, options = {}) {
  return processIngest(db, parsed, meta, { ...options, derive: createWriter(db) })
}

/**
 * 落库入口（fish 适配层）：把 bridge 剥壳 / 凭据清洗 / 昵称补号回调注入加工段，
 * 再经 ingestSession 接上派生写套件（加工 + 派生同一事务）。
 */
export function writeSession(db, parsed, meta = {}, features = ALL_FEATURES_ON, custom = {}, extra = {}) {
  const options = { features, custom, ...extra }
  // 凭据行无条件剔：不跟展示开关走，token 不该进库（正文列与倒排都会被扫）。
  options.redact = stripSecretShell
  // 桥接剥壳受 bridgeUnwrapEnabled 闸；关闭时原样保留正文与 speaker。
  if (features.bridgeUnwrapEnabled) options.unwrapBridge = unwrapBridge
  // R4-08：昵称 / 桥历史都只是线索，不再注入任何自动补号回调（身份号只认流水里显式的 userId）。
  return ingestSession(db, parsed, meta, options)
}

/**
 * 单份采集全链（进料 → 加工 → 派生）：原始留档 → 冷存隔离拷贝 → 解析副本 → 思考原文冷存 →
 * 落库（writeSession）。collectRun 走此编排；importAll 另行编排并保留更严的字节哈希校验。
 */
async function collectOne({
  db,
  file,
  paths,
  features = ALL_FEATURES_ON,
  custom = {},
  ownerSpeaker = '',
  channelMap = new Map(),
  captureRaw = captureRawSource,
  cleanVersion = RAW_CLEAN_RULE_VERSION,
  isSessionErasureBlocked: erasureChecker = null,
} = {}) {
  // R4-02：彻底清除的会话自动停采 —— 写任何层（raw / cold / reasoning / 库）之前先过清除账。
  assertSessionNotErased(paths?.root, file?.id, erasureChecker)
  // 原始留档层是正式底账：先保留整份源字节，失败则中止本份入库（不把未留档内容写成已采）。
  const rawArchive = captureRaw({ root: paths.root, sourcePath: file.file, sessionId: file.id, cleanVersion })
  if (!rawArchive || rawArchive.ok !== true) throw new Error('原始留档失败：' + String(rawArchive?.error ?? '未写入').slice(0, 100))
  const copy = await intake.copyToCold(file.file, paths.cold, file.id)
  // R-10：留档与冷存拷贝若读到不同字节，本次绝不入库。
  if (!copy?.sha256 || copy.sha256 !== rawArchive.record?.sha256) throw new Error('原始留档与冷存副本不一致（源文件可能正在变化），本份未入库')
  // 离线解析只在心海自己的副本上做，全程不回宿主取原文（副本隔离承诺）。
  const parsed = await process.ingestFile(copy.copy, { id: file.id, channelMap })
  // R4-08：不再把桥历史匹配回挂到 userId / mentionedUserIds（会被受众 / 归属判定当权威身份）。
  // R4-02：解析期间可能有人点了彻底清除 —— 写 reasoning / 落库前再查一次清除账。
  assertSessionNotErased(paths?.root, file?.id, erasureChecker)
  // reasoning 原文先落 cold 独立 jsonl，指针随条目落库；原文不进正文列与倒排。
  // thinkingColdEnabled 关：不落 cold jsonl，thinkingRef 留空。
  const thinkingRef = features.thinkingColdEnabled
    ? await process.writeThinkingCold(paths.cold, file.id, parsed)
    : null
  assertSessionNotErased(paths?.root, file?.id, erasureChecker)
  const res = writeSession(
    db,
    parsed,
    { thinkingRef, size: file.size },
    features,
    custom,
    // T-144：主人侧发言人标签（配空串就不落）。
    { ownerSpeaker },
  )
  return { copy, parsed, thinkingRef, res, rawArchive }
}

/**
 * 批量采集一轮（boot runCollect 的全链编排收到户枢入口）：
 * 枚举流水 → 范围外留痕 → 可选回挂桥历史 / 昵称反查 → 指纹去重 → 分批 → 逐份 collectOne。
 * 返回结构化结果；说明文字 / 自动清冷存 / WAL 回收 / 日志仍由 boot 负责（boot 只触发与报数）。
 *
 * 续跑：每一轮按当前已提交记录重新筛出未归档份，再取最前面的 batchSize 份（R-05），
 * 不再用上一轮的 done 当旧 offset。单轮显式跳过页由纯函数 planBatch 保留，采集入口不用它续跑。
 * @param {{db:object, paths:object, cfg:object, args?:{session?:string, refresh?:boolean, batchSize?:number}}} o
 */
export async function collectRun({ db, paths, cfg = {}, args = {}, yieldFn = yieldToEventLoop, yieldEvery = 1, captureRaw = captureRawSource, isSessionErasureBlocked: erasureChecker = null } = {}) {
  const feat = cfg.features ?? ALL_FEATURES_ON
  const onlySession = String(args.session ?? '').trim()
  const refresh = args.refresh === true || args.refresh === 'true'
  const batchSize = clampInt(args.batchSize, 5, 1, 50)
  const yieldEveryN = normalizeYieldEvery(yieldEvery, 1)
  const cleanVersion = String(cfg.cleanVersion || RAW_CLEAN_RULE_VERSION)

  let files
  let channels = null
  const skips = []
  try {
    // 采集边界：默认只采 fishRoot 目录树下的会话；cfg.collect.scope 给了前缀白名单则按它。
    const scopePrefixes = cfg.collect.scope.length ? cfg.collect.scope : [paths.fishRoot]
    const loadedChannels = await intake.loadChannelMaps({ fishFile: paths.channels, ownFile: paths.channelsXinhai })
    channels = loadedChannels
    files = await intake.listSessionFiles(paths.dshHome, { allowedCwdPrefixes: scopePrefixes, skips })
  } catch (error) {
    return { ok: false, error: `枚举流水失败：${String(error?.message ?? error).slice(0, 120)}`, channels }
  }
  // R4-02：已彻底清除的会话自动停采（新发言也不自动收录）。进 plan 前整份剔除，不写任何层。
  const allFiles = files
  const erased = partitionErasureBlocked(paths.root, files, erasureChecker)
  let erasureSkipped = erased.blocked.length
  files = erased.allowed
  // R4-07：用于区分「会话本来就不存在」与「会话在但已被 known 过滤」，避免 boot 误报没找到。
  const onlyMatchedBefore = onlySession ? matchOnlySessionFiles(allFiles, onlySession).length > 0 : false
  const channelMap = channels.map
  // 范围外 / cwd 读不出的会话落账，避免"静默不采"。
  const skipWritten = intake.recordCollectSkips(db, skips)

  // R4-08：桥历史 / 昵称只作线索，不再回挂 userId，也不再为无用的反查全量读桥历史。
  // （身份号只认流水里显式的 userId；回挂会错配发送者，且 mentionedUserIds 会被受众判定用上。）

  // 增量指纹：已 committed 会话记录最近批次的文件字节数；与当前文件 size 比对，变化才重采。
  // P1-4：统一走 defaultKnownIds，三处一个口径。
  const knownIds = intake.defaultKnownIds(db)
  // R-05：每轮都取当前未提交清单的前 batchSize 份；提交后清单会缩短，旧 done 不能当偏移。
  const plan = planBatch(files, knownIds, { onlySession, refresh, offset: 0, batchSize })
  const { total, slice, done, remaining } = plan
  // R4-07：onlySession 也走 known / failed 冷却。会话确实存在但本轮 slice 为空 = 已经归档 / 冷却中，
  // 不是「没找到」——收掉 onlySession 让 boot 不误报，走正常 0 份汇总。
  const onlySessionSettled = Boolean(onlySession) && slice.length === 0 && onlyMatchedBefore

  const totals = EMPTY_TOTALS()
  const errors = []
  let okCount = 0
  const ownerSpeaker = cfg.collect?.ownerSpeaker ?? ''
  let sinceYield = 0
  for (const f of slice) {
    const attemptAt = Date.now()
    try {
      const { parsed, res } = await collectOne({
        db,
        file: f,
        paths,
        features: feat,
        custom: cfg.custom ?? {},
        ownerSpeaker,
        channelMap,
        captureRaw,
        cleanVersion,
        isSessionErasureBlocked: erasureChecker,
      })
      okCount++
      totals.frames += res.frames
      totals.entries += res.entries
      totals.updated += res.updated ?? 0
      totals.thinkingShell += res.thinkingShell ?? 0
      totals.terms += res.terms
      totals.entities += res.entities ?? 0
      totals.skipped += res.skipped
      totals.injections += parsed.stats.injections
      totals.badLines += parsed.stats.badLines
      // P1-2（0.6.0 审计）：段 B 索引写失败不抛（原文已在主事务 committed）；汇总必须记上，不能在报告里消失。
      if (res.indexed === false) {
        totals.indexFailed += 1
        if (!totals.indexError && res.indexError) totals.indexError = String(res.indexError).slice(0, 120)
      } else {
        totals.indexed += 1
      }
    } catch (error) {
      if (error?.code === 'SESSION_ERASED') {
        // 枚举之后才被清除：本轮起停采，不记失败 / 不写冷却（清除账本身就是闸门）。
        erasureSkipped += 1
      } else {
        errors.push(`${f.id}: ${String(error?.message ?? error).slice(0, 100)}`)
        // R4-07：进 ingestSession 之前就失败（留档 / 拷贝 / 解析抛错）也要有冷却记录，
        // 否则头部坏会话每轮重试、永远挡住后面的会话。
        recordCollectFailure(db, f.id, { size: f.size, reason: String(error?.message ?? error), since: attemptAt })
      }
    }
    // T-54：长回填 / 补采按批次主动让出事件循环（默认每份让一次）。
    sinceYield++
    if (sinceYield >= yieldEveryN) {
      sinceYield = 0
      await yieldFn()
    }
  }

  return {
    ok: true,
    files,
    skips,
    skipWritten,
    channels,
    knownIds,
    plan: { total, slice, done, remaining },
    totals,
    batchSize,
    okCount,
    errors,
    onlySession: onlySessionSettled ? '' : onlySession,
    onlySessionSettled,
    erasureSkipped,
  }
}

const EMPTY_TOTALS = () => ({
  frames: 0,
  entries: 0,
  updated: 0,
  thinkingShell: 0,
  terms: 0,
  entities: 0,
  skipped: 0,
  injections: 0,
  badLines: 0,
  indexed: 0,
  indexFailed: 0,
})

/**
 * 离线存量一次性导入编排（方案 A）。
 *
 * 边界：不进宿主工具面、不挂自动钩子；主人在本机命令行直调，用于重建库 / 大批历史补录。
 * 复用采集链路的冷存隔离、离线解析、落库与幂等去重；不绕批次写隔离、不自动删旧条目。
 * 依赖全部可注入，便于单测用假文件列表 / 假落库替代真实磁盘。
 *
 * @param {object} o
 * @param {object} o.paths resolvePaths 产出（dshHome / cold）
 * @param {import('node:sqlite').DatabaseSync} o.db
 * @param {object} o.features 功能开关（必传非空对象；缺省由入口解析）
 * @param {number} [o.batchSize] 每批份数（1~50），默认 10
 * @param {boolean} [o.refresh] 强制重扫已归档会话
 * @param {string} [o.onlySession] 只补指定会话
 * @param {Map<string,number>|Set<string>} [o.knownIds] 注入已归档指纹（Map 按 size 比对；Set 为旧口径整份跳过；测试用，缺省从库内查）
 * @param {Function} [o.listFiles] 注入枚举函数
 * @param {Function} [o.copyFile] 注入冷存拷贝函数
 * @param {Function} [o.ingest] 注入解析函数
 * @param {Function} [o.writeThinking] 注入思考冷存函数
 * @param {Function} [o.write] 注入落库函数
 * @param {Function} [o.log] 进度回调 (level, message)
 * @param {Function} [o.yieldFn] 事件循环让出函数（默认 setImmediate；测试可注入）
 * @param {number} [o.yieldEvery] 每处理几份让出一次（默认 1）
 * @param {Function} [o.isSessionErasureBlocked] 清除账检查器（root, sessionId）=> boolean；未注入时有 root/sid 一律拦截
 */
export async function importAll(o = {}) {
  const paths = o.paths
  const erasureChecker = o.isSessionErasureBlocked ?? null
  const db = o.db
  const features = o.features ?? {}
  const custom = o.custom ?? {}
  const batchSize = clampInt(o.batchSize, 10, 1, 50)
  const refresh = o.refresh === true || o.refresh === 'true'
  const onlySession = String(o.onlySession ?? '').trim()
  const listFiles = o.listFiles ?? intake.listSessionFiles
  const copyFile = o.copyFile ?? intake.copyToCold
  const ingest = o.ingest ?? process.ingestFile
  const writeThinking = o.writeThinking ?? process.writeThinkingCold
  const write = o.write ?? writeSession
  const log = o.log ?? (() => {})
  const yieldFn = o.yieldFn ?? yieldToEventLoop
  const yieldEvery = normalizeYieldEvery(o.yieldEvery, 1)
  // R-09：离线导入与自动采集同走原始留档；捕获失败即中止该份，不写库。
  const captureRaw = o.captureRaw ?? captureRawSource
  const cleanVersion = String(o.cleanVersion || RAW_CLEAN_RULE_VERSION)
  // 主人侧标识（T-144）：与自动采集同源，缺省空串＝不落标签（与旧口径一致）。
  const ownerSpeaker = String(o.ownerSpeaker ?? '').trim()

  const scopePrefixes = o.scopePrefixes ?? [paths.fishRoot]
  // S4-4：fish channels.json 只读、只认带 key 行；心海自持映射（channelsXinhai）覆盖同一会话。
  // 缺文件不算错；坏 JSON / 读失败在 loadChannelMaps 内收进 errors，这里沿用空/部分映射不阻断。
  const channelMap = o.channelMap
    ?? (await intake.loadChannelMaps({ fishFile: paths.channels, ownFile: paths.channelsXinhai })).map
  // R4-08：桥历史 / 昵称只作线索，不再回挂 userId；不再为无用的反查全量读桥历史。

  let files
  const skips = []
  try {
    files = await listFiles(paths.dshHome, { allowedCwdPrefixes: scopePrefixes, skips })
  } catch (error) {
    return {
      ok: false,
      note: `枚举流水失败：${String(error?.message ?? error).slice(0, 120)}`,
      enumerated: 0,
      total: 0,
      imported: 0,
      failed: 0,
      batches: 0,
      errors: [],
      totals: EMPTY_TOTALS(),
    }
  }
  // R4-02：已彻底清除的会话不导入（含重建 / 补录）——写任何层之前整份剔除。
  const enumerated = files.length
  const erased = partitionErasureBlocked(paths.root, files, erasureChecker)
  let erasureSkipped = erased.blocked.length
  files = erased.allowed
  // 范围外会话落账：离线导入同样留痕，避免"整批没进来"没有痕迹。
  const skipWritten = db ? intake.recordCollectSkips(db, skips) : 0

  const knownIds = o.knownIds ?? (db ? intake.knownSessionSizes(db) : new Map())
  const totals = EMPTY_TOTALS()
  const errors = []
  let imported = 0
  let failed = 0
  let batches = 0
  let offset = 0
  let total = 0
  let sinceYield = 0

  for (;;) {
    const plan = planBatch(files, knownIds, { onlySession, refresh, offset, batchSize })
    total = plan.total
    if (plan.slice.length === 0) break
    batches++
    log('info', `第 ${batches} 批：${plan.slice.length} 份（${plan.done}/${total}）`)

    for (const f of plan.slice) {
      const attemptAt = Date.now()
      try {
        // R4-02：清除账闸门（枚举后仍可能有人提交清除）——命中就零写。
        assertSessionNotErased(paths.root, f.id, erasureChecker)
        const rawArchive = captureRaw({ root: paths.root, sourcePath: f.file, sessionId: f.id, cleanVersion })
        if (!rawArchive || rawArchive.ok !== true) throw new Error('原始留档失败：' + String(rawArchive?.error ?? '未写入').slice(0, 100))
        const copy = await copyFile(f.file, paths.cold, f.id)
        // R-10 / R4-09：不论 copyFile 是否注入，都必须拿真实哈希逐字节对齐留档；
        // 注入的假拷贝（无哈希 / 空哈希）一律不算已校验（原先有 o.copyFile 就绕过的旁路已去掉）。
        if (!rawArchive.record?.sha256) throw new Error('原始留档缺少可核验哈希，本份未入库')
        if (!copy?.sha256) throw new Error('冷存副本缺少可核验哈希，本份未入库')
        if (copy.sha256 !== rawArchive.record.sha256) throw new Error('原始留档与冷存副本不一致（源文件可能正在变化），本份未入库')
        const parsed = await ingest(copy.copy, { id: f.id, channelMap })
        // R4-02：写 reasoning / 落库前再查清除账。
        assertSessionNotErased(paths.root, f.id, erasureChecker)
        const thinkingRef = features.thinkingColdEnabled
          ? await writeThinking(paths.cold, f.id, parsed)
          : null
        assertSessionNotErased(paths.root, f.id, erasureChecker)
        // P1-3：ownerSpeaker 必须跟自动采集同源传下去。原来这里没传，重导 / admin collect /
        // rebuild-from-cold / t125-verify 这几条路径都会把 T-144 的「主人」标签写回空。
        // writeSession(db, parsed, meta, features, custom, extra) 只从第 6 参 extra 读
        // options.ownerSpeaker（加工段 ingest 读 options），所以不能塞进第 3 参 meta。
        const res = write(
          db,
          parsed,
          { thinkingRef, size: f.size },
          features,
          custom,
          { ownerSpeaker },
        )
        imported++
        totals.frames += res.frames ?? 0
        totals.entries += res.entries ?? 0
        totals.updated += res.updated ?? 0
        totals.thinkingShell += res.thinkingShell ?? 0
        totals.terms += res.terms ?? 0
        totals.entities += res.entities ?? 0
        totals.skipped += res.skipped ?? 0
        totals.injections += parsed.stats?.injections ?? 0
        totals.badLines += parsed.stats?.badLines ?? 0
        if (res.indexed === false) {
          totals.indexFailed += 1
          if (!totals.indexError && res.indexError) totals.indexError = String(res.indexError).slice(0, 120)
        } else {
          totals.indexed += 1
        }
      } catch (error) {
        if (error?.code === 'SESSION_ERASED') {
          // 枚举之后才被清除：停采，不记失败 / 不写冷却（清除账本身就是闸门）。
          erasureSkipped += 1
        } else {
          failed++
          errors.push(`${f.id}: ${String(error?.message ?? error).slice(0, 100)}`)
          // R4-07：留档 / 拷贝 / 解析在 ingestSession 前就失败，也要可重试的冷却记录。
          recordCollectFailure(db, f.id, { size: f.size, reason: String(error?.message ?? error), since: attemptAt })
        }
      }
      // T-54：大批量导入 / 冷存补录逐份让出，避免长期占住事件循环。
      sinceYield++
      if (sinceYield >= yieldEvery) {
        sinceYield = 0
        await yieldFn()
      }
    }

    offset = plan.done
    if (plan.remaining === 0) break
  }

  return { ok: true, enumerated, total, imported, failed, batches, errors, totals, skippedScope: skips, skippedScopeRows: skipWritten, erasureSkipped }
}
