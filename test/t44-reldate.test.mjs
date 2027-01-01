import '../support/hub-store.mjs'
/**
 * T-44 日期注记 reldate 整套：12 类识别、21 类具名守卫、诊断返回、
 * 窗口注记、stripRelDates、幂等/纯函数/代理对/上限/性能。
 */

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { performance } from 'node:perf_hooks'
import {
  RELDATE_VERSION,
  RELDATE_LEGEND,
  RELDATE_CLASSES,
  RELDATE_SKIP_KEYS,
  stripRelDates,
  annotateRelativeDates,
  annotateRelativeDatesDetailed,
  annotateRelativeDatesWindow,
} from '../lib/hub/text/reldate.js'

const BASE = '2026-12-18' // 周五

function detailed(text, baseDate = BASE, options = { maxNotes: 64 }) {
  const d = annotateRelativeDatesDetailed(text, baseDate, options)
  for (const key of Object.keys(d.skipped)) {
    assert.ok(RELDATE_SKIP_KEYS.includes(key), '出现了未登记的守卫键：' + key)
    assert.ok(d.skipped[key] > 0, '守卫计数应为正：' + key)
  }
  return d
}

function expectSkipped(text, key, baseDate = BASE, options = { maxNotes: 64 }) {
  const d = detailed(text, baseDate, options)
  assert.equal(d.text, text, '应原样返回：' + text)
  assert.equal(d.hits.length, 0, '不应有注记：' + text)
  assert.ok((d.skipped[key] ?? 0) >= 1, '应命中守卫 ' + key + '，实际 ' + JSON.stringify(d.skipped) + '，文本：' + text)
  return d
}

// ── 常量 / 导出面 ─────────────────────────────────────────

test('T-44 常量：12 类、21 类守卫、版本和图例', () => {
  assert.equal(RELDATE_VERSION, 't44-1')
  assert.equal(RELDATE_CLASSES.length, 12)
  assert.equal(new Set(RELDATE_CLASSES).size, 12)
  assert.ok(Object.isFrozen(RELDATE_CLASSES))
  assert.deepEqual([...RELDATE_CLASSES], [
    'day', 'weekDay', 'weekend', 'week', 'month', 'monthEdge', 'monthDay',
    'relMonthDay', 'year', 'yearEdge', 'yearMonth', 'nDays',
  ])
  assert.equal(RELDATE_SKIP_KEYS.length, 21)
  assert.equal(new Set(RELDATE_SKIP_KEYS).size, 21)
  assert.ok(Object.isFrozen(RELDATE_SKIP_KEYS))
  for (const key of ['no-anchor', 'meta', 'quoted', 'reported', 'hypothetical', 'habit',
    'idiom', 'narrative', 'boundary', 'duplicate', 'already', 'explicit-date', 'approx',
    'invalid-date', 'too-far', 'bad-number', 'bare-late', 'bare-early', 'night', 'cap', 'cut']) {
    assert.ok(RELDATE_SKIP_KEYS.includes(key), '缺少守卫键：' + key)
  }
  assert.ok(RELDATE_LEGEND.includes('带「=」的括号'))
  assert.ok(RELDATE_LEGEND.includes('不是原话'))
})

test('12 类各至少一例：返回的 cls/value/note/hits 下标正确', () => {
  const table = [
    ['昨天', 'day', '2026-12-17', '（=2026-12-17）'],
    ['下周三', 'weekDay', '2026-12-23', '（=2026-12-23）'],
    ['这周末', 'weekend', '2026-12-19~2026-12-20', '（=2026-12-19~2026-12-20）'],
    ['下周', 'week', '2026-12-21~2026-12-27', '（=2026-12-21~2026-12-27）'],
    ['下个月', 'month', '2027-01', '（=2027-01）'],
    ['下个月初', 'monthEdge', '2027-01', '（=2027-01 月初）'],
    ['1月5日', 'monthDay', '2027-01-05', '（=2027-01-05）'],
    ['下个月5号', 'relMonthDay', '2027-01-05', '（=2027-01-05）'],
    ['明年', 'year', '2027', '（=2027）'],
    ['明年年底', 'yearEdge', '2027', '（=2027 年底）'],
    ['去年12月', 'yearMonth', '2025-12', '（=2025-12）'],
    ['3天后', 'nDays', '2026-12-21', '（=2026-12-21）'],
  ]
  assert.deepEqual(table.map((row) => row[1]).sort(), [...RELDATE_CLASSES].sort())
  for (const [src, cls, value, note] of table) {
    const d = detailed(src)
    assert.equal(d.hits.length, 1, src)
    const h = d.hits[0]
    assert.equal(h.cls, cls, src)
    assert.equal(h.value, value, src)
    assert.equal(h.note, note, src)
    assert.equal(h.start, 0, src)
    assert.equal(h.end, src.length, src)
    assert.equal(d.text, src + note, src)
    assert.deepEqual(d.skipped, {}, src)
  }
  assert.equal(detailed('下个月初').hits[0].edge, '月初')
  assert.equal(detailed('明年年底').hits[0].edge, '年底')
})

