/**
 * serve/index.js —— 出货段入口：对外给结论（落笔日、某天有无会话、条数、日期集、会话信息、结构事实）。
 *
 * 边界（§五 / §六）：
 *   - 出货不写库；只读句柄来自 store/raw/db、store/raw/books；
 *   - 不判权（群私判定唯一归 hub，入口门在 hub/index.js）；
 *   - 不拼 hub 返回包封（返回形状只在 hub 侧）；只回结论数据 / 抛中文原因。
 */

export {
  days,
  sessionInfo,
  knownHerSessions,
} from './lite.js'
export { lastWrite, scan } from './books.js'
export { structConclusion } from './struct.js'
