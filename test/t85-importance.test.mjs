import '../support/hub-store.mjs'
/**
 * t85-importance.test.mjs —— T-85 条目重要度只读标签测试。
 *
 * 覆盖：
 *   - 核心纯函数 gradeImportance：role / identity / sourceKind / 会话侧别 基线边界、
 *     历史 recalls / findHits 已忽略（F-05）、群聊/风险/外群封顶、空正文强制低、墓碑排除；
 *   - 纯函数性：同输入同输出、不改入参、重复调用幂等；
 *   - DB 适配层 labelEntries：只读 entries / frames 结构信号、不查 recalls/query_log、缺列/缺表降级、
 *     includeTombstones、importanceSummary / importanceReportLines；
 *   - diagReportLines 与 panel buildState 的只读展示，且不泄 entryId / 正文 / userId；
 *   - GC 行为前后不变：对同样两份夹具，一份先跑重要度标签，再比较 planGc /
 *     autoGcAfterCollect / deleteEntries / tombstoneEntry 的结果与剩余库状态完全一致。
 */

import { test, before, after } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, mkdirSync, writeFileSync, utimesSync, existsSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { openDb } from '../lib/store/raw/db/db.js'
import {
  IMPORTANCE_VERSION,
  LEVELS,
  TIERS,
  EXCLUDED_TIER,
  EVIDENCE_LIFT_MIN,
  EVIDENCE_CORE_MIN,
  parseImportanceTags,
  resolveImportanceWorld,
  gradeImportance,
  labelEntry,
  labelEntries,
  importanceSummary,
  importanceReportLines,
} from '../lib/store/hinge/importance.js'
import { diagReportLines } from '../lib/hub/report.js'
import { buildState } from '../lib/zhongshu/ui/panel.js'
import { resolveConfig, resolvePaths } from '../lib/store/config.js'
import { scanCold, planGc, autoGcAfterCollect, deleteEntries, tombstoneEntry } from '../lib/store/hinge/gc.js'

let tmp
before(() => {
  tmp = mkdtempSync(join(tmpdir(), 'xinhai-t85-'))
})
after(() => {
  rmSync(tmp, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 })
})

let seq = 0
const freshDir = (name) => {
  const dir = join(tmp, `${++seq}-${name}`)
  mkdirSync(dir, { recursive: true })
  return dir
}

// ── 纯函数夹具 ────────────────────────────────────────────────────────────────
const ownerPrivate = (extra = {}) => ({
  entryId: 'e-owner',
  role: 'inbound',
  identity: 'owner',
  sourceKind: 'user',
  text: '主人亲口说的话',
  ...extra,
})
const modelPrivate = (extra = {}) => ({
  entryId: 'e-model',
  role: 'outbound',
  identity: 'model',
  sourceKind: 'model',
  text: '模型回复正文',
  ...extra,
})
const heardGroup = (extra = {}) => ({
  entryId: 'e-heard',
  role: 'inbound',
  identity: 'heard',
  sourceKind: 'qq',
  text: '群友说的话',
  ...extra,
})

// ── 1. 纯函数：基线 / 侧别 / 身份回退 ────────────────────────────────────────

test('T85 纯函数：基线档位（角色 + 身份 + 侧别）逐个信号边界', () => {
  // 主人侧私聊主人亲口话 → important(2)
  const privateOwner = gradeImportance(ownerPrivate(), { world: 'private' })
  assert.equal(privateOwner.level, LEVELS.IMPORTANT)
  assert.equal(privateOwner.key, 'important')
  assert.equal(privateOwner.label, '重要')
  assert.equal(privateOwner.entryId, 'e-owner')
  assert.ok(privateOwner.reasons.some((r) => r.startsWith('base:role=inbound,identity=owner')))

  // 从 frame.scene=private 推侧别，同样 important
  assert.equal(gradeImportance(ownerPrivate(), { frame: { scene: 'private' } }).level, 2)
  // 群聊 / 判不出侧的主人 inbound → normal（保守不抬到重要）
  assert.equal(gradeImportance(ownerPrivate(), { frame: { scene: 'group' } }).level, 1)
  assert.equal(gradeImportance(ownerPrivate(), {}).level, 1)
  // role 不是 inbound（或缺失）的 owner 不享受主人侧 important
  assert.equal(gradeImportance(ownerPrivate({ role: 'outbound' }), { frame: { scene: 'private' } }).level, 1)
  assert.equal(gradeImportance(ownerPrivate({ role: '' }), { frame: { scene: 'private' } }).level, 1)

  // heard / model 基线 normal(1)
  assert.equal(gradeImportance(heardGroup(), { frame: { scene: 'group' } }).level, 1)
  assert.equal(gradeImportance(modelPrivate(), { frame: { scene: 'private' } }).level, 1)
  // 群聊主人侧（world private）的 heard 仍是 normal
  assert.equal(gradeImportance(heardGroup(), { frame: { scene: 'private' } }).level, 1)

  // 低信任 / 非对话来源入站 → low(0)
  for (const identity of ['auto', 'plugin', 'external', 'unknown']) {
    const g = gradeImportance({ entryId: 'e-' + identity, role: 'inbound', identity, sourceKind: identity, text: '内容' }, { world: 'private' })
    assert.equal(g.level, 0, `identity=${identity} 应 low`)
    assert.equal(g.key, 'low')
    assert.equal(g.label, '低')
  }
  // 未知身份但 role=outbound → normal 兜底；未知身份入站仍 low
  assert.equal(gradeImportance({ entryId: 'e-u1', role: 'outbound', identity: 'unknown', text: '有正文' }, { world: 'private' }).level, 1)
  assert.equal(gradeImportance({ entryId: 'e-u2', role: 'inbound', identity: 'unknown', text: '有正文' }, { world: 'private' }).level, 0)

  // 档位 key/label 常量映射正确
  assert.deepEqual(TIERS.map((t) => t.key), ['low', 'normal', 'important', 'core'])
  assert.deepEqual(TIERS.map((t) => t.label), ['低', '常规', '重要', '核心'])
})

