/**
 * seam/index.js —— 观隙（手写私账）附属模块入口。
 *
 * 由中枢启（lib/zhongshu/engine.js）启动时探测 `lib/seam/` 决定是否加载：
 *   - 存在 → attachSeam：启用时只注册 xh_seam 工具，并向重明供日记断档的资格与原句；
 *     未启用（无 rooms 且无 seam，或 seam.enabled:false）就什么都不挂；
 *   - 不存在 → 核心侧留一行 diag「附属模块：未安装」，心海照常。
 *
 * 五个文件的分工：
 *   index.js       入口 / 工具定义 / 启停 / 向重明提供 diarySource
 *   adapt.js       取数适配边界：经 runtime-port 调 hub（books / lite）与受众、认屋
 *   gap-source.js  A1 断档供数：资格、账本事实、固定原句（不挂 pre-step、不投递、不节流）
 *   runtime-port.js 运行时端口：由启或测试 helper 注入归藏 / 溯流能力，不直接跨模块 import
 *   actions.js     四动作接口与分发（books / books read 接手写本库；gaps / brief 已接真）
 *
 * 本模块不写任何库，也不直接写手写本库（收录权归记忆库）；落笔事实读写经 runtime-port → store/state.js（seam-state.json）。
 * 插消息、每日一次、同一断档最多两次与跨来源排序由重明（lib/chongming）统一负责。
 */

import { createAdapt } from './adapt.js'
import { parseSeamConfig } from './runtime-port.js'
import { runSeamAction, renderSeamOutput, SEAM_ACTIONS, NOT_READY_BOOKS, NO_SUCH_ACTION } from './actions.js'
import { createDiaryGapSource } from './gap-source.js'
export { createRecallHintHandler } from './recall-hint.js'
/** 运行时端口装配：完整新端口可替换（热重载重新绑定），同对象幂等。 */
export { configureSeamRuntimePort } from './runtime-port.js'

export const TOOL_NAME = 'xh_seam'
export { SEAM_ACTIONS, NOT_READY_BOOKS, NO_SUCH_ACTION }

/**
 * xh_seam 工具定义：接口（四动作 + 参数 + 输出契约）在这里定死。
 * 参数不设 enum：未知动作（含 search）必须能进到 action 分发里，由它回「没有这个动作」。
 */
export function buildSeamTool({ seamConfig, adapter, paths, logger, now } = {}) {
  const getSeam = () => {
    try {
      const value = typeof seamConfig === 'function' ? seamConfig() : seamConfig
      return value && typeof value === 'object' ? value : null
    } catch {
      return null
    }
  }
  const nowOf = () => {
    try {
      return typeof now === 'function' ? now() : now
    } catch {
      return null
    }
  }
  return {
    name: TOOL_NAME,
    description:
      '观隙：手写私账（手写本）的四个动作——books 列手写本、books read 读一篇、gaps 看有会话没落账的日子、brief 一行近况。只读，不检索原文。',
    parameters: {
      type: 'object',
      properties: {
        action: {
          type: 'string',
          description: '动作：books / books read / gaps / brief。',
        },
        name: { type: 'string', description: 'books read：手写本名。' },
        date: { type: 'string', description: 'books read：日期（YYYY-MM-DD 或 M-D）。' },
      },
      additionalProperties: false,
    },
    output: {
      schema: {
        type: 'object',
        properties: {
          ok: { type: 'boolean' },
          action: { type: 'string' },
          room: { type: 'string' },
          items: { type: 'array' },
          note: { type: 'string' },
          error: { type: 'string' },
          text: { type: 'string' },
          name: { type: 'string' },
          date: { type: 'string' },
          source: { type: 'string' },
          present: { type: 'boolean' },
          size: { type: 'number' },
        },
        required: ['ok'],
      },
      render: renderSeamOutput,
    },
    async execute(args = {}, exec) {
      try {
        // 每次真正调用都重新读当前配置；刚关掉观隙时，已挂出的工具句柄也不能再读。
        const seam = getSeam()
        if (!seam || seam.enabled !== true) return { ok: false, error: '观隙未启用' }
        const action = args && typeof args === 'object' ? args.action : ''
        const result = runSeamAction({
          action,
          args: args && typeof args === 'object' ? args : {},
          seam,
          adapter,
          paths,
          exec,
          now: nowOf(),
        })
        if (result && typeof result.then === 'function') {
          return result.then((value) => {
            const nowSeam = getSeam()
            return nowSeam && nowSeam.enabled === true ? value : { ok: false, error: '观隙未启用' }
          })
        }
        return result
      } catch (error) {
        void error
        return { ok: false, error: '手写本暂时看不到' }
      }
    },
  }
}

/**
 * 挂载观隙：产出 xh_seam 工具定义与供重明调用的日记断档供数器；本模块不注册宿主工具/钩子。
 * 由中枢启动态 import 后调用；工具注册/摘除由启读 sync() 后交门执行；停机时调 dispose()。
 *
 * @param {object} options
 * @param {object} [options.paths] resolvePaths 结果
 * @param {() => any} [options.getConfig] 返回原始合并配置（含 seam 段）
 * @param {{warn?:Function, info?:Function}} [options.logger]
 * @param {object} [options.adapter] 可注入适配层（换线演练 / 测试用）
 * @param {() => Date} [options.now] 测试用时钟
 * @param {string} [options.statePath] 测试用状态文件路径
 */
export function attachSeam({
  paths = null,
  getConfig = null,
  logger = null,
  adapter = null,
  now = null,
  statePath = '',
} = {}) {
  const readConfig = () => {
    try {
      const raw = typeof getConfig === 'function' ? getConfig() : getConfig
      return parseSeamConfig(raw)
    } catch {
      return { enabled: false, thresholdDays: 1, rooms: [] }
    }
  }
  const adapterApi = adapter || createAdapt({ paths, getConfig: readConfig })
  const diarySource = createDiaryGapSource({ paths, getConfig, logger, adapter: adapterApi, now, statePath })
  const toolDef = buildSeamTool({ seamConfig: readConfig, adapter: adapterApi, paths, logger, now })

  let disposed = false
  let configNotice = ''

  /** 配置分两段后的读侧告警：旧段回退 / 新旧并存各只报一行（不迁移、不写 settings）。 */
  function logConfigNotice(seam) {
    const key = seam?.configSource === 'legacy' ? 'legacy' : seam?.conflict ? 'conflict' : ''
    if (key === configNotice) return
    configNotice = key
    try {
      if (key === 'legacy') logger?.warn?.('观隙：未找到顶层 rooms，按旧版 seam.rooms 只读回退（迁移归记忆库侧）')
      else if (key === 'conflict') logger?.warn?.('观隙：新旧配置并存（顶层 rooms 与 seam.rooms），已忽略旧段，建议删除旧段')
    } catch {
      /* 日志失败不阻断 */
    }
  }

  /** 按最新配置重算启停；只报告 enabled，宿主工具注册/摘除由中枢启交门执行。 */
  function sync() {
    if (disposed) return { enabled: false }
    const seam = readConfig()
    logConfigNotice(seam)
    return { enabled: seam.enabled === true }
  }

  const initial = sync()

  return {
    toolName: TOOL_NAME,
    toolDef,
    adapter: adapterApi,
    diarySource,
    initial,
    sync,
    reload: sync,
    dispose() {
      if (disposed) return
      disposed = true
    },
    status() {
      if (disposed) return { enabled: false }
      const seam = readConfig()
      return { enabled: seam.enabled === true }
    },
  }
}

