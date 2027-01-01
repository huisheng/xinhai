/**
 * action-admin-review.js —— 主人侧的管理、复核与运维动作，由 actions.js 按动作面拆出。
 *
 * orphans / reassign / delete-entry / review-queue / review-done，以及 gc / diag / usage-report 与它们共用的格式化、自洽检查。
 * 各函数保留原来的入参、返回值、SQL、写入口、权限门与文案；本模块不改变权限规则或数据口径。
 */

import { clipAround, sanitize } from './scan/excerpt.js'
import { getStorePort, normalizeCwd, readIndexMetaMap, readIndexedThrough, reassignSessionCwd, setEntryTags, tombstoneEntry, scanCold, planGc, pruneCold, deleteEntries, diagInfo, vacuum } from './store-port.js'
import { blockCoverage } from './scan/blocknote.js'
import { readMeterMeta } from './scan/trust.js'
import { diagReportLines } from './report.js'
import { buildReport } from './usage.js'
import { CHANNELS, channelOfArgs, resolveSessionId } from './access-gate.js'

/** 毫秒时间戳在本机时区渲染为 `YYYY-MM-DD HH:mm`（与旧 diag 文案同口径）。 */
function fmtTs(ms) {
  return new Date(Number(ms)).toLocaleString('sv-SE').slice(0, 16)
}

/**
 * admin 动作前置门（fail-closed）：
 * - 本体工具面（tool 通道）：管理动作整体不开放，本体调不动；取不到受众 / 群外人一并拦，宁错不放过。
 * - 面板 / CLI / 直调（panel / cli / direct）：主人显式通道，不挂受众兜底。
 */
export function adminBlock(args) {
  const channel = channelOfArgs(args)
  if (channel === CHANNELS.TOOL) return '管理动作请走本机面板或命令行，本体工具面不开放。'
  return null
}

/** admin（主人专用）：列未归类（cwd 空）会话，供补归属；外人侧已被管理门拦住。 */
export function orphans(db, args, budget) {
  const block = adminBlock(args)
  if (block) return { ok: false, note: block, text: '' }
  const rows = db
    .prepare(
      `SELECT f.sessionId, COUNT(e.entryId) AS n, MIN(f.title) AS title, MIN(f.date) AS date
         FROM frames f
         LEFT JOIN entries e ON e.frameId = f.frameId AND e.tombstone = 0 AND e.textNorm != ''
        WHERE (f.cwd IS NULL OR f.cwd = '')
          AND f.batchId IN (SELECT batchId FROM ingest_batches WHERE status='committed')
        GROUP BY f.sessionId ORDER BY MIN(f.date) DESC`,
    )
    .all()
  const lines = rows.map(
    (r) => `${r.date ?? '·'} [${r.sessionId}] ${r.n} 条${r.title ? ` · ${sanitize(r.title).slice(0, 24)}` : ''}`,
  )
  const text = lines.length ? lines.join('\n') : '没有未归类会话。'
  return { ok: true, text, hits: rows.length, total: rows.length }
}

/** admin（主人专用）：把指定会话所有 committed 帧归入目标工作区目录。 */
export function reassign(db, args) {
  const block = adminBlock(args)
  if (block) return { ok: false, note: block, text: '' }
  const sessionArg = String(args.session ?? '').trim()
  const cwd = normalizeCwd(args.cwd)
  if (!sessionArg || !cwd) return { ok: false, note: 'reassign 需要 session 和 cwd。', text: '' }
  const sessionId = resolveSessionId(db, sessionArg)
  if (!sessionId) return { ok: false, note: `会话「${sessionArg}」没有唯一匹配，请给更长的短号或全串。`, text: '' }
  // 写库经 store/ledger.js（流水 / 管理写点唯一写者）；hub 本身只读。
  const changes = reassignSessionCwd(db, sessionId, cwd)
  if (changes === 0) return { ok: false, note: `会话 ${sessionId} 没有可归类条目。`, text: '' }
  return { ok: true, text: `已把会话 ${sessionId} 归入 ${cwd}（${changes} 帧）。`, hits: changes, total: changes }
}