test('T85 纯函数：identity 缺失时按 sourceKind 保守回退', () => {
  // user：主人侧 → owner(important)；群聊 / 判不出侧 → heard(normal)
  assert.equal(gradeImportance({ entryId: 'k1', role: 'inbound', identity: '', sourceKind: 'user', text: '话' }, { world: 'private' }).level, 2)
  assert.equal(gradeImportance({ entryId: 'k2', role: 'inbound', identity: null, sourceKind: 'user', text: '话' }, { world: 'group' }).level, 1)
  assert.equal(gradeImportance({ entryId: 'k3', role: 'inbound', sourceKind: 'user', text: '话' }, {}).level, 1)
  // model → normal；qq / wechat → heard(normal)
  assert.equal(gradeImportance({ entryId: 'k4', role: 'outbound', identity: '', sourceKind: 'model', text: '回' }, {}).level, 1)
  assert.equal(gradeImportance({ entryId: 'k5', role: 'inbound', identity: '', sourceKind: 'qq', text: '话' }, { world: 'private' }).level, 1)
  assert.equal(gradeImportance({ entryId: 'k6', role: 'inbound', identity: '', sourceKind: 'wechat', text: '话' }, { world: 'private' }).level, 1)
  // auto / plugin:* / external 类 → low
  for (const sk of ['fish-wake', 'fish', 'proactive', 'auto', 'plugin:foo', 'external', 'quote', 'relay', 'screenshot', 'summary', 'snapshot', 'transcribe']) {
    const g = gradeImportance({ entryId: 'k-' + sk, role: 'inbound', identity: '', sourceKind: sk, text: '话' }, { world: 'private' })
    assert.equal(g.level, 0, `sourceKind=${sk} 应 low`)
  }
  // sourceKind 也认不出 → unknown 入站 low
  const unk = gradeImportance({ entryId: 'k-unk', role: 'inbound', identity: '', sourceKind: '???', text: '话' }, { world: 'private' })
  assert.equal(unk.level, 0)
  assert.ok(unk.reasons.some((r) => r.includes('default')))
})

test('T85 纯函数：会话侧别取值序（entry.channel → frame.channel → frame.scene → unknown）', () => {
  // 解析函数本身
  assert.deepEqual(
    resolveImportanceWorld({ channel: 'qq-private:7' }, { channel: 'qq-group:1', scene: 'group' }),
    { world: 'owner', from: 'entry.channel', entryChannel: 'qq-private:7', frameChannel: 'qq-group:1', scene: 'group' },
  )
  assert.equal(resolveImportanceWorld({ channel: 'qq-group:2' }, { channel: 'qq-private:7', scene: 'private' }).world, 'group')
  assert.equal(resolveImportanceWorld({ channel: '' }, { channel: 'qq-private:7', scene: 'private' }).from, 'frame.channel')
  assert.equal(resolveImportanceWorld({}, { channel: 'qq-group:9', scene: 'group' }).from, 'frame.channel')
  assert.equal(resolveImportanceWorld({}, { channel: '', scene: 'private' }).from, 'frame.scene')
  assert.equal(resolveImportanceWorld({}, { channel: '', scene: 'group' }).from, 'frame.scene')
  assert.equal(resolveImportanceWorld({}, { channel: '', scene: 'unknown' }).world, 'unknown')
  assert.equal(resolveImportanceWorld({ channel: 'qq-groupish:1' }, { scene: 'group' }).from, 'frame.scene')
  // 大小写 / 空白归一只用于比对
  assert.equal(resolveImportanceWorld({ channel: '  QQ-PRIVATE:7  ' }, {}).world, 'owner')

  // 条目级 qq-private 压过群帧 → 主人侧 important
  assert.equal(gradeImportance(ownerPrivate({ channel: 'qq-private:7' }), { frame: { scene: 'group', channel: 'qq-group:1' } }).level, 2)
  // 条目级 qq-group 压过私聊帧 → 群侧 normal
  assert.equal(gradeImportance(ownerPrivate({ channel: 'qq-group:2' }), { frame: { scene: 'private', channel: 'qq-private:7' } }).level, 1)
  // 帧 channel 决定侧别
  assert.equal(gradeImportance(ownerPrivate(), { frame: { scene: 'private', channel: 'qq-group:9' } }).level, 1)
  assert.equal(gradeImportance(ownerPrivate(), { frame: { scene: 'group', channel: 'qq-private:7' } }).level, 2)
  // 认不出的 channel 回退 frame.scene
  assert.equal(gradeImportance(ownerPrivate(), { frame: { scene: 'private', channel: 'weird' } }).level, 2)

  // context.world 显式值归一，并压过帧 / 条目 channel
  assert.equal(gradeImportance(ownerPrivate({ channel: 'qq-group:1' }), { world: 'private' }).level, 2)
  assert.equal(gradeImportance(ownerPrivate(), { world: 'GROUP', frame: { scene: 'private' } }).level, 1)
  assert.equal(gradeImportance(ownerPrivate(), { world: 'owner' }).level, 2)
  assert.equal(gradeImportance(ownerPrivate(), { world: 'guest' }).level, 1)
  assert.equal(gradeImportance(ownerPrivate(), { world: 'nonsense' }).level, 1)
  // 空串 / null 的 context.world 视为未给，退回帧判定
  assert.equal(gradeImportance(ownerPrivate(), { world: '', frame: { scene: 'private' } }).level, 2)
  assert.equal(gradeImportance(ownerPrivate(), { world: null, frame: { scene: 'private' } }).level, 2)
})

// ── 2. 复用证据阈值边界 ───────────────────────────────────────────────────────

test('T85 纯函数（F-05）：历史 recalls / findHits 一律忽略，不抬档也不改 reasons', () => {
  const baseOwner = gradeImportance(ownerPrivate(), { world: 'private' })
  const baseModel = gradeImportance(modelPrivate(), { world: 'private' })
  const extEntry = { entryId: 'e-ext', role: 'inbound', identity: 'external', text: '转述' }
  const baseExt = gradeImportance(extEntry, { world: 'private' })
  assert.equal(baseOwner.level, 2)
  assert.equal(baseModel.level, 1)
  assert.equal(baseExt.level, 0)
  for (const n of [0, 1, 2, 3, 9, 10, 11, 100]) {
    for (const ctx of [
      { world: 'private', recalls: n },
      { world: 'private', findHits: n },
      { world: 'private', recalls: n, findHits: n },
    ]) {
      assert.deepEqual(gradeImportance(ownerPrivate(), ctx), baseOwner, `owner n=${n}`)
      assert.deepEqual(gradeImportance(modelPrivate(), ctx), baseModel, `model n=${n}`)
      assert.deepEqual(gradeImportance(extEntry, ctx), baseExt, `external n=${n}`)
    }
  }
  // 旧实现的取值归一（小数 / 字符串 / 负数 / NaN）也不再有任何作用
  for (const ctx of [
    { world: 'private', recalls: -5, findHits: NaN },
    { world: 'private', recalls: null, findHits: undefined },
    { world: 'private', recalls: 3.9 },
    { world: 'private', findHits: '10' },
  ]) assert.deepEqual(gradeImportance(modelPrivate(), ctx), baseModel)
  assert.ok(baseModel.reasons.some((r) => r.startsWith('feedback:') && r.includes('ignored') && r.includes('历史反馈已忽略')))
  assert.ok(!baseModel.reasons.some((r) => r.startsWith('evidence:')))
  // 历史证据阈值常量保留导出仅为旧导入兼容，不再驱动档位。
  assert.equal(EVIDENCE_LIFT_MIN, 3)
  assert.equal(EVIDENCE_CORE_MIN, 10)
})

