#!/usr/bin/env node
/**
 * 周巡检：备份 + 对账 + 完整性 + 异地副本（备用库阶段，2026-12-18）。
 *
 * 用途：每周固定跑一次，确认四件事——
 *   ① 有一份能打开的新快照（保留最近 2 份，多的删；校验不过的快照会自己删掉并判失败）；
 *   ② 宿主会话都进库了没（库末帧之后还有没有未采轮次；这步没跑成算失败，不再「仅供参考」）；
 *   ③ 库本身没坏：frames.db quick_check、索引库 index.db quick_check（索引缺失只提示，可从原文重建）、
 *      手写本原文库 seam-texts.db 存在且 quick_check（手写本库不能从 frames 重建，缺/坏算本地故障）。
 *   ④ 异地那份也出去了——帧库包（含 frames/index/seam 三库）+ 思考块包（cold/）各一份，远端各自保留。
 *
 * 用法：
 *   node scripts/weekly-maintenance.mjs [选项]
 *
 * 选项：
 *   --fish-root <dir>     心海根目录（默认 ~/.dsh-fish）
 *   --data-dir <dir>      帧库目录（默认 <fish-root>/xinhai）
 *   --dsh-home <dir>      宿主目录（默认 ~/.dsh，用来读 settings.json 的采集范围）
 *   --keep <n>            本地快照保留份数（默认 2）
 *   --offsite-dest <dir>  网盘同步目录（默认 %USERPROFILE%\BaiduSyncdisk\xinhai）
 *   --offsite-keep <n>    异地保留份数（默认 4）
 *   --no-offsite          本轮跳过异地副本
 *
 * 输出：直接打到 stdout（计划任务重定向到 <data-dir>/logs/weekly.log）。
 * 退出码：1 = 本地备份或库有毛病；2 = 本地都好、只有异地副本没成；0 = 全绿。
 */

import { spawnSync } from 'node:child_process'
import { mkdirSync, existsSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { homedir } from 'node:os'
import { DatabaseSync } from 'node:sqlite'

const here = dirname(fileURLToPath(import.meta.url))

function parseArgv(argv) {
  const out = { keep: 2, offsiteKeep: 4 }
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]
    if (a === '--fish-root') out.fishRoot = argv[++i]
    else if (a === '--data-dir') out.dataDir = argv[++i]
    else if (a === '--dsh-home') out.dshHome = argv[++i]
    else if (a === '--keep') out.keep = Number(argv[++i])
    else if (a === '--offsite-dest') out.offsiteDest = argv[++i]
    else if (a === '--offsite-keep') out.offsiteKeep = Number(argv[++i])
    else if (a === '--no-offsite') out.noOffsite = true
    else if (a && a.startsWith('--')) {
      console.error(`未识别参数：${a}`)
      process.exit(1)
    }
  }
  return out
}

const args = parseArgv(process.argv.slice(2))
const fishRoot = args.fishRoot ?? process.env.DSH_FISH_HOME ?? join(homedir(), '.dsh-fish')
const dataDir = args.dataDir ?? join(fishRoot, 'xinhai')
const dshHome = args.dshHome ?? process.env.DSH_HOME ?? join(homedir(), '.dsh')
const keep = Number.isFinite(args.keep) ? Math.max(1, Math.trunc(args.keep)) : 2
const offsiteKeep = Number.isFinite(args.offsiteKeep) ? Math.max(1, Math.trunc(args.offsiteKeep)) : 4
const logsDir = join(dataDir, 'logs')
mkdirSync(logsDir, { recursive: true })

const node = process.execPath
function run(script, argv) {
  const res = spawnSync(node, ['--experimental-sqlite', '--no-warnings', join(here, script), ...argv], {
    encoding: 'utf8',
    env: { ...process.env, DSH_FISH_HOME: fishRoot, DSH_HOME: dshHome },
    maxBuffer: 64 * 1024 * 1024,
  })
  return { code: res.status ?? 1, out: (res.stdout ?? '') + (res.stderr ?? '') }
}

const now = new Date()
const head = now.toLocaleString('zh-CN', { hour12: false })
console.log(`\n===== 周巡检 ${head} =====`)

let failed = false
let warned = false

