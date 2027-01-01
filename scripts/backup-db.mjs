#!/usr/bin/env node
/**
 * 帧库快照备份 + 保留 N 份（T-54 保留策略，T-107 后补）。
 *
 * 用途：写库动作（补采 / 重建 / 大导入）之前先留一份可直接打开的整库快照，
 * 并按「最近 N 份」自动清理旧快照，避免又长回一堆手工备份。
 *
 * 用法：
 *   node scripts/backup-db.mjs [选项]
 *
 * 选项：
 *   --fish-root <dir>   心海根目录（默认 ~/.dsh-fish）
 *   --data-dir <dir>    帧库目录（默认 <fish-root>/xinhai）
 *   --keep <n>          保留最近几份同类快照（默认 2；0 = 不清理）
 *   --label <text>      快照标签（默认 manual，会进目录名，如 before-import）
 *   --keep-scope <s>    保留池范围：label（默认，只数同名标签）/ all（不分标签一起数）
 *
 * 备份方式：`VACUUM INTO`——产出一个紧凑、已 checkpoint 的独立 db 文件，
 * 不用停库、不受 -wal 里未落页影响。快照目录：<data-dir>/backup/frames.db-<时间>-<标签>/。
 * 阶段 5（T-167）起索引住同目录 index.db：存在就同目录快照一份 index.db（只读、可整库重建，
 * 备份失败只告警不拦 frames.db 快照）。
 * F3（0.6.1）：同目录的 seam-texts.db（手写本原文库，**不能从 frames.db 重建**）存在就同快照
 * VACUUM INTO 一份，并和 frames.db 一样过 quick_check；手写本库备份或校验失败会删掉整份快照并 exit 1，
 * 不留「看起来成功」的半份备份。
 *
 * 退出码：开库 / 备份失败 / 快照校验不过（frames.db 或 seam-texts.db）为 1。校验不过的那份会被删掉，不参与保留清理。
 */

import { mkdirSync, readdirSync, rmSync, statSync, existsSync } from 'node:fs'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { resolvePaths } from '../lib/store/config.js'

function parseArgv(argv) {
  const out = { keep: 2, label: 'manual' }
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]
    if (a === '--fish-root') out.fishRoot = argv[++i]
    else if (a === '--data-dir') out.dataDir = argv[++i]
    else if (a === '--keep') out.keep = Number(argv[++i])
    else if (a === '--label') out.label = String(argv[++i] ?? 'manual')
    else if (a === '--keep-scope') out.keepScope = String(argv[++i] ?? 'label')
    else if (a && a.startsWith('--')) {
      console.error(`未识别参数：${a}`)
      process.exit(1)
    }
  }
  return out
}

const pad = (n) => String(n).padStart(2, '0')
function stamp(d) {
  return `${d.getFullYear()}${pad(d.getMonth() + 1)}${pad(d.getDate())}-${pad(d.getHours())}${pad(d.getMinutes())}${pad(d.getSeconds())}`
}

const args = parseArgv(process.argv.slice(2))
const resolvedPaths = resolvePaths({ fishRoot: args.fishRoot, dataDir: args.dataDir })
const dataDir = resolvedPaths.root
const dbPath = resolvedPaths.db
if (!existsSync(dbPath)) {
  console.error(`帧库不存在：${dbPath}`)
  process.exit(1)
}

const backupRoot = join(dataDir, 'backup')
mkdirSync(backupRoot, { recursive: true })
// 同一秒内连跑两次会撞名（VACUUM INTO 不许覆盖），顺延一个序号。
const baseName = `frames.db-${stamp(new Date())}-${String(args.label).replace(/[^\w.-]+/g, '-')}`
let name = baseName
for (let i = 2; existsSync(join(backupRoot, name)); i++) name = `${baseName}-${i}`
const dir = join(backupRoot, name)
mkdirSync(dir, { recursive: true })
const target = join(dir, 'frames.db')

const db = new DatabaseSync(dbPath)
try {
  db.exec(`VACUUM INTO '${target.replace(/'/g, "''")}'`)
} catch (error) {
  console.error(`备份失败：${String(error?.message ?? error).slice(0, 200)}`)
  db.close()
  rmSync(dir, { recursive: true, force: true })
  process.exit(1)
}

// 快照必须「打开得开 + quick_check ok」才算成功：校验不过就删掉这份、exit 1，且不进入保留清理
// （否则坏快照占住名额，把旧的好快照顶掉，而巡检只看退出码，会一路全绿到真要恢复那天）。
let sizeMb = 0
try {
  sizeMb = statSync(target).size / 1e6
  const check = new DatabaseSync(target, { readOnly: true })
  let okRow
  try {
    okRow = check.prepare('PRAGMA quick_check').get()
  } finally {
    check.close()
  }
  const verdict = Object.values(okRow ?? {})[0]
  if (verdict !== 'ok') {
    console.error(`快照校验未通过：quick_check ${JSON.stringify(okRow)}`)
    console.error(`已删除这份坏快照：${dir}`)
    db.close()
    rmSync(dir, { recursive: true, force: true })
    process.exit(1)
  }
  console.log(`快照完成：${dir}  ${sizeMb.toFixed(1)} MB  quick_check ok`)
} catch (error) {
  console.error(`快照产出后校验失败：${String(error?.message ?? error).slice(0, 160)}`)
  console.error(`已删除这份坏快照：${dir}`)
  db.close()
  rmSync(dir, { recursive: true, force: true })
  process.exit(1)
}
db.close()

