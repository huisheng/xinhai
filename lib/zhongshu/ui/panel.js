/**
 * zhongshu/ui/panel.js —— 心海面板后端（门侧界面与路由适配；路线 B：自带本地 web 服务）。
 *
 * 与动作面同一套两层配置：
 *   cordis.patch.yml 的 config → 部署默认（需重启生效；features/custom 除外，只认 settings.json）
 *   $DSH_HOME/state/<pkg>/settings.json → 稀疏覆盖层（面板写入，即时生效；索引相关配置唯一来源）
 *
 * 主要挂两条本机回环路由：
 *   GET  /api/dsh-fish-xinhai/state    只读快照（库规模 / 生效配置 / 默认值 / 注册工具）
 *   POST /api/dsh-fish-xinhai/settings  写一个白名单路径（value=null = 删除覆盖，回落部署默认）
 * 另有 P2-I 的自持场次映射路由：GET/POST /api/dsh-fish-xinhai/channels（只写 channelsXinhai）。
 *
 * 安全口径：
 *   - Host 必须是回环主机；写操作再校验同源（sec-fetch-site / Origin / Referer 主机比对），挡跨站 CSRF 与 DNS rebinding。
 *   - 焊死项（受众门矩阵 / cwd 墙 / 写库门 / 脱敏口径 / 出厂默认档位）不进白名单，面板写不进来。
 *   - 快照只给计数与路径存在性，不带原文 / 昵称 / userId / 会话 id。
 */

import { readFileSync } from 'node:fs'
import {
  FileStore, DEFAULTS, pkg, diagInfo, importanceSummary, libraryCounts, summarizeChannelLoad, stateDirectory,
} from '../../store/index.js'
import { recentDecisionTraces, reviewContextFor } from '../../hub/index.js'
import {
  benchReviewView, drawBenchReviewBatch, judgeBenchReview, undoBenchReview,
} from '../../governance/index.js'

const STATE_PATH = `/api/${pkg}/state`
const SETTINGS_PATH = `/api/${pkg}/settings`
const ACTION_PATH = `/api/${pkg}/action`
const CHANNELS_PATH = `/api/${pkg}/channels`
const BENCH_PATH = `/api/${pkg}/bench`
const NO_CACHE = { 'cache-control': 'no-store' }
const MAX_BODY_BYTES = 16384

/** 默认允许的回环主机名。 */
const LOOPBACK_HOSTS = ['localhost', '127.0.0.1', '::1']

/* ------------------------------------------------------------------ */
/* 版本                                                                */
/* ------------------------------------------------------------------ */

export const VERSION = (() => {
  try {
    const manifest = JSON.parse(readFileSync(new URL('../../../package.json', import.meta.url), 'utf8'))
    return typeof manifest.version === 'string' && manifest.version !== '' ? manifest.version : '0.0.0'
  } catch {
    return '0.0.0'
  }
})()

/* ------------------------------------------------------------------ */
/* 白名单：面板允许写的配置路径                                          */
/* ------------------------------------------------------------------ */

const FEATURE_KEYS = Object.keys(DEFAULTS.features)
const BUDGET_KEYS = Object.keys(DEFAULTS.budget)
const FUSION_KEYS = Object.keys(DEFAULTS.relevance.fusion)
const IDENTITY_KEYS = Object.keys(DEFAULTS.relevance.identity)
const BM25_KEYS = Object.keys(DEFAULTS.relevance.bm25)
/** 进阶档标量权重 / 阈值（折叠进面板，警示「不懂别动」）。 */
const RELEVANCE_SCALAR = [
  'minScore', 'relaxFactor', 'phraseIdfFloor', 'coverageDemoteLambda', 'recallBoostBase',
  'weakBand', 'marginGap', 'coverageTagFloor',
]
const CUSTOM_KEYS = ['stopSingle', 'synonyms', 'aliases']