// ── 12 类逐类 ────────────────────────────────────────────

test('天：昨天/昨晚/明早等别名、大前天不被前天切', () => {
  const table = [
    ['大前天', '2026-12-15'], ['前天', '2026-12-16'], ['昨天', '2026-12-17'],
    ['昨日', '2026-12-17'], ['昨晚', '2026-12-17'], ['昨夜', '2026-12-17'],
    ['昨儿', '2026-12-17'], ['明天', '2026-12-19'], ['明日', '2026-12-19'],
    ['明早', '2026-12-19'], ['明晚', '2026-12-19'], ['明晨', '2026-12-19'],
    ['明儿', '2026-12-19'], ['后天', '2026-12-20'], ['大后天', '2026-12-21'],
  ]
  for (const [src, value] of table) {
    const d = detailed(src)
    assert.equal(d.hits.length, 1, src)
    assert.equal(d.hits[0].cls, 'day', src)
    assert.equal(d.hits[0].value, value, src)
    assert.equal(d.text, src + '（=' + value + '）', src)
  }
  for (const src of ['今天', '今日', '今晚']) {
    const d = detailed(src)
    assert.equal(d.hits.length, 0, src)
    assert.equal(d.text, src)
  }
})

test('周几：ISO 周一为一周起点，上/下/上上/下下与周日', () => {
  const table = [
    ['上周三', '2026-12-09'], ['这周三', '2026-12-16'], ['下周三', '2026-12-23'],
    ['本周一', '2026-12-14'], ['下周一', '2026-12-21'], ['上周日', '2026-12-13'],
    ['这周日', '2026-12-20'], ['下下周三', '2026-12-30'], ['上上周三', '2026-12-02'],
  ]
  for (const [src, value] of table) {
    const d = detailed(src)
    assert.equal(d.hits.length, 1, src)
    assert.equal(d.hits[0].cls, 'weekDay', src)
    assert.equal(d.hits[0].value, value, src)
    assert.equal(d.text, src + '（=' + value + '）', src)
  }
  // 连续列多个周几时，前面的周词不应该被当成“明确公历日期”而把后面的吞掉
  const list = detailed('上周三、这周三、下周三')
  assert.equal(list.hits.length, 3)
  assert.equal(list.text, '上周三（=2026-12-09）、这周三（=2026-12-16）、下周三（=2026-12-23）')
})

test('周几：周日为基准时，本周一仍指刚过去的周一', () => {
  const sunday = '2026-12-20'
  assert.equal(detailed('这周一', sunday).text, '这周一（=2026-12-14）')
  assert.equal(detailed('下周一', sunday).text, '下周一（=2026-12-21）')
  assert.equal(detailed('上周日', sunday).text, '上周日（=2026-12-13）')
  assert.equal(detailed('这周日', sunday).text, '这周日（=2026-12-20）')
})

test('周末：这/下/上周末 → 周六~周日区间', () => {
  const table = [
    ['这周末', '2026-12-19~2026-12-20'],
    ['下周末', '2026-12-26~2026-12-27'],
    ['上周末', '2026-12-12~2026-12-13'],
  ]
  for (const [src, value] of table) {
    const d = detailed(src)
    assert.equal(d.hits.length, 1, src)
    assert.equal(d.hits[0].cls, 'weekend', src)
    assert.equal(d.hits[0].value, value, src)
    assert.equal(d.text, src + '（=' + value + '）', src)
  }
})

