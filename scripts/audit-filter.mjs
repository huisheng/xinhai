#!/usr/bin/env node
/**
 * 过滤审计账（只读）—— 把库内条目拿现有过滤规则重跑一遍，报「还在库里、但规则说该滤」的。
 *
 * 为什么需要它：过滤散在采集与编目四处（isTrivial / 剥壳 / 回执壳 / 系统材料 / 旁注 / 占位），
 * 哪条被滤了、为什么滤、滤得对不对，事后查不出来。过滤错比漏更贵，因为错了没人看得见。
 *
 * 口径：
 *   - 只扫 entries（含 tombstone），不扫 frames；不写库、不改任何状态；
 *   - 每条命中只报「规则 / reason / textHash / 60 字预览」，不复制原话全文；
 *   - 库内命中不等于现在就漏 —— 可能是规则晚于数据（历史条目早于规则上线）。所以出账带 date，
 *     由人对比规则上线时间再定性；脚本不下判断、不动手。
 *   - 同一 entry 可命中多条规则（例如既是群信封又含系统材料），各算一次。
 *
 * 用法：
 *   node scripts/audit-filter.mjs [选项]
 *
 * 选项：
 *   --fish-root <dir>   心海根目录（默认 ~/.dsh-fish）
 *   --data-dir <dir>    帧库目录（默认 <fish-root>/xinhai）
 *   --db <file>         直接指定帧库文件（优先于上面两个）
 *   --rule <id>         只看一条规则（可重复）；缺省全跑
 *   --limit <n>         每条规则打印多少条明细（默认 20；0 = 只看汇总）
 *   --since <YYYY-MM-DD> 只看该日（含）之后的条目
 *   --json              额外输出完整 JSON（仍是预览，不含全文）
 *   --out <file>        把 JSON 写进文件（与 --json 同内容）
 *
 * 退出码：库打不开 / 参数错为 1；有命中仍为 0（这是报表，不是闸）。
 */

import { existsSync, writeFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { resolvePaths } from '../lib/store/config.js'
import { isTrivial } from '../lib/store/hinge/derive/normalize.js'
import {
  bridgeEnvelopeOf,
  isReceiptShell,
  looksLikeGroupEnvelope,
  looksLikeSystemHeard,
  stripProactiveNote,
  unwrapBridge,
} from '../lib/store/hinge/process/text.js'

const require = createRequire(import.meta.url)

const PREVIEW_CHARS = 60

function parseArgv(argv) {
  const out = { limit: 20, rules: [], json: false }
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]
    switch (arg) {
      case '--fish-root': out.fishRoot = argv[++i]; break
      case '--data-dir': out.dataDir = argv[++i]; break
      case '--db': out.db = argv[++i]; break
      case '--rule': out.rules = [...out.rules, String(argv[++i] ?? '')]; break
      case '--limit': out.limit = Number(argv[++i]) || 0; break
      case '--since': out.since = String(argv[++i] ?? ''); break
      case '--json': out.json = true; break
      case '--out': out.out = String(argv[++i] ?? ''); break
      default:
        if (arg && !arg.startsWith('--')) {
          console.error(`未识别参数：${arg}`)
          process.exit(1)
        }
    }
  }
  return out
}

/** 预览：折叠空白、截前 N 字，不带原文换行（避免报表本身被长文撑爆）。 */
function preview(text) {
  const t = String(text ?? '').replace(/\s+/g, ' ').trim()
  return t.length > PREVIEW_CHARS ? `${t.slice(0, PREVIEW_CHARS)}…` : t
}

/**
 * 规则表：每条都是「入库前本该拦掉」的一类。
 * 只读判断，不改文本；函数与采集侧同源（同一份实现，不复制正则）。
 *
 * 审计侧比生产侧更严一点，是为了让账可读：
 *   - 纯回执壳 / 对象化占位这两个判定是「整段就是壳」，长正文里提到这两个词不算；
 *   - 系统材料拆成「开头命中」与「中段命中」——生产侧 `assistant turns above this point` 那条没有
 *     行首锚定，正文引述这句就会被整条判注入（会丢原话），所以单列出来看。
 */