/** 递归取对象自有键路径段集合。 */
function allowedLeafPaths() {
  const paths = new Set()
  for (const k of FEATURE_KEYS) paths.add(`features.${k}`)
  for (const k of BUDGET_KEYS) paths.add(`budget.${k}`)
  for (const k of RELEVANCE_SCALAR) paths.add(`relevance.${k}`)
  for (const k of FUSION_KEYS) paths.add(`relevance.fusion.${k}`)
  for (const k of IDENTITY_KEYS) paths.add(`relevance.identity.${k}`)
  for (const k of BM25_KEYS) paths.add(`relevance.bm25.${k}`)
  for (const k of CUSTOM_KEYS) paths.add(`custom.${k}`)
  paths.add('audience.whitelist')
  paths.add('audience.blacklist')
  return paths
}

const ALLOWED_PATHS = allowedLeafPaths()

/** 路径是否在面板白名单内；未知 / 焊死路径一律拒收。 */
export function isAllowedPath(path) {
  return typeof path === 'string' && ALLOWED_PATHS.has(path)
}

/* ------------------------------------------------------------------ */
/* 两层覆盖层                                                          */
/* ------------------------------------------------------------------ */

// 设置覆盖层的落盘权在存储侧（T-156）：状态目录、FileStore 与库统计都从归藏公共入口取，不进门。
// 面板只拿实例、调 mutate 提交改动，不自己拼路径、不自己写文件。下面这行是向后兼容的转发出口。
export { FileStore, pkg, stateDirectory }

/** 深拼：override 逐层盖到 base 上；返回新对象，不改入参。 */
export function deepMerge(base, override) {
  const out = { ...(base && typeof base === 'object' ? base : {}) }
  if (!override || typeof override !== 'object') return out
  for (const [key, value] of Object.entries(override)) {
    if (value && typeof value === 'object' && !Array.isArray(value) &&
      out[key] && typeof out[key] === 'object' && !Array.isArray(out[key])) {
      out[key] = deepMerge(out[key], value)
    } else {
      out[key] = value
    }
  }
  return out
}

function setByPath(layer, parts, value) {
  let node = layer
  for (let i = 0; i < parts.length - 1; i++) {
    const seg = parts[i]
    if (!node[seg] || typeof node[seg] !== 'object' || Array.isArray(node[seg])) node[seg] = {}
    node = node[seg]
  }
  node[parts[parts.length - 1]] = value
}

function deleteByPath(layer, parts) {
  let node = layer
  for (let i = 0; i < parts.length - 1; i++) {
    node = node?.[parts[i]]
    if (!node || typeof node !== 'object') return
  }
  delete node[parts[parts.length - 1]]
}

/* ------------------------------------------------------------------ */
/* 回环校验与报文                                                       */
/* ------------------------------------------------------------------ */

/** Host 头里的裸主机名；裸 IPv6（两个及以上冒号）不按 host:port 剥端口。 */
function bareHost(host) {
  const text = String(host ?? '').split(',')[0]?.trim() ?? ''
  if (text === '') return ''
  const lower = text.toLowerCase()
  const bracketed = /^\[([^\]]+)\](?::\d+)?$/.exec(lower)
  if (bracketed) return bracketed[1]
  if (/^[0-9a-f:]+$/.test(lower) && (lower.match(/:/g) ?? []).length >= 2) return lower
  return lower.replace(/:\d+$/, '')
}

/** 从 Origin / Referer 头取 URL；坏件 / 非 http(s) 回 null。 */
function sourceUrl(header) {
  const raw = String(header ?? '').trim()
  if (!raw) return null
  try {
    const url = new URL(raw)
    return url.protocol === 'http:' || url.protocol === 'https:' ? url : null
  } catch { return null }
}

function effectivePort(url) {
  if (url.port) return url.port
  if (url.protocol === 'https:') return '443'
  if (url.protocol === 'http:') return '80'
  return ''
}

/** Host 头与来源 URL 的 hostname + 有效端口必须完全一致（同名不同端口也拒）。 */
function sameAuthority(hostHeader, source) {
  const hostText = String(hostHeader ?? '').split(',')[0]?.trim() ?? ''
  if (hostText === '') return false
  let target = null
  try { target = new URL(`${source.protocol}//${hostText}`) } catch { return false }
  return bareHost(target.hostname).toLowerCase() === bareHost(source.hostname).toLowerCase() &&
    effectivePort(target) === effectivePort(source)
}

/** 面板请求是否来自本机回环。Host 必须是回环主机名。 */
export function isAdmitted(request) {
  const host = bareHost(request?.headers?.host)
  if (host === '') return false
  return LOOPBACK_HOSTS.some((entry) => host === entry)
}

