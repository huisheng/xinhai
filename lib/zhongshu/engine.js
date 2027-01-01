/**
 * zhongshu/engine.js —— 中枢·启（装配入口）：心海插件契约 apply(ctx, config)。
 *
 * 宿主只通过 lib/zhongshu/index.js 进来；本层负责读配置、装配业务模块并把它们的
 * handler / 工具定义交给门登记，不再直接调用 ctx.on / ctx.tools.register 注册业务能力。
 * 中立内核（建库 / 检索管线 / 动作面 / 预算 / 日志 / 工具执行体 / 采集包装）在 ../store、../hub；
 * 本层只负责：
 *   - dsh 插件契约：name / inject / apply(ctx, config)（工具与钩子的宿主注册由门转接）；
 *   - 配置解析、开库、把业务公共入口注入的适配器传给模块并交门登记、启停与日志转发；
 *   - fish 数据目录路径推导。
 *
 * 边界（主稿 11.0 / 5.5）：
 *   - 检索只查心海自建帧库；本体 events 仅作分类标签挂接，不进候选集、不参与命中。
 *   - 不改 fish 本体 recall，不改 trillion / 全痕等他方插件，不回写对方 events / 库。
 *   - 心海报错 / 超时 / 库缺失 / 查不到，一律当「心海无补充」，回退本体原有回忆链路，
 *     不向会话抛检索错误、不打断本轮回复。
 *
 * 工具面：统一一个检索口 `xh_suliu`（溯流，定义与执行体在 ../hub/tool.js），动作面 sessions / list / find / state / read（B5 两步式，sessions 是 T-116 的会话入口）。
 */

