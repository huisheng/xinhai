/**
 * seam/actions.js —— 观隙四动作的接口与分发（C：books / books read 接手写本库；gaps / brief 已接真）。
 *
 *   - books / books read → 过房间 + 群私门后经 adapt 调溯流 books 源（读手写本库）：
 *     列本屋手写本 / 读一篇（本地优先，本地没了读库副本并标「来自库」）；库没建 / 读不出回明确错误
 *   - gaps  → 有会话没落账的日期（adapt.days 只数不读 ∩ 账本落账日期；只报最后落笔之后、
 *     今天之前的日子，最多 30 条）
 *   - brief → 一行路标：上次落笔 + 可以先读哪几篇（不写「上次说话」）
 *   - 其余（含 search） → 「没有这个动作」（不查库、不转发、不提示去哪查）
 *
 * 判群私：本次会话 sessionId → adapt.sessionWorld（frames.channel → frames.scene，同受众世界口径）；
 * group 或判不出 → 拒「手写本是私账，这里不翻」；库开不了/锁死 → 「日期取不到」。
 * 观隙放行名单（2026-12-21，配置单源）：`seam.seamAllow` 里的群号视同私聊放行；只认群号，
 * 出厂为空 = 不放开。群锁（把这些群钉死成群）在 `audience.groupLock`，属世界判定侧，不在这里。
 *
 * 返回契约：成功 `{ok:true, action, room, items:[...], note}`；失败 `{ok:false, error}`（一句话）。
 * 不混排：手写本结果永远独一个数组。本文件不写任何库、不写配置，读盘 / 读库都经 adapt / store。
 */

import {
  isYmd, parseYmd, roomOfCwd, ymdOf, parseChannel,
  lastWriteFact as readLastWrite, scanFact as readScan,
} from './runtime-port.js'

export const SEAM_ACTIONS = Object.freeze(['books', 'books read', 'gaps', 'brief'])
export const NOT_READY_BOOKS = '手写本通道未就绪'
export const NO_SUCH_ACTION = '没有这个动作'
export const PRIVATE_ONLY = '手写本是私账，这里不翻'
const ERR_NO_CWD = '取不到当前目录'
const ERR_NOT_ROOM = '这不是任何一间屋'
const ERR_NO_LEDGER = '该房间未配置账本目录'
const ERR_LEDGER_UNREADABLE = '读不出账本'
const ERR_NO_DATES = '日期取不到'
const ERR_GENERIC = '手写本暂时看不到'
const DEFAULT_BRIEF_HINT = '上次落笔 {date}，可以先读 {books}'
const MAX_GAP_ITEMS = 30
const MAX_BRIEF_BOOKS = 2

/** 从工具 exec / 会话对象取 cwd（与心海 currentCwdOf 同口径）。 */
export function execCwdOf(exec) {
  return String(
    exec?.agent?.session?.header?.cwd ??
      exec?.agent?.session?.cwd ??
      exec?.session?.header?.cwd ??
      exec?.session?.cwd ??
      '',
  ).trim()
}

/** 从工具 exec / 会话对象取 sessionId（与 world.sessionIdOfExec 同口径）。 */
export function execSessionIdOf(exec) {
  const session = exec?.agent?.session ?? exec?.session ?? null
  return String(exec?.sessionId ?? session?.header?.id ?? session?.id ?? '').trim()
}

function baseName(file) {
  const s = String(file ?? '').replace(/\\/g, '/')
  const last = s.split('/').filter(Boolean).pop() || ''
  return last.replace(/\.md$/i, '')
}

function briefDateText(date, today) {
  const a = parseYmd(date)
  const b = parseYmd(today)
  if (!a || !b) return date
  return a.y === b.y ? `${a.m}-${a.d}` : date
}

