/**
 * serve/struct.js —— 出货段·struct 结构事实结论（按天 / 按计数 / 按缺口找）。
 *
 * 阶段 4 户枢收口：结构事实的取数入口归出货段（hub/sources/struct.js 只转发，不解析日期不重算）。
 * 当前如实回报尚未就绪（查询能力待后续任务接入）；hub 负责把结论包成自己的返回形状。
 */

/** @returns {{ready:false, reason:string}} */
export function structConclusion() {
  return { ready: false, reason: '户枢出货段尚未就绪（阶段 4 接入）。' }
}
