/**
 * action-scope.js —— 动作面共用的作用域统计、规模文案、采集范围对照与同步台账。
 * 从 actions.js 原样拆出；只读库，不执行动作、不写状态。
 */

import { SIDE } from './audience.js'
import { sanitize } from './scan/excerpt.js'
import { parseEntryFilters, applyEntryFilters } from './filters.js'
import { pushDateConds, scopeClause } from './action-params.js'
import { committedOnly, GUEST_GROUP_EVIDENCE_SQL, visibilityGate, sessionPrefix } from './access-gate.js'

/** 当前作用域库规模：committed 非空条目数 + 日期范围。
 * 空结果时回一行，让调用方分清「库里没有」还是「没搜对词」（D.5 memory blindness 最省的一招）。
 */
function scopeStats(db, args, timeZone = '') {
  const scope = scopeClause(args)
  const filters = parseEntryFilters(args, timeZone)
  const hasSession = !!args?.session
  const hasSince = !!args?.since
  const hasUntil = !!args?.until
  // T-56：kind / from / to 也是过滤收窄，不能误复用未过滤的 cwd 总览。
  const hasEntryFilter = filters.ok && (!!filters.kind || filters.fromTs !== null || filters.toTs !== null)
  // session / 过滤属本次作用域收窄；目录墙（scope.clause）不计入此收窄。
  const scopedNarrow = hasSession || hasSince || hasUntil || hasEntryFilter

  const bodySql = (where, withRange) => withRange
    ? `SELECT COUNT(*) c, MIN(e.date) mn, MAX(e.date) mx
         FROM entries e JOIN frames f ON f.frameId = e.frameId
        WHERE e.tombstone = 0 AND e.textNorm != '' AND ${where}`
    : `SELECT COUNT(*) c FROM entries e JOIN frames f ON f.frameId = e.frameId
        WHERE e.tombstone = 0 AND e.textNorm != '' AND ${where}`
  const shellSql = (where) => `SELECT COUNT(*) c FROM entries e JOIN frames f ON f.frameId = e.frameId
        WHERE e.tombstone = 0 AND e.textNorm = '' AND e.hasThinking = 1 AND ${where}`

  // 全库 committed 口径（正文附带日期范围，供无目录墙 / 无收窄时复用给本次作用域）。
  const allRow = db.prepare(bodySql(committedOnly, true)).get()
  const allShellRow = db.prepare(shellSql(committedOnly)).get()

  // 当前 cwd 墙口径；无目录墙时复用全库。正文带日期范围，供本次作用域复用。
  let cwdRow, cwdShellRow
  if (scope.clause) {
    const cwdWhere = `${committedOnly} AND ${scope.clause}`
    cwdRow = db.prepare(bodySql(cwdWhere, true)).get(...scope.params)
    cwdShellRow = db.prepare(shellSql(cwdWhere)).get(...scope.params)
  } else {
    cwdRow = allRow
    cwdShellRow = allShellRow
  }

  // 本次作用域：无 session / 日期收窄时口径同 cwd，直接复用；否则独立按作用域查。
  // 同目录被 session / 日期收窄掉的条目不算隔壁——没跨墙，只是本次没选中。
  let row, shellRow
  if (!scopedNarrow) {
    row = cwdRow
    shellRow = cwdShellRow
  } else {
    const whereParts = [committedOnly]
    const params = []
    // 会话 / 日期按出口同一口径收窄：短号前缀认，日期只给月日就只比月日。
    if (hasSession) { whereParts.push('e.sessionId LIKE ?'); params.push(`${sessionPrefix(args.session)}%`) }
    if (scope.clause) { whereParts.push(scope.clause); params.push(...scope.params) }
    pushDateConds(whereParts, params, args)
    if (filters.ok) applyEntryFilters(whereParts, params, filters, 'e')
    const where = whereParts.join(' AND ')
    row = db.prepare(bodySql(where, true)).get(...params)
    shellRow = db.prepare(shellSql(where)).get(...params)
  }

  const count = Number(row?.c ?? 0)
  const shell = Number(shellRow?.c ?? 0)
  const totalAll = Number(allRow?.c ?? 0)
  const inCwd = Number(cwdRow?.c ?? 0)
  const outsideBody = Math.max(0, totalAll - inCwd)
  const outsideShell = Math.max(0, Number(allShellRow?.c ?? 0) - Number(cwdShellRow?.c ?? 0))
  const outsideTotal = outsideBody + outsideShell
  const range = count > 0 ? `${row.mn} ~ ${row.mx}` : ''
  return { count, shell, range, totalAll, inCwd, outside: outsideBody, outsideShell, outsideTotal }
}