/**
 * brief 的「可以先读哪几篇」（手写本库未建时从本地账本 + rooms[].books 白名单取）：
 *   1. 账本里最新落笔的那一篇（daily-files 取最新日文件名；single-file 取账本名）；
 *   2. 再按配置顺序补 rooms[].books 里的手写本；
 * 去重，最多 MAX_BRIEF_BOOKS 篇。账本为空时只列白名单；两边都没有返回空数组。
 */
function pickBriefBooks(room, lw) {
  const out = []
  const add = (value) => {
    const name = String(value ?? '').trim()
    if (!name || out.includes(name)) return
    out.push(name)
  }
  if (lw?.ok === true && isYmd(lw.date)) {
    const latest = lw.source === 'single-file' || room?.form === 'single-file'
      ? baseName(room?.ledger)
      : baseName(lw.file) || lw.date
    add(latest)
  }
  if (Array.isArray(room?.books)) {
    for (const book of room.books) add(baseName(book))
  }
  return out.slice(0, MAX_BRIEF_BOOKS)
}

/** 账本读不出时的统一文案；`empty` 不算错误。 */
function ledgerErrorText(error) {
  if (error === 'unconfigured') return ERR_NO_LEDGER
  return ERR_LEDGER_UNREADABLE
}

/** 把 adapt 的 books / book 结果折成观隙输出契约（不混排，失败保留 note）。 */
function finalizeBooksResult(action, room, res) {
  if (!res || typeof res !== 'object') return { ok: false, error: NOT_READY_BOOKS }
  if (res.ok !== true) {
    const out = { ok: false, error: String(res.error || NOT_READY_BOOKS) }
    if (typeof res.note === 'string' && res.note) out.note = res.note
    return out
  }
  const items = Array.isArray(res.items) ? res.items : []
  const out = { ok: true, action, room: room.name, items }
  if (typeof res.note === 'string' && res.note) out.note = res.note
  if (action === 'books read') {
    if (typeof res.text === 'string') out.text = res.text
    if (res.source) out.source = res.source
    if (res.name) out.name = res.name
    if (res.date) out.date = res.date
    if (typeof res.present === 'boolean') out.present = res.present
    if (typeof res.size === 'number') out.size = res.size
  }
  return out
}

/**
 * 统一动作入口（工具面 / 未来面板通道共用）。
 * @param {{action?:string, args?:object, seam?:object, adapter?:object, paths?:object, exec?:object, today?:string, now?:Date|number}} input
 */