// ── 3. 封顶 / 降档 / 空白 / 墓碑 ──────────────────────────────────────────────

test('T85 纯函数（F-05）：非主人侧最多 normal；历史强反馈也抬不到 important / core', () => {
  const groupOwner = gradeImportance(ownerPrivate(), { frame: { scene: 'group' }, recalls: 10, findHits: 10 })
  assert.equal(groupOwner.level, 1)
  const unknownOwner = gradeImportance(ownerPrivate(), { recalls: 10 })
  assert.equal(unknownOwner.level, 1)
  const groupModel = gradeImportance(modelPrivate(), { frame: { scene: 'group' }, recalls: 10 })
  assert.equal(groupModel.level, 1)
  // 主人侧纯结构最多 important；历史强证据不再把它升到 core。
  const owner = gradeImportance(ownerPrivate(), { frame: { scene: 'private' }, recalls: 10 })
  assert.equal(owner.level, 2)
  assert.equal(owner.key, 'important')
  assert.equal(owner.label, '重要')
  const model = gradeImportance(modelPrivate(), { frame: { scene: 'private' }, findHits: 10 })
  assert.equal(model.level, 1)
  for (const g of [groupOwner, unknownOwner, groupModel, owner, model]) {
    assert.notEqual(g.key, 'core')
    assert.ok(!g.reasons.some((r) => r.startsWith('evidence:')))
  }
})

test('T85 纯函数：tags risk / foreignGroup 封顶 normal，缺省与空数组不生效，坏 JSON 不抛', () => {
  // risk 非空：主人侧 important 被压到 normal(1)（历史强证据已无效）
  const riskCore = gradeImportance(ownerPrivate({ tags: JSON.stringify({ risk: ['source', 'attribution'] }) }), { world: 'private', recalls: 10 })
  assert.equal(riskCore.level, 1)
  assert.ok(riskCore.reasons.includes('tag:risk=source+attribution'))
  assert.ok(riskCore.reasons.includes('cap:tag-risk<=normal'))
  // risk 为空数组 / 仅空串不封顶
  for (const tags of [JSON.stringify({ risk: [] }), JSON.stringify({ risk: [''] }), JSON.stringify({ risk: null }), '{}', null, '', '{bad json', '[]', 'null', 123]) {
    const g = gradeImportance(ownerPrivate({ tags }), { world: 'private' })
    assert.equal(g.level, 2, `tags=${String(tags)} 不应改变档位`)
    assert.ok(!g.reasons.some((r) => r.startsWith('cap:tag-risk')))
  }
  // tags 直接给对象也认
  assert.equal(gradeImportance(ownerPrivate({ tags: { risk: ['source'] } }), { world: 'private' }).level, 1)
  // foreignGroup=true：主人侧 important 也封顶 normal(1)；bullets 字符串 'true' 也认
  for (const tags of [{ foreignGroup: true }, JSON.stringify({ foreignGroup: true }), JSON.stringify({ foreignGroup: 'true' })]) {
    const g = gradeImportance(ownerPrivate({ tags }), { world: 'private', recalls: 10 })
    assert.equal(g.level, 1)
    assert.ok(g.reasons.includes('tag:foreignGroup=true'))
    assert.ok(g.reasons.includes('cap:tag-foreignGroup<=normal'))
  }
  // foreignGroup=false 不封顶
  assert.equal(gradeImportance(ownerPrivate({ tags: { foreignGroup: false } }), { world: 'private' }).level, 2)
  // groupEnvelope 只留诊断原因，不额外降 heard 的档
  const env = gradeImportance(heardGroup({ tags: { groupEnvelope: true } }), { frame: { scene: 'group' } })
  assert.equal(env.level, 1)
  assert.ok(env.reasons.includes('tag:groupEnvelope=true'))
  // parseImportanceTags 边界
  assert.deepEqual(parseImportanceTags('{"a":1}'), { a: 1 })
  assert.deepEqual(parseImportanceTags([1, 2]), {})
  assert.deepEqual(parseImportanceTags('bad'), {})
  assert.deepEqual(parseImportanceTags(null), {})
})

test('T85 纯函数：空正文 / 纯空白强制 low（含历史反馈再高、主人亲口）', () => {
  for (const text of ['', '   ', '\n\t  ', '\u3000\u3000']) {
    const g = gradeImportance(ownerPrivate({ text }), { world: 'private', recalls: 10 })
    assert.equal(g.level, 0, `空白正文 ${JSON.stringify(text)} 应 low`)
    assert.ok(g.reasons.some((r) => r.startsWith('blank:text->low')))
    assert.ok(g.reasons.some((r) => r.startsWith('feedback:') && r.includes('历史反馈已忽略')), 'reasons 仍保留已忽略说明')
  }
  // DB 适配层给的 blank=1 同样生效，即使 text 字段缺省
  assert.equal(gradeImportance({ entryId: 'e-b', role: 'outbound', identity: 'model', blank: 1 }, { world: 'private' }).level, 0)
  assert.equal(gradeImportance({ entryId: 'e-b2', role: 'outbound', identity: 'model', blank: true }, { world: 'private' }).level, 0)
  // blank=0 且没有 text 视为非空（避免误伤只测结构信号的调用）
  assert.equal(gradeImportance({ entryId: 'e-b3', role: 'outbound', identity: 'model', blank: 0 }, { world: 'private' }).level, 1)
  // 非空正文（含单个字）不强制 low
  assert.equal(gradeImportance(modelPrivate({ text: '嗯' }), { world: 'private' }).level, 1)
  assert.equal(gradeImportance(ownerPrivate({ text: '好' }), { world: 'private' }).level, 2)
})

