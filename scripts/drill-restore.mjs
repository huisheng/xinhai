#!/usr/bin/env node
import './hub-store-port.mjs'
/**
 * 恢复演练：拿网盘上那份加密 7z 当唯一来源，真建一次库、真查一次（备用库阶段，2026-12-18）。
 *
 * 为什么要有这个脚本：异地副本的「能不能救回来」只在出事那天才需要，靠人记步骤走一遍，
 * 半年后就没人记得。这里把整条路固定下来：解包 → 指临时根起库 → diag 自检 → 真检索 → 清理。
 * 一条命令复演，跑通就等于「今天这份异地包确实能开、能查」。
 *
 * 只读已存在的异地包，不碰现役库、不写网盘目录；临时目录用完即删。
 *
 * 用法：
 *   node --experimental-sqlite scripts/drill-restore.mjs [选项]
 *
 * 选项：
 *   --data-dir <dir>    帧库目录（默认 ~/.dsh-fish/xinhai）
 *   --src <dir>         异地包目录（默认按 offsite-upload 的规则找 BaiduSyncdisk/xinhai）
 *   --archive <path>    指定某一份 .7z（默认取目录里最新一份）
 *   --sevenzip <path>   7zr/7z 可执行文件
 *   --pass-file <path>  口令文件（默认 <dsh-home>/state/dsh-fish-xinhai/offsite.pass）
 *   --query <text>      演练用的检索词（默认「记忆库 检索」）
 *   --thinking-archive <path>  指定思考块包（默认取目录里最新一份 xinhai-thinking-*.7z）
 *   --no-thinking       不验思考块（默认要验：思考原文不在这份灾备里就等于没备）
 *   --no-books          不验手写本库（默认要验；旧包没带 seam-texts.db 时只能显式跳过）
 *   --keep-temp         跑完不删临时目录（排查用）
 *
 * 验三件东西：帧库包能开能查（frames.db + 随包的 index.db/seam-texts.db）；
 * 思考块包能解、reasoning 原文读得出；手写本原文库能开、book_docs 读得出。
 * F3（0.6.1）：帧库包现在同包带上 index.db 与 seam-texts.db（手写本原文不可从 frames 重建）；
 * 缺手写本库默认判失败，旧包需加 --no-books 明确放弃这项验证。
 * 口令来源：环境变量 XINHAI_OFFSITE_PASS > 口令文件第一行。
 * 退出码：0 演练通过；1 解包/起库/检索/思考块/手写本库任一步失败。
 */

import { spawnSync } from 'node:child_process'
import { existsSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, statSync } from 'node:fs'
import { join } from 'node:path'
import { homedir, tmpdir } from 'node:os'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { BOOKS_DB_FILE, openBooksReadOnly } from '../lib/store/raw/books.js'
import { restoreBlockReason, defaultErasureRoot } from '../lib/governance/erasure-ledger.js'
import { resolvePaths } from '../lib/store/index.js'

function parseArgv(argv) {
  const out = { query: '记忆库 检索' }
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]
    if (a === '--data-dir') out.dataDir = argv[++i]
    else if (a === '--src') out.src = argv[++i]
    else if (a === '--archive') out.archive = argv[++i]
    else if (a === '--sevenzip') out.sevenzip = argv[++i]
    else if (a === '--pass-file') out.passFile = argv[++i]
    else if (a === '--query') out.query = String(argv[++i] ?? '')
    else if (a === '--thinking-archive') out.thinkingArchive = argv[++i]
    else if (a === '--no-thinking') out.noThinking = true
    else if (a === '--no-books') out.noBooks = true
    else if (a === '--keep-temp') out.keepTemp = true
    else if (a === '--erasure-root') out.erasureRoot = argv[++i]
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
// GLM 审核 2026-12-31 第 5 项：默认路径走 resolvePaths（环境变量 trim、空白回落家目录），与其他脚本同口径。
const defaultPaths = resolvePaths({})
const dataDir = args.dataDir ?? defaultPaths.root
const dshHome = args.dshHome ?? defaultPaths.dshHome
const passFile = args.passFile ?? join(dshHome, 'state', 'dsh-fish-xinhai', 'offsite.pass')
// 恢复拦截：有彻底清除账时，旧包恢复可能把已清内容复活；先核账，有记录就拒绝。
const erasureRoot = args.erasureRoot ?? process.env.XINHAI_ERASURE_ROOT ?? defaultErasureRoot(dataDir)
const restoreBlocked = restoreBlockReason(erasureRoot)

