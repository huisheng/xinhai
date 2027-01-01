#!/usr/bin/env node
/**
 * 存档对账探针（只读）：逐会话比「宿主轮次 ↔ 库内帧」，把"没采进来"的账算出来。
 *
 * 为什么需要它：会话级对账（文件数 / 冷存目录数 / 库内会话数）只能发现"整份没采"，
 * 发现不了"会话在、但后面几十轮没进来"。那类洞只有按会话比轮次才看得见。
 *
 * 口径：
 *   - 宿主轮次 = 会话流水里 `turn/start` 事件数（一帧一问一答的起点）
 *   - 库内帧   = frames 表该会话行数
 *   - 库后未采 = 时间戳晚于库内最后一帧的宿主轮次数（真正的缺口）
 *   - 中段差   = 宿主轮次 − 库内帧 − 库后未采（>0 说明中间还有洞，多半是空帧/纯工具轮）
 *
 * 用法：
 *   node scripts/audit-archive.mjs [选项]
 *
 * 选项：
 *   --fish-root <dir>   心海根目录（默认 ~/.dsh-fish）
 *   --dsh-home <dir>    本体流水目录（默认 ~/.dsh）
 *   --data-dir <dir>    帧库目录（默认 <fish-root>/xinhai）
 *   --scope <dir>       采集范围前缀（可重复；缺省读 settings.json 的 collect.scope，再缺省 fish-root）
 *   --json              额外输出机器可读汇总
 *   --no-scan           跳过逐份解压（只看库内，不看宿主轮次；快但查不出轮次级洞）
 *   --no-write          不把本次结论写进 meta（默认会写 last_audit_* 几个键）
 *
 * 退出码：库打不开 / 枚举失败为 1；有未采轮次仍为 0（对账是报表，不是闸）。
 */

import { createRequire } from 'node:module'
import { readFile } from 'node:fs/promises'
import { existsSync } from 'node:fs'
import { join } from 'node:path'
import { resolvePaths } from '../lib/store/config.js'
import { readSettingsFile, settingsPathFor } from '../lib/store/index.js'
import { listSessionFiles } from '../lib/store/hinge/intake/collect.js'
import { decompressZstdFrames } from '../lib/store/hinge/process/zstd.js'

const require = createRequire(import.meta.url)

function parseArgv(argv) {
  const out = { scan: true, scope: [] }
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]
    switch (arg) {
      case '--fish-root': out.fishRoot = argv[++i]; break
      case '--dsh-home': out.dshHome = argv[++i]; break
      case '--data-dir': out.dataDir = argv[++i]; break
      case '--scope': out.scope = [...out.scope, argv[++i]]; break
      case '--json': out.json = true; break
      case '--no-scan': out.scan = false; break
      case '--no-write': out.noWrite = true; break
      default:
        if (arg && !arg.startsWith('--')) {
          console.error(`未识别参数：${arg}`)
          process.exit(1)
        }
    }
  }
  return out
}

/** 从面板稀疏层读 collect.scope（读不到按空数组）。 */
function readScopeFromSettings(dshHome) {
  const got = readSettingsFile(settingsPathFor(dshHome), { mode: 'lenient' })
  if (!got.ok) return null
  const scope = got.raw?.collect?.scope
  return Array.isArray(scope) ? scope : null
}

const fmtTime = (ms) => (ms ? new Date(Number(ms)).toISOString().slice(0, 16).replace('T', ' ') : '-')
const pad = (v, n) => String(v).padStart(n)

