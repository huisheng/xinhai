/**
 * hub/tool.js —— 溯流工具面：xh_suliu 定义与执行体、面板管理动作路由、查询日志指纹。
 *
 * 工具入参、动作枚举、门禁文案与返回口径保持原样；本模块不注册宿主（工具定义交启，启交门登记）。
 * 这里只经注入的适配器取归藏/开库/配置/受众结论；不直接 import 归藏内部，不自己开库。
 */

import { SIDE, audienceOf, guestAudience } from './audience.js'
import { ACTION_STATUS, finalizeActionOutcome } from './status.js'
import { runAction } from './actions.js'
import { buildFindDecisionTrace } from './decision-trace.js'
import { BudgetTracker } from './budget.js'

/** 工具面里走 chat 源（经 hub/index.js 入口）的只读动作；管理动作仍直调动作面。 */
const CHAT_ACTIONS = new Set(['sessions', 'list', 'find', 'quote', 'state', 'read', 'search'])

/** 指纹：版本号来自装配方注入，便于事后分清「库长了」还是「加了分量」。 */
export function createFingerprints(version) {
  function featFingerprint(f) {
    const on = (k) => (f[k] ? 1 : 0)
    return `v${version}; phrase=${on('phraseBoostEnabled')},entity=${on('entityBoostEnabled')},ident=${on('identityBoostEnabled')},recall=${on('recallBoostEnabled')},cover=${on('coverageDemoteEnabled')},dedup=${on('dropCoveredSingleEnabled')},tagfloor=${on('tagStopwordFloorEnabled')},tagmulti=${on('tagMultiCharOnlyEnabled')}`
  }
  function timingFingerprint(t) {
    if (!t) return ''
    const parts = [
      ['q', t.query], ['r', t.recall], ['s', t.stats],
      ['f', t.features], ['sc', t.score], ['k', t.rank], ['a', t.attach],
    ]
    const main = parts.map(([k, v]) => `${k}=${Number.isFinite(v) ? Math.trunc(v) : 0}`).join(',')
    if (Number.isFinite(t.attachShown)) {
      const sub = [
        ['ap', t.attachPost], ['am', t.attachMark], ['ae', t.attachEcho],
        ['al', t.attachLoop], ['as', t.attachStats], ['ak', t.attachPack], ['n', t.attachShown],
      ].map(([k, v]) => `${k}=${Number.isFinite(v) ? Math.trunc(v) : 0}`).join(',')
      return `${main}; ${sub}`
    }
    return main
  }
  function boundaryFingerprint(b) {
    if (!b) return ''
    const parts = [['setup', b.setup], ['core', b.core], ['post', b.post]]
    return parts.map(([k, v]) => `${k}=${Number.isFinite(v) ? Math.trunc(v) : 0}`).join(',')
  }
  return { featFingerprint, timingFingerprint, boundaryFingerprint }
}

/** 从执行上下文取当前会话出生目录（工作区）；取不到返回空串，交检索层退化为不过滤。 */
function currentCwdOf(exec) {
  return String(
    exec?.agent?.session?.header?.cwd ??
      exec?.agent?.session?.cwd ??
      exec?.session?.header?.cwd ??
      exec?.session?.cwd ??
      '',
  ).trim()
}

/** 从执行上下文取当前会话号；取不到返回空串（留痕用，不参与权限判定）。 */
function currentSessionIdOf(exec) {
  return String(
    exec?.agent?.session?.header?.id ??
      exec?.agent?.session?.id ??
      exec?.session?.header?.id ??
      exec?.session?.id ??
      '',
  ).trim()
}

/**
 * 建溯流工具服务：返回 xh_suliu 工具定义与面板管理动作入口。
 * @param {object} deps 启注入的适配器（开库/配置/路径/归藏只读能力/采集/受众）
 */
