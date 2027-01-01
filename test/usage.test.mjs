import '../support/hub-store.mjs'
/**
 * usage 单测：脱敏动作记账、换词轨迹归组、read 位次回挂、导出报文剥离。
 */

import { test, before, after } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { openDb } from '../lib/store/raw/db/db.js'
import { parseSession } from '../lib/store/hinge/process/parse.js'
import { ingestSession } from '../lib/store/hinge/index.js'
import { search } from '../lib/hub/scan/exact.js'
import { runAction } from '../lib/hub/actions.js'
import { SIDE } from '../lib/hub/audience.js'
import {
  getVisitorId,
  recordFindSample,
  attachReadRank,
  buildReport,
} from '../lib/hub/usage.js'

let tmp
let db
before(() => {
  tmp = mkdtempSync(join(tmpdir(), 'xinhai-usage-'))
  const opened = openDb(join(tmp, 'frames.db'))
  db = opened.db

  const TS = 1733452800000
  const line = (obj) => JSON.stringify(obj)
  const sessionA = [
    line({ type: 'session', id: 'session-A', createdAt: TS, cwd: 'C:/x', agentPreset: 'desktop', data: {} }),
    line({ type: 'turn/start', seq: 1, time: TS, data: { turn: 1 } }),
    line({ type: 'user/message', seq: 2, time: TS + 1000, data: { source: { kind: 'user' }, content: [{ type: 'text', text: '帮我看下星图的环带结构' }] } }),
    line({ type: 'assistant/message', seq: 3, time: TS + 2000, data: { turn: 1, message: { content: [{ type: 'text', text: '好的，环带分内外两层。' }] } } }),
  ].join('\n')
  const sessionC = [
    line({ type: 'session', id: 'session-C', createdAt: TS + 10000, cwd: 'C:/x', agentPreset: 'desktop', data: {} }),
    line({ type: 'turn/start', seq: 1, time: TS + 10000, data: { turn: 1 } }),
    line({ type: 'user/message', seq: 2, time: TS + 11000, data: { source: { kind: 'user' }, content: [{ type: 'text', text: '我在重读《剑来》这本小说' }] } }),
    line({ type: 'assistant/message', seq: 3, time: TS + 12000, data: { turn: 1, message: { content: [{ type: 'text', text: '记下了，剑来的事。' }] } } }),
  ].join('\n')

  ingestSession(db, parseSession(sessionA, { id: 'session-A' }))
  ingestSession(db, parseSession(sessionC, { id: 'session-C' }))
})

after(() => {
  db?.close()
  rmSync(tmp, { recursive: true, force: true })
})

function record(queryText, exportTerms) {
  const result = search(db, queryText)
  return recordFindSample(db, {
    query: queryText,
    hits: result.hits,
    total: result.total,
    totalCandidates: result.totalCandidates,
    latencyMs: 12,
    exportTerms,
  })
}

function rows() {
  return db.prepare('SELECT * FROM usage_samples ORDER BY id ASC').all()
}

test('visitor id 首启生成且稳定，不依赖名字 / 路径', () => {
  const a = getVisitorId(db)
  const b = getVisitorId(db)
  assert.equal(a, b)
  assert.match(a, /^[0-9a-f-]{36}$/)
})

test('记账只落骨架：数字 / 前 3 分数覆盖率，不含原句、正文、entryId', () => {
  record('星图环带', false)
  const r = rows()[0]
  assert.equal(r.action, 'find')
  assert.ok(r.term_count >= 1)
  assert.ok(r.unique_len >= 1)
  assert.ok(r.hit_count >= 1)
  const top3 = JSON.parse(r.top3)
  for (const t of top3) {
    assert.ok('rank' in t && 'score' in t && 'cover' in t)
    assert.equal(t.entryId, undefined)
    assert.equal(t.textNorm, undefined)
  }
  assert.equal(r.terms, null)
  // 样本表无原句列：库里不存 query 文本
  assert.ok(!Object.prototype.hasOwnProperty.call(r, 'query'))
})