const LONG_BODY = 400

const RULES = [
  {
    id: 'trivial',
    label: '极短应答 / 表情',
    why: 'isTrivial：≤2 字且只是应答、表情、标点',
    hit: (t) => t.length > 0 && isTrivial(t),
  },
  {
    id: 'receipt',
    label: '纯回执壳（短）',
    why: 'isReceiptShell：整段是宿主转述信封（「刚才那间房…你回过了」），无新原话；只在 ≤400 字上算（长文是提及不是壳）',
    hit: (t) => t.length <= LONG_BODY && isReceiptShell(t),
  },
  {
    id: 'object-placeholder',
    label: '对象化占位（当真污染）',
    why: '整条 ≤80 字，或剔掉占位后剩不到 20 字：这一条本身就是占位；长文里提到它另计',
    hit: (t) => {
      if (!/\[object Object\]/i.test(t)) return false
      const left = t.replace(/\[object Object\]/gi, '').trim()
      return t.length <= 80 || left.length < 20
    },
  },
  {
    id: 'object-placeholder-mention',
    label: '对象化占位（提及）',
    why: '占位出现在一段有内容的正文里：多半是她在讲这个 bug，不算污染，只备查',
    hit: (t) => {
      if (!/\[object Object\]/i.test(t)) return false
      const left = t.replace(/\[object Object\]/gi, '').trim()
      return t.length > 80 && left.length >= 20
    },
  },
  {
    id: 'group-envelope',
    label: '群信封未剥壳',
    why: 'looksLikeGroupEnvelope：行首还是桥的群抬头，原话没剥出来',
    hit: (t) => looksLikeGroupEnvelope(t),
  },
  {
    id: 'private-envelope',
    label: '私聊信封未剥壳',
    why: 'bridgeEnvelopeOf：行首还是桥的私聊抬头',
    hit: (t) => bridgeEnvelopeOf(t).private,
  },
  {
    id: 'system-heard',
    label: '系统材料（行首命中）',
    why: 'looksLikeSystemHeard 在前 200 字内即命中：整条就是系统材料，落库即污染',
    hit: (t) => looksLikeSystemHeard(t) && looksLikeSystemHeard(t.trim().slice(0, 200)),
  },
  {
    id: 'system-heard-mention',
    label: '系统材料（中段命中）',
    why: '前 200 字不像系统材料、整条却命中：生产侧那条「assistant turns above this point」没有行首锚定，正文引述它会被整条判注入，属于会误丢原话的一档',
    hit: (t) => looksLikeSystemHeard(t) && !looksLikeSystemHeard(t.trim().slice(0, 200)),
  },
  {
    id: 'proactive-note',
    label: '系统旁注未剥',
    why: 'stripProactiveNote：「（她主动说）」前缀仍留在正文里',
    hit: (t) => stripProactiveNote(t) !== t,
  },
  {
    id: 'shell-only',
    label: '剥壳后无原话',
    why: 'unwrapBridge：剥完只剩空，这一条本来就是壳',
    hit: (t) => t.trim().length > 0 && !String(unwrapBridge(t).body ?? '').trim(),
  },
]

