#!/usr/bin/env node
import './hub-store-port.mjs'
/**
 * t152-channel-stats.mjs —— T-152 只读统计：entries / frames 的 channel 覆盖率与读侧世界分布。
 *
 * 用法：
 *   node scripts/t152-channel-stats.mjs [--db <frames.db>] [--data-dir <dir>] [--sessions a,b,c] [--top <n>]
 *
 * 只读打开（readOnly），**不迁移、不写库**。v4 老库没有 channel 列时如实打印“缺列”，
 * 迁移后的库显示旧行 NULL 覆盖率为 0（T-152 设计：旧行不自动回填）；新采集库显示新行覆盖情况。
 * 输出：schema 版本、两个通道列、条目/帧覆盖率（按 role / identity / scene）、top 渠道、
 *       每会话明细（可 --sessions 指定，否则按条目数取前 --top 个），以及读侧 sessionWorld 分布。
 */

import { DatabaseSync } from 'node:sqlite'
import { existsSync, readFileSync } from 'node:fs'
import { resolvePaths } from '../lib/store/config.js'
import { sessionWorld } from '../lib/hub/audience.js'

function parseArgv(argv) {
  const out = {}
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]
    if (a === '--db') out.db = argv[++i]
    else if (a === '--data-dir') out.dataDir = argv[++i]
    else if (a === '--sessions') out.sessions = String(argv[++i] ?? '').split(',').map((s) => s.trim()).filter(Boolean)
    else if (a === '--top') out.top = Number(argv[++i])
    else if (a === '--help' || a === '-h') { console.log('用法：node scripts/t152-channel-stats.mjs [--db <frames.db>] [--data-dir <dir>] [--sessions a,b] [--top n]'); process.exit(0) }
    else { console.error(`未识别参数：${a}`); process.exit(1) }
  }
  return out
}

const pct = (n, d) => (d > 0 ? `${((n / d) * 100).toFixed(1)}%` : '-')
const cols = (db, table) => {
  try { return db.prepare(`PRAGMA table_info(${table})`).all().map((r) => String(r.name)) } catch { return [] }
}
const one = (db, sql, ...args) => { try { return db.prepare(sql).get(...args) } catch { return null } }
const all = (db, sql, ...args) => { try { return db.prepare(sql).all(...args) } catch { return [] } }

