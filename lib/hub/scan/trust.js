/**
 * trust.js —— 出口措辞的采集可信度分档（T-138b / 理念 §4 缝三）。
 *
 * 只回答一个问题：这次"没找到"，能不能说成"库里没有"？
 * 能（ok）→ "扫了 N/M，库里没有。"
 * 不能（unknown）→ "扫了 N/M，库里没有；采集可能不全。"（唯一允许的保守说法）
 *
 * 判据三条，全部达标且**留痕**才给 ok；任一未达标 / 未核 / 指名不了会话 → unknown：
 *   ① 本次查询涉及的会话里，断采不可解释残差为 0；
 *   ② 堆积比 ≤ 1.0；
 *   ③ 最长未采在窗内（无报警）。
 * 另加两条豁免（同一个坑不踩第二次）：
 *   - **活跃窗豁免**：末条消息距今 < 2 h 的会话还在采，残差必不为 0，一律保守档；
 *   - **指名不了会话**：全局查询 / 零候选 / 无显式限定时，即便大盘全绿也只能保守档。
 *
 * 数据来源：`meta` 表的 `last_meter_*`（由 `scripts/meter.mjs` 落账，只读）。
 */

const METER_MAX_AGE_MS = 24 * 3600e3
const ACTIVE_WINDOW_MS = 2 * 3600e3
const BACKLOG_GATE_RATIO = 1

export const TRUST = { OK: 'ok', UNKNOWN: 'unknown' }

/** 读 `last_meter_*` 元数据；缺则空表（不抛）。 */
export function readMeterMeta(db) {
  const out = new Map()
  try {
    for (const r of db.prepare("SELECT key, value FROM meta WHERE key LIKE 'last_meter%'").all()) {
      out.set(String(r.key), String(r.value))
    }
  } catch {
    // 老库没有 meta 表也不能让出口报错：按"没留痕"处理。
  }
  return out
}

/**
 * 判定本次"没找到"能不能说绝对话。
 * @param {import('node:sqlite').DatabaseSync} db
 * @param {{sessions?:string[], now?:number, maxAgeMs?:number, activeWindowMs?:number, meta?:Map<string,string>}} [opts]
 * @returns {{tier:'ok'|'unknown', ok:boolean, reasons:string[], sessions:string[], meteredAt:number}}
 */
export function collectTrust(db, { sessions = [], now = Date.now(), maxAgeMs = METER_MAX_AGE_MS, activeWindowMs = ACTIVE_WINDOW_MS, meta } = {}) {
  const m = meta ?? readMeterMeta(db)
  const reasons = []
  const meteredAt = Number(m.get('last_meter_at') ?? 0)

  if (!meteredAt) reasons.push('no-meter')
  else if (now - meteredAt > maxAgeMs) reasons.push('meter-stale')

  const list = [...new Set((sessions ?? []).map((s) => String(s ?? '').trim()).filter(Boolean))]
  if (list.length === 0) reasons.push('no-session')

  let per = {}
  const raw = m.get('last_meter_sessions')
  if (raw) {
    try { per = JSON.parse(raw) ?? {} } catch { per = {} }
  }
  for (const sid of list) {
    const rec = per[sid]
    if (!rec) { reasons.push('session-unmetered'); continue }
    if (Number(rec.err ?? 0) > 0) { reasons.push('session-error'); continue }
    if (Number(rec.u ?? 0) > 0) reasons.push('session-gap')
    const last = Number(rec.ts ?? 0)
    if (last > 0 && now - last < activeWindowMs) reasons.push('session-active')
  }

  const ratioRaw = m.get('last_meter_backlog_ratio')
  const ratio = ratioRaw === undefined || ratioRaw === '' ? null : Number(ratioRaw)
  const judgeable = m.get('last_meter_backlog_judgeable')
  if (judgeable === undefined) {
    // 老留痕没有这个键：只能按比值保守判。
    if (ratio !== null && Number.isFinite(ratio) && ratio > BACKLOG_GATE_RATIO) reasons.push('backlog-over')
  } else if (judgeable !== '1') {
    // 实时样本不足 100（T-146）：不许说"≤1.0 达标"，也不许说"超门"，只能保守。
    reasons.push('backlog-unjudged')
  } else if (ratio !== null && Number.isFinite(ratio) && ratio > BACKLOG_GATE_RATIO) {
    reasons.push('backlog-over')
  }

  const stale = Number(m.get('last_meter_stale_warns') ?? 0)
  if (stale > 0) reasons.push('stale-warn')

  const tier = reasons.length === 0 ? TRUST.OK : TRUST.UNKNOWN
  return { tier, ok: tier === TRUST.OK, reasons: [...new Set(reasons)], sessions: list, meteredAt }
}

/**
 * "没找到"的唯一允许说法。分档写在措辞里，不许混用。
 *
 * T-97：还要分清「库里没存」与「这轮没召到」——词项索引里查一下就知道。
 * probe 由调用方给（不传＝老口径，只说扫了多少）：
 *   {kind:'absent', term}      词在库里根本不存在 → 才允许说「库里没有这个词」；
 *   {kind:'present', term, df} 词在库里有 N 条，只是这轮没进候选（门槛 / 范围挡的）；
 *   {kind:'hidden'}            外人侧查到词存在但不给数（不泄露隔壁条数）。
 * @param {{scanned:number, total:number, trust:{tier:string}, probe?:{kind:string, term?:string, df?:number}}} input
 */
export function missSentence({ scanned = 0, total = 0, trust, probe } = {}) {
  const head = `扫了 ${Math.max(0, Number(scanned) || 0)}/${Math.max(0, Number(total) || 0)}`
  const tail = trust?.tier === TRUST.OK ? '' : '；采集可能不全'
  if (probe?.kind === 'absent') {
    return `${head}，库里没有这个词${tail}。`
  }
  if (probe?.kind === 'present') {
    const df = Math.max(0, Number(probe.df) || 0)
    const word = String(probe.term ?? '').trim()
    const w = word ? `提到「${word}」的 ${df} 条` : `相关条目 ${df} 条`
    return `${head}，库里有${w}，但这轮没召到（门槛或范围挡的）${tail}。`
  }
  if (probe?.kind === 'hidden') {
    return `${head}，这轮没召到${tail}。`
  }
  return trust?.tier === TRUST.OK ? `${head}，库里没有。` : `${head}，库里没有；采集可能不全。`
}
