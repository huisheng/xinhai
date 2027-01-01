/**
 * meter.js —— 写库四条量（T-136）。
 *
 * 四条量回答同一个问题：**"我查不到"到底是真没有，还是没采进来？** 只有这四条能出数，
 * 出口才有资格说"库里没有"；出不了数就只许说"没找到，采集可能不全"。
 *
 * 口径（写死，改之前先改待办 T-136，别两处各写一份）：
 *   ① 断采率：宿主消息条数 ↔ `entries` 一行。宿主侧数 `user` / `assistant` 两类消息
 *      （不许按 `turn/start` 数——那会把 error 轮、工具轮算进来，12-19 的假 stale 就是这么来的）。
 *      门 = **不可解释残差为 0**；白名单 = 改写覆盖 / GC 已清 / 解析口径内的空回与注入。
 *   ② 日增量对账：当天落库 vs 隔日补采（`live` / `backfill`），只作诊断不做门。
 *   ③ 堆积比：入库滞后 p95 ÷ 270 s，> 1.0 报警（只用同日入库的样本，补采样本单列）。
 *   ④ 最长未采：宿主流水比库新多少；当日活跃门 2 h、非活跃门 24 h。
 *
 * 本模块不写库、不读宿主原始事件以外的任何东西；报警文案与 meta 落账都由调用方做。
 */

import { normalizeCwd, normalizeCwdPrefixes } from './derive/normalize.js'

/** 堆积比的门：p95 入库滞后 ÷ 270 s，> 1.0 报警。 */
export const BACKLOG_GATE_MS = 270 * 1000
/** 堆积比判门所需的最小实时样本（T-146：不足就只报数、不下结论）。 */
const BACKLOG_MIN_SAMPLES = 100
/** 整批导入的判据：同会话同一落库分钟内，这批消息本身的时间跨度超过该值。 */
const BULK_SPAN_MS = 10 * 60 * 1000
/** 最长未采：当日活跃会话的容忍上限。 */
export const STALE_ACTIVE_MS = 2 * 3600 * 1000
/** 最长未采：非活跃会话的容忍上限。 */
const STALE_IDLE_MS = 24 * 3600 * 1000

/** 分位数（线性插值，入参需已排序或由本函数排序）。 */
export function percentile(values, q) {
  if (!Array.isArray(values) || values.length === 0) return null
  const arr = values.slice().sort((a, b) => a - b)
  const pos = (arr.length - 1) * q
  const lo = Math.floor(pos)
  const hi = Math.ceil(pos)
  if (lo === hi) return arr[lo]
  return arr[lo] + (arr[hi] - arr[lo]) * (pos - lo)
}

/**
 * ① 断采逐条对账：把"解析器认为该进库的条目"与"库里真有的条目"按 `entryId` 比。
 *
 * 为什么按 `entryId` 比而不是按条数比：条数相等也可能整段错位；`entryId` 由
 * `sessionId + seq + textHash` 派生，同一条消息重解析出来永远同一个 id，比得动。
 *
 * 三类残差：`rewritten`（同 seq 不同 textHash = 编辑改写覆盖，白名单）、
 * `filtered`（按本机入库策略本就该跳过的条：归一为空 / 废话过滤，白名单）、
 * `pending`（还在活跃窗内、还没轮到采集——理念 §4 的活跃窗豁免，白名单）、
 * `unexplained`（红灯）。
 *
 * 分母用 `expected − filtered − pending`：已知会被丢的、还没来得及采的，都不算"该进没进"。
 *
 * @param {{expected: Array<{entryId:string, seq:number|null, textHash:string, ts?:number}>,
 *          stored: Array<{entryId:string, seq:number|null, textHash:string}>,
 *          isFiltered?: (e:any)=>{filtered:boolean, reason?:string},
 *          activeSince?: number,
 *          isPending?: (e:any)=>boolean}} input
 */