/**
 * 写操作同源校验：挡跨站 CSRF / DNS rebinding。
 * - sec-fetch-site 存在且非 same-origin / none → 拒；
 * - Origin 头存在时（含空串 / null / 坏 URL）必须同 hostname + 有效端口；Origin 头缺失才回落 Referer；
 * - 两者都无头（curl / 本体内部直连）放行，不误伤非浏览器调用。
 */
export function isSameOrigin(request) {
  const headers = request?.headers ?? {}
  const site = String(headers['sec-fetch-site'] ?? '').toLowerCase()
  if (site && site !== 'same-origin' && site !== 'none') return false
  const host = String(headers.host ?? '').split(',')[0]?.trim() ?? ''
  if (host === '') return false
  // 头一旦出现就按它裁决（空白 / null / 坏件都拒），不能再回落 Referer 或当无头放行。
  if (Object.prototype.hasOwnProperty.call(headers, 'origin') && headers.origin !== undefined) {
    const source = sourceUrl(headers.origin)
    return Boolean(source) && sameAuthority(host, source)
  }
  if (Object.prototype.hasOwnProperty.call(headers, 'referer') && headers.referer !== undefined) {
    const source = sourceUrl(headers.referer)
    return Boolean(source) && sameAuthority(host, source)
  }
  return true
}

function writeJson(res, status, body) {
  res.writeHead(status, { 'content-type': 'application/json; charset=utf-8', ...NO_CACHE })
  res.end(JSON.stringify(body))
}

async function readJsonBody(request, limit = MAX_BODY_BYTES) {
  const chunks = []
  let received = 0
  try {
    for await (const chunk of request) {
      const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)
      received += buffer.byteLength
      if (received > limit) return { ok: false, error: '请求体过大' }
      chunks.push(buffer)
    }
  } catch {
    return { ok: false, error: '无法读取请求体' }
  }
  if (chunks.length === 0) return { ok: false, error: '需要一个 JSON 请求体' }
  try {
    const parsed = JSON.parse(Buffer.concat(chunks).toString('utf8'))
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed)
      ? { ok: true, value: parsed }
      : { ok: false, error: '请求体必须是 JSON 对象' }
  } catch {
    return { ok: false, error: '请求体不是合法 JSON' }
  }
}

/* ------------------------------------------------------------------ */
/* 只读快照                                                             */
/* ------------------------------------------------------------------ */

/** 组装只读状态快照。面板与工具读同一份口径；不泄原文 / 昵称 / userId / 会话 id。 */
export function buildState(wiring) {
  const cfg = wiring.cfg
  const db = wiring.store?.db ?? null
  const diag = diagInfo(db, wiring.paths, { features: cfg.features, storeReason: wiring.storeReason })
  // GLM 审核 2026-12-31 第 3 项：覆盖层读取状态进快照，并混进「降级 / 提示」让面板直接看见。
  // 只给原因码与是否退回 patch 旧口径，不带文件内容、路径或配置值。
  const settings = settingsHealthOf(wiring)
  const reasons = [...(Array.isArray(diag.reasons) ? diag.reasons : []), ...settings.notes]
  return {
    ok: true,
    now: Date.now(),
    plugin: { name: pkg, entry: 'fish-xinhai', version: VERSION },
    settings: settings.health,
    effective: {
      budget: cfg.budget,
      relevance: cfg.relevance,
      custom: cfg.custom,
      audience: cfg.audience,
      features: cfg.features,
      autoCollect: cfg.autoCollect,
    },
    defaults: {
      budget: DEFAULTS.budget,
      relevance: DEFAULTS.relevance,
      custom: DEFAULTS.custom,
      audience: DEFAULTS.audience,
      features: DEFAULTS.features,
    },
    whitelist: [...ALLOWED_PATHS],
    patchIgnored: Array.isArray(wiring.patchIgnored) ? wiring.patchIgnored.slice() : [],
    // P2-I：自持场次映射只给数量 / 状态的安全摘要（不含 sessionId）。
    channels: summarizeChannelLoad(wiring.channelLoad),
    tools: wiring.registeredTools.slice(),
    db: { ...diag.db, ...libraryCounts(db), importance: importanceSummary(db), decisions: recentDecisionTraces(db), paths: diag.paths, reasons },
  }
}