/**
 * 外人侧可见规模（P0-2）：只数「当前这个群 + 身份可见（heard）」的条目。
 *
 * 原来外人侧也走 scopeStats：那一版算的是全库条数、隔壁条数、壳条数——外人看得见规模
 * 就等于看得见"别处还有多少东西"。这里只回自己的口径，隔壁一律 0（不报）。
 */
function guestScopeStats(db, audience, args = null, timeZone = '') {
  const sid = String(audience?.sessionId ?? '')
  const zero = { count: 0, shell: 0, range: '', totalAll: 0, inCwd: 0, outside: 0, outsideShell: 0, outsideTotal: 0 }
  if (!sid) return zero
  try {
    const isVisible = visibilityGate(db, audience)
    const where = ["e.tombstone = 0", "e.textNorm != ''", "e.identity = 'heard'", 'e.sessionId = ?', GUEST_GROUP_EVIDENCE_SQL]
    const params = [sid]
    if (args) {
      const filters = parseEntryFilters(args, timeZone)
      if (!filters.ok) return zero
      pushDateConds(where, params, args)
      applyEntryFilters(where, params, filters, 'e')
    }
    const rows = db
      .prepare(
        `SELECT e.date, e.sessionId, e.identity, e.userId, e.mentionedUserIds, e.tombstone,
                CASE WHEN json_valid(e.tags) THEN json_extract(e.tags, '$.groupEnvelope') END AS groupEnvelope,
                f.scene, f.cwd
           FROM entries e JOIN frames f ON f.frameId = e.frameId
          WHERE ${where.join(' AND ')}`,
      )
      .all(...params)
    // R-12：规模只能从当前受众实际看得见的条目算；黑名单 / 身份墙 / 目录墙先过滤。
    const visible = rows.filter((r) => r.cwd && isVisible(r))
    const c = visible.length
    let mn = '', mx = ''
    for (const r of visible) { if (!mn || r.date < mn) mn = r.date; if (!mx || r.date > mx) mx = r.date }
    return { ...zero, count: c, totalAll: c, inCwd: c, range: c > 0 ? `${mn} ~ ${mx}` : '' }
  } catch {
    return zero
  }
}

/**
 * 本次查询涉及的会话（出口措辞的判定粒度是会话，不是大盘）：
 * 显式 `session=` > 外人侧当前群会话 > 命中条目所在会话（取前 5 个）。
 * 一个都指名不了 → 返回空，由 trust 判 `no-session` 走保守档。
 */
function involvedSessions({ audience, sessionId, result }) {
  if (sessionId) return [sessionId]
  if (audience?.side === SIDE.GUEST) return [audience.sessionId].filter(Boolean)
  const fromHits = [...new Set((result?.hits ?? []).map((h) => String(h?.sessionId ?? '')).filter(Boolean))]
  return fromHits.slice(0, 5)
}

/** 规模提示行；count=0 时若全库另有归档，仍要标出隔壁条数，避免把隔离当成「没有」。 */function scopeLine(stats, { verbose = false } = {}) {
  const outsideBody = stats.outside ?? 0
  const outsideShell = stats.outsideShell ?? 0
  const outsideTotal = stats.outsideTotal ?? outsideBody
  let outside = ''
  if (outsideTotal > 0) {
    const split = outsideShell > 0 ? `（正文 ${outsideBody} / 壳 ${outsideShell}）` : ''
    outside = `；隔壁 ${outsideTotal} 条${split}，不参与检索`
  }
  if (stats.count > 0) {
    const shell = stats.shell > 0 ? `，壳 ${stats.shell}` : ''
    // 有命中：只留短规模；隔壁解释仅在 verbose（state 总览）时附，日常 list/find 不铺。
    const outsidePart = verbose ? outside : ''
    const rangePart = stats.range ? ` · ${stats.range}` : ''
    return `（${stats.count} 条${shell}${outsidePart}${rangePart}）`
  }
  if (stats.totalAll > 0) {
    return `（本目录无归档${outside}）`
  }
  return '（库内无归档）'
}

/**
 * T-82 范围对照：采集边界（collect.scope）与检索白名单（workspace.allowlist）各管各的，
 * 出口把两边的差说出来，省得"这条怎么采进来了却搜不到 / 那条怎么根本没进库"只能靠猜。
 * 只在 state 总览（主人侧、无 entry 参数）出这一行。
 */
