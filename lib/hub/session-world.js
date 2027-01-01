/**
 * session-world.js —— 会话世界（group / private / unknown）的纯规则。
 *
 * 只做“计数 → 世界”的纯计算：不查库、不打开文件、不写状态。
 * 数据读取方式仍由上层各管：audience.js 按单个会话读 frames 的计数，
 * report.js 一次读出全表每个会话的计数；两边都调用这里的同一份规则。
 */

import { normalizeChannel } from './store-port.js'

/**
 * 解析渠道串。规范形态与 qq-bridge 一致：qq-group:<群号> / qq-private:<号>；
 * 也接受旧 qqb-g-<号> / qqb-p-<号>（经 normalizeChannel 归一）。认不出的原样保留、世界未知。
 * @param {string} raw
 * @returns {{channel:string, world:'group'|'private'|'unknown', id:string}}
 */
export function parseChannel(raw) {
  const channel = normalizeChannel(raw)
  if (!channel) return { channel: '', world: 'unknown', id: '' }
  const m = channel.match(/^qq-(group|private)[:\-]?(.*)$/i)
  if (!m) return { channel, world: 'unknown', id: '' }
  return {
    channel,
    world: m[1].toLowerCase() === 'group' ? 'group' : 'private',
    id: m[2] || 'unknown',
  }
}

/** 渠道串 → 世界（'group' | 'private' | 'unknown'）。 */
export function channelWorld(raw) {
  return parseChannel(raw).world
}

/**
 * 从“值 → 次数”的 Map 或可迭代 [值, 次数] 取多数；并列取字典序小者。
 * 并列按 UTF-8 字节序比较（与原 SQLite ORDER BY v ASC 的 BINARY 序一致）。
 * 没有计数返回空串。
 */
export function majorityValue(counts) {
  let best = ''
  let bestN = -1
  for (const [value, n] of counts ?? []) {
    const v = String(value ?? '')
    const num = Number(n) || 0
    if (num > bestN || (num === bestN && Buffer.compare(Buffer.from(v, 'utf8'), Buffer.from(best, 'utf8')) < 0)) {
      best = v
      bestN = num
    }
  }
  return best
}

/**
 * 渠道计数、场次计数 → { world, channel, scene, source }。
 * 先取原始渠道的多数值再解析它：多数值认不出就不改用第二名的渠道，照旧退场次。
 * 冲突只向严：渠道为私聊而场次为群时取群；渠道为群时不必再看场次。
 */
export function sessionWorldFromCounts(channelCounts, sceneCounts) {
  const channel = majorityValue(channelCounts)
  const parsed = parseChannel(channel)
  const channelKnown = parsed.world === 'group' || parsed.world === 'private'
  const sceneValue = majorityValue(sceneCounts)
  const sceneKnown = sceneValue === 'group' || sceneValue === 'private'
  let world = channelKnown ? parsed.world : 'unknown'
  let source = channelKnown ? 'channel' : 'none'
  if (sceneKnown) {
    if (world === 'unknown') {
      world = sceneValue
      source = 'scene'
    } else if (sceneValue === 'group' && world !== 'group') {
      world = 'group'
      source = 'channel+scene'
    }
  }
  return {
    world,
    channel: channelKnown ? parsed.channel : '',
    scene: sceneKnown ? sceneValue : '',
    source,
  }
}
