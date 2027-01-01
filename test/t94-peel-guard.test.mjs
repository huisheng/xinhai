/**
 * t94-peel-guard.test.mjs —— T-94 判据收窄三条护栏：
 *   ① 信封只认开头窗口（正文中段引述不算这一轮的信封）；
 *   ② 尾行 / 收尾指令按行首认，真话里提到 growth_commit / 已完成 不切正文；
 *   ③ 补齐上游 1.4.2 的几条包装说明行（热闹统计 / 延迟说明 / 外部群里跟你说的）。
 */

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { unwrapBridge } from '../lib/store/hinge/process/text.js'

test('T-94 信封只认开头窗口：长真话里引述抬头与说话人，整段保留', () => {
  const filler = '夜里那盏灯一直亮着，我把手写本翻到最后一页，又合上。'.repeat(30)
  assert.ok(filler.length > 600)
  const text = [
    filler,
    '他接着说了一句：',
    '## 群里有人跟你说话',
    '_ 示例群友甲在群里说：',
    '今晚别等了，我先睡。',
    '这句在正文里，用 growth_commit 记也记不住。',
  ].join('\n')
  const out = unwrapBridge(text)
  assert.ok(out.body.includes('夜里那盏灯一直亮着'), '前半段不能丢')
  assert.ok(out.body.includes('今晚别等了'), '中段引述要留着')
  assert.ok(out.body.includes('用 growth_commit 记也记不住'), '后半段不能丢')
  assert.equal(out.speaker, '', '中段引述的说话人不算这一轮的说话人')
})

test('T-94 尾行按行首认：真话里提到 growth_commit / 已完成 不被切，行首指令照切', () => {
  const text = [
    '## 这次',
    '## 群里有人跟你说话',
    '示例群友甲在群里说：',
    '这条要是不记 growth_commit，就等于白写了，我已完成的部分你也别动。',
    '回一句给群里。',
    '只写你自己说的话。',
  ].join('\n')
  const out = unwrapBridge(text)
  assert.equal(out.speaker, '示例群友甲')
  assert.ok(out.body.includes('就等于白写了'), '行中的 growth_commit 不切正文')
  assert.ok(out.body.includes('我已完成的部分'), '行中的「已完成」不切正文')
  assert.ok(!/回一句给群里|只写你自己说的话/.test(out.body), '行首的尾行照切')
})

test('T-94 回不回你自己判断：行首收尾指令算尾行', () => {
  const text = [
    '## 这次',
    '## 他在群里跟你说话',
    '他说：',
    '你们先聊，我在。',
    '回不回你自己判断。',
    '这句在收尾之后，不该留下。',
  ].join('\n')
  const out = unwrapBridge(text)
  assert.ok(out.body.includes('你们先聊，我在'))
  assert.ok(!out.body.includes('这句在收尾之后'), '行首的「回不回你自己判断」之后整段丢弃')
})

test('T-94 补齐的包装说明行整段剥，原话不动', () => {
  const text = [
    '## 这次',
    '## 群里有人跟你说话',
    '（群里最近 5 分钟有 12 条消息，挺热闹。）',
    '（这条是 3 分钟前说的。）',
    '（这 4 条是从 10 分钟前到刚才陆续说的。）',
    '（这是在外部群里跟你说的，不是私下找你。）',
    '示例群友甲在群里说：',
    '明天几点集合',
    '回一句给群里。',
  ].join('\n')
  const out = unwrapBridge(text)
  assert.equal(out.speaker, '示例群友甲')
  assert.equal(out.body, '明天几点集合')
})
