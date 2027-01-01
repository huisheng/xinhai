#!/usr/bin/env node
import { existsSync } from 'node:fs'
import { DatabaseSync } from 'node:sqlite'
import { resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { defaultDataDir, defaultDbPath, DEFAULT_DB_FILE } from './memory-health.mjs'
import { QUERY_LOG_POLICY_VERSION, inspectQueryLogPolicy, clearQueryLog } from '../lib/store/query-log-policy.js'

export const USAGE = `查询日志保留/清理（只动 query_log）
node scripts/query-log-maintenance.mjs preview [--scope expired|all] [--db <frames.db>|--data-dir <dir>] [--json]
node scripts/query-log-maintenance.mjs prune [--scope expired|all] --confirm [--db ...] [--now <ms>] [--retention-days <n>] [--json]
默认 scope=expired。preview 不出原句、命中ID或会话号；prune 必须带 --confirm。--scope all 会清空查询日志，仍只改这一张表。`

export function parseArgs(argv = []) {
  const out = { command: '', scope: 'expired', confirm: false, json: false, help: false, db: null, dataDir: null, now: null, retentionDays: 30 }
  const take = (i, name) => { if (i + 1 >= argv.length || String(argv[i + 1]).startsWith('--')) throw new Error(`${name} 缺值。`); return String(argv[i + 1]) }
  for (let i = 0; i < argv.length; i++) {
    const a = String(argv[i]);
    if (a === '--help' || a === '-h') out.help = true
    else if (a === '--confirm') out.confirm = true
    else if (a === '--json') out.json = true
    else if (a === '--scope') out.scope = take(i++, a).toLowerCase()
    else if (a === '--db') out.db = take(i++, a)
    else if (a === '--data-dir') out.dataDir = take(i++, a)
    else if (a === '--now') out.now = Number(take(i++, a))
    else if (a === '--retention-days') out.retentionDays = Number(take(i++, a))
    else if (!a.startsWith('-') && !out.command) out.command = a.toLowerCase()
    else throw new Error(`不认识的参数：${a}`)
  }
  if (out.help) return out
  if (!['preview', 'prune'].includes(out.command)) throw new Error('命令只收 preview 或 prune。')
  if (!['expired', 'all'].includes(out.scope)) throw new Error('--scope 只收 expired 或 all。')
  if (out.command === 'prune' && !out.confirm) throw new Error('清理必须显式带 --confirm；先跑 preview。')
  if (out.db && out.dataDir) throw new Error('--db 和 --data-dir 只给一个。')
  if (out.now !== null && (!Number.isFinite(out.now) || out.now <= 0)) throw new Error('--now 必须是正的毫秒时间。')
  if (!Number.isFinite(out.retentionDays) || out.retentionDays < 1 || out.retentionDays > 3650) throw new Error('--retention-days 必须是 1..3650 的整数。')
  out.retentionDays = Math.trunc(out.retentionDays)
  return out
}

function dbPathOf(a) { return a.db ? resolve(a.db) : a.dataDir ? resolve(a.dataDir, DEFAULT_DB_FILE) : defaultDbPath(defaultDataDir()) }
function render(r) {
  const lines = [r.readOnly ? '查询日志清理预览（只读）' : (r.changed ? '已清理查询日志' : '没有清理任何查询日志'),
    `范围=${r.scope} · 全表 ${r.totalRows} 行 · 本次可/已清 ${r.scope === 'expired' ? r.eligibleRows : (r.deletedRows || r.eligibleRows)} 行`]
  if (r.scope === 'expired') lines.push(`保留 ${r.retentionDays} 天 · 策略生效时间=${r.activationAt ? new Date(r.activationAt).toISOString() : '未启用过'} · 截止点=${new Date(r.cutoffAt).toISOString()}`)
  if (r.scope === 'all') lines.push(`整表清空会连同策略生效前的旧日志一起删除；仅 query_log，usage_samples/recalls 不动。`)
  else lines.push(`只清策略生效后、写入早于截止点的行；${r.beforeActivationRows} 行生效前/时间不明旧日志永不自动清。`)
  return lines.join('\n')
}

export function main(argv = process.argv.slice(2), io = { stdout: process.stdout, stderr: process.stderr }) {
  try {
    const a = parseArgs(argv)
    if (a.help) { io.stdout.write(USAGE + '\n'); return 0 }
    const file = dbPathOf(a)
    if (!existsSync(file)) throw new Error(`找不到帧库：${file}`)
    const write = a.command === 'prune'
    const db = new DatabaseSync(file, { readOnly: !write })
    let res
    try {
      if (!write) db.exec('PRAGMA query_only = ON')
      res = inspectQueryLogPolicy(db, { scope: a.scope, now: a.now ?? Date.now(), retentionDays: a.retentionDays })
      if (write) res = clearQueryLog(db, { scope: a.scope, now: a.now ?? Date.now(), retentionDays: a.retentionDays, confirm: true })
    } finally { db.close() }
    io.stdout.write((a.json ? JSON.stringify({ ...res, database: file, policyVersion: QUERY_LOG_POLICY_VERSION }) : render(res)) + '\n')
    return 0
  } catch (e) { io.stderr.write(`查询日志维护失败：${String(e?.message ?? e).slice(0, 300)}\n`); return 1 }
}

if (process.argv[1] && resolve(process.argv[1]) === resolve(fileURLToPath(import.meta.url))) process.exitCode = main()
