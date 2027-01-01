import '../support/hub-store.mjs'
/**
 * T-543 收池注锚：查询里的时间词 → 额外日期筛选条件（只压池，不改词、不改分）。
 * 活数据永不改；全部在临时库上。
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
import { BudgetTracker } from '../lib/hub/budget.js'
import { DEFAULTS, ALL_FEATURES_ON } from '../lib/store/config.js'
import { resolveTimeAnchor, timeAnchorNote } from '../lib/hub/text/time-anchor.js'

const budget = () => new BudgetTracker(DEFAULTS.budget)
// 2026-12-27（周日）10:00 Asia/Shanghai
const NOW = Date.UTC(2026, 11, 27, 2, 0)
const tz = (cfg = {}) => ({ paths: { timeZone: 'Asia/Shanghai' }, nowMs: NOW, ...cfg })
const cfgOn = tz()
const cfgOff = tz({ features: { ...ALL_FEATURES_ON, timeAnchorEnabled: false } })

/** 本地（+08:00）时刻 → epoch ms。 */
const cst = (y, mo, d, h = 12) => Date.UTC(y, mo - 1, d, h - 8)

let tmp, db, close
function sessionAt(id, start, userText, assistantText) {
  const lines = [
    JSON.stringify({ type: 'session', id, createdAt: start, cwd: 'C:/x', agentPreset: 'desktop', data: {} }),
    JSON.stringify({ type: 'turn/start', seq: 1, time: start, data: { turn: 1 } }),
    JSON.stringify({ type: 'user/message', seq: 2, time: start + 1000, data: { source: { kind: 'user' }, content: [{ type: 'text', text: userText }] } }),
    JSON.stringify({ type: 'assistant/message', seq: 3, time: start + 2000, data: { turn: 1, message: { content: [{ type: 'text', text: assistantText }] } } }),
  ]
  return parseSession(lines.join('\n'), { id })
}
function datesOf(res) { return [...new Set(res.hits.map((h) => h.date))].sort() }

before(() => {
  tmp = mkdtempSync(join(tmpdir(), 'xinhai-t543-'))
  const opened = openDb(join(tmp, 'frames.db'))
  db = opened.db; close = opened.close
  ingestSession(db, sessionAt('session-t543-1226', cst(2026, 12, 26, 12), '星图环带的中段记录 甲组', '星图环带 回复 甲组'))
  ingestSession(db, sessionAt('session-t543-1220', cst(2026, 12, 20, 12), '星图环带的更早记录 乙组', '星图环带 回复 乙组'))
  ingestSession(db, sessionAt('session-t543-1227', cst(2026, 12, 27, 9), '星图环带的今早记录 丙组', '星图环带 回复 丙组'))
})
after(() => { close(); rmSync(tmp, { recursive: true, force: true }) })

test('resolveTimeAnchor：昨天 / 上周 / 具体日期 / 今天 / 今年 / 上个月 换算成日期区间', () => {
  assert.deepEqual(resolveTimeAnchor('昨天的星图', { baseDate: '2026-12-27', hour: 10 }), {
    matched: true, fromDate: '2026-12-26', toDate: '2026-12-26', phrases: ['昨天'],
  })
  const lastWeek = resolveTimeAnchor('上周星图聊了啥', { baseDate: '2026-12-27', hour: 10 })
  assert.equal(lastWeek.matched, true)
  assert.equal(lastWeek.fromDate, '2026-12-14')
  assert.equal(lastWeek.toDate, '2026-12-20')
  const md = resolveTimeAnchor('12月25号的星图', { baseDate: '2026-12-27', hour: 10 })
  assert.equal(md.matched, true); assert.equal(md.fromDate, '2026-12-25'); assert.equal(md.toDate, '2026-12-25')
  const today = resolveTimeAnchor('今天的星图', { baseDate: '2026-12-27', hour: 10 })
  assert.equal(today.matched, true); assert.equal(today.fromDate, '2026-12-27'); assert.equal(today.toDate, '2026-12-27')
  const year = resolveTimeAnchor('今年的星图', { baseDate: '2026-12-27', hour: 10 })
  assert.equal(year.matched, true); assert.equal(year.fromDate, '2026-01-01'); assert.equal(year.toDate, '2026-12-31')
  const lastMonth = resolveTimeAnchor('上个月的星图', { baseDate: '2026-12-27', hour: 10 })
  assert.equal(lastMonth.matched, true); assert.equal(lastMonth.fromDate, '2026-11-01'); assert.equal(lastMonth.toDate, '2026-11-30')
})

test('resolveTimeAnchor：多个时间词取并集外框；没有时间词不命中', () => {
  const both = resolveTimeAnchor('上周和昨天的星图', { baseDate: '2026-12-27', hour: 10 })
  assert.equal(both.matched, true)
  assert.equal(both.fromDate, '2026-12-14'); assert.equal(both.toDate, '2026-12-26')
  assert.deepEqual(resolveTimeAnchor('星图环带的结构', { baseDate: '2026-12-27', hour: 10 }), { matched: false })
})

