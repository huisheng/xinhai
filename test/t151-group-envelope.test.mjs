import '../support/hub-store.mjs'
/**
 * t151-group-envelope.test.mjs —— T-151：群信封按条收紧（不再「见一条群信封就整屋升 group」）。
 *
 * 验收回归（lead 2026-12-20 口径）：
 *   1) 私聊里引述「群里有人说」/ 贴回群抬头文本，不得把会话变成 group；
 *   2) 同会话里真群信封（桥自带抬头、在消息开头）只让**那一条**是 heard + 群渠道 + 审计 tag，
 *      其余条按来源定身份；单人回放坨不升整场（aaaa1111 / bbbb2222 修后回 private）；
 *   3) 真群房（标题 / 映射 / 旧前缀）仍整场 group；群信封再多、说话人再多也只标那一条（整屋不升群），
 *      书房这类混合场整场仍按来源 private，其中群信封条 heard + 群渠道，主人 plain 仍 owner + 私聊渠道。
 */

import { test, before, after } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { openDb } from '../lib/store/raw/db/db.js'
import { parseSession } from '../lib/store/hinge/process/parse.js'
import { ingestSession } from '../lib/store/hinge/index.js'
import { looksLikeGroupEnvelope, unwrapBridge } from '../lib/store/hinge/process/text.js'
import { audienceOf } from '../lib/hub/audience.js'
import { SIDE } from '../lib/hub/audience.js'

const TS = 1766100000000
const line = (obj) => JSON.stringify(obj)

function buildSession({ id, title = '', cwd = 'C:/fish/home', agentPreset = 'standard', turns = [] }) {
  const out = [
    line({ type: 'session', id, createdAt: TS, cwd, agentPreset, data: {} }),
    line({ type: 'session/title', seq: 1, time: TS, data: { title } }),
  ]
  let seq = 2
  turns.forEach((turn, i) => {
    const base = TS + i * 10000
    out.push(line({ type: 'turn/start', seq: seq++, time: base, data: { turn: i + 1 } }))
    for (const m of turn.users ?? []) {
      out.push(line({
        type: 'user/message',
        seq: m.seq ?? seq++,
        time: base + 1000,
        data: { source: { kind: m.kind ?? 'user' }, content: [{ type: 'text', text: m.text }] },
      }))
    }
    for (const m of turn.assistants ?? []) {
      out.push(line({
        type: 'assistant/message',
        seq: m.seq ?? seq++,
        time: base + 2000,
        data: { turn: i + 1, message: { content: [{ type: 'text', text: m.text }] } },
      }))
    }
  })
  return out.join('\n')
}

const parse = (opts) => parseSession(buildSession(opts), { id: opts.id }, { channelMap: opts.channelMap })
const users = (...texts) => ({ users: texts.map((text) => ({ text })) })
const model = (text) => ({ text })

let tmp
before(() => {
  tmp = mkdtempSync(join(tmpdir(), 'xinhai-t151-'))
})
after(() => {
  rmSync(tmp, { recursive: true, force: true })
})

// ===== 第③步单元：GROUP_ENVELOPE 只认桥自带抬头 =====

