/**
 * hub/index.js —— 溯流唯一入口 recall({ source, cwd, query?, ... })。
 *
 * 结构（0.6.0 五区落位）：
 *   - 源入口：chat / books / struct / lite（sources/）；
 *   - 受众门就在入口一次性过（判据是死表，见 gateSource）；
 *   - 主干：scan/base.js 真主干 scanBase（索引路 / 表扫两路同形），召回走 scan/fast.js 快枝 + scan/exact.js 精确枝；
 *   - chat 源仍薄包 hub/actions.js 的动作面（其 find/read 走 exact 枝）；struct 仍占位（出货段结构取数未接）；
 *     lite 转发户枢出货段的观隙事实口（seam adapt 在用）。
 *
 * 入口真值表（写死）：
 *   群世界（含主人在内）   chat 允许（按现有受众结论只回该群可见条目）  books / struct / lite 拒
 *   私聊 + 主人            chat / books（限本屋那几本）/ struct / lite 允许
 *   私聊 + 外人            chat 允许（只回外人可见条目）                books / struct / lite 拒
 *   判不出世界 / 认不出屋  chat / books / struct / lite 全拒
 *   注：chat 的「认不出屋」按「调用方给了 rooms[] 而 cwd 落不进」判定；没配 rooms 的旧直调
 *       （fail-closed 回归 / 内核单测）保持主人侧兼容放行。
 *       books / struct / lite 是房间型源，必须 private + owner + 已认屋。
 *
 * hub 查询本身只读业务数据，不改库、不写盘。唯一的例外是显式诊断开关：
 * features.recallBoostEnabled / usageLogEnabled 打开时，actions 的 find/read 会经
 * store/ledger.js、hub/usage.js 的接口写 recalls 与 usage_samples（只限主人侧，
 * 访客不写）；query_log 由 hub/tool.js 的 xh_suliu 执行体经 store/query-log-policy.js 写。
 */

import { SIDE, audienceOf, gateAudience, worldOfAudience } from './audience.js'
import * as chatSource from './sources/chat.js'
import * as booksSource from './sources/books.js'
import * as structSource from './sources/struct.js'
import * as liteSource from './sources/lite.js'
import { SEAM_HUB_PORT_BASE } from './aux-ports.js'

export { SIDE, audienceOf } from './audience.js'
export { createHubService, createFingerprints } from './tool.js'
export { recentDecisionTraces } from './decision-trace.js'
/** 基准抽检：按机标期望会话读一条条目片段，供本机主人抽检看上下文（只读）。 */
export { reviewContextFor } from './benchmark.js'
/** 端口装配：同对象幂等，完整新端口可替换（热重载重新绑定）；缺分组仍拒绝。 */
export { configureHubStorePort } from './store-port.js'
export { GARDEN_HUB_PORT } from './aux-ports.js'
/** 给观隙的溯流能力端口：事实/受众函数来自 aux-ports，入口 recall 由本公共入口补上。 */
export const SEAM_HUB_PORT = Object.freeze({ ...SEAM_HUB_PORT_BASE, recall })

/** 四个源（问什么）。 */
export const SOURCES = Object.freeze(['chat', 'books', 'struct', 'lite'])

const SOURCE_MAP = {
  chat: chatSource,
  books: booksSource,
  struct: structSource,
  lite: liteSource,
}

function normalizeSource(value) {
  return String(value ?? '').trim().toLowerCase()
}

function oneLine(value, max = 160) {
  return String(value ?? '').replace(/\s+/g, ' ').trim().slice(0, max)
}

function isClosedWorld(audience) {
  return !audience || typeof audience !== 'object'
}

/**
 * 入口真值表（纯函数，便于逐行测试）。
 *
 * **这是权限门，不是"通道放行"（2026-12-23 划清）**：它只答"这个世界能不能查这个源"，不读候选数、
 * 覆盖率、耗时，也不决定"够不够、要不要换路"。通道内判定（门槛 / 放宽一轮 / 截页）在 `scan/exact.js`。
 * 两件事混称过一次，代价是以后想加"换路"就得同时改这里的受众逻辑——别再合并。
 *
 * @param {{source:string, audience?:object|null, cwd?:string, allWorkspaces?:boolean, legacyOwner?:boolean}} input
 * @returns {{ok:boolean, source:string, code?:string, note?:string, world?:string, side?:string, audience?:object|null, room?:object|null}}
 */
