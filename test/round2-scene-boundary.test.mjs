import '../support/hub-store.mjs'
/**
 * round2-scene-boundary：第二轮审阅 F-02/F-03/F-04/F-11/F-12 的定向回归。
 * 只建临时库，不碰活库。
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
import { buildAudience } from '../lib/hub/audience.js'
import { BudgetTracker } from '../lib/hub/budget.js'
import { DEFAULTS } from '../lib/store/config.js'
import { upsertBlockNotes as putBlockNotes } from '../lib/store/hinge/derive/block-notes.js'

let tmp
let dbSeq = 0
before(() => { tmp = mkdtempSync(join(tmpdir(), 'xinhai-round2-scene-boundary-')) })
after(() => { rmSync(tmp, { recursive: true, force: true }) })

const TS = 1733452800000
const line = (obj) => JSON.stringify(obj)
const budget = () => new BudgetTracker(DEFAULTS.budget)
const findCfg = { relevance: { minScore: 0 } }
const ge = '{"groupEnvelope":true}'

function freshDb(label) {
  return openDb(join(tmp, `${label}-${++dbSeq}.db`))
}

/** 一轮一条 user；涉及可见性时不在夹具里混入 assistant 噪声。 */
function userOnlySession(id, texts) {
  const out = [line({ type: 'session', id, createdAt: TS, cwd: 'C:/x', agentPreset: 'desktop', data: {} })]
  texts.forEach((text, i) => {
    out.push(line({ type: 'turn/start', seq: i * 2 + 1, time: TS + i * 60000, data: { turn: i + 1 } }))
    out.push(line({ type: 'user/message', seq: i * 2 + 2, time: TS + i * 60000 + 1000,
      data: { source: { kind: 'user' }, content: [{ type: 'text', text }] } }))
  })
  return parseSession(out.join('\n'), { id })
}

function seed(db, id, texts) {
  ingestSession(db, userOnlySession(id, texts))
}

function entryOf(db, needle) {
  const row = db.prepare('SELECT entryId, frameId, seq FROM entries WHERE textNorm LIKE ? ORDER BY ts LIMIT 1').get(`%${needle}%`)
  assert.ok(row, `夹具条目应存在：${needle}`)
  return row
}

function guestArgs(sid, { blacklist = [] } = {}) {
  return {
    cwd: 'C:/x',
    __audience: buildAudience({ side: 'guest', sessionId: sid, scene: 'group', cwd: 'C:/x', blacklist }),
  }
}

function makePendingBatch(db, sid, entryRow, label) {
  const batchId = `r2-pending-${label}`
  const now = Date.now()
  db.prepare(`INSERT INTO ingest_batches(batchId,sessionId,status,reason,size,lineCount,createdAt,updatedAt)
    VALUES(?,?,?,?,?,?,?,?)`).run(batchId, sid, 'pending', 'round2 fixture', 1, 1, now, now)
  db.prepare('UPDATE frames SET batchId = ? WHERE frameId = ?').run(batchId, entryRow.frameId)
  return batchId
}

test('F-02 sessions：汇总与首句只由 isVisible 过的可见行产生（GE + 黑名单）', () => {
  const { db, close } = freshDb('f02')
  try {
    const sid = 'r2-sessions'
    const texts = ['无标记首句不应外显', '黑名单拦下的第二条', '最终可见的第三条正文']
    seed(db, sid, texts)
    db.prepare("UPDATE frames SET scene = 'group' WHERE sessionId = ?").run(sid)
    db.prepare("UPDATE entries SET identity = 'heard' WHERE sessionId = ?").run(sid)
    const rows = texts.map((t) => entryOf(db, t))
    db.prepare('UPDATE entries SET tags = ? WHERE entryId = ?').run(ge, rows[1].entryId)
    db.prepare('UPDATE entries SET tags = ? WHERE entryId = ?').run(ge, rows[2].entryId)
    db.prepare('UPDATE entries SET userId = ? WHERE entryId = ?').run('r2-blocked', rows[1].entryId)

    const g = runAction(db, 'sessions', guestArgs(sid, { blacklist: ['r2-blocked'] }), budget())
    assert.equal(g.ok, true)
    assert.equal(g.total, 1, '被黑名单/null 群证据挡下的条不能让会话计数变大')
    assert.equal(g.hits, 1)
    assert.match(g.text, /1条\/1轮/)
    assert.match(g.text, /最终可见的第三条正文/)
    assert.doesNotMatch(g.text, /无标记首句不应外显|黑名单拦下的第二条/)

    const own = runAction(db, 'sessions', { cwd: 'C:/x' }, budget())
    assert.equal(own.ok, true)
    assert.equal(own.total, 1)
    assert.match(own.text, /3条\/3轮/, 'owner 不受 guest 门影响')
    assert.match(own.text, /无标记首句不应外显/)
  } finally {
    close()
  }
})