export function runSeamAction(input = {}) {
  const action = typeof input?.action === 'string' ? input.action.trim() : ''
  const fail = (error) => ({ ok: false, error })
  if (!SEAM_ACTIONS.includes(action)) return fail(NO_SUCH_ACTION)
  try {
    const seam = input?.seam && typeof input.seam === 'object' ? input.seam : null
    const adapter = input?.adapter && typeof input.adapter === 'object' ? input.adapter : null
    const exec = input?.exec ?? null
    const timeZone = String(input?.paths?.timeZone ?? '')
    const now = input?.now ?? new Date()
    const today = isYmd(input?.today) ? input.today : ymdOf(now, timeZone)

    // 1) cwd → 房间（拿不到 cwd / 落不进就拒，不猜默认屋）
    const cwd = execCwdOf(exec)
    if (!cwd) return fail(ERR_NO_CWD)
    const room = roomOfCwd(cwd, { rooms: Array.isArray(seam?.rooms) ? seam.rooms : [] })
    if (!room) return fail(ERR_NOT_ROOM)

    // 2) 判群私：会话 → frames.channel → frames.scene；只开私聊，判不出也拒。
    //    会话 id 判不出（拿不到）按「判不出」拒；库读不出/锁死才回「日期取不到」。
    const sessionId = execSessionIdOf(exec)
    let world = null
    if (sessionId) {
      if (typeof adapter?.sessionWorld !== 'function') return fail(ERR_NO_DATES)
      try {
        world = adapter.sessionWorld(sessionId)
      } catch {
        return fail(ERR_NO_DATES)
      }
      if (!world) return fail(ERR_NO_DATES)
      if (world.ok === false) return fail(ERR_NO_DATES)
    }
    if (world?.world !== 'private') {
      // 观隙放行名单（2026-12-21）：只认群号，认不出群号就一律按群世界拒。
      // 写在 seam.seamAllow 里的群视同私聊读手写本；没写进去的群照旧拒。
      const ch = parseChannel(String(world?.channel ?? ''))
      const groupId = ch.world === 'group' && ch.id && ch.id !== 'unknown' ? ch.id : ''
      const allow = Array.isArray(seam?.seamAllow) ? seam.seamAllow.map((v) => String(v ?? '').trim()) : []
      if (!groupId || !allow.includes(groupId)) return fail(PRIVATE_ONLY)
    }

    if (action === 'books' || action === 'books read') {
      const fn = action === 'books' ? adapter?.books : adapter?.book
      if (typeof fn !== 'function') return fail(NOT_READY_BOOKS)
      const args = input?.args && typeof input.args === 'object' ? input.args : {}
      const query = {
        room,
        cwd: room.cwd,
        dateRange: args.dateRange ?? input?.dateRange,
        name: args.name,
        date: args.date,
        now,
        today,
        timeZone,
      }
      let res
      try {
        res = fn(query)
      } catch (error) {
        const message = String(error?.message ?? '')
        if (message === NOT_READY_BOOKS || message === ERR_NO_DATES || message === ERR_NOT_ROOM) return fail(message)
        return fail(ERR_GENERIC)
      }
      if (res && typeof res.then === 'function') {
        return res.then(
          (value) => finalizeBooksResult(action, room, value),
          () => fail(ERR_GENERIC),
        )
      }
      return finalizeBooksResult(action, room, res)
    }

    // 3) 账本路径未配：只回未配置，不列全缺口 / 不猜日期。
    if (!room.ledger) return fail(ERR_NO_LEDGER)

    if (action === 'gaps') {
      // 有会话的日期（库不可用 / 锁死 → 日期取不到）
      let dayData = null
      try {
        dayData = typeof adapter.days === 'function' ? adapter.days({ cwd: room.cwd, room }) : null
      } catch {
        return fail(ERR_NO_DATES)
      }
      if (!dayData || !Array.isArray(dayData.days)) return fail(ERR_NO_DATES)

      // 有落账的日期：经 adapter（hub lite）取；fake adapter 未提供时退 hub 事实口
      let written = null
      try {
        written = typeof adapter?.scan === 'function'
          ? adapter.scan(room, { today, timeZone })
          : readScan({ room, today, timeZone })
      } catch {
        written = { ok: false, error: 'unreadable' }
      }
      if (!written?.ok) return fail(ledgerErrorText(written?.error))
      const writtenSet = new Set(written.dates)

      // 水位线（2026-12-21 定口径）：缺口只报「最后一次落笔之后、今天之前」的会话日。
      // 落笔之前那些天一律不再翻出来（以前漏的就漏，事后补写也不改历史判定）；
      // 今天还没到写它的时候，同样不算缺口。账本空（取不到落笔日）时水位为空，仍只报今天以前的。
      let markLW = null
      try {
        markLW = typeof adapter?.lastWrite === 'function'
          ? adapter.lastWrite(room, { today, timeZone })
          : readLastWrite({ room, today, timeZone })
      } catch {
        markLW = { ok: false, error: 'unreadable' }
      }
      if (markLW?.ok === false && markLW.error === 'unreadable') return fail(ERR_LEDGER_UNREADABLE)
      const mark = markLW?.ok === true && isYmd(markLW.date) ? markLW.date : ''

      const gaps = dayData.days
        .filter((d) => d && isYmd(d.date) && !writtenSet.has(d.date))
        .filter((d) => (mark ? d.date > mark : true) && (!today || d.date < today))
        .sort((a, b) => (a.date < b.date ? -1 : a.date > b.date ? 1 : 0))
      const total = gaps.length
      const shown = total > MAX_GAP_ITEMS ? gaps.slice(total - MAX_GAP_ITEMS) : gaps
      const items = shown.map((d) => ({
        date: d.date,
        entries: Number(d.entries ?? d.frames ?? 0),
        frames: Number(d.frames ?? d.entries ?? 0),
        source: 'sessions',
      }))
      const note = total === 0
        ? '没有缺口'
        : `有会话没落账 ${total} 天${total > MAX_GAP_ITEMS ? `（只列最近 ${MAX_GAP_ITEMS} 天）` : ''}：${shown.map((d) => d.date).join('、')}`
      return { ok: true, action: 'gaps', room: room.name, items, note }
    }

    // action === 'brief'
    let lw = null
    try {
      lw = typeof adapter?.lastWrite === 'function'
        ? adapter.lastWrite(room, { today, timeZone })
        : readLastWrite({ room, today, timeZone })
    } catch {
      lw = { ok: false, error: 'unreadable' }
    }
    if (lw?.ok === false && lw.error === 'unreadable') return fail(ERR_LEDGER_UNREADABLE)
    const hasDate = lw?.ok === true && isYmd(lw.date)
    if (!hasDate) {
      // 最后一次落笔取不到（空账本 / 认不出日期）：回「这边没记录」，不拿白名单硬凑。
      return { ok: true, action: 'brief', room: room.name, items: [], note: '这边没记录' }
    }
    const books = pickBriefBooks(room, lw)
    const dateText = briefDateText(lw.date, today)
    const booksText = books.map((name) => `《${name}》`).join('')
    const hint = typeof room.briefHint === 'string' && room.briefHint.trim() ? room.briefHint.trim() : DEFAULT_BRIEF_HINT
    const note = books.length > 0
      ? hint.replaceAll('{date}', dateText).replaceAll('{books}', booksText).replace(/\s+《/g, '《')
      : `上次落笔 ${dateText}`
    return { ok: true, action: 'brief', room: room.name, items: [], note }
  } catch {
    return fail(ERR_GENERIC)
  }
}