/** 覆盖层健康摘要：结构化原因码 + 面板提示文案（坏档时黑名单 / 房间等按默认运行，必须显眼）。 */
const SETTINGS_REASON_TEXT = {
  'parse-error': 'settings.json 无法解析，本次按部署默认运行：黑名单 / 白名单 / 房间 / 采集范围等覆盖项未生效',
  'not-object': 'settings.json 不是 JSON 对象，本次按部署默认运行：黑名单 / 白名单 / 房间 / 采集范围等覆盖项未生效',
  'read-error': 'settings.json 读取失败，本次按部署默认运行：黑名单 / 白名单 / 房间 / 采集范围等覆盖项未生效',
  missing: 'settings.json 不存在，按部署默认运行',
}
export function settingsHealthOf(wiring) {
  const raw = wiring?.settingsHealth
  const health = raw && typeof raw === 'object'
    ? { ok: raw.ok !== false, reason: String(raw.reason || (raw.ok === false ? 'read-error' : 'ok')), patchFallback: raw.patchFallback === true }
    : { ok: true, reason: 'unknown', patchFallback: false }
  const notes = []
  if (!health.ok) notes.push(SETTINGS_REASON_TEXT[health.reason] ?? SETTINGS_REASON_TEXT['read-error'])
  if (health.patchFallback) notes.push('settings 读取或迁移失败，features/custom 暂按 cordis.patch.yml 旧口径兜底；修好 settings.json 并重启后收口')
  return { health, notes }
}

/* ------------------------------------------------------------------ */
/* 路由注册                                                             */
/* ------------------------------------------------------------------ */

/**
 * 挂两条路由：读状态、改设置。
 * @returns {Function|null} 反注册回调；宿主没有 webServer 时返回 null。
 */