async function countTurns(file, sinceTs = 0) {
  const text = String(decompressZstdFrames(await readFile(file)))
  const starts = []
  let lastTurn = 0
  for (const line of text.split('\n')) {
    // 先做廉价过滤，避免每行 JSON.parse（大文件差一个量级）
    if (line.includes('"turn/start"')) {
      let ev
      try { ev = JSON.parse(line) } catch { continue }
      if (ev.type !== 'turn/start') continue
      const t = Number(ev.time) || 0
      starts.push({ t, error: false })
      if (t > lastTurn) lastTurn = t
      continue
    }
    // 出错轮：轮开完之后先来一个 error / failed / abort 事件，这一轮永远不会有帧，
    // 原来一律算进「库末帧之后未采」，那条会话就永远挂着一个假的 stale。
    if (!/error|failed|abort|failure/i.test(line)) continue
    let ev
    try { ev = JSON.parse(line) } catch { continue }
    const isErr = Boolean(ev.data?.error) || /(error|failed|abort|failure)/i.test(String(ev.type ?? ''))
    if (!isErr) continue
    const t = Number(ev.time) || 0
    let idx = starts.length - 1
    while (idx >= 0 && starts[idx].t > t) idx--
    if (idx >= 0) starts[idx].error = true
  }
  const turns = starts.length
  const errored = starts.filter((s) => s.error).length
  const after = starts.filter((s) => sinceTs && s.t > sinceTs && !s.error).length
  const afterErrored = starts.filter((s) => sinceTs && s.t > sinceTs && s.error).length
  return { turns, lastTurn, after, errored, afterErrored }
}

