/**
 * T-24 逐条来源归属复核 + T-34 归属降级标签与权重。
 *
 * 验收口径：
 *  ① 本会话群号 = 出现两次以上的群号；有主群号时，只出现一次的冷门群号不拿来给这间房作证
 *     （别处转来的一两条不会把私聊房升成群房），那条落 `foreignGroup` 留痕；
 *  ② 拿不出主群号（每个群号都只出现一次）时不筛，按原口径认人——没有可比对的另一方，筛了是瞎猜；
 *  ③ 群房里认不出人的入站条：identity 记 heard（不记主人）、speaker 列留空、
 *     tags 只给展示标签「群里有人」+ 归属权重 0.6；
 *  ④ 主人自己的话权重满档、不落降级标签。
 */
import { test, before, after } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { openDb } from '../lib/store/raw/db/db.js'
import { parseSession } from '../lib/store/hinge/process/parse.js'
import { ingestSession } from '../lib/store/hinge/index.js'
import { unwrapBridge } from '../lib/store/hinge/process/text.js'

let tmp
let db
const TS = 1733452800000
const line = (obj) => JSON.stringify(obj)
const frame = (sid, cwd) => line({ type: 'session', id: sid, createdAt: TS, cwd, agentPreset: 'desktop', data: {} })
const userMsg = (seq, text, scene, userId) =>
  line({
    type: 'user/message',
    seq,
    time: TS + seq * 1000,
    data: {
      source: { kind: 'user', ...(scene ? { scene } : {}), ...(userId ? { userId } : {}) },
      content: [{ type: 'text', text }],
    },
  })

/** 群信封正文（桥模板：抬头 + 说话人 + 群号提醒行 + 原话）。 */
const groupSay = (groupId, who, said) =>
  `## 群里有人跟你说话\n\n_ ${who}在群里说：\n【群聊提醒】群号:${groupId}(群聊)\n${said}`

function textOf(sid, cwd, texts, scene) {
  return [
    frame(sid, cwd),
    line({ type: 'turn/start', seq: 1, time: TS, data: { turn: 1 } }),
    ...texts.map((t, i) => userMsg(2 + i * 2, t, scene)),
  ].join('\n')
}

const parseOf = (sid, cwd, texts, scene) => parseSession(textOf(sid, cwd, texts, scene), { id: sid })
const ingest = (sid, cwd, texts, options, scene) =>
  ingestSession(db, parseOf(sid, cwd, texts, scene), {}, { unwrapBridge: (t) => unwrapBridge(t), ...(options ?? {}) })
const tagsOf = (sid) =>
  db.prepare("SELECT tags, identity, speaker FROM entries WHERE sessionId = ? AND role = 'inbound' ORDER BY seq").all(sid)

before(() => {
  tmp = mkdtempSync(join(tmpdir(), 'xinhai-t24t34-'))
  db = openDb(join(tmp, 'frames.db')).db
})

after(() => {
  try { db.close() } catch { /* ignore */ }
  rmSync(tmp, { recursive: true, force: true })
})

test('T-24 冷门群号不给本屋作证：主群两条同一人 + 冷门群一条别人 → 仍是私聊房', () => {
  const parsed = parseOf('session-cold', 'C:/cold', [
    groupSay('1000000002', '示例群友', '晚上好'),
    groupSay('1000000002', '示例群友', '在忙吗'),
    groupSay('1000000003', '示例群友乙', '嗨'),
  ])
  assert.equal(parsed.session.scene, 'private', '主群只有 1 位说话人，冷门群那位不算本屋证据')
  assert.equal(parsed.session.groupEnvelopeSeen, 3, '三条都是真信封，留痕照数')
})