export function classifyGap({ expected, stored, isFiltered, activeSince = 0, isPending }) {
  const byId = new Set((stored ?? []).map((s) => String(s.entryId)))
  const seqHash = new Map()
  for (const s of stored ?? []) {
    if (s.seq === null || s.seq === undefined) continue
    seqHash.set(Number(s.seq), String(s.textHash ?? ''))
  }
  let missing = 0
  let rewritten = 0
  let filtered = 0
  let pending = 0
  let unexplained = 0
  const samples = []
  const filteredReasons = {}
  for (const e of expected ?? []) {
    if (byId.has(String(e.entryId))) continue
    const f = isFiltered ? isFiltered(e) : null
    if (f?.filtered) {
      filtered++
      missing++
      const reason = String(f.reason ?? 'filtered')
      filteredReasons[reason] = (filteredReasons[reason] ?? 0) + 1
      continue
    }
    // 活跃窗豁免：会话还在写、消息还没到采集时机（去抖 / 本轮未结束），不算断采。
    const inWindow = isPending ? isPending(e) : (activeSince > 0 && Number(e.ts ?? 0) >= activeSince)
    if (inWindow) {
      pending++
      missing++
      continue
    }
    missing++
    const h = seqHash.get(Number(e.seq))
    if (h !== undefined && h !== String(e.textHash ?? '')) {
      rewritten++
      continue
    }
    unexplained++
    if (samples.length < 5) samples.push({ entryId: e.entryId, seq: e.seq, text: String(e.text ?? '').slice(0, 40) })
  }
  const expectedN = (expected ?? []).length
  const judged = expectedN - filtered - pending
  return {
    expected: expectedN,
    judged,
    stored: (stored ?? []).length,
    missing,
    rewritten,
    filtered,
    filteredReasons,
    pending,
    unexplained,
    unexplainedRate: judged > 0 ? unexplained / judged : 0,
    samples,
  }
}

/** ② 日增量对账：按入库日分组，同日落库算 `live`，隔日算 `backfill`。只作诊断。 */
export function dailyDelta(db, { days = 14 } = {}) {
  let rows = []
  try {
    rows = db.prepare(`
      SELECT date(createdAt / 1000, 'unixepoch', 'localtime') AS d,
             SUM(CASE WHEN date = date(createdAt / 1000, 'unixepoch', 'localtime') THEN 1 ELSE 0 END) AS live,
             SUM(CASE WHEN date != date(createdAt / 1000, 'unixepoch', 'localtime') THEN 1 ELSE 0 END) AS backfill
      FROM entries
      WHERE createdAt IS NOT NULL
      GROUP BY d
      ORDER BY d DESC
      LIMIT ?
    `).all(Math.max(1, Number(days) || 14))
  } catch {
    return { days: [], today: null }
  }
  const days_ = rows.map((r) => ({ date: String(r.d), live: Number(r.live) || 0, backfill: Number(r.backfill) || 0 }))
  const todayKey = new Date().toLocaleDateString('sv-SE')
  return { days: days_, today: days_.find((r) => r.date === todayKey) ?? { date: todayKey, live: 0, backfill: 0 } }
}

/**
 * ③ 堆积比：入库滞后（`createdAt − ts`）的 p95 ÷ 270 s。
 *
 * 样本先按"同日 / 隔日"分：隔日补采（历史回填）滞后必然巨大，混进来会把这指标永久打红。**门只看同日桶**。
 *
 * 同日桶再拆两桶（T-146）：
 *   - **整批导入**：同一会话在**同一分钟**落库、且这批条目的**消息时间跨度 > 10 分钟**——
 *     实时采集的几条消息不会横跨那么久，横跨了就是回填 / 重导 / 整段补采；
 *   - **实时**：其余。
 * 判据不用"滞后本身"去筛滞后（那样是循环论证），用的是"这一批落进来的消息是什么时候说的"。
 *
 * **样本不足 100 条时不出门**：`judgeable=false`，比值仍报，但不许当"超门"引用。
 */