/** admin（主人专用）：单条打墓碑删除，清派生索引；cold 副本保留，重采不回灌。cfg 供写侧自愈沿用索引口径。 */
export function deleteEntry(db, args, _budget = null, cfg = {}) {
  const block = adminBlock(args)
  if (block) return { ok: false, note: block, text: '' }
  const entryId = String(args.entry ?? args.entryId ?? '').trim()
  if (!entryId) return { ok: false, note: 'delete-entry 需要 entry 条目 id。', text: '' }
  // 默认 dry-run：先给不可恢复提醒；真删必须显式 confirm:true。
  if (!truthy(args.confirm)) {
    return {
      ok: true,
      text: `预览：条目 ${entryId} 将被打墓碑并清部分派生索引（词项 / 三元组 / 实体 / 侧车 / 引用）；cold 副本、原库正文/帧摘要、部分日志与旧备份仍有残留，重采不会回灌。此操作只停止本库普通使用并保留痕迹，不是彻底删除；确认后再带 confirm:true 执行。`,
      hits: 0,
      total: 1,
    }
  }
  const res = tombstoneEntry(db, entryId, { features: cfg?.features, custom: cfg?.custom })
  if (res.missing) return { ok: false, note: `条目 ${entryId} 不存在。`, text: '' }
  if (res.already) return { ok: true, text: `条目 ${entryId} 已是墓碑状态，无需重复处理。`, hits: 0, total: 1 }
  const d = res.derived
  const text = `已删除条目 ${entryId}（打墓碑，检索不可见）；清派生：词项 ${d.terms}、三元组 ${d.trigrams}、实体 ${d.entities}、侧车 ${d.sidecar}、引用 ${d.recalls}。cold 副本保留；重采不会回灌。`
  return { ok: true, text, hits: 1, total: 1, deleted: res }
}

/** 解析条目 tags JSON；坏件 / 空值回空对象，不阻断待审清单。 */
function parseTags(raw) {
  if (!raw) return {}
  try {
    const parsed = JSON.parse(String(raw))
    return parsed && typeof parsed === 'object' ? parsed : {}
  } catch {
    return {}
  }
}

/** 高风险类型中文标注（T-12）。 */
const RISK_LABELS = {
  source: '外部/转述来源',
  attribution: '归属歧义（缺号缺昵称）',
}

/** admin（主人专用）：列高风险待复核条目。不拦入库；主人确认后再走 reassign / delete-entry 修正归属 / 身份 / 去留。 */
export function reviewQueue(db, args) {
  const block = adminBlock(args)
  if (block) return { ok: false, note: block, text: '' }
  const rows = db
    .prepare(
      `SELECT e.entryId, e.sessionId, e.date, e.identity, e.tags, e.textNorm, f.title
         FROM entries e JOIN frames f ON f.frameId = e.frameId
        WHERE e.tombstone = 0 AND e.tags LIKE '%"risk"%'
        ORDER BY e.date DESC LIMIT 50`,
    )
    .all()
  const pending = []
  for (const r of rows) {
    const tags = parseTags(r.tags)
    if (tags.reviewed === true) continue
    const risks = Array.isArray(tags.risk) ? tags.risk : []
    if (risks.length) pending.push({ r, risks, weight: tags.attributionWeight })
  }
  if (pending.length === 0) return { ok: true, text: '没有待复核的高风险条目。', hits: 0, total: 0 }
  const lines = pending.map(({ r, risks, weight }) => {
    const label = risks.map((k) => RISK_LABELS[k] ?? k).join('、')
    // T-34：归属权重随行显示——同在待审清单里，0.5（无号无昵称）和 0.8（有信封没署名）不是一回事。
    const w = Number(weight)
    const wTag = Number.isFinite(w) && w < 1 ? ` 权重:${w}` : ''
    return `${r.date} [${r.identity ?? '?'}] 风险:${label}${wTag} (${r.entryId}) ${clipAround(r.textNorm, 60, [])}`
  })
  return { ok: true, text: lines.join('\n'), hits: pending.length, total: pending.length }
}

