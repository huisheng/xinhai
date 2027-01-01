import '../support/hub-store.mjs'
/**
 * T-scene-guest-gate：外人侧群证据门的统一出口回归。
 *
 * 同会话 mixed：只有带 groupEnvelope 的 heard 条目 A 可见；无 GE 的 heard B/C 在
 * list / find / read（含 around 上下文）/ quote 邻接 / state / readBlock 一律不可见。
 * 唯一 GE 打墓碑后，会话仍受 GE 管住，绝不回族 scene=group 的 legacy 兜底。
 */
import { test, before, after } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { openDb } from '../lib/store/raw/db/db.js'
import { parseSession } from '../lib/store/hinge/process/parse.js'
import { ingestSession } from '../lib/store/hinge/index.js'
import { runAction, guestGroupEvidence, guestVisible } from '../lib/hub/actions.js'
import { buildAudience } from '../lib/hub/audience.js'
import { BudgetTracker } from '../lib/hub/budget.js'
import { DEFAULTS } from '../lib/store/config.js'
import { upsertBlockNotes as putBlockNotes } from '../lib/store/hinge/derive/block-notes.js'

let tmp
before(() => { tmp = mkdtempSync(join(tmpdir(), 'xinhai-scene-guest-gate-')) })
after(() => { rmSync(tmp, { recursive: true, force: true }) })

const TS = 1733452800000
const SID = 'qqb-g-gate'
const line = (obj) => JSON.stringify(obj)
const budget = () => new BudgetTracker(DEFAULTS.budget)

function buildMultiTurn(id, turns) {
  const out = [line({ type: 'session', id, createdAt: TS, cwd: 'C:/x', agentPreset: 'desktop', data: {} })]
  let seq = 1
  turns.forEach((t, i) => {
    const turn = i + 1
    out.push(line({ type: 'turn/start', seq: seq++, time: TS + i * 3000, data: { turn } }))
    out.push(line({
      type: 'user/message', seq: seq++, time: TS + i * 3000 + 1000,
      data: { source: { kind: 'user' }, content: [{ type: 'text', text: t.user }] },
    }))
    out.push(line({
      type: 'assistant/message', seq: seq++, time: TS + i * 3000 + 2000,
      data: { turn, message: { content: [{ type: 'text', text: t.assistant }] } },
    }))
  })
  return parseSession(out.join('\n'), { id })
}

const TURNS = [
  { user: '星桥暗号乙的海雾片段', assistant: '回乙：海雾已记下' },
  { user: '星桥暗号甲的灯塔原话', assistant: '回甲：灯塔已答' },
  { user: '星桥暗号丙的峡谷片段', assistant: '回丙：峡谷收到' },
]

function entryIdOf(db, text) {
  const row = db.prepare("SELECT entryId FROM entries WHERE textNorm LIKE ? ORDER BY seq LIMIT 1").get(`%${text}%`)
  assert.ok(row, `夹具条目应存在：${text}`)
  return row.entryId
}

function seedMixed(name, { groupEnvelope = true, scene = 'group' } = {}) {
  const opened = openDb(join(tmp, name))
  const db = opened.db
  ingestSession(db, buildMultiTurn(SID, TURNS))
  db.prepare("UPDATE frames SET scene = ? WHERE sessionId = ?").run(scene, SID)
  db.prepare("UPDATE entries SET identity = 'heard' WHERE sessionId = ?").run(SID)
  const a = entryIdOf(db, '星桥暗号甲')
  const b = entryIdOf(db, '星桥暗号乙')
  const c = entryIdOf(db, '星桥暗号丙')
  if (groupEnvelope) db.prepare("UPDATE entries SET tags = ? WHERE entryId = ?").run('{"groupEnvelope":true}', a)
  const count = Number(db.prepare("SELECT COUNT(*) AS c FROM entries WHERE sessionId = ? AND tombstone = 0 AND textNorm != ''").get(SID).c)
  return { ...opened, ids: { a, b, c }, count }
}

const guestAudience = buildAudience({ side: 'guest', sessionId: SID, scene: 'group', cwd: 'C:/x' })
const guest = { cwd: 'C:/x', __audience: guestAudience }
const findCfg = { relevance: { minScore: 0 } }
const findGuest = (db, q = '星桥') => runAction(db, 'find', { ...guest, query: q, limit: 50 }, budget(), findCfg)

