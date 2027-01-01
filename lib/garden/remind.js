/**
 * garden/remind.js —— 花园未读提醒的供数与标记（只报数、每天一次、同一批一次）。
 *
 * 主动投递已归重明统一的 agent/pre-step 出口（2027-01-01 三期）：本文件不再依附观隙 brief；
 * 拆成只读探针 probeGardenNotice 与写入标记 commitGardenNotice，重明确认本轮会投递后才提交标记。
 * 规矩不变：
 *   - 只报「花园有 N 条新的。」，N = 板上最大条号 − 本屋 state 里读到的最大条号；
 *   - 不摘内容、不挑哪条重要、不催、不 @；不设未读欠账；
 *   - N 为 0、板没有/读不到、state 缺失或算不出 → 不投，那行不出现；
 *   - 一天最多一次；同一批（板上最大号没变）只报一次。只在这里记一个小标记
 *     state/<room>.remind（{boardMax, date}），不动 read 的 state 文件。
 *   - scope 默认 'owner'（主人私聊）；授权群写 state/<room>.remind.group-<sessionId>，不占主人的标记。
 *   - 本文件只读板 / state，除提醒标记外不写任何东西；绝不抛异常。
 */

import { mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { dirname } from 'node:path'
import { isYmd } from './runtime-port.js'
import { readBoardFile, readBoardState, stateFilePath } from './board.js'

/** 记号文件：与 read 的 state 并排，只记「上次提醒时板到几号、哪天报的」。 */
export function gardenRemindPath(boardPath, roomName, scope = 'owner') {
  const base = stateFilePath(boardPath, roomName) + '.remind'
  if (scope === undefined || scope === null || scope === '' || scope === 'owner') return base
  const key = String(scope).replace(/[^A-Za-z0-9_-]/g, '_').slice(0, 100)
  return base + '.' + (key || 'other')
}

function readRemindMark(file) {
  try {
    const obj = JSON.parse(readFileSync(file, 'utf8'))
    const boardMax = obj?.boardMax
    const date = obj?.date
    if (!Number.isSafeInteger(boardMax) || boardMax < 0) return { ok: false, present: false }
    if (typeof date !== 'string' || !isYmd(date)) return { ok: false, present: false }
    return { ok: true, present: true, boardMax, date }
  } catch (error) {
    if (error?.code === 'ENOENT') return { ok: true, present: false }
    return { ok: false, present: false }
  }
}

function writeRemindMark(file, boardMax, date, logger) {
  try {
    mkdirSync(dirname(file), { recursive: true })
    writeFileSync(file, JSON.stringify({ boardMax, date }) + '\n', 'utf8')
    return true
  } catch (error) {
    try {
      logger?.warn?.('花园提醒标记没写进去：' + String(error?.message ?? error).slice(0, 120))
    } catch {
      /* 日志失败不阻断 */
    }
    return false
  }
}

function positiveMaxOf(items) {
  let max = 0
  for (const item of Array.isArray(items) ? items : []) {
    if (item && Number.isSafeInteger(item.no) && item.no > max) max = item.no
  }
  return max
}

/**
 * 只读探针：算这一回要不要带花园未读句、是哪句，但不写任何文件。
 * 通过时返回 { ready:true, text, boardMax, count, date, roomName, scope, markPath }；
 * 否则返回 { ready:false, reason }。任何异常都降为不投。
 * @param {{boardPath?:string, roomName?:string, today?:string, scope?:string}} input
 */
export function probeGardenNotice({ boardPath, roomName, today, scope = 'owner' } = {}) {
  try {
    if (typeof boardPath !== 'string' || !boardPath) return { ready: false, reason: 'no-board-path' }
    if (typeof roomName !== 'string' || !roomName.trim()) return { ready: false, reason: 'no-room' }
    if (typeof today !== 'string' || !isYmd(today)) return { ready: false, reason: 'bad-date' }

    const board = readBoardFile(boardPath)
    if (!board?.ok || board.missing) return { ready: false, reason: 'board-unreadable' }
    const boardMax = positiveMaxOf(board.items)
    if (boardMax <= 0) return { ready: false, reason: 'no-new' }

    const state = readBoardState(boardPath, roomName)
    if (!state.ok) return { ready: false, reason: 'state-unreadable' }
    const count = boardMax - state.max
    if (!Number.isSafeInteger(count) || count <= 0) return { ready: false, reason: 'no-new' }

    const markPath = gardenRemindPath(boardPath, roomName, scope)
    const mark = readRemindMark(markPath)
    if (!mark.ok) return { ready: false, reason: 'mark-unreadable' }
    if (mark.present) {
      if (mark.date === today) return { ready: false, reason: 'already-reported-today' }
      if (mark.boardMax >= boardMax) return { ready: false, reason: 'batch-reported' }
    }
    return {
      ready: true,
      text: '花园有 ' + count + ' 条新的。',
      boardMax,
      count,
      date: today,
      roomName,
      scope: scope ?? 'owner',
      markPath,
    }
  } catch {
    return { ready: false, reason: 'error' }
  }
}

/**
 * 提交探针结果：把本轮已投递的批号与日期写入花园自己的标记。
 * 只在重明确认马上会投递该句之后调用；返回是否写成功（失败由调用方撤回该句）。
 */
export function commitGardenNotice(probe, { logger = null } = {}) {
  try {
    if (!probe || probe.ready !== true) return false
    if (typeof probe.markPath !== 'string' || !probe.markPath) return false
    if (!Number.isSafeInteger(probe.boardMax) || probe.boardMax < 0) return false
    if (typeof probe.date !== 'string' || !isYmd(probe.date)) return false
    return writeRemindMark(probe.markPath, probe.boardMax, probe.date, logger)
  } catch {
    return false
  }
}