/** admin（主人专用）：把条目标记为已复核；归属 / 身份 / 去留的修正仍走 reassign / delete-entry。 */
export function reviewDone(db, args) {
  const block = adminBlock(args)
  if (block) return { ok: false, note: block, text: '' }
  const entryId = String(args.entry ?? args.entryId ?? '').trim()
  if (!entryId) return { ok: false, note: 'review-done 需要 entry 条目 id。', text: '' }
  const row = db.prepare('SELECT tags FROM entries WHERE entryId = ?').get(entryId)
  if (!row) return { ok: false, note: `条目 ${entryId} 不存在。`, text: '' }
  const tags = parseTags(row.tags)
  tags.reviewed = true
  tags.reviewedAt = Date.now()
  setEntryTags(db, entryId, JSON.stringify(tags))
  return { ok: true, text: `条目 ${entryId} 已标记复核完成；归属 / 身份 / 去留修正走 reassign / delete-entry。`, hits: 1, total: 1 }
}

/** 布尔入参归一：只认 true / 'true'，其余回退 false。 */
export function truthy(value) {
  return value === true || value === 'true'
}

/** 字节数人性化：B / KB / MB。 */
function formatBytes(bytes) {
  if (bytes >= 1024 * 1024) return `${(bytes / 1024 / 1024).toFixed(2)} MB`
  if (bytes >= 1024) return `${(bytes / 1024).toFixed(1)} KB`
  return `${bytes} B`
}

/**
 * gc（主人专用）：冷存清理。默认 dry-run 只出预览；真删需 confirm:true。
 * 连带删库内旧条目必须显式 withEntries:true，且不可恢复；自动档不走本动作。
 */
export function gc(db, args, _budget, cfg = {}) {
  const block = adminBlock(args)
  if (block) return { ok: false, note: block, text: '' }
  const coldDir = cfg?.paths?.cold
  if (!coldDir) return { ok: false, note: '未配置冷存目录。', text: '' }

  const sessionRaw = String(args.session ?? '').trim()
  const rows = scanCold(coldDir)
  // 短号同口径：库里没有该会话（只在冷存）时，用冷存目录名兜底参与唯一性判定。
  const session = sessionRaw ? resolveSessionId(db, sessionRaw, rows.map((r) => r.sessionId)) : ''
  if (sessionRaw && !session) {
    return { ok: false, note: `会话「${sessionRaw}」没有唯一匹配，请给更长的短号或全串。`, text: '' }
  }
  const olderThanDays = Math.max(0, Math.trunc(Number(args.olderThan) || 0))
  const maxBytesMb = Math.max(0, Number(args.maxBytesMb) || 0)
  const withEntries = truthy(args.withEntries)
  const confirm = truthy(args.confirm)
  const doVacuum = truthy(args.vacuum)

  const plan = planGc(rows, db, { olderThanDays, maxBytesMb, session })
  const candidates = plan.candidates

  if (candidates.length === 0) {
    return { ok: true, text: '没有符合条件的冷存可清理。', hits: 0, total: 0 }
  }

  const lines = candidates.map((c) => {
    const entry = c.entryCount > 0 ? `（库内 ${c.entryCount} 条）` : '（库内无条目）'
    return `会话 ${c.sessionId} 冷存 ${formatBytes(c.size)}${entry}`
  })

  // dry-run：不删任何文件 / 行，只列候选与释放预估。
  if (!confirm) {
    const preview = `预览清理：${lines.join('；')}；合计释放 ${formatBytes(plan.releasedBytes)}。`
    const reminder = withEntries
      ? '本次为预览，尚未删除；确认后才真删。'
      : '冷存删除后旧条目仍在库内、可被检索；要一并删条目，再次调用 gc 带 withEntries:true。'
    return { ok: true, text: `${preview}\n${reminder}`, hits: candidates.length, total: candidates.length }
  }

  const ids = candidates.map((c) => c.sessionId)
  const pruned = pruneCold(coldDir, ids)
  let deleted = null
  let vacuumed = false
  if (withEntries) {
    deleted = deleteEntries(db, ids, { features: cfg?.features, custom: cfg?.custom })
    if (doVacuum) vacuumed = vacuum(db)
  }
  const missing = pruned.missing.length ? `；跳过缺失 ${pruned.missing.join(', ')}` : ''
  const failedNote = pruned.failed.length
    ? `；⚠ 删除失败 ${pruned.failed.length} 份（${pruned.failed.map((f) => f.id).join(', ')}）`
    : ''
  const rejectedNote = pruned.rejected.length ? `；拒绝越界路径 ${pruned.rejected.join(', ')}` : ''

  if (withEntries) {
    const entryTotal = deleted?.entries ?? 0
    const text = `已清冷存 ${pruned.removed.length} 份，释放 ${formatBytes(plan.releasedBytes)}；连带删库条目 ${entryTotal} 条（按会话删条目与部分派生，旁记与旧备份仍有残留，不是全域擦除）${missing}${failedNote}${rejectedNote}。`
    return {
      ok: pruned.failed.length === 0,
      note: pruned.failed.length ? '有冷存目录删不掉，见正文。' : undefined,
      text: vacuumed ? `${text}\n已 VACUUM 收缩。` : text,
      hits: pruned.removed.length,
      total: ids.length,
      deleted,
      missing: pruned.missing,
      failed: pruned.failed,
      rejected: pruned.rejected,
    }
  }

  const text = `已清冷存 ${pruned.removed.length} 份，释放 ${formatBytes(plan.releasedBytes)}${missing}${failedNote}${rejectedNote}。\n冷存删除后旧条目仍在库内、可被检索；要一并删条目，再次调用 gc 带 withEntries:true。`
  return {
    ok: pruned.failed.length === 0,
    note: pruned.failed.length ? '有冷存目录删不掉，见正文。' : undefined,
    text,
    hits: pruned.removed.length,
    total: ids.length,
    missing: pruned.missing,
    failed: pruned.failed,
    rejected: pruned.rejected,
  }
}

