/**
 * garden/index.js —— 花园（三间屋外的 append-only 纯文本留言板）附属模块入口。
 *
 * 对外：TOOL_NAME / attachGarden / buildGardenTool 及配置解析、动作与输出渲染辅助（见下列转出）。
 * 由中枢启（lib/zhongshu/engine.js）动态挂载：
 *   - 配置了非空的 garden.path 才启用 xh_garden（没有 / 空 → 不启用）；
 *   - 每次 sync / execute 都按最新 getConfig 重新解析（garden.path、rooms、audience），不抛出；
 *   - 工具注册由中枢启经门完成，本模块只产出 toolDef。
 *
 * 不写库、不进心海索引、不做摘要 / 回复 / @ / 置顶 / 已读；板、锁、.seq、state 只在板所在目录。
 */

import { parseGardenConfig } from './config.js'
import { READ_ERROR, WRITE_ERROR } from './board.js'
import { defaultOwnerSide, defaultGroupException, runGardenAction, gateOf } from './actions.js'
import { probeGardenNotice, commitGardenNotice } from './remind.js'

export const TOOL_NAME = 'xh_garden'
/** 运行时端口装配：完整新端口可替换（热重载重新绑定），同对象幂等。 */
export { configureGardenRuntimePort } from './runtime-port.js'

export { parseGardenConfig } from './config.js'

export {
  MAX_TEXT_CODEPOINTS,
  READ_LIMIT,
  DEFAULT_LOCK_TIMEOUT_MS,
  DEFAULT_STALE_LOCK_MS,
  DEFAULT_LOCK_RETRY_MS,
  EMPTY_TEXT_ERROR,
  TEXT_TOO_LONG_ERROR,
  READ_ERROR,
  WRITE_ERROR,
  NOTE_NOT_OPEN,
  NOTE_EMPTY,
  NOTE_NONE_AFTER,
  normalizeGardenText,
  cleanRoomNameForLine,
  formatLocalTime,
  dateFromNow,
  formatEntryLine,
  parseBoardText,
  readBoardFile,
  safeRoomName,
  stateFilePath,
  readBoardState,
  gardenLockPath,
  gardenSeqPath,
  writeBoardState,
  writeGardenEntry,
} from './board.js'

export {
  GATE_DENIED,
  NO_SUCH_ACTION,
  INVALID_AFTER,
  execCwdOf,
  execSessionIdOf,
  parseAfterValue,
  defaultOwnerSide,
  defaultGroupException,
  gateOf,
  EXEMPT_GROUP_ROOM,
  readGardenNow,
  runGardenAction,
} from './actions.js'

export { probeGardenNotice, commitGardenNotice, gardenRemindPath } from './remind.js'

function readRawConfigSafely(getConfig) {
  try {
    const value = typeof getConfig === 'function' ? getConfig() : getConfig
    return value && typeof value === 'object' ? value : null
  } catch {
    return null
  }
}

/** 工具面文本渲染：失败显示 error（含「花园不是给客人的」）；成功列条号/时间/名字/正文。 */
export function renderGardenOutput(_args, out) {
  const value = out && typeof out === 'object' ? out : {}
  if (!value.ok) {
    return [{ type: 'text', text: String(value.error ?? '花园暂时看不到') }]
  }
  if (value.action === 'write') {
    const line = typeof value.line === 'string' ? value.line : ''
    return [
      {
        type: 'text',
        text: line ? '写进去了：' + line : '写进去了：第 ' + String(value.no ?? '') + ' 条',
      },
    ]
  }
  const items = Array.isArray(value.items) ? value.items : []
  const lines = []
  for (const item of items) {
    if (!item || typeof item !== 'object') continue
    const no = Number(item.no)
    const noText = Number.isFinite(no) ? String(no).padStart(4, '0') : String(item.no ?? '')
    lines.push(
      '#' +
        noText +
        ' | ' +
        String(item.time ?? '') +
        ' | ' +
        String(item.name ?? '') +
        ' | ' +
        String(item.text ?? ''),
    )
  }
  const note = typeof value.note === 'string' ? value.note : ''
  if (lines.length > 0) {
    return [{ type: 'text', text: note ? lines.join('\n') + '\n' + note : lines.join('\n') }]
  }
  return [{ type: 'text', text: note || '花园里还没有留言' }]
}

/** 解析花园门所需适配器：未给可用的 ownerSide 就退回默认主人私聊 + 授权群例外。 */
function resolveGardenAdapter(adapter) {
  return adapter && typeof adapter.ownerSide === 'function'
    ? adapter
    : { ownerSide: (payload) => defaultOwnerSide(payload), groupException: (payload) => defaultGroupException(payload) }
}

/**
 * 返回标准 xh_garden 工具定义：参数只有 action / after / text；不暴露 name / room / path。
 * 每次 execute 都重读最新 getConfig；任何情况都不向宿主抛异常。
 * 测试可注入 now（函数或 Date）、adapter.ownerSide、锁超时 / stale 阈值 / 时钟 / 等待。
 */