async function main() {
  const args = parseArgv(process.argv.slice(2))
  const paths = resolvePaths({ fishRoot: args.fishRoot, dshHome: args.dshHome, dataDir: args.dataDir })
  const sqlite = require('node:sqlite')
  if (!sqlite?.DatabaseSync) {
    console.error('node:sqlite 不可用（需 Node ≥22.5）')
    process.exit(1)
  }
  if (!existsSync(paths.db)) {
    console.error(`帧库不存在：${paths.db}`)
    process.exit(1)
  }

  const scope = args.scope.length
    ? args.scope
    : (await readScopeFromSettings(paths.dshHome)) ?? [paths.fishRoot]

  const db = new sqlite.DatabaseSync(paths.db, { readOnly: true })
  const perSession = new Map(
    db.prepare('SELECT sessionId, count(*) c, max(ts) t1 FROM frames GROUP BY sessionId').all()
      .map((r) => [r.sessionId, { frames: r.c, lastTs: Number(r.t1) || 0 }]),
  )
  let skipRows = []
  try {
    skipRows = db.prepare('SELECT sessionId, reason, cwd, size, lastAt, hits FROM collect_skips ORDER BY lastAt DESC').all()
  } catch {
    skipRows = []
  }

  const skips = []
  const inScope = await listSessionFiles(paths.dshHome, { allowedCwdPrefixes: scope, skips })
  const inScopeIds = new Set(inScope.map((f) => f.id))
  const scopeById = new Map(inScope.map((f) => [f.id, f.cwd]))
  for (const s of skips) if (!scopeById.has(s.id)) scopeById.set(s.id, s.cwd)

  const all = args.scan
    ? await listSessionFiles(paths.dshHome)
    : []

  const rows = []
  for (const f of all) {
    let turns = 0
    let lastTurn = 0
    let after = 0
    let errored = 0
    let afterErrored = 0
    const live = perSession.get(f.id) ?? { frames: 0, lastTs: 0 }
    if (args.scan) {
      try {
        const r = await countTurns(f.file, live.lastTs)
        turns = r.turns
        lastTurn = r.lastTurn
        after = r.after
        errored = r.errored
        afterErrored = r.afterErrored
      } catch {
        turns = -1
      }
    }
    rows.push({
      id: f.id,
      inScope: inScopeIds.has(f.id),
      cwd: scopeById.get(f.id) ?? '',
      size: f.size,
      turns,
      lastTurn,
      frames: live.frames,
      lastTs: live.lastTs,
      after,
      errored,
      afterErrored,
    })
  }

  const name = (id) => String(id).slice(0, 12)
  console.log(`帧库 ${paths.db}`)
  console.log(`采集范围 ${scope.join(' , ')}`)
  console.log('')
  console.log('会话          范围  库帧  宿主轮  库后未采  末轮(UTC)         库末帧(UTC)')
  let totalFrames = 0
  let totalTurns = 0
  let totalAfter = 0
  let totalErroredAfter = 0
  for (const r of rows.sort((a, b) => b.after - a.after || b.frames - a.frames)) {
    totalFrames += r.frames
    totalTurns += Math.max(0, r.turns)
    totalAfter += r.after
    totalErroredAfter += r.afterErrored
    console.log(
      `${name(r.id).padEnd(13)} ${(r.inScope ? '内' : '外').padEnd(4)} ${pad(r.frames, 4)}  ${pad(r.turns, 6)}  ${pad(r.after, 8)}  ${fmtTime(r.lastTurn).padEnd(17)} ${fmtTime(r.lastTs)}${r.afterErrored ? `  出错轮 ${r.afterErrored}` : ''}`,
    )
  }
  const notIngested = rows.filter((r) => r.frames === 0)
  const outScopeInDb = rows.filter((r) => !r.inScope && r.frames > 0)

  console.log('')
  console.log(`会话 ${rows.length} · 库内帧 ${totalFrames} · 宿主轮 ${totalTurns} · 库末帧之后未采轮次 ${totalAfter}`)
  if (totalErroredAfter) {
    console.log(`其中 ${totalErroredAfter} 轮是出错轮（无帧属正常，已从"未采"里剔掉）`)
  }
  if (notIngested.length) {
    // 零帧会话不再只报个短号集合：带上一句规模和宿主轮，才知道是空会话还是采不动。
    console.log(`库内零帧：${notIngested.length} 个会话`)
    for (const r of notIngested) {
      console.log(`  ${name(r.id)} ${r.inScope ? '内' : '外'} 宿主轮=${r.turns} 字节=${r.size} 末轮=${fmtTime(r.lastTurn)} cwd=${r.cwd || '-'}`)
    }
  }
  if (outScopeInDb.length) {
    const frames = outScopeInDb.reduce((a, b) => a + b.frames, 0)
    console.log(`范围外但库内有历史：${outScopeInDb.length} 个会话 / ${frames} 帧（历史导入残留，现在不续采）`)
  }
  if (skipRows.length) {
    console.log('')
    console.log('collect_skips 留痕（最近 10 条）：')
    for (const r of skipRows.slice(0, 10)) {
      console.log(`  ${name(r.sessionId)} ${r.reason} cwd=${r.cwd || '-'} size=${r.size} 末次=${fmtTime(r.lastAt)} 累计=${r.hits}`)
    }
  }

  // T-115 对账常态化的落账：把这次体检的结论写进 meta，供出口 / 面板直接看
  // "上次什么时候对过账、差多少"，不用再翻日志。默认写，--no-write 可关。
  // --no-scan 时没有轮次数据，写进去全是 0 反而误导，直接跳过。
  if (args.noWrite) {
    /* 显式不写 */
  } else if (!args.scan) {
    console.log('\n未落账 meta：--no-scan 没有轮次级数据，写了会是 0。')
  } else {
    try {
      // 主连接是只读的（对账不动库），落账另开一条短写连接，写完即关。
      const wdb = new sqlite.DatabaseSync(paths.db)
      const now = Date.now()
      const write = wdb.prepare(
        'INSERT INTO meta (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value',
      )
      write.run('last_audit_at', String(now))
      write.run('last_audit_sessions', String(rows.length))
      write.run('last_audit_frames', String(totalFrames))
      write.run('last_audit_uncollected', String(totalAfter))
      write.run('last_audit_out_of_scope', String(outScopeInDb.length))
      write.run('last_audit_zero_frame', String(notIngested.length))
      wdb.close()
      console.log(`\n已落账 meta：last_audit_*（${new Date(now).toISOString().slice(0, 16).replace('T', ' ')} UTC）`)
    } catch (error) {
      console.log(`\nmeta 落账失败（不影响本次对账）：${String(error?.message ?? error).slice(0, 120)}`)
    }
  }

  if (args.json) {
    console.log('')
    console.log('JSON ' + JSON.stringify({
      db: paths.db,
      scope,
      sessions: rows.length,
      frames: totalFrames,
      hostTurns: totalTurns,
      stale: rows.filter((r) => r.after > 0).map((r) => ({ id: r.id, frames: r.frames, turns: r.turns, after: r.after, erroredAfter: r.afterErrored, lastTurn: r.lastTurn, lastTs: r.lastTs })),
      zeroFrame: notIngested.map((r) => ({ id: r.id, inScope: r.inScope, turns: r.turns, size: r.size, cwd: r.cwd, lastTurn: r.lastTurn })),
      erroredTurns: totalErroredAfter,
      outOfScopeInDb: outScopeInDb.map((r) => r.id),
      skips: skipRows.length,
    }))
  }
}

main().catch((error) => {
  console.error(`对账中断：${String(error?.message ?? error).slice(0, 160)}`)
  process.exit(1)
})
