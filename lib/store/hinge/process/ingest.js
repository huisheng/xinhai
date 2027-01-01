/**
 * process/ingest.js —— 加工段·入库主循环（清洗 / 帧解析落库 / 正文条目 / 批次写隔离）。
 *
 * 职责（§七 搬家表）：原 fish/ingest 写库段 + raw/db/writer.js 收进户枢加工段：
 *   - 清洗：误凭证（调用方注入 redact）、桥接剥壳（注入 unwrapBridge）、剔思考入口（空正文思考壳留元信息）、
 *     昵称反查补号、主人侧发言人标签、正文归一（normalizeText）、琐碎句过滤（isTrivial）；
 *   - 贴随行事实标签：risk（source / attribution）、groupEnvelope、msgId 归并、channel 留痕、seq 归并、墓碑；
 *   - 入库：frames / entries / ingest_batches 写语句只在本文件；派生量（词项 / 三字组 / 实体 / 侧车）
 *     由派生段写套件（options.derive，由 hinge/index.js 经 derive/writer.js 注入）落库——加工不入派生 SQL。
 *   - 增量跳过（T-125）：老行快照一次点查带齐判定，未变的不自伤重写。
 *   - 写隔离（O-16）：先开 pending 批次，事务内写帧 / 条目；完整性校验通过才标 committed，
 *     半成品 / 失败批次不进检索候选。幂等由 entries UNIQUE(sessionId, seq, textHash) 兜底。
 */

import { createHash } from 'node:crypto'
import {
  normalizeText,
  firstSentence,
  lengthBucket,
  isTrivial,
  normalizeCwd,
} from '../derive/normalize.js'
import { entryFacts } from '../derive/entry.js'
import { clusterKey } from '../derive/maintenance.js'
import { bumpSourceRev } from '../derive/watermark.js'
import { healIndexIfNeeded, applyIndexOps } from '../derive/index-sync.js'
import { indexGate } from '../derive/index-gate.js'
import { refreshLibraryMeta } from '../../state.js'
import { ALL_FEATURES_ON } from '../../config.js'

const sha1 = (s) => createHash('sha1').update(String(s)).digest('hex').slice(0, 16)

export function createBatchId(sessionId, now = Date.now()) {
  return `b_${sessionId}_${now}`
}

/** R4-07：单会话最多保留的 failed 批次行数（只修剪 failed，committed 等其它状态不动）。 */
export const MAX_FAILED_BATCHES_PER_SESSION = 5

/**
 * R4-07：失败批次按会话有界。保留该会话最新 keep 条 failed，其余删除。
 * 只用既有 ingest_batches 表，不改 schema；返回删掉的行数（db 不可用 / 失败时 0）。
 */
function pruneFailedBatches(db, sessionId, keep = MAX_FAILED_BATCHES_PER_SESSION) {
  const sid = String(sessionId ?? '').trim()
  if (!sid || !db || typeof db.prepare !== 'function') return 0
  const limit = Math.max(1, Math.trunc(Number(keep)) || MAX_FAILED_BATCHES_PER_SESSION)
  try {
    const res = db.prepare(
      `DELETE FROM ingest_batches
        WHERE sessionId = ? AND status = 'failed'
          AND batchId NOT IN (
            SELECT batchId FROM ingest_batches
             WHERE sessionId = ? AND status = 'failed'
             ORDER BY updatedAt DESC, createdAt DESC, rowid DESC
             LIMIT ?
          )`,
    ).run(sid, sid, limit)
    return Number(res?.changes ?? 0) || 0
  } catch {
    return 0
  }
}

/**
 * R4-07：采集还没有走到 ingestSession 就失败（原始留档 / 冷存拷贝 / 解析抛错）时，
 * 也要留一条可冷却的 failed 批次记录 —— 复用既有 ingest_batches 表，不新增表 / 不改 schema。
 * since 为本次尝试开始时刻：若 ingestSession 的 catch 已在同一窗口写过 failed 行，就不重复插。
 * 记录带本次文件 size，defaultKnownIds 据此在冷却期内把该会话当作「已采」跳过；
 * 冷却过期（或应保留的终态）之后自然放行重试。返回 true=本次新写入了一条。
 */