function main() {
  const args = parseArgv(process.argv.slice(2))
  const paths = resolvePaths({ dataDir: args.dataDir })
  const dbPath = args.db ?? paths.db
  if (!existsSync(dbPath)) {
    console.error(`帧库不存在：${dbPath}`)
    process.exit(1)
  }
  const db = new DatabaseSync(dbPath, { readOnly: true })
  try {
    const version = Number(one(db, 'PRAGMA user_version')?.user_version ?? 0)
    const eCols = cols(db, 'entries')
    const fCols = cols(db, 'frames')
    const eHas = eCols.includes('channel')
    const fHas = fCols.includes('channel')
    console.log(`# T-152 channel 覆盖率统计（只读）`)
    console.log(`库：${dbPath}`)
    console.log(`schema user_version：v${version}；entries.channel=${eHas ? '有' : '缺列'}；frames.channel=${fHas ? '有' : '缺列'}`)

    // ---- entries ----
    const eTotal = Number(one(db, 'SELECT COUNT(*) AS c FROM entries')?.c ?? 0)
    console.log(`\n[entries] 总数 ${eTotal}`)
    if (eHas) {
      const nonNull = Number(one(db, "SELECT COUNT(*) AS c FROM entries WHERE channel IS NOT NULL AND channel <> ''")?.c ?? 0)
      console.log(`  channel 非空：${nonNull}（${pct(nonNull, eTotal)}）；空/NULL：${eTotal - nonNull}（${pct(eTotal - nonNull, eTotal)}）`)
      console.log('  按 role：')
      for (const r of all(db, "SELECT role, COUNT(*) AS n, SUM(CASE WHEN channel IS NOT NULL AND channel <> '' THEN 1 ELSE 0 END) AS has FROM entries GROUP BY role ORDER BY n DESC")) {
        console.log(`    ${r.role ?? '-'}: ${r.has ?? 0}/${r.n}（${pct(Number(r.has ?? 0), Number(r.n ?? 0))}）`)
      }
      console.log('  按 identity：')
      for (const r of all(db, "SELECT identity, COUNT(*) AS n, SUM(CASE WHEN channel IS NOT NULL AND channel <> '' THEN 1 ELSE 0 END) AS has FROM entries GROUP BY identity ORDER BY n DESC")) {
        console.log(`    ${r.identity ?? '-'}: ${r.has ?? 0}/${r.n}（${pct(Number(r.has ?? 0), Number(r.n ?? 0))}）`)
      }
      console.log('  channel 取值 top：')
      for (const r of all(db, "SELECT channel, COUNT(*) AS n FROM entries WHERE channel IS NOT NULL AND channel <> '' GROUP BY channel ORDER BY n DESC LIMIT 12")) {
        console.log(`    ${r.channel}: ${r.n}`)
      }
    } else {
      console.log('  （v4 老库无 channel 列：需 openDb 迁移到 v5 后才可统计）')
    }

    // ---- frames ----
    const fTotal = Number(one(db, 'SELECT COUNT(*) AS c FROM frames')?.c ?? 0)
    console.log(`\n[frames] 总数 ${fTotal}`)
    if (fHas) {
      const nonNull = Number(one(db, "SELECT COUNT(*) AS c FROM frames WHERE channel IS NOT NULL AND channel <> ''")?.c ?? 0)
      console.log(`  channel 非空：${nonNull}（${pct(nonNull, fTotal)}）；空/NULL：${fTotal - nonNull}（${pct(fTotal - nonNull, fTotal)}）`)
      console.log('  按 scene / channel 前缀：')
      for (const r of all(db, "SELECT scene, COALESCE(NULLIF(channel,''),'NULL') AS ch, COUNT(*) AS n FROM frames GROUP BY scene, ch ORDER BY n DESC LIMIT 20")) {
        console.log(`    scene=${r.scene ?? '-'} channel=${r.ch}: ${r.n}`)
      }
    } else {
      console.log('  （v4 老库无 channel 列）')
    }

    // ---- 读侧世界分布 ----
    const sessions = all(db, 'SELECT sessionId, COUNT(*) AS n FROM frames GROUP BY sessionId ORDER BY n DESC')
    const worlds = new Map()
    for (const s of sessions) {
      const w = sessionWorld(db, s.sessionId)
      const key = `${w.world}/${w.source}`
      const cur = worlds.get(key) ?? { sessions: 0, frames: 0 }
      cur.sessions++
      cur.frames += Number(s.n ?? 0)
      worlds.set(key, cur)
    }
    console.log(`\n[sessionWorld 读侧分布] 会话数 ${sessions.length}`)
    for (const [k, v] of [...worlds.entries()].sort((a, b) => b[1].frames - a[1].frames)) {
      console.log(`  ${k}: ${v.sessions} 会话 / ${v.frames} 帧`)
    }

    // ---- 每会话明细 ----
    const target = args.sessions?.length
      ? args.sessions
      : sessions.slice(0, args.top ?? 10).map((s) => s.sessionId)
    console.log(`\n[每会话明细] ${target.length} 个会话`)
    for (const sid of target) {
      const w = sessionWorld(db, sid)
      const e = one(db, 'SELECT COUNT(*) AS n FROM entries WHERE sessionId = ?', sid)
      const eHasRow = eHas ? one(db, "SELECT COUNT(*) AS n, SUM(CASE WHEN channel IS NOT NULL AND channel <> '' THEN 1 ELSE 0 END) AS has FROM entries WHERE sessionId = ?", sid) : null
      const f = one(db, 'SELECT COUNT(*) AS n FROM frames WHERE sessionId = ?', sid)
      const sc = all(db, "SELECT scene, COUNT(*) AS n FROM frames WHERE sessionId = ? GROUP BY scene ORDER BY n DESC", sid)
      const ch = eHas ? all(db, "SELECT channel, COUNT(*) AS n FROM entries WHERE sessionId = ? AND channel IS NOT NULL AND channel <> '' GROUP BY channel ORDER BY n DESC LIMIT 5", sid) : []
      console.log(`  ${String(sid).slice(0, 12)}…  entries=${e?.n ?? 0} channel=${eHasRow?.has ?? 0}/${eHasRow?.n ?? 0}  frames=${f?.n ?? 0} scene=${sc.map((r) => `${r.scene}×${r.n}`).join(',') || '-'}  world=${w.world}/${w.source}${w.channel ? ` channel=${w.channel}` : ''}`)
      if (ch.length) console.log(`      top: ${ch.map((r) => `${r.channel}×${r.n}`).join(' ')}`)
    }

    // ---- channels.json 映射 ----
    if (existsSync(paths.channels)) {
      try {
        const j = JSON.parse(readFileSync(paths.channels, 'utf8'))
        console.log(`\n[channels.json] ${paths.channels}：list ${Array.isArray(j?.list) ? j.list.length : Array.isArray(j) ? j.length : 0} 条（空表 = 无映射，channel 不依赖它）`)
      } catch { console.log(`\n[channels.json] ${paths.channels} 读不出`) }
    }
  } finally {
    db.close()
  }
}

main()
