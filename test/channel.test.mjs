import '../support/hub-store.mjs'
/**
 * channel.test.mjs —— T-152：entries / frames 的 channel 列（v4→v5 迁移、采集落库）+ 只读世界 helper。
 *
 * 背景：DSH 会话事件没有 channel 字段（source 里也没有），群/私聊渠道只能从桥接线包信封推导；
 * 实测渠道命名与 qq-bridge 一致：`qq-group:<群号>` / `qq-private:<号>`（方案里写的 `qqb-g-` / `qqb-p-`
 * 只是预期，不是事实；旧前缀仍归一兼容）。
 * 语义：
 *   - entries.channel = 条目级来源（这一条从哪个房间来；无桥证据的桌面私聊留 NULL）；
 *   - frames.channel  = 会话世界渠道（整场同值；桌面会话留 NULL，读侧退 frames.scene）；
 *   - 迁移只加列、旧行 NULL，不做自动重采回填（增量跳过判定不含 channel，旧行保持 NULL）。
 */

import { test, before, after } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { openDb } from '../lib/store/raw/db/db.js'
import { SCHEMA_VERSION } from '../lib/store/raw/db/schema.js'
import { parseSession } from '../lib/store/hinge/process/parse.js'
import { ingestSession } from '../lib/store/hinge/index.js'
import { unwrapBridge } from '../lib/store/hinge/process/text.js'
import {
  bridgeEnvelopeOf,
  channelIdFromSession,
  normalizeChannel,
} from '../lib/store/hinge/process/text.js'
import {
  SIDE,
  audienceOf,
  channelWorld,
  currentWorld,
  parseChannel,
  sessionIdOfExec,
  sessionWorld,
} from '../lib/hub/audience.js'

const TS = 1766000000000
const line = (obj) => JSON.stringify(obj)

/** 构造会话 JSONL：turns = [{ users:[{text,seq?,kind?}], assistants:[{text,seq?}] }]。 */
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

const userMsg = (text) => ({ text })
const modelMsg = (text) => ({ text })

let tmp
before(() => {
  tmp = mkdtempSync(join(tmpdir(), 'xinhai-channel-'))
})
after(() => {
  rmSync(tmp, { recursive: true, force: true })
})

// ===== 迁移：v4 → v5 =====

const V4_FRAMES_DDL = `CREATE TABLE frames (
  frameId TEXT PRIMARY KEY, sessionId TEXT, seq INTEGER, ts INTEGER, date TEXT, time TEXT,
  cwd TEXT, scene TEXT, title TEXT, firstSentence TEXT, topic TEXT, messageCount INTEGER DEFAULT 0,
  clusterId TEXT, lengthBucket TEXT, partial INTEGER DEFAULT 0, hash TEXT, toolRefs TEXT,
  injections TEXT, batchId TEXT, createdAt INTEGER
)`

const V4_ENTRIES_DDL = `CREATE TABLE entries (
  entryId TEXT PRIMARY KEY, frameId TEXT, sessionId TEXT, seq INTEGER, role TEXT, speaker TEXT,
  userId TEXT, identity TEXT, sourceKind TEXT, text TEXT, textNorm TEXT, tags TEXT, topic TEXT,
  date TEXT, ts INTEGER, chars INTEGER DEFAULT 0, clusterId TEXT, hasThinking INTEGER DEFAULT 0,
  thinkingChars INTEGER DEFAULT 0, thinkingTs INTEGER, thinkingRef TEXT, toolRefs TEXT,
  injections TEXT, mentionedUserIds TEXT, quotedUserIds TEXT, msgId TEXT, tombstone INTEGER DEFAULT 0,
  textHash TEXT, createdAt INTEGER, UNIQUE(sessionId, seq, textHash)
)`