/**
 * T-42 自洽体检：索引 / 侧车 / 实体指向的条目还在不在，meta 计数跟实表对不对得上。
 * 只读计数，不改库；某一项查不了就跳过（老库缺表不该让 diag 报错）。
 * @returns {string} 一行结论
 */
function integrityLine(db) {
  const count = (sql, ...params) => {
    try {
      return Number(db.prepare(sql).get(...params)?.c ?? 0)
    } catch {
      return null
    }
  }
  const termOrphan = count('SELECT COUNT(*) c FROM terms t LEFT JOIN entries e ON e.rowid = t.entry WHERE e.rowid IS NULL')
  const triOrphan = count('SELECT COUNT(*) c FROM trigrams t LEFT JOIN entries e ON e.rowid = t.entry WHERE e.rowid IS NULL')
  const entOrphan = count('SELECT COUNT(*) c FROM entities en LEFT JOIN entries e ON e.entryId = en.entryId WHERE e.entryId IS NULL')
  const sideOrphan = count('SELECT COUNT(*) c FROM sidecar s LEFT JOIN entries e ON e.entryId = s.entryId WHERE e.entryId IS NULL')
  const bits = []
  if (termOrphan !== null) bits.push(`词项孤儿 ${termOrphan}`)
  if (triOrphan !== null) bits.push(`三元组孤儿 ${triOrphan}`)
  if (entOrphan !== null) bits.push(`实体孤儿 ${entOrphan}`)
  if (sideOrphan !== null) bits.push(`侧车孤儿 ${sideOrphan}`)
  // meta 计数（X4 缓存）跟实表差多少：差得多说明有人跳过 refresh 直接写了一库。
  const cached = count("SELECT CAST(value AS INTEGER) c FROM meta WHERE key = 'entry_count'")
  const real = count("SELECT COUNT(*) c FROM entries WHERE textNorm != ''")
  if (cached !== null && real !== null) {
    bits.push(cached === real ? `meta 计数一致（${real}）` : `meta 计数差 ${real - cached}（缓存 ${cached} / 实表 ${real}）`)
  }
  if (!bits.length) return ''
  const broken = [termOrphan, triOrphan, entOrphan, sideOrphan].some((n) => n !== null && n > 0)
    || (cached !== null && real !== null && cached !== real)
  return `自洽：${bits.join(' · ')}${broken ? '（有孤儿/差数，跑 refresh 或重建索引）' : ''}`
}

