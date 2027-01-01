/**
 * bridge-history.js —— 可选回挂桥本地历史里的发送者 ID（方案 B）。
 *
 * 边界：心海读的 v4 流水不带稳定发送者号；桥自己落的本地历史 jsonl 里有 userId。
 * 这里在采集解析之后、落库之前，按会话场次 + 时间窗 + 归一原话对齐，把号回挂到条目。
 *
 * 不构成硬依赖：历史目录不存在、读失败、文件坏行、对不上 —— 一律跳过，条目号留空，
 * 不抛错、不阻断采集。现仅保留手动/离线对齐 helper，不在自动采集链路中调用，也不写 userId。
 */

import { readdir, readFile } from 'node:fs/promises'
import { join } from 'node:path'
import { yieldToEventLoop, normalizeYieldEvery } from '../../yield.js'

/** 匹配时间窗（毫秒）：桥入站到 DSH 落事件有几秒投递延迟，30s 内对齐。 */
const TIME_WINDOW_MS = 30_000

/** 归一比对文本：去 @标记、标点、空白，小写；只留字母数字与中文。 */
function normText(raw) {
  return String(raw ?? '')
    .replace(/@[\w一-龥_-]+/g, ' ')
    .replace(/\s+/g, ' ')
    .replace(/[^\w一-龥]/g, '')
    .trim()
    .toLowerCase()
}

/** 桥 key 分群 / 私；认不出归入私聊池，避免群消息错落到私聊池。 */
function bucketOf(key) {
  return String(key ?? '').startsWith('group:') ? 'group' : 'private'
}

/**
 * 读桥本地历史目录下全部 *.jsonl，分群 / 私两池。
 * 目录缺失或任何读取 / 解析异常都返回空池，交上层当「没有历史」处理。
 * @param {string} dir 桥 history 目录绝对路径（空串返回空池）
 * @param {{yieldFn?:Function|null, yieldEvery?:number}} [opts] T-54：长历史读取定期让出事件循环
 * @returns {Promise<{group: Array<{userId:string,norm:string,time:number}>, private: Array}>}
 */
export async function loadBridgeHistoryPool(dir, opts = {}) {
  const pool = { group: [], private: [] }
  if (!dir) return pool
  const yieldFn = opts.yieldFn === null ? null : (opts.yieldFn ?? yieldToEventLoop)
  const yieldEvery = normalizeYieldEvery(opts.yieldEvery, 1000)
  let files
  try {
    files = await readdir(dir, { withFileTypes: true })
  } catch {
    return pool
  }
  for (const ent of files) {
    if (!ent.isFile() || !ent.name.toLowerCase().endsWith('.jsonl')) continue
    let text
    try {
      text = await readFile(join(dir, ent.name), 'utf8')
    } catch {
      continue
    }
    let sinceYield = 0
    for (const line of text.split(/\r?\n/)) {
      if (yieldFn) {
        sinceYield++
        if (sinceYield >= yieldEvery) {
          sinceYield = 0
          await yieldFn()
        }
      }
      const row = line.trim()
      if (!row) continue
      let m
      try { m = JSON.parse(row) } catch { continue }
      const userId = String(m.userId ?? '').trim()
      if (!userId) continue
      const norm = normText(m.plain ?? m.text ?? '')
      if (!norm) continue
      const atUserIds = [...new Set((Array.isArray(m.atUserIds) ? m.atUserIds : []).map((x) => String(x ?? '').trim()).filter(Boolean))]
      pool[bucketOf(m.key)].push({ userId, norm, time: Number(m.time) || 0, atUserIds })
    }
    if (yieldFn) await yieldFn()
  }
  return pool
}

/** 同池时间窗内找最匹配的一条；完全相等优先，其次互相包含；都取时间差最小。返回整条记录。 */
function matchRecord(pool, entryNorm, entryTs) {
  let best = null
  let bestScore = Infinity
  for (const rec of pool) {
    if (!rec.time || !entryTs || Math.abs(rec.time - entryTs) > TIME_WINDOW_MS) continue
    if (!rec.norm) continue
    const delta = Math.abs(rec.time - entryTs)
    let score = null
    if (rec.norm === entryNorm) score = 0
    else if (entryNorm.length >= 2 && rec.norm.length >= 2
      && (rec.norm.includes(entryNorm) || entryNorm.includes(rec.norm))) {
      score = 1
    }
    if (score === null) continue
    // 同分（相等 / 包含）取时间更近；相等永远压过包含。
    const rank = score * 10_000 + delta
    if (rank < bestScore) {
      bestScore = rank
      best = rec
    }
  }
  return best
}

/**
 * R4-08：桥历史匹配只做只读线索统计，绝不回写条目。
 *
 * 基线 §3.4 / R-11：身份号只认流水里已经显式的 userId。按「同窗口 + 文本包含」回挂
 * 会把乙的号错配给甲的短句（例：同窗口乙发"好的谢谢"，甲发的"好的"被 includes 命中）；
 * atUserIds 并进 mentionedUserIds 还会被受众 / 归属判定（黑名单、白名单豁免）当权威号用。
 * 所以这里不修改 parsed：userId / mentionedUserIds / quotedUserIds 一概不碰，命中只计数
 * （matched）作为可丢弃线索；attached 恒为 0 仅保留旧字段形状兼容旧调用方。
 *
 * @param {object} parsed parseSession 产出 { session, frames, stats }
 * @param {object} pool loadBridgeHistoryPool 产出
 * @returns {{entries:number, matched:number, attached:number}} 扫描条目数 / 仅计数的线索命中数 / 恒 0
 */
export function attachBridgeIds(parsed, pool) {
  const result = { entries: 0, matched: 0, attached: 0 }
  if (!parsed || !Array.isArray(parsed.frames)) return result
  for (const frame of parsed.frames) {
    const bucket = frame.scene === 'group' ? 'group' : 'private'
    for (const e of frame.entries ?? []) {
      if (e.role !== 'inbound') continue
      result.entries++
      if (String(e.userId ?? '').trim()) continue
      const norm = normText(e.text)
      if (!norm) continue
      const hit = matchRecord(pool?.[bucket] ?? [], norm, Number(e.ts) || 0)
      if (hit) result.matched++
    }
  }
  return result
}
