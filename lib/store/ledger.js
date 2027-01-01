/**
 * recall.js —— 复现回声（B1）：同一条记忆被反复调取则抬一点权重。
 *
 * - 本地持久化到 recalls 表，不回写本体 events / 他方库。
 * - 只数 3τ 滑动窗口内的复现次数；τ=14 天，窗口 3τ=42 天（D14 起步，待标定）。
 * - 首版本体计数只作旁参叠加的接口预留；心海本地一套权重单独标定，不与本体混淆。
 * - boost 只作软重排压力，不硬过滤（O-17）。
 */

import { randomUUID } from 'node:crypto'

const DAY_MS = 24 * 60 * 60 * 1000
/** 复现几次封顶到 1.0（起步值，待真机标定）。 */
const CAP_HITS = 3

/** 记一次复现；同 refType/refId/at 幂等去重。 */
export function recordRecall(db, refType, refId, at = Date.now()) {
  db.prepare('INSERT OR IGNORE INTO recalls(refType, refId, at) VALUES(?, ?, ?)').run(
    refType,
    refId,
    at,
  )
}

/** 窗口内复现次数。 */
export function recallCount(db, refType, refId, since) {
  const row = db
    .prepare('SELECT COUNT(*) c FROM recalls WHERE refType = ? AND refId = ? AND at >= ?')
    .get(refType, refId, since)
  return row?.c ?? 0
}

/**
 * 复现回声分量：窗口内次数压到 [0,1]。
 * @param {{tauDays:number, windowTau:number}} recallOpts
 */
export function recallBoost(db, refType, refId, recallOpts, now = Date.now()) {
  const tauDays = recallOpts.tauDays ?? 14
  const windowTau = recallOpts.windowTau ?? 3
  const since = now - tauDays * windowTau * DAY_MS
  const n = recallCount(db, refType, refId, since)
  return Math.min(1, n / CAP_HITS)
}

// ── 流水写入（阶段 2 入口收口：recalls / usage_samples / query_log 等流水唯一写者） ──
// hub 只读；需要记流水时一律调这里，不直接写库。
// 阶段 4 户枢收口：写 frames / entries / block_notes 的管理口已收进户枢
// （hinge/process/admin.js 的 reassignSessionCwd / setEntryTags；hinge/derive/block-notes.js 的 upsertBlockNotes）。

/**
 * 取 / 首启写匿名 visitor id（meta.visitor_id）。读失败 / 写失败回 'anon'，不抛。
 * @param {object} db
 * @returns {string}
 */
export function ensureVisitorId(db) {
  try {
    const row = db.prepare('SELECT value FROM meta WHERE key = ?').get('visitor_id')
    if (row?.value) return row.value
    const id = randomUUID()
    db.prepare(
      'INSERT INTO meta (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value',
    ).run('visitor_id', id)
    return id
  } catch {
    return 'anon'
  }
}

/** usage_samples 作用域键：空值归到显式 default，不让旧 NULL 行混入新轨迹。 */
function normalizeUsageScopeKey(scopeKey) {
  return String(scopeKey ?? '').trim() || 'default'
}

/** 同一调用作用域的上一条 find 样本（用于画同一 trace 的轮次）；无表 / 无行回 null。 */
export function latestFindSample(db, scopeKey) {
  const scope = normalizeUsageScopeKey(scopeKey)
  try {
    return db
      .prepare("SELECT id, trace_id, round, at FROM usage_samples WHERE action = 'find' AND scope_key = ? ORDER BY id DESC LIMIT 1")
      .get(scope)
  } catch {
    return null
  }
}

/**
 * 记一条 usage_samples 样本；失败回 null。
 * @param {object} db
 * @param {{at:number, visitorId:string, traceId:string, round:number, action?:string,
 *   termCount:number, uniqueLen:number, hitCount:number, candidateK:number,
 *   top3Json:string, latencyMs:number, termsJson?:string|null, openRank?:number|null, scopeKey?:string}} row
 * @returns {number|null}
 */
export function insertUsageSample(db, row) {
  try {
    const scope = normalizeUsageScopeKey(row.scopeKey)
    const res = db.prepare(
      `INSERT INTO usage_samples
        (at, visitor_id, trace_id, round, action, term_count, unique_len, hit_count, candidate_k, top3, open_rank, latency_ms, terms, scope_key, adopted)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    ).run(
      row.at,
      row.visitorId,
      row.traceId,
      row.round,
      row.action ?? 'find',
      row.termCount,
      row.uniqueLen,
      row.hitCount,
      row.candidateK,
      row.top3Json,
      row.openRank ?? null,
      row.latencyMs,
      row.termsJson ?? null,
      scope,
      row.adopted ?? null,
    )
    return Number(res.lastInsertRowid)
  } catch {
    return null
  }
}

/** 同一作用域里最近一条 open_rank 仍为空的 find 样本 id；无表 / 无行回 null。 */
export function latestOpenFindSampleId(db, scopeKey) {
  const scope = normalizeUsageScopeKey(scopeKey)
  try {
    const row = db
      .prepare("SELECT id FROM usage_samples WHERE action = 'find' AND open_rank IS NULL AND scope_key = ? ORDER BY id DESC LIMIT 1")
      .get(scope)
    return row?.id ?? null
  } catch {
    return null
  }
}

/** read 回填某条 find 样本的打开位次；失败不抛（不阻主流程）。开了位次即视为模型沿用了召回（T-172）。 */
export function setUsageOpenRank(db, sampleId, rank) {
  try {
    db.prepare('UPDATE usage_samples SET open_rank = ?, adopted = ? WHERE id = ?').run(rank, 1, sampleId)
    return true
  } catch {
    return false
  }
}

/**
 * T-172 弱信号：同一序列里又换词重查，把上一条还没定案的 find 标成「没沿用」。
 *
 * - 只动同一 trace、上一条、adopted 仍为空的 find 行；已点开（adopted=1）或已标过的不覆盖。
 * - 失败不抛：只是趋势记账，不能拖累检索。
 * @param {object} db
 * @param {string} traceId
 * @returns {boolean}
 */
export function markPrevFindRetried(db, traceId) {
  if (!traceId) return false
  try {
    db.prepare(
      `UPDATE usage_samples SET adopted = 0
        WHERE id = (SELECT id FROM usage_samples
                    WHERE trace_id = ? AND action = 'find' AND adopted IS NULL
                    ORDER BY id DESC LIMIT 1)`,
    ).run(traceId)
    return true
  } catch {
    return false
  }
}