export function diag(db, args, _budget, cfg = {}) {
  const block = adminBlock(args)
  if (block) return { ok: false, note: block, text: '' }
  const info = diagInfo(db, cfg?.paths ?? {}, {
    features: cfg?.features,
    storeReason: cfg?.storeReason,
    nodeVersion: cfg?.nodeVersion,
  })
  const pathLine = Object.entries(info.paths)
    .map(([k, exists]) => `${k} ${exists ? '存在' : '缺失'}`)
    .join('；')
  const dbLine = `库：frames.db ${info.db.fileMb} MB；frames ${info.db.frames}；entries ${info.db.entries}；cold ${info.db.coldSessions} 份 / ${info.db.coldMb} MB`
  // 查询日志存活信号：工具面每调一次 find/read 就落一行，末行停在很久以前＝那条链路没在跑。
  let logLine = null
  try {
    const q = db.prepare('SELECT count(*) AS n, max(at) AS m FROM query_log').get()
    if (q?.m) {
      const when = fmtTs(q.m)
      const days = Math.floor((Date.now() - Number(q.m)) / 86400000)
      logLine = `查询日志：${q.n} 行；末行 ${when}${days >= 2 ? `（${days} 天前）` : ''}`
    } else {
      logLine = '查询日志：0 行'
    }
  } catch {
    /* 老库无 query_log 不展示 */
  }
  // S4-2 埋点：tool 通道判不出执行上下文被 fail-closed 成 guest 的次数（按 query_log.note 固定前缀统计，不和真 guest 混读）。
  let noCtxGuestLine = null
  try {
    const row = db.prepare("SELECT count(*) AS n FROM query_log WHERE note LIKE 'audience=no-ctx%'").get()
    noCtxGuestLine = `判不出上下文→guest ${Number(row?.n) || 0} 次`
  } catch {
    /* 老库无 query_log 不展示 */
  }
  // 开关清单只报「与出厂不同」的项：全量逐条列会随开关增加无限膨胀（T-168/T-169 各加一键后就越了回显上限）。
  const defFeat = getStorePort().config.DEFAULTS.features ?? {}
  const featEntries = Object.entries(info.features)
  const onCount = featEntries.filter(([, v]) => v === true).length
  const defOn = Object.values(defFeat).filter((v) => v === true).length
  const featDiff = featEntries.filter(([k, v]) => Object.prototype.hasOwnProperty.call(defFeat, k) && Boolean(defFeat[k]) !== Boolean(v))
  const featLines = [
    `  ${onCount} 开 / ${featEntries.length - onCount} 关（出厂 ${defOn} 开 / ${Object.keys(defFeat).length - defOn} 关）`,
    ...(featDiff.length > 0
      ? [`  与出厂不同：${featDiff.map(([k, v]) => `${k}=${v ? 'true' : 'false'}`).join('、')}`]
      : ['  与出厂不同：无']),
  ]
  const reasonLine = info.reasons.length ? `降级原因：${info.reasons.join('；')}` : '降级原因：无'
  // T-111：索引口径版本戳（只读展示；空值就是空着）。阶段 5 起 index meta 住 index.db 的 index_meta 表。
  let indexLine = null
  try {
    const metaMap = readIndexMetaMap(db)
    const kv = Object.fromEntries(metaMap.entries())
    if (Object.keys(kv).length) {
      // 紧凑口径：diag 样例有字符上限（context-cost.test）、水位又不能不说，故省略冗词；
      // 向量已建时才占字，其余口径键（index.layout 等）在 index_meta 里可查。
      const parts = [
        `v${kv['index.version'] ?? '?'}`,
        `词项 ${kv['index.termRule'] ?? '?'}`,
        `三字 ${kv['index.trigramRule'] ?? '?'}`,
        `引用 ${kv['index.termRef'] ?? '?'}`,
        `建库 ${kv['index.builtAt'] ?? '?'}`,
      ]
      if (kv['index.embeddingModel']) parts.push(`向量 ${kv['index.embeddingModel']}/${kv['index.embeddingDim'] || '?'} 维`)
      let wmPart = '；水位 未落'
      {
        // 读取统一走 readIndexedThrough：规范键 indexedThrough → 旧别名 index.indexedThrough 只读回退；坏 JSON 回 null。
        const wm = readIndexedThrough(db, metaMap)
        if (wm) wmPart = `；水位 rev ${wm.rev ?? '?'}/${wm.entries ?? '?'}条`
        else if (kv.indexedThrough ?? kv['index.indexedThrough']) {
          wmPart = `；水位 ${String(kv.indexedThrough ?? kv['index.indexedThrough']).slice(0, 24)}`
        }
      }
      const stale = kv['index.rebuildNeeded'] ? `；需重建（${kv['index.rebuildNeeded']}）` : ''
      indexLine = `索引口径：${parts.join('；')}${wmPart}${stale}`
    }
  } catch {
    /* 老库无 index_meta 不展示 */
  }
  // 上次对账（周巡检写的 meta）：只有写侧没有读侧时，这条记录等于不存在。
  let auditLine = null
  try {
    const kv = Object.fromEntries(
      db.prepare("SELECT key, value FROM meta WHERE key LIKE 'last_audit%'").all().map((r) => [String(r.key), String(r.value)]),
    )
    if (kv.last_audit_at) {
      const at = fmtTs(kv.last_audit_at)
      const days = Math.floor((Date.now() - Number(kv.last_audit_at)) / 86400000)
      const bits = [
        `会话 ${kv.last_audit_sessions ?? '?'}`,
        `帧 ${kv.last_audit_frames ?? '?'}`,
        `未采 ${kv.last_audit_uncollected ?? '?'}`,
        `零帧 ${kv.last_audit_zero_frame ?? '?'}`,
        `范围外 ${kv.last_audit_out_of_scope ?? '?'}`,
      ]
      auditLine = `上次对账：${at}${days >= 2 ? `（${days} 天前）` : ''}；${bits.join(' · ')}`
    } else {
      auditLine = '上次对账：没有记录（周巡检跑过才有）'
    }
  } catch {
    /* 老库无 meta 不展示 */
  }
  // T-136 写库四条量（跑过 scripts/meter.mjs 才有）：出不了数就别在出口说"库里确实没有"。
  let meterLine = null
  try {
    const kv = Object.fromEntries(readMeterMeta(db))
    if (kv.last_meter_at) {
      const at = fmtTs(kv.last_meter_at)
      const days = Math.floor((Date.now() - Number(kv.last_meter_at)) / 86400000)
      const rate = kv.last_meter_gap_rate ? `${(Number(kv.last_meter_gap_rate) * 100).toFixed(2)}%` : '?'
      const p95 = kv.last_meter_backlog_p95_ms ? `${(Number(kv.last_meter_backlog_p95_ms) / 1000).toFixed(1)}s` : '-'
      const ratio = kv.last_meter_backlog_ratio || '-'
      const judgeable = kv.last_meter_backlog_judgeable === '1'
      const samples = kv.last_meter_backlog_samples ?? '?'
      const bulk = kv.last_meter_bulk_p95_ms ? `，整批 ${(Number(kv.last_meter_bulk_p95_ms) / 3600000).toFixed(1)}h/${kv.last_meter_bulk_samples ?? '?'} 条不进实时门` : ''
      const backlogPart = judgeable
        ? `堆积 实时 p95 ${p95}/${Math.round(270)}s = ${ratio}${Number(ratio) > 1 ? '（超门）' : ''}（${samples} 条${bulk}）`
        : `堆积 实时 p95 ${p95}/${Math.round(270)}s = ${ratio}（${samples} 条 < 100，暂不判门${bulk}）`
      const stale = kv.last_meter_stale_warns === '0'
        ? '无'
        : `${kv.last_meter_stale_warns ?? '?'} 个会话，最坏 ${kv.last_meter_stale_worst_h ?? '?'} h`
      meterLine = `写库四条量（${at}${days >= 2 ? `，${days} 天前` : ''}）：断采不可解释 ${kv.last_meter_gap_unexplained ?? '?'} / ${kv.last_meter_gap_expected ?? '?'}（${rate}）· 今日入库 ${kv.last_meter_today_live ?? '?'}（补采 ${kv.last_meter_today_backfill ?? '?'}）· ${backlogPart} · 最长未采 ${stale}`
    } else {
      meterLine = '写库四条量：没有记录（跑过 scripts/meter.mjs 才有）'
    }
  } catch {
    /* 老库无 meta 不展示 */
  }
  // T-126 块注记覆盖率：映射是派生索引，空表 = 注记缺席（不是错），但得看得见。
  const bc = blockCoverage(db)
  const blockLine = bc.blocks > 0
    ? `块注记：映射 ${bc.noted} / ${bc.total} 条（${(bc.rate * 100).toFixed(1)}%），涉及 ${bc.blocks} 块${cfg?.features?.blockNoteEnabled ? '' : '；开关关着（出口不显示）'}`
    : '块注记：没有映射（跑 scripts/block-note-build.mjs 才有；不影响检索）'
  // S4-4：channels 映射载入状态（fish 只读带 key 行 + 心海自持覆盖）。缺文件不算错；
  // 坏 JSON / 读失败由 loadChannelMaps 收进 errors，这里常显一行，别让映射改了不生效无从发现。
  let channelLine = null
  if (cfg?.channelLoad) {
    const load = cfg.channelLoad
    const src = load.sources ?? {}
    const describe = (label, s) => {
      if (!s) return ''
      if (s.status === 'missing') return `${label} 缺文件`
      if (s.status === 'error') return `${label} 载入失败`
      const ignored = Number(s.ignored) > 0 ? `（忽略 ${s.ignored} 行）` : ''
      return `${label} 已载 ${s.loaded ?? 0} 条${ignored}`
    }
    const parts = [describe('fish', src.fish), describe('自持', src.own)].filter(Boolean)
    const errs = Array.isArray(load.errors) ? load.errors : []
    channelLine = `渠道映射（channels）：${parts.length ? parts.join(' · ') : '尚未载入'}${errs.length ? `；载入错误：${errs.join('；')}` : ''}`
  }
  const integrity = integrityLine(db)
  // 顺序 0 体检三账：房间账 / 枝状态账 / 停摆账（只读；接在现有 diag 文本之后，不删旧行）。
  const reportLines = diagReportLines(db, { settings: cfg?.settings, paths: cfg?.paths ?? {}, now: Date.now() })
  const text = [`路径：${pathLine}`, dbLine, ...(logLine ? [logLine] : []), ...(noCtxGuestLine ? [noCtxGuestLine] : []), ...(auditLine ? [auditLine] : []), ...(meterLine ? [meterLine] : []), ...(channelLine ? [channelLine] : []), blockLine, ...(indexLine ? [indexLine] : []), ...(integrity ? [integrity] : []), '开关：', ...featLines, reasonLine, ...reportLines].join('\n')
  return { ok: true, text, hits: 1, total: 1 }
}

/** admin（主人专用）：导出脱敏标定报文。只读聚合，不联网、不写文件；不含原句 / 正文 / 身份。 */
export function usageReport(db, args, cfg) {
  const block = adminBlock(args)
  if (block) return { ok: false, note: block, text: '' }
  const f = cfg?.features ?? getStorePort().config.ALL_FEATURES_ON
  const report = buildReport(db, { exportTerms: f.usageExportEnabled })
  return {
    ok: true,
    text: JSON.stringify(report, null, 2),
    hits: report.traces.length,
    total: report.traces.length,
  }
}