// ① 备份（保留 keep 份）
console.log('\n[1/4] 备份')
const bak = run('backup-db.mjs', ['--data-dir', dataDir, '--keep', String(keep), '--label', 'weekly'])
process.stdout.write(bak.out.trim() + '\n')
if (bak.code !== 0) {
  failed = true
  console.log('⚠ 备份失败，后续巡检仍继续')
}

// ② 对账（写 meta 的 last_audit_*：让「上次对账」跟着巡检一起刷新，别停在手工跑的那次）
console.log('\n[2/4] 对账')
// 必须把 dataDir 透传下去：否则 --data-dir 指向副本时，前两步查副本、对账却查默认库。
const aud = run('audit-archive.mjs', ['--dsh-home', dshHome, '--data-dir', dataDir, '--json'])
const jsonLine = aud.out.split(/\r?\n/).reverse().find((l) => l.startsWith('JSON '))
let summary = null
if (jsonLine) {
  try {
    summary = JSON.parse(jsonLine.slice(5))
  } catch {
    summary = null
  }
}
if (aud.code !== 0 || !summary) {
  process.stdout.write(aud.out.trim().slice(0, 4000) + '\n')
  failed = true
  console.log(`⚠ 对账没跑成（退出码 ${aud.code}）：这步算失败，别当全绿看`)
} else {
  console.log(`会话 ${summary.sessions} · 库内帧 ${summary.frames} · 宿主轮 ${summary.hostTurns} · 范围外留痕 ${summary.skips}`)
  if (summary.stale?.length) {
    warned = true
    console.log(`⚠ 库末帧之后还有未采：`)
    for (const s of summary.stale.slice(0, 10)) {
      console.log(`   ${s.id.slice(0, 14)}  库 ${s.frames} 帧 / 宿主 ${s.turns} 轮 · 未采 ${s.after}`)
    }
    console.log('   补救：node --experimental-sqlite scripts/import-all.mjs --session <短号>')
  } else {
    console.log('库末帧之后未采：0（宿主写多少、库里就有多少）')
  }
  if (summary.outOfScopeInDb?.length) {
    warned = true
    console.log(`⚠ 库里存在范围外会话：${summary.outOfScopeInDb.map((x) => x.slice(0, 14)).join(' ')}`)
  }
}

// ③ 完整性
console.log('\n[3/4] 完整性')
const dbPath = join(dataDir, 'frames.db')
if (!existsSync(dbPath)) {
  console.log(`⚠ 帧库不存在：${dbPath}`)
  failed = true
} else {
  try {
    const db = new DatabaseSync(dbPath, { readOnly: true })
    const ok = db.prepare('PRAGMA quick_check').get()
    const frames = db.prepare('SELECT COUNT(*) c FROM frames').get().c
    const entries = db.prepare('SELECT COUNT(*) c FROM entries WHERE tombstone = 0').get().c
    // 0.6.0（T-167）：词项在三张独立库 index.db 里。挂上它查悬空；缺索引只提示、不判失败
    //（索引可从原文重建，原文才是本体；缺了用 rebuild-index.mjs 补）。
    // F3（0.6.1）：索引库也要过 quick_check——索引坏了不阻断原文恢复，但要报出来，不能当全绿。
    let dangling = null
    let ixNote = ''
    let ixBad = false
    const ixPath = join(dataDir, 'index.db')
    if (!existsSync(ixPath)) {
      ixNote = '；索引缺失（可 rebuild-index 重建）'
    } else {
      try {
        const ixdb = new DatabaseSync(ixPath, { readOnly: true })
        let ixOk
        try {
          ixOk = Object.values(ixdb.prepare('PRAGMA quick_check').get() ?? {})[0]
        } finally {
          ixdb.close()
        }
        if (ixOk === 'ok') {
          ixNote = '；索引 quick_check ok'
          try {
            db.exec(`ATTACH DATABASE '${ixPath.replace(/'/g, "''")}' AS ix`)
            dangling = db.prepare('SELECT COUNT(*) c FROM ix.terms WHERE entry NOT IN (SELECT rowid FROM entries)').get().c
          } catch (error) {
            ixNote += `；悬空检查跳过：${String(error?.message ?? error).slice(0, 80)}`
          }
        } else {
          ixBad = true
          ixNote = `；索引 quick_check 未过：${JSON.stringify(ixOk)}（可 rebuild-index 重建）`
        }
      } catch (error) {
        ixBad = true
        ixNote = `；索引 quick_check 打不开：${String(error?.message ?? error).slice(0, 100)}（可 rebuild-index 重建）`
      }
    }
    db.close()
    const mark = Object.values(ok ?? {})[0] === 'ok' ? 'ok' : JSON.stringify(ok)
    console.log(`frames ${frames} · entries ${entries} · quick_check ${mark} · 悬空词项 ${dangling ?? '—'}${ixNote}`)
    if (mark !== 'ok' || (dangling ?? 0) > 0 || ixBad) failed = true
  } catch (error) {
    console.log(`⚠ 开库失败：${String(error?.message ?? error).slice(0, 160)}`)
    failed = true
  }
}