test('F-03 quote：scanned 在 isVisible 后累加；guest 不返回 cost.hidden', () => {
  const { db, close } = freshDb('f03')
  try {
    const sid = 'r2-quote-cost'
    const texts = ['银月验证句·藏甲', '银月验证句·藏乙', '银月验证句·可见丙']
    seed(db, sid, texts)
    db.prepare("UPDATE frames SET scene = 'group' WHERE sessionId = ?").run(sid)
    db.prepare("UPDATE entries SET identity = 'heard' WHERE sessionId = ?").run(sid)
    const rows = texts.map((t) => entryOf(db, t))
    for (const r of rows) db.prepare('UPDATE entries SET tags = ? WHERE entryId = ?').run(ge, r.entryId)
    db.prepare('UPDATE entries SET userId = ? WHERE entryId = ?').run('r2-blocked', rows[0].entryId)
    db.prepare('UPDATE entries SET mentionedUserIds = ? WHERE entryId = ?').run(JSON.stringify(['r2-blocked']), rows[1].entryId)

    const g = runAction(db, 'quote', { ...guestArgs(sid, { blacklist: ['r2-blocked'] }), query: '银月验证句' }, budget())
    assert.equal(g.ok, true)
    assert.equal(g.matched, 1)
    assert.equal(g.total, 1)
    assert.equal(g.cost.scanned, 1, '黑名单挡下的两条不能进 scanned')
    assert.equal(Object.hasOwn(g.cost, 'hidden'), false, 'guest 不返回 cost.hidden')
    assert.match(g.text, /银月验证句·可见丙/)
    assert.doesNotMatch(g.text, /藏甲|藏乙/)

    const own = runAction(db, 'quote', { cwd: 'C:/x', query: '银月验证句', limit: 50 }, budget())
    assert.equal(own.ok, true)
    assert.equal(own.matched, 3)
    assert.equal(own.cost.scanned, 3)
    assert.equal(own.cost.hidden, 0)
  } finally {
    close()
  }
})

