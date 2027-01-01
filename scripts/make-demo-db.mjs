#!/usr/bin/env node
import './hub-store-port.mjs'
/**
 * 造一个玩具库：给没有真实数据的审阅者跑动作面用（审阅辅助，2026-12-18）。
 *
 * 为什么要有：外审拿不到 frames.db（里面有全部对话原文），但只读文档审不出行为对不对。
 * 这个脚本用**合成语料**建一个小库（3 个会话、十来条正文），审阅者可以直接跑 diag / find / read
 * 看出口长什么样，也能验证「出厂全开」「受众门」「摘录锚点」这些口径。
 *
 * 语料是编的，不含任何真实对话。
 *
 * 用法：
 *   node --experimental-sqlite scripts/make-demo-db.mjs [选项]
 *
 * 选项：
 *   --dir <dir>        建到哪（默认 <系统临时目录>/xinhai-demo；同名目录若不像玩具库则不删，除非加 --force）
 *   --query <text>     建完顺手跑一次检索并打印命中（不传只打印路径与示例命令）
 *   --force            目标目录不像玩具库时也强制清空（默认拒绝）
 *
 * 建完把 `DSH_FISH_HOME` 指向 `<dir>` 的上一级即可让 admin.mjs 认这块库：
 *   DSH_FISH_HOME=<dir>/home node --experimental-sqlite scripts/admin.mjs diag
 */

import { existsSync, mkdirSync, readdirSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { fileURLToPath, pathToFileURL } from 'node:url'

function parseArgv(argv) {
  const out = {}
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]
    if (a === '--dir') out.dir = argv[++i]
    else if (a === '--query') out.query = String(argv[++i] ?? '')
    else if (a === '--force') out.force = true
    else if (a && a.startsWith('--')) {
      console.error(`未识别参数：${a}`)
      process.exit(1)
    }
  }
  return out
}

const args = parseArgv(process.argv.slice(2))
const root = args.dir ?? join(tmpdir(), 'xinhai-demo')
const home = join(root, 'home')
const dataDir = join(home, 'xinhai')
const dbPath = join(dataDir, 'frames.db')

const { openDb } = await import(pathToFileURL(fileURLToPath(new URL('../lib/store/raw/db/db.js', import.meta.url))).href)
const { parseSession } = await import(pathToFileURL(fileURLToPath(new URL('../lib/store/hinge/process/parse.js', import.meta.url))).href)
const { ingestSession } = await import(pathToFileURL(fileURLToPath(new URL('../lib/store/hinge/index.js', import.meta.url))).href)

const TS = Date.UTC(2026, 11, 1, 2, 0, 0)
const line = (o) => JSON.stringify(o)

/** 合成语料：三个会话，内容全是编的。 */
const SESSIONS = [
  {
    id: 'session-demo-star',
    cwd: 'C:/demo/star',
    turns: [
      ['星图环带分几层？', '环带分内外两层，外层是捕获的星尘，内层是刚吸进来的碎块。'],
      ['星尘带会不会掉进去？', '会，单向环流把它往里送，进了内层就再也出不来。'],
      ['那个眼状卫星是干什么的？', '眼状卫星只是标记观测窗口，不参与引力计算。'],
    ],
  },
  {
    id: 'session-demo-meal',
    cwd: 'C:/demo/star',
    turns: [
      ['中午吃什么', '吃饭吧，楼下那家面馆中午不排队。'],
      ['那晚上呢', '晚上随便，冰箱里还有剩的汤。'],
    ],
  },
  {
    id: 'session-demo-other',
    cwd: 'C:/demo/other',
    turns: [
      ['这份归档要怎么清理', '先跑 gc 预览，看清单确认以后再带 confirm 真删。'],
      ['删了还能找回吗', '库内条目连带删除不可恢复，冷存副本单独删也会没。'],
    ],
  },
]

// 只在「这是本脚本建的玩具库（或空目录）」时才清空，绝不因为 --dir 指错就把别人的目录删了。
if (existsSync(root)) {
  const isDemo = existsSync(join(root, 'home', 'xinhai', 'frames.db'))
  const empty = readdirSync(root).length === 0
  if (!isDemo && !empty && !args.force) {
    console.error(`目标目录不是玩具库、也不空：${root}`)
    console.error('换一个空目录，或确认后加 --force 强制清空。')
    process.exit(1)
  }
}
rmSync(root, { recursive: true, force: true })
mkdirSync(dataDir, { recursive: true })
const { db, close } = openDb(dbPath)

let frames = 0
let entries = 0
let seq = 0
SESSIONS.forEach((s, si) => {
  const lines = [line({ type: 'session', id: s.id, createdAt: TS + si * 3600000, cwd: s.cwd, agentPreset: 'desktop', data: {} })]
  s.turns.forEach(([q, a], ti) => {
    seq += 1
    lines.push(line({ type: 'turn/start', seq, time: TS + si * 3600000 + ti * 60000, data: { turn: ti + 1 } }))
    seq += 1
    lines.push(line({
      type: 'user/message', seq, time: TS + si * 3600000 + ti * 60000 + 1000,
      data: { source: { kind: 'user' }, content: [{ type: 'text', text: q }] },
    }))
    seq += 1
    lines.push(line({
      type: 'assistant/message', seq, time: TS + si * 3600000 + ti * 60000 + 2000,
      data: { turn: ti + 1, message: { content: [{ type: 'text', text: a }] } },
    }))
  })
  const parsed = parseSession(lines.join('\n'), { id: s.id })
  const r = ingestSession(db, parsed)
  frames += r.frames
  entries += r.entries
})

console.log(`玩具库已建：${dbPath}`)
console.log(`  ${SESSIONS.length} 会话 · ${frames} 帧 · ${entries} 条正文（合成语料，不含真实对话）`)
console.log('')
console.log('接下来可以这样跑（把 DSH_FISH_HOME 指到上面这块库的上一级）：')
console.log(`  PowerShell：$env:DSH_FISH_HOME="${home}"; node --experimental-sqlite scripts/admin.mjs diag`)
console.log(`  bash/zsh：  DSH_FISH_HOME="${home}" node --experimental-sqlite scripts/admin.mjs diag`)
if (args.query) {
  const { search } = await import(pathToFileURL(fileURLToPath(new URL('../lib/hub/scan/exact.js', import.meta.url))).href)
  const r = search(db, args.query, { limit: 3 })
  console.log('')
  console.log(`检索「${args.query}」：命中 ${r.hits.length} / 候选 ${r.totalCandidates} / topScore ${r.topScore ?? '-'}`)
  for (const h of r.hits) {
    const row = db.prepare('SELECT role, substr(text,1,50) AS t FROM entries WHERE entryId = ?').get(h.entryId ?? h.id)
    console.log(`  [${(h.score ?? 0).toFixed(3)}] ${row?.role ?? '?'} ${String(row?.t ?? '').replace(/\s+/g, ' ')}`)
  }
}
close()
