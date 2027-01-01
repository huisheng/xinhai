/**
 * sources/struct.js —— struct 源适配器：按时间、按计数、按缺口候选找（户枢出货段结论）。
 *
 * 阶段 4 户枢收口：本适配器不再持任何占位逻辑，结论一律问户枢出货段（store/hinge/serve）；
 * 这里只转发结论并包成 hub 的返回形状；入口门的放行 / 拒绝仍由 hub/index.js 负责。
 * 当前出货段对结构事实如实回报尚未就绪，待后续任务接入取数。
 */

import { structConclusion } from '../store-port.js'

export function recall(input = {}) {
  const conclusion = structConclusion()
  return {
    ok: false,
    source: 'struct',
    note: input.note || conclusion.reason,
    text: '',
    hits: [],
  }
}