test('T85 纯函数：tombstone=1/true 直接 excluded；tombstone=0 正常参与', () => {
  for (const tombstone of [1, true, '1']) {
    const g = gradeImportance(ownerPrivate({ tombstone }), { world: 'private', recalls: 100 })
    assert.equal(g.level, EXCLUDED_TIER.level)
    assert.equal(g.level, -1)
    assert.equal(g.key, 'excluded')
    assert.equal(g.label, '已移除')
    assert.deepEqual(g.reasons, ['tombstone:1->excluded'])
  }
  assert.equal(gradeImportance(ownerPrivate({ tombstone: 0 }), { world: 'private' }).level, 2)
  assert.equal(gradeImportance(ownerPrivate({ tombstone: false }), { world: 'private' }).level, 2)
})

test('T85 纯函数：同输入同输出、不改入参、重复调用幂等', () => {
  const entry = Object.freeze(ownerPrivate({ tags: Object.freeze({ risk: ['source'] }) }))
  const ctx = Object.freeze({ frame: Object.freeze({ scene: 'group', channel: 'qq-group:1' }), recalls: 4, findHits: 1 })
  const before = JSON.stringify(entry)
  const a = gradeImportance(entry, ctx)
  const b = gradeImportance(entry, ctx)
  assert.deepEqual(a, b)
  assert.equal(JSON.stringify(entry), before, '入参不应被改写')
  assert.deepEqual(Object.keys(a).sort(), ['entryId', 'key', 'label', 'level', 'reasons'])
  assert.ok(Array.isArray(a.reasons))
  assert.ok(a.reasons.every((r) => typeof r === 'string' && r.length > 0))
  assert.deepEqual(labelEntry(entry, ctx), a, 'labelEntry 是 gradeImportance 的别名')
  // 同一份输入的 100 次调用一致
  const first = JSON.stringify(gradeImportance(ownerPrivate(), { world: 'private', recalls: 10 }))
  for (let i = 0; i < 100; i++) {
    assert.equal(JSON.stringify(gradeImportance(ownerPrivate(), { world: 'private', recalls: 10 })), first)
  }
  // 空对象 / 非法入参不抛
  assert.doesNotThrow(() => gradeImportance())
  assert.doesNotThrow(() => gradeImportance(null, null))
  assert.equal(gradeImportance(null, null).entryId, '')
})

// ── 4. DB 适配层夹具 ──────────────────────────────────────────────────────────

function openFixture(name) {
  const dir = freshDir(name)
  const dbPath = join(dir, 'frames.db')
  const { db, close } = openDb(dbPath)
  return { db, close, dir, dbPath }
}

function insertFrame(db, { frameId, sessionId, scene = 'private', channel = '', batchId = 'b1', seq = 1, ts = 1733452800000 }) {
  db.prepare(
    `INSERT INTO frames (frameId, sessionId, seq, ts, date, time, scene, channel, title, messageCount, batchId, createdAt)
     VALUES (?, ?, ?, ?, '2026-12-01', '10:00', ?, ?, '', 1, ?, ?)`,
  ).run(frameId, sessionId, seq, ts, scene, channel, batchId, ts)
}

function insertBatch(db, { batchId, sessionId, status = 'committed', ts = 1733452800000 }) {
  db.prepare(
    `INSERT INTO ingest_batches (batchId, sessionId, compactionId, seqRange, status, reason, size, lineCount, createdAt, updatedAt)
     VALUES (?, ?, '', '', ?, '', 1, 1, ?, ?)`,
  ).run(batchId, sessionId, status, ts, ts)
}

function insertEntry(db, o) {
  const e = {
    entryId: o.entryId,
    frameId: o.frameId,
    sessionId: o.sessionId ?? o.frameId,
    seq: o.seq ?? 1,
    role: o.role ?? 'inbound',
    identity: o.identity ?? 'owner',
    sourceKind: o.sourceKind ?? 'user',
    speaker: o.speaker ?? '',
    userId: o.userId ?? '',
    channel: o.channel ?? '',
    text: o.text ?? '',
    tags: o.tags ?? null,
    tombstone: o.tombstone ?? 0,
    chars: o.chars ?? String(o.text ?? '').length,
    ts: o.ts ?? 1733452800000,
    date: o.date ?? '2026-12-01',
    createdAt: o.ts ?? 1733452800000,
  }
  db.prepare(
    `INSERT INTO entries (entryId, frameId, sessionId, seq, role, speaker, userId, identity, sourceKind, channel,
       text, textNorm, tags, topic, date, ts, chars, tombstone, hasThinking, thinkingChars, createdAt)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, ?, ?, ?, ?, 0, 0, ?)`,
  ).run(
    e.entryId, e.frameId, e.sessionId, e.seq, e.role, e.speaker, e.userId, e.identity, e.sourceKind, e.channel,
    e.text, e.text, e.tags, e.date, e.ts, e.chars, e.tombstone, e.createdAt,
  )
}