test('周：上周/这周/下周/本星期/上礼拜 → 周一到周日区间', () => {
  const table = [
    ['上周', '2026-12-07~2026-12-13'], ['这周', '2026-12-14~2026-12-20'],
    ['下周', '2026-12-21~2026-12-27'], ['本星期', '2026-12-14~2026-12-20'],
    ['下星期', '2026-12-21~2026-12-27'], ['上礼拜', '2026-12-07~2026-12-13'],
    ['下下周', '2026-12-28~2027-01-03'],
  ]
  for (const [src, value] of table) {
    const d = detailed(src)
    assert.equal(d.hits.length, 1, src)
    assert.equal(d.hits[0].cls, 'week', src)
    assert.equal(d.hits[0].value, value, src)
    assert.equal(d.text, src + '（=' + value + '）', src)
  }
  // 裸周几仍是分不清哪一周，不注
  assert.equal(detailed('周日休息').hits.length, 0)
  assert.equal(detailed('周三有事').hits.length, 0)
})

test('月：上个月/这个月/下个月/上月/下月/本月 → YYYY-MM', () => {
  const table = [
    ['上个月', '2026-11'], ['这个月', '2026-12'], ['下个月', '2027-01'],
    ['上月', '2026-11'], ['下月', '2027-01'], ['本月', '2026-12'],
  ]
  for (const [src, value] of table) {
    const d = detailed(src)
    assert.equal(d.hits.length, 1, src)
    assert.equal(d.hits[0].cls, 'month', src)
    assert.equal(d.hits[0].value, value, src)
    assert.equal(d.text, src + '（=' + value + '）', src)
  }
})

test('月初/月末：带前缀固定月，裸说法按当日远近判断', () => {
  const table = [
    ['上个月初', '2026-11 月初'], ['这个月底', '2026-12 月底'], ['下个月初', '2027-01 月初'],
    ['本月末', '2026-12 月底'], ['下个月末', '2027-01 月底'],
    ['月初', '2026-12 月初'], ['月底', '2026-12 月底'],
  ]
  for (const [src, display] of table) {
    const d = detailed(src)
    assert.equal(d.hits.length, 1, src)
    assert.equal(d.hits[0].cls, 'monthEdge', src)
    assert.equal(d.hits[0].note, '（=' + display + '）', src)
    assert.equal(d.hits[0].value, display.slice(0, 7), src)
    assert.equal(d.hits[0].edge, display.endsWith('初') ? '月初' : '月底', src)
    assert.equal(d.text, src + '（=' + display + '）', src)
  }
})

test('月日：数字/中文、日/号、最近年份与闰日', () => {
  const table = [
    ['12月25日', '2026-12-25'], ['12月25号', '2026-12-25'], ['1月5日', '2027-01-05'],
    ['12月20日', '2026-12-20'], ['6月1日', '2027-06-01'], ['十二月二十五日', '2026-12-25'],
  ]
  for (const [src, value] of table) {
    const d = detailed(src)
    assert.equal(d.hits.length, 1, src)
    assert.equal(d.hits[0].cls, 'monthDay', src)
    assert.equal(d.hits[0].value, value, src)
    assert.equal(d.text, src + '（=' + value + '）', src)
  }
  assert.equal(detailed('2月29日', '2023-12-18').text, '2月29日（=2024-02-29）')
})

test('R4-27 月日：世纪非闰年的 2 月 29 日放宽候选年份，不静默 skip', () => {
  const cases = [
    ['2099-01-01', '2096-02-29'],
    ['2099-12-31', '2096-02-29'],
    ['2100-02-28', '2096-02-29'],
    ['2100-03-01', '2104-02-29'],
    ['2101-01-01', '2104-02-29'],
  ]
  for (const [base, want] of cases) {
    const d = detailed('2月29日', base)
    assert.equal(d.hits.length, 1, base)
    assert.equal(d.hits[0].cls, 'monthDay', base)
    assert.equal(d.hits[0].value, want, base)
    assert.equal(d.text, '2月29日（=' + want + '）', base)
    assert.deepEqual(d.skipped, {}, base)
  }
  // 2100 非闰年不出现；放宽只救确实存在合法年份的日，2 月 30 日等
  // 永远不合法的仍按 invalid-date 跳过（日期政策不变）。
  expectSkipped('2月30日', 'invalid-date', '2099-01-01')
  expectSkipped('13月1日', 'invalid-date', '2099-01-01')
})

