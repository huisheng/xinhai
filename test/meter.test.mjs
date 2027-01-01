/**
 * meter 单测（T-136）：断采分类、分位、日增量、堆积比、最长未采。
 */

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { DatabaseSync } from 'node:sqlite'
import {
  classifyGap,
  percentile,
  dailyDelta,
  backlogRatio,
  staleSessions,
  summarizeMeter,
  BACKLOG_GATE_MS,
  STALE_ACTIVE_MS,
} from '../lib/store/hinge/meter.js'

const HOUR = 3600 * 1000

function dbWithEntries(rows) {
  const db = new DatabaseSync(':memory:')
  db.exec(`CREATE TABLE entries (
    entryId TEXT, sessionId TEXT, seq INTEGER, textHash TEXT, text TEXT,
    date TEXT, ts INTEGER, createdAt INTEGER, tombstone INTEGER DEFAULT 0
  )`)
  const ins = db.prepare('INSERT INTO entries(entryId, sessionId, seq, textHash, text, date, ts, createdAt) VALUES(?,?,?,?,?,?,?,?)')
  for (const r of rows) {
    ins.run(r.entryId, r.sessionId ?? 's1', r.seq ?? 1, r.textHash ?? 'h', r.text ?? '', r.date ?? '2026-12-19', r.ts ?? 0, r.createdAt ?? 0)
  }
  return db
}

test('classifyGap：改写覆盖 / 策略跳过 / 不可解释三类分开算', () => {
  const expected = [
    { entryId: 'a', seq: 1, textHash: 'h1', text: '一' },
    { entryId: 'b', seq: 2, textHash: 'h2', text: '二' },
    { entryId: 'c', seq: 3, textHash: 'h3', text: '三' },
    { entryId: 'd', seq: 4, textHash: 'h4', text: '四' },
  ]
  const stored = [
    { entryId: 'a', seq: 1, textHash: 'h1' },
    { entryId: 'b2', seq: 2, textHash: 'h2-new' }, // 批改后的新版本，老 id 变了
  ]
  const r = classifyGap({
    expected,
    stored,
    isFiltered: (e) => ({ filtered: e.entryId === 'c', reason: '废话过滤' }),
  })
  assert.equal(r.expected, 4)
  assert.equal(r.filtered, 1)
  assert.equal(r.judged, 3)
  assert.equal(r.missing, 3)
  assert.equal(r.rewritten, 1)
  assert.equal(r.unexplained, 1)
  assert.equal(r.unexplainedRate.toFixed(4), (1 / 3).toFixed(4))
  assert.equal(r.samples[0].entryId, 'd')
})

test('classifyGap：活跃窗内的缺条算 pending，不算断采', () => {
  const now = Date.now()
  const expected = [
    { entryId: 'a', seq: 1, textHash: 'h1', text: '刚聊的', ts: now - 60_000 },
    { entryId: 'b', seq: 2, textHash: 'h2', text: '很早的', ts: now - 5 * HOUR },
  ]
  const r = classifyGap({ expected, stored: [], activeSince: now - 2 * HOUR })
  assert.equal(r.pending, 1)
  assert.equal(r.unexplained, 1)
  assert.equal(r.judged, 1)
  assert.equal(r.unexplainedRate, 1)
})

test('percentile：空集 null、单值原值、小样本线性插值', () => {
  assert.equal(percentile([], 0.95), null)
  assert.equal(percentile([7], 0.95), 7)
  // 5 个值的 p95 位置 = 3.8，插值到 4 与 100 之间
  assert.equal(percentile([1, 2, 3, 4, 100], 0.95).toFixed(1), '80.8')
  assert.equal(percentile([0, 10], 0.5), 5)
})

test('dailyDelta：同日算 live、隔日算 backfill', () => {
  const today = new Date()
  const todayKey = today.toLocaleDateString('sv-SE')
  const tsToday = today.setHours(1, 0, 0, 0)
  const db = dbWithEntries([
    { entryId: 'a', date: todayKey, ts: tsToday, createdAt: tsToday + 60_000 },
    { entryId: 'b', date: '2026-12-01', ts: 1000, createdAt: tsToday },
  ])
  const r = dailyDelta(db)
  assert.equal(r.today.live, 1)
  assert.equal(r.today.backfill, 1)
  db.close()
})