function fail(msg) {
  console.error(`恢复演练失败：${msg}`)
  process.exit(1)
}
if (restoreBlocked) fail(restoreBlocked + '（清除账：' + erasureRoot + '）')

// 与 offsite-upload 同一套找盘规则：同步空间可能在任意盘符。
function findSyncRoot() {
  const picked = process.env.XINHAI_OFFSITE_DIR
  if (picked) return picked
  const cands = [join(homedir(), 'BaiduSyncdisk')]
  for (const letter of 'CDEFGH') cands.push(`${letter}:\\BaiduSyncdisk`)
  return cands.find((p) => existsSync(p)) ?? join(homedir(), 'BaiduSyncdisk')
}
const srcDir = args.src ?? (process.env.XINHAI_OFFSITE_DIR ? process.env.XINHAI_OFFSITE_DIR : join(findSyncRoot(), 'xinhai'))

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

function pickArchive() {
  if (args.archive) {
    if (!existsSync(args.archive)) fail(`指定的包不存在：${args.archive}`)
    return args.archive
  }
  if (!existsSync(srcDir)) fail(`异地包目录不存在：${srcDir}`)
  const files = readdirSync(srcDir)
    .filter((x) => /^xinhai-frames-.*\.7z$/.test(x))
    .sort()
    .reverse()
  if (!files.length) fail(`${srcDir} 里没有 xinhai-frames-*.7z`)
  return join(srcDir, files[0])
}

function pickThinkingArchive() {
  if (args.thinkingArchive) {
    if (!existsSync(args.thinkingArchive)) fail(`指定的思考块包不存在：${args.thinkingArchive}`)
    return args.thinkingArchive
  }
  if (!existsSync(srcDir)) return ''
  const files = readdirSync(srcDir)
    .filter((x) => /^xinhai-thinking-.*\.7z$/.test(x))
    .sort()
    .reverse()
  return files.length ? join(srcDir, files[0]) : ''
}

// 数 cold/ 下的 reasoning.jsonl：份数 + 字节，并挑一份真读一行（证明不是空壳）
function scanThinking(rootDir) {
  const coldDir = join(rootDir, 'cold')
  if (!existsSync(coldDir)) return { files: 0, bytes: 0, sample: '' }
  let files = 0
  let bytes = 0
  let sample = ''
  for (const entry of readdirSync(coldDir, { withFileTypes: true })) {
    if (!entry.isDirectory()) continue
    const f = join(coldDir, entry.name, 'reasoning.jsonl')
    if (!existsSync(f)) continue
    files += 1
    const size = statSync(f).size
    bytes += size
    if (!sample && size > 0) {
      const first = readFileSync(f, 'utf8').split(/\r?\n/).find((l) => l.trim())
      if (first) sample = String(first).replace(/\s+/g, ' ').slice(0, 60)
    }
  }
  return { files, bytes, sample }
}

// F3（0.6.1）：验手写本原文库（seam-texts.db）里真读得出 book_docs 正文。
// 这里没有房间上下文，直接用只读句柄查 book_docs（与 books 源读的是同一张表、同一份原文）。
function verifySeamBooks(file) {
  const b = openBooksReadOnly(file)
  if (!b) return { ok: false, error: '打不开手写本库' }
  try {
    const qc = Object.values(b.prepare('PRAGMA quick_check').get() ?? {})[0]
    if (qc !== 'ok') return { ok: false, error: `quick_check ${JSON.stringify(qc)}` }
    const count = b.prepare('SELECT COUNT(*) c FROM book_docs').get().c
    const row = b
      .prepare("SELECT name, text FROM book_docs WHERE text IS NOT NULL AND trim(text) <> '' ORDER BY name, path LIMIT 1")
      .get()
    const sample = String(row?.text ?? '').replace(/\s+/g, ' ').slice(0, 60)
    if (!count) return { ok: false, error: 'book_docs 0 篇（手写本库为空，读不出原文；若无手写本请加 --no-books）' }
    if (!sample) return { ok: false, error: `book_docs ${count} 篇但无可读正文` }
    return { ok: true, count, sample }
  } catch (error) {
    return { ok: false, error: String(error?.message ?? error).slice(0, 160) }
  } finally {
    try {
      b.close?.()
    } catch {
      /* 已关闭 */
    }
  }
}

