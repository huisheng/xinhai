import '../support/hub-store.mjs'
/**
 * T-137 两级取：可见性裁决在折叠 / 分页之前（search 的 visible 选项）。
 *
 * 验收口径（对应待办 T-137）：
 *  ① 主人侧逐条一致 —— 不传 visible 与传"全放行"必须位次、集合、total 全同；
 *  ② 外人侧只许多、不许少 —— 判掉的不进页、不进 total，且不可见代表不得把同簇可见条折掉；
 *  ③ total 不再虚高 —— total 只数放行的条目。
 */

import { test, before, after } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { openDb } from '../lib/store/raw/db/db.js'
import { parseSession } from '../lib/store/hinge/process/parse.js'
import { ingestSession } from '../lib/store/hinge/index.js'
import { search } from '../lib/hub/scan/exact.js'
import { entryVisible, buildAudience, SIDE, TIERS } from '../lib/hub/audience.js'
import { ALL_FEATURES_ON } from '../lib/store/config.js'

let tmp
let db
const ids = {}

before(() => {
  tmp = mkdtempSync(join(tmpdir(), 'xinhai-twostage-'))
  db = openDb(join(tmp, 'frames.db')).db

  const TS = 1733452800000
  const line = (obj) => JSON.stringify(obj)
  const frame = (sid, cwd) => line({ type: 'session', id: sid, createdAt: TS, cwd, agentPreset: 'desktop', data: {} })
  const userMsg = (seq, text, time) =>
    line({ type: 'user/message', seq, time, data: { source: { kind: 'user' }, content: [{ type: 'text', text }] } })

  const sess = (sid, cwd, texts) =>
    [
      frame(sid, cwd),
      line({ type: 'turn/start', seq: 1, time: TS, data: { turn: 1 } }),
      ...texts.flatMap((t, i) => [userMsg(2 + i * 2, t, TS + 1000 * (i + 1))]),
    ].join('\n')

  // 两个群会话 + 一个私聊会话：同一查询词「环带」在三个会话都命中，可见性各不相同。
  ingestSession(db, parseSession(sess('session-G1', 'C:/g', ['环带在群里说过一次', '环带又在群里说了一次', '环带第三次']), { id: 'session-G1' }))
  ingestSession(db, parseSession(sess('session-G2', 'C:/g2', ['环带在另一个群里说过']), { id: 'session-G2' }))
  ingestSession(db, parseSession(sess('session-P', 'C:/p', ['环带在私聊里说过']), { id: 'session-P' }))

  db.prepare("UPDATE frames SET scene='group' WHERE sessionId IN ('session-G1','session-G2')").run()
  db.prepare("UPDATE frames SET scene='private' WHERE sessionId = 'session-P'").run()
  db.prepare("UPDATE entries SET identity='heard' WHERE sessionId IN ('session-G1','session-G2')").run()
  db.prepare("UPDATE entries SET identity='owner' WHERE sessionId = 'session-P'").run()

  const rows = db.prepare("SELECT entryId, sessionId FROM entries WHERE textNorm LIKE '%环带%' ORDER BY ts").all()
  for (const r of rows) ids[`${r.sessionId}:${r.entryId}`] = r.entryId
  ids.g1 = rows.filter((r) => r.sessionId === 'session-G1').map((r) => r.entryId)
  ids.g2 = rows.filter((r) => r.sessionId === 'session-G2').map((r) => r.entryId)
  ids.p = rows.filter((r) => r.sessionId === 'session-P').map((r) => r.entryId)
})

after(() => {
  db?.close()
  rmSync(tmp, { recursive: true, force: true })
})

test('① 主人侧：不传 visible 与全放行，位次 / 集合 / total 全同', () => {
  const a = search(db, '环带', { limit: 20, features: ALL_FEATURES_ON })
  const b = search(db, '环带', { limit: 20, features: ALL_FEATURES_ON, visible: () => true })
  assert.equal(a.total, b.total)
  assert.deepEqual(a.hits.map((h) => h.entryId), b.hits.map((h) => h.entryId))
})