test('统一 guestVisible：显式 GE 可给；legacy 需有会话集合；装载失败 fail-closed；tombstone 不露出', () => {
  const row = { sessionId: SID, identity: 'heard', scene: 'group', tombstone: 0, groupEnvelope: 0 }
  assert.equal(guestVisible(row, guestAudience), false, '没有会话集合时不走 legacy 兜底')
  assert.equal(guestGroupEvidence(row, null), false)
  assert.equal(guestVisible(row, guestAudience, new Set()), true, '整间确无 GE 的纯 scene=group 老数据仍走 legacy')
  assert.equal(guestVisible({ ...row, scene: 'private', groupEnvelope: 1 }, guestAudience), true, '显式 GE 不依赖 scene')
  assert.equal(guestGroupEvidence({ ...row, groupEnvelope: 1 }, null), true, '逐条 GE 不依赖会话集合')
  assert.equal(guestVisible({ ...row, groupEnvelope: 1 }, guestAudience, new Set([SID])), true, '受 GE 管的会话里明确带 GE 的行仍给')
  assert.equal(guestVisible({ ...row, groupEnvelope: 1, tombstone: 1 }, guestAudience, new Set()), false, 'tombstone 永不作可见条目')
})

test('mixed group：list / find / read / state 同口径，A 可见，无 GE 的 heard B/C 不可见', () => {
  const { db, close, ids, count } = seedMixed('mixed-main.db')
  try {
    const list = runAction(db, 'list', { ...guest, limit: 50 }, budget())
    assert.equal(list.ok, true)
    assert.equal(list.total, 1)
    assert.equal(list.hits, 1)
    assert.match(list.text, /星桥暗号甲/)
    assert.doesNotMatch(list.text, /星桥暗号乙|星桥暗号丙|回甲：灯塔已答/)

    const find = findGuest(db)
    assert.equal(find.ok, true)
    assert.equal(find.total, 1)
    assert.deepEqual(find.hits.map((h) => h.entryId), [ids.a])
    assert.equal(find.exitDropped, undefined)
    assert.doesNotMatch(find.text, /星桥暗号乙|星桥暗号丙/)

    const readA = runAction(db, 'read', { ...guest, entry: ids.a, around: 2 }, budget())
    assert.equal(readA.ok, true)
    assert.match(readA.text, /星桥暗号甲/)
    assert.doesNotMatch(readA.text, /【上一轮】|【下一轮】/, 'R-16：相邻帧没有可见条目时不挂空轮标签')
    assert.doesNotMatch(readA.text, /星桥暗号乙|星桥暗号丙|回乙：海雾已记下|回甲：灯塔已答|回丙：峡谷收到/)

    for (const around of [1, -1]) {
      const dirRead = runAction(db, 'read', { ...guest, entry: ids.a, around }, budget())
      assert.equal(dirRead.ok, true)
      assert.match(dirRead.text, /星桥暗号甲/)
      assert.doesNotMatch(dirRead.text, /星桥暗号乙|星桥暗号丙|回乙：海雾已记下|回甲：灯塔已答|回丙：峡谷收到/,
        `around=${around} 的 read 上下文不得漏无 GE 的 heard`)
    }

    for (const [who, id] of [['乙', ids.b], ['丙', ids.c]]) {
      const hiddenRead = runAction(db, 'read', { ...guest, entry: id }, budget())
      assert.equal(hiddenRead.ok, false, `read ${who} 应拒`)
      assert.equal(hiddenRead.text, '', `read ${who} 不应回正文`)
    }

    const stateA = runAction(db, 'state', { ...guest, entry: ids.a }, budget())
    assert.equal(stateA.ok, true)
    for (const id of [ids.b, ids.c]) {
      const hiddenState = runAction(db, 'state', { ...guest, entry: id }, budget())
      assert.equal(hiddenState.ok, false, '无 GE 的 heard 不能 state 成功')
      assert.equal(hiddenState.text, '')
    }

    // 主人/无 audience：所有原始条目照旧可见，群证据门不改非 guest 结果。
    const ownerList = runAction(db, 'list', { cwd: 'C:/x', limit: 50 }, budget())
    assert.equal(ownerList.ok, true)
    assert.equal(ownerList.total, count)
    const ownerFind = runAction(db, 'find', { cwd: 'C:/x', query: '星桥', limit: 50 }, budget(), findCfg)
    assert.equal(ownerFind.ok, true)
    assert.equal(ownerFind.total, 3)
    const ownerReadB = runAction(db, 'read', { cwd: 'C:/x', entry: ids.b, around: 2 }, budget())
    assert.equal(ownerReadB.ok, true)
    assert.match(ownerReadB.text, /星桥暗号乙/)
    const ownerStateB = runAction(db, 'state', { cwd: 'C:/x', entry: ids.b }, budget())
    assert.equal(ownerStateB.ok, true)
  } finally {
    close()
  }
})