export function recordCollectFailure(db, sessionId, { size = 0, reason = '', now = Date.now(), since = 0 } = {}) {
  const sid = String(sessionId ?? '').trim()
  if (!sid || !db || typeof db.prepare !== 'function') return false
  try {
    if (Number(since) > 0) {
      const already = db.prepare(
        `SELECT 1 AS x FROM ingest_batches
          WHERE sessionId = ? AND status = 'failed' AND updatedAt >= ? LIMIT 1`,
      ).get(sid, Number(since))
      if (already) return false
    }
    const stamp = Number(now) || Date.now()
    let batchId = ''
    for (let n = 0; n < 50; n += 1) {
      const candidate = `b_${sid}_${stamp}_cf${n ? '_' + n : ''}`
      if (!db.prepare('SELECT 1 AS x FROM ingest_batches WHERE batchId = ?').get(candidate)) {
        batchId = candidate
        break
      }
    }
    if (!batchId) batchId = `b_${sid}_${stamp}_cf_${Math.random().toString(36).slice(2, 8)}`
    const msg = String(reason ?? '').trim().slice(0, 180) || '未知错误'
    db.prepare(
      `INSERT OR REPLACE INTO ingest_batches
        (batchId, sessionId, compactionId, seqRange, status, reason, size, lineCount, createdAt, updatedAt)
       VALUES (?,?,?,?,?,?,?,?,?,?)`,
    ).run(batchId, sid, null, null, 'failed', ('采集失败：' + msg).slice(0, 200), Math.max(0, Number(size) || 0), 0, stamp, stamp)
    pruneFailedBatches(db, sid)
    return true
  } catch {
    return false
  }
}

const FRAME_COLS = [
  'frameId', 'sessionId', 'seq', 'ts', 'date', 'time', 'cwd', 'scene', 'title',
  'firstSentence', 'topic', 'messageCount', 'clusterId', 'lengthBucket', 'partial',
  'hash', 'toolRefs', 'injections', 'batchId', 'createdAt',
  // T-152：会话世界渠道（`qq-group:<号>` / `qq-private:<号>`；NULL/空=判不出，读侧退 scene）。
  'channel',
]

const ENTRY_COLS = [
  'entryId', 'frameId', 'sessionId', 'seq', 'role', 'speaker', 'userId', 'identity', 'sourceKind',
  'text', 'textNorm', 'tags', 'topic', 'date', 'ts', 'chars', 'clusterId',
  'hasThinking', 'thinkingChars', 'thinkingTs', 'thinkingRef', 'toolRefs', 'injections',
  'mentionedUserIds', 'quotedUserIds', 'tombstone',
  'textHash', 'createdAt', 'msgId',
  // T-152：条目级渠道（这一条从哪个房间来；NULL/空=无证据，读侧兜底）。
  'channel',
]

const placeholders = (n) => Array(n).fill('?').join(',')

/**
 * 把解析结果落进帧库。中立条目模型：parsed = { session, frames, stats }，
 * frame.entries 为中立条目（role / speaker / identity / text / thinking / toolRefs …），
 * 由各宿主翻译器产出。
 * @param {import('node:sqlite').DatabaseSync} db
 * @param {{session:object, frames:object[], stats:object}} parsed
 * @param {{batchId?:string, compactionId?:string, seqRange?:string}} [meta]
 * @param {{features?:object, custom?:{stopSingle?:string[]}, derive?:object,
 *   unwrapBridge?:(text:string)=>{speaker:string, body:string},
 *   redact?:(text:string)=>string,
 *   ownerSpeaker?:string, skipUnchanged?:boolean}} [options]
 *   derive：派生段写套件（derive/writer.js 的 createWriter(db)），由 hinge/index.js 注入。
 *   unwrapBridge：宿主可注入桥接信封剥壳；默认原样保留正文与 speaker。
 *   R4-08：nicknameIdResolver 死接法已撤 —— 昵称 / 桥历史只作线索，不自动写 userId。
 */