test('② 外人侧：判掉的条目既不进页也不进 total', () => {
  const audience = buildAudience({ side: SIDE.GUEST, sessionId: 'session-G1', scene: 'group', cwd: 'C:/g', userId: '' })
  const visible = (c) => c.scene === 'group' && entryVisible(c, audience)

  const all = search(db, '环带', { limit: 20, features: ALL_FEATURES_ON })
  const guest = search(db, '环带', { limit: 20, features: ALL_FEATURES_ON, visible })

  // 私聊条目被裁掉，群内条目保留。
  assert.ok(guest.total < all.total)
  assert.equal(guest.total, guest.hits.length)
  assert.ok(guest.hits.every((h) => h.scene === 'group'))
  assert.ok(guest.hits.every((h) => h.sessionId === 'session-G1'))
  assert.ok(!guest.hits.some((h) => ids.p.includes(h.entryId)))
})

test('② 页配额不被不可见条目占：limit=2 仍给出 2 条可见', () => {
  const audience = buildAudience({ side: SIDE.GUEST, sessionId: 'session-G1', scene: 'group', cwd: 'C:/g', userId: '' })
  const visible = (c) => c.scene === 'group' && entryVisible(c, audience)
  const guest = search(db, '环带', { limit: 2, features: ALL_FEATURES_ON, visible })
  assert.equal(guest.hits.length, 2)
  assert.ok(guest.hits.every((h) => h.scene === 'group'))
})

test('③ 黑名单：本人发言在外人侧被裁掉', () => {
  const uid = 'u-black'
  db.prepare("UPDATE entries SET userId = ? WHERE entryId = ?").run(uid, ids.g2[0])
  const audience = buildAudience({ side: SIDE.GUEST, sessionId: 'session-G2', scene: 'group', cwd: 'C:/g2', userId: uid, blacklist: [uid] })
  assert.equal(audience.tier, TIERS.BLACKLIST)
  const visible = (c) => c.scene === 'group' && entryVisible(c, audience)
  const guest = search(db, '环带', { limit: 20, features: ALL_FEATURES_ON, visible })
  assert.ok(!guest.hits.some((h) => h.entryId === ids.g2[0]))
  db.prepare("UPDATE entries SET userId = '' WHERE entryId = ?").run(ids.g2[0])
})

test('③ 白名单：本人别群发言跨群可见，别人的别群发言仍不可见', () => {
  const uid = 'u-white'
  db.prepare("UPDATE entries SET userId = ? WHERE entryId = ?").run(uid, ids.g2[0])
  const audience = buildAudience({ side: SIDE.GUEST, sessionId: 'session-G1', scene: 'group', cwd: 'C:/g', userId: uid, whitelist: [uid] })
  assert.equal(audience.tier, TIERS.WHITELIST)
  const visible = (c) => c.scene === 'group' && entryVisible(c, audience)
  const guest = search(db, '环带', { limit: 20, features: ALL_FEATURES_ON, visible })
  assert.ok(guest.hits.some((h) => h.entryId === ids.g2[0]))
  assert.ok(guest.hits.every((h) => h.sessionId !== 'session-P'))
  db.prepare("UPDATE entries SET userId = '' WHERE entryId = ?").run(ids.g2[0])
})

test('② 先裁后折：不可见代表不得把同簇可见条折掉', () => {
  // 同会话正文完全相同 → 同龄簇；把簇里高分那条改成外人不可见（identity=model），低分那条仍是 heard。
  const g1 = ids.g1
  assert.ok(g1.length >= 2)
  const twin = db
    .prepare(`SELECT entryId FROM entries WHERE sessionId='session-G1' AND entryId != ? ORDER BY ts ASC LIMIT 1`)
    .get(g1[0])
  const high = g1[0]
  db.prepare("UPDATE entries SET textNorm = (SELECT textNorm FROM entries WHERE entryId = ?) WHERE entryId = ?").run(high, twin.entryId)
  // 直接给两条同一个簇号，模拟入库折叠前提。
  db.prepare("UPDATE entries SET clusterId = 'c-twin' WHERE entryId IN (?, ?)").run(high, twin.entryId)
  db.prepare("UPDATE entries SET identity = 'model' WHERE entryId = ?").run(high)

  const audience = buildAudience({ side: SIDE.GUEST, sessionId: 'session-G1', scene: 'group', cwd: 'C:/g', userId: '' })
  const visible = (c) => c.scene === 'group' && entryVisible(c, audience)
  const guest = search(db, '环带', { limit: 20, features: ALL_FEATURES_ON, visible })
  assert.ok(guest.hits.some((h) => h.entryId === twin.entryId), '同簇里可见的那条必须还在')
  assert.ok(!guest.hits.some((h) => h.entryId === high), '不可见代表不许出现')
})
