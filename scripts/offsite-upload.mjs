#!/usr/bin/env node
/**
 * 异地副本：把最新快照加密后放进网盘同步目录（备用库阶段，2026-12-18）。
 *
 * 为什么这样做：GitHub 备的是代码，帧库本体只在 C 盘一处。这里每周把 VLAN 式的
 * 独立快照打成一个加密 7z，塞进百度网盘「同步空间」的本地目录，由网盘客户端负责上传。
 * 脚本不碰网盘账号、不存 cookie，只负责「打包 + 校验 + 放到位 + 只留 N 份」。
 *
 * 为什么加密：库里有全部对话原文。用一个固定口令做 AES-256 加密，口令由人自己保管
 * （丢了口令，异地副本打不开——这是加密的代价，必须让人知道）。
 *
 * 用法：
 *   node scripts/offsite-upload.mjs [选项]
 *
 * 选项：
 *   --data-dir <dir>    帧库目录（默认 ~/.dsh-fish/xinhai）
 *   --kind <k>          frames（默认，整库快照：frames.db + index.db + seam-texts.db）/ thinking（思考块：cold/ 下会话副本与 reasoning 原文）
 *   --snapshot <path>   指定快照 db（仅 --kind frames；默认取 backup/ 下最新一份）
 *   --dest <dir>        网盘同步目录（默认 %USERPROFILE%\BaiduSyncdisk\xinhai）
 *   --keep <n>          远端保留几份（frames 默认 4 / thinking 默认 2）
 *   --sevenzip <path>   7zr/7z 可执行文件（默认依次找 PATH、%LOCALAPPDATA%\xinhai-tools\7zr.exe、C:\Program Files\7-Zip\7z.exe）
 *   --pass-file <path>  口令文件（默认 <dsh-home>/state/dsh-fish-xinhai/offsite.pass）
 *   --dry-run           只打包不写入网盘目录（自检用）
 *
 * 两种包分开打、分开留：
 *   frames   = 整库快照（frames.db，及同快照目录里的 index.db / seam-texts.db）→ `xinhai-frames-<时间>.7z`
 *   thinking = 冷存思考块（cold/ 目录整棵）→ `xinhai-thinking-<时间>.7z`
 * 理由：帧库是「记忆本体」，cold 是「思考原文」，两者体积与更新节奏差一个量级，
 * 混在一个包里会让每次都要重传几十 MB 冷存。分开后各自保留、各自去重。
 * F3（0.6.1）：帧库包不再只打 frames.db——同快照目录的 index.db（可重建）和 seam-texts.db
 *（手写本原文库，不能从 frames.db 重建）存在就一并打进包；缺件不补造，drill-restore 会验。
 *
 * 口令来源：环境变量 XINHAI_OFFSITE_PASS > 口令文件第一行。
 * 退出码：0 成功；2 打包或落位失败（本地备份仍好，只是异地这份没成）。
 */

import { spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { createReadStream, existsSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { join, basename, dirname, resolve } from 'node:path'
import { homedir } from 'node:os'
import { resolvePaths } from '../lib/store/index.js'

function parseArgv(argv) {
  const out = { keep: 4 }
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]
    if (a === '--data-dir') out.dataDir = argv[++i]
    else if (a === '--kind') out.kind = String(argv[++i] ?? 'frames')
    else if (a === '--snapshot') out.snapshot = argv[++i]
    else if (a === '--dest') out.dest = argv[++i]
    else if (a === '--keep') out.keep = Number(argv[++i])
    else if (a === '--sevenzip') out.sevenzip = argv[++i]
    else if (a === '--pass-file') out.passFile = argv[++i]
    else if (a === '--dry-run') out.dryRun = true
    else if (a && a.startsWith('--')) {
      console.error(`未识别参数：${a}`)
      process.exit(2)
    }
  }
  return out
}

