/**
 * hub/aux-ports.js —— 给观隙 / 花园注入的溯流能力端口（显式窄口，冻结对象）。
 *
 * 只供中枢启与测试装配 helper 取用（hub/index.js 再补上 recall 形成 SEAM_HUB_PORT）；
 * 业务模块不直接 import 本文件，而是经各自模块内的 runtime-port 接收启注入的这份对象。
 */

import { audienceOfSession, parseChannel, probeSessionWorld, seamAllowPrivateSessionHit } from './audience.js'
import { daysFact, knownHerSessionsFact, lastWriteFact, scanFact, sessionInfoFact } from './sources/lite.js'

export const SEAM_HUB_PORT_BASE = Object.freeze({
  audienceOfSession, parseChannel, probeSessionWorld, seamAllowPrivateSessionHit,
  daysFact, knownHerSessionsFact, lastWriteFact, scanFact, sessionInfoFact,
})

export const GARDEN_HUB_PORT = Object.freeze({ audienceOfSession, parseChannel, seamAllowPrivateSessionHit })
