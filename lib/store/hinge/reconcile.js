/**
 * store/hinge/reconcile.js —— 启动对账（T-54，归藏启动编排，由启调用）：只做一次增量补漏，不造第二套采集协议。
 *
 * 对账三本账：
 *   1) 原始会话流水（dshHome/sessions）→ 帧库指纹：未 committed / size 变了的，走现有 collectRun 补采；
 *   2) 冷存副本（cold/<sid>/session.v4.jsonl.zstd）→ 帧库指纹：冷存有、库未 settled 且原始侧没有对应
 *      待补采会话的，复用现有 importAll 从冷存副本补录（不重新读宿主，不覆盖/删除已有副本）；
 *   3) 原始会话 → 冷存副本：库已 settled 但 cold 副本缺失或大小不符的，调用现有 copyToCold 补归档；
 *      autoGcEnabled 开着且 cold 副本缺失时不动手，避免与自动清冷存互相对抗。
 *
 * 索引水位：启动先看 indexGate；missing / stale 且源库有数据时调 healIndexIfNeeded 自愈，
 * 补采 / 补录后再复查一次。version / busy 不自动重建，只记入结果交上层告警。
 *
 * 安全口径：幂等（每步都走 defaultKnownIds / planBatch 去重）；单份 / 单阶段失败 catch 后继续或停下，
 * 不删除、不重建已有数据；每份 / 每批之间主动让出事件循环；不向外抛错（顶层兜底记 errors）。
 */

import { existsSync } from 'node:fs'
import { readdir, stat } from 'node:fs/promises'
import { join } from 'node:path'
import { listSessionFiles, copyToCold, describeColdFile } from './intake/collect.js'
import { assertSessionNotErased, partitionErasureBlocked } from './intake/erasure-gate.js'
import { captureRawSource, RAW_CLEAN_RULE_VERSION } from '../raw-archive.js'
import { defaultKnownIds } from './intake/known.js'
import { collectRun, importAll } from './index.js'
import { indexGate } from './derive/index-gate.js'
import { healIndexIfNeeded } from './derive/index-sync.js'
import { yieldToEventLoop, normalizeYieldEvery } from '../yield.js'

export const COLD_SESSION_FILE = 'session.v4.jsonl.zstd'
const MAX_STARTUP_SESSIONS = 50
const MAX_BATCH = 50

/** 冷存会话枚举：<cold>/<sessionId>/session.v4.jsonl.zstd（目录缺失返回 []，其它读错上抛）。 */
export async function listColdSessionFiles(coldDir) {
  const out = []
  if (!coldDir) return out
  let entries
  try {
    entries = await readdir(coldDir, { withFileTypes: true })
  } catch (error) {
    if (error?.code === 'ENOENT') return out
    throw error
  }
  for (const entry of entries) {
    if (!entry.isDirectory()) continue
    const dir = join(coldDir, entry.name)
    const file = join(dir, COLD_SESSION_FILE)
    let info
    try {
      info = await stat(file)
    } catch {
      continue
    }
    if (!info.isFile()) continue
    out.push({ id: entry.name, dir, file, cwd: '', size: info.size, mtimeMs: info.mtimeMs })
  }
  out.sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0))
  return out
}

/**
 * 纯计算：按 known 指纹把缺口分成三类。
 * @param {{rawFiles?:Array, coldFiles?:Array, known?:Map<string,number>|Set<string>, autoGcEnabled?:boolean}} o
 */
