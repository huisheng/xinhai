#!/usr/bin/env node
/**
 * 基准正例草稿生成（只读）：从帧库拉一批已归档条目，出 cases 初稿骨架。
 *
 * 分工（尺子不能让被检索侧自己判）：
 *   - 本脚本只做体力活：拉 committed、非墓碑、有正文的条目，给会话 id / 正文预览 / 片段候选；
 *   - query 由主人拟，或在对话里让鱼按条目改成口语问句；
 *   - match（这条该不该被搜到）必须主人认，脚本不替你定标准答案；
 *   - 负例本脚本不生成，由主人另定（冷词先查 terms 双字词 df=0）。
 *
 * 用法：
 *   node scripts/bench-draft.mjs [--limit 50] [--out <file>] [--role inbound|outbound]
 *        [--data-dir <dir>] [--fish-root <dir>]
 *
 * - 缺省输出 scripts/bench-cases.draft.json（本机草稿，不进版本库）；
 *   主人认完逐条改成 scripts/bench-cases.json，再跑 recall-benchmark.mjs。
 * - 只读帧库，不写库、不改开关。
 */

import { readFileSync, writeFileSync, existsSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { resolvePaths } from '../lib/store/config.js'
import { openDb } from './bench-common.mjs'

const SCRIPT_DIR = dirname(fileURLToPath(import.meta.url))
const DEFAULT_OUT = join(SCRIPT_DIR, 'bench-cases.draft.json')

function parseArgv(argv) {
  const out = { limit: 50, role: '', out: DEFAULT_OUT }
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]
    if (a === '--limit') out.limit = Number(argv[++i]) || 50
    else if (a === '--out') out.out = argv[++i]
    else if (a === '--role') out.role = argv[++i]
    else if (a === '--data-dir') out.dataDir = argv[++i]
    else if (a === '--fish-root') out.fishRoot = argv[++i]
  }
  return out
}

function fold(text) {
  return String(text ?? '').replace(/\s+/g, ' ').trim()
}

/** 粗筛：太短、纯标点 / 表情 / 纯符号的不收。 */
function usable(text) {
  const t = fold(text)
  if (t.length < 8) return false
  const stripped = t.replace(/[^\p{Script=Han}a-zA-Z0-9]/gu, '')
  return stripped.length >= 4
}

function chunks(text) {
  return fold(text)
    .split(/[\s，。！？!?；;：:、…—()（）【】\[\]"“”'‘’#>*\-_/]+/)
    .map((s) => s.trim())
    .filter(Boolean)
}

/** 挑一个 4~16 字的片段当 textIncludes 候选；没有就取首段前 12 字。 */
function pickFragment(text) {
  const cs = chunks(text)
  return cs.find((c) => c.length >= 4 && c.length <= 16) ?? cs[0]?.slice(0, 12) ?? ''
}

const SQL = `
  SELECT e.entryId, e.sessionId, e.role, e.identity, e.sourceKind, e.topic, e.text, e.chars, e.ts
    FROM entries e
    JOIN frames f ON f.frameId = e.frameId
    JOIN ingest_batches b ON b.batchId = f.batchId
   WHERE e.tombstone = 0 AND e.textNorm != '' AND b.status = 'committed'
   ORDER BY e.ts DESC`

function main() {
  const args = parseArgv(process.argv.slice(2))
  const paths = resolvePaths({ fishRoot: args.fishRoot, dataDir: args.dataDir })
  let db
  try {
    db = openDb(paths.db)
  } catch (error) {
    console.error(`帧库打开失败：${String(error?.message ?? error).slice(0, 160)}`)
    process.exit(1)
  }

  const rows = db.prepare(SQL).all()
  const picked = []
  const perSession = new Map()
  const roleBuckets = { inbound: [], outbound: [] }
  const OTHER = []

  for (const r of rows) {
    const text = fold(r.text)
    if (!usable(text)) continue
    if (args.role && r.role !== args.role) continue
    const n = perSession.get(r.sessionId) ?? 0
    if (n >= 2) continue // 同一会话最多取 2 条，打散避免单会话占满
    perSession.set(r.sessionId, n + 1)

    const bucket = roleBuckets[r.role] ?? OTHER
    bucket.push(r)
  }

  // inbound / outbound 轮替均衡；其他角色垫后。
  const rounds = Math.max(roleBuckets.inbound.length, roleBuckets.outbound.length, OTHER.length)
  for (let i = 0; i < rounds && picked.length < args.limit; i++) {
    if (roleBuckets.inbound[i] && picked.length < args.limit) picked.push(roleBuckets.inbound[i])
    if (roleBuckets.outbound[i] && picked.length < args.limit) picked.push(roleBuckets.outbound[i])
    if (OTHER[i] && picked.length < args.limit) picked.push(OTHER[i])
  }

  const cases = picked.map((r) => {
    const preview = fold(r.text).slice(0, 60)
    const fragment = pickFragment(r.text)
    return {
      query: '',
      match: { sessionId: r.sessionId },
      category: '',
      note: `草稿 entryId=${r.entryId} · ${r.identity || r.role || '?'} · topic=${r.topic || '无'}；预览：${preview}`,
      _draft: {
        entryId: r.entryId,
        sessionId: r.sessionId,
        role: r.role,
        identity: r.identity,
        sourceKind: r.sourceKind,
        topic: r.topic || '',
        preview,
        fragment,
      },
    }
  })

  const out = {
    _guide: {
      purpose: '基准正例草稿（离线脚本生成，只读库）。脚本只拉条目出骨架，不拟 query、不定标准答案。',
      next: [
        '逐条认：这条该不该被搜到；不认就整条删掉。',
        'query：主人拟，或让鱼按条目改成口语 / 近义问句，别照抄条目原句。',
        'match：已预填 sessionId；也可改用 _draft.fragment 作 textIncludes（片段要独特，别用泛词）。',
        'category：按 口语 paraphrase / 术语混排 / 短查询 / 情绪措辞 / 边界条文 归类。',
        '负例不在本文件，主人另定：冷词先查 terms 双字词 df=0。',
        '认完复制成 scripts/bench-cases.json，再 node scripts/recall-benchmark.mjs。',
      ],
    },
    cases,
  }

  writeFileSync(args.out, JSON.stringify(out, null, 2) + '\n', 'utf8')
  console.log(`草稿 ${cases.length} 条 → ${args.out}`)
  console.log('下一步：逐条认 match 与 query，负例另定；认完存成 bench-cases.json 再跑基准。')
  db.close()
}

main()