export function backlogRatio(db, { sinceMs = Date.now() - 30 * 86400000, bulkSpanMs = BULK_SPAN_MS, minSamples = BACKLOG_MIN_SAMPLES } = {}) {
  let rows = []
  try {
    rows = db.prepare(`
      SELECT sessionId, ts, createdAt,
             (date = date(createdAt / 1000, 'unixepoch', 'localtime')) AS sameDay
      FROM entries
      WHERE ts > 0 AND createdAt IS NOT NULL AND createdAt >= ts AND createdAt >= ?
    `).all(Number(sinceMs) || 0)
  } catch {
    return {
      p95Ms: null, ratio: null, samples: 0, judgeable: false, minSamples,
      bulkP95Ms: null, bulkSamples: 0, bulkBatches: 0,
      backfillP95Ms: null, backfillSamples: 0, gateMs: BACKLOG_GATE_MS,
    }
  }

  // 归批：同会话 + 同一落库分钟
  const batches = new Map()
  for (const r of rows) {
    const k = `${r.sessionId}|${Math.floor(Number(r.createdAt) / 60000)}`
    const b = batches.get(k) ?? { n: 0, minTs: Infinity, maxTs: 0 }
    b.n += 1
    b.minTs = Math.min(b.minTs, Number(r.ts))
    b.maxTs = Math.max(b.maxTs, Number(r.ts))
    batches.set(k, b)
  }
  const isBulk = (r) => {
    const b = batches.get(`${r.sessionId}|${Math.floor(Number(r.createdAt) / 60000)}`)
    return Boolean(b) && b.maxTs - b.minTs > bulkSpanMs
  }

  const liveLags = []
  const bulkLags = []
  const backLags = []
  const bulkKeys = new Set()
  for (const r of rows) {
    const lag = Number(r.createdAt) - Number(r.ts)
    if (!Number(r.sameDay)) { backLags.push(lag); continue }
    if (isBulk(r)) {
      bulkLags.push(lag)
      bulkKeys.add(`${r.sessionId}|${Math.floor(Number(r.createdAt) / 60000)}`)
    } else {
      liveLags.push(lag)
    }
  }
  const p95 = percentile(liveLags, 0.95)
  return {
    p95Ms: p95,
    ratio: p95 === null ? null : p95 / BACKLOG_GATE_MS,
    samples: liveLags.length,
    judgeable: liveLags.length >= minSamples,
    minSamples,
    bulkP95Ms: percentile(bulkLags, 0.95),
    bulkSamples: bulkLags.length,
    bulkBatches: bulkKeys.size,
    backfillP95Ms: percentile(backLags, 0.95),
    backfillSamples: backLags.length,
    gateMs: BACKLOG_GATE_MS,
  }
}

/**
 * 已采齐指纹（最长未采判级用）：最近一批 committed 且真有帧的 size，或终态失败
 * 「批次无有效条目」的 size（空会话 / 全是注入的流水，重试不会再产出内容）。
 *
 * 口径与 auto-collect.defaultKnownIds / import-all.knownSessionSizes 的已采分支一致。
 * 作用：宿主文件被搬动/触碰会改 mtime，但内容没变（size 仍等于已采指纹），不该报"未采"。
 * 老单测的内存库没有 ingest_batches 表时返回 null，调用方按"无指纹"处理（不跳过）。
 */
function settledSizes(db) {
  try {
    const rows = db
      .prepare(
        `SELECT b.sessionId, b.size FROM ingest_batches b
          WHERE b.status = 'committed'
            AND b.batchId IN (SELECT batchId FROM frames)
            AND b.updatedAt = (
              SELECT MAX(x.updatedAt) FROM ingest_batches x
               WHERE x.sessionId = b.sessionId AND x.status = 'committed'
            )
         UNION ALL
         SELECT b.sessionId, b.size FROM ingest_batches b
          WHERE b.status = 'failed'
            AND b.reason LIKE '%批次无有效条目%'
            AND b.sessionId NOT IN (
              SELECT c.sessionId FROM ingest_batches c
               WHERE c.status = 'committed' AND c.batchId IN (SELECT batchId FROM frames)
            )
            AND b.updatedAt = (
              SELECT MAX(x.updatedAt) FROM ingest_batches x
               WHERE x.sessionId = b.sessionId AND x.status = 'failed'
            )`,
      )
      .all()
    return new Map(rows.map((r) => [r.sessionId, Number(r.size) || 0]))
  } catch {
    return null
  }
}