export function createHubService({
  getConfig,
  paths,
  getRawConfig,
  ensureOpen,
  getStoreReason,
  getChannelState,
  recall,
  collect,
  approvedFoldLoader = null,
  version = '0.0.0',
  storeApi = {},
} = {}) {
  const {
    roomsFromConfig,
    roomOfCwd,
    workspaceAllowlistForCwd,
    relevanceForLibrary,
    DEFAULTS = { relevance: {} },
    readLibraryMeta,
    logQueryIfEnabled,
  } = storeApi
  const { featFingerprint, timingFingerprint, boundaryFingerprint } = createFingerprints(version)
  let budget = new BudgetTracker(getConfig()?.budget)

  const toolDef = {
    name: 'xh_suliu',
    description:
      '查心海归档的旧记忆。只读：sessions 列会话、list 列条目（可按会话 / 日期、可正序从头翻）、find 按词找、quote 按原话整句找回（标点 / 空白 / 字形有差异也认，会说明是哪一级对上）、state 看单条状态、read 取原文。' +
      '归属 / 清理 / 采集 / 诊断等管理动作不在本体工具面开放，请走本机面板或命令行。',
    parameters: {
      type: 'object',
      properties: {
        action: {
          type: 'string',
          enum: ['sessions', 'list', 'find', 'quote', 'state', 'read'],
          description: '选动作，默认 list。不知道会话号时先 sessions 再 list。要按原话找回某一句用 quote。',
        },
        query: { type: 'string', description: 'find 检索词或大意（带「昨天 / 上周 / 12 月」等时间词会多压一道日期条件，收窄零命中自动放开）；quote 要查的原话片段（能原样贴就原样贴）。' },
        session: { type: 'string', description: '定位会话：全串或短号前缀都认（read/state/list）。' },
        entry: { type: 'string', description: '条目 id（find/list 括号内整串）；纯序号需配 session。' },
        block: { type: 'string', description: 'read 按块回放：给 find 行尾「｜块 xxx」那串。' },
        around: { type: 'number', description: 'read 翻轮：0 本条（默认）、1 上一轮、-1 下一轮、2 前后两轮。' },
        thinking: { type: 'boolean', description: 'read 是否回捞本条思考原文；默认只给字数。' },
        detail: { type: 'boolean', description: 'find 是否附相关度分，默认不附。' },
        kind: { type: 'string', enum: ['user', 'model'], description: '按来源类型筛：user=入站消息，model=模型输出；不是按身份分主人/他人，身份用 identity。' },
        since: { type: 'string', description: '起始日期（11-08 / 2026-11-08），按本地日界；list / find / quote / state 同口径。' },
        until: { type: 'string', description: '截止日期（含当天，口径同 since）。' },
        from: {
          anyOf: [{ type: 'string' }, { type: 'number' }],
          description: '更细的起始时间（含）：ISO 时间（带时区，或不带时区按本地时间）或毫秒整数。纯日期按当地 00:00:00.000；与 since/until 同时给取交集。',
        },
        to: {
          anyOf: [{ type: 'string' }, { type: 'number' }],
          description: '更细的截止时间（含）：ISO 时间或毫秒整数。纯日期按当地当天 23:59:59.999；与 since/until 同时给取交集。',
        },
        order: { type: 'string', enum: ['desc', 'asc'], description: 'list 排序：desc 最新在前（默认），asc 从头正序连排、不参与打分。' },
        offset: { type: 'number', description: 'list/find 翻页偏移，续跑取已取条数。' },
        limit: { type: 'number', description: '返回条数上限。' },
      },
      additionalProperties: false,
    },
    output: {
      schema: {
        type: 'object',
        properties: {
          ok: { type: 'boolean' },
          status: { type: 'string', description: 'T-105 结果状态：hit/empty/unavailable/disabled/audience_denied（partial 预留）；参数形状不对时为内部 invalid。旧调用方可忽略。' },
          text: { type: 'string' },
          note: { type: 'string' },
        },
        required: ['ok', 'status'],
      },
      render: (_args, out) => [
        { type: 'text', text: String(out?.ok ? out.text : `[心海无补充：${out?.note || '原因不明'}]`) },
      ],
    },
    async execute(args, exec) {
      const tIn = Date.now()
      const cfg = getConfig()
      const { map: channelMap, load: channelLoad } = getChannelState()
      const ready = ensureOpen()
      if (!ready) {
        return { ok: false, status: ACTION_STATUS.UNAVAILABLE, note: '心海暂不可用，回退本体回忆。' }
      }
      const feat = cfg.features
      const action = String(args?.action ?? 'list').trim().toLowerCase()
      // 工作区隔离（P1-2 / T-158）：模型接口不暴露 cwd / allWorkspaces，目录一律取当前 exec 的 cwd；
      // 跨工作区改由配置 workspace.allWorkspaces 决定。工具参数里的内部键与目录键一律先剥掉再装配——
      // 误传不扩大范围，也不依赖宿主是否强制 additionalProperties:false（GLM 审核 2026-12-31 第 1 项）。
      const base = { ...(args ?? {}) }
      for (const key of ['allWorkspaces', 'cwd', '__audience', '__workspaceAllowlist', '__channel', 'sessionId']) delete base[key]
      const execCwd = currentCwdOf(exec)
      const roomListNow = roomsFromConfig(getRawConfig())
      // 房间会话按房间收紧：即使全局开了 workspace.allWorkspaces，也只允许本房间工作区。
      const roomScoped = !!roomOfCwd(execCwd, roomListNow)
      const all = cfg?.workspace?.allWorkspaces === true && !roomScoped
      const effectiveArgs = { ...base, __channel: 'tool' }
      // 主人侧默认按配置给跨区档；外人侧下面强制收回 false。
      if (all) effectiveArgs.allWorkspaces = true
      // 受众门（独立开关）：先判侧别，再据此定目录与可见范围。
      let audience = null
      let noCtxGuest = false
      if (feat.audienceGateEnabled) {
        audience = audienceOf(exec, execCwd, channelMap, cfg?.audience, ready.db, {
          rooms: roomListNow,
        })
        if (!audience) {
          if (feat.audienceNoCtxOwnerEnabled) {
            // S4-2 临时放宽（默认关）：判不出上下文时落回内核既有 null=主人侧兼容（S4-2 之前的旧行为）。
            // 不硬造无 cwd 的 owner 受众：那样会被主人侧目录门拒，开关反而失效；旧兼容仍受 allowlist 范围约束。
            audience = null
          } else {
            // S4-2 fail-closed：判不出上下文不再让 null 落进内核，按无会话、场景未知的外人拒答。
            audience = guestAudience(execCwd)
            noCtxGuest = true
          }
        }
        effectiveArgs.__audience = audience
      } else {
        // 受众门关闭只允许“确认是主人侧 / 单机无会话兼容”的调用；不能据此把已识别的群聊或访客
        // 降成旧 null=owner 路径。这里只做拒绝判定，不给 effectiveArgs 注入受众，保持既有主人侧兼容。
        let detected = null
        try {
          detected = audienceOf(exec, execCwd, channelMap, cfg?.audience, ready.db, {
            rooms: roomListNow,
          })
        } catch {
          // R4-15：受众门关闭不是绕过权限的开关。探测本身抛错时无法确认调用方，
          // 也必须 fail-closed 直接拒绝——绝不能让 null 落进旧主人兼容路径。
          return {
            ok: false, status: ACTION_STATUS.AUDIENCE_DENIED,
            note: '受众判定失败，已拒绝；受众门关闭时也不回退主人侧。',
          }
        }
        if (detected?.side === SIDE.GUEST) {
          return {
            ok: false, status: ACTION_STATUS.AUDIENCE_DENIED,
            note: '检测到群聊或访客调用，已拒绝；受众门关闭时也不回退主人侧。',
          }
        }
      }
      if (audience?.side === SIDE.GUEST) {
        // P1-2：外人侧不认任何传入目录 / 跨工作区开关，强制收回当前目录。
        effectiveArgs.allWorkspaces = false
        if (execCwd) effectiveArgs.cwd = execCwd
        else delete effectiveArgs.cwd
      } else if (!all && execCwd) {
        // 主人侧目录只认 exec 的 cwd（入参 cwd 已在 base 处剥除，这里无需再判空）。
        effectiveArgs.cwd = execCwd
      }
      // 检索可见目录白名单（T-39）：只给主人侧；外人侧不享受，仍只认当前群目录。
      // 房间会话按房间收紧：只许本房间工作区，不再叠加全局 workspace.allowlist。
      if (audience?.side !== SIDE.GUEST) {
        effectiveArgs.__workspaceAllowlist = workspaceAllowlistForCwd(execCwd, roomListNow, cfg?.workspace?.allowlist ?? [])
      }
      // collect 属写库管理动作：本体工具面不开放，只走面板 / CLI / 自动钩子；这里直接拦。
      if (action === 'collect') {
        return { ok: false, status: ACTION_STATUS.DISABLED, note: '采集等管理动作请走本机面板或命令行，本体工具面不开放。', text: '' }
      }
      const started = Date.now()
      try {
        const recallCfg = { ...cfg, paths, storeReason: getStoreReason(), channelLoad, settings: getRawConfig(), approvedFoldLoader }
        // 阶段 2：只读检索动作一律先过 hub/index.js 源入口（受众门 + chat 源适配器）；
        // 其余 / 管理动作仍走动作面（工具面已由 MANAGEMENT_ACTIONS 拦下）。
        const result = CHAT_ACTIONS.has(action)
          ? recall({
              source: 'chat',
              action,
              cwd: execCwd,
              exec,
              audience,
              legacyOwner: audience === null,
              db: ready.db,
              args: effectiveArgs,
              budget,
              cfg: recallCfg,
              query: effectiveArgs.query,
              allWorkspaces: effectiveArgs.allWorkspaces === true || effectiveArgs.allWorkspaces === 'true',
              rooms: roomListNow,
              channelMap,
              audienceCfg: cfg?.audience,
            })
          : runAction(ready.db, action, effectiveArgs, budget, recallCfg)
        const outcome = finalizeActionOutcome(action, result)
        const tAfterCore = Date.now()
        const latencyMs = Date.now() - started
        const hitCount = Array.isArray(result.hits) ? result.hits.length : result.hits ?? 0
        const fp = featFingerprint(feat)
        const tp = timingFingerprint(result.timings)
        const bp = boundaryFingerprint({ setup: started - tIn, core: latencyMs, post: Date.now() - tAfterCore })
        // T-140：留痕补三列——会话、侧别、Top K 条目 id（按命中顺序，最多 10 个）。
        const topIds = Array.isArray(result.hits) ? result.hits.map((h) => h?.entryId).filter(Boolean).slice(0, 10) : []
        // S4-2 埋点：判不出上下文被 fail-closed 成 guest 的调用，note 用固定前缀标记（放最前，避免被 200 字截掉）。
        const baseNote = result.ok ? [fp, tp, bp].filter(Boolean).join('; ') : result.note
        const note = noCtxGuest ? (baseNote ? `audience=no-ctx; ${baseNote}` : 'audience=no-ctx') : baseNote
        // T-86：find 的结构化判定理由只进 query_log.decision；compute 失败不阻日志。
        let decision
        if (action === 'find' && result?.ok === true) {
          try {
            let libraryEntryCount = 1
            try { libraryEntryCount = readLibraryMeta(ready.db)?.N ?? 1 } catch { libraryEntryCount = 1 }
            const rel = cfg?.relevance ?? {}
            const eff = relevanceForLibrary(rel, libraryEntryCount)
            decision = buildFindDecisionTrace({ ...result, status: outcome.status }, {
              minScore: eff.minScore, weakBand: eff.weakBand, relaxFactor: eff.relaxFactor, tier: eff.tier,
              coverageHardLine: rel.coverageHardLine ?? DEFAULTS.relevance.coverageHardLine,
              coverageTagFloor: rel.coverageTagFloor ?? DEFAULTS.relevance.coverageTagFloor,
              marginGap: rel.marginGap ?? DEFAULTS.relevance.marginGap,
              weakBatch: outcome.status === 'empty' && Array.isArray(result.hits) && result.hits.length > 0,
              offset: effectiveArgs.offset,
            })
          } catch { decision = undefined }
        }
        logQueryIfEnabled(ready.db, cfg, {
          query: effectiveArgs.query,
          action,
          hitCount,
          latencyMs,
          note,
          // 会话号只来自受众结论或 exec 上下文；入参 sessionId 已剥除，不再作来源。
          sessionId: audience?.sessionId || currentSessionIdOf(exec),
          side: audience?.side || SIDE.OWNER,
          topIds,
          ...(decision ? { decision } : {}),
        })
        if (!result.ok) return { ok: false, status: outcome.status, note: result.note || '心海无补充。' }
        const cost = latencyMs < 1000 ? `${latencyMs}ms` : `${(latencyMs / 1000).toFixed(2)}s`
        const latencyLine = feat.latencyLineEnabled ? `\n（耗时 ${cost}）` : ''
        return { ok: true, status: outcome.status, text: `${result.text}${latencyLine}`, note: '' }
      } catch (error) {
        // 静默降级：不向会话抛检索错误。
        return { ok: false, status: ACTION_STATUS.UNAVAILABLE, note: String(error?.message ?? error).slice(0, 200) }
      }
    },
  }

  /**
   * 面板管理动作通道：回环面板显式发起，通道标 panel；内核据此放行管理动作，不挂受众兜底。
   * collect 走采集链路；其余动作交内核动作面。本体工具面走 tool 通道，进不到这里。
   */
  async function runPanelAction(action, args = {}) {
    const ready = ensureOpen()
    if (!ready) return { ok: false, note: '心海暂不可用。', text: '' }
    const cfg = getConfig()
    const channelArgs = { ...(args && typeof args === 'object' ? args : {}), __channel: 'panel' }
    if (action === 'collect') return collect(channelArgs)
    return runAction(ready.db, action, channelArgs, budget, { ...cfg, paths, storeReason: getStoreReason(), channelLoad: getChannelState().load, settings: getRawConfig(), approvedFoldLoader })
  }

  function reloadBudget(budgets) {
    if (budget) budget.budgets = budgets
  }

  return { toolDef, runPanelAction, reloadBudget }
}