test('F-04 guest：list/find/read/readBlock 不出帧标题或块主题；owner 照旧', () => {
  const { db, close } = freshDb('f04')
  try {
    const sid = 'r2-guest-meta'
    const blockId = 'r2-meta-block'
    const secretTitle = '秘钥帧标题OMEGA'
    const secretTopic = '秘钥块主题OMEGA'
    const texts = ['元数据夹具隐藏前文', '元数据夹具可见正文']
    seed(db, sid, texts)
    db.prepare("UPDATE frames SET scene = 'group', title = ? WHERE sessionId = ?").run(secretTitle, sid)
    db.prepare("UPDATE entries SET identity = 'heard' WHERE sessionId = ?").run(sid)
    const visible = entryOf(db, '元数据夹具可见正文')
    db.prepare('UPDATE entries SET tags = ? WHERE entryId = ?').run(ge, visible.entryId)
    putBlockNotes(db, [{ entryId: visible.entryId, blockId, session: sid, topic: secretTopic, date: '2026-12-16', size: 1 }])
    const g = guestArgs(sid)

    const gl = runAction(db, 'list', { ...g, limit: 50 }, budget())
    assert.equal(gl.ok, true)
    assert.equal(gl.total, 1)
    assert.doesNotMatch(gl.text, /OMEGA/, 'guest list 不展示 frame.title')
    assert.match(gl.text, /元数据夹具可见正文/)
    const ol = runAction(db, 'list', { cwd: 'C:/x', limit: 50 }, budget())
    assert.match(ol.text, /秘钥帧标题OMEGA/, 'owner list 仍展示标题')

    const gf = runAction(db, 'find', { ...g, query: '元数据夹具可见正文', limit: 20 }, budget(), findCfg)
    assert.equal(gf.ok, true)
    assert.ok(gf.total >= 1)
    assert.doesNotMatch(gf.text, /OMEGA/, 'guest find 不展示块主题')
    for (const h of gf.hits) {
      assert.equal(h.title, '', 'guest 结构化 hits 不带 frame.title')
      assert.ok(h.block, '块号注记仍可用于继续定位')
      assert.equal(h.block.topic, undefined, 'guest 命中 block 不带 topic')
    }
    const of = runAction(db, 'find', { cwd: 'C:/x', query: '元数据夹具可见正文', limit: 20 }, budget(), findCfg)
    assert.match(of.text, /秘钥块主题OMEGA/, 'owner find 仍展示块主题')

    const gr = runAction(db, 'read', { ...g, entry: visible.entryId }, budget())
    assert.equal(gr.ok, true)
    assert.doesNotMatch(gr.text, /OMEGA/, 'guest read 条头不展示 frame.title')
    assert.match(gr.text, /元数据夹具可见正文/)
    const or = runAction(db, 'read', { cwd: 'C:/x', entry: visible.entryId }, budget())
    assert.match(or.text, /秘钥帧标题OMEGA/, 'owner read 仍展示条头标题')

    const gb = runAction(db, 'read', { ...g, block: blockId }, budget())
    assert.equal(gb.ok, true)
    assert.equal(gb.hits, 1)
    assert.doesNotMatch(gb.text, /OMEGA/, 'guest readBlock 不展示 meta.topic')
    assert.match(gb.text, /元数据夹具可见正文/)
    const ob = runAction(db, 'read', { cwd: 'C:/x', block: blockId }, budget())
    assert.match(ob.text, /秘钥块主题OMEGA/, 'owner readBlock 仍展示 meta.topic')
  } finally {
    close()
  }
})

test('F-11 quote：超过 gateK=8 时 limit=3 仍返回全部匹配中最新 3 条', () => {
  const { db, close } = freshDb('f11')
  try {
    const sid = 'r2-quote-order'
    const texts = Array.from({ length: 12 }, (_, i) => `灯塔暗语第${String(i + 1).padStart(2, '0')}条原话`)
    seed(db, sid, texts)
    const expected = db.prepare('SELECT entryId FROM entries WHERE sessionId = ? ORDER BY ts DESC LIMIT 3').all(sid).map((r) => r.entryId)
    assert.equal(expected.length, 3)
    const r = runAction(db, 'quote', { query: '灯塔暗语', limit: 3 }, budget(), { relevance: { quoteHitGate: 8 } })
    assert.equal(r.ok, true)
    assert.equal(r.gated, true)
    assert.equal(r.matched, 12)
    assert.equal(r.total, 12)
    assert.equal(r.hits.length, 3)
    assert.equal(r.truncated, undefined, 'gated 分支原来不返回 truncated，口径不变')
    assert.deepEqual(r.hits.map((h) => h.entryId), expected, '应选时间最新的 3 条，不是先拿到的 8 条里再排')
    assert.match(r.text, /灯塔暗语第12条原话/) 
    assert.doesNotMatch(r.text, /灯塔暗语第01条原话/)
  } finally {
    close()
  }
})

