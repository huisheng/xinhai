/**
 * T-542 引语前缀缺口回归。
 *
 * 引语壳「你（主人）说的：」包在系统材料前时，仍要按 SYSTEM_HEARD 判注入；
 * 普通「你说：」句子、无前缀老行为、系统材料前后的真原话都不受影响。
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { parseSession } from '../lib/store/hinge/process/parse.js'
import { looksLikeSystemHeard } from '../lib/store/hinge/process/text.js'

const TS = 1766000000000
const line = (obj) => JSON.stringify(obj)
const SYSTEM_BLOCK = '<memory-context source="auto-recall" file="ctx.md">\n这一段是系统材料\n</memory-context>'
const SYSTEM_BLOCK_WITH_PREFIX = `你（主人）说的：${SYSTEM_BLOCK}`

function parse(messages, id = 'session-t542-1111-2222-3333-444444444444') {
  const out = [
    line({ type: 'session', id, createdAt: TS, cwd: 'C:/fish/home', agentPreset: 'standard', data: {} }),
    line({ type: 'turn/start', seq: 2, time: TS, data: { turn: 1 } }),
  ]
  let seq = 3
  for (const m of messages) {
    if (m.role === 'user') {
      out.push(line({
        type: 'user/message', seq: seq++, time: TS + 1000,
        data: {
          source: { kind: 'user', ...(m.scene ? { scene: m.scene } : {}) },
          content: [{ type: 'text', text: m.text }],
        },
      }))
    } else {
      out.push(line({
        type: 'assistant/message', seq: seq++, time: TS + 2000,
        data: { turn: 1, message: { content: [{ type: 'text', text: m.text }] } },
      }))
    }
  }
  return parseSession(out.join('\n'), { id })
}

const inbounds = (parsed) => parsed.frames.flatMap((f) => f.entries).filter((e) => e.role === 'inbound')

test('T-542 带引语前缀的系统材料仍判 system：不入正文，也不落 heard', () => {
  const parsed = parse([
    { role: 'user', text: SYSTEM_BLOCK_WITH_PREFIX, scene: 'group' },
    { role: 'assistant', text: '在。' },
  ])
  assert.equal(inbounds(parsed).length, 0)
  assert.equal(parsed.frames.flatMap((f) => f.entries).filter((e) => e.identity === 'heard').length, 0)
  assert.equal(parsed.stats.injections, 1)
  const injected = parsed.frames.flatMap((f) => f.injections ?? [])
  assert.equal(injected.filter((x) => x.shell === 'system').length, 1)
})

test('T-542 带引语前缀的系统材料前后：真原话照常入正文', () => {
  const parsed = parse([
    { role: 'user', text: '系统材料前一句' },
    { role: 'user', text: SYSTEM_BLOCK_WITH_PREFIX },
    { role: 'user', text: '系统材料后一句' },
  ])
  assert.deepEqual(inbounds(parsed).map((e) => e.text), ['系统材料前一句', '系统材料后一句'])
  assert.ok(inbounds(parsed).every((e) => e.identity === 'owner'))
})

test('T-542 无前缀的系统材料仍走 SYSTEM_HEARD 老路', () => {
  assert.equal(looksLikeSystemHeard(SYSTEM_BLOCK), true)
  const parsed = parse([
    { role: 'user', text: SYSTEM_BLOCK },
    { role: 'user', text: '真的原话' },
  ])
  assert.deepEqual(inbounds(parsed).map((e) => e.text), ['真的原话'])
  assert.equal(parsed.stats.injections, 1)
})

test('T-542 普通带「你说：」/「你（主人）说的：」的日常句子不被误剥', () => {
  assert.equal(looksLikeSystemHeard('你说：今天下午三点开会。'), false)
  assert.equal(looksLikeSystemHeard('你说的：今天下午三点开会。'), false)
  assert.equal(looksLikeSystemHeard('你（主人）说的：今天下午三点开会。'), false)
  const texts = ['你说：今天下午三点开会。', '你（主人）说的：今天下午三点开会。']
  const parsed = parse(texts.map((text) => ({ role: 'user', text })))
  assert.deepEqual(inbounds(parsed).map((e) => e.text), texts)
  assert.ok(inbounds(parsed).every((e) => e.identity === 'owner'))
})

test('T-542 引语前缀只认固定字面：半角冒号 / 前缀后换行仍认', () => {
  assert.equal(looksLikeSystemHeard('你（主人）说的:<memory-context source="x" file="y">\n内容\n</memory-context>'), true)
  assert.equal(looksLikeSystemHeard('你（主人）说的：\nBrowser time zone for this request: Asia/Shanghai'), true)
  assert.equal(looksLikeSystemHeard('你（主人）说的：<b>加粗</b>'), false)
})
