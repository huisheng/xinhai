import '../support/hub-store.mjs'
/**
 * T-126 块层降级：只做「这段出自哪一块」的注记 + `read --block` 回放。
 *
 * 验收口径（对应待办 T-126）：
 *  ① 注记只是标签 —— 开关打开前后，命中集合与位次完全一致，只多一个「｜块 …」后缀；
 *  ② 开关关掉不出现后缀（出厂默认关）；
 *  ③ 回放只读心海已入库的条目，块里没入库的不补；块号认短前缀，查不到 / 撞号要说清；
 *  ④ 块不进候选池：find 的 total / hits 与开关无关。
 */
import { test, before, after } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { openDb } from '../lib/store/raw/db/db.js'
import { parseSession } from '../lib/store/hinge/process/parse.js'
import { ingestSession } from '../lib/store/hinge/index.js'
import { runAction } from '../lib/hub/actions.js'
import { blockNotesFor, blockMeta, blockCoverage, blockNoteSuffix } from '../lib/hub/scan/blocknote.js'
import { upsertBlockNotes as putBlockNotes } from '../lib/store/hinge/derive/block-notes.js'

let tmp
let db
const B = '0a1b2c3d#b4'
const budget = { remaining: () => 8000, charge: () => {} }

before(() => {
  tmp = mkdtempSync(join(tmpdir(), 'xinhai-blocknote-'))
  db = openDb(join(tmp, 'frames.db')).db
  const TS = 1733452800000
  const line = (obj) => JSON.stringify(obj)
  const frame = line({ type: 'session', id: 'session-B1', createdAt: TS, cwd: 'C:/p', agentPreset: 'desktop', data: {} })
  const userMsg = (seq, text, time) =>
    line({ type: 'user/message', seq, time, data: { source: { kind: 'user' }, content: [{ type: 'text', text }] } })
  const sess = [
    frame,
    line({ type: 'turn/start', seq: 1, time: TS, data: { turn: 1 } }),
    userMsg(2, '环带第一次提到', TS + 1000),
    userMsg(4, '环带第二次提到', TS + 2000),
    userMsg(6, '环带第三次提到', TS + 3000),
  ].join('\n')
  ingestSession(db, parseSession(sess, { id: 'session-B1' }))
  db.prepare("UPDATE entries SET identity='owner' WHERE sessionId = 'session-B1'").run()

  const rows = db.prepare("SELECT entryId FROM entries WHERE textNorm LIKE '%环带%' ORDER BY seq").all()
  // 前两条进块，第三条不入块：验证「块里没入库的不补」和「没映射的行没有注记」。
  putBlockNotes(
    db,
    rows.slice(0, 2).map((r) => ({ entryId: r.entryId, blockId: B, session: 'session-B1', topic: '环带与带', date: '2026-12-16', size: 5 })),
  )
})

after(() => {
  try { db.close() } catch { /* ignore */ }
  rmSync(tmp, { recursive: true, force: true })
})

test('注记：开关打开前后命中与位次不变，只多出块后缀', () => {
  const off = runAction(db, 'find', { query: '环带', cwd: 'C:/p', limit: 10, __channel: 'cli' }, budget, { features: {} })
  const on = runAction(db, 'find', { query: '环带', cwd: 'C:/p', limit: 10, __channel: 'cli' }, budget, {
    features: { blockNoteEnabled: true },
  })
  assert.equal(on.ok, true)
  assert.equal(on.total, off.total, 'total 与开关无关（块不进候选池）')
  const idsOff = off.hits.map((h) => h.entryId)
  const idsOn = on.hits.map((h) => h.entryId)
  assert.deepEqual(idsOn, idsOff, '位次与集合必须一致')
  assert.ok(!off.text.includes('｜块'), '开关关着不显示注记')
  assert.ok(on.text.includes(`｜块 ${B}`), '开关打开显示块号')
  assert.ok(on.text.includes('「环带与带」'), '注记带块主题')
  // 没映射的那条不许凭空有注记
  const unmapped = on.hits.find((h) => !h.block)
  assert.ok(unmapped, '有一条没进块，应该没有 block 字段')
})

test('回放：按块取已入库条目；短前缀认；查不到要说清', () => {
  const r = runAction(db, 'read', { block: B, __channel: 'cli' }, budget, { features: {} })
  assert.equal(r.ok, true)
  assert.equal(r.total, 2, '块里只有两条入了库')
  assert.ok(r.text.includes('环带第一次提到'))
  assert.ok(r.text.includes('环带第二次提到'))
  assert.ok(!r.text.includes('环带第三次提到'), '没入块的那条不补')

  const short = runAction(db, 'read', { block: '0a1b2', __channel: 'cli' }, budget, { features: {} })
  assert.equal(short.ok, true, '短前缀唯一命中要认')

  const miss = runAction(db, 'read', { block: 'nope', __channel: 'cli' }, budget, { features: {} })
  assert.equal(miss.ok, false)
  assert.match(miss.note, /没有这个块/)

  const noEntry = runAction(db, 'read', { __channel: 'cli' }, budget, { features: {} })
  assert.equal(noEntry.ok, false, '既没 entry 也没 block 要拒')
})

test('映射工具：批量查询、覆盖率、后缀格式', () => {
  const rows = db.prepare("SELECT entryId FROM entries WHERE textNorm LIKE '%环带%' ORDER BY seq").all()
  const map = blockNotesFor(db, rows.map((r) => r.entryId))
  assert.equal(map.size, 2)
  assert.equal(map.get(rows[0].entryId).topic, '环带与带')
  assert.equal(blockNotesFor(db, []).size, 0)

  const meta = blockMeta(db, B)
  assert.equal(meta.entries, 2)
  assert.equal(blockMeta(db, 'zzz'), null)

  const cov = blockCoverage(db)
  assert.equal(cov.noted, 2)
  assert.equal(cov.blocks, 1)
  assert.ok(cov.rate > 0 && cov.rate < 1)

  assert.equal(blockNoteSuffix({ blockId: B, topic: '环带与带' }), `｜块 ${B}「环带与带」`)
  assert.equal(blockNoteSuffix(null), '')
})