function scopeContrast(db, cfg = {}, args = null) {
  const collect = (Array.isArray(cfg?.collect?.scope) ? cfg.collect.scope : []).filter(Boolean)
  const effectiveAllow = Array.isArray(args?.__workspaceAllowlist) ? args.__workspaceAllowlist : cfg?.workspace?.allowlist
  const allow = (Array.isArray(effectiveAllow) ? effectiveAllow : []).filter(Boolean)
  const norm = (p) => String(p ?? '').replace(/[\\/]+/g, '\\').replace(/\\+$/, '').toLowerCase()
  const covered = (list, p) => list.some((x) => p === x || p.startsWith(`${x}\\`))
  const collectN = collect.map(norm)
  const allowN = allow.map(norm)
  const short = (p) => {
    const seg = norm(p).split('\\').filter(Boolean)
    return seg.slice(-2).join('\\') || String(p)
  }
  let cwds = []
  try {
    cwds = db.prepare("SELECT DISTINCT cwd AS c FROM frames WHERE cwd IS NOT NULL AND cwd != ''").all()
      .map((r) => String(r.c)).filter(Boolean)
  } catch {
    /* 老库无 cwd 列：只报两边配置，不报库内分布 */
  }
  const seen = cwds.length ? cwds.filter((c) => covered(allowN, norm(c))).length : null
  const parts = [`范围：采集 ${collect.length} 段 / 检索 ${allow.length} 段`]
  if (cwds.length) {
    parts.push(
      allow.length
        ? `库内 ${cwds.length} 个目录，检索可翻 ${seen} 个`
        : `库内 ${cwds.length} 个目录，检索只当前目录`,
    )
  }
  const onlyCollect = collect.filter((p, i) => !covered(allowN, collectN[i]))
  const onlyAllow = allow.filter((p, i) => !covered(collectN, allowN[i]))
  if (onlyCollect.length) parts.push(`仅采不查：${onlyCollect.slice(0, 2).map(short).join('、')}${onlyCollect.length > 2 ? ' 等' : ''}`)
  if (onlyAllow.length) parts.push(`仅查不采：${onlyAllow.slice(0, 2).map(short).join('、')}${onlyAllow.length > 2 ? ' 等' : ''}`)
  if (!collect.length && !allow.length) parts.push('两边都跟当前目录，默认一致')
  return parts.join('；')
}

/** 滞后人性化：刚刚 / N 分钟前 / N 小时前 / N 天前；时间戳缺失回中性提示。 */
function lagLabel(ms) {
  if (!Number.isFinite(ms) || ms < 0) return '时间戳缺失'
  const min = Math.floor(ms / 60000)
  if (min < 1) return '刚刚'
  if (min < 60) return `${min} 分钟前`
  const h = Math.floor(min / 60)
  if (h < 24) return `${h} 小时前`
  return `${Math.floor(h / 24)} 天前`
}

/**
 * 采集批次台账（T-30）：最近一批状态 / 滞后，pending / failed 计数。
 * 查不到批次表回 null，不挂同步行；查询失败静默降级，不阻断 state。
 */
function syncLedger(db) {
  try {
    const latest = db.prepare(
      `SELECT status, reason, updatedAt FROM ingest_batches ORDER BY updatedAt DESC LIMIT 1`,
    ).get()
    if (!latest) return null
    const pending = Number(db.prepare(`SELECT COUNT(*) c FROM ingest_batches WHERE status='pending'`).get()?.c ?? 0)
    const failed = Number(db.prepare(`SELECT COUNT(*) c FROM ingest_batches WHERE status='failed'`).get()?.c ?? 0)
    return { latest, pending, failed }
  } catch {
    return null
  }
}

/** 同步台账行：最近一批 + 未完成计数；空库时分清「还没同步到」与「库里确实没有」。 */
function syncLine(stats, ledger) {
  if (!ledger?.latest) return ''
  const lag = lagLabel(Date.now() - Number(ledger.latest.updatedAt))
  const reason = sanitize(String(ledger.latest.reason ?? '')).slice(0, 40)
  const statusText = ledger.latest.status === 'failed'
    ? `失败${reason ? `（${reason}）` : ''}`
    : String(ledger.latest.status ?? '?')
  const tail = []
  if (ledger.pending > 0) tail.push(`待同步 ${ledger.pending}`)
  if (ledger.failed > 0) tail.push(`失败 ${ledger.failed}`)
  let line = `同步：最近一批 ${lag} · ${statusText}`
  if (tail.length) line += `；${tail.join('、')}`
  if (stats.count === 0) {
    line += (ledger.pending > 0 || ledger.failed > 0)
      ? '；还没同步到，不等于库里没有。'
      : '；本目录已 committed，库里确实没有。'
  }
  return line
}

export { scopeStats, guestScopeStats, involvedSessions, scopeLine, scopeContrast, syncLedger, syncLine }
