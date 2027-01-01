import './hub-store-port.mjs'
/**
 * T-108 倒排整型化：迁移 + 体积回收 + 30 条基准对照（一次性脚本，可重跑）。
 *
 * 用法（仓根）：
 *   node --experimental-sqlite scripts/migrate-terms-rowid.mjs --db <库路径> [--vacuum] [--bench] [--dry]
 *
 * - 不带 `--dry` 就真跑迁移（openDb 内按表结构判定，已迁过自动跳过）。
 * - `--vacuum` 在迁移后整库重写，把旧表腾出来的空闲页真正还给磁盘。
 * - `--bench` 跑 `scripts/bench-cases.json` 的 30 条，打印 R@1/3/5、候选池均值与前 5 名指纹，
 *   用来证明「换行号只动存储、不动排序」。
 * - `--dry` 只读：报当前结构、体积与基准，不写库。
 *
 * 安全口径：动现役库前先 `scripts/backup-db.mjs` 出一份快照；本脚本不删任何数据。
 */

import { readFileSync, statSync, existsSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { createRequire } from 'node:module'
import { openDb, vacuum, reclaimWal } from '../lib/store/raw/db/db.js'
import { resolveConfig, resolvePaths } from '../lib/store/config.js'
import { readSettingsFile, settingsPathFor } from '../lib/store/index.js'
import { search } from '../lib/hub/scan/exact.js'
import { BudgetTracker } from '../lib/hub/budget.js'

const require = createRequire(import.meta.url)
const here = dirname(fileURLToPath(import.meta.url))
const repo = resolve(here, '..')

const argv = process.argv.slice(2)
const flag = (name) => argv.includes(name)
const value = (name, fallback) => {
  const i = argv.indexOf(name)
  return i >= 0 && argv[i + 1] ? argv[i + 1] : fallback
}

const defaultPaths = resolvePaths({})
const dbPath = value('--db', defaultPaths.db)
// settings 跟 --db 各管各的；默认路径统一走 resolvePaths（命令行 > DSH_FISH_HOME / DSH_HOME > 家目录）。
const dshHome = value('--dsh-home', defaultPaths.dshHome)
const dry = flag('--dry')
const doVacuum = flag('--vacuum')
const doBench = flag('--bench')

const MB = (bytes) => `${(bytes / 1024 / 1024).toFixed(1)} MB`

function sizes() {
  const out = {}
  for (const label of ['db', 'wal', 'cold', 'backup']) {
    const p = label === 'db' ? dbPath : join(dirname(dbPath), label)
    if (label === 'db') {
      out.db = existsSync(dbPath) ? statSync(dbPath).size : 0
    } else if (label === 'wal') {
      const w = `${dbPath}-wal`
      out.wal = existsSync(w) ? statSync(w).size : 0
    } else if (existsSync(p)) {
      const files = require('node:fs').readdirSync(p, { withFileTypes: true })
      out[label] = files.reduce((sum, f) => {
        try {
          return sum + (f.isDirectory()
            ? require('node:fs').readdirSync(join(p, f.name)).reduce((s2, n) => s2 + statSync(join(p, f.name, n)).size, 0)
            : statSync(join(p, f.name)).size)
        } catch {
          return sum
        }
      }, 0)
    } else {
      out[label] = 0
    }
  }
  return out
}

function report(label, s) {
  const parts = [`库 ${MB(s.db)}`]
  if (s.wal) parts.push(`wal ${MB(s.wal)}`)
  if (s.cold) parts.push(`cold ${MB(s.cold)}`)
  if (s.backup) parts.push(`backup ${MB(s.backup)}`)
  const total = s.db + s.wal + s.cold + s.backup
  console.log(`${label}：${parts.join(' · ')}｜数据目录合计 ${MB(total)}`)
  return total
}

/** 30 条基准：R@K + 候选池均值 + 前 5 名指纹（换结构前后指纹应完全一致）。 */
function bench(db, cfg) {
  const casesPath = join(repo, 'scripts', 'bench-cases.json')
  if (!existsSync(casesPath)) {
    console.log('（没找到 scripts/bench-cases.json，跳过基准）')
    return
  }
  const cases = JSON.parse(readFileSync(casesPath, 'utf8')).cases ?? []
  // 与 actions.find 同口径：阈值 / 权重读 cfg.relevance，不是 cfg.recall。
  const rel = cfg.relevance ?? {}
  let r1 = 0, r3 = 0, r5 = 0, poolSum = 0, missed = []
  const prints = []
  for (const c of cases) {
    const needle = String(c.match?.textIncludes ?? '').replace(/\s+/g, ' ')
    const res = search(db, c.query, {
      limit: 200,
      features: cfg.features,
      recall: cfg.recall,
      minScore: rel.minScore,
      satK: rel.satK,
      bm25: rel.bm25,
      fusion: rel.fusion,
      identity: rel.identity,
      demoteLambda: rel.coverageDemoteLambda,
      recallBoostBase: rel.recallBoostBase,
      phraseIdfFloor: rel.phraseIdfFloor,
      relaxFactor: rel.relaxFactor,
      custom: cfg.custom,
    })
    if (res.relaxed !== true) poolSum += res.totalCandidates ?? res.total
    const rank = res.hits.findIndex((h) => String(h.textNorm ?? '').replace(/\s+/g, ' ').includes(needle))
    if (rank === 0) r1++
    if (rank >= 0 && rank < 3) r3++
    if (rank >= 0 && rank < 5) r5++
    if (rank < 0) missed.push(c.query)
    prints.push(`${c.query}→${res.hits.slice(0, 5).map((h) => h.entryId.slice(-6)).join(',')}`)
  }
  const n = cases.length || 1
  const pct = (x) => `${((x / n) * 100).toFixed(1)}%`
  console.log(`基准 ${n} 条：R@1 ${pct(r1)} / R@3 ${pct(r3)} / R@5 ${pct(r5)}；候选池均值 ${(poolSum / n).toFixed(1)}`)
  // 指纹只取前若干条，够比对又不刷屏
  const fingerprint = prints.slice(0, 8).join(' | ')
  console.log(`指纹：${fingerprint}`)
  if (missed.length) console.log(`未进前 200：${missed.length} 条`)
  return { r1, r3, r5, poolSum: poolSum / n, fingerprint }
}

const before = report('迁移前', sizes())

const settingsPath = settingsPathFor(dshHome)

if (dry) {
  // 严格只读：不经过 openDb（那会触发迁移），基准也走只读连接。
  const ro = new (require('node:sqlite').DatabaseSync)(dbPath, { readOnly: true })
  const cols = ro.prepare('PRAGMA table_info(terms)').all().map((r) => r.name)
  console.log(`terms 列：${cols.join(', ')}（${cols.includes('entryId') ? 'v3 文本引用' : 'v4 行号引用'}）`)
  if (cols.includes('entryId')) {
    console.log('警告：这份库还是 v3 结构，基准只能按当前代码的口径读不通；要出基准请先迁移（去掉 --dry）或在副本上跑。')
  } else if (doBench) {
    const cfgDry = resolveConfig(readSettingsFile(settingsPath, { mode: 'strict' }).raw)
    bench(ro, cfgDry)
  }
  ro.close()
  process.exit(0)
}

const cfgSource = readSettingsFile(settingsPath, { mode: 'strict' }).raw
const cfg = resolveConfig(cfgSource)

const store = openDb(dbPath)
const { db, migration } = store
try {
  if (migration?.migrated) {
    console.log(`迁移完成：词项 ${migration.termsBefore} → ${migration.terms}（孤儿自动丢弃）、三元组 ${migration.trigramsBefore} → ${migration.trigrams}，耗时 ${migration.ms} ms`)
  } else {
    console.log(`无需迁移：${migration?.reason ?? 'ok'}`)
  }
  reclaimWal(db)
  report('迁移后', sizes())

  if (doVacuum) {
    const t0 = Date.now()
    const ok = vacuum(db)
    console.log(`VACUUM ${ok ? '完成' : '失败'}，耗时 ${Date.now() - t0} ms`)
    reclaimWal(db)
    const afterTotal = report('回收后', sizes())
    console.log(`数据目录：${MB(before)} → ${MB(afterTotal)}（省 ${MB(before - afterTotal)}）`)
  }

  if (doBench) bench(db, cfg)
} finally {
  store.close()
}