test('F-12 read/state：id 与数字回退都看不到未提交批条目，邻轮也不串入', () => {
  const { db, close } = freshDb('f12-read-state')
  try {
    const sid = 'r2-committed'
    const texts = ['上一轮已提交正文ALPHA', '本轮已提交目标正文BETA', '下一轮未提交正文GAMMA']
    seed(db, sid, texts)
    const prev = entryOf(db, '上一轮已提交正文')
    const target = entryOf(db, '本轮已提交目标正文')
    const pending = entryOf(db, '下一轮未提交正文')
    makePendingBatch(db, sid, pending, 'read-state')

    const aroundRead = runAction(db, 'read', { cwd: 'C:/x', entry: target.entryId, around: 2 }, budget())
    assert.equal(aroundRead.ok, true)
    assert.match(aroundRead.text, /上一轮已提交正文ALPHA/)
    assert.match(aroundRead.text, /本轮已提交目标正文BETA/)
    assert.doesNotMatch(aroundRead.text, /未提交正文GAMMA|【下一轮】/, '邻轮不能带出未提交帧')

    const byId = runAction(db, 'read', { cwd: 'C:/x', entry: pending.entryId }, budget())
    assert.equal(byId.ok, false, '未提交条目按 id read 应视作不存在')
    assert.equal(byId.text, '')
    const bySeq = runAction(db, 'read', { cwd: 'C:/x', entry: String(pending.seq), session: sid }, budget())
    assert.equal(bySeq.ok, false, '未提交条目按 session+数字 seq 回退也不可读')
    assert.equal(bySeq.text, '')

    const stId = runAction(db, 'state', { cwd: 'C:/x', entry: pending.entryId }, budget())
    assert.equal(stId.ok, false, '未提交条目按 id state 应拒绝')
    const stSeq = runAction(db, 'state', { cwd: 'C:/x', entry: String(pending.seq), session: sid }, budget())
    assert.equal(stSeq.ok, false, '未提交条目按数字回退 state 应拒绝')
    const stTarget = runAction(db, 'state', { cwd: 'C:/x', entry: String(target.seq), session: sid }, budget())
    assert.equal(stTarget.ok, true, '已提交目标的数字回退仍正常')
  } finally {
    close()
  }
})

test('F-12 readBlock：只回已提交块行；仅含未提交条目的块当作不存在', () => {
  const { db, close } = freshDb('f12-block')
  try {
    const sid = 'r2-committed-block'
    const texts = ['块内已提交正文BETA', '块内未提交正文GAMMA']
    seed(db, sid, texts)
    const target = entryOf(db, '块内已提交正文')
    const pending = entryOf(db, '块内未提交正文')
    makePendingBatch(db, sid, pending, 'block')
    putBlockNotes(db, [
      { entryId: target.entryId, blockId: 'r2-block-mixed', session: sid, topic: '混合块', date: '2026-12-16', size: 2 },
      { entryId: pending.entryId, blockId: 'r2-block-mixed', session: sid, topic: '混合块', date: '2026-12-16', size: 2 },
      { entryId: pending.entryId, blockId: 'r2-block-pending-only', session: sid, topic: '未提交块', date: '2026-12-16', size: 1 },
    ])

    const mixed = runAction(db, 'read', { cwd: 'C:/x', block: 'r2-block-mixed' }, budget())
    assert.equal(mixed.ok, true)
    assert.equal(mixed.hits, 1)
    assert.match(mixed.text, /块内已提交正文BETA/)
    assert.doesNotMatch(mixed.text, /未提交正文GAMMA/)
    assert.doesNotMatch(mixed.text, /映射 2 条/, '块元计数也不把未提交映射算进去')

    const pendingOnly = runAction(db, 'read', { cwd: 'C:/x', block: 'r2-block-pending-only' }, budget())
    assert.equal(pendingOnly.ok, false, '未提交块不能被 readBlock 当成存在')
    assert.doesNotMatch(pendingOnly.text, /未提交正文GAMMA/)
  } finally {
    close()
  }
})