function seedImportanceDb(db) {
  insertBatch(db, { batchId: 'b1', sessionId: 's-priv' })
  insertFrame(db, { frameId: 'f-priv', sessionId: 's-priv', scene: 'private', channel: '' })
  insertFrame(db, { frameId: 'f-group', sessionId: 's-group', scene: 'group', channel: 'qq-group:123456789', seq: 2 })
  insertFrame(db, { frameId: 'f-group2', sessionId: 's-group2', scene: 'group', channel: 'qq-group:222', seq: 3 })

  const rows = [
    // 主人侧私聊主人亲口 → important
    { entryId: 'a-owner-private', frameId: 'f-priv', sessionId: 's-priv', role: 'inbound', identity: 'owner', sourceKind: 'user', text: '主人私聊原话', seq: 1 },
    // 主人侧模型正文 → normal
    { entryId: 'b-model-private', frameId: 'f-priv', sessionId: 's-priv', role: 'outbound', identity: 'model', sourceKind: 'model', text: '模型回复', seq: 2 },
    // 空白模型壳 → low
    { entryId: 'c-model-blank', frameId: 'f-priv', sessionId: 's-priv', role: 'outbound', identity: 'model', sourceKind: 'model', text: '', seq: 3 },
    // 群聊 heard → normal
    { entryId: 'd-heard-group', frameId: 'f-group', sessionId: 's-group', role: 'inbound', identity: 'heard', sourceKind: 'qq', text: '群友发言', seq: 1 },
    // 群聊 owner inbound 基准 normal
    { entryId: 'e-owner-group', frameId: 'f-group', sessionId: 's-group', role: 'inbound', identity: 'owner', sourceKind: 'user', text: '主人在群里说', seq: 2 },
    // 群聊 + recalls=10：F-05 后历史反馈无效，仍 normal(1)
    { entryId: 'f-owner-group-evidence', frameId: 'f-group', sessionId: 's-group', role: 'inbound', identity: 'owner', sourceKind: 'user', text: '群里被反复召回的话', seq: 3 },
    // 私聊模型 + findTop=10：F-05 后历史反馈无效，仍 normal(1)
    { entryId: 'g-model-private-evidence', frameId: 'f-priv', sessionId: 's-priv', role: 'outbound', identity: 'model', sourceKind: 'model', text: '被反复命中的回复', seq: 4 },
    // 群聊 heard + recalls10 + findTop10：F-05 后仍 normal(1)
    { entryId: 'h-heard-group-evidence', frameId: 'f-group', sessionId: 's-group', role: 'inbound', identity: 'heard', sourceKind: 'qq', text: '群友被反复召回', seq: 4 },
    // external → low
    { entryId: 'i-external-private', frameId: 'f-priv', sessionId: 's-priv', role: 'inbound', identity: 'external', sourceKind: 'external', text: '外部转述', seq: 5 },
    // 主人侧 tags.risk → 封顶 normal
    { entryId: 'j-risk-owner', frameId: 'f-priv', sessionId: 's-priv', role: 'inbound', identity: 'owner', sourceKind: 'user', text: '带风险标的话', tags: JSON.stringify({ risk: ['attribution'] }), seq: 6 },
    // 主人侧 foreignGroup → 封顶 normal
    { entryId: 'k-foreign-owner', frameId: 'f-priv', sessionId: 's-priv', role: 'inbound', identity: 'owner', sourceKind: 'user', text: '别处转来的话', tags: JSON.stringify({ foreignGroup: true }), seq: 7 },
    // 墓碑：默认跳过
    { entryId: 'l-tombstone-owner', frameId: 'f-priv', sessionId: 's-priv', role: 'inbound', identity: 'owner', sourceKind: 'user', text: '已删的话', tombstone: 1, seq: 8 },
    // 条目级 channel 群 → 压过私聊帧，owner 只得 normal
    { entryId: 'm-entry-channel-group', frameId: 'f-priv', sessionId: 's-priv', role: 'inbound', identity: 'owner', sourceKind: 'user', text: '私聊会话里转进来的群话', channel: 'qq-group:999', seq: 9 },
    // 条目级 channel 私聊 → 压过群帧，owner 得 important
    { entryId: 'n-entry-channel-private', frameId: 'f-group2', sessionId: 's-group2', role: 'inbound', identity: 'owner', sourceKind: 'user', text: '群帧里的私聊条', channel: 'qq-private:888', seq: 1 },
  ]
  for (const r of rows) insertEntry(db, r)

  // recalls：f-owner-group-evidence 10 次；h-heard-group-evidence 10 次；d-heard-group 1 次
  const insRecall = db.prepare('INSERT INTO recalls(refType, refId, at) VALUES (?, ?, ?)')
  for (let i = 0; i < 10; i++) {
    insRecall.run('entry', 'f-owner-group-evidence', 1733452800000 + i)
    insRecall.run('entry', 'h-heard-group-evidence', 1733452800000 + i)
  }
  insRecall.run('entry', 'd-heard-group', 1733452800000)
  // 其他 refType 不计入
  insRecall.run('other', 'a-owner-private', 1733452800000)
  insRecall.run('entry', 'l-tombstone-owner', 1733452800000)

  // query_log：9 条正常 find + 1 条同 id 重复，共 10 次命中 g-model-private-evidence；
  // 另有 2 条非 find 记录（不计）、1 条 find 记录命中 h-heard-group-evidence 10 次不现实，给 1 次。
  const insLog = db.prepare("INSERT INTO query_log(at, query, action, hitCount, latencyMs, note, sessionId, side, topIds) VALUES (?, '', ?, 1, 1, '', '', 'owner', ?)")
  for (let i = 0; i < 9; i++) insLog.run(1733452800000 + i, 'find', 'g-model-private-evidence')
  insLog.run(1733452900000, 'find', 'g-model-private-evidence,g-model-private-evidence,other-entry')
  insLog.run(1733452900001, 'find', 'd-heard-group')
  insLog.run(1733452900002, 'list', 'a-owner-private,b-model-private,c-model-blank,e-owner-group')
  insLog.run(1733452900003, 'read', 'a-owner-private')
  insLog.run(1733452900004, 'find', '')
}

// ── 5. DB 适配层行为 ──────────────────────────────────────────────────────────