import { copyFileSync, existsSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import {
  resolvePaths, resolveConfig, roomsFromConfig, roomOfCwd, migrateLegacyRooms,
  stripPatchSettings, patchSettingPaths, fillMissingSettings, readSettingsFile,
  relevanceForLibrary, workspaceAllowlistForCwd, DEFAULTS,
  openDb, probeDb, reclaimWal, recluster, backfillTrigramsAsync,
  registerAutoCollect, reconcileOnStartup, createCollectService,
  loadChannelMapsSync, setOwnChannelScene, clearOwnChannelScene, summarizeChannelLoad,
  readLibraryMeta, logQueryIfEnabled, HUB_STORE_PORT,
  SEAM_STORE_PORT, GARDEN_STORE_PORT, CHONGMING_STORE_PORT,
} from '../store/index.js'
import {
  SIDE, audienceOf, recall, createHubService, createFingerprints, configureHubStorePort,
  SEAM_HUB_PORT, GARDEN_HUB_PORT,
} from '../hub/index.js'
import { readApprovedFoldRules, isSessionErasureBlocked } from '../governance/index.js'
import {
  FileStore, createGate, deepMerge, stateDirectory, VERSION,
} from './gate.js'

// 溯流工具定义/执行体已回 hub；这里只转出既有测试/脚本依赖的指纹与分批编排入口。
export { planBatch } from '../store/index.js'
const fingerprints = createFingerprints(VERSION)
export const featFingerprint = fingerprints.featFingerprint
export const timingFingerprint = fingerprints.timingFingerprint
export const boundaryFingerprint = fingerprints.boundaryFingerprint

// 观隙 / 花园 / 重明各自运行时端口的装配材料（能力来自归藏、溯流公共入口）。
const SEAM_AUX_PORT = Object.freeze({ store: SEAM_STORE_PORT, hub: SEAM_HUB_PORT })
const GARDEN_AUX_PORT = Object.freeze({ store: GARDEN_STORE_PORT, hub: GARDEN_HUB_PORT })
const CHONGMING_AUX_PORT = Object.freeze({ store: CHONGMING_STORE_PORT })

export const name = 'fish-xinhai'

/** 只依赖 tools：它一定在；别的服务缺了也不影响降级。 */
export const inject = ['tools']

export function apply(ctx, config = {}) {
  // 溯流经归藏端口取只读规则/配置/状态能力；必须在任何 hub 调用前注入。
  configureHubStorePort(HUB_STORE_PORT)
  const paths = resolvePaths(config)
  const patchRaw = config && typeof config === 'object' ? config : {}
  const patchBase = stripPatchSettings(patchRaw)
  const patchIgnored = patchSettingPaths(patchRaw)
  // 可注入的建库函数，便于测试模拟「库不可用」。
  const openStore = typeof config.openStore === 'function' ? config.openStore : openDb

  const warn = (message) => {
    try {
      ctx.logger?.warn?.(`[xinhai] ${message}`)
    } catch {
      /* 日志失败不算故障 */
    }
  }
  const info = (message) => {
    try {
      ctx.logger?.info?.(`[xinhai] ${message}`)
    } catch {
      /* 忽略 */
    }
  }
  // 门：唯一接触宿主注册面的适配器；本层只装配、传 handler / 工具定义。
  const gate = createGate(ctx)

  // 面板稀疏覆盖层：部署配置（patchRaw）之上叠加 settings.json；面板写入后即时重算。
  const fileStore = new FileStore({ dir: stateDirectory(), file: 'settings.json' })

  // 帧库打开失败：不注册检索能力，心海缺席时本体照常工作（5.5）。
  let store = null
  let storeReason = ''
  // N3：存量归簇回填不再开库同步跑（库大后挡首查）；改装载后延迟异步触发，随 dispose 一起收。
  let reclusterTimer = null
  let reconcileTimer = null
  let disposed = false
  // 启动同步先读一次 settings：已存覆盖层立即生效，不让配置在异步装载完成前回落默认。
  // 迁移尚未跑完时 patch 仍作为旧口径兜底，迁移后 reload 只用 patchBase + settings。
  const bootSettings = readSettingsFile(fileStore.file, { mode: 'lenient' })
  let layer = bootSettings.ok ? bootSettings.raw : {}
  let patchSettingsFallback = false
  let cfg = resolveConfig(deepMerge(patchRaw, layer))
  // GLM 审核 2026-12-31 第 3 项：覆盖层读取状态要能在面板 / 诊断里看见。
  // 只记原因码（missing / parse-error / not-object / read-error）与是否退回 patch 旧口径，不带文件内容与路径。
  const settingsHealth = { ok: bootSettings.ok, reason: bootSettings.ok ? (bootSettings.exists ? 'ok' : 'missing') : String(bootSettings.reason || 'read-error'), patchFallback: false }

  // 场次映射（sessionId → scene）：fish channels.json 只读带 key 行 + 心海自持映射覆盖；
  // 起步异步载入，采集当批前刷新一次。
  let channelMap = new Map()
  // S4-4：最近一次 channels 载入结果（errors / sources 供 diag 显示载入状态）；尚未载入。
  let channelLoad = { map: channelMap, errors: [], sources: {} }

  const wiring = {
    paths,
    patchRaw,
    patchIgnored,
    settingsHealth,
    layer,
    store: null,
    storeReason: '',
    cfg,
    registeredTools: [],
    offTools: null,
    offAuto: null,
    // P1-1：面板保存走 settings 文件层（FileStore），不是帧库 store——帧库那个没有 mutate，
    // 原先面板 POST /settings 必 500。
    fileStore,
    reload: null,
    // P2-I：自持场次映射的管理接线与最近载入结果（面板读摘要用，不暴露 sessionId）。
    channelLoad: null,
    channelAdmin: null,
    logger: { warn, info },
  }

  // T-37 称呼标签：优先级＝配置显式（collect.ownerSpeaker）＞出厂默认值，用出厂值时启动说一声。
  // 「事件流最后一条 name-set:」这一档不实现，且不是漏做：心海按边界不读本体 events（只读帧库），
  // 上游 1.4.2 也把标记从 name-set: 换成了 owner-name:，并在 derive.js 里显式不认旧的。
  // 在这里重复实现一遍只会造出第二条真相，跟本体打架。
  if (cfg.collect?.ownerSpeakerSource === 'default' && cfg.collect?.ownerSpeaker) {
    info(`称呼标签用出厂默认「${cfg.collect.ownerSpeaker}」：配置里没写 collect.ownerSpeaker。要改请显式配。`)
  }

  const reclusterDelayMs = cfg.reclusterDelayMs
  function armRecluster() {
    if (!store || disposed || reclusterTimer !== null) return
    reclusterTimer = setTimeout(() => {
      reclusterTimer = null
      if (disposed) return
      const db = store?.db
      try { recluster(db) } catch { /* 回填失败不阻断检索 */ }
      // T-54：三元组存量回填改异步分批，每批让出事件循环；失败不阻断检索，查询侧回退现算兜底。
      try {
        backfillTrigramsAsync(db).catch(() => { /* 异步回填失败不阻断检索 */ })
      } catch { /* 启动异步回填失败不阻断检索 */ }
    }, reclusterDelayMs)
  }

  // T-54：启动后一次性对账（补漏采 / 补归档 / 索引水位自愈）。延迟触发且 unref，
  // 不挡 apply 返回；回调异步执行、内部与这里双重 catch 告警，dispose 时清定时器。
  function armStartupReconcile() {
    if (disposed || !store || reconcileTimer !== null) return
    if (!cfg.features?.collectEnabled) return
    const rawDelay = Number(config.reconcileDelayMs)
    const delay = Number.isFinite(rawDelay) && rawDelay >= 0 ? Math.min(rawDelay, 60_000) : 3000
    reconcileTimer = setTimeout(() => {
      reconcileTimer = null
      if (disposed || !store) return
      const ready = ensureOpen()
      if (!ready?.db) return
      Promise.resolve()
        .then(() => reconcileOnStartup({
          db: ready.db,
          paths,
          cfg,
          isSessionErasureBlocked,
          log: (level, message) => (level === 'warn' ? warn(message) : info(message)),
        }))
        .catch((error) => {
          warn(`启动对账失败：${String(error?.message ?? error).slice(0, 160)}`)
        })
    }, delay)
    if (typeof reconcileTimer.unref === 'function') reconcileTimer.unref()
  }
  // F1（0.6.1）：索引库损坏被 openDb 隔离后，启动日志要指明 index.db 与隔离位置；服务继续走无索引慢路。
  function noteIndexQuarantine(s) {
    const q = s?.indexQuarantine
    if (!q) return
    warn(`索引库损坏已隔离：${q.to}（原错：${q.error}）；本次按无索引慢路启动，稍后自愈或跑 scripts/rebuild-index.mjs 重建`)
  }

  try {
    store = openStore(paths.db, { indexPath: paths.index })
    noteIndexQuarantine(store)
    wiring.store = store
    armRecluster()
  } catch (error) {
    storeReason = String(error?.message ?? error).slice(0, 120)
    wiring.storeReason = storeReason
    warn(`帧库打开失败，心海检索未挂载：${storeReason}`)
  }

  /**
   * 句柄自愈兜底：轻探当前句柄是否仍可用；若已被关闭 / 失效（database is not open），
   * 按库路径重开并替换 store。重开失败置空走原有静默降级，不在调用路径抛错。
   */
  function ensureOpen() {
    if (!store) return null
    try {
      probeDb(store.db)
      wiring.store = store
      return store
    } catch {
      try { store?.close?.() } catch { /* 旧句柄关闭失败忽略 */ }
      try {
        store = openStore(paths.db, { indexPath: paths.index })
        noteIndexQuarantine(store)
        wiring.store = store
        armRecluster()
        return store
      } catch (error) {
        warn(`帧库重开失败，心海检索未挂载：${String(error?.message ?? error).slice(0, 120)}`)
        store = null
        wiring.store = null
        return null
      }
    }
  }

  // S4-4：fish channels.json 只读且只认带 key 行；心海自持映射（channelsXinhai）覆盖同一会话。
  // 缺文件不算错；坏 JSON / 读失败收进 channelLoad.errors 给 diag 显示，不阻断挂载。
  // P2-1（0.6.0 审计）：启动时同步载入（文件很小、本地读取）——原来异步 .then() 在冷启动窗口
  // 按空映射判场景，群会话可能被误判成 private（越权方向）。同步后 apply 返回时映射已就绪。
  /** P2-I：重读 fish（只读）+ 自持映射，替换 audienceOf 每轮读的闭包 channelMap。 */
  function reloadChannelMaps() {
    const result = loadChannelMapsSync({ fishFile: paths.channels, ownFile: paths.channelsXinhai })
    channelMap = result.map
    channelLoad = result
    wiring.channelLoad = channelLoad
    return channelLoad
  }
  reloadChannelMaps()

  // 工具/采集服务由启装配并注入归藏读写与受众人选；业务模块不直接碰宿主 ctx。
  const collectService = createCollectService({
    paths,
    getConfig: () => cfg,
    ensureOpen,
    logger: { warn, info },
    getRawConfig: seamRawConfig,
    isDisposed: () => disposed,
    isGuestSide: (audience) => audience?.side === SIDE.GUEST,
    isSessionErasureBlocked,
    onChannels: (channels) => {
      channelMap = channels.map
      channelLoad = channels
      wiring.channelLoad = channelLoad
    },
  })
  const hubService = createHubService({
    getConfig: () => cfg,
    paths,
    getRawConfig: seamRawConfig,
    ensureOpen,
    getStoreReason: () => wiring.storeReason,
    getChannelState: () => ({ map: channelMap, load: channelLoad }),
    recall,
    collect: (args) => collectService.run(args, null),
    approvedFoldLoader: readApprovedFoldRules,
    version: VERSION,
    storeApi: {
      roomsFromConfig,
      roomOfCwd,
      workspaceAllowlistForCwd,
      relevanceForLibrary,
      DEFAULTS,
      readLibraryMeta,
      logQueryIfEnabled,
    },
  })

  // P2-I：主人侧本机面板写自持映射的唯一接线。只写 paths.channelsXinhai（绝不碰
  // paths.channels）；写成功后重读映射，下一轮受众判断即生效，重启后启动载入同样读到。
  wiring.channelAdmin = {
    summary: () => summarizeChannelLoad(channelLoad),
    setScene: async (sessionId, scene) => {
      const res = await setOwnChannelScene({
        fishFile: paths.channels, ownFile: paths.channelsXinhai, sessionId, scene,
      })
      if (res && res.ok === true) reloadChannelMaps()
      return res
    },
    clearScene: async (sessionId) => {
      const res = await clearOwnChannelScene({
        fishFile: paths.channels, ownFile: paths.channelsXinhai, sessionId,
      })
      if (res && res.ok === true) reloadChannelMaps()
      return res
    },
  }

  if (!gate.hasTools) {
    warn('没有 tools 服务，心海工具没注册')
  }

  /**
   * 重挂检索工具：面板改 recallEnabled / 相关档位后先卸旧定义再按最新 cfg 挂回。
   * execute 每轮读闭包内最新 cfg，数值类改动下次调用即生效。
   */
  function syncTools() {
    if (!gate.hasTools) return
    if (wiring.offTools) {
      try { wiring.offTools() } catch { /* 旧定义拆除失败忽略 */ }
      wiring.offTools = null
    }
    wiring.registeredTools = []
    if (!cfg.features.recallEnabled) return

    const registration = gate.registerTool(hubService.toolDef)
    if (!registration.ok) {
      warn(`xh_suliu 工具注册失败：${registration.reason || '未知原因'}`)
      wiring.offTools = null
      wiring.registeredTools = []
      return
    }
    wiring.offTools = registration.off || null
    wiring.registeredTools = [{ name: 'xh_suliu', reason: 'recallEnabled' }]
  }


  /**
   * 重挂自动采集钩子：collectEnabled 开关 / 自动采集档位变更后先摘旧钩子再按最新 cfg 挂回。
   */
  function syncAuto() {
    if (wiring.offAuto) {
      try { wiring.offAuto() } catch { /* 旧钩子拆除失败忽略 */ }
      wiring.offAuto = null
    }
    if (!store || !cfg.features.collectEnabled) return
    try {
      const auto = registerAutoCollect(gate, {
        paths,
        cfg: cfg.autoCollect,
        store,
        scope: cfg.collect?.scope ?? [],
        collect: (args) => collectService.run(args),
        log: (level, msg) => (level === 'warn' ? warn(msg) : info(msg)),
      })
      wiring.offAuto = typeof auto?.dispose === 'function' ? () => auto.dispose() : null
    } catch (error) {
      warn(`自动采集钩子挂载失败：${String(error?.message ?? error).slice(0, 120)}`)
    }
  }

  // ── 观隙（附属模块 lib/seam/）──────────────────────────────────────────────
  // 启动探测：目录在 → 动态挂载（seam.enabled 才注册 xh_seam 并供日记断档事实）；不在 → 留一行 diag。
  // 心海主流程不依赖观隙：模块缺失 / 加载失败 / 内部报错都不影响检索与采集。
  const seamEntry = new URL('../seam/index.js', import.meta.url)
  let seamHandle = null
  let seamState = { installed: false, enabled: false, toolRegistered: false }
  let seamToolOn = false
  let seamToolOff = null

  function seamRawConfig() {
    return deepMerge(patchSettingsFallback ? patchRaw : patchBase, wiring.layer)
  }

  function publishSeamState(status) {
    seamState = { ...seamState, ...(status && typeof status === 'object' ? status : {}) }
    wiring.seam = seamState
    wiring.registeredTools = (wiring.registeredTools || []).filter((tool) => tool?.name !== 'xh_seam')
    if (seamState.toolRegistered) {
      wiring.registeredTools = [...wiring.registeredTools, { name: 'xh_seam', reason: 'seamEnabled' }]
    }
  }


  function unmountSeamTool() {
    if (!seamToolOn) return
    try { seamToolOff?.() } catch { /* 工具拆除失败忽略 */ }
    seamToolOff = null
    seamToolOn = false
  }

  /** 按最新 seam 配置重算观隙启停：观隙只报 enabled，工具由启交门注册/摘除。 */
  function syncSeam() {
    if (disposed || !seamHandle) return
    try {
      const status = seamHandle.sync()
      const enabled = status?.enabled === true
      if (enabled) {
        if (!seamToolOn) {
          const reg = gate.registerTool(seamHandle.toolDef)
          if (reg.ok) {
            seamToolOn = true
            seamToolOff = reg.off || null
          } else {
            warn(`xh_seam 工具注册失败：${String(reg.reason || '未知原因').slice(0, 120)}`)
          }
        }
      } else {
        unmountSeamTool()
      }
      publishSeamState({ enabled, toolRegistered: seamToolOn })
    } catch (error) {
      warn(`观隙重算失败：${String(error?.message ?? error).slice(0, 120)}`)
    }
  }

  /** 启动探测 lib/seam/：存在则动态 import（ESM）挂载，不存在就只留一行 diag。 */
  function startSeam() {
    if (existsSync(fileURLToPath(seamEntry))) {
      import(seamEntry.href)
        .then(async (mod) => {
          await settingsReady
          if (disposed) return
          if (typeof mod?.attachSeam !== 'function') {
            info('附属模块：未安装')
            publishSeamState({ installed: false, enabled: false, toolRegistered: false })
            return
          }
          if (typeof mod?.configureSeamRuntimePort !== 'function') throw new Error('观隙模块缺少运行时端口装配口')
          mod.configureSeamRuntimePort(SEAM_AUX_PORT)
          seamHandle = mod.attachSeam({
            paths,
            getConfig: seamRawConfig,
            logger: { warn, info },
          })
          publishSeamState({ installed: true })
          syncSeam()
          if (!seamState.enabled) info('附属模块：已安装（未启用）')
          else info('附属模块：已安装（xh_seam；断档提醒由重明投递）')
        })
        .catch((error) => {
          warn(`附属模块加载失败：${String(error?.message ?? error).slice(0, 120)}`)
          info('附属模块：未安装')
          publishSeamState({ installed: false, enabled: false, toolRegistered: false })
        })
    } else {
      info('附属模块：未安装')
      publishSeamState({ installed: false, enabled: false, toolRegistered: false })
    }
  }

  // ── 花园（附属模块 lib/garden/）──────────────────────────────────────────────
  // 与观隙一样是可选附属：目录在且配置了 garden.path 才挂 xh_garden；
  // 模块缺失 / 加载失败 / 留言板出错都不影响检索、采集与观隙。
  const gardenEntry = new URL('../garden/index.js', import.meta.url)
  let gardenHandle = null
  let gardenState = { installed: false, enabled: false, toolRegistered: false }
  let gardenToolOn = false
  let gardenToolOff = null

  function publishGardenState(status) {
    gardenState = { ...gardenState, ...(status && typeof status === 'object' ? status : {}) }
    wiring.garden = gardenState
    wiring.registeredTools = (wiring.registeredTools || []).filter((tool) => tool?.name !== 'xh_garden')
    if (gardenState.toolRegistered) {
      wiring.registeredTools = [...wiring.registeredTools, { name: 'xh_garden', reason: 'gardenEnabled' }]
    }
  }

  function unmountGardenTool() {
    if (!gardenToolOn) return
    try { gardenToolOff?.() } catch { /* 工具拆除失败忽略 */ }
    gardenToolOff = null
    gardenToolOn = false
  }

  /** 按最新配置重算花园工具启停：花园只报 enabled，工具由启交门注册/摘除。 */
  function syncGarden() {
    if (disposed || !gardenHandle) return
    try {
      const status = gardenHandle.sync()
      const enabled = status?.enabled === true
      if (enabled) {
        if (!gardenToolOn) {
          const reg = gate.registerTool(gardenHandle.toolDef)
          if (reg.ok) {
            gardenToolOn = true
            gardenToolOff = reg.off || null
          } else {
            warn(`xh_garden 工具注册失败：${String(reg.reason || '未知原因').slice(0, 120)}`)
          }
        }
      } else {
        unmountGardenTool()
      }
      publishGardenState({ enabled, toolRegistered: gardenToolOn })
    } catch (error) {
      warn(`花园重算失败：${String(error?.message ?? error).slice(0, 120)}`)
    }
  }

  /** 启动探测 lib/garden/：存在则动态 import 挂载，不存在只留一行 diag。 */
  function startGarden() {
    if (existsSync(fileURLToPath(gardenEntry))) {
      import(gardenEntry.href)
        .then(async (mod) => {
          await settingsReady
          if (disposed) return
          if (typeof mod?.attachGarden !== 'function') {
            info('花园：未安装')
            publishGardenState({ installed: false, enabled: false, toolRegistered: false })
            return
          }
          if (typeof mod?.configureGardenRuntimePort !== 'function') throw new Error('花园模块缺少运行时端口装配口')
          mod.configureGardenRuntimePort(GARDEN_AUX_PORT)
          gardenHandle = mod.attachGarden({
            paths,
            getConfig: seamRawConfig,
            logger: { warn, info },
          })
          publishGardenState({ installed: true })
          syncGarden()
          if (!gardenState.enabled) info('花园：已安装（未配置 garden.path，未启用）')
          else if (gardenState.toolRegistered) info('花园：已安装（xh_garden）')
          else info('花园：已安装（xh_garden 未注册）')
        })
        .catch((error) => {
          warn(`花园模块加载失败：${String(error?.message ?? error).slice(0, 120)}`)
          info('花园：未安装')
          publishGardenState({ installed: false, enabled: false, toolRegistered: false })
        })
    } else {
      info('花园：未安装')
      publishGardenState({ installed: false, enabled: false, toolRegistered: false })
    }
  }

  /** 面板写入覆盖层后：重算生效配置 → 刷新预算 → 重挂工具与自动钩子。 */
  function reload() {
    if (disposed) return
    cfg = resolveConfig(deepMerge(patchSettingsFallback ? patchRaw : patchBase, wiring.layer))
    wiring.cfg = cfg
    wiring.storeReason = storeReason
    hubService.reloadBudget(cfg.budget)
    syncTools()
    syncAuto()
    syncSeam()
    syncGarden()
    syncRecallHint()
    syncChongming()
    collectService.syncBooks('装载')
  }

  // 面板写入后要重算生效配置：把 reload 交给 wiring，面板侧才拿得到（P1-1）。
  wiring.reload = reload

  // 面板管理动作通道：回环面板显式发起，通道标 panel；实现归 hub/tool.js。
  wiring.adminAction = hubService.runPanelAction

  syncTools()
  syncAuto()
  syncSeam()
  startSeam()
  startGarden()

  // 面板：挂回环只读状态 / 设置等本机路由；宿主无 webServer 时静默降级。先读覆盖层再按其重算。
  const offRoutes = gate.registerRoutes(wiring)

  // 启动链：先迁旧配置（只搬家、不改语义）→ 读覆盖层 → 重算（含装载时手写本库收录）→
  // 观隙挂载等这条链走完再 attach（xh_seam 注册时 rooms / 手写本库已就绪）。lib/seam 缺失时链路照常。
  const settingsReady = (async () => {
    try {
      const migrated = migrateLegacyRooms({ settingsPath: fileStore.file, logger: { warn, info } })
      if (migrated && migrated.ok === false && migrated.reason !== 'no-settings') {
        warn(`旧配置迁移未完成：${String(migrated.error || migrated.reason || '未知原因').slice(0, 120)}`)
      }
    } catch (error) {
      warn(`旧配置迁移失败：${String(error?.message ?? error).slice(0, 120)}`)
    }
    let loaded = {}
    let settingsReadOk = true
    try {
      loaded = await fileStore.read()
      settingsHealth.ok = true
      settingsHealth.reason = 'ok'
    } catch (error) {
      settingsReadOk = false
      loaded = {}
      const message = String(error?.message ?? error)
      settingsHealth.ok = false
      settingsHealth.reason = /无法解析|JSON/.test(message) ? 'parse-error' : (error?.settingsReason || 'read-error')
      warn(`覆盖层配置读取失败，按部署默认运行：${message.slice(0, 120)}`)
    }
    let migratedPatch = false
    let settingsReadFailed = false
    if (!settingsReadOk) {
      settingsReadFailed = true
      if (patchIgnored.length > 0) patchSettingsFallback = true
    }
    if (settingsReadOk && patchIgnored.length > 0) {
      try {
        const planned = fillMissingSettings(loaded, patchRaw)
        if (planned.invalidGroups.length > 0) {
          warn(`settings.json 中的 ${planned.invalidGroups.join('、')} 不是对象，patch 对应键未迁入；请把该项改成对象或删掉后重启`)
        }
        if (planned.moved.length > 0) {
          const file = fileStore.file
          if (existsSync(file)) {
            const backup = `${file}.patch-migrate.bak`
            if (!existsSync(backup)) copyFileSync(file, backup)
          }
          loaded = await fileStore.mutate((current) => fillMissingSettings(current, patchRaw).next)
          migratedPatch = true
          info(`patch 索引配置已迁入 settings.json：${planned.moved.join('、')}`)
        }
      } catch (error) {
        if (patchIgnored.length > 0) patchSettingsFallback = true
        warn(`patch 索引配置迁移失败，settings.json 未改动，本次按 patch 旧口径兜底：${String(error?.message ?? error).slice(0, 120)}`)
      }
    }
    if (patchIgnored.length > 0) {
      if (patchSettingsFallback) {
        const why = settingsReadFailed ? '本次 settings 读取失败，迁移未执行' : '本次迁移未完成'
        warn(`patch 中的 ${patchIgnored.join('、').slice(0, 200)} 暂按旧口径兜底：features/custom 已收口到 settings.json，但${why}`)
      } else {
        let tail = ''
        if (!migratedPatch) {
          const stillMissing = fillMissingSettings(loaded, patchRaw).moved
          if (stillMissing.length > 0) tail = '（迁移未完成）'
        }
        warn(`patch 中的 ${patchIgnored.join('、').slice(0, 200)} 已不再生效：features/custom 只认 settings.json${tail}`)
      }
    }
    if (!disposed) {
      settingsHealth.patchFallback = patchSettingsFallback
      wiring.layer = loaded && typeof loaded === 'object' ? loaded : {}
      reload()
      armStartupReconcile()
    }
    return wiring.layer
  })()

  /** 取当前 payload 会话并核对是否确认的主人私聊；cwd 的取法由调用方保持各自原口径。 */
  function resolveOwnerPrivateSession(payload, cwdOf) {
    try {
      const session = payload?.agent?.session ?? payload?.session ?? null
      const sid = String(session?.header?.id ?? session?.id ?? '').trim()
      if (!sid) return null
      const opened = ensureOpen()
      if (!opened?.db) return null
      const cwd = cwdOf(session)
      const rooms = roomsFromConfig(seamRawConfig())
      const aud = audienceOf({
        sessionId: sid, db: opened.db, cwd,
        channelMap, audienceCfg: cfg?.audience, rooms,
      })
      if (aud?.side !== SIDE.OWNER || aud?.world !== 'private') return null
      return { sid, cwd, rooms }
    } catch { return null }
  }

  let hintHandle = null
  let hintStarting = false
  /** 关闭时连钩子都不挂；配置重算改成开启时再挂，关闭立即摘除。 */
  function syncRecallHint() {
    if (disposed) return
    if (cfg?.features?.recallHintEnabled !== true) {
      if (hintHandle) { try { hintHandle.dispose?.() } catch {} ; hintHandle = null }
      return
    }
    void startRecallHint()
  }
  /** The hint is an opt-in host pre-step trial; audience is re-derived read-only on every candidate turn. */
  async function startRecallHint() {
    if (disposed || hintHandle || hintStarting || cfg?.features?.recallHintEnabled !== true) return
    hintStarting = true
    try {
      const mod = await import('../seam/index.js')
      if (disposed || hintHandle || cfg?.features?.recallHintEnabled !== true) return
      const built = mod.createRecallHintHandler({
        getConfig: () => cfg, logger: { warn },
        authorize: (payload) => (
          resolveOwnerPrivateSession(payload, (session) => String(session?.header?.cwd ?? '')) !== null
        ),
      })
      const registration = gate.registerPreStep(built.handler, { prepend: true })
      if (!registration.ok) {
        try { built.dispose?.() } catch {}
        hintHandle = null
        warn(`回看提示试验：未挂载（${registration.reason || '未知原因'}）`)
        return
      }
      hintHandle = {
        dispose() {
          try { built.dispose?.() } catch {}
          try { registration.off?.() } catch {}
        },
      }
      info('回看提示试验：已挂载（默认关，features.recallHintEnabled=true 才生效）')
    } catch (error) { warn(`回看提示试验加载失败：${String(error?.message ?? error).slice(0, 120)}`) }
    finally { hintStarting = false }
  }

  let chongmingHandle = null
  let chongmingStarting = false
  /** 重明日期时间行默认关；只有显式打开才动态挂 pre-step，关闭立即摘除。 */
  function syncChongming() {
    if (disposed) return
    if (cfg?.features?.chongmingEnabled !== true) {
      if (chongmingHandle) { try { chongmingHandle.dispose?.() } catch {} ; chongmingHandle = null }
      return
    }
    if (chongmingHandle) {
      try { chongmingHandle.reloadConfig?.() } catch { /* 配置重载失败不阻断其它模块 */ }
      return
    }
    void startChongming()
  }
  async function startChongming() {
    if (disposed || chongmingHandle || chongmingStarting || cfg?.features?.chongmingEnabled !== true) return
    chongmingStarting = true
    try {
      const mod = await import('../chongming/index.js')
      if (disposed || chongmingHandle || cfg?.features?.chongmingEnabled !== true) return
      if (typeof mod?.configureChongmingRuntimePort !== 'function') throw new Error('重明模块缺少运行时端口装配口')
      mod.configureChongmingRuntimePort(CHONGMING_AUX_PORT)
      const weatherRefresher = typeof mod?.createWeatherRefresher === 'function'
        ? mod.createWeatherRefresher({ getConfig: () => cfg, getPaths: () => paths, logger: { warn } })
        : null
      const built = mod.createChongmingHandler({
        getConfig: () => cfg, logger: { warn }, getPaths: () => paths,
        diarySource: {
          probe: (payload, options) => {
            try { return seamHandle?.diarySource?.probe?.(payload, options) ?? null } catch { return null }
          },
          clearLegacy: () => {
            try { return seamHandle?.diarySource?.clearLegacy?.() ?? false } catch { return false }
          },
        },
        resolveTarget: (payload) => {
          try {
            const found = resolveOwnerPrivateSession(payload, (session) => String(session?.header?.cwd ?? session?.cwd ?? '').trim())
            if (!found) return null
            return { ok: true, sessionId: found.sid, roomName: roomOfCwd(found.cwd, found.rooms)?.name ?? '' }
          } catch { return null }
        },
        gardenSource: {
          probe: (input) => {
            try { return gardenHandle?.probeReminder?.(input) ?? null } catch { return null }
          },
          commit: (probe) => {
            try { return gardenHandle?.commitReminder?.(probe) === true } catch { return false }
          },
        },
      })
      const registration = gate.registerPreStep(built.handler, { prepend: true })
      if (!registration.ok) {
        try { built.dispose?.() } catch {}
        chongmingHandle = null
        warn(`重明：未挂载（${registration.reason || '未知原因'}）`)
        return
      }
      chongmingHandle = {
        dispose() {
          try { weatherRefresher?.stop?.() } catch {}
          try { built.dispose?.() } catch {}
          try { registration.off?.() } catch {}
        },
        reloadConfig() { try { weatherRefresher?.reload?.() } catch {} },
      }
      weatherRefresher?.start?.()
      info('重明：已挂载（日期时间行、天气、节日节气、观隙日记断档提醒、花园未读；主人私聊与已授权群）')
    } catch (error) { warn(`重明加载失败：${String(error?.message ?? error).slice(0, 120)}`) }
    finally { chongmingStarting = false }
  }

  function shutdown() {
    disposed = true
    if (hintHandle) { try { hintHandle.dispose() } catch {} hintHandle = null }
    if (chongmingHandle) { try { chongmingHandle.dispose() } catch {} chongmingHandle = null }
    if (offRoutes) {
      try { offRoutes() } catch { /* 路由拆除失败忽略 */ }
    }
    if (seamHandle) {
      try { seamHandle.dispose() } catch { /* 观隙拆除失败忽略 */ }
      seamHandle = null
    }
    unmountSeamTool()
    if (gardenHandle) {
      try { gardenHandle.dispose() } catch { /* 花园拆除失败忽略 */ }
      gardenHandle = null
    }
    unmountGardenTool()
    if (wiring.offTools) {
      try { wiring.offTools() } catch { /* 工具拆除失败忽略 */ }
    }
    if (wiring.offAuto) {
      try { wiring.offAuto() } catch { /* 钩子拆除失败忽略 */ }
    }
    if (reclusterTimer !== null) {
      try { clearTimeout(reclusterTimer) } catch { /* 清不掉不阻断 */ }
      reclusterTimer = null
    }
    if (reconcileTimer !== null) {
      try { clearTimeout(reconcileTimer) } catch { /* 清不掉不阻断 */ }
      reconcileTimer = null
    }
    // 关库前先收 WAL：停机是最后一次能干净截断的机会（有活跃读快照时自动放弃）。
    if (store) reclaimWal(store)
    try {
      store?.close?.()
    } catch {
      /* 关闭失败不算故障 */
    }
  }

  // 停用回调走门：cordis 的 ctx.effect(fn) 会立即调用 fn，并把「返回值」当作停用 disposer 注册。
  // 门内部传工厂 () => shutdown，不能直接传 shutdown（否则装载当下就关库）。
  const lifecycle = gate.onShutdown(shutdown)
  if (!lifecycle.ok && lifecycle.reason !== '宿主生命周期不可用') {
    warn(`停用回调挂载失败：${lifecycle.reason || '未知原因'}`)
  }

  info(`已挂载（帧库：${paths.db}）`)

  return {
    close() {
      shutdown()
    },
    dispose() {
      shutdown()
    },
    /** 面板 / 测试直调的管理动作通道（channel=panel）；本体工具面不走这里。 */
    adminAction: (action, args) => wiring.adminAction(action, args),
  }
}

