/**
 * T-105：对外结果状态。动作面 / 工具面统一口径，旧 ok/text/note/hits 字段不改。
 *
 * 上游认的六码（hit / empty / unavailable / disabled / audience_denied / partial）。
 * partial 是预留码，本轮不产生；它表示只取回了一部分且经过标注，不能拿它冒充 hit。
 * invalid 只用于调用形状不对（缺少必填参数等），属内部扩展，不算查询为空，
 * 也不混进 unavailable；调用方对不认识的码应保守回退，不要当成 hit。
 */

export const ACTION_STATUS = Object.freeze({
  HIT: 'hit',
  EMPTY: 'empty',
  UNAVAILABLE: 'unavailable',
  DISABLED: 'disabled',
  AUDIENCE_DENIED: 'audience_denied',
  PARTIAL: 'partial',
})

export const UPSTREAM_ACTION_STATUSES = Object.freeze([
  ACTION_STATUS.HIT,
  ACTION_STATUS.EMPTY,
  ACTION_STATUS.UNAVAILABLE,
  ACTION_STATUS.DISABLED,
  ACTION_STATUS.AUDIENCE_DENIED,
  ACTION_STATUS.PARTIAL,
])

/** 内部扩展：参数不合法；不进入上游六码，调用方看到未知码不得算命中。 */
export const INTERNAL_ACTION_STATUS = Object.freeze({ INVALID: 'invalid' })

/** 工具面不开放的管理动作：能力在这条通道上被停用。 */
const MANAGEMENT_CHANNEL_BLOCK = '管理动作请走本机面板或命令行，本体工具面不开放。'
const MANAGEMENT_ACTIONS = new Set([
  'orphans', 'reassign', 'gc', 'diag', 'usage-report', 'delete-entry', 'review-queue', 'review-done',
])

/** 固定受众拒绝句：audience.js gateAudience 的三句，加 hub/index.js gateSource 的两句无受众 / 认不出世界或房间的拒绝；不靠模糊猜措辞。 */
const GATE_DENIAL_NOTES = new Set([
  '群聊不允许翻全部工作区。',
  '取不到当前群目录，已拦截防串区。',
  '取不到当前工作区目录，已拦截防串区；主人侧可显式指定目录。',
  '判不出世界，已拒绝。',
  '认不出当前房间，已拒绝。',
])

function count(value) {
  if (Array.isArray(value)) return value.length
  const n = Number(value)
  return Number.isFinite(n) && n > 0 ? n : 0
}

/** 从失败句分辨：受众拒绝 / 能力停用 / 查无 / 参数错 / 其余故障。 */
export function classifyActionFailure(action, note) {
  const text = String(note ?? '').trim()
  if (GATE_DENIAL_NOTES.has(text)) return ACTION_STATUS.AUDIENCE_DENIED
  if (MANAGEMENT_ACTIONS.has(action) && text === MANAGEMENT_CHANNEL_BLOCK) return ACTION_STATUS.DISABLED
  if (/^(?:原话查失败：|心海暂不可用|心海这次没查成)/.test(text)) return ACTION_STATUS.UNAVAILABLE
  if (/(?:不在心海里|不存在|没有找到|没找到|没有可归类条目|没有符合条件的|没有待复核|查无)/.test(text)) return ACTION_STATUS.EMPTY
  if (/(?:需要|请给|请走|请先|超过了|上限|只收|格式不对|不够具体|没有唯一匹配|对不上|不支持|未知动作|参数|不能|必须)/.test(text)) {
    return INTERNAL_ACTION_STATUS.INVALID
  }
  if (/(?:暂不可用|暂时不可用|失败|打不开|超时|坏了|异常|error|busy)/i.test(text)) return ACTION_STATUS.UNAVAILABLE
  return ACTION_STATUS.UNAVAILABLE
}

/** 给动作面的原始结果贴一次 status；已有 status 不覆盖，返回新对象不改原对象。 */
export function finalizeActionOutcome(action, result, options = {}) {
  if (!result || typeof result !== 'object' || Array.isArray(result)) {
    return { ok: false, status: ACTION_STATUS.UNAVAILABLE, note: '心海暂不可用，回退本体回忆。', text: '' }
  }
  if (typeof result.status === 'string' && result.status.trim()) return result
  let status
  if (options.disabled === true) status = ACTION_STATUS.DISABLED
  else if (result.ok !== true) status = classifyActionFailure(action, result.note)
  else if (options.weak === true || options.weakBatch === true) status = ACTION_STATUS.EMPTY
  else if (action === 'state') {
    // state 总览即使没有条目也会给规模/配置读法，是有效回答；有文字或计数都算有结果。
    status = count(result.hits) > 0 || count(result.total) > 0 || String(result.text ?? '').trim() ? ACTION_STATUS.HIT : ACTION_STATUS.EMPTY
  } else {
    status = count(result.hits) > 0 || count(result.total) > 0 ? ACTION_STATUS.HIT : ACTION_STATUS.EMPTY
  }
  return { ...result, status }
}