test('T85 DB（F-05）：labelEntries 只按结构信号聚合，历史 recalls/query_log 不再改档位', () => {
  const { db, close } = openFixture('labels')
  try {
    seedImportanceDb(db)
    const res = labelEntries(db)
    assert.equal(res.version, IMPORTANCE_VERSION)
    assert.equal(res.available, true)
    assert.equal(res.total, 13, '14 条 - 1 墓碑 = 13 条有效标签')
    assert.equal(res.tombstoned, 1)
    assert.equal(res.labels.length, 13)
    assert.deepEqual(res.counts, { core: 0, important: 2, normal: 9, low: 2 })
    // labels 按 entryId 稳定排序
    const ids = res.labels.map((l) => l.entryId)
    assert.deepEqual(ids, [...ids].sort())
    assert.ok(!ids.includes('l-tombstone-owner'), '墓碑默认跳过')

    const byId = Object.fromEntries(res.labels.map((l) => [l.entryId, l]))
    const expectLevel = {
      'a-owner-private': 2,
      'b-model-private': 1,
      'c-model-blank': 0,
      'd-heard-group': 1,
      'e-owner-group': 1,
      'f-owner-group-evidence': 1,
      'g-model-private-evidence': 1,
      'h-heard-group-evidence': 1,
      'i-external-private': 0,
      'j-risk-owner': 1,
      'k-foreign-owner': 1,
      'm-entry-channel-group': 1,
      'n-entry-channel-private': 2,
    }
    for (const [id, level] of Object.entries(expectLevel)) {
      assert.equal(byId[id]?.level, level, `${id} 档位`)
      assert.equal(byId[id]?.key, TIERS[level].key)
      assert.equal(byId[id]?.label, TIERS[level].label)
      assert.ok(Array.isArray(byId[id]?.reasons) && byId[id].reasons.length > 0)
    }
    // 关键诊断：历史反馈只写已忽略，不再有 evidence 抬档 / 封顶痕迹
    for (const id of ['f-owner-group-evidence', 'g-model-private-evidence', 'h-heard-group-evidence']) {
      assert.ok(byId[id].reasons.some((r) => r.startsWith('feedback:') && r.includes('ignored')))
      assert.ok(!byId[id].reasons.some((r) => r.startsWith('evidence:')))
      assert.ok(!byId[id].reasons.includes('cap:non-owner-side<=important'))
    }
    assert.ok(byId['c-model-blank'].reasons.some((r) => r.startsWith('blank:text->low')))
    assert.ok(byId['j-risk-owner'].reasons.includes('cap:tag-risk<=normal'))
    assert.ok(byId['k-foreign-owner'].reasons.includes('cap:tag-foreignGroup<=normal'))
    assert.ok(byId['m-entry-channel-group'].reasons.some((r) => r.includes('entry.channel=qq-group:999')))
    assert.ok(byId['n-entry-channel-private'].reasons.some((r) => r.includes('entry.channel=qq-private:888')))

    // includeTombstones：墓碑以 excluded 占位进 labels，其他计数不变
    const withTomb = labelEntries(db, { includeTombstones: true })
    assert.equal(withTomb.total, 14)
    assert.equal(withTomb.tombstoned, 1)
    assert.equal(withTomb.counts.excluded, 1)
    assert.deepEqual(
      { core: withTomb.counts.core, important: withTomb.counts.important, normal: withTomb.counts.normal, low: withTomb.counts.low },
      res.counts,
    )
    const tombLabel = withTomb.labels.find((l) => l.entryId === 'l-tombstone-owner')
    assert.equal(tombLabel.level, -1)
    assert.equal(tombLabel.key, 'excluded')

    // 幂等：同库重复调用逐字节一致
    const again = labelEntries(db)
    assert.deepEqual(again, res)
  } finally {
    close()
  }
})

test('T85 DB：摘要 / 诊断行 / diag 报告 / 面板 state 可见，且不泄 entryId / 正文 / userId', () => {
  const { db, close } = openFixture('visibility')
  try {
    seedImportanceDb(db)
    db.prepare("UPDATE entries SET userId = 'u-secret-t85', speaker = '昵称秘密' WHERE entryId = 'a-owner-private'").run()
    const summary = importanceSummary(db)
    assert.deepEqual(summary, {
      version: 1,
      available: true,
      total: 13,
      tombstoned: 1,
      counts: { core: 0, important: 2, normal: 9, low: 2 },
    })
    const lines = importanceReportLines(db)
    assert.equal(lines.length, 1)
    assert.match(lines[0], /重要度标签（只读治理标签，不进召回\/GC；v1；条目 13）：核心 0｜重要 2｜常规 9｜低 2（墓碑跳过 1）/)

    // 接入现有 diag 报告：旧三账仍在，重要度在停摆账之后
    const report = diagReportLines(db, { settings: {}, paths: {}, now: 1733452800000 })
    const joined = report.join('\n')
    assert.match(joined, /^房间账：无 rooms$/m)
    assert.match(joined, /枝状态账（命中\/耗时\/状态\/原因；—=无源）：/)
    assert.match(joined, /停摆账（最后\/积压\/状态）：/)
    const iStall = joined.indexOf('停摆账（最后/积压/状态）：')
    const iImp = joined.indexOf('重要度标签（只读治理标签')
    assert.ok(iImp > iStall, '重要度标签行应接在停摆账之后')
    assert.match(joined, /核心 0｜重要 2｜常规 9｜低 2/)

    // 面板只读快照：db.importance 带汇总，无原文 / 身份 / 条目 id
    const dir = freshDir('panel-state')
    const cfg = resolveConfig({})
    const paths = resolvePaths({ dataDir: dir, dshHome: dir })
    const state = buildState({
      cfg,
      paths,
      store: { db },
      storeReason: '',
      registeredTools: [],
      layer: {},
    })
    assert.equal(state.ok, true)
    assert.deepEqual(state.db.importance, summary)
    const serialized = JSON.stringify(state)
    for (const leak of ['a-owner-private', '主人私聊原话', 'u-secret-t85', '昵称秘密', '"sessionId"', '"nickname"', '"content"', '"text"']) {
      assert.ok(!serialized.includes(leak), `面板快照不应泄露 ${leak}`)
    }
    for (const leak of ['a-owner-private', '主人私聊原话', 'u-secret-t85', '昵称秘密']) {
      assert.ok(!joined.includes(leak), `diag 文本不应泄露 ${leak}`)
    }
  } finally {
    close()
  }
})

