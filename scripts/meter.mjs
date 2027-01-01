#!/usr/bin/env node
/**
 * 写库四条量（T-136）离线出数：断采率 / 日增量 / 堆积比 / 最长未采。
 *
 * 只读：打开帧库后只 SELECT；落 meta 的 `last_meter_*` 走一条短写连接，写完即关
 * （`--no-write` 可关）。宿主侧只读会话流水，不解压以外不碰别的。
 *
 * 用法：
 *   node --experimental-sqlite --no-warnings scripts/meter.mjs [选项]
 *
 * 选项：
 *   --fish-root <dir>   心海根目录（默认 ~/.dsh-fish）
 *   --dsh-home <dir>    本体流水目录（默认 ~/.dsh）
 *   --data-dir <dir>    帧库目录（默认 <fish-root>/xinhai）
 *   --scope <dir>       采集范围前缀（可重复；缺省读 settings.json 的 collect.scope）
 *   --json              额外输出机器可读汇总
 *   --no-write          不写 meta
 *   --no-scan           跳过逐份解压（断采与最长未采只给库侧，不给宿主侧）
 *
 * 退出码：库打不开 / 枚举失败 1；四条量本身是报表，不设闸（红灯计数靠调用方判）。
 */

import { createRequire } from 'node:module'
import { readFile } from 'node:fs/promises'
import { existsSync } from 'node:fs'
import { join } from 'node:path'
import { resolvePaths } from '../lib/store/config.js'
import { readSettingsFile, settingsPathFor } from '../lib/store/index.js'
import { listSessionFiles } from '../lib/store/hinge/intake/collect.js'
import { decompressZstdFrames } from '../lib/store/hinge/process/zstd.js'
import { parseSession } from '../lib/store/hinge/process/parse.js'
import { normalizeText, isTrivial } from '../lib/store/hinge/derive/normalize.js'
import { classifyGap, dailyDelta, backlogRatio, staleSessions, summarizeMeter, STALE_ACTIVE_MS } from '../lib/store/hinge/meter.js'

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
      case '--no-write': out.noWrite = true; break
      case '--no-scan': out.scan = false; break
      default:
        if (arg && !arg.startsWith('--')) {
          console.error(`未识别参数：${arg}`)
          process.exit(1)
        }
    }
  }
  return out
}

function readSettings(dshHome) {
  const got = readSettingsFile(settingsPathFor(dshHome), { mode: 'lenient' })
  return got.ok && got.exists ? got.raw : null
}