test('相对月日：下个月5号 / 上个月3号 / 这个月20号 / 月末', () => {
  const table = [
    ['下个月5号', '2027-01-05'], ['上个月3号', '2026-11-03'], ['这个月20号', '2026-12-20'],
    ['下月5日', '2027-01-05'], ['下个月31号', '2027-01-31'],
  ]
  for (const [src, value] of table) {
    const d = detailed(src)
    assert.equal(d.hits.length, 1, src)
    assert.equal(d.hits[0].cls, 'relMonthDay', src)
    assert.equal(d.hits[0].value, value, src)
    assert.equal(d.text, src + '（=' + value + '）', src)
  }
})

test('年：去年/明年/前年/后年/大前年/大后年', () => {
  const table = [
    ['去年', '2025'], ['明年', '2027'], ['前年', '2024'], ['后年', '2028'],
    ['大前年', '2023'], ['大后年', '2029'],
  ]
  for (const [src, value] of table) {
    const d = detailed(src)
    assert.equal(d.hits.length, 1, src)
    assert.equal(d.hits[0].cls, 'year', src)
    assert.equal(d.hits[0].value, value, src)
    assert.equal(d.text, src + '（=' + value + '）', src)
  }
  assert.equal(detailed('今年').hits.length, 0)
})

test('年初/年末：今年底、去年末、明年年初、明年年底', () => {
  const table = [
    ['今年底', '2026 年底'], ['去年末', '2025 年底'],
    ['明年年初', '2027 年初'], ['明年年底', '2027 年底'],
  ]
  for (const [src, display] of table) {
    const d = detailed(src)
    assert.equal(d.hits.length, 1, src)
    assert.equal(d.hits[0].cls, 'yearEdge', src)
    assert.equal(d.hits[0].value, display.slice(0, 4), src)
    assert.equal(d.hits[0].note, '（=' + display + '）', src)
    assert.equal(d.text, src + '（=' + display + '）', src)
  }
})

test('年月 / 年月日 / 年月边：去年12月、明年3月、去年12月5日、去年12月底', () => {
  const table = [
    ['去年12月', '2025-12'], ['明年3月', '2027-03'], ['前年5月', '2024-05'],
    ['明年3月份', '2027-03'], ['去年12月5日', '2025-12-05'],
    ['去年12月5号', '2025-12-05'], ['去年十二月二十五日', '2025-12-25'],
  ]
  for (const [src, value] of table) {
    const d = detailed(src)
    assert.equal(d.hits.length, 1, src)
    assert.equal(d.hits[0].cls, 'yearMonth', src)
    assert.equal(d.hits[0].value, value, src)
    assert.equal(d.text, src + '（=' + value + '）', src)
  }
  assert.equal(detailed('去年12月底').text, '去年12月底（=2025-12 月底）')
  assert.equal(detailed('去年12月初').text, '去年12月初（=2025-12 月初）')
})

test('N 天/周/月/年后与前：阿拉伯/中文数字、以/之后、合法上限', () => {
  const table = [
    ['3天后', '2026-12-21'], ['三天前', '2026-12-15'], ['两天后', '2026-12-20'],
    ['两周后', '2027-01-01'], ['两个星期后', '2027-01-01'], ['两周之前', '2026-12-04'],
    ['三个月后', '2027-03'], ['三个月前', '2026-09'], ['两年后', '2028'],
    ['一年后', '2027'], ['3天以后', '2026-12-21'], ['3天之前', '2026-12-15'],
    ['3天以前', '2026-12-15'], ['10天后', '2026-12-28'], ['十天后', '2026-12-28'],
    ['一百天后', '2027-03-28'], ['24个月后', '2028-12'], ['52周后', '2027-12-17'],
    ['十年后', '2036'], ['366天后', '2027-12-19'],
  ]
  for (const [src, value] of table) {
    const d = detailed(src)
    assert.equal(d.hits.length, 1, src)
    assert.equal(d.hits[0].cls, 'nDays', src)
    assert.equal(d.hits[0].value, value, src)
    assert.equal(d.text, src + '（=' + value + '）', src)
  }
})

test('跨年与闰年：12月31日的下个月/明年/3天后，2月28日的明天/2天后', () => {
  assert.equal(detailed('下个月', '2026-12-31').text, '下个月（=2027-01）')
  assert.equal(detailed('明年', '2026-12-31').text, '明年（=2027）')
  assert.equal(detailed('3天后', '2026-12-31').text, '3天后（=2027-01-03）')
  assert.equal(detailed('明天', '2024-02-28').text, '明天（=2024-02-29）')
  assert.equal(detailed('2天后', '2024-02-28').text, '2天后（=2024-03-01）')
})