export function gateSource(input = {}) {
  const source = normalizeSource(input.source)
  if (!SOURCES.includes(source)) {
    return { ok: false, source, code: 'bad-source', note: `没有这个检索源：${String(input.source ?? '')}。` }
  }
  const audience = isClosedWorld(input.audience) ? null : input.audience
  const cwd = String(input.cwd ?? audience?.cwd ?? '').trim()

  // 内核直调 / 门关闭时旧兼容：audience=null 且显式 legacyOwner 才按主人侧放行。
  if (!audience) {
    if (input.legacyOwner === true) {
      return { ok: true, source, audience: null, world: 'legacy', side: 'owner', legacyOwner: true }
    }
    return { ok: false, source, code: 'no-audience', note: '判不出世界，已拒绝。' }
  }

  const world = worldOfAudience(audience)
  const side = audience.side === SIDE.OWNER ? 'owner' : 'guest'

  // 判不出世界：全拒；chat 优先沿用受众门的既有拒绝文案（缺目录 / 跨区），不另造措辞。
  if (world === 'unknown') {
    if (source === 'chat') {
      const block = gateAudience(audience, {
        allWorkspaces: input.allWorkspaces === true || input.allWorkspaces === 'true',
        cwd: cwd || String(audience.cwd ?? '').trim(),
      })
      return { ok: false, source, code: 'unknown-world', note: block || '判不出世界，已拒绝。', world, side }
    }
    return { ok: false, source, code: 'unknown-world', note: '判不出世界，已拒绝。', world, side }
  }

  // chat：已知世界（群 / 私聊）放行，条目可见性由受众结论在源内继续行权。
  // 但若调用方给了 rooms 配置（有屋可认）而 cwd 落不进任何一间，按「认不出屋」收口拒答；
  // 没配 rooms 的旧直调（fail-closed 回归 / 内核单测）保持主人侧兼容放行。
  if (source === 'chat') {
    const roomsConfigured = Array.isArray(input.rooms) && input.rooms.length > 0
    if (roomsConfigured && !audience.room) {
      return { ok: false, source, code: 'no-room', note: '认不出当前房间，已拒绝。', world, side }
    }
    return { ok: true, source, audience, world, side }
  }

  // books / struct / lite：只放 private + owner + 已认屋。
  if (world === 'group') {
    return {
      ok: false,
      source,
      code: 'group-world',
      note: source === 'books' ? '群里的手写本一条都不取。' : '群世界不取手写本与户枢结论。',
      world,
      side,
    }
  }
  if (world !== 'private') {
    return { ok: false, source, code: 'world-denied', note: '判不出世界，已拒绝。', world, side }
  }
  if (side !== 'owner') {
    return { ok: false, source, code: 'guest-side', note: '手写本是私账，这里不翻。', world, side }
  }
  const room = audience.room && typeof audience.room === 'object' ? audience.room : null
  if (!room) {
    return { ok: false, source, code: 'no-room', note: '认不出当前房间，已拒绝。', world, side }
  }
  return { ok: true, source, audience, world, side, room }
}

/**
 * 解析受众：调用方给了 audience 就用（入口内可信结论）；否则按上下文调 audienceOf。
 * 没有任何上下文且没给 audience → null（是否放行只看 legacyOwner）。
 */
function resolveAudience(input) {
  if (input.audience !== undefined) return input.audience
  const hasContext = input.exec != null || input.sessionId != null || input.channel != null || input.scene != null
  if (!hasContext) return null
  const cwd = String(input.cwd ?? '').trim()
  return audienceOf({
    exec: input.exec ?? null,
    sessionId: input.sessionId,
    channel: input.channel,
    scene: input.scene,
    cwd,
    userId: input.userId,
    identity: input.identity,
    db: input.db,
    channelMap: input.channelMap,
    audienceCfg: input.audienceCfg,
    rooms: input.rooms,
    roomOf: input.roomOf,
    room: input.room,
    title: input.title,
    agentPreset: input.agentPreset,
    whitelist: input.whitelist,
    blacklist: input.blacklist,
  })
}

/**
 * 溯流唯一入口。
 * @param {object} input
 * @param {'chat'|'books'|'struct'|'lite'} input.source 问哪个源（必填）
 * @param {string} [input.cwd] 调用方原样交上来的工作区目录
 * @param {string} [input.query] chat 检索词
 * @param {object} [input.audience] 入口内可信受众结论（不传则按 exec/sessionId/channel/scene 现判）
 * @param {boolean} [input.legacyOwner] audience=null 时是否按旧主人侧兼容（仅门关 / 放宽路径用）
 * @returns {{ok:boolean, source:string, note?:string, text?:string, hits?:Array}}
 */
export function recall(input = {}) {
  const source = normalizeSource(input.source)
  let audience = resolveAudience(input)
  let cwd = String(input.cwd ?? audience?.cwd ?? '').trim()
  const allWorkspaces = input.allWorkspaces === true || input.allWorkspaces === 'true'

  // 调用方直接给了房间（如观隙 adapter 已认屋）：补进受众结论，避免重复认屋。
  if (input.room && audience && typeof audience === 'object' && !audience.room) {
    audience = { ...audience, room: input.room, roomName: input.room.name ?? '' }
  }

  const decision = gateSource({
    source,
    audience,
    cwd,
    allWorkspaces,
    legacyOwner: input.legacyOwner === true,
    rooms: input.rooms,
  })
  if (!decision.ok) {
    const denied = { ok: false, source: decision.source || source, note: decision.note, text: '', hits: [], code: decision.code }
    // books / struct / lite 的旧调用方（观隙 adapter）读 error 字段：把拒绝原因同时挂上，别退成「未就绪」。
    if (denied.source !== 'chat') denied.error = decision.note
    return denied
  }
  if (!cwd && audience?.cwd) cwd = String(audience.cwd).trim()

  const adapter = SOURCE_MAP[decision.source]
  const ctx = {
    ...input,
    source: decision.source,
    audience,
    cwd,
    allWorkspaces,
    legacyOwner: input.legacyOwner === true,
    room: input.room ?? audience?.room ?? null,
  }
  try {
    const res = adapter.recall(ctx)
    // T-105 起动作面把意外异常收成 unavailable；hub 旧调用方仍认「源失败」这个前缀。
    if (res && res.ok === false && res.status === 'unavailable' && res.source === 'chat' && !String(res.note ?? '').startsWith('chat 源失败')) {
      return { ...res, note: `chat 源失败：${oneLine(res.note || '心海暂不可用')}` }
    }
    return res
  } catch (error) {
    return {
      ok: false,
      source: decision.source,
      note: `${decision.source} 源失败：${oneLine(error?.message ?? error)}`,
      text: '',
      hits: [],
    }
  }
}