export function detectReconcileGaps({ rawFiles = [], coldFiles = [], known = new Map(), autoGcEnabled = false } = {}) {
  const settled = (file) => {
    if (known instanceof Map) return known.get(file.id) === file.size
    if (typeof known?.has === 'function') return known.has(file.id)
    return false
  }
  const rawGaps = rawFiles.filter((file) => !settled(file))
  const rawGapIds = new Set(rawGaps.map((file) => file.id))
  // 原始侧有对应文件的冷存副本不当作冷存补录源：未 settled 的归 rawGaps 补采，已 settled 但副本旧/残缺的归 archiveGaps 重抄；避免把旧副本回灌成新原文。
  const rawIds = new Set(rawFiles.map((file) => file.id))
  const coldGaps = coldFiles.filter((file) => !rawIds.has(file.id) && !settled(file))
  const coldById = new Map(coldFiles.map((file) => [file.id, file]))
  const archiveGaps = []
  const archiveSkipped = []
  for (const file of rawFiles) {
    if (rawGapIds.has(file.id)) continue
    const cold = coldById.get(file.id)
    if (cold && cold.size === file.size) continue
    if (!cold && autoGcEnabled) {
      archiveSkipped.push(file)
      continue
    }
    archiveGaps.push(file)
  }
  return { rawGaps, coldGaps, archiveGaps, archiveSkipped }
}

/** 读索引闸；异常收成 gate 对象，不向外抛。 */
function readGate(db) {
  try {
    return indexGate(db)
  } catch (error) {
    return { ok: false, code: 'error', reason: String(error?.message ?? error).slice(0, 160) }
  }
}

const HEALABLE = new Set(['index-missing', 'index-stale'])

/**
 * 启动对账主入口。所有依赖可注入便于单测；默认全部复用现役采集 / 补录 / 自愈入口。
 * @param {object} deps
 * @param {object} deps.db 帧库句柄（必需）
 * @param {object} deps.paths resolvePaths 产出
 * @param {object} [deps.cfg] resolveConfig 产出
 * @param {(level:string,message:string)=>void} [deps.log]
 * @param {Function} [deps.listFiles] 枚举原始会话（默认 listSessionFiles）
 * @param {Function} [deps.listColdFiles] 枚举冷存（默认 listColdSessionFiles）
 * @param {Function|Map|Set} [deps.knownIds] 已采指纹（默认 defaultKnownIds(db)）
 * @param {Function} [deps.collectRun] 补采入口
 * @param {Function} [deps.importAll] 冷存补录入口
 * @param {Function} [deps.copyToCold] 补归档入口
 * @param {Function} [deps.captureRaw] 补归档前的原始留档入口（默认 captureRawSource）
 * @param {Function} [deps.isSessionErasureBlocked] 清除账检查器（root, sessionId）=> boolean；未注入时有 root/sid 一律拦
 * @param {Function} [deps.heal] 索引自愈入口
 * @param {Function} [deps.yieldFn] 事件循环让出函数
 * @param {number} [deps.yieldEvery] 每几份让出一次
 * @param {number} [deps.maxSessions] 本轮最多处理多少份缺口（默认 50；0 = 不处理）
 * @param {number} [deps.batchSize] 补采每批份数（1~50）
 */