test('resolveTimeAnchor：拿不准不锚（假设 / 转述 / 凌晨歧义 / 边界说法）', () => {
  assert.equal(resolveTimeAnchor('如果昨天的星图没保存', { baseDate: '2026-12-27', hour: 10 }).matched, false)
  assert.equal(resolveTimeAnchor('他说明天要画星图', { baseDate: '2026-12-27', hour: 10 }).matched, false)
  assert.equal(resolveTimeAnchor('昨天的星图', { baseDate: '2026-12-27', hour: 2 }).matched, false, '凌晨 2 点「昨天」有歧义')
  assert.equal(resolveTimeAnchor('上月底的星图', { baseDate: '2026-12-27', hour: 10 }).matched, false)
})

test('find 集成：带「昨天」的查询只翻昨天那天的条目，并在出口标明按哪个词压到哪段', () => {
  const plain = runAction(db, 'find', { query: '星图环带' }, budget(), cfgOn)
  assert.deepEqual(datesOf(plain), ['2026-12-20', '2026-12-26', '2026-12-27'], '无时间词不收窄')
  const anchored = runAction(db, 'find', { query: '昨天的星图环带' }, budget(), cfgOn)
  assert.equal(anchored.ok, true)
  assert.deepEqual(datesOf(anchored), ['2026-12-26'])
  assert.match(anchored.text, /按查询里的「昨天」只看 2026-12-26/)
  const today = runAction(db, 'find', { query: '今天的星图环带' }, budget(), cfgOn)
  assert.deepEqual(datesOf(today), ['2026-12-27'])
})

test('一键关：timeAnchorEnabled=false 时时间词不再压池（与开关前同结果）', () => {
  const off = runAction(db, 'find', { query: '昨天的星图环带' }, budget(), cfgOff)
  assert.deepEqual(datesOf(off), ['2026-12-20', '2026-12-26', '2026-12-27'])
  assert.equal(off.text.includes('按查询里的'), false)
  const offToday = runAction(db, 'find', { query: '今天的星图环带' }, budget(), cfgOff)
  assert.equal(offToday.total, off.total, '关掉后今天/昨天的词同样不筛')
})

test('与显式 from/to、since/until 取交集；锚与显式边界对不上时不拿锚清空查询', () => {
  // 显式 to = 12-26 全天：与锚 12-26 交集仍是 12-26，照常收窄
  const sameDay = runAction(db, 'find', { query: '昨天的星图环带', to: '2026-12-26' }, budget(), cfgOn)
  assert.equal(sameDay.ok, true); assert.equal(datesOf(sameDay).join(), '2026-12-26')
  assert.equal(sameDay.timeAnchor.fallback, false)
  // 显式 from 给 12-27 零点，锚在 12-26：交集为空 → 弃锚，按调用方边界查（返回 12-27 的条目）
  const noOverlap = runAction(db, 'find', { query: '昨天的星图环带', from: Date.UTC(2026, 11, 26, 16, 0) }, budget(), cfgOn)
  assert.equal(noOverlap.ok, true); assert.deepEqual(datesOf(noOverlap), ['2026-12-27'])
  assert.equal(noOverlap.text.includes('按查询里的'), false)
  assert.equal(noOverlap.timeAnchor, undefined)
  // since/until 给 12-27 ~ 12-28 与锚 12-26 无交集 → 同样弃锚
  const sc = runAction(db, 'find', { query: '昨天的星图环带', since: '2026-12-27', until: '2026-12-28' }, budget(), cfgOn)
  assert.equal(sc.ok, true); assert.deepEqual(datesOf(sc), ['2026-12-27'])
})

test('空窗回退：按锚收窄后零命中，放开收窄按全时间重查，并在出口说明', () => {
  // 「乙组」只在 12-20，锚在 12-26 那天没有这条 → 回退到不收窄
  const res = runAction(db, 'find', { query: '昨天的乙组' }, budget(), cfgOn)
  assert.equal(res.ok, true)
  assert.deepEqual(datesOf(res), ['2026-12-20'])
  assert.equal(res.timeAnchor.fallback, true)
  assert.match(res.text, /按查询里的「昨天」只看 2026-12-26 没命中，已放开收窄/)
  // 收窄有命中时不触发回退
  const hit = runAction(db, 'find', { query: '昨天的甲组星图环带' }, budget(), cfgOn)
  assert.deepEqual(datesOf(hit), ['2026-12-26'])
  assert.equal(hit.timeAnchor.fallback, false)
})

test('timeAnchorNote：单日 / 区间两种写法', () => {
  assert.equal(timeAnchorNote({ matched: true, fromDate: '2026-12-26', toDate: '2026-12-26', phrases: ['昨天'] }), '（按查询里的「昨天」只看 2026-12-26）')
  assert.equal(timeAnchorNote({ matched: true, fromDate: '2026-12-14', toDate: '2026-12-20', phrases: ['上周'] }), '（按查询里的「上周」只看 2026-12-14~2026-12-20）')
  assert.equal(timeAnchorNote({ matched: false }), '')
})