test('quote 邻接上下文不漏：同帧隐藏邻居的正文不出现，主命中只有 A', () => {
  const { db, close, ids } = seedMixed('mixed-quote.db')
  try {
    const sameFrameHidden = db.prepare(
      "SELECT text FROM entries WHERE frameId = (SELECT frameId FROM entries WHERE entryId = ?) AND entryId != ? AND tombstone = 0",
    ).all(ids.a, ids.a).map((r) => String(r.text || ''))
    assert.ok(sameFrameHidden.some((t) => t.includes('回甲：灯塔已答')), '夹具要求：同帧存在隐藏邻居，才能验证 quote 邻接')

    const hit = runAction(db, 'quote', { ...guest, query: '星桥暗号甲的灯塔原话' }, budget())
    assert.equal(hit.ok, true)
    assert.equal(hit.total, 1)
    assert.match(hit.text, /星桥暗号甲/)
    assert.doesNotMatch(hit.text, /回甲：灯塔已答|星桥暗号乙|星桥暗号丙/)

    const hiddenQuote = runAction(db, 'quote', { ...guest, query: '星桥暗号乙' }, budget())
    assert.equal(hiddenQuote.ok, true)
    assert.equal(hiddenQuote.total, 0)
    assert.equal(hiddenQuote.hits.length, 0)
  } finally {
    close()
  }
})

test('唯一 GE 墓碑后：会话仍受 GE 管住，list/find/read/quote/state 一律不扩容给 B/C', () => {
  const { db, close, ids } = seedMixed('mixed-tombstone.db')
  try {
    db.prepare('UPDATE entries SET tombstone = 1 WHERE entryId = ?').run(ids.a)
    const list = runAction(db, 'list', { ...guest, limit: 50 }, budget())
    assert.equal(list.total, 0)
    assert.equal(list.hits, 0)
    assert.doesNotMatch(list.text, /星桥暗号甲|星桥暗号乙|星桥暗号丙/)

    const find = findGuest(db)
    assert.equal(find.total, 0)
    assert.equal(find.hits.length, 0)
    assert.doesNotMatch(find.text, /星桥暗号甲|星桥暗号乙|星桥暗号丙/)

    for (const id of [ids.a, ids.b, ids.c]) {
      assert.equal(runAction(db, 'read', { ...guest, entry: id }, budget()).ok, false)
      assert.equal(runAction(db, 'state', { ...guest, entry: id }, budget()).ok, false)
    }
    const quoteB = runAction(db, 'quote', { ...guest, query: '星桥暗号乙' }, budget())
    assert.equal(quoteB.ok, true)
    assert.equal(quoteB.total, 0)
    assert.equal(quoteB.hits.length, 0)
  } finally {
    close()
  }
})

test('legacy 纯 group 会话：没有任何 GE 时，仍按 f.scene=group 原行为放行', () => {
  const { db, close, ids, count } = seedMixed('legacy-no-ge.db', { groupEnvelope: false })
  try {
    const ge = Number(db.prepare('SELECT COUNT(*) AS c FROM entries WHERE json_extract(tags, \'$.groupEnvelope\') = 1').get().c)
    assert.equal(ge, 0, '夹具应无任何 GE')
    const list = runAction(db, 'list', { ...guest, limit: 50 }, budget())
    assert.equal(list.ok, true)
    assert.equal(list.total, count, '整间无 GE 的老群房照旧整间放行')
    const find = findGuest(db)
    assert.equal(find.ok, true)
    assert.equal(find.total, 3)
    assert.equal(runAction(db, 'read', { ...guest, entry: ids.b }, budget()).ok, true)
    assert.equal(runAction(db, 'state', { ...guest, entry: ids.b }, budget()).ok, true)
  } finally {
    close()
  }
})

test('readBlock：同一块里的可见 A 保留，无 GE 的 heard B 不可见；全隐藏块仍中性', () => {
  const { db, close, ids } = seedMixed('mixed-block.db')
  try {
    putBlockNotes(db, [
      { entryId: ids.b, blockId: 'qqb-g-gate#visible', session: SID, topic: '混合块', date: '2026-12-16', size: 2 },
      { entryId: ids.a, blockId: 'qqb-g-gate#visible', session: SID, topic: '混合块', date: '2026-12-16', size: 2 },
      { entryId: ids.c, blockId: 'qqb-g-gate#hidden', session: SID, topic: '隐藏块', date: '2026-12-16', size: 1 },
    ])
    const visible = runAction(db, 'read', { ...guest, block: 'qqb-g-gate#visible' }, budget())
    assert.equal(visible.ok, true)
    assert.equal(visible.hits, 1)
    assert.equal(visible.total, 1)
    assert.match(visible.text, /星桥暗号甲/)
    assert.doesNotMatch(visible.text, /星桥暗号乙|星桥暗号丙/)

    const hidden = runAction(db, 'read', { ...guest, block: 'qqb-g-gate#hidden' }, budget())
    assert.equal(hidden.ok, false)
    assert.equal(hidden.text, '')
    assert.equal(hidden.note, '这块不在心海里（或已撤回）。')

    const owner = runAction(db, 'read', { cwd: 'C:/x', block: 'qqb-g-gate#visible' }, budget())
    assert.equal(owner.ok, true)
    assert.equal(owner.hits, 2, 'owner 块回放不受 guest 门影响')
    assert.match(owner.text, /星桥暗号乙/)
  } finally {
    close()
  }
})
