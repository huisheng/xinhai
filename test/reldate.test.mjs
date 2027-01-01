import '../support/hub-store.mjs'
/**
 * 相对日期内联注记（T-118 ③）：按条目自身日期把「昨天 / 下周三」补成（=YYYY-MM-DD）。
 * 只染色出口文本；假设句、引号内、过去叙述一律不注。
 */

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { annotateRelativeDates } from '../lib/hub/text/reldate.js'

const BASE = '2026-12-18' // 周五

test('固定说法：昨天 / 前天 / 明天 / 后天 / 大后天', () => {
  assert.match(annotateRelativeDates('昨天说的那事', BASE), /昨天（=2026-12-17）/)
  assert.match(annotateRelativeDates('前天晚上', BASE), /前天（=2026-12-16）/)
  assert.match(annotateRelativeDates('明日再议', BASE), /明日（=2026-12-19）/)
  assert.match(annotateRelativeDates('明天再说', BASE), /明天（=2026-12-19）/)
  assert.match(annotateRelativeDates('后天见', BASE), /后天（=2026-12-20）/)
  assert.match(annotateRelativeDates('大后天出发', BASE), /大后天（=2026-12-21）/)
  assert.match(annotateRelativeDates('大前天的事', BASE), /大前天（=2026-12-15）/)
})

test('「今天 / 今日」不注：行首本来就有该条日期，注了是重复', () => {
  assert.equal(annotateRelativeDates('今天很累', BASE), '今天很累')
  assert.equal(annotateRelativeDates('今日收工', BASE), '今日收工')
})

test('「大前天」不被「前天」抢先切开', () => {
  const out = annotateRelativeDates('大前天', BASE)
  assert.equal(out, '大前天（=2026-12-15）')
})

test('周说法：下周三 / 上周三 / 这周三', () => {
  // 基准 2026-12-18 是周五，本周三 = 12-16，下周三 = 12-23，上周三 = 12-09
  assert.match(annotateRelativeDates('下周三去', BASE), /下周三（=2026-12-23）/)
  assert.match(annotateRelativeDates('上周三说的', BASE), /上周三（=2026-12-09）/)
  assert.match(annotateRelativeDates('这周三', BASE), /这周三（=2026-12-16）/)
})

test('不带「上/下/这/本」的裸周说法不注（分不清是本周还是下周）', () => {
  assert.equal(annotateRelativeDates('星期日休息', BASE), '星期日休息')
  assert.equal(annotateRelativeDates('周三有事', BASE), '周三有事')
})

test('假设句不注', () => {
  assert.equal(annotateRelativeDates('如果明天有空', BASE), '如果明天有空')
  assert.equal(annotateRelativeDates('要是下周三下雨', BASE), '要是下周三下雨')
})

test('引号里的话不注', () => {
  assert.equal(annotateRelativeDates('她说「明天见」', BASE), '她说「明天见」')
  assert.equal(annotateRelativeDates('写着“昨天来过”', BASE), '写着“昨天来过”')
})

test('过去叙述不注', () => {
  assert.equal(annotateRelativeDates('昨天后悔了', BASE), '昨天后悔了')
})

test('已经注过的不重复叠，最多注三处', () => {
  assert.equal(annotateRelativeDates('昨天（=2026-12-17）', BASE), '昨天（=2026-12-17）')
  const many = annotateRelativeDates('今天 昨天 明天 后天', BASE)
  assert.equal((many.match(/（=/g) ?? []).length, 3)
})

test('日期不合法或空文本原样返回', () => {
  assert.equal(annotateRelativeDates('昨天', '不是日期'), '昨天')
  assert.equal(annotateRelativeDates('', BASE), '')
  assert.equal(annotateRelativeDates('昨天', BASE, { maxNotes: 0 }), '昨天')
})

test('没有相对说法时一个字符都不动', () => {
  const src = '今天没写相对日期，只是一段普通的话。'
  assert.equal(annotateRelativeDates(src, BASE, { maxNotes: 0 }), src)
})

test('同一个周说法只注第一次，重复出现不再叠括号', () => {
  const out = annotateRelativeDates('上周三说了A，上周三又提B，上周三还补了C', BASE)
  assert.equal((out.match(/（=/g) ?? []).length, 1)
})