test('T85 DB：空库 / 无 db / 旧库缺表缺列 降级不抛且只读', () => {
  // 空库（有表无行）
  const { db, close } = openFixture('empty')
  try {
    assert.deepEqual(importanceSummary(db), {
      version: 1, available: true, total: 0, tombstoned: 0, counts: { core: 0, important: 0, normal: 0, low: 0 },
    })
    assert.deepEqual(importanceReportLines(db), ['重要度标签（只读治理标签，不进召回/GC；v1；条目 0）：核心 0｜重要 0｜常规 0｜低 0'])
    assert.equal(labelEntries(db).available, true)
    assert.deepEqual(labelEntries(db).labels, [])
  } finally {
    close()
  }
  // 无 db / 非法 db
  assert.equal(labelEntries(null).available, false)
  assert.equal(labelEntries(undefined).available, false)
  assert.equal(labelEntries({}).available, false)
  assert.deepEqual(importanceReportLines(null), ['重要度标签（只读治理标签，不进召回/GC；v1）：无源'])
  assert.equal(importanceSummary(null).available, false)

  // 极简旧库：只有 entries(entryId, role, identity, text)，无 frames / recalls / query_log / tags / channel
  const raw = new DatabaseSync(':memory:')
  try {
    raw.exec('CREATE TABLE entries (entryId TEXT PRIMARY KEY, role TEXT, identity TEXT, text TEXT)')
    raw.prepare('INSERT INTO entries(entryId, role, identity, text) VALUES (?,?,?,?)').run('e1', 'inbound', 'owner', '主人话')
    raw.prepare('INSERT INTO entries(entryId, role, identity, text) VALUES (?,?,?,?)').run('e2', 'outbound', 'model', '   ')
    const res = labelEntries(raw)
    assert.equal(res.available, true)
    assert.equal(res.total, 2)
    assert.equal(res.labels.find((l) => l.entryId === 'e1').level, 1, '判不出会话侧别按非主人侧封顶，owner 只得 normal')
    assert.equal(res.labels.find((l) => l.entryId === 'e2').level, 0, '空白正文 low')
    assert.deepEqual(res.counts, { core: 0, important: 0, normal: 1, low: 1 })
  } finally {
    raw.close()
  }

  // 只读：调用 labelEntries / summary / reportLines 前后全库行完全一致
  const ro = openFixture('readonly')
  try {
    seedImportanceDb(ro.db)
    const snapshot = () => ({
      entries: ro.db.prepare('SELECT * FROM entries ORDER BY entryId').all(),
      frames: ro.db.prepare('SELECT * FROM frames ORDER BY frameId').all(),
      recalls: ro.db.prepare('SELECT * FROM recalls ORDER BY refType, refId, at').all(),
      queryLog: ro.db.prepare('SELECT * FROM query_log ORDER BY id').all(),
      batches: ro.db.prepare('SELECT * FROM ingest_batches ORDER BY batchId').all(),
      meta: ro.db.prepare('SELECT * FROM meta ORDER BY key').all(),
    })
    const before = JSON.stringify(snapshot())
    labelEntries(ro.db)
    labelEntries(ro.db, { includeTombstones: true })
    importanceSummary(ro.db)
    importanceReportLines(ro.db)
    diagReportLines(ro.db, { settings: {}, paths: {}, now: 1733452800000 })
    assert.equal(JSON.stringify(snapshot()), before, '重要度标签全过程不得写入任何表')
  } finally {
    ro.close()
  }
})

// ── 6. GC 行为前后不变 ────────────────────────────────────────────────────────

const DAY = 24 * 60 * 60 * 1000
// autoGcAfterCollect 内部用真实 Date.now() 算 cutoff，冷存 mtime 必须贴着当下造。
const GC_NOW = Date.now()

function makeColdSession(coldDir, sid, size, mtimeMs) {
  const dir = join(coldDir, sid)
  mkdirSync(dir, { recursive: true })
  const file = join(dir, 'session.v4.jsonl.zstd')
  writeFileSync(file, Buffer.alloc(size, 'x'))
  writeFileSync(join(dir, 'reasoning.jsonl'), '')
  utimesSync(dir, new Date(mtimeMs), new Date(mtimeMs))
  utimesSync(file, new Date(mtimeMs), new Date(mtimeMs))
  utimesSync(join(dir, 'reasoning.jsonl'), new Date(mtimeMs), new Date(mtimeMs))
}

function buildGcWorld(name) {
  const dir = freshDir(name)
  const dbPath = join(dir, 'frames.db')
  const coldDir = join(dir, 'cold')
  mkdirSync(coldDir, { recursive: true })
  const { db, close } = openDb(dbPath)
  insertBatch(db, { batchId: 'b-old', sessionId: 's-old', ts: GC_NOW })
  insertBatch(db, { batchId: 'b-new', sessionId: 's-new', ts: GC_NOW })
  insertFrame(db, { frameId: 'f-old', sessionId: 's-old', scene: 'group', channel: 'qq-group:100', batchId: 'b-old', ts: GC_NOW })
  insertFrame(db, { frameId: 'f-new', sessionId: 's-new', scene: 'private', channel: 'qq-private:200', batchId: 'b-new', ts: GC_NOW })
  insertEntry(db, { entryId: 'e-old-owner', frameId: 'f-old', sessionId: 's-old', seq: 1, role: 'inbound', identity: 'owner', sourceKind: 'user', text: '旧会话主人话', ts: GC_NOW, date: '2026-11-01' })
  insertEntry(db, { entryId: 'e-old-model', frameId: 'f-old', sessionId: 's-old', seq: 2, role: 'outbound', identity: 'model', sourceKind: 'model', text: '旧会话回复', ts: GC_NOW, date: '2026-11-01' })
  insertEntry(db, { entryId: 'e-new-owner', frameId: 'f-new', sessionId: 's-new', seq: 1, role: 'inbound', identity: 'owner', sourceKind: 'user', text: '新会话主人话', ts: GC_NOW, date: '2026-12-01' })
  insertEntry(db, { entryId: 'e-new-model', frameId: 'f-new', sessionId: 's-new', seq: 2, role: 'outbound', identity: 'model', sourceKind: 'model', text: '新会话回复', ts: GC_NOW, date: '2026-12-01' })
  const insRecall = db.prepare('INSERT INTO recalls(refType, refId, at) VALUES (?, ?, ?)')
  for (let i = 0; i < 5; i++) insRecall.run('entry', 'e-old-owner', GC_NOW + i)
  for (let i = 0; i < 2; i++) insRecall.run('entry', 'e-new-owner', GC_NOW + i)
  db.prepare("INSERT INTO sidecar(entryId, frameId, type, verdict, refs, topic, updatedAt) VALUES ('e-old-owner','f-old','judge','hold','[]','',?)").run(GC_NOW)
  db.prepare("INSERT INTO query_log(at, query, action, hitCount, latencyMs, note, sessionId, side, topIds) VALUES (?, '', 'find', 2, 1, '', '', 'owner', ?)").run(GC_NOW, 'e-new-model,e-new-owner')
  db.prepare("INSERT INTO query_log(at, query, action, hitCount, latencyMs, note, sessionId, side, topIds) VALUES (?, '', 'find', 1, 1, '', '', 'owner', ?)").run(GC_NOW + 1, 'e-new-model')
  // 旧会话冷存 30KB（30 天前）；新会话冷存 16KB（1 天前）
  makeColdSession(coldDir, 's-old', 30 * 1024, GC_NOW - 30 * DAY)
  makeColdSession(coldDir, 's-new', 16 * 1024, GC_NOW - 1 * DAY)
  return { db, close, dir, dbPath, coldDir }
}

