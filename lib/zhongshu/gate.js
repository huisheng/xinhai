/**
 * 中枢·门：唯一接触宿主 ctx 的注册适配层。
 * 业务模块只交 handler / 工具定义；启通过本模块装配，本模块负责 ctx.on / ctx.tools.register /
 * 宿主路由与停用回调；契只做纯形状校验。
 */
import {
  HOST_EVENTS, formatProblems, validateHookRegistration, validateToolDefinition,
} from './contract.js'
import {
  FileStore, deepMerge, registerRoutes as registerPanelRoutes, stateDirectory, VERSION,
} from './ui/panel.js'

export { FileStore, deepMerge, stateDirectory, VERSION }

/**
 * 建一个绑定到宿主 ctx 的门。所有注册失败都不向外抛，返回 { ok:false, reason }。
 * @param {object|null} ctx 宿主插件上下文
 */
export function createGate(ctx = null) {
  const tools = ctx && typeof ctx === 'object' ? ctx.tools : null
  const hasTools = Boolean(tools && typeof tools.register === 'function')

  function registerPreStep(handler, options = { prepend: true }) {
    const validation = validateHookRegistration({ event: HOST_EVENTS.AGENT_PRE_STEP, handler, options })
    if (!validation.ok) return { ok: false, reason: `hook 契约不成立：${formatProblems(validation)}` }
    if (typeof ctx?.on !== 'function') return { ok: false, reason: 'ctx.on 不可用' }
    try {
      const off = ctx.on('agent/pre-step', handler, { prepend: true })
      return { ok: true, off: typeof off === 'function' ? off : null }
    } catch (error) {
      return { ok: false, reason: `agent/pre-step 挂不上：${String(error?.message ?? error).slice(0, 120)}` }
    }
  }

  function registerSessionEvent(handler) {
    const validation = validateHookRegistration({ event: HOST_EVENTS.SESSION_EVENT, handler })
    if (!validation.ok) return { ok: false, reason: `hook 契约不成立：${formatProblems(validation)}` }
    if (typeof ctx?.on !== 'function') return { ok: false, reason: 'ctx.on 不可用' }
    try {
      const off = ctx.on('session/event', handler)
      return { ok: true, off: typeof off === 'function' ? off : null }
    } catch (error) {
      return { ok: false, reason: `session/event 挂不上：${String(error?.message ?? error).slice(0, 120)}` }
    }
  }

  function registerTool(def) {
    const validation = validateToolDefinition(def)
    if (!validation.ok) return { ok: false, reason: `tool 定义不成立：${formatProblems(validation)}` }
    if (!hasTools) return { ok: false, reason: 'tools.register 不可用' }
    try {
      const off = tools.register(def)
      return { ok: true, off: typeof off === 'function' ? off : null }
    } catch (error) {
      return { ok: false, reason: String(error?.message ?? error).slice(0, 160) }
    }
  }

  function registerRoutes(wiring) {
    const direct = registerPanelRoutes(ctx, wiring)
    if (typeof direct === 'function') return direct
    // 没 inject webServer 时它可能晚于本插件就绪：在门内等它上线后补挂，启不直接碰 ctx.inject。
    if (!ctx || typeof ctx.inject !== 'function') return null
    const offs = []
    let fiber = null
    try {
      fiber = ctx.inject(['webServer'], (routeCtx) => {
        try {
          const off = registerPanelRoutes(routeCtx, wiring)
          if (typeof off === 'function') offs.push(off)
        } catch (error) {
          wiring?.logger?.warn?.(`xinhai: 面板路由延迟挂载失败：${String(error?.message ?? error).slice(0, 120)}`)
        }
      })
    } catch (error) {
      wiring?.logger?.warn?.(`xinhai: 面板路由等待 webServer 失败：${String(error?.message ?? error).slice(0, 120)}`)
      return null
    }
    return () => {
      for (const off of offs.splice(0)) {
        try { off() } catch { /* 延迟挂载的路由拆除失败忽略 */ }
      }
      try { fiber?.dispose?.() } catch { /* 子 fiber 拆除失败忽略 */ }
    }
  }

  function onShutdown(handler) {
    if (typeof handler !== 'function') return { ok: false, reason: 'shutdown handler 不可用' }
    try {
      if (typeof ctx?.effect === 'function') {
        ctx.effect(() => handler, 'xinhai.shutdown')
        return { ok: true, off: null }
      }
      if (typeof ctx?.on === 'function') {
        const off = ctx.on('dispose', handler)
        return { ok: true, off: typeof off === 'function' ? off : null }
      }
      return { ok: false, reason: '宿主生命周期不可用' }
    } catch (error) {
      return { ok: false, reason: `shutdown 挂不上：${String(error?.message ?? error).slice(0, 120)}` }
    }
  }

  return { hasTools, registerPreStep, registerSessionEvent, registerTool, registerRoutes, onShutdown }
}