// 索引库随快照：独立文件（index.db），VACUUM INTO 在读连接上也能导出紧凑副本。
// 索引可由 frames.db 整库重建（scripts/rebuild-index.mjs），所以这里失败只告警、不判备份失败。
const indexPath = join(dataDir, 'index.db')
if (existsSync(indexPath)) {
  try {
    const idb = new DatabaseSync(indexPath)
    try {
      idb.exec(`VACUUM INTO '${join(dir, 'index.db').replace(/'/g, "''")}'`)
    } finally {
      idb.close()
    }
    const icheck = new DatabaseSync(join(dir, 'index.db'), { readOnly: true })
    try {
      const row = icheck.prepare('PRAGMA quick_check').get()
      if (Object.values(row ?? {})[0] !== 'ok') console.error(`索引快照校验未通过：quick_check ${JSON.stringify(row)}（frames.db 快照有效；索引可重建）`)
    } finally {
      icheck.close()
    }
    console.log(`索引快照完成：${join(dir, 'index.db')}  ${(statSync(join(dir, 'index.db')).size / 1e6).toFixed(1)} MB`)
  } catch (error) {
    console.error(`索引快照失败（frames.db 快照仍有效；索引可用 scripts/rebuild-index.mjs 重建）：${String(error?.message ?? error).slice(0, 160)}`)
  }
}

// F3（0.6.1）：手写本原文库随快照——不能从 frames.db 重建，所以备份/校验失败不能只告警。
// 与 frames.db 同一「完整快照」口径：失败就删掉整份并 exit 1，不留看起来成功的半份备份。
const seamDbPath = join(dataDir, 'seam-texts.db')
if (existsSync(seamDbPath)) {
  const seamTarget = join(dir, 'seam-texts.db')
  try {
    const sdb = new DatabaseSync(seamDbPath)
    try {
      sdb.exec(`VACUUM INTO '${seamTarget.replace(/'/g, "''")}'`)
    } finally {
      sdb.close()
    }
    const scheck = new DatabaseSync(seamTarget, { readOnly: true })
    let row
    try {
      row = scheck.prepare('PRAGMA quick_check').get()
    } finally {
      scheck.close()
    }
    if (Object.values(row ?? {})[0] !== 'ok') throw new Error(`quick_check ${JSON.stringify(row)}`)
    console.log(`手写本库快照完成：${seamTarget}  ${(statSync(seamTarget).size / 1e6).toFixed(1)} MB  quick_check ok`)
  } catch (error) {
    console.error(`手写本库快照失败（seam-texts.db 不能从 frames.db 重建）：${String(error?.message ?? error).slice(0, 200)}`)
    console.error(`已删除这份不完整快照：${dir}`)
    rmSync(dir, { recursive: true, force: true })
    process.exit(1)
  }
} else {
  console.log('手写本库：seam-texts.db 不存在（跳过；若本机已启用手写本，先跑 scripts/sync-books.mjs）')
}

const keep = Number.isFinite(args.keep) ? Math.max(0, Math.trunc(args.keep)) : 2
if (keep > 0) {
  // 按标签分池保留：日常（daily）与周（weekly）各留各的，互不挤掉。
  // 正则锚在「时间戳之后的整个标签」上：`--label pre-weekly` 不会被当成 weekly 池的一份。
  const label = String(args.label).replace(/[^\w.-]+/g, '-')
  const labelEsc = label.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
  const labelRe = new RegExp(`^frames\\.db-\\d{8}-\\d{6}-${labelEsc}(-\\d+)?$`)
  const scoped = args.keepScope === 'all'
  const dirs = readdirSync(backupRoot)
    .filter((x) => x.startsWith('frames.db-'))
    .filter((x) => scoped || labelRe.test(x));
  const sized = dirs
    .map((x) => {
      const p = join(backupRoot, x)
      let bytes = 0
      try {
        bytes = statSync(join(p, 'frames.db')).size
      } catch {
        bytes = 0
      }
      return { name: x, path: p, bytes }
    })
    .sort((a, b) => (a.name < b.name ? 1 : -1))
  const drop = sized.slice(keep)
  for (const d of drop) {
    rmSync(d.path, { recursive: true, force: true })
    console.log(`清理旧快照：${d.name}  ${(d.bytes / 1e6).toFixed(1)} MB`)
  }
  console.log(`保留 ${Math.min(keep, sized.length)} 份${scoped ? '' : `（只数 -${label} 这类）`}：${sized.slice(0, keep).map((x) => x.name).join(' | ') || '(无)'}`)
}