/** 造一个 v4 老库：只有旧版 frames / entries 两表 + 一行旧数据 + user_version=4。 */
function makeV4Db(path) {
  const raw = new DatabaseSync(path)
  raw.exec(V4_FRAMES_DDL)
  raw.exec(V4_ENTRIES_DDL)
  raw.prepare(
    `INSERT INTO frames (frameId, sessionId, seq, ts, scene, title, messageCount, createdAt)
     VALUES ('f-old','s-old',1,?, 'group', '', 1, ?)`,
  ).run(TS, TS)
  raw.prepare(
    `INSERT INTO entries (entryId, frameId, sessionId, seq, role, identity, sourceKind, text, textHash, createdAt)
     VALUES ('e-old','f-old','s-old',3,'inbound','heard','user','老行正文','hash-old',?)`,
  ).run(TS)
  raw.exec('PRAGMA user_version = 4')
  raw.close()
}

test('T-152 迁移：v4 老库 openDb 升 v5，entries/frames 补 channel，旧行 NULL 不炸；再开幂等', () => {
  assert.equal(SCHEMA_VERSION, 5)
  const p = join(tmp, 'v4-migrate.db')
  makeV4Db(p)

  const h1 = openDb(p)
  try {
    const v = h1.db.prepare('PRAGMA user_version').get().user_version
    assert.equal(Number(v), 5)
    const eCols = h1.db.prepare('PRAGMA table_info(entries)').all().map((r) => r.name)
    const fCols = h1.db.prepare('PRAGMA table_info(frames)').all().map((r) => r.name)
    assert.ok(eCols.includes('channel'), 'entries 补 channel 列')
    assert.ok(fCols.includes('channel'), 'frames 补 channel 列')
    // 列的物理位置在末尾（ALTER 语义），内容仍完整
    const old = h1.db.prepare("SELECT entryId, text, channel FROM entries WHERE entryId = 'e-old'").get()
    assert.equal(old.text, '老行正文')
    assert.equal(old.channel, null, '旧行 channel 留 NULL，不猜、不回填')
    const oldFrame = h1.db.prepare("SELECT frameId, scene, channel FROM frames WHERE frameId = 'f-old'").get()
    assert.equal(oldFrame.scene, 'group')
    assert.equal(oldFrame.channel, null, '旧帧 channel 留 NULL')
    const idx = h1.db.prepare("SELECT name FROM sqlite_master WHERE type='index' AND name IN ('idx_entries_channel','idx_frames_channel')").all()
    assert.equal(idx.length, 2, '两个 channel 索引由迁移补建')
  } finally {
    h1.close()
  }

  // 再开一次：不报错、不重复加列、旧行仍在
  const h2 = openDb(p)
  try {
    const eCols = h2.db.prepare('PRAGMA table_info(entries)').all().map((r) => r.name)
    assert.equal(eCols.filter((c) => c === 'channel').length, 1)
    assert.equal(h2.db.prepare('SELECT COUNT(*) AS c FROM entries').get().c, 1)
    assert.equal(h2.db.prepare("SELECT channel FROM entries WHERE entryId = 'e-old'").get().channel, null)
  } finally {
    h2.close()
  }
})

test('T-152 迁移后旧库可读写：旧行 NULL 时写侧不炸，新行带 channel 落库', () => {
  const p = join(tmp, 'v4-write.db')
  makeV4Db(p)
  const h = openDb(p)
  try {
    const parsed = parse({
      id: 'session-new',
      title: '跟示例主人说话·群聊（qq-group:555）',
      turns: [{ users: [userMsg('新消息')], assistants: [modelMsg('收到')] }],
    })
    ingestSession(h.db, parsed, {}, { unwrapBridge: (t) => unwrapBridge(t) })
    const rows = h.db.prepare("SELECT role, channel FROM entries WHERE sessionId = 'session-new' ORDER BY seq").all()
    assert.equal(rows.length, 2)
    assert.equal(rows[0].channel, 'qq-group:555')
    assert.equal(rows[1].channel, 'qq-group:555')
    assert.equal(h.db.prepare("SELECT channel FROM entries WHERE entryId = 'e-old'").get().channel, null)
    assert.equal(h.db.prepare("SELECT channel FROM frames WHERE frameId = 'f-old'").get().channel, null)
  } finally {
    h.close()
  }
})

