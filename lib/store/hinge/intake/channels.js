/**
 * channels.js —— 读取 fish / 心海自持的 channels.json 场次记录，建 sessionId → scene 映射。
 *
 * 口径（阶段 4 · S4-4）：
 *   - fish 自己维护的 channels.json 对心海只读，心海永不写它；只认带 key 的行
 *     （typeof row.key === 'string' && row.key.trim()），与 dsh-fish readChannels 同尺；
 *   - 心海自持映射（own，paths.channelsXinhai = ~/.dsh-fish/xinhai/channels.json）存在则读，
 *     无 key 要求，覆盖 fish 的同一会话；
 *   - 缺文件不算错；坏 JSON / 读失败由 loadChannelMaps 收进 errors（diag 可见），不抛错。
 *
 * 兼容两种结构：
 *   - `{ version, list: [ { key, scene, sessionId } ] }`
 *   - 顶层数组 `[ { key, scene, sessionId } ]`
 */

import { readFile } from 'node:fs/promises'
import { readFileSync } from 'node:fs'

/** 归一合法场景串；非法/空返回空串。 */
function normScene(raw) {
  const s = String(raw ?? '').trim().toLowerCase()
  if (s === 'group' || s === 'private' || s === 'channel') return s
  // key 兜底：qq-group:<群号> / qq-private:<号>
  const key = String(raw ?? '')
  if (/^qq-group[-:]/.test(key)) return 'group'
  if (/^qq-private[-:]/.test(key)) return 'private'
  return ''
}

/** 单行化错误文案，避免 diag 一行被换行拆开。 */
function oneLine(raw, max = 160) {
  return String(raw ?? '').replace(/\s+/g, ' ').trim().slice(0, max)
}

/**
 * 读一份 channels.json 的明细（不抛错）。
 * @param {string} file
 * @param {{requireKey?: boolean}} [opts]
 * @returns {Promise<{map: Map<string,string>, status: 'loaded'|'missing'|'error', loaded: number, ignored: number, error: string|null}>}
 */
function applyChannelDoc(out, raw, requireKey) {
  let doc
  try {
    doc = JSON.parse(raw)
  } catch (error) {
    out.status = 'error'
    out.error = `JSON 解析失败：${oneLine(error?.message ?? error)}`
    return out
  }
  out.status = 'loaded'
  const list = Array.isArray(doc) ? doc : doc?.list
  if (!Array.isArray(list)) {
    out.status = 'error'
    out.error = '结构不符：缺 list 数组'
    return out
  }

  for (const item of list) {
    if (!item || typeof item !== 'object') {
      out.ignored++
      continue
    }
    if (requireKey && !(typeof item.key === 'string' && item.key.trim())) {
      out.ignored++
      continue
    }
    const sessionId = String(item.sessionId ?? item.id ?? '').trim()
    if (!sessionId) {
      out.ignored++
      continue
    }
    const scene = normScene(item.scene || item.key)
    if (!scene) {
      out.ignored++
      continue
    }
    out.map.set(sessionId, scene)
  }
  out.loaded = out.map.size
  return out
}

async function readChannelMap(file, { requireKey = false } = {}) {
  const out = { map: new Map(), status: 'missing', loaded: 0, ignored: 0, error: null }
  const target = typeof file === 'string' ? file.trim() : ''
  if (!target) return out
  let raw
  try {
    raw = await readFile(target, 'utf8')
  } catch (error) {
    if (error?.code === 'ENOENT') return out
    out.status = 'error'
    out.error = `读取失败：${oneLine(error?.message ?? error)}`
    return out
  }
  return applyChannelDoc(out, raw, requireKey)
}

/** 同步版：启动时用（冷启动先有映射再对外服务）；口径与 readChannelMap 一致。 */
function readChannelMapSync(file, { requireKey = false } = {}) {
  const out = { map: new Map(), status: 'missing', loaded: 0, ignored: 0, error: null }
  const target = typeof file === 'string' ? file.trim() : ''
  if (!target) return out
  let raw
  try {
    raw = readFileSync(target, 'utf8')
  } catch (error) {
    if (error?.code === 'ENOENT') return out
    out.status = 'error'
    out.error = `读取失败：${oneLine(error?.message ?? error)}`
    return out
  }
  return applyChannelDoc(out, raw, requireKey)
}

/**
 * 通用加载（xinhai 自持 / 旧口径）：保留旧语义，无 key 行也认。
 * @param {string} file channels.json 绝对路径
 * @returns {Promise<Map<string,string>>} sessionId → scene
 */
export async function loadChannelMap(file) {
  return (await readChannelMap(file)).map
}

/**
 * fish channels.json 只读加载：只认带 key 的行（与 dsh-fish readChannels 同尺），
 * 无 key / 缺 key 行忽略。
 * @param {string} file fish channels.json 绝对路径
 * @returns {Promise<Map<string,string>>} sessionId → scene
 */
export async function loadFishChannelMap(file) {
  return (await readChannelMap(file, { requireKey: true })).map
}

/**
 * 合并加载：fish（keyed-only）先、心海自持（own）后覆盖同一会话；缺文件不算错，
 * 坏 JSON / 读失败记进 errors 并保持不抛。
 * @param {{fishFile?:string, ownFile?:string}} [files]
 * @returns {Promise<{map: Map<string,string>, errors: string[], sources: {fish: object, own: object}}>}
 */
function buildChannelLoad(fish, own, fishFile, ownFile) {
  const errors = []
  if (fish.status === 'error') errors.push(`fish 映射（${fishFile ?? ''}）${fish.error}`)
  if (own.status === 'error') errors.push(`自持映射（${ownFile ?? ''}）${own.error}`)
  for (const [sessionId, scene] of own.map) fish.map.set(sessionId, scene)
  const source = (res, file) => ({
    file: typeof file === 'string' ? file : '',
    status: res.status,
    loaded: res.loaded,
    ignored: res.ignored,
    error: res.error,
  })
  return {
    map: fish.map,
    errors,
    sources: { fish: source(fish, fishFile), own: source(own, ownFile) },
  }
}

export async function loadChannelMaps({ fishFile, ownFile } = {}) {
  const fish = await readChannelMap(fishFile, { requireKey: true })
  const own = await readChannelMap(ownFile)
  return buildChannelLoad(fish, own, fishFile, ownFile)
}

/**
 * 同步版（P2-1，0.6.0 审计）：启动时在挂载完成前先拿到映射，避免冷启动窗口按空映射判场景。
 * 纯本地小文件读取；坏 JSON / 读失败仍收进 errors，绝不抛。
 */
export function loadChannelMapsSync({ fishFile, ownFile } = {}) {
  const fish = readChannelMapSync(fishFile, { requireKey: true })
  const own = readChannelMapSync(ownFile)
  return buildChannelLoad(fish, own, fishFile, ownFile)
}