const fmt = (ms) => (ms ? new Date(Number(ms)).toLocaleString('sv-SE').slice(0, 16) : '-')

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

  const settings = await readSettings(paths.dshHome)
  const scope = args.scope.length
    ? args.scope
    : (Array.isArray(settings?.collect?.scope) ? settings.collect.scope : [])
  // 废话过滤是本机装配策略：开着的时候，"好 / 嗯 / 表情" 这类条本来就不该进库，不算断采。
  const trivial = Boolean(settings?.features?.trivialFilterEnabled)
  const isFiltered = (e) => {
    const norm = normalizeText(String(e?.text ?? ''))
    if (!norm) return { filtered: true, reason: '归一为空' }
    if (trivial && isTrivial(norm)) return { filtered: true, reason: '废话过滤' }
    return { filtered: false }
  }
  const db = new sqlite.DatabaseSync(paths.db, { readOnly: true })

  // ③ 堆积比 / ② 日增量：纯库侧，先出。
  const backlog = backlogRatio(db)
  const daily = dailyDelta(db)

  // ④ 最长未采：吃 listSessionFiles 的 mtime，不解压。
  let files = []
  try {
    files = args.scan ? await listSessionFiles(paths.dshHome, { allowedCwdPrefixes: scope }) : []
  } catch (error) {
    console.error(`枚举会话失败：${String(error?.message ?? error).slice(0, 160)}`)
    process.exit(1)
  }
  const stale = staleSessions({ db, files, scope })
  // 活跃窗豁免（理念 §4）：末条消息在 2 h 内的消息不算断采——还在写、还没轮到采。
  const activeSince = Date.now() - STALE_ACTIVE_MS

  // ① 断采：逐会话全量解析，按 entryId 与库内对比。
  const perSession = []
  if (args.scan) {
    const storedOf = db.prepare('SELECT entryId, seq, textHash FROM entries WHERE sessionId = ?')
    for (const f of files) {
      let expected = []
      let hostMessages = 0
      let noise = 0
      try {
        const text = String(decompressZstdFrames(await readFile(f.file)))
        const parsed = parseSession(text, { id: f.id, file: f.file, size: f.size })
        expected = []
        for (const frame of parsed.frames) {
          for (const e of frame.entries) expected.push({ entryId: e.entryId, seq: e.seq, textHash: e.textHash, text: e.text, ts: e.ts })
        }
        hostMessages = parsed.stats.userMsgs + parsed.stats.assistantMsgs
        noise = parsed.stats.injections
      } catch (error) {
        perSession.push({ id: f.id, error: String(error?.message ?? error).slice(0, 120) })
        continue
      }
      const gap = classifyGap({ expected, stored: storedOf.all(f.id), isFiltered, activeSince: activeSince })
      // 会话末条时间：出口按会话判"是不是还在活跃窗内"（T-138b 的活跃窗豁免）要用它。
      const lastTs = expected.reduce((m, e) => Math.max(m, Number(e.ts ?? 0)), 0)
      perSession.push({
        id: f.id,
        hostMessages,
        injections: noise,
        lastTs,
        ...gap,
      })
    }
  }

  const tot = perSession.filter((r) => !r.error).reduce((a, r) => ({
    expected: a.expected + r.expected,
    judged: a.judged + r.judged,
    stored: a.stored + r.stored,
    missing: a.missing + r.missing,
    rewritten: a.rewritten + r.rewritten,
    filtered: a.filtered + r.filtered,
    pending: a.pending + r.pending,
    unexplained: a.unexplained + r.unexplained,
    hostMessages: a.hostMessages + r.hostMessages,
  }), { expected: 0, judged: 0, stored: 0, missing: 0, rewritten: 0, filtered: 0, pending: 0, unexplained: 0, hostMessages: 0 })
  tot.unexplainedRate = tot.judged > 0 ? tot.unexplained / tot.judged : 0

  const failed = perSession.filter((r) => r.error)

  console.log(`帧库 ${paths.db}`)
  console.log(`采集范围 ${scope.length ? scope.join(' , ') : '（未设，按全部）'}`)
  console.log('')
  console.log('会话          宿主消息  应有  库内  缺  改写  策略跳  活跃窗  不可解释  率')
  for (const r of perSession.filter((x) => !x.error).sort((a, b) => b.unexplained - a.unexplained || b.missing - a.missing)) {
    console.log(`${String(r.id).slice(0, 12).padEnd(13)} ${String(r.hostMessages).padStart(7)}  ${String(r.expected).padStart(4)}  ${String(r.stored).padStart(4)}  ${String(r.missing).padStart(3)}  ${String(r.rewritten).padStart(4)}  ${String(r.filtered).padStart(6)}  ${String(r.pending).padStart(6)}  ${String(r.unexplained).padStart(8)}  ${(r.unexplainedRate * 100).toFixed(2)}%`)
  }
  if (failed.length) {
    console.log(`\n解析失败 ${failed.length} 份：`)
    for (const r of failed) console.log(`  ${String(r.id).slice(0, 12)} ${r.error}`)
  }
  console.log('')
  console.log(`合计：宿主消息 ${tot.hostMessages} · 应有 ${tot.expected}（策略跳过 ${tot.filtered} / 活跃窗未采 ${tot.pending}，判 ${tot.judged}）· 库内 ${tot.stored} · 缺 ${tot.missing}（改写覆盖 ${tot.rewritten} / 不可解释 ${tot.unexplained}，率 ${(tot.unexplainedRate * 100).toFixed(3)}%）`)

  console.log('')
  console.log('日增量（入库日 · live / backfill）')
  for (const d of daily.days.slice(0, 10)) console.log(`  ${d.date}  ${String(d.live).padStart(5)} / ${String(d.backfill).padStart(5)}`)

  console.log('')
  const p95 = backlog.p95Ms === null ? '-' : `${(backlog.p95Ms / 1000).toFixed(1)}s`
  const ratio = backlog.ratio === null ? '-' : backlog.ratio.toFixed(2)
  const judge = backlog.judgeable
    ? (backlog.ratio > 1 ? ' ← 超门' : '')
    : ` ← 样本 ${backlog.samples} < ${backlog.minSamples}，暂不判门`
  const bulkP95 = backlog.bulkP95Ms === null ? '-' : `${(backlog.bulkP95Ms / 3600000).toFixed(1)}h`
  console.log(`堆积比（实时桶）：同日落库 p95 ${p95} ÷ 270s = ${ratio}${judge}（样本 ${backlog.samples}）`)
  console.log(`堆积比（整批导入桶）：p95 ${bulkP95}（样本 ${backlog.bulkSamples}，${backlog.bulkBatches} 批，不进实时门）`)
  console.log(`补采（隔日）p95 ${backlog.backfillP95Ms === null ? '-' : `${(backlog.backfillP95Ms / 3600000).toFixed(1)}h`}（样本 ${backlog.backfillSamples}）`)

  console.log('')
  if (stale.warns.length) {
    console.log(`最长未采：${stale.warns.length} 个会话超门`)
    for (const w of stale.warns.slice(0, 10)) {
      console.log(`  ${String(w.id).slice(0, 12)} ${w.level}  宿主 ${fmt(w.hostTs)} / 库末 ${fmt(w.lastEntryTs)} · 差 ${(w.gapMs / 3600000).toFixed(1)}h · 库内 ${w.entries}`)
    }
  } else {
    console.log('最长未采：无报警')
  }

  if (args.noWrite) {
    console.log('\n未落账 meta（--no-write）')
  } else {
    try {
      const wdb = new sqlite.DatabaseSync(paths.db)
      const now = Date.now()
      const write = wdb.prepare('INSERT INTO meta (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value')
      // 逐会话留痕（T-138b）：出口只判"本次查询涉及的会话"，所以必须按会话存 u（不可解释）/ j（判过）/ ts（末条时间）。
      const perMap = {}
      for (const r of perSession) {
        perMap[r.id] = r.error
          ? { err: 1 }
          : { u: r.unexplained, j: r.judged, ts: r.lastTs ?? 0 }
      }
      const kv = {
        last_meter_at: now,
        last_meter_gap_expected: tot.judged,
        last_meter_gap_unexplained: tot.unexplained,
        last_meter_gap_rewritten: tot.rewritten,
        last_meter_gap_filtered: tot.filtered,
        last_meter_gap_pending: tot.pending,
        last_meter_gap_rate: tot.unexplainedRate.toFixed(6),
        last_meter_today_live: daily.today?.live ?? 0,
        last_meter_today_backfill: daily.today?.backfill ?? 0,
        last_meter_backlog_p95_ms: backlog.p95Ms ?? '',
        last_meter_backlog_ratio: backlog.ratio === null ? '' : backlog.ratio.toFixed(4),
        last_meter_backlog_samples: backlog.samples,
        last_meter_backlog_judgeable: backlog.judgeable ? '1' : '0',
        last_meter_bulk_p95_ms: backlog.bulkP95Ms ?? '',
        last_meter_bulk_samples: backlog.bulkSamples,
        last_meter_stale_warns: stale.warns.length,
        last_meter_stale_worst_h: stale.worst ? (stale.worst.gapMs / 3600000).toFixed(2) : '',
        last_meter_sessions: JSON.stringify(perMap),
      }
      for (const [k, v] of Object.entries(kv)) write.run(k, String(v))
      wdb.close()
      console.log(`\n已落账 meta：last_meter_*（${fmt(now)}）`)
    } catch (error) {
      console.log(`\nmeta 落账失败（不影响本次出数）：${String(error?.message ?? error).slice(0, 120)}`)
    }
  }

  if (args.json) {
    console.log('')
    console.log('JSON ' + JSON.stringify({
      db: paths.db,
      scope,
      gap: { totals: tot, sessions: perSession, failed: failed.length },
      daily,
      backlog,
      stale: { warns: stale.warns, worst: stale.worst, thresholds: stale.thresholds },
      summary: summarizeMeter({ gap: tot, daily, backlog, stale }),
    }))
  }
  db.close()
}

main().catch((error) => {
  console.error(`四条量出数中断：${String(error?.message ?? error).slice(0, 160)}`)
  process.exit(1)
})