test('T-152 不自动回填：已落库的旧行 channel 置 NULL 后重采同一会话，增量跳过保持 NULL', () => {
  const p = join(tmp, 'no-backfill.db')
  const h = openDb(p)
  try {
    const parsed = parse({
      id: 'session-reingest',
      title: '跟示例主人说话·群聊（qq-group:777）',
      turns: [{ users: [userMsg('这条之前采过')], assistants: [modelMsg('旧回复')] }],
    })
    ingestSession(h.db, parsed, {}, { unwrapBridge: (t) => unwrapBridge(t) })
    // 模拟迁移后的老行：channel 为空，其他列与重采结果一致
    h.db.prepare("UPDATE entries SET channel = NULL WHERE sessionId = 'session-reingest'").run()
    h.db.prepare("UPDATE frames SET channel = NULL WHERE sessionId = 'session-reingest'").run()

    ingestSession(h.db, parse({
      id: 'session-reingest',
      title: '跟示例主人说话·群聊（qq-group:777）',
      turns: [{ users: [userMsg('这条之前采过')], assistants: [modelMsg('旧回复')] }],
    }), {}, { unwrapBridge: (t) => unwrapBridge(t) })

    const chans = h.db.prepare("SELECT channel FROM entries WHERE sessionId = 'session-reingest'").all()
    assert.ok(chans.length === 2)
    assert.ok(chans.every((r) => r.channel === null), '重采不因 channel 差异重写旧行（旧行保持 NULL）')
  } finally {
    h.close()
  }
})

// ===== channel 形态与解析 =====

test('T-152 渠道形态：qq-group:<号> / qq-private:<号>；旧 qqb-g-/qqb-p- 与 group:/private: 归一', () => {
  assert.equal(normalizeChannel('qq-group:1000000003'), 'qq-group:1000000003')
  assert.equal(normalizeChannel('qq-group-1000000003'), 'qq-group:1000000003')
  assert.equal(normalizeChannel('qqb-g-1000000003'), 'qq-group:1000000003')
  assert.equal(normalizeChannel('qqb-p-1000000001'), 'qq-private:1000000001')
  assert.equal(normalizeChannel('group:1000000002'), 'qq-group:1000000002')
  assert.equal(normalizeChannel('private:12'), 'qq-private:12')
  assert.equal(normalizeChannel(''), '')
  assert.equal(normalizeChannel('weird'), 'weird', '认不出的原样保留（世界未知）')

  assert.deepEqual(parseChannel('qq-group:1000000003'), { channel: 'qq-group:1000000003', world: 'group', id: '1000000003' })
  assert.deepEqual(parseChannel('qqb-p-1000000001'), { channel: 'qq-private:1000000001', world: 'private', id: '1000000001' })
  assert.deepEqual(parseChannel(''), { channel: '', world: 'unknown', id: '' })
  assert.deepEqual(parseChannel('weird'), { channel: 'weird', world: 'unknown', id: '' })
  assert.equal(channelWorld('qq-group:1'), 'group')
  assert.equal(channelWorld('qq-private:2'), 'private')
  assert.equal(channelWorld(null), 'unknown')
})

test('T-152 会话身份取号：旧桥前缀与桥给群房起的标题都能取到群号/私聊号', () => {
  assert.deepEqual(channelIdFromSession({ id: 'qqb-g-123', title: '' }), { groupId: '123', privateId: '' })
  assert.deepEqual(channelIdFromSession({ id: 'qqb-p-456', title: '' }), { groupId: '', privateId: '456' })
  assert.deepEqual(
    channelIdFromSession({ id: 'session-abc', title: '跟示例主人说话·群聊（qq-group:1000000003）' }),
    { groupId: '1000000003', privateId: '' },
  )
  assert.deepEqual(channelIdFromSession({ id: 'session-abc', title: '跟示例主人说话' }), { groupId: '', privateId: '' })
})