test('T-24 主群两位不同人也不升场次：会话仍按来源 private；主群 / 冷门群只影响 foreignGroup 留痕', () => {
  const parsed = parseOf('session-home', 'C:/home', [
    groupSay('1000000002', '示例群友', '晚上好'),
    groupSay('1000000002', '示例群友乙', '在忙吗'),
    groupSay('1000000003', '示例群友丙', '嗨'),
  ])
  assert.equal(parsed.session.scene, 'private', '会话场次只由来源定；群信封再多、说话人再多也不升整场')
  assert.equal(parsed.session.baseScene, 'private')
  assert.equal(parsed.session.groupEnvelopeSeen, 3)
})

test('T-24 拿不出主群号（各出现一次）时也不升场次：不筛 foreignGroup，但仍按来源 private', () => {
  const parsed = parseOf('session-two', 'C:/two', [
    groupSay('1000000002', '示例群友', '晚上好'),
    groupSay('1000000003', '示例群友乙', '嗨'),
  ])
  assert.equal(parsed.session.scene, 'private')
  const envelopes = parsed.frames.flatMap((f) => f.entries).filter((e) => e.role === 'inbound')
  assert.ok(envelopes.every((e) => e.identity === 'heard' && !e.foreignGroup), '无主群号可比 → 不判外来')
})

test('T-24 冷门群那条落 foreignGroup 留痕，主群条不落', () => {
  const sid = 'session-mark'
  ingest(sid, 'C:/mark', [
    groupSay('1000000002', '示例群友', '晚上好'),
    groupSay('1000000002', '示例群友', '在忙吗'),
    groupSay('1000000003', '示例群友乙', '嗨'),
  ])
  const rows = tagsOf(sid)
  const tags = rows.map((r) => (r.tags ? JSON.parse(r.tags) : {}))
  assert.equal(tags[0].foreignGroup, undefined, '主群信封条不标外来')
  assert.equal(tags[1].foreignGroup, undefined)
  assert.equal(tags[2].foreignGroup, true, '冷门群那条标外来转述')
})

test('T-34 群房里认不出人的入站条：heard + 空 speaker + 「群里有人」+ 权重压到 0.5（无号无昵称）', () => {
  const sid = 'session-t34'
  ingest(sid, 'C:/t34', ['群里有人随口说了一句没署名的'], { ownerSpeaker: '主人' }, 'group')
  const row = tagsOf(sid)[0]
  assert.equal(row.identity, 'heard', '群世界不记成主人')
  assert.equal(row.speaker, '', '不填假名，避免污染实体与检索')
  const tags = JSON.parse(row.tags)
  assert.equal(tags.speakerLabel, '群里有人')
  assert.equal(tags.attributionWeight, 0.5, '无号又无昵称是最差一档，压过 0.6')
  assert.deepEqual(tags.risk, ['attribution'], '缺号缺昵称仍进待审清单')
})

test('T-34 有号但没昵称：群房普通条落 0.6，不进归属风险清单', () => {
  const sid = 'session-t34-id'
  ingestSession(
    db,
    parseSession(
      [
        frame(sid, 'C:/t34id'),
        line({ type: 'turn/start', seq: 1, time: TS, data: { turn: 1 } }),
        userMsg(2, '群里有人带号说的一句', 'group', '10086'),
      ].join('\n'),
      { id: sid },
    ),
    {},
    { unwrapBridge: (t) => unwrapBridge(t), ownerSpeaker: '主人' },
  )
  const row = tagsOf(sid)[0]
  const tags = JSON.parse(row.tags)
  assert.equal(tags.attributionWeight, 0.6)
  assert.equal(tags.speakerLabel, '群里有人')
  assert.equal(tags.risk, undefined, '有号就不是「定不到人」，不进待审')
})

test('T-34 主人自己的话不做降级：owner + 标签 + 无权重字段', () => {
  const sid = 'session-t34-owner'
  ingest(sid, 'C:/t34p', ['私聊里主人自己说的一句'], { ownerSpeaker: '主人' })
  const row = tagsOf(sid)[0]
  assert.equal(row.identity, 'owner')
  assert.equal(row.speaker, '主人')
  assert.equal(row.tags, null, '满档权重不落 tags')
})