/** 工具面文本渲染：失败回一句话；成功按动作渲染（books 逐行、books read 正文、其它 note/items），不混排。 */
export function renderSeamOutput(_args, out) {
  if (out?.ok) {
    const note = typeof out.note === 'string' ? out.note : ''
    if (out.action === 'books read' && typeof out.text === 'string') {
      return [{ type: 'text', text: note ? `${out.text}\n\n（${note}）` : out.text }]
    }
    if (out.action === 'books') {
      const items = Array.isArray(out.items) ? out.items : []
      const lines = items
        .map((item) => {
          const bits = []
          if (item?.name) bits.push(String(item.name))
          if (item?.date) bits.push(String(item.date))
          if (item?.present === false) {
            bits.push(item?.source === 'books-db' ? '（本地已无，来自库）' : '（不在）')
          }
          return bits.join(' · ')
        })
        .filter(Boolean)
      if (lines.length > 0) return [{ type: 'text', text: note ? `${lines.join('\n')}\n${note}` : lines.join('\n') }]
      return [{ type: 'text', text: note || '这边没记录' }]
    }
    if (note) return [{ type: 'text', text: note }]
    if (Array.isArray(out.items)) {
      const lines = out.items.map((item) => {
        const bits = []
        if (item?.name) bits.push(String(item.name))
        if (item?.date) bits.push(String(item.date))
        if (item?.present === false) bits.push('（不在）')
        return bits.join(' · ')
      })
      return [{ type: 'text', text: lines.join('\n') || '这边没记录' }]
    }
    return [{ type: 'text', text: '这边没记录' }]
  }
  const err = String(out?.error ?? out?.note ?? ERR_GENERIC)
  const extra = typeof out?.note === 'string' && out.note && out?.error ? `\n${out.note}` : ''
  return [{ type: 'text', text: `${err}${extra}` }]
}