test('T-152 桥信封判定：群/私聊抬头只在消息开头；中段引述不算', () => {
  const g1 = bridgeEnvelopeOf('## 这次\n\n## 群里有人跟你说话\n\n_ 示例群友在群里说：\n【群聊提醒】群号:1000000002(群聊)\n在吗')
  assert.deepEqual(g1, { group: true, private: false, groupId: '1000000002', privateId: '' })
  const g2 = bridgeEnvelopeOf('## 他在群里跟你说话\n\n_ 示例主人在群里说：\n【群聊提醒】群号:1000000003(示例群相关群)\n嗨')
  assert.equal(g2.group, true)
  assert.equal(g2.groupId, '1000000003')
  const p1 = bridgeEnvelopeOf('## 这次\n\n## 他跟你说话了\n\n会话:private:1000000001\n在吗')
  assert.deepEqual(p1, { group: false, private: true, groupId: '', privateId: '1000000001' })
  const quoted = bridgeEnvelopeOf('刚看到一段：\n## 群里有人跟你说话\n_ 示例群友甲在群里说：\n【群聊提醒】群号:123(群聊)\n这是转述')
  assert.equal(quoted.group, false, '中段引述不算这一轮的群信封')
  assert.equal(bridgeEnvelopeOf('今天在群里说了很多').group, false)
  assert.equal(bridgeEnvelopeOf('示例群友甲在群里说：在吗').group, false, '无桥抬头的散句不算')
})

// ===== 采集落 channel =====

test('T-152 采集落库：群房（标题）→ 条目与会话都带 qq-group:<号>；桌面无信封 → NULL', () => {
  const p = join(tmp, 'ingest-channel.db')
  const h = openDb(p)
  try {
    // 群房：桥给群房起的标题带 qq-group:<号>（真实形态），无群信封的普通条也应按会话归群渠道
    const groupParsed = parse({
      id: 'session-group-room',
      title: '跟示例主人说话·群聊（qq-group:1000000003）',
      turns: [{ users: [userMsg('群里第一条')], assistants: [modelMsg('回复')] }],
    })
    assert.equal(groupParsed.session.scene, 'group')
    assert.equal(groupParsed.session.channel, 'qq-group:1000000003')
    assert.equal(groupParsed.frames[0].channel, 'qq-group:1000000003')
    const ge = groupParsed.frames[0].entries
    assert.equal(ge.find((e) => e.role === 'inbound').channel, 'qq-group:1000000003')
    assert.equal(ge.find((e) => e.role === 'outbound').channel, 'qq-group:1000000003')

    ingestSession(h.db, groupParsed, {}, { unwrapBridge: (t) => unwrapBridge(t) })
    const fRow = h.db.prepare("SELECT scene, channel FROM frames WHERE sessionId = 'session-group-room'").get()
    assert.equal(fRow.scene, 'group')
    assert.equal(fRow.channel, 'qq-group:1000000003')
    const eRows = h.db.prepare("SELECT role, identity, channel FROM entries WHERE sessionId = 'session-group-room' ORDER BY seq").all()
    assert.deepEqual(eRows.map((r) => r.channel), ['qq-group:1000000003', 'qq-group:1000000003'])

    // 桌面会话（无信封、无群标题）：channel 留空 → 落库 NULL（读侧退 frames.scene）
    const deskParsed = parse({
      id: 'session-desktop',
      title: '跟示例主人说话',
      turns: [{ users: [userMsg('桌面私聊')], assistants: [modelMsg('嗯')] }],
    })
    assert.equal(deskParsed.session.scene, 'private')
    assert.equal(deskParsed.session.channel, '')
    assert.equal(deskParsed.frames[0].channel, '')
    assert.ok(deskParsed.frames[0].entries.every((e) => e.channel === ''))

    ingestSession(h.db, deskParsed, {}, { unwrapBridge: (t) => unwrapBridge(t) })
    assert.equal(h.db.prepare("SELECT channel FROM frames WHERE sessionId = 'session-desktop'").get().channel, null)
    assert.ok(h.db.prepare("SELECT channel FROM entries WHERE sessionId = 'session-desktop'").all().every((r) => r.channel === null))
  } finally {
    h.close()
  }
})