// ── 21 类守卫 ─────────────────────────────────────────────

test('守卫 no-anchor：坏基准日/空文本原样返回，逐候选计数', () => {
  for (const bad of ['2026-02-30', '2026-13-01', '2026-2-3', 'not-a-date', '']) {
    const d = annotateRelativeDatesDetailed('昨天 明天', bad)
    assert.equal(d.text, '昨天 明天')
    assert.equal(d.hits.length, 0)
    assert.equal(d.skipped['no-anchor'], 2, bad)
  }
  assert.deepEqual(annotateRelativeDatesDetailed('', BASE), { text: '', hits: [], skipped: {} })
  assert.equal(detailed('昨天', '2024-02-29').text, '昨天（=2024-02-28）')
})

test('守卫 meta：标签/URL/路径/时间戳屏蔽', () => {
  for (const text of [
    '<acp tokens="1">昨天</acp>',
    '<span data-x="昨天">正文</span>',
    'https://example.test/昨天',
    'C:/Users/x/昨天',
    '[09:12 昨天]',
  ]) {
    expectSkipped(text, 'meta')
  }
})

test('守卫 meta：代码块 / 群近况 / 引用行 / 合并转发 / 旧桥习惯句', () => {
  const fence = String.fromCharCode(96).repeat(3)
  const code = fence + 'js\nconst x = "昨天"\n' + fence + '\n明天'
  const dc = detailed(code)
  assert.equal(dc.hits.length, 1)
  assert.equal(dc.hits[0].value, '2026-12-19')
  assert.equal(dc.text, code.replace('明天', '明天（=2026-12-19）'))
  assert.ok(dc.skipped.meta >= 1)

  const group = '<group_recent>\n昨天\n</group_recent>\n明天'
  const dg = detailed(group)
  assert.equal(dg.text, group.replace('明天', '明天（=2026-12-19）'))
  assert.equal(dg.hits.length, 1)
  assert.ok(dg.skipped.meta >= 1)

  const quotedLine = '[引用] 昨天说的\n明天见'
  const dq = detailed(quotedLine)
  assert.equal(dq.text, '[引用] 昨天说的\n明天（=2026-12-19）见')
  assert.equal(dq.hits.length, 1)
  assert.ok(dq.skipped.meta >= 1)

  expectSkipped('[合并转发] 昨天\n明天', 'meta')

  const legacy = '这个群里大家常这么说\n- 昨天\n明天'
  const dl = detailed(legacy)
  assert.equal(dl.text, '这个群里大家常这么说\n- 昨天\n明天（=2026-12-19）')
  assert.equal(dl.hits.length, 1)
  assert.ok(dl.skipped.meta >= 1)
})

test('守卫 quoted：引号/书名号内不注，闭引号后照注，未闭合不注', () => {
  for (const text of [
    '他说“明天见”', '「昨天」', '『下周三』', '《明天》', '‘明天’',
    '他说“明天见', '他说“明天\n昨天”然后今天',
  ]) {
    expectSkipped(text, 'quoted')
  }
  const d = detailed('「明天」不算，昨天算')
  assert.equal(d.text, '「明天」不算，昨天（=2026-12-17）算')
  assert.equal(d.hits.length, 1)
  assert.equal(d.hits[0].value, '2026-12-17')
})

test('守卫 reported：说/听说/据说/告诉，及“说的”不误伤', () => {
  for (const text of [
    '他说下周三开会', '听说明天停水', '据说明年涨价',
    '下周三她说要开会', '告诉妈妈后天回去',
  ]) {
    expectSkipped(text, 'reported')
  }
  assert.equal(detailed('上周三说的').text, '上周三（=2026-12-09）说的')
  assert.equal(detailed('昨天说的那事').text, '昨天（=2026-12-17）说的那事')
})

test('守卫 hypothetical：如果/要是/假如/万一/假设/的话', () => {
  for (const text of [
    '如果明天下雨', '要是下周三下雨', '假如明年涨价', '万一后天没空',
    '假设昨天没来', '明天下雨的话就不去',
  ]) {
    expectSkipped(text, 'hypothetical')
  }
  assert.equal(detailed('明天去').text, '明天（=2026-12-19）去')
})

test('守卫 habit：通常/平时/总是/往往/一般/经常', () => {
  for (const text of [
    '通常下周三开会', '我平时下周三休息', '他总是下周才交',
    '往往下个月涨价', '一般这个月最忙', '她经常昨天才睡',
  ]) {
    expectSkipped(text, 'habit')
  }
})