const pad = (n) => String(n).padStart(2, '0')
const stampDay = (d) => `${d.getFullYear()}${pad(d.getMonth() + 1)}${pad(d.getDate())}`
const stampFull = (d) =>
  `${stampDay(d)}-${pad(d.getHours())}${pad(d.getMinutes())}${pad(d.getSeconds())}`

const args = parseArgv(process.argv.slice(2))
// GLM 审核 2026-12-31 第 5 项：默认路径走 resolvePaths（环境变量 trim、空白回落家目录），与其他脚本同口径。
const defaultPaths = resolvePaths({})
const dataDir = args.dataDir ?? defaultPaths.root
const dshHome = args.dshHome ?? defaultPaths.dshHome

// 同步空间不一定装在 C 盘：百度网盘允许把本地目录指到任意盘符，
// 所以这里按「用户目录 → 各盘符根」找 BaiduSyncdisk，不再写死 C 盘。
function findSyncRoot() {
  const picked = process.env.XINHAI_OFFSITE_DIR
  if (picked) return picked
  const cands = [join(homedir(), 'BaiduSyncdisk')]
  for (const letter of 'CDEFGH') cands.push(`${letter}:\\BaiduSyncdisk`)
  return cands.find((p) => existsSync(p)) ?? join(homedir(), 'BaiduSyncdisk')
}
const syncRoot = findSyncRoot()
const explicitDest = args.dest ?? process.env.XINHAI_OFFSITE_DIR
const dest = explicitDest ?? join(syncRoot, 'xinhai')
const passFile = args.passFile ?? join(dshHome, 'state', 'dsh-fish-xinhai', 'offsite.pass')

function fail(msg) {
  console.error(`异地副本失败：${msg}`)
  process.exit(2)
}

const kind = args.kind ?? 'frames'
if (kind !== 'frames' && kind !== 'thinking') fail(`--kind 只认 frames / thinking，收到 ${kind}`)
const keep = Number.isFinite(args.keep) ? Math.max(1, Math.trunc(args.keep)) : kind === 'thinking' ? 2 : 4

function findSevenZip(explicit) {
  const candidates = [
    explicit,
    process.env.XINHAI_7Z,
    join(process.env.LOCALAPPDATA ?? '', 'xinhai-tools', '7zr.exe'),
    'C:\\Program Files\\7-Zip\\7z.exe',
  ].filter(Boolean)
  for (const c of candidates) if (existsSync(c)) return c
  fail('找不到 7zr.exe / 7z.exe，装一个或用 --sevenzip 指定')
}

function latestSnapshot() {
  const root = join(dataDir, 'backup')
  if (!existsSync(root)) return ''
  const dirs = readdirSync(root)
    .filter((x) => x.startsWith('frames.db-'))
    .sort()
    .reverse()
  for (const d of dirs) {
    const p = join(root, d, 'frames.db')
    if (existsSync(p)) return p
  }
  return ''
}

function sha256(file) {
  return new Promise((resolve, reject) => {
    const h = createHash('sha256')
    createReadStream(file)
      .on('data', (c) => h.update(c))
      .on('end', () => resolve(h.digest('hex')))
      .on('error', reject)
  })
}

const password = (process.env.XINHAI_OFFSITE_PASS ?? '').trim() || (existsSync(passFile) ? readFileSync(passFile, 'utf8').split(/\r?\n/)[0].trim() : '')
if (!password) fail(`没有口令（环境变量 XINHAI_OFFSITE_PASS 或 ${passFile}）；请先 set-offsite-pass 写入`)