test('T-152 采集落库：群信封条 → qq-group:<信封群号> + tags.groupEnvelope；同场私聊条 → qq-private:<会话私聊号>', () => {
  const p = join(tmp, 'ingest-mixed.db')
  const h = openDb(p)
  try {
    // 书房会话：有私聊桥信封（会话:private:1000000001）+ 群信封（两位说话人也不把整场升 group）
    const parsed = parse({
      id: 'session-study',
      title: '跟示例主人说话',
      turns: [
        { users: [{ text: '## 这次\n\n## 他跟你说话了\n\n会话:private:1000000001\n在吗' }], assistants: [modelMsg('在')] },
        { users: [{ text: '## 群里有人跟你说话\n\n_ 示例群友在群里说：\n【群聊提醒】群号:1000000002(群聊)\n晚上好' }] },
        { users: [{ text: '## 他在群里跟你说话\n\n_ 示例群友乙在群里说：\n【群聊提醒】群号:1000000003(示例群相关群)\n嗨' }] },
        { users: [userMsg('主人私聊的普通话')] },
      ],
    })
    assert.equal(parsed.session.scene, 'private', '多人说话也不升整场：会话场次只由来源定（示例房甲 cccc 口径）')
    assert.equal(parsed.session.groupEnvelopeSeen, 2)
    assert.equal(parsed.session.channel, 'qq-private:1000000001', '世界渠道按来源 private + 桥私聊证据')

    ingestSession(h.db, parsed, {}, { unwrapBridge: (t) => unwrapBridge(t) })
    const rows = h.db.prepare(
      "SELECT role, identity, channel, tags, speaker FROM entries WHERE sessionId = 'session-study' ORDER BY seq",
    ).all()
    const inbound = rows.filter((r) => r.role === 'inbound')
    assert.equal(inbound[0].channel, 'qq-private:1000000001', '私聊桥信封条 → 私聊渠道')
    assert.equal(inbound[0].identity, 'owner')
    assert.equal(inbound[1].channel, 'qq-group:1000000002', '群信封条 → 信封里的群号')
    assert.equal(inbound[1].identity, 'heard')
    assert.equal(inbound[1].tags, '{"groupEnvelope":true}', 'T-151 审计标记（剥出昵称后有 speaker，不记 attribution；ownerSpeaker 未配）')
    assert.equal(inbound[2].channel, 'qq-group:1000000003')
    assert.equal(inbound[2].identity, 'heard')
    assert.equal(inbound[3].channel, 'qq-private:1000000001', '书房里主人 plain：有桥私聊证据 → 私聊渠道')
    assert.equal(inbound[3].identity, 'owner', 'plain 条身份按来源场景（private）定，不因整场升 group 变 heard')

    const fRows = h.db.prepare("SELECT scene, channel FROM frames WHERE sessionId = 'session-study'").all()
    assert.ok(fRows.every((f) => f.scene === 'private'))
    assert.ok(fRows.every((f) => f.channel === 'qq-private:1000000001'))
  } finally {
    h.close()
  }
})

test('T-152 混合帧出站渠道：一帧里只有一种入站渠道才跟随；混合（群+私聊）留空不猜', () => {
  const parsed = parse({
    id: 'session-mix-frame',
    title: '跟示例主人说话',
    turns: [{
      users: [
        { text: '## 群里有人跟你说话\n\n_ 示例群友甲在群里说：\n【群聊提醒】群号:777(群聊)\n群里的话' },
        { text: '## 这次\n\n## 他跟你说话了\n\n会话:private:1000000001\n主人私聊的话' },
      ],
      assistants: [modelMsg('混着回')],
    }],
  })
  const f = parsed.frames[0]
  const inbound = f.entries.filter((e) => e.role === 'inbound')
  const outbound = f.entries.find((e) => e.role === 'outbound')
  assert.equal(inbound[0].channel, 'qq-group:777')
  assert.equal(inbound[1].channel, 'qq-private:1000000001')
  assert.equal(outbound.channel, '', '同一帧有两种渠道 → 出站不猜')
  assert.equal(f.scene, 'private', '只有 1 位说话人 → 整场仍按来源（private）')
})

// ===== 世界 helper（sessionId → channel / scene） =====

