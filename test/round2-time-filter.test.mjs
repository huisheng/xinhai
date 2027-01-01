import '../support/hub-store.mjs'
/**
 * 第二轮审阅回归：
 * F-08 time-anchor 的今天/今年补认必须复用 reldate 的引号/转述/假设/习惯等守卫；
 * F-09 since/until 严格校验日历日期并保留 MM-DD 跨年语义，四入口一致拒绝坏参数。
 * 全部用临时库；不读写活库。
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
import { resolveTimeAnchor } from '../lib/hub/text/time-anchor.js'
import { parseEntryFilters } from '../lib/hub/filters.js'

let tmp, db, close
const budget = () => new BudgetTracker(DEFAULTS.budget)
const TZ = 'Asia/Shanghai'
const NOW = Date.UTC(2026, 11, 27, 2, 0) // 2026-12-27 10:00 Asia/Shanghai
const cfg = { paths: { timeZone: TZ }, nowMs: NOW }
const cst = (y, mo, d, h = 12) => Date.UTC(y, mo - 1, d, h - 8)
const anchorOpts = { baseDate: '2026-12-27', hour: 10 }

function sessionAt(id, start, userText, assistantText) {
  const lines = [
    JSON.stringify({ type: 'session', id, createdAt: start, cwd: 'C:/x', agentPreset: 'desktop', data: {} }),
    JSON.stringify({ type: 'turn/start', seq: 1, time: start, data: { turn: 1 } }),
    JSON.stringify({ type: 'user/message', seq: 2, time: start + 1000, data: { source: { kind: 'user' }, content: [{ type: 'text', text: userText }] } }),
    JSON.stringify({ type: 'assistant/message', seq: 3, time: start + 2000, data: { turn: 1, message: { content: [{ type: 'text', text: assistantText }] } } }),
  ]
  return parseSession(lines.join('\n'), { id })
}
const datesOf = (res) => [...new Set(res.hits.map((h) => h.date))].sort()
const textDates = (res) => [...new Set([...String(res.text).matchAll(/\d{4}-\d{2}-\d{2}/g)].map((m) => m[0]))].sort()

before(() => {
  tmp = mkdtempSync(join(tmpdir(), 'xinhai-round2-time-filter-'))
  const opened = openDb(join(tmp, 'frames.db'))
  db = opened.db; close = opened.close
  for (const [id, y, mo, d, tag] of [
    ['r2-2025-12-31', 2025, 12, 31, '去年末'],
    ['r2-2026-01-02', 2026, 1, 2, '新年初'],
    ['r2-2026-06-15', 2026, 6, 15, '年中'],
    ['r2-2026-12-27', 2026, 12, 27, '当天'],
  ]) ingestSession(db, sessionAt(id, cst(y, mo, d), `跨年星图环带 ${tag}`, `跨年星图环带 回复${tag}`))
})
after(() => { close(); rmSync(tmp, { recursive: true, force: true }) })

test('F-08 补认的今天/今年复用 reldate 守卫：假设/引号/转述/习惯不锚', () => {
  for (const q of [
    '如果今天的星图环带没保存',
    '如果今年的星图环带没保存',
    '「今天的星图环带」',
    '「今年的星图环带」',
    '他说今天的星图环带',
    '他说今年的星图环带',
    '通常今天会看星图环带',
    '通常今年会看星图环带',
    '今天的话再说星图环带',
    '今年的话再说星图环带',
    '大概今天的星图环带',
    '如果有机会的话今年星图环带',
  ]) assert.equal(resolveTimeAnchor(q, anchorOpts).matched, false, q)
})

test('F-08 正常今天/今年仍锚；同句另有假设时不误伤另一分句的真实当日词', () => {
  assert.deepEqual(resolveTimeAnchor('今天的星图环带', anchorOpts), {
    matched: true, fromDate: '2026-12-27', toDate: '2026-12-27', phrases: ['今天'],
  })
  assert.deepEqual(resolveTimeAnchor('今年的星图环带', anchorOpts), {
    matched: true, fromDate: '2026-01-01', toDate: '2026-12-31', phrases: ['今年'],
  })
  assert.deepEqual(resolveTimeAnchor('的今年星图环带', anchorOpts), {
    matched: true, fromDate: '2026-01-01', toDate: '2026-12-31', phrases: ['今年'],
  }, '原有「的今年」可锚，不因借 reldate 探针而误退化')
  const afterHyp = resolveTimeAnchor('如果昨天没保存，今天补上星图环带', anchorOpts)
  assert.equal(afterHyp.matched, true)
  assert.equal(afterHyp.fromDate, '2026-12-27'); assert.equal(afterHyp.toDate, '2026-12-27')
  assert.deepEqual(afterHyp.phrases, ['今天'])
  const siblingHyp = resolveTimeAnchor('昨晚的星图环带，如果今天没保存就算了', anchorOpts)
  assert.equal(siblingHyp.matched, true)
  assert.equal(siblingHyp.fromDate, '2026-12-26'); assert.equal(siblingHyp.toDate, '2026-12-26')
  assert.deepEqual(siblingHyp.phrases, ['昨晚'])
})

test('F-08 find 集成：假设里的今天不再错筛；真实今天/今年命中不误回退', () => {
  const baseline = runAction(db, 'find', { query: '星图环带' }, budget(), cfg)
  const allDates = ['2025-12-31', '2026-01-02', '2026-06-15', '2026-12-27']
  assert.deepEqual(datesOf(baseline), allDates)
  const hypothetical = runAction(db, 'find', { query: '如果今天的星图环带没保存' }, budget(), cfg)
  const noAnchorCfg = { ...cfg, features: { ...ALL_FEATURES_ON, timeAnchorEnabled: false } }
  const control = runAction(db, 'find', { query: '如果今天的星图环带没保存' }, budget(), noAnchorCfg)
  assert.equal(hypothetical.ok, true)
  assert.deepEqual(datesOf(hypothetical), datesOf(control), '假设里的今天不产生锚，结果与关锚对照一致')
  assert.equal(hypothetical.timeAnchor, undefined)
  assert.equal(hypothetical.text.includes('按查询里的'), false)
  const today = runAction(db, 'find', { query: '今天的星图环带' }, budget(), cfg)
  assert.equal(today.ok, true); assert.deepEqual(datesOf(today), ['2026-12-27'])
  assert.equal(today.timeAnchor.fallback, false, '真实当日命中不能走空窗回退')
  const year = runAction(db, 'find', { query: '今年的星图环带' }, budget(), cfg)
  assert.equal(year.ok, true)
  assert.deepEqual(datesOf(year), ['2026-01-02', '2026-06-15', '2026-12-27'])
  assert.equal(year.timeAnchor.fallback, false)
})

test('F-09 parseEntryFilters：since/until 严格校验真实日历日期与类型', () => {
  const bad = [
    'abc', '2026-02-30', '2025-02-29', '2025-13-01', '2025-00-10', '2025-01-00',
    '2025-04-31', '13-01', '00-10', '02-30', '2025-01-01extra', '2025-1',
  ]
  for (const key of ['since', 'until']) {
    for (const value of bad) {
      const parsed = parseEntryFilters({ [key]: value }, TZ)
      assert.equal(parsed.ok, false, `${key}=${value}`)
      assert.match(parsed.error, new RegExp(key), '错误指明字段')
      assert.match(parsed.error, /日期/, '错误指明日期非法')
    }
  }
  for (const value of [[], {}, true]) {
    assert.equal(parseEntryFilters({ since: value }, TZ).ok, false, `since 不支持类型 ${JSON.stringify(value)}`)
    assert.equal(parseEntryFilters({ until: value }, TZ).ok, false, `until 不支持类型 ${JSON.stringify(value)}`)
  }
  // 空值仍表示不筛；闰年 2 月 29 日合法，02-29 作为月日也按闰年日历接受。
  assert.equal(parseEntryFilters({ since: '  ', until: null }, TZ).ok, true)
  for (const args of [
    { since: '2024-02-29', until: '2025-02-28' },
    { since: '20240229', until: '2025-1-2' },
    { since: '02-29', until: '12-31' },
  ]) assert.equal(parseEntryFilters(args, TZ).ok, true, JSON.stringify(args))
})

test('F-09 list/find/quote/state 四入口一致拒绝非法 since/until，from/to 校验不退化', () => {
  for (const action of ['list', 'find', 'quote', 'state']) {
    const prefix = action === 'find' || action === 'quote' ? { query: '星图环带' } : {}
    for (const bad of [{ since: 'abc' }, { until: '2026-02-30' }, { since: '13-01' }, { until: [] }]) {
      const res = runAction(db, action, { ...prefix, ...bad }, budget(), cfg)
      assert.equal(res.ok, false, `${action} ${JSON.stringify(bad)}`)
      assert.match(res.note, /since|until|日期/, `${action} 明确报日期参数错`)
      assert.equal(res.hits === undefined || res.hits === 0 || (Array.isArray(res.hits) && res.hits.length === 0), true)
    }
  }
  const badFrom = runAction(db, 'list', { from: '2026-02-30' }, budget(), cfg)
  assert.equal(badFrom.ok, false); assert.match(badFrom.note, /from/)
  const badTo = runAction(db, 'list', { to: 'abc' }, budget(), cfg)
  assert.equal(badTo.ok, false); assert.match(badTo.note, /to/)
})

test('F-09 MM-DD 跨年语义仍在：12-30~01-02 收录年末与年初，list/find 同口径', () => {
  const list = runAction(db, 'list', { since: '12-30', until: '01-02', limit: 50 }, budget(), cfg)
  assert.equal(list.ok, true)
  assert.deepEqual(textDates(list), ['2025-12-31', '2026-01-02'])
  const find = runAction(db, 'find', { query: '星图环带', since: '12-30', until: '01-02' }, budget(), cfg)
  assert.equal(find.ok, true)
  assert.deepEqual(datesOf(find), ['2025-12-31', '2026-01-02'])
  // 合法的 since/until 仍可与 from/to 取交集。
  const both = runAction(db, 'list', { since: '2026-01-01', until: '2026-12-31', from: cst(2026, 6, 1, 0), to: cst(2026, 6, 30, 23, 59, 59) }, budget(), cfg)
  assert.equal(both.ok, true); assert.deepEqual(textDates(both), ['2026-06-15'])
})