export function registerRoutes(ctx, wiring) {
  let webServer = null
  // 宿主 ctx 是 Cordis 代理：webServer 没写进 inject 时，直接读 ctx.webServer 会抛
  // 「cannot get property without inject」。先用不走 inject 约束的 ctx.get，再兼容普通对象桩。
  try { webServer = ctx?.get?.('webServer') ?? null } catch { webServer = null }
  if (webServer === null || typeof webServer.register !== 'function') {
    try { webServer = ctx?.webServer ?? null } catch { webServer = null }
  }
  if (webServer === null || typeof webServer.register !== 'function') return null

  const register = (path, handler) => {
    try {
      // auth 默认要求认证；显式写出，避免宿主以后改默认值时悄悄变成公开路由。
      return webServer.register({ kind: 'exact', path, auth: 'required', handler })
    } catch (error) {
      wiring.logger?.warn?.(`${pkg}: 路由注册失败 ${path}: ${error?.message ?? error}`)
      return null
    }
  }

  const onState = register(STATE_PATH, (request, response) => {
    if (!isAdmitted(request)) return writeJson(response, 403, { ok: false, error: '禁止：来源不匹配' })
    const method = request.method === undefined ? 'GET' : request.method
    if (method !== 'GET' && method !== 'HEAD') return writeJson(response, 405, { ok: false, error: '方法不允许' })
    try {
      writeJson(response, 200, buildState(wiring))
    } catch (error) {
      writeJson(response, 200, { ok: false, error: error?.message ?? String(error) })
    }
  })

  // P2-I：自持场次映射（channelsXinhai）读安全摘要 / 写群聊或私聊。写只走 channelAdmin 闭包，
  // 不经过 settings 白名单，也不能由请求指定路径；新映射由 boot 重读后立即生效。
  const onChannels = register(CHANNELS_PATH, async (request, response) => {
    if (!isAdmitted(request)) return writeJson(response, 403, { ok: false, error: '禁止：来源不匹配' })
    if (!isSameOrigin(request)) return writeJson(response, 403, { ok: false, error: '禁止：非同源来源' })
    const method = request.method === undefined ? 'GET' : request.method
    if (method === 'GET' || method === 'HEAD') {
      return writeJson(response, 200, { ok: true, ...summarizeChannelLoad(wiring.channelLoad) })
    }
    if (method !== 'POST') return writeJson(response, 405, { ok: false, error: '方法不允许' })
    const ct = String(request.headers?.['content-type'] ?? '').split(';')[0].trim().toLowerCase()
    if (ct !== 'application/json') return writeJson(response, 415, { ok: false, error: 'content-type 必须是 application/json' })
    const body = await readJsonBody(request)
    if (!body.ok) return writeJson(response, 400, { ok: false, error: body.error })
    const value = body.value
    const action = value.action === undefined ? 'set' : value.action
    if (action !== 'set' && action !== 'clear') {
      return writeJson(response, 400, { ok: false, error: 'action 只接受 set 或 clear' })
    }
    const admin = wiring.channelAdmin
    if (!admin || typeof admin !== 'object') {
      return writeJson(response, 500, { ok: false, error: '映射写入未就绪' })
    }
    try {
      const result = action === 'set'
        ? (typeof admin.setScene === 'function' ? await admin.setScene(value.sessionId, value.scene) : null)
        : (typeof admin.clearScene === 'function' ? await admin.clearScene(value.sessionId) : null)
      if (!result) return writeJson(response, 500, { ok: false, error: '映射写入未就绪' })
      if (result.ok !== true) {
        const code = typeof result.code === 'string' ? result.code : 'error'
        const status = code === 'invalid_session_id' || code === 'invalid_scene' ? 400
          : code === 'malformed_own_file' || code === 'unsafe_own_path' ? 409
          : 500
        return writeJson(response, status, { ok: false, code, error: result.error ?? '映射写入失败' })
      }
      return writeJson(response, 200, { ...result, channels: summarizeChannelLoad(wiring.channelLoad) })
    } catch (error) {
      return writeJson(response, 500, { ok: false, error: error?.message ?? String(error) })
    }
  })

  // 基准抽检：只读原卷 + 本机反馈账；查询原句与条目片段只走回环同源面板，不进 /state。
  const withBenchContext = (item) => {
    if (!item) return null
    const context = reviewContextFor(wiring.store?.db ?? null, item)
    return {
      ...item,
      contexts: Array.isArray(context.contexts) ? context.contexts : [],
      contextUnavailable: context.unavailable === true,
    }
  }
  const benchPayload = (result) => {
    if (!result.ok) {
      return {
        ok: true,
        ready: result.ready === true,
        code: result.code,
        error: result.error,
        summary: result.summary ?? null,
        item: null,
      }
    }
    return {
      ok: true,
      ready: true,
      summary: result.summary,
      item: withBenchContext(result.item),
      ...(result.undone ? { undone: result.undone } : {}),
    }
  }
  const benchErrorStatus = (code) => {
    if (code === 'bad-size' || code === 'bad-id' || code === 'bad-verdict') return 400
    return 409
  }
  const onBench = register(BENCH_PATH, async (request, response) => {
    if (!isAdmitted(request)) return writeJson(response, 403, { ok: false, error: '禁止：来源不匹配' })
    if (!isSameOrigin(request)) return writeJson(response, 403, { ok: false, error: '禁止：非同源来源' })
    const method = request.method === undefined ? 'GET' : request.method
    if (method === 'GET' || method === 'HEAD') {
      try {
        return writeJson(response, 200, benchPayload(benchReviewView(wiring.paths.root)))
      } catch (error) {
        return writeJson(response, 500, { ok: false, error: error?.message ?? String(error) })
      }
    }
    if (method !== 'POST') return writeJson(response, 405, { ok: false, error: '方法不允许' })
    const ct = String(request.headers?.['content-type'] ?? '').split(';')[0].trim().toLowerCase()
    if (ct !== 'application/json') return writeJson(response, 415, { ok: false, error: 'content-type 必须是 application/json' })
    const body = await readJsonBody(request)
    if (!body.ok) return writeJson(response, 400, { ok: false, error: body.error })
    const { action, id, verdict, size, fresh } = body.value
    try {
      let result
      if (action === 'draw') result = drawBenchReviewBatch(wiring.paths.root, { size, fresh: fresh === true })
      else if (action === 'judge') result = judgeBenchReview(wiring.paths.root, { id, verdict })
      else if (action === 'undo') result = undoBenchReview(wiring.paths.root)
      else return writeJson(response, 400, { ok: false, error: 'action 只接受 draw / judge / undo' })
      if (!result.ok) {
        return writeJson(response, benchErrorStatus(result.code), {
          ok: false,
          ready: result.ready === true,
          code: result.code,
          error: result.error,
          summary: result.summary ?? null,
        })
      }
      return writeJson(response, 200, benchPayload(result))
    } catch (error) {
      return writeJson(response, 500, { ok: false, error: error?.message ?? String(error) })
    }
  })

  // 管理动作通道：仅回环本机面板可调；动作白名单与受众兜底由内核 adminAction 闭包把关。
  const onAction = register(ACTION_PATH, async (request, response) => {
    if (!isAdmitted(request)) return writeJson(response, 403, { ok: false, error: '禁止：来源不匹配' })
    if (!isSameOrigin(request)) return writeJson(response, 403, { ok: false, error: '禁止：非同源来源' })
    if (request.method !== undefined && request.method !== 'POST') {
      return writeJson(response, 405, { ok: false, error: '方法不允许' })
    }
    const ct = String(request.headers?.['content-type'] ?? '').split(';')[0].trim().toLowerCase()
    if (ct !== 'application/json') return writeJson(response, 415, { ok: false, error: 'content-type 必须是 application/json' })
    const body = await readJsonBody(request)
    if (!body.ok) return writeJson(response, 400, { ok: false, error: body.error })
    const { action, args } = body.value
    if (typeof action !== 'string' || action === '') {
      return writeJson(response, 400, { ok: false, error: '缺少 action' })
    }
    if (typeof wiring.adminAction !== 'function') {
      return writeJson(response, 500, { ok: false, error: '管理通道未就绪' })
    }
    try {
      const res = await wiring.adminAction(action, args && typeof args === 'object' ? args : {})
      writeJson(response, 200, res)
    } catch (error) {
      writeJson(response, 200, { ok: false, error: error?.message ?? String(error) })
    }
  })

  const onSettings = register(SETTINGS_PATH, async (request, response) => {
    if (!isAdmitted(request)) return writeJson(response, 403, { ok: false, error: '禁止：来源不匹配' })
    if (!isSameOrigin(request)) return writeJson(response, 403, { ok: false, error: '禁止：非同源来源' })
    if (request.method !== undefined && request.method !== 'POST') {
      return writeJson(response, 405, { ok: false, error: '方法不允许' })
    }
    const ct = String(request.headers?.['content-type'] ?? '').split(';')[0].trim().toLowerCase()
    if (ct !== 'application/json') return writeJson(response, 415, { ok: false, error: 'content-type 必须是 application/json' })
    const body = await readJsonBody(request)
    if (!body.ok) return writeJson(response, 400, { ok: false, error: body.error })
    const { path, value } = body.value
    if (typeof path !== 'string' || path === '') {
      return writeJson(response, 400, { ok: false, error: '缺少 path' })
    }
    if (!isAllowedPath(path)) {
      return writeJson(response, 400, { ok: false, error: `未知或不可写字段 '${path}'` })
    }
    const parts = path.split('.')
    // P1-1：设置走 settings 覆盖层（FileStore）。帧库 store 没有 mutate，之前这里必 500。
    const store = wiring.fileStore
    if (!store || typeof store.mutate !== 'function') {
      return writeJson(response, 500, { ok: false, error: '配置写入未就绪' })
    }
    try {
      const next = await store.mutate((current) => {
        const copy = JSON.parse(JSON.stringify(current ?? {}))
        if (value === null || value === undefined) deleteByPath(copy, parts)
        else setByPath(copy, parts, value)
        return copy
      })
      wiring.layer = next
      // 重算生效配置并重挂工具 / 钩子；失败不阻断面板读。
      wiring.reload?.()
      writeJson(response, 200, buildState(wiring))
    } catch (error) {
      writeJson(response, 500, { ok: false, error: error?.message ?? String(error) })
    }
  })

  return () => {
    for (const off of [onState, onSettings, onAction, onChannels, onBench]) {
      if (typeof off === 'function') {
        try { off() } catch { /* 宿主可能已拆除 */ }
      }
    }
  }
}