/**
 * ④ 最长未采：宿主流水末次写入时间 vs 库里该会话最后一条的时间。
 *
 * 只吃 `listSessionFiles` 的输出（id / cwd / mtimeMs / size），不解压、不读正文——
 * 所以它够便宜，可以放进静止轮询每轮跑。
 *
 * `scope` 是 collect.scope 的**目录前缀**（不是会话 id）：按宿主 cwd 归一后做等值/树前缀
 * 匹配，与 listSessionFiles 的 allowedCwdPrefixes 同口径；空数组 = 不限范围。
 * 已采齐（宿主 size 等于最近 committed 有帧 / 终态 failed 的内部指纹）的文件不再报，
 * 避免把"文件被搬动过、内容没变"的老会话误报成未采。
 *
 * 判级：
 *   - `never`：库内一条都没有（整份没采）；
 *   - `active`：宿主流水落在今天，且比库新超过 2 h；
 *   - `idle`：宿主流水不在今天，且比库新超过 24 h。
 *
 * @param {{db:any, files:Array<{id:string, cwd?:string, mtimeMs:number, size?:number}>, scope?:string[], now?:number}} input
 */
export function staleSessions({ db, files, scope = [], now = Date.now() }) {
  const prefixes = normalizeCwdPrefixes(scope ?? [])
  const knownSizes = settledSizes(db)
  const lastOf = db.prepare('SELECT max(ts) AS t, count(*) AS c FROM entries WHERE sessionId = ?')
  const startOfToday = new Date(now)
  startOfToday.setHours(0, 0, 0, 0)
  const todayMs = startOfToday.getTime()
  const rows = []
  for (const f of files ?? []) {
    if (prefixes.length) {
      const cwd = normalizeCwd(f.cwd ?? '')
      if (!cwd || !prefixes.some((p) => cwd === p || cwd.startsWith(`${p}/`))) continue
    }
    const size = Number(f.size)
    if (knownSizes && Number.isFinite(size) && knownSizes.has(f.id) && knownSizes.get(f.id) === size) continue
    let lastTs = 0
    let count = 0
    try {
      const r = lastOf.get(f.id)
      lastTs = Number(r?.t ?? 0)
      count = Number(r?.c ?? 0)
    } catch {
      continue
    }
    const hostTs = Number(f.mtimeMs) || 0
    // 库里一条都没有时，"比库新多少"没有意义（lastTs = 0 会得出 49 万小时这种鬼数）；
    // 这时量的应该是"宿主这份流水已经静了多久"，否则报警文案与 worst 排序都会被这个假数带跑。
    const gapMs = count === 0 ? Math.max(0, now - hostTs) : hostTs - lastTs
    const level = count === 0
      ? (now - hostTs >= STALE_IDLE_MS ? 'never' : 'ok')
      : (hostTs >= todayMs ? (gapMs > STALE_ACTIVE_MS ? 'active' : 'ok') : (gapMs > STALE_IDLE_MS ? 'idle' : 'ok'))
    if (level === 'ok') continue
    rows.push({ id: f.id, entries: count, lastEntryTs: lastTs, hostTs, gapMs, level })
  }
  rows.sort((a, b) => b.gapMs - a.gapMs)
  return {
    warns: rows,
    worst: rows[0] ?? null,
    thresholds: { activeMs: STALE_ACTIVE_MS, idleMs: STALE_IDLE_MS },
  }
}

/** 四条量的一句话摘要（面板 / diag / 日志共用，避免三处各写一套措辞）。 */
export function summarizeMeter({ gap, daily, backlog, stale }) {
  const lines = []
  if (gap) {
    const rate = (Number(gap.unexplainedRate) * 100).toFixed(2)
    const judge = gap.judged ?? gap.expected
    lines.push(`断采：不可解释 ${gap.unexplained} / 判 ${judge}（${rate}%）${gap.rewritten ? `；改写覆盖 ${gap.rewritten}` : ''}${gap.filtered ? `；策略跳过 ${gap.filtered}` : ''}`)
  }
  if (daily) {
    lines.push(`日增量：今天 live ${daily.today?.live ?? 0} / backfill ${daily.today?.backfill ?? 0}`)
  }
  if (backlog) {
    const p95 = backlog.p95Ms === null ? '-' : `${(backlog.p95Ms / 1000).toFixed(1)}s`
    const ratio = backlog.ratio === null ? '-' : backlog.ratio.toFixed(2)
    lines.push(`堆积比：p95 ${p95} / 270s = ${ratio}${backlog.ratio !== null && backlog.ratio > 1 ? '（超门）' : ''}`)
  }
  if (stale) {
    const worst = stale.worst
    lines.push(worst
      ? `最长未采：${(worst.gapMs / 3600000).toFixed(1)} h（${stale.warns.length} 个会话报警）`
      : '最长未采：无报警')
  }
  return lines
}