export async function reconcileOnStartup(deps = {}) {
  const {
    db,
    paths = {},
    cfg = {},
    log = () => {},
    isSessionErasureBlocked: erasureChecker = null,
    yieldFn = yieldToEventLoop,
    batchSize = cfg?.collect?.batchSize ?? cfg?.autoCollect?.batchSize ?? 5,
  } = deps
  const yieldEveryN = normalizeYieldEvery(deps.yieldEvery, 1)
  const out = {
    ok: false,
    rawFiles: 0,
    coldFiles: 0,
    rawGaps: 0,
    coldGaps: 0,
    archiveGaps: 0,
    archiveSkipped: 0,
    erasureSkipped: 0,
    collected: 0,
    collectedFailed: 0,
    coldImported: 0,
    coldImportFailed: 0,
    archived: 0,
    archiveFailed: 0,
    rawRemaining: 0,
    coldRemaining: 0,
    archiveRemaining: 0,
    remaining: 0,
    indexBefore: '',
    indexAfter: '',
    healed: false,
    warnings: [],
    errors: [],
    summary: '',
  }
  const logFn = typeof log === 'function' ? log : () => {}
  const warn = (message) => {
    out.warnings.push(message)
    try { logFn('warn', message) } catch { /* 日志失败不阻断对账 */ }
  }
  const fail = (message) => {
    out.errors.push(message)
    try { logFn('warn', message) } catch { /* 日志失败不阻断对账 */ }
  }
  const info = (message) => {
    try { logFn('info', message) } catch { /* 日志失败不阻断对账 */ }
  }
  if (!db) {
    out.errors.push('启动对账跳过：无可用帧库')
    out.summary = out.errors[0]
    return out
  }

  try {
    const effCfg = {
      ...cfg,
      collect: {
        ...(cfg?.collect && typeof cfg.collect === 'object' ? cfg.collect : {}),
        scope: Array.isArray(cfg?.collect?.scope) ? cfg.collect.scope : [],
      },
    }
    const scopePrefixes = effCfg.collect.scope.length
      ? effCfg.collect.scope
      : (paths.fishRoot ? [paths.fishRoot] : [])
    const maxRaw = deps.maxSessions === undefined ? MAX_STARTUP_SESSIONS : Number(deps.maxSessions)
    let budget = Number.isFinite(maxRaw) ? Math.max(0, Math.trunc(maxRaw)) : Infinity
    const batch = Math.max(1, Math.min(MAX_BATCH, Math.trunc(Number(batchSize)) || 5))
    const healers = deps.heal ?? healIndexIfNeeded

    async function healIndex(note) {
      const before = readGate(db)
      if (!HEALABLE.has(before.code)) return before
      try {
        const result = await healers(db, {
          features: effCfg.features,
          custom: effCfg.custom,
          note,
        })
        if (result?.healed) out.healed = true
        else if (result?.error) fail(`索引自愈失败（${before.code}）：${String(result.error).slice(0, 160)}`)
      } catch (error) {
        fail(`索引自愈异常（${before.code}）：${String(error?.message ?? error).slice(0, 160)}`)
      }
      return readGate(db)
    }

    // 1) 索引水位先行：缺索引 / 水位落后且源库有数据时，复用现有自愈重建，避免补录命中半套索引。
    let gate = readGate(db)
    out.indexBefore = gate.ok ? 'ok' : (gate.code || 'error')
    gate = await healIndex('startup-reconcile')
    if (!gate.ok && !HEALABLE.has(gate.code)) {
      warn(`启动对账：索引状态 ${gate.code || 'error'}（${String(gate.reason ?? '').slice(0, 120)}），不自动重建，仅补数据。`)
    }

    // 2) 枚举三本账。
    let rawFiles = []
    if (!paths.dshHome) {
      warn('启动对账：缺少 dshHome，跳过原始会话扫描')
    } else {
      try {
        const listed = await (deps.listFiles ?? listSessionFiles)(paths.dshHome, {
          allowedCwdPrefixes: scopePrefixes,
        })
        rawFiles = Array.isArray(listed) ? listed : []
      } catch (error) {
        fail(`启动对账枚举原始会话失败：${String(error?.message ?? error).slice(0, 120)}`)
      }
    }
    let coldFiles = []
    if (!paths.cold) {
      warn('启动对账：缺少 cold 目录配置，跳过冷存扫描')
    } else {
      try {
        const listed = await (deps.listColdFiles ?? listColdSessionFiles)(paths.cold)
        coldFiles = Array.isArray(listed) ? listed : []
      } catch (error) {
        fail(`启动对账枚举冷存失败：${String(error?.message ?? error).slice(0, 120)}`)
      }
    }

    // R4-02：清除账在案的会话不再对账补采 / 补录 / 补归档 —— 在写任何层之前整份剔除。
    const erasedRaw = partitionErasureBlocked(paths.root, rawFiles, erasureChecker)
    const erasedCold = partitionErasureBlocked(paths.root, coldFiles, erasureChecker)
    out.erasureSkipped = erasedRaw.blocked.length + erasedCold.blocked.length
    rawFiles = erasedRaw.allowed
    coldFiles = erasedCold.allowed

    let known
    try {
      const injected = deps.knownIds
      if (injected instanceof Map || injected instanceof Set) known = injected
      else if (typeof injected === 'function') known = injected(db)
      else known = defaultKnownIds(db)
    } catch (error) {
      fail(`启动对账读取已采指纹失败：${String(error?.message ?? error).slice(0, 120)}`)
      known = new Map()
    }

    const autoGcEnabled = Boolean(cfg?.autoCollect?.gc?.autoGcEnabled)
    const gaps = detectReconcileGaps({ rawFiles, coldFiles, known, autoGcEnabled })
    out.rawFiles = rawFiles.length
    out.coldFiles = coldFiles.length
    out.rawGaps = gaps.rawGaps.length
    out.coldGaps = gaps.coldGaps.length
    out.archiveGaps = gaps.archiveGaps.length
    out.archiveSkipped = gaps.archiveSkipped.length

    // 3) 原始会话漏采 / 增量变化：复用 collectRun（分批，单份失败不拖垮整批）。
    let rawAttempted = 0
    if (gaps.rawGaps.length > 0 && budget > 0) {
      const cap = Math.min(gaps.rawGaps.length, budget)
      while (rawAttempted < cap) {
        const take = Math.max(1, Math.min(batch, cap - rawAttempted))
        let run
        try {
          run = await (deps.collectRun ?? collectRun)({
            db,
            paths,
            cfg: effCfg,
            args: { batchSize: take },
            yieldFn,
            yieldEvery: yieldEveryN,
            isSessionErasureBlocked: erasureChecker,
          })
        } catch (error) {
          fail(`启动对账补采异常：${String(error?.message ?? error).slice(0, 160)}`)
          break
        }
        if (!run?.ok) {
          fail(`启动对账补采失败：${String(run?.error ?? '未知错误').slice(0, 160)}`)
          break
        }
        const okCount = Number(run.okCount ?? 0) || 0
        const errs = Array.isArray(run.errors) ? run.errors : []
        const attempted = Number(run.plan?.slice?.length ?? 0) || (okCount + errs.length)
        out.collected += okCount
        out.collectedFailed += errs.length
        for (const entry of errs) fail(`补采失败：${String(entry).slice(0, 140)}`)
        rawAttempted += attempted
        budget -= attempted
        // 失败条目下一轮再试；不在同一次启动里原地热重试同一个坏会话。
        if (errs.length > 0 || attempted <= 0) break
      }
    }
    out.rawRemaining = Math.max(0, gaps.rawGaps.length - rawAttempted)

    // 4) 冷存有、原始侧无对应待补采会话、库未 settled：复用 importAll，以冷存副本就地补录。
    let coldAttempted = 0
    if (gaps.coldGaps.length > 0 && budget > 0) {
      const todo = gaps.coldGaps.slice(0, Math.min(gaps.coldGaps.length, budget))
      try {
        const imp = await (deps.importAll ?? importAll)({
          paths: { ...paths },
          db,
          features: effCfg.features ?? {},
          custom: effCfg.custom ?? {},
          ownerSpeaker: effCfg.collect?.ownerSpeaker ?? '',
          knownIds: known,
          batchSize: Math.min(MAX_BATCH, Math.max(1, todo.length)),
          yieldFn,
          yieldEvery: yieldEveryN,
          isSessionErasureBlocked: erasureChecker,
          listFiles: async () => todo,
          // 冷存副本已就位：不再 copyToCold 一次，直接把副本路径交给 ingestFile。
          // R4-09：不许再注入 sha256:'' 的假副本 —— 现读 cold 文件算真实 sha256，与留档逐字节对齐。
          copyFile: async (srcFile) => describeColdFile(srcFile),
        })
        const imported = Number(imp?.imported ?? 0) || 0
        const failed = Number(imp?.failed ?? 0) || 0
        const errs = Array.isArray(imp?.errors) ? imp.errors : []
        out.coldImported += imported
        out.coldImportFailed += failed
        coldAttempted = Math.min(todo.length, imported + failed)
        for (const entry of errs) fail(`冷存补录失败：${String(entry).slice(0, 140)}`)
        if (!imp?.ok) fail(`启动对账冷存补录失败：${String(imp?.note ?? '枚举失败').slice(0, 160)}`)
        budget -= coldAttempted
      } catch (error) {
        fail(`启动对账冷存补录异常：${String(error?.message ?? error).slice(0, 160)}`)
      }
    }
    out.coldRemaining = Math.max(0, gaps.coldGaps.length - coldAttempted)

    // 5) 原始会话已入账但冷存副本缺失 / 不齐：复用 copyToCold 补齐副本（已开 autoGc 且缺失的跳过）。
    let archiveAttempted = 0
    if (gaps.archiveGaps.length > 0 && budget > 0 && paths.cold) {
      const todo = gaps.archiveGaps.slice(0, Math.min(gaps.archiveGaps.length, budget))
      let sinceYield = 0
      for (const file of todo) {
        try {
          // R4-02：写前再看一眼清除账（枚举后可能有人提交彻底清除）。
          assertSessionNotErased(paths.root, file.id, erasureChecker)
          // R4-09：覆盖 cold 副本前先用原始留档留住这份源字节；留档失败就不覆盖。
          const rawArchive = await (deps.captureRaw ?? captureRawSource)({
            root: paths.root,
            sourcePath: file.file,
            sessionId: file.id,
            cleanVersion: effCfg.cleanVersion || RAW_CLEAN_RULE_VERSION,
          })
          if (!rawArchive || rawArchive.ok !== true) {
            throw new Error('原始留档失败：' + String(rawArchive?.error ?? '未写入').slice(0, 100))
          }
          const copy = await (deps.copyToCold ?? copyToCold)(file.file, paths.cold, file.id)
          // R4-09：补归档后按真实哈希确认两边同源；空哈希 / 不一致都不算成功。
          if (!copy?.sha256 || copy.sha256 !== rawArchive.record?.sha256) {
            throw new Error('原始留档与冷存副本不一致（源文件可能正在变化），本份未入库')
          }
          out.archived++
        } catch (error) {
          out.archiveFailed++
          fail(`补归档失败（${file.id}）：${String(error?.message ?? error).slice(0, 120)}`)
        }
        archiveAttempted++
        budget--
        sinceYield++
        if (sinceYield >= yieldEveryN) {
          sinceYield = 0
          await yieldFn()
        }
      }
    }
    out.archiveRemaining = Math.max(0, gaps.archiveGaps.length - archiveAttempted)
    out.remaining = out.rawRemaining + out.coldRemaining + out.archiveRemaining

    // 6) 补录 / 补采后复查索引水位（如写入让水位落后则再自愈一次）。
    gate = readGate(db)
    if (HEALABLE.has(gate.code)) gate = await healIndex('startup-reconcile-after')
    out.indexAfter = gate.ok ? 'ok' : (gate.code || 'error')
    if (!gate.ok && !HEALABLE.has(gate.code)) {
      warn(`启动对账后索引状态 ${gate.code || 'error'}：${String(gate.reason ?? '').slice(0, 120)}`)
    }

    out.ok = out.errors.length === 0
    out.summary = `启动对账：原始 ${out.rawFiles} 份 / 冷存 ${out.coldFiles} 份；补采 ${out.collected}（失败 ${out.collectedFailed}）、冷存补录 ${out.coldImported}（失败 ${out.coldImportFailed}）、补归档 ${out.archived}（失败 ${out.archiveFailed}）；索引 ${out.indexBefore}→${out.indexAfter}${out.healed ? '（已自愈）' : ''}${out.remaining > 0 ? `；剩余 ${out.remaining} 份待后续` : ''}`
    if (out.ok || out.collected || out.coldImported || out.archived || out.healed) info(out.summary)
    else if (out.errors.length || out.warnings.length) warn(out.summary)
    return out
  } catch (error) {
    fail(`启动对账异常：${String(error?.message ?? error).slice(0, 200)}`)
    out.ok = false
    out.summary = out.errors[out.errors.length - 1]
    return out
  }
}