export function buildGardenTool({
  getConfig = null,
  paths = null,
  adapter = null,
  logger = null,
  now = null,
  lockTimeoutMs = undefined,
  staleLockMs = undefined,
  lockRetryMs = undefined,
  clock = undefined,
  sleep = undefined,
  pid = undefined,
} = {}) {
  const adapterApi = resolveGardenAdapter(adapter)

  return {
    name: TOOL_NAME,
    description:
      '花园：三间屋外的一块留言板。read 看留言（默认最近 20 条，给 after 看更新的）；write 写一句，署名自动用当前房间名。默认只给三间屋的主人私聊；示例房甲在点名群（或 private 混合场沿用点名群旧证据），示例房乙在 private 下点名群有具名群信封且会话有 owner 入站证据时，按已授权例外可用；其他群聊/访客或证据不足不开门。不是聊天室，不做回复、摘要或已读。',
    parameters: {
      type: 'object',
      properties: {
        action: {
          type: 'string',
          enum: ['read', 'write'],
          description: 'read 看留言 / write 写一句。',
        },
        after: {
          type: 'number',
          description: 'read 用：只看条号大于 after 的留言（非负整数；不看旧的就不传）。',
        },
        text: {
          type: 'string',
          description: 'write 用：这一句正文（最多 200 个 Unicode 码点，会并成一行）。',
        },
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
          items: {
            type: 'array',
            items: {
              type: 'object',
              properties: {
                no: { type: 'number' },
                time: { type: 'string' },
                name: { type: 'string' },
                text: { type: 'string' },
              },
              required: ['no', 'time', 'name', 'text'],
            },
          },
          note: { type: 'string' },
          error: { type: 'string' },
          no: { type: 'number' },
          line: { type: 'string' },
        },
        required: ['ok'],
      },
      render: renderGardenOutput,
    },
    async execute(args = {}, exec = null) {
      let action = ''
      try {
        const a = args && typeof args === 'object' && !Array.isArray(args) ? args : {}
        action = typeof a.action === 'string' ? a.action.trim().toLowerCase() : ''
        const rawConfig = readRawConfigSafely(getConfig)
        const config = parseGardenConfig(rawConfig)
        return await runGardenAction({
          action,
          args: a,
          rawConfig,
          config,
          exec,
          adapter: adapterApi,
          paths,
          logger,
          now,
          lockTimeoutMs,
          staleLockMs,
          lockRetryMs,
          clock,
          sleep,
          pid,
        })
      } catch {
        return { ok: false, error: action === 'write' ? WRITE_ERROR : READ_ERROR }
      }
    },
  }
}

/**
 * 生成花园的 xh_garden 工具定义；本模块不注册宿主工具/钩子，注册/摘除由中枢启交门执行。
 * 返回句柄 { toolName, toolDef, initial, sync(), reload(), dispose(), status(), probeReminder(), commitReminder() }；
 * 主动未读提醒由重明统一 pre-step 调用 probe/commit（不再经观隙 brief 附注）。
 * sync()/status() 只报告 { enabled }。额外参数（lockTimeoutMs / staleLockMs / lockRetryMs / clock / sleep / pid）只作测试注入。
 */
export function attachGarden({
  paths = null,
  getConfig = null,
  logger = null,
  adapter = null,
  now = null,
  ...toolOptions
} = {}) {
  let disposed = false
  const adapterApi = resolveGardenAdapter(adapter)

  const toolDef = buildGardenTool({
    getConfig: () => (disposed ? null : readRawConfigSafely(getConfig)),
    paths,
    adapter: adapterApi,
    logger,
    now,
    ...toolOptions,
  })

  /** 按最新配置重算启停；从不抛出；只报告 enabled，宿主工具注册/摘除由中枢启交门执行。 */
  function sync() {
    try {
      if (disposed) return { enabled: false }
      const config = parseGardenConfig(readRawConfigSafely(getConfig))
      return { enabled: config.enabled === true }
    } catch (error) {
      try {
        logger?.warn?.(
          '花园配置读取失败：' + String(error?.message ?? error).slice(0, 120),
        )
      } catch {
        /* 日志失败不阻断 */
      }
      return { enabled: false }
    }
  }

  function dispose() {
    if (disposed) return
    disposed = true
  }

  function status() {
    if (disposed) return { enabled: false }
    try {
      const config = parseGardenConfig(readRawConfigSafely(getConfig))
      return { enabled: config.enabled === true }
    } catch {
      return { enabled: false }
    }
  }

  /**
   * 主动提醒探针（重明统一 pre-step 调用）：沿用 xh_garden 同一道门。
   * input { sessionId, cwd, today }；只读不写标记，未授权/缺配置/关开关/无未读都回 null。
   */
  function probeReminder({ sessionId = '', cwd = '', today = '' } = {}) {
    if (disposed) return null
    try {
      const rawConfig = readRawConfigSafely(getConfig)
      const config = parseGardenConfig(rawConfig)
      if (!config.enabled || config.unreadReminderEnabled !== true) return null
      const sid = String(sessionId ?? '').trim()
      const cwdText = String(cwd ?? '').trim()
      if (!sid || !cwdText) return null
      const exec = { sessionId: sid, agent: { session: { header: { id: sid, cwd: cwdText } } } }
      const gate = gateOf({ exec, config, rawConfig, paths, adapter: adapterApi }, config)
      if (!gate.ok) return null
      const probe = probeGardenNotice({
        boardPath: config.path,
        roomName: gate.room.name,
        today,
        scope: gate.scope,
      })
      return probe?.ready === true ? probe : null
    } catch {
      return null
    }
  }

  /** 重明确认本轮会投递花园未读句后提交标记；记不下回 false（调用方撤回该句）。 */
  function commitReminder(probe) {
    if (disposed) return false
    try {
      return commitGardenNotice(probe, { logger }) === true
    } catch {
      return false
    }
  }

  const initial = sync()
  return { toolName: TOOL_NAME, toolDef, initial, sync, reload: sync, dispose, status, probeReminder, commitReminder }
}