test('backlogRatio：门是 270s，补采样本单列不进门', () => {
  // 锚到当天正午：直接 now-10min 在 00:00–01:00 之间会落到前一天，被算成 backfill（跨零点脆）
  const midday = new Date()
  midday.setHours(12, 0, 0, 0)
  const now = midday.getTime()
  const today = new Date().toLocaleDateString('sv-SE')
  const rows = []
  // 同日入库：滞后 10s / 20s / 30s
  for (let i = 0; i < 3; i++) {
    const ts = now - 10 * 60_000 + i
    rows.push({ entryId: `l${i}`, date: today, ts, createdAt: ts + (10 + i * 10) * 1000 })
  }
  // 隔日补采：滞后 3 天
  const oldTs = now - 4 * 86400_000
  rows.push({ entryId: 'b0', date: '2026-12-01', ts: oldTs, createdAt: oldTs + 3 * 86400_000 })
  const db = dbWithEntries(rows)
  const r = backlogRatio(db)
  assert.equal(r.samples, 3)
  assert.equal(r.backfillSamples, 1)
  assert.ok(r.p95Ms >= 28_000 && r.p95Ms <= 30_100, `p95 异常：${r.p95Ms}`)
  assert.ok(r.ratio > 0 && r.ratio < 1)
  assert.equal(r.gateMs, BACKLOG_GATE_MS)
  // 3 条 < 100：只报数，不判门
  assert.equal(r.judgeable, false)
  assert.equal(r.bulkSamples, 0)
  db.close()
})

test('backlogRatio 拆桶：同分钟落库但消息跨度 > 10min 的算整批，不进实时门', () => {
  const midday = new Date()
  midday.setHours(12, 0, 0, 0)
  const now = midday.getTime()
  const today = new Date().toLocaleDateString('sv-SE')
  const at = now - 60_000 // 同一分钟落库
  const rows = []
  // 实时：同会话同一分钟落库，消息就在这一分钟内说的
  for (let i = 0; i < 4; i++) {
    const ts = at - 120_000 + i * 1000
    rows.push({ entryId: `lv${i}`, sessionId: 's-live', date: today, ts, createdAt: ts + 20_000 })
  }
  // 整批：同一分钟一次落库，但这批消息横跨 2.5 小时（回填 / 重导）
  for (let i = 0; i < 6; i++) {
    const ts = at - 3 * 3600_000 + i * 1800_000
    rows.push({ entryId: `bk${i}`, sessionId: 's-bulk', date: today, ts, createdAt: at })
  }
  const db = dbWithEntries(rows)
  const r = backlogRatio(db, { minSamples: 2 })
  assert.equal(r.samples, 4, '实时桶只收同分钟、跨度小的 4 条')
  assert.equal(r.bulkSamples, 6, '整批桶收 6 条')
  assert.equal(r.bulkBatches, 1)
  assert.ok(r.p95Ms >= 19_000 && r.p95Ms <= 21_000, `实时 p95 不该被整批污染：${r.p95Ms}`)
  assert.equal(r.judgeable, true)
  assert.ok(r.bulkP95Ms > 3600_000, '整批桶应留下真实的大滞后')
  db.close()
})

test('staleSessions：活跃超 2h 报警、非活跃超 24h 报警、库里没有算 never', () => {
  // 锚到当天正午并显式传 now：判「是否今天」用的是 now 的零点，跟着真实时钟走会跨零点翻车
  const midday = new Date()
  midday.setHours(12, 0, 0, 0)
  const now = midday.getTime()
  const db = dbWithEntries([
    { entryId: 'a', sessionId: 's-active', ts: now - 5 * HOUR, createdAt: now - 5 * HOUR },
    { entryId: 'b', sessionId: 's-fresh', ts: now - 10 * 60_000, createdAt: now - 10 * 60_000 },
    { entryId: 'c', sessionId: 's-old', ts: now - 3 * 86400_000, createdAt: now - 3 * 86400_000 },
    { entryId: 'd', sessionId: 's-out', ts: now - 5 * HOUR, createdAt: now - 5 * HOUR },
  ])
  const files = [
    { id: 's-active', cwd: 'c:/work', mtimeMs: now - 1 * HOUR }, // 今天写、库差 4h > 2h
    { id: 's-fresh', cwd: 'c:/work', mtimeMs: now - 5 * 60_000 }, // 差不到 2h
    { id: 's-old', cwd: 'c:/work', mtimeMs: now - 2 * 86400_000 }, // 差 1 天 < 24h？3天-2天=1天
    { id: 's-never', cwd: 'c:/work', mtimeMs: now - 2 * 86400_000 },
    { id: 's-out', cwd: 'c:/other', mtimeMs: now - 1 * HOUR }, // 本会算 active，但在 scope 外
  ]
  const r = staleSessions({ db, files, scope: ['c:/work'], now })
  const ids = r.warns.map((w) => w.id)
  assert.ok(ids.includes('s-active'), '活跃会话应报警')
  assert.ok(!ids.includes('s-fresh'), '新鲜会话不该报警')
  assert.ok(ids.includes('s-never'), '整份没采应报警')
  assert.ok(!ids.includes('s-out'), 'scope 外不参与')
  assert.equal(r.worst.id, 's-never')
  assert.equal(r.thresholds.activeMs, STALE_ACTIVE_MS)
  db.close()
})