// F3（0.6.1）：手写本原文库不能从 frames.db 重建，必须单独确认存在且完好。
// 缺文件/打不开/quick_check 不过都算本地故障（不是「可选检查」）；若本机确实从未启用手写本库，先确认再处理。
const seamPath = join(dataDir, 'seam-texts.db')
if (!existsSync(seamPath)) {
  console.log(`⚠ 手写本库不存在：${seamPath}（seam-texts.db 不能从 frames.db 重建；若本机从未启用手写本库请先确认）`)
  failed = true
} else {
  try {
    const sdb = new DatabaseSync(seamPath, { readOnly: true })
    let seamOk
    let books
    try {
      seamOk = Object.values(sdb.prepare('PRAGMA quick_check').get() ?? {})[0]
      books = sdb.prepare('SELECT COUNT(*) c FROM book_docs').get().c
    } finally {
      sdb.close()
    }
    console.log(`手写本库 seam-texts.db：${books} 篇 · quick_check ${seamOk === 'ok' ? 'ok' : JSON.stringify(seamOk)}`)
    if (seamOk !== 'ok') failed = true
  } catch (error) {
    console.log(`⚠ 手写本库开库失败：${String(error?.message ?? error).slice(0, 160)}`)
    failed = true
  }
}

// ④ 异地副本（加密 7z 放进网盘同步目录）：帧库一份、思考块一份，各自保留
console.log('\n[4/4] 异地副本')
let offsiteOk = args.noOffsite
if (args.noOffsite) {
  console.log('（--no-offsite：跳过）')
} else if (bak.code !== 0) {
  offsiteOk = false
  console.log('⚠ 跳过：本次没有新快照可传')
} else {
  const destArgs = args.offsiteDest ? ['--dest', args.offsiteDest] : []
  const off = run('offsite-upload.mjs', ['--data-dir', dataDir, '--kind', 'frames', '--keep', String(offsiteKeep), ...destArgs])
  process.stdout.write(off.out.trim() + '\n')
  const framesOk = off.code === 0
  if (!framesOk) console.log(`⚠ 帧库异地副本没成（退出码 ${off.code}）——本地与库都没问题，只是网盘那份断了，下轮会补传`)

  // 思考块：cold/ 单独打包，名称标 thinking；保留份数跟 weekly 一致（2 份）
  const th = run('offsite-upload.mjs', ['--data-dir', dataDir, '--kind', 'thinking', '--keep', '2', ...destArgs])
  process.stdout.write(th.out.trim() + '\n')
  const thinkingOk = th.code === 0
  if (!thinkingOk) console.log(`⚠ 思考块异地副本没成（退出码 ${th.code}）——检索本体不受影响，但它只有本机一份`)

  offsiteOk = framesOk && thinkingOk
}

const verdict = failed
  ? '有异常，处理上面带 ⚠ 的行'
  : !offsiteOk
    ? '本地备份与完整性正常，异地副本未完成'
    : warned
      ? '备份与完整性正常，上面提醒项看情况补采'
      : '全部正常'
console.log(`\n===== 巡检结束：${verdict} =====`)
// 1 = 本地备份/库有毛病；2 = 本地都好、只有异地那份没成（从计划任务结果就能分开看）
process.exit(failed ? 1 : offsiteOk ? 0 : 2)