let source = ''
let frameFiles = []
if (kind === 'frames') {
  source = args.snapshot ?? latestSnapshot()
  if (!source || !existsSync(source)) fail('找不到可用快照，先跑 backup-db')
  // F3（0.6.1）：同快照目录里的索引库与手写本原文库一并带走（后者不能从 frames.db 重建）。
  const dir = dirname(source)
  frameFiles = [basename(source)]
  for (const f of ['index.db', 'seam-texts.db']) {
    if (existsSync(join(dir, f))) frameFiles.push(f)
  }
} else {
  source = join(dataDir, 'cold')
  if (!existsSync(source)) fail(`没有冷存目录：${source}（还没采过带思考的会话？）`)
  if (!readdirSync(source).length) fail(`冷存目录是空的：${source}`)
}

// 同一份内容别重复传：frames 拿「包内各库」的联合指纹、thinking 拿 cold 目录结构指纹，撞上了直接收工。
// 只带 frames.db 时沿用原指纹（sha256(db)），老清单仍可直接去重。
async function framesDigest(source, files) {
  if (files.length === 1) return sha256(source)
  const dir = dirname(source)
  const h = createHash('sha256')
  for (const f of files) {
    h.update(f).update('\0')
    h.update(await sha256(join(dir, f)))
    h.update('\n')
  }
  return h.digest('hex')
}
async function dirFingerprint(dir) {
  const rows = []
  const walk = (d, rel) => {
    const entries = readdirSync(d, { withFileTypes: true }).sort((a, b) => (a.name < b.name ? -1 : 1))
    for (const e of entries) {
      const p = join(d, e.name)
      const r = rel ? `${rel}/${e.name}` : e.name
      if (e.isDirectory()) walk(p, r)
      else {
        const st = statSync(p)
        rows.push(`${r}|${st.size}|${Math.trunc(st.mtimeMs)}`)
      }
    }
  }
  walk(dir, '')
  return createHash('sha256').update(rows.join('\n')).digest('hex')
}
const srcDigest = kind === 'frames' ? await framesDigest(source, frameFiles) : await dirFingerprint(source)
if (!args.dryRun) {
  const mf = join(dest, 'manifest.jsonl')
  if (existsSync(mf)) {
    const lines = readFileSync(mf, 'utf8').split(/\r?\n/).filter(Boolean)
    for (const line of lines.reverse()) {
      try {
        const rec = JSON.parse(line)
        if (rec.sourceSha256 === srcDigest && rec.file && existsSync(join(dest, rec.file))) {
          console.log(`同内容已在远端：${rec.file}（${rec.at.slice(0, 16).replace('T', ' ')}），本次跳过`)
          process.exit(0)
        }
      } catch {
        /* 坏行跳过 */
      }
    }
  }
}

const sz = findSevenZip(args.sevenzip)
const now = new Date()
const prefix = kind === 'thinking' ? 'xinhai-thinking' : 'xinhai-frames'
const name = `${prefix}-${stampFull(now)}.7z`
const outFile = join(dest, name)
const staging = resolve(dataDir, 'logs', `.offsite-${kind}-${stampFull(now)}.7z`)
const stagingLogDir = dirname(staging)

if (!args.dryRun) {
  // 显式给了 --dest / 环境变量，就不再要求本机有 BaiduSyncdisk（离线机、网盘装在其他盘符也能用）；
  // 只有「自动找同步目录」这条路才要求它存在。
  if (!explicitDest && !existsSync(syncRoot)) {
    fail(`网盘同步目录不存在：${syncRoot}（确认百度网盘已登录、同步空间已开启）`)
  }
  if (!existsSync(dest)) mkdirSync(dest, { recursive: true })
}

// 打包：AES-256 + 连文件名一起加密（-mhe=on）。
// F3（0.6.1）：frames 包把同快照目录的 frames.db/index.db/seam-texts.db 以文件名平铺进包根；
// 用 cwd=快照目录让 7z 记成包内根级条目，旧包（只有 frames.db）仍兼容。
const packArgs = ['a', '-t7z', `-p${password}`, '-mhe=on', '-mx=3', `-w${stagingLogDir}`, staging]
if (kind === 'frames') packArgs.push(...frameFiles)
else packArgs.push(source)
const pack = spawnSync(sz, packArgs, {
  encoding: 'utf8',
  cwd: kind === 'frames' ? dirname(source) : undefined,
})
if (pack.status !== 0) {
  rmSync(staging, { force: true })
  fail(`打包失败：${(pack.stderr || pack.stdout || '').trim().slice(-300)}`)
}
const packedSize = statSync(staging).size
const digest = await sha256(staging)