function main() {
  const args = parseArgv(process.argv.slice(2))
  const sqlite = require('node:sqlite')
  if (!sqlite?.DatabaseSync) {
    console.error('node:sqlite 不可用（需 Node ≥22.5）')
    process.exit(1)
  }

  const dbFile = args.db || resolvePaths({ fishRoot: args.fishRoot, dataDir: args.dataDir }).db
  if (!existsSync(dbFile)) {
    console.error(`帧库不存在：${dbFile}`)
    process.exit(1)
  }

  const picked = args.rules.length ? RULES.filter((r) => args.rules.includes(r.id)) : RULES
  const unknown = args.rules.filter((id) => !RULES.some((r) => r.id === id))
  if (unknown.length) {
    console.error(`未识别规则：${unknown.join(', ')}（可用：${RULES.map((r) => r.id).join(' / ')}）`)
    process.exit(1)
  }

  const db = new sqlite.DatabaseSync(dbFile, { readOnly: true })
  const where = args.since ? 'WHERE date >= ?' : ''
  const sql = `SELECT entryId, sessionId, frameId, role, identity, speaker, date, chars, text, textHash, tombstone
               FROM entries ${where} ORDER BY date DESC, seq DESC`
  const rows = (args.since ? db.prepare(sql).all(args.since) : db.prepare(sql).all())
  db.close()

  const total = rows.length
  const perRule = picked.map((r) => ({ rule: r, hits: [] }))
  const hitIds = new Set()

  for (const row of rows) {
    const text = String(row.text ?? '')
    for (const bucket of perRule) {
      if (!bucket.rule.hit(text)) continue
      hitIds.add(row.entryId)
      bucket.hits.push({
        entryId: row.entryId,
        sessionId: String(row.sessionId ?? '').slice(0, 8),
        date: String(row.date ?? ''),
        role: String(row.role ?? ''),
        identity: String(row.identity ?? ''),
        chars: Number(row.chars) || text.length,
        textHash: String(row.textHash ?? '').slice(0, 8),
        tombstone: Number(row.tombstone) || 0,
        preview: preview(text),
      })
    }
  }

  const pct = (n) => (total ? `${((n / total) * 100).toFixed(2)}%` : '-')
  console.log(`\n过滤审计账（只读） · ${dbFile}`)
  console.log(`条目 ${total} 条${args.since ? `（since ${args.since}）` : ''} · 命中任一规则 ${hitIds.size} 条（${pct(hitIds.size)}）\n`)
  console.log('| 规则 | 命中 | 占比 | 说明 |')
  console.log('| --- | ---: | ---: | --- |')
  for (const { rule, hits } of perRule) {
    console.log(`| ${rule.id}（${rule.label}） | ${hits.length} | ${pct(hits.length)} | ${rule.why} |`)
  }

  if (args.limit > 0) {
    for (const { rule, hits } of perRule) {
      if (!hits.length) continue
      console.log(`\n── ${rule.id} · ${rule.label}（显示前 ${Math.min(args.limit, hits.length)} / ${hits.length}）`)
      for (const h of hits.slice(0, args.limit)) {
        console.log(`  ${h.date} ${h.sessionId} ${h.identity || h.role || '-'} ${h.chars}字 ${h.textHash} ${h.tombstone ? '墓碑 ' : ''}${h.preview}`)
      }
    }
  }

  // 交叉命中：同时落多条规则的条目最可疑（多半是剥壳没剥干净，后面几道又各拦一次）
  const cross = []
  for (const { rule, hits } of perRule) {
    for (const h of hits) {
      const found = cross.find((x) => x.entryId === h.entryId)
      if (found) { if (!found.rules.includes(rule.id)) found.rules.push(rule.id) } else cross.push({ entryId: h.entryId, rules: [rule.id], date: h.date, preview: h.preview })
    }
  }
  const multi = cross.filter((x) => x.rules.length > 1)
  if (multi.length) {
    console.log(`\n── 同时命中 ≥2 条规则：${multi.length} 条（优先看这批）`)
    for (const m of multi.slice(0, args.limit || 20)) {
      console.log(`  ${m.date} [${m.rules.join('+')}] ${m.preview}`)
    }
  }

  console.log('\n注：库内命中 ≠ 现在就漏。规则晚于数据时历史条目会照样命中，出账带 date 供比对上线时间；本脚本不删、不改、不判。')

  if (args.json || args.out) {
    const payload = {
      db: dbFile,
      scannedAt: new Date().toISOString(),
      since: args.since || '',
      total,
      hitTotal: hitIds.size,
      rules: perRule.map(({ rule, hits }) => ({
        id: rule.id,
        label: rule.label,
        why: rule.why,
        count: hits.length,
        hits: hits.map(({ preview: _p, ...rest }) => rest),
      })),
      crossMulti: multi.map(({ entryId, rules, date }) => ({ entryId, rules, date })),
    }
    const text = JSON.stringify(payload, null, 2)
    if (args.out) {
      writeFileSync(args.out, text, 'utf8')
      console.log(`\nJSON 已写：${args.out}`)
    }
    if (args.json) console.log(text)
  }
}

main()