test('同窗连续查询归同一轨迹，round 递增', () => {
  const first = rows().at(-1)
  record('星图外圈', false)
  record('环带内层', false)
  const tail = rows().slice(-2)
  assert.equal(tail[0].trace_id, first.trace_id)
  assert.equal(tail[1].trace_id, first.trace_id)
  assert.equal(Number(tail[0].round), Number(first.round) + 1)
  assert.equal(Number(tail[1].round), Number(first.round) + 2)
})

test('read 回挂最近 find 的点开位次，不落 entryId', () => {
  const result = search(db, '剑来小说')
  const target = result.hits[0]
  record('剑来小说', false)
  attachReadRank(db, target.entryId)
  const r = rows().at(-1)
  assert.ok(r.open_rank != null)
  assert.equal(r.entryId, undefined)
})

test('报文聚合轨迹与库画像；默认不带词项，剥离原句 / 会话 / 路径', () => {
  const report = buildReport(db, { exportTerms: false })
  assert.ok(report.traces.length >= 1)
  for (const tr of report.traces) {
    assert.ok(tr.rounds.length >= 1)
    for (const rd of tr.rounds) {
      assert.equal(rd.terms, undefined)
      assert.ok('termCount' in rd && 'uniqueLen' in rd && 'hitCount' in rd)
    }
  }
  assert.ok(report.env.entries >= 1)
  assert.ok(report.env.sessions >= 1)
  assert.ok(report.privacy.length > 0)

  const text = JSON.stringify(report)
  assert.ok(!text.includes('session-A'))
  assert.ok(!text.includes('C:/x'))
  assert.ok(!text.includes('星图的环带结构'))
  assert.ok(!text.includes('剑来'))
})

test('exportTerms 开才附双字词项', () => {
  record('星图外圈结构', true)
  const report = buildReport(db, { exportTerms: true })
  const last = report.traces.at(-1).rounds.at(-1)
  assert.ok(Array.isArray(last.terms))
  assert.ok(last.terms.length >= 1)
})

test('usage-report 直调主人通道出报文；本体工具面通道被管理门拦住', () => {
  const owner = runAction(db, 'usage-report', { __channel: 'direct' }, null, { features: {} })
  assert.equal(owner.ok, true)
  const parsed = JSON.parse(owner.text)
  assert.equal(parsed.schema, 'xinhai-usage-report/1')

  const tool = runAction(db, 'usage-report', { __channel: 'tool', __audience: { side: SIDE.GUEST } }, null, { features: {} })
  assert.equal(tool.ok, false)
  assert.match(tool.note, /面板|命令行|工具面/)
})

test('T-172 弱信号：点开算沿用、换词算重查、无后续留空，报文另给趋势汇总', () => {
  const before = rows().length

  // ① 一次 find 没有后续动作 → adopted 留空（没观测到，不猜）
  record('环带结构', false)
  assert.equal(rows().at(-1).adopted, null)

  // ② 同序列换词重查 → 上一条标 0，新一条仍空
  record('环带外圈', false)
  const two = rows()
  assert.equal(Number(two.at(-2).adopted), 0)
  assert.equal(two.at(-1).adopted, null)
  assert.equal(two.at(-1).trace_id, two.at(-2).trace_id)

  // ③ 点开召回 → 记 1；同序列再换词也不能把已点开的覆盖成 0
  const res = search(db, '剑来')
  record('剑来', false)
  attachReadRank(db, res.hits[0].entryId)
  assert.equal(Number(rows().at(-1).adopted), 1)
  record('剑来小说', false)
  assert.equal(Number(rows().at(-2).adopted), 1)

  // ④ 报文汇总口径：三类相加等于调用数；按天也有一份
  const report = buildReport(db, { exportTerms: false })
  const t = report.adoption.total
  const findRows = rows().filter((r) => (r.action ?? 'find') === 'find').length
  assert.equal(t.calls, findRows)
  assert.equal(t.adopted + t.retried + t.unknown, t.calls)
  assert.ok(t.adopted >= 1 && t.retried >= 1 && t.unknown >= 1)
  assert.ok(report.adoption.byDay.length >= 1)
  assert.ok(report.adoption.note.includes('只作趋势'))
  assert.ok(rows().length > before)
})