// 自检：能读回来才算数
const test = spawnSync(sz, ['t', `-p${password}`, staging], { encoding: 'utf8' })
if (test.status !== 0) {
  rmSync(staging, { force: true })
  fail(`打包后自检失败：${(test.stderr || test.stdout || '').trim().slice(-300)}`)
}

if (args.dryRun) {
  rmSync(staging, { force: true })
  const srcLabel = kind === 'frames' ? `${source}（${frameFiles.join(' + ')}）` : source
  console.log(`自检通过（dry-run 未落盘）：${srcLabel} → ${(packedSize / 1e6).toFixed(1)} MB · sha256 ${digest.slice(0, 16)}…`)
  process.exit(0)
}

// 落位（同一份文件系统内直接挪，跨盘则复制）
try {
  const { renameSync, copyFileSync } = await import('node:fs')
  try {
    renameSync(staging, outFile)
  } catch {
    copyFileSync(staging, outFile)
    rmSync(staging, { force: true })
  }
} catch (error) {
  fail(`写入同步目录失败：${String(error?.message ?? error).slice(0, 200)}`)
}

// 清单：一条 jsonl，谁看都知道哪天传了多大
const manifest = join(dest, 'manifest.jsonl')
const manifestRec = {
  at: now.toISOString(),
  kind,
  file: name,
  source,
  sourceSha256: srcDigest,
  bytes: packedSize,
  sha256: digest,
  passwordFrom: process.env.XINHAI_OFFSITE_PASS ? 'env' : passFile,
}
if (kind === 'frames') manifestRec.files = frameFiles
writeFileSync(manifest, JSON.stringify(manifestRec) + '\n', { flag: 'a' })

// 只留最近 keep 份（frames 与 thinking 各数各的，互不挤掉）
const olds = readdirSync(dest)
  .filter((x) => new RegExp(`^${prefix}-.*\\.7z$`).test(x))
  .sort()
  .reverse()
const dropped = olds.slice(keep)
for (const d of dropped) rmSync(join(dest, d), { force: true })

// 清单跟着实际文件走：包已经删了，指向它的记录也一并清掉，别留指向不存在文件的死行。
if (dropped.length) {
  const lines = readFileSync(manifest, 'utf8').split(/\r?\n/).filter(Boolean)
  const alive = lines.filter((line) => {
    try {
      const rec = JSON.parse(line)
      return Boolean(rec.file) && existsSync(join(dest, rec.file))
    } catch {
      return false
    }
  })
  writeFileSync(manifest, alive.length ? `${alive.join('\n')}\n` : '')
}

const client = spawnSync('tasklist', ['/FI', 'IMAGENAME eq BaiduNetdisk.exe'], { encoding: 'utf8' })
const clientUp = /BaiduNetdisk\.exe/i.test(client.stdout ?? '')
console.log(`异地副本就位（${kind === 'thinking' ? '思考块' : '帧库'}）：${outFile}`)
const sourceLabel = kind === 'frames' ? `${source}（${frameFiles.join(' + ')}）` : source
console.log(`  ${(packedSize / 1e6).toFixed(1)} MB · sha256 ${digest.slice(0, 16)}… · 源 ${sourceLabel}`)
console.log(`  远端目录现有 ${Math.min(keep, olds.length)} 份${dropped.length ? `，已删旧 ${dropped.join(' ')}` : ''}`)
if (!clientUp) console.log('  ⚠ 没看到百度网盘客户端在跑——文件已放到位，但上传要客户端在线，记得开')