test('守卫 idiom：明天会更好 / 没有明天 / 为了明天', () => {
  for (const text of ['明天会更好', '没有明天', '为了明天']) {
    expectSkipped(text, 'idiom')
  }
  assert.equal(detailed('美好的明天').hits.length, 0)
})

test('守卫 narrative：后悔/后怕/才知道等短尾，以及 nDays「后来…后」', () => {
  for (const text of [
    '昨天后悔了', '昨天后怕得很', '昨天才知道',
    '后来三天后才明白', '三天后才知道', '结果两天后才到',
  ]) {
    expectSkipped(text, 'narrative')
  }
})

test('守卫 boundary：三天后天下雨/三天后悔了/过了三天后跳过，面试生日手术照注', () => {
  for (const text of ['三天后天下雨', '三天后悔了', '过了三天后']) {
    expectSkipped(text, 'boundary')
  }
  assert.equal(detailed('三天前天气好').text, '三天前（=2026-12-15）天气好')
  assert.equal(detailed('三天后面试').text, '三天后（=2026-12-21）面试')
  assert.equal(detailed('三天后生日').text, '三天后（=2026-12-21）生日')
  assert.equal(detailed('三天后手术').text, '三天后（=2026-12-21）手术')
})

test('守卫 duplicate：同一个词只注第一次，其余记 duplicate', () => {
  const d = detailed('昨天说了一遍，昨天又说一遍')
  assert.equal(d.text, '昨天（=2026-12-17）说了一遍，昨天又说一遍')
  assert.equal(d.hits.length, 1)
  assert.equal(d.skipped.duplicate, 1)
})

test('守卫 already：已有本模块注记不重复叠，计 already 且不占新额度', () => {
  const d = detailed('昨天（=2026-12-17）')
  assert.equal(d.text, '昨天（=2026-12-17）')
  assert.equal(d.hits.length, 0)
  assert.equal(d.skipped.already, 1)
})

test('守卫 explicit-date：已有明确公历日期（前/后）不再叠注', () => {
  expectSkipped('2026年12月18日', 'explicit-date')
  const d = detailed('明天（12月19日）')
  assert.equal(d.hits.length, 1)
  assert.equal(d.hits[0].cls, 'monthDay')
  assert.equal(d.skipped['explicit-date'], 1)
  assert.equal(d.text, '明天（12月19日（=2026-12-19））')
  expectSkipped('明天20号', 'explicit-date')
  const before = detailed('12月19日 明天')
  assert.equal(before.text, '12月19日（=2026-12-19） 明天')
  assert.equal(before.hits.length, 1)
  assert.equal(before.skipped['explicit-date'], 1)
})

test('守卫 approx：大概/大约/左右/前后不注', () => {
  for (const text of ['大概下周三', '大约三天后', '下周三左右', '3天后左右']) {
    expectSkipped(text, 'approx')
  }
})

test('守卫 invalid-date：2月30日/下个月32号/小月31号', () => {
  for (const text of ['2月30日', '下个月32号', '13月1日']) {
    expectSkipped(text, 'invalid-date')
  }
  expectSkipped('下个月30号', 'invalid-date', '2026-01-31')
})

test('守卫 too-far：天/周/月/年超上限', () => {
  for (const text of ['367天后', '53周后', '25个月后', '13年后']) {
    expectSkipped(text, 'too-far')
  }
})

test('守卫 bad-number：0天后/零天后', () => {
  for (const text of ['0天后', '零天后']) {
    expectSkipped(text, 'bad-number')
  }
})

test('守卫 bare-early / bare-late：裸月初/月底靠近边界的歧义', () => {
  expectSkipped('月初', 'bare-early', '2026-12-03')
  expectSkipped('月初', 'bare-early', '2026-12-05')
  expectSkipped('月底', 'bare-late', '2026-12-28')
  expectSkipped('月底', 'bare-late', '2026-12-26')
  assert.equal(detailed('月初', '2026-12-06').text, '月初（=2026-12 月初）')
  assert.equal(detailed('月底', '2026-12-25').text, '月底（=2026-12 月底）')
  // 带“这个月”前缀就确定了月份，不受裸说法边界影响
  assert.equal(detailed('这个月初', '2026-12-03').text, '这个月初（=2026-12 月初）')
  assert.equal(detailed('这个月底', '2026-12-28').text, '这个月底（=2026-12 月底）')
})