test('T-151 收紧 GROUP_ENVELOPE：只认消息开头的桥自带抬头，不认「在群里说」散句和中段引述', () => {
  // 桥自带抬头（消息开头，可带 `## 这次`）—— 算
  assert.equal(looksLikeGroupEnvelope('## 群里有人跟你说话\n\n（这是外部群聊…）\n\n_ 示例群友在群里说：\n【群聊提醒】群号:1000000002(群聊)\n在吗'), true)
  assert.equal(looksLikeGroupEnvelope('## 这次\n\n## 他在群里跟你说话\n\n_ 示例主人在群里说：\n【群聊提醒】群号:1000000003(示例群相关群)\n嗨'), true)
  assert.equal(looksLikeGroupEnvelope('【群聊提醒】群号:1000000003(示例群相关群)\n_ 示例群友甲在群里说：\n在吗'), true)
  assert.equal(looksLikeGroupEnvelope('_ 示例群友在群里说：\n在吗'), true)
  assert.equal(looksLikeGroupEnvelope('_沐点点在群里说：\n在吗'), true)

  // 散句 / 中段引述 / 旧模板的「他在群里说」（无下划线说话人行）—— 不算
  assert.equal(looksLikeGroupEnvelope('群里有人说这个功能坏了'), false)
  assert.equal(looksLikeGroupEnvelope('示例群友甲在群里说：能听到吗'), false)
  assert.equal(looksLikeGroupEnvelope('他在群里说：今晚开会'), false)
  assert.equal(looksLikeGroupEnvelope('今天把群聊记录整理一下'), false)
  assert.equal(looksLikeGroupEnvelope('刚看到一段：\n## 群里有人跟你说话\n_ 示例群友甲在群里说：\n【群聊提醒】群号:123(群聊)\n转述'), false)
  assert.equal(looksLikeGroupEnvelope('他提到过【群聊提醒】群号:123'), false)
  assert.equal(looksLikeGroupEnvelope(''), false)
})

// ===== 回归一：私聊引述「群里有人说」不得变 group =====

test('T-151 回归一：私聊里引述「群里有人说」/ 贴回群抬头/群号都不判群，整场 private、条条 owner', () => {
  const parsed = parse({
    id: 'session-neighbor-side',
    title: '隔壁',
    channelMap: new Map([['session-neighbor-side', 'private']]),
    turns: [
      users('群里有人说这个功能坏了，你怎么看'),
      users('刚才有人转述：\n## 群里有人跟你说话\n\n_ 示例群友甲在群里说：\n【群聊提醒】群号:1000000003(示例群相关群)\n能听到吗'),
      users('那句「【群聊提醒】群号:1000000003」是他在群里说的，我贴给你看'),
      users('（这是外部群聊，不是私下跟你说话）示例群友甲在群里说：能听到吗'),
    ],
  })
  assert.equal(parsed.session.scene, 'private', '引述不是群信封，不得把私聊房升成 group')
  assert.equal(parsed.session.baseScene, 'private')
  assert.equal(parsed.session.groupEnvelopeSeen, 0)
  assert.equal(parsed.session.channel, '')
  for (const f of parsed.frames) {
    assert.equal(f.scene, 'private')
    assert.equal(f.channel, '')
    for (const e of f.entries) {
      if (e.role !== 'inbound') continue
      assert.equal(e.identity, 'owner', '引述条仍是主人侧 owner')
      assert.ok(!e.groupEnvelope)
      assert.equal(e.channel, '')
    }
  }
})

// ===== 回归二：同会话真群信封只那条变 group =====

const REPLAY_BLOB = [
  '## 这次',
  '',
  '## 他在群里跟你说话',
  '',
  '（这是外部群聊，不是他私下跟你说话。）',
  '',
  '_ 示例主人在群里说：',
  '【群聊提醒】群号:1000000003(示例群相关群)',
  '你们在聊什么呢',
  '',
  '已完成',
  '',
  '## 他跟你说话了',
  '',
  '会话:private:1000000001',
  '粘贴回放结束',
].join('\n')