const password =
  (process.env.XINHAI_OFFSITE_PASS ?? '').trim() ||
  (existsSync(passFile) ? readFileSync(passFile, 'utf8').split(/\r?\n/)[0].trim() : '')
if (!password) fail(`没有口令（环境变量 XINHAI_OFFSITE_PASS 或 ${passFile}）`)

const sz = findSevenZip(args.sevenzip)
const archive = pickArchive()
const work = join(tmpdir(), `xinhai-drill-${stamp(new Date())}`)
const extractDir = join(work, 'raw')
const homeDir = join(work, 'home')
const drillDbDir = join(homeDir, 'xinhai')

function cleanup() {
  if (args.keepTemp) {
    console.log(`临时目录保留：${work}`)
    return
  }
  try {
    rmSync(work, { recursive: true, force: true })
  } catch {
    /* 删不掉不影响结论 */
  }
}

try {
  mkdirSync(extractDir, { recursive: true })

  // 1. 解包（AES-256，文件名也被加密，必须带口令）
  const x = spawnSync(sz, ['x', archive, `-o${extractDir}`, `-p${password}`, '-y'], { encoding: 'utf8' })
  const rawDb = join(extractDir, 'frames.db')
  if (x.status !== 0 || !existsSync(rawDb)) {
    cleanup()
    fail(`解包失败：${(x.stderr || x.stdout || '').trim().slice(-300)}`)
  }
  const dbMb = statSync(rawDb).size / 1e6

  // 2. 摆成 DSH 认的目录形状，把 DSH_FISH_HOME 指过去（现役库完全不动）
  mkdirSync(drillDbDir, { recursive: true })
  renameSync(rawDb, join(drillDbDir, 'frames.db'))
  // F3（0.6.1）：随包的索引库/手写本原文库也摆进同一目录（旧包不带时按缺件处理）
  const indexCarried = existsSync(join(extractDir, 'index.db'))
  if (indexCarried) renameSync(join(extractDir, 'index.db'), join(drillDbDir, 'index.db'))
  const seamCarried = existsSync(join(extractDir, BOOKS_DB_FILE))
  if (seamCarried) renameSync(join(extractDir, BOOKS_DB_FILE), join(drillDbDir, BOOKS_DB_FILE))

  // 3. diag 自检：帧数 / 条目数 / 索引口径 / quick_check
  const admin = fileURLToPath(new URL('./admin.mjs', import.meta.url))
  const d = spawnSync(process.execPath, ['--experimental-sqlite', '--no-warnings', admin, 'diag'], {
    encoding: 'utf8',
    env: { ...process.env, DSH_FISH_HOME: homeDir },
  })
  if (d.status !== 0) {
    cleanup()
    fail(`diag 打不开这块库：${(d.stderr || d.stdout || '').trim().slice(-300)}`)
  }
  const dbLine = (d.stdout.split(/\r?\n/).find((l) => l.startsWith('库：')) ?? '').trim()
  const idxLine = (d.stdout.split(/\r?\n/).find((l) => l.startsWith('索引口径：')) ?? '').trim()
  const frames = Number((dbLine.match(/frames (\d+)/) ?? [])[1] ?? 0)
  if (!frames) {
    cleanup()
    fail(`diag 读不到帧数：${dbLine || '(空)'}`)
  }

  // 4. 真检索：走内核 search()，确认命中的正文能读出来
  const searchMod = await import(pathToFileURL(fileURLToPath(new URL('../lib/hub/scan/exact.js', import.meta.url))).href)
  const { DatabaseSync } = await import('node:sqlite')
  const db = new DatabaseSync(join(drillDbDir, 'frames.db'), { readOnly: true })
  let hits = 0
  let topScore = 0
  let topText = ''
  try {
    const r = searchMod.search(db, args.query, { limit: 3 })
    hits = r.hits.length
    topScore = Number(r.hits[0]?.score ?? 0)
    const first = r.hits[0]
    if (first) {
      const row = db.prepare('SELECT substr(text,1,60) AS t FROM entries WHERE entryId = ?').get(first.entryId ?? first.id)
      topText = String(row?.t ?? '').replace(/\s+/g, ' ')
    }
    const qc = Object.values(db.prepare('PRAGMA quick_check').get() ?? {})[0]
    db.close?.()
    if (hits === 0 || !topText) {
      cleanup()
      fail(`库能开但检索没结果（query=「${args.query}」hits=${hits}）；这份包内容可疑`)
    }
    console.log('恢复演练通过')
    console.log(`  异地包：${archive}`)
    console.log(`  解出：frames.db ${dbMb.toFixed(1)} MB · ${dbLine}`)
    if (idxLine) console.log(`  ${idxLine}`)
    console.log(`  索引库：${indexCarried ? '随包恢复 index.db' : '包内未带 index.db（可从帧库重建，本次走慢路）'}`)
    console.log(`  自检：quick_check ${qc}`)
    console.log(`  检索：「${args.query}」命中 ${hits} · Top1 ${topScore.toFixed(3)} · ${topText}`)

    // 5. 手写本原文库：不能从 frames.db 重建，必须随包能开、book_docs 读得出
    if (args.noBooks) {
      console.log('  手写本库：跳过（--no-books，注意手写本原文这次没验）')
    } else if (!seamCarried) {
      cleanup()
      fail(`异地包没带手写本库 ${BOOKS_DB_FILE}（手写本原文不能从 frames.db 重建）——旧包请重传新版帧库包，或加 --no-books 明确跳过`)
    } else {
      const bk = verifySeamBooks(join(drillDbDir, BOOKS_DB_FILE))
      if (!bk.ok) {
        cleanup()
        fail(`手写本库校验失败：${bk.error}`)
      }
      console.log(`  手写本库：${BOOKS_DB_FILE} · ${bk.count} 篇 · quick_check ok · 首篇可读「${bk.sample}」`)
    }

    // 6. 思考块：单独一个包，验它能解、reasoning 原文读得出
    if (args.noThinking) {
      console.log('  思考块：跳过（--no-thinking，注意思考原文这次没验）')
    } else {
      const thArchive = pickThinkingArchive()
      if (!thArchive) {
        cleanup()
        fail('没找到思考块包（xinhai-thinking-*.7z）——思考原文不在这份灾备覆盖内；先跑 offsite-upload --kind thinking，或加 --no-thinking 明确跳过')
      }
      const thDir = join(work, 'thinking')
      mkdirSync(thDir, { recursive: true })
      const tx = spawnSync(sz, ['x', thArchive, `-o${thDir}`, `-p${password}`, '-y'], { encoding: 'utf8' })
      if (tx.status !== 0) {
        cleanup()
        fail(`思考块解包失败：${(tx.stderr || tx.stdout || '').trim().slice(-300)}`)
      }
      const th = scanThinking(thDir)
      if (!th.files || !th.sample) {
        cleanup()
        fail(`思考块解出来了但没有可读的 reasoning（文件 ${th.files} 份）；这份包内容可疑`)
      }
      console.log(`  思考块：${thArchive.split(/[\\/]/).pop()} · reasoning ${th.files} 份 / ${(th.bytes / 1e6).toFixed(1)} MB · 首条可读`)
    }
    cleanup()
    process.exit(0)
  } finally {
    try {
      db.close?.()
    } catch {
      /* 已关闭 */
    }
  }
} catch (error) {
  cleanup()
  fail(String(error?.message ?? error).slice(0, 300))
}