test('守卫 night：只有显式给 hour/time 才启用；默认不启用', () => {
  assert.equal(annotateRelativeDates('昨天', BASE), '昨天（=2026-12-17）')
  assert.equal(annotateRelativeDates('昨天', BASE, { hour: 22 }), '昨天（=2026-12-17）')
  assert.equal(annotateRelativeDates('昨天', BASE, { hour: 5 }), '昨天（=2026-12-17）')
  assert.equal(annotateRelativeDates('昨天', BASE, { time: '05:00' }), '昨天（=2026-12-17）')
  expectSkipped('昨天', 'night', BASE, { maxNotes: 64, hour: 2 })
  expectSkipped('明天', 'night', BASE, { maxNotes: 64, hour: 4 })
  expectSkipped('昨天', 'night', BASE, { maxNotes: 64, time: '02:30' })
  expectSkipped('昨天', 'night', BASE, { maxNotes: 64, hour: 5, nightEndHour: 6 })
})

test('守卫 night：周一、月初、元旦的歧义特例', () => {
  // 周一：所有周一类说法（这周三/下周三/这周末/下周）在凌晨都按歧义跳过
  for (const text of ['这周三', '下周三', '这周末', '下周']) {
    expectSkipped(text, 'night', '2026-12-21', { maxNotes: 64, hour: 3 })
  }
  // 非周一（周五）：下周三仍是确定的
  assert.equal(detailed('下周三', BASE, { maxNotes: 64, hour: 2 }).text, '下周三（=2026-12-23）')
  // 月首：这个月/下个月/上个月/月初 的“月初”歧义
  for (const text of ['这个月', '下个月', '上个月']) {
    expectSkipped(text, 'night', '2026-12-01', { maxNotes: 64, hour: 3 })
  }
  // 元旦：去年/明年/去年底 的“年初”歧义；1月2日就不歧义了
  for (const text of ['去年', '明年', '去年底']) {
    expectSkipped(text, 'night', '2026-01-01', { maxNotes: 64, hour: 3 })
  }
  assert.equal(detailed('去年', '2026-01-02', { maxNotes: 64, hour: 3 }).text, '去年（=2025）')
  // 非月初/非元旦的日子类不因 night 规则被误伤
  assert.equal(detailed('下个月', '2026-12-21', { maxNotes: 64, hour: 3 }).text, '下个月（=2027-01）')
  assert.equal(detailed('去年', '2026-12-21', { maxNotes: 64, hour: 3 }).text, '去年（=2025）')
})

test('守卫 cap：默认 3 处，maxNotes 可到 64，超过 64 仍止于 64，坏值按 0', () => {
  const many = Array.from({ length: 70 }, (_, i) => String(i + 1) + '天后').join('，')
  const def = annotateRelativeDatesDetailed(many, BASE)
  assert.equal(def.hits.length, 3)
  assert.equal(def.skipped.cap, 67)
  const d0 = detailed(many, BASE, { maxNotes: 0 })
  assert.equal(d0.hits.length, 0)
  assert.equal(d0.skipped.cap, 70)
  assert.equal(d0.text, many)
  const d1 = detailed(many, BASE, { maxNotes: 1 })
  assert.equal(d1.hits.length, 1)
  assert.equal(d1.skipped.cap, 69)
  const d64 = detailed(many, BASE, { maxNotes: 64 })
  assert.equal(d64.hits.length, 64)
  assert.equal(d64.skipped.cap, 6)
  assert.equal((d64.text.match(/（=/g) || []).length, 64)
  const d1000 = detailed(many, BASE, { maxNotes: 1000 })
  assert.equal(d1000.hits.length, 64)
  assert.equal(d1000.skipped.cap, 6)
  const dneg = detailed(many, BASE, { maxNotes: -1 })
  assert.equal(dneg.hits.length, 0)
  assert.equal(dneg.skipped.cap, 70)
  const dnan = detailed(many, BASE, { maxNotes: NaN })
  assert.equal(dnan.hits.length, 0)
  assert.equal(dnan.skipped.cap, 70)
})