export function ingestSession(db, parsed, meta = {}, options = {}) {
  const { session, frames, stats } = parsed
  const batchId = meta.batchId || createBatchId(session.id)
  const thinkingRef = meta.thinkingRef ?? null
  const now = Date.now()
  const derive = options.derive
  if (!derive || typeof derive.writeEntry !== 'function') {
    throw new Error('加工段缺派生写套件：派生写入只经派生段（hinge/index.js 注入）')
  }
  // 功能开关缺省全开（内核直调兼容）；运行时由适配层传入 resolveConfig().features。
  const f = options.features ?? ALL_FEATURES_ON
  const extraStop = new Set(options.custom?.stopSingle ?? [])
  const unwrap = f.bridgeUnwrapEnabled && typeof options.unwrapBridge === 'function'
    ? options.unwrapBridge
    : (t) => ({ speaker: '', body: t })
  // 凭据清洗：与展示 / 剥壳开关无关，落库前一律过一遍（token 宁可丢，不可进正文与倒排）。
  const redact = typeof options.redact === 'function' ? options.redact : (t) => t
  // T-144「谁说的」：主人自己的话补一个角色标签；不猜昵称、不碰外人条目；配成空串就不落。
  const ownerSpeaker = String(options.ownerSpeaker ?? '').trim()

  // ── 阶段 5 · T-167 写序：先原文（frames.db），后索引（index.db） ─────────────────
  // 本函数仍是「一条 ingest 一个入口」，但落库拆两段：
  //   段 A：main 事务写 frames / entries / sidecar / ingest_batches / 墓碑 + bump source.rev，提交；
  //   段 B：索引事务重放索引写（purge / writeEntry）+ 落水位，提交。
  // 索引写不在 main 事务里做，崩溃落在两段之间 → 水位留旧 → 读侧 index-stale 走慢路，下次 derive 自愈。
  const indexOps = []
  let maxSeq = null
  const purgeSidecar = (entryId) => {
    if (typeof derive.purgeSidecar === 'function') derive.purgeSidecar(entryId)
    else if (typeof derive.purge === 'function') derive.purge(entryId, undefined)
  }
  // 写侧自愈：索引缺失 / 落后时先从原文补建，再往下走（版本不符 / 忙不自动重建）。
  let indexReady = false
  try {
    healIndexIfNeeded(db, { features: f, custom: options.custom ?? {}, now })
    indexReady = Boolean(indexGate(db).ok)
  } catch {
    /* 自愈失败不阻断原文落库；段 B 记 indexed:false 且不写水位 */
  }

  const stmts = {
    batchInsert: db.prepare(
      `INSERT OR REPLACE INTO ingest_batches
        (batchId, sessionId, compactionId, seqRange, status, reason, size, lineCount, createdAt, updatedAt)
       VALUES (?,?,?,?,?,?,?,?,?,?)`,
    ),
    frameInsert: db.prepare(
      `INSERT INTO frames (${FRAME_COLS.join(',')}) VALUES (${placeholders(FRAME_COLS.length)})
       ON CONFLICT(frameId) DO UPDATE SET
         toolRefs=excluded.toolRefs, injections=excluded.injections,
         messageCount=excluded.messageCount, firstSentence=excluded.firstSentence,
         lengthBucket=excluded.lengthBucket, partial=excluded.partial,
         ts=excluded.ts, date=excluded.date, time=excluded.time,
         scene=excluded.scene, title=excluded.title, cwd=excluded.cwd,
         channel=COALESCE(NULLIF(excluded.channel,''), frames.channel),
         batchId=excluded.batchId`,
    ),
    // R4-27：frameCount 只计真实 INSERT —— ON CONFLICT DO UPDATE 的 changes 也算 1，
    // 重采同一帧不能当新增帧。
    frameLookup: db.prepare('SELECT 1 AS x FROM frames WHERE frameId = ?'),
    entryInsert: db.prepare(
      `INSERT INTO entries (${ENTRY_COLS.join(',')}) VALUES (${placeholders(ENTRY_COLS.length)})
       ON CONFLICT(entryId) DO UPDATE SET
         speaker=excluded.speaker, userId=excluded.userId, identity=excluded.identity, sourceKind=excluded.sourceKind,
         chars=excluded.chars, hasThinking=excluded.hasThinking,
         thinkingChars=excluded.thinkingChars, thinkingTs=excluded.thinkingTs, thinkingRef=excluded.thinkingRef,
         frameId=excluded.frameId, seq=excluded.seq, role=excluded.role,
         clusterId=excluded.clusterId, text=excluded.text, textNorm=excluded.textNorm,
         date=excluded.date, ts=excluded.ts, textHash=excluded.textHash,
         msgId=COALESCE(NULLIF(excluded.msgId,''), entries.msgId),
         channel=COALESCE(NULLIF(excluded.channel,''), entries.channel),
         toolRefs=excluded.toolRefs, injections=excluded.injections,
         mentionedUserIds=excluded.mentionedUserIds, quotedUserIds=excluded.quotedUserIds`,
    ),
    seqLookup: db.prepare('SELECT entryId, rowid AS rid FROM entries WHERE sessionId = ? AND seq = ?'),
    msgIdLookup: db.prepare(`SELECT entryId, seq, textHash FROM entries
        WHERE sessionId = ? AND msgId = ? AND msgId <> '' AND tombstone = 0
        ORDER BY rowid LIMIT 1`),
    // 增量跳过要用的老行快照：一次索引点查带回判定所需字段与派生完整性探针，
    // 不再为「是否未变」额外开第二次读（串行 IO 不许翻倍）。正文只比 textHash，不整段比。
    entryRow: db.prepare(`SELECT rowid AS rid, tombstone, textHash, frameId, clusterId,
        speaker, userId, identity, sourceKind, chars, date, ts,
        hasThinking, thinkingChars, thinkingTs, thinkingRef, msgId,
        toolRefs, injections, mentionedUserIds, quotedUserIds,
        (SELECT 1 FROM terms t WHERE t.entry = entries.rowid LIMIT 1) AS hasTerm,
        (SELECT 1 FROM entities n WHERE n.entryId = entries.entryId LIMIT 1) AS hasEntity,
        (SELECT 1 FROM sidecar s WHERE s.entryId = entries.entryId LIMIT 1) AS hasSidecar
      FROM entries WHERE entryId = ?`),
    msgIdBackfill: db.prepare(`UPDATE entries SET msgId = ? WHERE entryId = ? AND (msgId IS NULL OR msgId = '')`),
    oldRowDelete: db.prepare('DELETE FROM entries WHERE entryId = ?'),
    tombstoneSet: db.prepare('UPDATE entries SET tombstone = 1 WHERE entryId = ?'),
  }

  // 批次行写入 / 改状态都走同一条 INSERT OR REPLACE：批次状态要跟帧数据同进同退（P1-5）。
  const markBatch = (status, reason) => stmts.batchInsert.run(
    batchId, session.id, meta.compactionId ?? null, meta.seqRange ?? null,
    status, reason, meta.size ?? 0, stats.lines, now, now,
  )

  let frameCount = 0
  let sourceFrames = 0
  let entryCount = 0
  let entryUpdated = 0
  let termCount = 0
  let entityCount = 0
  let skipped = 0
  let skippedEmpty = 0
  let skippedTrivial = 0
  let thinkingShell = 0
  let dupByMsgId = 0
  let skippedUnchanged = 0
  // 「为什么没跳过」计数：只在 XINHAI_SKIP_DIAG=1 时被读，正常跑不产生额外开销。
  const skipDiag = process.env.XINHAI_SKIP_DIAG ? new Map() : null
  // 增量跳过：默认开；关掉退回「逐行无条件覆盖」（对照 / 排查用）。
  const skipUnchanged = options.skipUnchanged !== false

  try {
    // node:sqlite 无高阶 transaction() 封装，显式 BEGIN/COMMIT/ROLLBACK。
    db.exec('BEGIN')
    // P1-5：批次行也跟着事务走——原来在 BEGIN 之外，崩溃 / 回滚后会留下一条 pending 空批次。
    markBatch('pending', null)
    const replacements = []
    for (const frame of frames) {
        const rowEntries = []
        const normTexts = []

        for (const e of frame.entries) {
          let body = redact(e.text)
          let speaker = e.speaker
          if (e.role === 'inbound') {
            const bridged = unwrap(body)
            body = bridged.body
            speaker = bridged.speaker || speaker
            // R-11：昵称只能作为原话里的说话人线索展示，绝不自动反查后写进干净的
            // userId 或据此扩权。身份号只接受采集时已经存在的显式 userId。
          }
          const textNorm = normalizeText(body)
          // 主人侧：剥不出昵称（本来也没有），只补一个固定角色标签，用于「谁说的」可读。
          if (!speaker && ownerSpeaker && e.role === 'inbound' && e.identity === 'owner') speaker = ownerSpeaker
          const hasThinking = Boolean(e.thinking?.has)
          if (!textNorm) {
            if (!hasThinking) {
              skippedEmpty++
              skipped++
              continue
            }
            // 只有思考没有正文：保留空正文壳，仅记思考元信息；不进倒排 / 实体，检索不召回，state 可查。
            thinkingShell++
          } else if (f.trivialFilterEnabled && isTrivial(textNorm)) {
            skippedTrivial++
            skipped++
            continue
          }
          // speaker 只取桥接信封切出的昵称；普通消息不按行首冒号硬切，避免把句子前缀误当人名。
          // text 列存剥壳后的原话 body（read 出口直取此列）；原始信封由 cold zstd 副本留存，库内不另存 rawText。
          rowEntries.push({ e, body, textNorm, speaker, chars: textNorm.length })
          normTexts.push(textNorm)
        }

        if (rowEntries.length === 0) {
          // 整帧条目已在上方逐条计入 skippedEmpty / skippedTrivial / skipped；此处不再按帧重复累加。
          continue
        }
        sourceFrames++

        const frameText = normTexts.join('\n')
        // 工具痕迹受 toolTraceEnabled 闸；关闭时帧级 toolRefs 落空数组，出口工具行自然无数据。
        const frameToolRefs = f.toolTraceEnabled ? JSON.stringify(frame.toolRefs ?? []) : '[]'
        const frameExisted = Boolean(stmts.frameLookup.get(frame.frameId))
        stmts.frameInsert.run(
          frame.frameId, session.id, frame.seq, frame.ts, frame.date, frame.time,
          normalizeCwd(frame.cwd), frame.scene, frame.title, firstSentence(normTexts[0]), null,
          rowEntries.length, null, lengthBucket(frameText.length), frame.partial ? 1 : 0,
          sha1(frameText),
          frameToolRefs, JSON.stringify(frame.injections ?? []),
          batchId, now, String(frame.channel ?? '') || null,
        )
        if (!frameExisted) frameCount += 1

        for (const { e, body, textNorm, speaker, chars } of rowEntries) {
          const withdrawn = e.tombstone === true
          // T-124 消息 id 归并：宿主给了稳定消息号时，同一个号只认一条。
          //   - 同号同文 → 纯重复，跳过（seq 漂移 / 重采都不会多出一条）；
          //   - 同号异文 → 认为这条消息被编辑过，沿用原行的 entryId 与 seq 就地更新，
          //     不新建行（新建会同时触发下面的 seq 归并，把旧行删掉，等于丢一次存档）。
          const msgId = String(e.msgId ?? '').trim()
          let entryId = e.entryId
          let seq = e.seq
          if (msgId) {
            const prior = stmts.msgIdLookup.get(session.id, msgId)
            if (prior && prior.entryId !== entryId) {
              if (String(prior.textHash ?? '') === String(e.textHash ?? '')) {
                dupByMsgId++
                continue
              }
              entryId = prior.entryId
              seq = Number(prior.seq)
            }
          }
          if (Number.isFinite(Number(seq))) {
            maxSeq = maxSeq == null ? Number(seq) : Math.max(maxSeq, Number(seq))
          }
          // seq 级归并要用的派生量先算出来（纯 CPU，不碰库），下面增量跳过判定要用。
          const clusterId = f.clusterEnabled && textNorm ? clusterKey(session.id, e.textHash) : null
          const mentioned = JSON.stringify([...new Set((e.mentionedUserIds ?? []).map((x) => String(x ?? '').trim()).filter(Boolean))])
          const quoted = JSON.stringify([...new Set((e.quotedUserIds ?? []).map((x) => String(x ?? '').trim()).filter(Boolean))])
          // T-12 高风险复核标：不拦入库，先正常落库；风险类型进 tags.risk，出口列待审清单给主人。
          // source=外部 / 转述来源；attribution=归属歧义（入站非主人，缺号又缺昵称，定不到人）。
          const risk = []
          if (e.identity === 'external') risk.push('source')
          if (e.role === 'inbound' && e.identity !== 'owner' && !String(e.userId ?? '').trim() && !String(speaker ?? '').trim()) {
            risk.push('attribution')
          }
          // T-151 审计标记：这一条是从真群信封里剥出来的（只留痕，不参与判场次）；与 risk 并存。
          // T-34 归属降级：认不出人也不记成主人——群房里没具名的入站条只落展示标签「群里有人」，
          // 并按证据档给归属权重（管「这话是谁说的」有多确定，不是内容可信度），供出口降权与复核排序；
          // identity 列不动（群世界无具名本来就是 heard），speaker 列也不填假名（会污染实体与检索）。
          const inGroupWorld = String(frame.scene ?? '') === 'group'
          let attributionWeight = 1
          if (e.role === 'inbound' && e.identity !== 'owner') {
            if (e.groupEnvelope === true) attributionWeight = speaker ? 1 : 0.8
            else attributionWeight = inGroupWorld ? 0.6 : 0.9
            if (e.foreignGroup === true) attributionWeight = Math.min(attributionWeight, 0.7)
            if (!String(e.userId ?? '').trim() && !String(speaker ?? '').trim()) attributionWeight = Math.min(attributionWeight, 0.5)
          }
          const tagObj = {}
          if (risk.length) tagObj.risk = risk
          if (e.groupEnvelope === true) tagObj.groupEnvelope = true
          if (e.foreignGroup === true) tagObj.foreignGroup = true
          if (attributionWeight < 1) tagObj.attributionWeight = attributionWeight
          // 「群里有人」：群信封没剥出昵称，或群房里的普通条——两种都是「知道有人说过、不知道是谁」。
          // 只落展示标签，speaker 列留空（填假名会污染实体与检索）。
          const speakerUnknown = e.role === 'inbound' && e.identity !== 'owner' && !String(speaker ?? '').trim()
          if (speakerUnknown && (e.groupEnvelope === true || inGroupWorld)) tagObj.speakerLabel = '群里有人'
          const tagsJson = Object.keys(tagObj).length ? JSON.stringify(tagObj) : null
          // 实体 / 倒排词项是派生量：由派生段预算（纯 CPU，不碰库），提前算出来供增量跳过判定用；
          // 老行正文没变但派生丢了（历史迁移 / GC 残留）要能被认出来并重写回来，
          // 否则「跳过」会把派生缺口永久留在库里。
          const { termList, ents } = entryFacts(textNorm, speaker, {
            entitiesEnabled: f.entitiesEnabled,
            extraStop,
          })
          // 区分真新增与冲突更新：ON CONFLICT DO UPDATE 的 changes 对更新也返回 1，不能直接当新增计数。
          const oldRow = stmts.entryRow.get(entryId)
          const existed = Boolean(oldRow)
          // 已打墓碑的条目：重采 / 离线导入直接跳过，不刷新正文、不重插派生与侧车，防被宿主流水回灌。
          if (existed && Number(oldRow.tombstone) === 1) continue

          // T-125 增量跳过：重采同一份大会话时，绝大多数行正文、帧、派生量都没变，逐行
          // 「UPDATE + 清派生 + 重插词项 / 三元组 / 实体 / 侧车」纯属自伤（实测 24 MB 会话
          // 3180 行更新要 40 s）。判定只认局部已读到的老行快照，不额外查库：
          //   - 正文哈希、所在帧、簇键、提及 / 引用、思考指针、发言人与时间等
          //     entryInsert 会写的列全部一致（脏库重入也靠这条把被塞进来的旧残留顶回去）；
          //   - 老行仍带倒排（正文非空时）、实体与侧车，派生没丢（实体缺口要能被自愈补回）；
          //   - 本条没有撤回标记、没有 replace 区间（那两种要动别的行）。
          // 命中即整行跳过；只补两种情况：宿主新给了消息号而老行没有（轻量单列 UPDATE）。
          const same = (a, b) => String(a ?? '') === String(b ?? '')
          // 判定拆成具名条目：一是调试时能说清「为什么这行没跳过」，二是跳过条件不能靠短路顺序猜。
          const checks = existed
            ? [
                ['withdrawn', !withdrawn],
                ['replacedSeqs', !(Array.isArray(e.replacedSeqs) && e.replacedSeqs.length)],
                ['textHash', same(oldRow.textHash, e.textHash)],
                ['frameId', same(oldRow.frameId, frame.frameId)],
                ['clusterId', same(oldRow.clusterId, clusterId)],
                // tags 不参与判定：entryInsert 的 ON CONFLICT 更新列里没有 tags（它由出口动作写，
                // 采集路径从不覆盖），把它算进来只会让带风险标的老行永远重写一遍空写。
                ['speaker', same(oldRow.speaker, speaker)],
                ['userId', same(oldRow.userId, e.userId ?? '')],
                ['identity', same(oldRow.identity, e.identity)],
                ['sourceKind', same(oldRow.sourceKind, e.sourceKind)],
                ['date', same(oldRow.date, e.date)],
                ['chars', Number(oldRow.chars ?? 0) === Number(chars ?? 0)],
                ['ts', Number(oldRow.ts ?? 0) === Number(e.ts ?? 0)],
                ['hasThinking', Number(oldRow.hasThinking ?? 0) === (e.thinking.has ? 1 : 0)],
                ['thinkingChars', Number(oldRow.thinkingChars ?? 0) === Number(e.thinking.chars ?? 0)],
                ['thinkingTs', same(oldRow.thinkingTs, e.thinking.ts || null)],
                ['thinkingRef', same(oldRow.thinkingRef, thinkingRef)],
                ['toolRefs', same(oldRow.toolRefs, '[]')],
                ['injections', same(oldRow.injections, '[]')],
                ['mentioned', same(oldRow.mentionedUserIds, mentioned)],
                ['quoted', same(oldRow.quotedUserIds, quoted)],
                ['terms', textNorm === '' || termList.length === 0 || Number(oldRow.hasTerm) === 1],
                ['entities', ents.length === 0 || Number(oldRow.hasEntity) === 1],
                ['sidecar', Number(oldRow.hasSidecar) === 1],
              ]
            : []
          const firstFail = checks.find(([, ok]) => !ok)?.[0] ?? ''
          const unchanged = existed && skipUnchanged && checks.every(([, ok]) => ok)
          if (skipDiag && checks.length && !unchanged && firstFail) {
            skipDiag.set(firstFail, (skipDiag.get(firstFail) ?? 0) + 1)
          }
          if (unchanged) {
            if (msgId && !String(oldRow.msgId ?? '').trim()) stmts.msgIdBackfill.run(msgId, entryId)
            // 同 seq 上若还有别的 entryId 残留，仍要清掉（不改本行派生）。
            for (const old of stmts.seqLookup.all(session.id, seq)) {
              if (old.entryId === entryId) continue
              purgeSidecar(old.entryId)
              indexOps.push({ op: 'purge', entryId: old.entryId, rowId: Number(old.rid) })
              stmts.oldRowDelete.run(old.entryId)
            }
            skippedUnchanged++
            continue
          }

          // seq 级归并：同 (sessionId, seq) 旧行（含 hash 变了残留的旧行）先清旧侧车；entryId 不同则删旧行。
          // 旧行的索引派生留到段 B 重放时清（原文提交之前不动 index.db）。
          const oldRows = stmts.seqLookup.all(session.id, seq)
          for (const old of oldRows) {
            purgeSidecar(old.entryId)
            indexOps.push({ op: 'purge', entryId: old.entryId, rowId: Number(old.rid) })
            if (old.entryId !== entryId) stmts.oldRowDelete.run(old.entryId)
          }
          stmts.entryInsert.run(
            entryId, frame.frameId, session.id, seq, e.role, speaker, e.userId ?? '', e.identity, e.sourceKind,
            body, textNorm, tagsJson, null, e.date, e.ts, chars, clusterId,
            e.thinking.has ? 1 : 0, e.thinking.chars, e.thinking.ts || null, thinkingRef,
            '[]', '[]', mentioned, quoted,
            withdrawn ? 1 : 0, e.textHash, now, msgId || null,
            String(e.channel ?? '') || null,
          )
          existed ? entryUpdated++ : entryCount++
          // 倒排 / 三元组要挂到行号上：老行直接复用查到的 rowid，新行插完再按 entryId 取一次。
          const rowId = existed
            ? Number(oldRow.rid)
            : Number(stmts.entryRow.get(entryId)?.rid)
          if (!withdrawn) {
            // 倒排 / 三元组 / 实体不在 main 事务写：段 B 按本 op 先清旧索引再按当前 textNorm 重插。
            indexOps.push({
              op: 'write',
              entryId,
              rowId,
              frameId: frame.frameId,
              textNorm,
              termList,
              ents,
              entitiesEnabled: f.entitiesEnabled,
            })
          } else {
            // 墓碑条目：段 B 清旧倒排（旧词项 / 三元组 / 实体），不留索引残影。
            indexOps.push({ op: 'purge', entryId, rowId })
          }
          // B3 侧车：判断状态独立成行；首版 verdict=active 占位。refs 留给判断引用链（改口 / 矛盾指向），
          // 未接本体判断前保持 null；工具凭据已在 frames.toolRefs，不在侧车重复存。
          derive.writeSidecar(entryId, frame.frameId, now)
          if (Array.isArray(e.replacedSeqs) && e.replacedSeqs.length) {
            replacements.push({ selfSeq: seq, entryId, seqs: e.replacedSeqs })
          }
        }
      }

    // X6-3 replace 区间：新稿覆盖的旧 seq，在本库命中的旧条目清旧派生并打墓碑；
    // 区间内本批 / 更早批次找不到旧条目的 seq 直接跳过，不误删其他会话或无关行。
    for (const rep of replacements) {
      const seqs = [...new Set(
        rep.seqs.filter((s) => Number.isInteger(s) && s !== rep.selfSeq),
      )]
      for (let i = 0; i < seqs.length; i += 200) {
        const chunk = seqs.slice(i, i + 200)
        const rows = db
          .prepare(`SELECT entryId, rowid AS rid FROM entries WHERE sessionId = ? AND seq IN (${placeholders(chunk.length)})`)
          .all(session.id, ...chunk)
        for (const row of rows) {
          if (row.entryId === rep.entryId) continue
          purgeSidecar(row.entryId)
          indexOps.push({ op: 'purge', entryId: row.entryId, rowId: Number(row.rid) })
          stmts.tombstoneSet.run(row.entryId)
        }
      }
    }

    if (sourceFrames === 0) throw new Error('批次无有效条目，判半成品作废')
    // 原文改动版本号与原文同事务 +1：段 B 的水位 / 读侧 gate 都靠它认「原文变过没有」。
    bumpSourceRev(db)
    // P1-5：状态跟数据同一个事务里落。原来 COMMIT 之后才写 committed，中间崩一次就变成
    // 「帧已进库、批次还挂 pending」，指纹侧当没采过，反复重采。
    markBatch('committed', null)
    db.exec('COMMIT')
    // X4：committed 后回写库统计 meta；回写失败不阻断 committed 结果，检索侧 meta 失效会回退聚合。
    try {
      refreshLibraryMeta(db)
    } catch {
      /* meta 回写失败不阻断检索 */
    }
    // ── 段 B：索引事务（原文已提交后）。失败不抛：原文已落库，索引水位留旧 → index-stale，下次 derive 自愈。
    let indexed = false
    let indexError = null
    const idx = applyIndexOps(db, indexOps, { batch: batchId, seq: maxSeq, now, writeWatermark: indexReady })
    if (idx.ok) {
      indexed = true
      termCount = idx.terms
      entityCount = idx.entities
    } else {
      indexError = idx.error
    }
    return {
      batchId, sessionId: session.id, frames: frameCount, entries: entryCount,
      updated: entryUpdated,
      // size 为源会话文件字节（增量指纹口径），不是库内写入字节；缺省回 0。
      size: meta.size ?? 0,
      terms: termCount, entities: entityCount, skipped, skippedEmpty, skippedTrivial,
      thinkingShell, dupByMsgId, skippedUnchanged,
      indexed,
      ...(indexError ? { indexError } : {}),
      ...(skipDiag ? { skipWhy: Object.fromEntries(skipDiag) } : {}),
    }
  } catch (error) {
    try {
      db.exec('ROLLBACK')
    } catch {
      /* 回滚失败不掩盖原始错误 */
    }
    try {
      // 批次行已被回滚删掉，这里按失败终态补写一条（T-147 的终态判据依赖 failed 行）。
      markBatch('failed', String(error?.message ?? error).slice(0, 200))
      pruneFailedBatches(db, session.id)
    } catch {
      /* 状态落不上不掩盖原始错误 */
    }
    throw error
  }
}