const normalizeCold = (rows) => rows.map((r) => ({ sessionId: r.sessionId, size: r.size, mtimeMs: r.mtimeMs, files: r.files }))
const normalizePlan = (plan) => ({
  totalBytes: plan.totalBytes,
  releasedBytes: plan.releasedBytes,
  candidates: plan.candidates.map((c) => ({
    sessionId: c.sessionId, size: c.size, mtimeMs: c.mtimeMs, files: c.files, entryCount: c.entryCount, frameCount: c.frameCount,
  })),
})
const gcTableSnapshot = (db) => ({
  entries: db.prepare('SELECT entryId, sessionId, tombstone, role, identity, text FROM entries ORDER BY entryId').all(),
  frames: db.prepare('SELECT frameId, sessionId, scene, channel, batchId FROM frames ORDER BY frameId').all(),
  batches: db.prepare('SELECT batchId, sessionId, status FROM ingest_batches ORDER BY batchId').all(),
  recalls: db.prepare('SELECT refType, refId, at FROM recalls ORDER BY refType, refId, at').all(),
  sidecar: db.prepare('SELECT entryId, frameId, type, verdict FROM sidecar ORDER BY entryId').all(),
  queryLog: db.prepare('SELECT id, action, hitCount, topIds FROM query_log ORDER BY id').all(),
})

test('T85 GC 不变性：同一夹具，打过重要度标签与未打标签的 GC 计划/自动清理/级联删除/墓碑结果完全一致', () => {
  const control = buildGcWorld('gc-control')
  const labeled = buildGcWorld('gc-labeled')
  try {
    // 实验组：先反复计算重要度（只读），并确认读后库不变
    const beforeLabels = JSON.stringify(gcTableSnapshot(labeled.db))
    const lbl1 = labelEntries(labeled.db)
    const lbl2 = labelEntries(labeled.db)
    assert.deepEqual(lbl2, lbl1, '重要度标签复算幂等')
    // F-05：e-old-owner 群聊主人 base normal（recalls=5 不再抬档）；e-new-owner 主人侧 important；两 model normal
    assert.deepEqual(importanceSummary(labeled.db).counts, { core: 0, important: 1, normal: 3, low: 0 })
    importanceReportLines(labeled.db)
    diagReportLines(labeled.db, { settings: {}, paths: { cold: labeled.coldDir }, now: GC_NOW })
    assert.equal(JSON.stringify(gcTableSnapshot(labeled.db)), beforeLabels, '打标签过程本身不改库')

    // 1) planGc：日期条件与大小条件两套口径都与对照组一致
    const rowsControl = scanCold(control.coldDir)
    const rowsLabeled = scanCold(labeled.coldDir)
    assert.deepEqual(normalizeCold(rowsLabeled), normalizeCold(rowsControl))
    const planByAgeC = planGc(rowsControl, control.db, { olderThanDays: 7, now: GC_NOW })
    const planByAgeL = planGc(rowsLabeled, labeled.db, { olderThanDays: 7, now: GC_NOW })
    assert.deepEqual(normalizePlan(planByAgeL), normalizePlan(planByAgeC))
    assert.deepEqual(planByAgeC.candidates.map((c) => c.sessionId), ['s-old'], '日期条件只选旧会话')
    const planBySizeC = planGc(rowsControl, control.db, { maxBytesMb: 0.02, now: GC_NOW })
    const planBySizeL = planGc(rowsLabeled, labeled.db, { maxBytesMb: 0.02, now: GC_NOW })
    assert.deepEqual(normalizePlan(planBySizeL), normalizePlan(planBySizeC))
    assert.deepEqual(planBySizeC.candidates.map((c) => c.sessionId), ['s-old'], '大小条件从最旧开始剪，只剪旧会话')
    // planGc 本身只读
    assert.equal(JSON.stringify(gcTableSnapshot(labeled.db)), beforeLabels)

    // 2) autoGcAfterCollect：自动档只删冷存旧目录、不删库条目；两边结果与剩余目录一致
    const autoC = autoGcAfterCollect(control.db, { cold: control.coldDir }, { autoGcEnabled: true, gcOlderDays: 7, gcMaxBytesMb: 0 }, {})
    const autoL = autoGcAfterCollect(labeled.db, { cold: labeled.coldDir }, { autoGcEnabled: true, gcOlderDays: 7, gcMaxBytesMb: 0 }, {})
    assert.deepEqual(autoL, autoC)
    assert.deepEqual(autoL, { ran: true, removed: 1, releasedBytes: 30 * 1024, candidates: 1 })
    for (const w of [control, labeled]) {
      assert.equal(existsSync(join(w.coldDir, 's-old')), false)
      assert.equal(existsSync(join(w.coldDir, 's-new')), true)
      assert.equal(Number(w.db.prepare('SELECT COUNT(*) c FROM entries').get().c), 4, '自动清冷存不删库内条目')
    }
    assert.equal(JSON.stringify(gcTableSnapshot(labeled.db)), beforeLabels, '自动清冷存后实验组库内条目仍与标签前一致')

    // 3) deleteEntries：级联删旧会话，两边返回计数与剩余表一致
    const delC = deleteEntries(control.db, ['s-old'])
    const delL = deleteEntries(labeled.db, ['s-old'])
    assert.deepEqual(delL, delC)
    assert.equal(delL.entries, 2)
    assert.equal(delL.frames, 1)
    assert.equal(delL.batches, 1)
    assert.equal(delL.recalls, 5)
    assert.equal(delL.sidecar, 1)
    assert.deepEqual(JSON.parse(JSON.stringify(gcTableSnapshot(labeled.db))), JSON.parse(JSON.stringify(gcTableSnapshot(control.db))))
    assert.deepEqual(labeled.db.prepare('SELECT entryId FROM entries ORDER BY entryId').all().map((r) => r.entryId), ['e-new-model', 'e-new-owner'])

    // 4) tombstoneEntry：单条墓碑结果两边一致，且与重要度标签无关
    const tombC = tombstoneEntry(control.db, 'e-new-model')
    const tombL = tombstoneEntry(labeled.db, 'e-new-model')
    assert.deepEqual(tombL, tombC)
    assert.equal(tombL.tombstoned, true)
    assert.equal(tombL.already, false)
    assert.deepEqual(JSON.parse(JSON.stringify(gcTableSnapshot(labeled.db))), JSON.parse(JSON.stringify(gcTableSnapshot(control.db))))
    // 墓碑后重要度标签：excluded 不计入档位分布
    const afterTomb = labelEntries(labeled.db)
    assert.equal(afterTomb.tombstoned, 1)
    assert.equal(afterTomb.total, 1)
    assert.equal(afterTomb.labels[0].entryId, 'e-new-owner')
  } finally {
    control.close()
    labeled.close()
  }
})