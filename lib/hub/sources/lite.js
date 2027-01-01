/**
 * sources/lite.js —— lite 源适配器：观隙专用只读事实口（只转发户枢出货段结论）。
 *
 * 规矩 4 / 阶段 4 户枢收口：
 *   - 结论一律问户枢（store/hinge/serve）：days（按归一化 cwd 数有会话的日期与条数，不读正文）、
 *     sessionInfo（会话出生目录与跨度）、lastWrite / scan（手写本落笔日 / 已落笔日期集）、
 *     knownHerSessions（她自己的会话集合）；hub 不自己解析日期、不重算、不直读 frames；
 *   - 本文件只做入参整形与 hub 返回包封（{ok,source,days,lastWrite,scan,error}）；入口真值表 /
 *     判权在 hub/index.js，本文件不判权；
 *   - sessionInfoFact / knownHerSessionsFact / lastWriteFact / scanFact 是给断档提醒（gapwatch）
 *     与观隙适配层用的只读事实函数：断档提醒连群会话也要提醒（只进她自己的上下文），
 *     不走 recall 的取数入口门；是否可用由调用方场景决定。
 */

import { days, sessionInfo, lastWrite as serveLastWrite, scan as serveScan, knownHerSessions } from '../store-port.js'

/**
 * 会话 → 帧库里的出生目录与历史跨度（只读结论，问户枢出货段）。找不到 / 库不可用回 null。
 * @param {{db?:object, dbPath?:string, sessionId?:string}} input
 */
export function sessionInfoFact(input = {}) {
  return sessionInfo({ db: input?.db, dbPath: input?.dbPath, sessionId: input?.sessionId })
}

/**
 * 按日期数有会话的帧（不读正文，不过滤群私）。库不可用 / 查询失败抛 Error('日期取不到')；
 * cwd 为空抛 Error('取不到当前目录')。
 * @param {{db?:object, dbPath?:string, cwd?:string, since?:string, until?:string}} input
 */
export function daysFact(input = {}) {
  return days({
    db: input?.db,
    dbPath: input?.dbPath,
    cwd: input?.cwd,
    since: input?.since,
    until: input?.until,
  })
}

/** 「这一间最后落笔是哪天」：转发户枢出货段结论（hub lite 只转发；track:'diary' 时按日记算）。 */
export function lastWriteFact(input = {}) {
  const room = input?.room ?? input?.audience?.room ?? null
  if (!room || typeof room !== 'object') return { ok: false, error: 'unconfigured' }
  return serveLastWrite(room, { today: input?.today ?? '', timeZone: input?.timeZone ?? '', track: input?.track ?? '' })
}

/** 「哪些日期已落账」：转发户枢出货段结论（hub lite 只转发）。 */
export function scanFact(input = {}) {
  const room = input?.room ?? input?.audience?.room ?? null
  if (!room || typeof room !== 'object') return { ok: false, error: 'unconfigured' }
  return serveScan(room, { today: input?.today ?? '', timeZone: input?.timeZone ?? '' })
}

/** fish 落盘台账里「她自己的会话」集合：转发户枢出货段结论（只读、容错）。 */
export function knownHerSessionsFact(paths = {}) {
  return knownHerSessions(paths)
}

/**
 * lite 源唯一取数入口（由 hub/index.js 调用；入口已过受众门）。
 * 入参：{ action?:'days'|'lastWrite'|'scan', cwd, audience, room, db, dbPath, since, until, today, timeZone }
 */
export function recall(input = {}) {
  const action = String(input.action ?? '').trim().toLowerCase()
  if (action === 'lastwrite' || action === 'last-write' || action === 'write' || action === 'ledger') {
    return {
      ok: true,
      source: 'lite',
      lastWrite: lastWriteFact({
        room: input.room ?? input.audience?.room ?? null,
        today: input.today ?? '',
        timeZone: input.timeZone ?? '',
      }),
    }
  }
  if (action === 'scan' || action === 'written') {
    return {
      ok: true,
      source: 'lite',
      scan: scanFact({
        room: input.room ?? input.audience?.room ?? null,
        today: input.today ?? '',
        timeZone: input.timeZone ?? '',
      }),
    }
  }
  const cwd = input.cwd ?? input.audience?.cwd ?? input.room?.cwd
  try {
    const list = daysFact({ db: input.db, dbPath: input.dbPath, cwd, since: input.since, until: input.until })
    return { ok: true, source: 'lite', days: list }
  } catch (error) {
    const message = String(error?.message ?? '')
    return { ok: false, error: message === '取不到当前目录' ? '取不到当前目录' : '日期取不到' }
  }
}
