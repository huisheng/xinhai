/**
 * store/aux-ports.js —— 给观隙 / 花园 / 重明注入的归藏能力端口（显式窄口，冻结对象）。
 *
 * 只供中枢启与测试装配 helper 取用；业务模块不直接 import 本文件，
 * 而是经各自模块内的 runtime-port 接收启注入的这份对象。
 */

import { daysBetween, isYmd, parseSeamConfig, parseYmd, roomOfCwd, roomsFromConfig, ymdOf } from './config.js'
import {
  clearLegacyGapCounters,
  putRoomState,
  readState,
  roomStateOf,
  statePathFor,
  writeState,
  writeStateFacts,
} from './state.js'
import { resolveWithinRoot } from './path-guard.js'

export const SEAM_STORE_PORT = Object.freeze({
  config: Object.freeze({ isYmd, parseYmd, roomOfCwd, ymdOf, daysBetween, parseSeamConfig }),
  state: Object.freeze({
    clearLegacyGapCounters, putRoomState, readState, roomStateOf, statePathFor, writeState, writeStateFacts,
  }),
})

export const GARDEN_STORE_PORT = Object.freeze({ roomsFromConfig, roomOfCwd, isYmd })

export const CHONGMING_STORE_PORT = Object.freeze({ resolveWithinRoot })