test('world.sessionWorld：frames.channel 优先；为空退 frames.scene；都有冲突只紧不松；都没有 unknown', () => {
  const p = join(tmp, 'world.db')
  const h = openDb(p)
  try {
    const ins = h.db.prepare('INSERT INTO frames (frameId, sessionId, scene, channel) VALUES (?,?,?,?)')
    ins.run('w1', 's-channel', 'private', 'qq-group:123')
    ins.run('w2', 's-scene', 'group', null)
    ins.run('w3', 's-ch-priv', 'private', 'qq-private:456')
    ins.run('w4', 's-conflict', 'group', 'qq-private:789')
    ins.run('w5', 's-weird', 'group', 'weird-channel')

    assert.deepEqual(sessionWorld(h.db, 's-channel'), {
      sessionId: 's-channel', world: 'group', channel: 'qq-group:123', scene: 'private', source: 'channel',
    })
    assert.equal(sessionWorld(h.db, 's-scene').world, 'group')
    assert.equal(sessionWorld(h.db, 's-scene').source, 'scene')
    assert.equal(sessionWorld(h.db, 's-ch-priv').world, 'private')
    assert.equal(sessionWorld(h.db, 's-ch-priv').source, 'channel')
    // channel=private 但旧 frames.scene 仍 group：只往严的方向收（不放松）
    assert.equal(sessionWorld(h.db, 's-conflict').world, 'group')
    assert.equal(sessionWorld(h.db, 's-conflict').source, 'channel+scene')
    // channel 认不出 → 退 scene
    assert.equal(sessionWorld(h.db, 's-weird').world, 'group')
    assert.equal(sessionWorld(h.db, 's-weird').source, 'scene')

    const none = sessionWorld(h.db, 's-missing')
    assert.equal(none.world, 'unknown')
    assert.equal(none.source, 'none')
    assert.equal(sessionWorld(h.db, '').world, 'unknown')
    assert.equal(sessionWorld(null, 's-channel').world, 'unknown')
  } finally {
    h.close()
  }
})

test('world.sessionWorld 旧库只读兜底：没有 channel 列的 v4 库直接查 → 退 frames.scene 不抛', () => {
  const raw = new DatabaseSync(':memory:')
  try {
    raw.exec('CREATE TABLE frames (frameId TEXT PRIMARY KEY, sessionId TEXT, scene TEXT)')
    raw.prepare('INSERT INTO frames (frameId, sessionId, scene) VALUES (?,?,?)').run('f1', 's-legacy', 'group')
    const w = sessionWorld(raw, 's-legacy')
    assert.equal(w.world, 'group')
    assert.equal(w.source, 'scene')
    assert.equal(w.channel, '')
  } finally {
    raw.close()
  }
})

test('world.currentWorld / sessionIdOfExec：exec 会话身份各形态都能取到；无身份 → unknown', () => {
  const p = join(tmp, 'world-exec.db')
  const h = openDb(p)
  try {
    h.db.prepare('INSERT INTO frames (frameId, sessionId, scene, channel) VALUES (?,?,?,?)')
      .run('f1', 'session-exec', 'private', 'qq-private:9')

    assert.equal(sessionIdOfExec({ agent: { session: { header: { id: 'session-exec' } } } }), 'session-exec')
    assert.equal(sessionIdOfExec({ session: { id: 'session-exec' } }), 'session-exec')
    assert.equal(sessionIdOfExec({ sessionId: 'session-exec' }), 'session-exec')
    assert.equal(sessionIdOfExec({}), '')

    assert.equal(currentWorld({ agent: { session: { header: { id: 'session-exec' } } } }, h.db).world, 'private')
    assert.equal(currentWorld({ session: { id: 'session-exec' } }, h.db).source, 'channel')
    assert.equal(currentWorld({ agent: { session: { header: {} } } }, h.db).world, 'unknown')
    assert.equal(currentWorld(null, h.db).world, 'unknown')
  } finally {
    h.close()
  }
})