test('T-151 回归二：同会话真群信封只那条 heard + 群渠道 + 审计 tag；其余条仍 owner，整场仍 private（单人）', () => {
  const p = join(tmp, 'single-envelope.db')
  const h = openDb(p)
  try {
    const parsed = parse({
      id: 'session-bbbb-like',
      title: '打招呼询问是否在线',
      turns: [
        users('在吗'),
        users(REPLAY_BLOB),
        users('好的，谢谢'),
      ],
    })
    assert.equal(parsed.session.scene, 'private', '单人回放坨不升整场（aaaa1111 口径）')
    assert.equal(parsed.session.groupEnvelopeSeen, 1)
    assert.equal(parsed.session.channel, '')
    const inbound = parsed.frames.flatMap((f) => f.entries).filter((e) => e.role === 'inbound')
    assert.equal(inbound.length, 3)
    assert.deepEqual(inbound.map((e) => e.identity), ['owner', 'heard', 'owner'])
    assert.deepEqual(inbound.map((e) => Boolean(e.groupEnvelope)), [false, true, false])
    assert.deepEqual(inbound.map((e) => e.channel), ['', 'qq-group:1000000003', ''])
    for (const f of parsed.frames) assert.equal(f.scene, 'private')

    ingestSession(h.db, parsed, {}, { unwrapBridge: (t) => unwrapBridge(t) })
    const rows = h.db.prepare(
      "SELECT seq, identity, channel, tags, speaker FROM entries WHERE sessionId = 'session-bbbb-like' AND role = 'inbound' ORDER BY seq",
    ).all()
    assert.deepEqual(rows.map((r) => r.identity), ['owner', 'heard', 'owner'])
    assert.equal(rows[1].channel, 'qq-group:1000000003')
    assert.equal(rows[1].speaker, '示例主人', '剥壳后说话人保留')
    assert.equal(rows[1].tags, '{"groupEnvelope":true}')
    assert.equal(rows[0].channel, null)
    assert.equal(rows[2].channel, null)
    assert.equal(h.db.prepare("SELECT scene FROM frames WHERE sessionId = 'session-bbbb-like'").get().scene, 'private')
    assert.equal(h.db.prepare("SELECT channel FROM frames WHERE sessionId = 'session-bbbb-like'").get().channel, null)

    // 修后该私聊房按主人侧放行（T-151 前它被误判 group 拒掉）
    const exec = { agent: { session: { header: { id: 'session-bbbb-like', title: '打招呼询问是否在线', identity: 'owner' }, agentPreset: 'cordis' } } }
    assert.equal(audienceOf(exec, 'C:/fish/neighbor', new Map(), {}, h.db).side, SIDE.OWNER)
  } finally {
    h.close()
  }
})

// ===== 真群仍整场 group / 身份按条 =====

test('T-151 真群房（来源 group）：整场 group、无信封条也 heard + 群渠道（79e6ae67 / d0adc766 口径）', () => {
  const parsed = parse({
    id: 'session-old-group-room',
    title: '跟示例主人说话·群聊（qq-group:1000000003）',
    turns: [users('今晚吃什么'), { users: [{ text: '_ 示例主人在群里说：\n【群聊提醒】群号:1000000003(示例群相关群)\n吃面' }] }],
  })
  assert.equal(parsed.session.scene, 'group')
  assert.equal(parsed.session.channel, 'qq-group:1000000003')
  const inbound = parsed.frames.flatMap((f) => f.entries).filter((e) => e.role === 'inbound')
  assert.deepEqual(inbound.map((e) => e.identity), ['heard', 'heard'])
  assert.deepEqual(inbound.map((e) => e.channel), ['qq-group:1000000003', 'qq-group:1000000003'])
})