test('staleSessions：scope 按目录前缀匹配 cwd（不是会话 id），同名前缀不误伤', () => {
  const midday = new Date()
  midday.setHours(12, 0, 0, 0)
  const now = midday.getTime()
  const db = dbWithEntries([
    { entryId: 'a', sessionId: 's-in', ts: now - 5 * HOUR, createdAt: now - 5 * HOUR },
    { entryId: 'b', sessionId: 's-boundary', ts: now - 5 * HOUR, createdAt: now - 5 * HOUR },
    { entryId: 'c', sessionId: 's-elsewhere', ts: now - 5 * HOUR, createdAt: now - 5 * HOUR },
  ])
  const files = [
    { id: 's-in', cwd: 'c:/work/隔壁', mtimeMs: now - 1 * HOUR, size: 1 },
    { id: 's-boundary', cwd: 'c:/work-other/隔壁', mtimeMs: now - 1 * HOUR, size: 1 },
    { id: 's-elsewhere', cwd: 'c:/elsewhere', mtimeMs: now - 1 * HOUR, size: 1 },
  ]
  const r = staleSessions({ db, files, scope: ['c:/work/'], now })
  assert.deepEqual(r.warns.map((w) => w.id), ['s-in'], '只有 cwd 在 scope 树下的会话才参与')
  db.close()
})

test('staleSessions：已采齐（size 指纹一致）不误报，文件变大/指纹不符才报', () => {
  const midday = new Date()
  midday.setHours(12, 0, 0, 0)
  const now = midday.getTime()
  const db = dbWithEntries([
    { entryId: 'a', sessionId: 's-touched', ts: now - 5 * HOUR, createdAt: now - 5 * HOUR },
    { entryId: 'b', sessionId: 's-grown', ts: now - 5 * HOUR, createdAt: now - 5 * HOUR },
  ])
  db.exec(`CREATE TABLE ingest_batches (
    batchId TEXT, sessionId TEXT, status TEXT, reason TEXT, size INTEGER, updatedAt INTEGER
  )`)
  db.exec('CREATE TABLE frames (batchId TEXT)')
  const insBatch = db.prepare(
    'INSERT INTO ingest_batches(batchId, sessionId, status, reason, size, updatedAt) VALUES(?,?,?,?,?,?)',
  )
  const insFrame = db.prepare('INSERT INTO frames(batchId) VALUES(?)')
  insBatch.run('b-touched', 's-touched', 'committed', null, 100, now - 2 * HOUR)
  insFrame.run('b-touched')
  insBatch.run('b-grown', 's-grown', 'committed', null, 100, now - 2 * HOUR)
  insFrame.run('b-grown')
  insBatch.run('b-empty', 's-empty', 'failed', '批次无有效条目，判半成品作废', 405, now - 30 * HOUR)
  const files = [
    { id: 's-touched', cwd: 'c:/work', size: 100, mtimeMs: now - 1 * HOUR }, // mtime 被触碰，size 与已采指纹一致
    { id: 's-empty', cwd: 'c:/work', size: 405, mtimeMs: now - 30 * HOUR }, // 空会话终态失败，size 一致
    { id: 's-grown', cwd: 'c:/work', size: 150, mtimeMs: now - 1 * HOUR }, // 比已采指纹大 → 真未采
  ]
  const r = staleSessions({ db, files, scope: ['c:/work'], now })
  assert.deepEqual(r.warns.map((w) => w.id), ['s-grown'])
  assert.equal(r.warns[0].level, 'active')
  db.close()
})

test('summarizeMeter：四条都给一行，不合成总分', () => {
  const lines = summarizeMeter({
    gap: { unexplained: 2, judged: 100, unexplainedRate: 0.02, rewritten: 0, filtered: 0 },
    daily: { today: { live: 3, backfill: 1 } },
    backlog: { p95Ms: 300_000, ratio: 1.11, samples: 5 },
    stale: { warns: [{ gapMs: 3 * HOUR }], worst: { gapMs: 3 * HOUR } },
  })
  assert.equal(lines.length, 4)
  assert.ok(lines[2].includes('超门'))
  dbSafe()
})

function dbSafe() { /* 无库依赖，占位 */ }