test('守卫 cut + 窗口注记：只标完全落在窗口内的候选，跨边记 cut', () => {
  const src = '开头昨天，中间明天，结尾后天。'
  const w1 = annotateRelativeDatesWindow(src, 0, 9, BASE)
  assert.equal(w1.text, '开头昨天（=2026-12-17），中间明天（=2026-12-19）')
  assert.deepEqual(w1.hits.map((h) => [h.start, h.end]), [[2, 4], [7, 9]])
  const w2 = annotateRelativeDatesWindow(src, 3, 15, BASE)
  assert.equal(w2.text, '天，中间明天（=2026-12-19），结尾后天（=2026-12-20）。')
  assert.deepEqual(w2.hits.map((h) => h.start), [7, 12])
  assert.equal(w2.skipped.cut, 1)
  const w3 = annotateRelativeDatesWindow(src, 0, src.length, BASE)
  assert.equal(w3.text, detailed(src).text)
  assert.equal(w3.hits.length, 3)
  // 引号在整段上判：窗口即使只覆盖引号内的字，也不注
  const q = annotateRelativeDatesWindow('“明天”见', 1, 3, BASE)
  assert.equal(q.text, '明天')
  assert.equal(q.hits.length, 0)
  assert.equal(q.skipped.quoted, 1)
})

// ── 不变量 ─────────────────────────────────────────────────

test('纯函数：同输入同字节；源码不读 Date.now / new Date / Intl', () => {
  const text = '上周三去，这周三回，下周三再走。'
  assert.deepEqual(detailed(text), detailed(text))
  const src = readFileSync(new URL('../lib/hub/text/reldate.js', import.meta.url), 'utf8')
  assert.doesNotMatch(src, /\bnew Date\s*\(/)
  assert.doesNotMatch(src, /\bDate\.now\s*\(/)
  assert.doesNotMatch(src, /\bIntl\./)
})

test('幂等：annotate 两次不叠括号；Detailed 二次把已有注记记入 already', () => {
  const text = '上周三去，这周三回，下周三再走，上个月太忙，12月25日见面，3天后出发，明天见。'
  const once = annotateRelativeDates(text, BASE, { maxNotes: 64 })
  assert.equal((once.match(/（=/g) || []).length, 7)
  const twice = annotateRelativeDates(once, BASE, { maxNotes: 64 })
  assert.equal(twice, once)
  const d2 = detailed(once)
  assert.equal(d2.text, once)
  assert.equal(d2.hits.length, 0)
  assert.ok(d2.skipped.already >= 1)
  // maxNotes 较小的幂等也一样
  const one = annotateRelativeDates(text, BASE, { maxNotes: 1 })
  assert.equal(annotateRelativeDates(one, BASE, { maxNotes: 1 }), one)
})

test('stripRelDates：注记可剥回原文；不碰非本模块写法', () => {
  const text = '上周三去，这周三回，下周三再走，上个月太忙，12月25日见面，3天后出发，明天见。'
  const out = annotateRelativeDates(text, BASE, { maxNotes: 64 })
  assert.notEqual(out, text)
  assert.equal(stripRelDates(out), text)
  assert.equal(stripRelDates(text), text)
  assert.equal(stripRelDates('（=未知）'), '（=未知）')
  assert.equal(stripRelDates('昨天（=abc）'), '昨天（=abc）')
  assert.equal(stripRelDates(''), '')
  assert.equal(stripRelDates(null), '')
})

test('UTF-16 代理对：注记只插在匹配末尾，不切 emoji', () => {
  const text = '😀昨天🎉明天'
  const d = detailed(text)
  assert.equal(d.hits.length, 2)
  assert.deepEqual(d.hits.map((h) => [h.start, h.end]), [[2, 4], [6, 8]])
  assert.equal(d.text, '😀昨天（=2026-12-17）🎉明天（=2026-12-19）')
  assert.equal(stripRelDates(d.text), text)
  assert.ok(!d.text.includes('\uFFFD'))
})

test('性能：4.6 万字长文本快速完成（不出现回溯爆炸）', () => {
  const long = '这是一段很长的话，'.repeat(5000) + '昨天' + '。'.repeat(1000)
  assert.ok(long.length > 40000)
  const t0 = performance.now()
  const d = annotateRelativeDatesDetailed(long, BASE, { maxNotes: 64 })
  const ms = performance.now() - t0
  assert.equal(d.hits.length, 1)
  assert.equal(d.text, long.replace('昨天', '昨天（=2026-12-17）'))
  assert.ok(ms < 2000, '长文本处理耗时过长：' + ms.toFixed(1) + 'ms')
})
