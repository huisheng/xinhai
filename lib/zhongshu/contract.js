/**
 * 中枢·契：跨边界交接的纯规则。
 * 只做形状与字段校验；不读配置、不查库、不碰 IO、不判资格/权限，也不导入任何业务模块。
 */

/** 宿主钩子事件名（只列门当前转接的宿主钩子）。 */
export const HOST_EVENTS = Object.freeze({
  AGENT_PRE_STEP: 'agent/pre-step',
  SESSION_EVENT: 'session/event',
})

/**
 * 校验一次钩子注册请求。
 * pre-step 只接受 { prepend: true }；session/event 不接受选项（与现行宿主接线等价）。
 * @returns {{ok:boolean, problems:string[]}}
 */
export function validateHookRegistration({ event = '', handler = null, options = null } = {}) {
  const problems = []
  if (event !== HOST_EVENTS.AGENT_PRE_STEP && event !== HOST_EVENTS.SESSION_EVENT) problems.push('unknown-event')
  if (typeof handler !== 'function') problems.push('handler-not-function')
  if (options !== null && options !== undefined) {
    if (typeof options !== 'object' || Array.isArray(options)) problems.push('options-not-object')
    else if (event === HOST_EVENTS.SESSION_EVENT) problems.push('options-not-supported')
    else if (event === HOST_EVENTS.AGENT_PRE_STEP) {
      if (options.prepend !== true) problems.push('prepend-required')
      if (Object.keys(options).some((key) => key !== 'prepend')) problems.push('options-not-supported')
    }
  } else if (event === HOST_EVENTS.AGENT_PRE_STEP) {
    problems.push('prepend-required')
  }

  return { ok: problems.length === 0, problems }
}

/** 校验工具定义形状；工具内部行为/权限不归契管。 */
export function validateToolDefinition(def) {
  if (def === null || typeof def !== 'object' || Array.isArray(def)) return { ok: false, problems: ['definition-not-object'] }
  const problems = []
  if (typeof def.name !== 'string' || def.name.trim() === '') problems.push('name-required')
  if (def.description !== undefined && typeof def.description !== 'string') problems.push('description-not-string')
  if (def.parameters !== undefined && (def.parameters === null || typeof def.parameters !== 'object' || Array.isArray(def.parameters))) problems.push('parameters-not-object')
  if (typeof def.execute !== 'function') problems.push('execute-not-function')
  return { ok: problems.length === 0, problems }
}

/** 把校验 problems 转成简短原因串。 */
export function formatProblems(validation) {
  if (!validation || validation.ok) return ''
  return Array.isArray(validation.problems) ? validation.problems.join(',') : 'invalid'
}