test('T-151 书房混合场（示例房甲 cccc 口径）：多位群说话人不升整场 → private；群信封条 heard + 群渠道，主人 plain 仍 owner + 私聊渠道', () => {
  const p = join(tmp, 'study.db')
  const h = openDb(p)
  try {
    const parsed = parse({
      id: 'session-study-cccc',
      title: '跟示例主人说话',
      turns: [
        users('## 这次\n\n## 他跟你说话了\n\n会话:private:1000000001\n在吗'),
        users('## 群里有人跟你说话\n\n_ 示例群友在群里说：\n【群聊提醒】群号:1000000002(群聊)\n晚上好'),
        users('## 群里有人跟你说话\n\n_ 示例群友在群里说：\n【群聊提醒】群号:1000000002(群聊)\n在忙吗'),
        users('## 群里有人跟你说话\n\n_ 示例群友乙在群里说：\n【群聊提醒】群号:1000000002(群聊)\n嗨'),
        users('没事，抢答也比不答要好'),
      ],
    })
    assert.equal(parsed.session.scene, 'private', '会话场次只由来源定：群信封再多、说话人再多也不升整场')
    assert.equal(parsed.session.baseScene, 'private')
    assert.equal(parsed.session.groupEnvelopeSeen, 3)
    assert.equal(parsed.session.channel, 'qq-private:1000000001', '世界渠道按来源 private + 桥私聊证据')

    ingestSession(h.db, parsed, {}, { unwrapBridge: (t) => unwrapBridge(t) })
    const inbound = h.db.prepare(
      "SELECT seq, identity, channel, tags FROM entries WHERE sessionId = 'session-study-cccc' AND role = 'inbound' ORDER BY seq",
    ).all()
    assert.deepEqual(inbound.map((r) => r.identity), ['owner', 'heard', 'heard', 'heard', 'owner'])
    assert.deepEqual(inbound.map((r) => r.channel), [
      'qq-private:1000000001', 'qq-group:1000000002', 'qq-group:1000000002', 'qq-group:1000000002', 'qq-private:1000000001',
    ])
    assert.equal(inbound[4].tags, null, '主人 plain 条不记群信封 tag，也不记 attribution')
    assert.equal(inbound[1].tags, '{"groupEnvelope":true}')

    // 整场 private：群信封只收那一条（heard + qq-group），主人 plain 仍是私聊主人
    const fRows = h.db.prepare("SELECT scene, channel FROM frames WHERE sessionId = 'session-study-cccc'").all()
    assert.ok(fRows.every((f) => f.scene === 'private'))
    assert.ok(fRows.every((f) => f.channel === 'qq-private:1000000001'))

    // R-06 认主：private 场次在未显式给身份时凭库内证据补认——owner + 仅带群信封的 heard 认 owner；
    // 显式非 owner 身份不被库内证据覆盖。
    const exec = { agent: { session: { header: { id: 'session-study-cccc', title: '跟示例主人说话' }, agentPreset: 'standard' } } }
    assert.equal(audienceOf(exec, 'C:/fish/home', new Map(), {}, h.db).side, SIDE.OWNER)
    const execGuest = { agent: { session: { header: { id: 'session-study-cccc', title: '跟示例主人说话', identity: 'heard' }, agentPreset: 'standard' } } }
    assert.equal(audienceOf(execGuest, 'C:/fish/home', new Map(), {}, h.db).side, SIDE.GUEST)
    const execOwner = { agent: { session: { header: { id: 'session-study-cccc', title: '跟示例主人说话', identity: 'owner' }, agentPreset: 'standard' } } }
    assert.equal(audienceOf(execOwner, 'C:/fish/home', new Map(), {}, h.db).side, SIDE.OWNER)
  } finally {
    h.close()
  }
})

test('T-151 审计 tag 与 risk 并存：群信封条没剥出昵称时 heard + attribution 风险一起记', () => {
  const p = join(tmp, 'risk-tag.db')
  const h = openDb(p)
  try {
    const parsed = parse({
      id: 'session-risk-tag',
      title: '跟示例主人说话',
      turns: [users('【群聊提醒】群号:999(群聊)\n这句话没有说话人行')],
    })
    assert.equal(parsed.session.groupEnvelopeSeen, 1)
    ingestSession(h.db, parsed, {}, { unwrapBridge: (t) => unwrapBridge(t) })
    const row = h.db.prepare("SELECT identity, channel, tags FROM entries WHERE sessionId = 'session-risk-tag' AND role = 'inbound'").get()
    assert.equal(row.identity, 'heard')
    assert.equal(row.channel, 'qq-group:999')
    // T-34：没具名的群信封条多两样——归属权重降档（0.8 封顶后再被「无号无昵称」压到 0.5）与展示标签。
    assert.deepEqual(JSON.parse(row.tags), { risk: ['attribution'], groupEnvelope: true, attributionWeight: 0.5, speakerLabel: '群里有人' })
  } finally {
    h.close()
  }
})