test('T-152 audienceOf：先看 channel、为空退 scene、冲突只紧不松、都判不出 guest', () => {
  const p = join(tmp, 'audience-channel.db')
  const h = openDb(p)
  try {
    const ins = h.db.prepare('INSERT INTO frames (frameId, sessionId, scene, channel) VALUES (?,?,?,?)')
    ins.run('a1', 's-ch-group', 'private', 'qq-group:1')
    ins.run('a2', 's-ch-private', 'private', 'qq-private:2')
    ins.run('a3', 's-scene-group', 'group', null)
    ins.run('a4', 's-scene-private', 'private', null)

    const execOf = (id) => ({ agent: { session: { header: { id, title: '示例会话标题', identity: 'owner' }, agentPreset: 'standard' } } })
    const emptyMap = new Map()
    assert.equal(audienceOf(execOf('s-ch-group'), 'C:/g', emptyMap, {}, h.db).side, SIDE.GUEST)
    assert.equal(audienceOf(execOf('s-ch-private'), 'C:/p', emptyMap, {}, h.db).side, SIDE.OWNER)
    assert.equal(audienceOf(execOf('s-scene-group'), 'C:/g', emptyMap, {}, h.db).side, SIDE.GUEST)
    assert.equal(audienceOf(execOf('s-scene-private'), 'C:/p', emptyMap, {}, h.db).side, SIDE.OWNER)
    assert.equal(audienceOf(execOf('s-nowhere'), 'C:/x', emptyMap, {}, h.db).side, SIDE.GUEST)

    // 通道说私聊但映射说群：仍收紧成群（只紧不松）
    const map = new Map([['s-ch-private', 'group']])
    assert.equal(audienceOf(execOf('s-ch-private'), 'C:/p', map, {}, h.db).side, SIDE.GUEST)
  } finally {
    h.close()
  }
})

test('T-152 场景只认来源：≥2 位不同具名群说话人也不升整场；群信封条各自群渠道，整场仍 private/私聊渠道', () => {
  const parsed = parse({
    id: 'session-multi-speaker',
    title: '跟示例主人说话',
    turns: [
      { users: [userMsg('## 这次\n\n## 他跟你说话了\n\n会话:private:1000000001\n在吗')] },
      { users: [userMsg('## 群里有人跟你说话\n\n_ 示例群友甲在群里说：\n【群聊提醒】群号:1000000002(群聊)\n晚上好')] },
      { users: [userMsg('## 群里有人跟你说话\n\n_ 示例群友乙在群里说：\n【群聊提醒】群号:1000000002(群聊)\n嗨')] },
    ],
  })
  assert.equal(parsed.session.scene, 'private')
  assert.equal(parsed.session.channel, 'qq-private:1000000001')
  const fs = parsed.frames
  assert.ok(fs.every((f) => f.scene === 'private' && f.channel === 'qq-private:1000000001'))
  const inbound = fs.flatMap((f) => f.entries).filter((e) => e.role === 'inbound')
  assert.deepEqual(inbound.map((e) => e.channel), ['qq-private:1000000001', 'qq-group:1000000002', 'qq-group:1000000002'])
  assert.deepEqual(inbound.map((e) => e.identity), ['owner', 'heard', 'heard'])
})

test('T-152 单条真群信封（单人回放坨）不把私聊场次升 group：只条 heard + channel，整场 private', () => {
  const parsed = parse({
    id: 'session-neighbor',
    title: '打招呼询问是否在线',
    turns: [
      { users: [userMsg('在吗')] },
      {
        users: [{
          text: '## 这次\n\n## 他在群里跟你说话\n\n_ 他跟你说话了\n【群聊提醒】群号:1000000003(示例群相关群)\n已完成\n\n## 他跟你说话了\n\n回放内容',
        }],
        assistants: [modelMsg('嗯')],
      },
    ],
  })
  assert.equal(parsed.session.scene, 'private', '单人回放坨不算群房（隔壁 aaaa1111 实测）')
  assert.equal(parsed.session.groupEnvelopeSeen, 1)
  assert.equal(parsed.session.channel, '')
  const entries = parsed.frames.flatMap((f) => f.entries)
  const envEntry = entries.find((e) => e.groupEnvelope)
  assert.equal(envEntry.identity, 'heard')
  assert.equal(envEntry.channel, 'qq-group:1000000003')
  const plain = entries.find((e) => e.role === 'inbound' && !e.groupEnvelope)
  assert.equal(plain.identity, 'owner')
  assert.equal(plain.channel, '')
})
