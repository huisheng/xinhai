import '../support/hub-store.mjs'
/**
 * t151-scene-private-compat.test.mjs —— 2026-12-27 场次只由来源定后的兼容：
 * 示例房甲这类「私聊来源 + 多位群说话人」会话回到 private / qq-private 后，
 * 观隙/花园的 seamAllow 点名群例外仍认可旧式「点名群 ≥2 位具名说话人」证据（仅限原规则场景）。
 */
import { test, before, after } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, mkdirSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { openDb } from '../lib/store/raw/db/db.js'
import { parseSession } from '../lib/store/hinge/process/parse.js'
import { ingestSession } from '../lib/store/hinge/index.js'
import { unwrapBridge } from '../lib/store/hinge/process/text.js'
import {
  audienceOfSession, sessionGroupEnvelopeEvidence, seamAllowPrivateSessionHit, SIDE,
} from '../lib/hub/audience.js'
import { buildGardenTool } from '../lib/garden/index.js'

const TS = 1766100000000
const line = (obj) => JSON.stringify(obj)
let tmp
before(() => { tmp = mkdtempSync(join(tmpdir(), 'xinhai-t151-compat-')) })
after(() => { rmSync(tmp, { recursive: true, force: true }) })

function sessionText({ id, title, turns }) {
  const out = [
    line({ type: 'session', id, createdAt: TS, cwd: 'C:/fish/home', agentPreset: 'standard', data: {} }),
    line({ type: 'session/title', seq: 1, time: TS, data: { title } }),
  ]
  let seq = 2
  turns.forEach((t, i) => {
    const base = TS + i * 10000
    out.push(line({ type: 'turn/start', seq: seq++, time: base, data: { turn: i + 1 } }))
    out.push(line({ type: 'user/message', seq: seq++, time: base + 1000, data: { source: { kind: 'user' }, content: [{ type: 'text', text: t }] } }))
    out.push(line({ type: 'assistant/message', seq: seq++, time: base + 2000, data: { turn: i + 1, message: { content: [{ type: 'text', text: '在。' }] } } }))
  })
  return out.join('\n')
}

const ge = (speaker, gid, msg) => `## 群里有人跟你说话\n\n_ ${speaker}在群里说：\n【群聊提醒】群号:${gid}(群聊)\n${msg}`

test('场次 private 后 seamAllow 兼容只认点名群 ≥2 位具名说话人；示例房甲花园可写、别屋仍拒', async () => {
  const dir = join(tmp, 'compat')
  const echoDir = join(dir, '示例房甲')
  const neighborDir = join(dir, '隔壁')
  mkdirSync(echoDir, { recursive: true })
  mkdirSync(neighborDir, { recursive: true })
  const dbFile = join(dir, 'frames.db')
  const h = openDb(dbFile)
  const sid = 'session-echo-mixed'
  try {
    const parsed = parseSession(sessionText({
      id: sid,
      title: '跟示例主人说话',
      turns: [
        ge('示例群友甲', '1000000002', '晚上好'),
        ge('示例群友乙', '1000000002', '在忙吗'),
      ],
    }), { id: sid })
    assert.equal(parsed.session.scene, 'private')
    assert.equal(parsed.session.channel, '')
    ingestSession(h.db, parsed, {}, { unwrapBridge: (t) => unwrapBridge(t) })

    const ev = sessionGroupEnvelopeEvidence(dbFile, sid)
    assert.ok(ev)
    assert.equal(ev.groups.get('1000000002')?.size, 2)
    assert.equal(seamAllowPrivateSessionHit({ dbPath: dbFile, sessionId: sid, allow: ['1000000002'] }), true)
    assert.equal(seamAllowPrivateSessionHit({ dbPath: dbFile, sessionId: sid, allow: ['999999999'] }), false, '没点名的群不算')
    assert.equal(seamAllowPrivateSessionHit({ dbPath: dbFile, sessionId: sid, allow: [] }), false, '空名单不算')

    const boardPath = join(dir, 'garden', 'board.md')
    const config = {
      rooms: [{ name: '示例房甲', cwd: echoDir }, { name: '隔壁', cwd: neighborDir }],
      garden: { path: boardPath },
      seam: { seamAllow: ['1000000002'] },
    }
    const tool = buildGardenTool({ getConfig: () => config, paths: { db: dbFile } })
    const echoWrite = await tool.execute({ action: 'write', text: '示例房甲兼容写' }, { agent: { session: { header: { id: sid, cwd: echoDir } } } })
    assert.equal(echoWrite.ok, true, echoWrite.error || '示例房甲应沿用群例外放行')
    const neighborWrite = await tool.execute({ action: 'write', text: '越权写' }, { agent: { session: { header: { id: sid, cwd: neighborDir } } } })
    assert.equal(neighborWrite.ok, false, '同群但不是示例房甲屋仍拒')
    assert.equal(neighborWrite.error, '花园不是给客人的')
  } finally {
    h.close()
  }
})

test('示例房乙私有例外：点名群单人信封 + 有主人入站证据 → 花园可写；无主人证据或别屋仍拒', async () => {
  const dir = join(tmp, 'liushui')
  const liuDir = join(dir, '示例房乙')
  const neighborDir = join(dir, '隔壁')
  mkdirSync(liuDir, { recursive: true })
  mkdirSync(neighborDir, { recursive: true })
  const dbFile = join(dir, 'frames.db')
  const h = openDb(dbFile)
  try {
    const sid = 'session-liu-mixed'
    const parsed = parseSession(sessionText({
      id: sid,
      title: '示例房乙',
      turns: ['主人私聊一句', ge('他', '1000000002', '群里的回放')],
    }), { id: sid })
    assert.equal(parsed.session.scene, 'private')
    ingestSession(h.db, parsed, {}, { unwrapBridge: (t) => unwrapBridge(t) })
    assert.equal(seamAllowPrivateSessionHit({ dbPath: dbFile, sessionId: sid, allow: ['1000000002'], minSpeakers: 1, requireOwner: true }), true)
    // 让受众门因混入其他身份保持 guest，确保这里走的是「示例房乙私有例外」而不是 owner 直通
    h.db.prepare("INSERT INTO entries(entryId,frameId,sessionId,seq,role,identity,sourceKind,text,textNorm,tombstone) SELECT 'liu-external',frameId,sessionId,999,'inbound','external','external','外部转述','外部转述',0 FROM entries WHERE sessionId=? LIMIT 1").run(sid)
    assert.equal(audienceOfSession({ dbPath: dbFile, sessionId: sid, cwd: liuDir, rooms: [{ name: '示例房乙', cwd: liuDir }] }).side, SIDE.GUEST)

    const boardPath = join(dir, 'garden', 'board.md')
    const config = {
      rooms: [{ name: '示例房乙', cwd: liuDir }, { name: '示例房甲', cwd: neighborDir }],
      garden: { path: boardPath },
      seam: { seamAllow: ['1000000002'] },
    }
    const tool = buildGardenTool({ getConfig: () => config, paths: { db: dbFile } })
    const write = await tool.execute({ action: 'write', text: '示例房乙例外写' }, { agent: { session: { header: { id: sid, cwd: liuDir } } } })
    assert.equal(write.ok, true, write.error || '示例房乙有主人入站证据应放行')
    // 同一会话放到别的屋（此处以示例房甲屋为反例）不享受示例房乙例外
    const wrongRoom = await tool.execute({ action: 'write', text: '越权写' }, { agent: { session: { header: { id: sid, cwd: neighborDir } } } })
    assert.equal(wrongRoom.ok, false)

    // 只有群信封、没有任何主人入站条目的会话 → 不命中（requireOwner）
    const sidNoOwner = 'session-liu-no-owner'
    const noOwner = parseSession(sessionText({
      id: sidNoOwner,
      title: '示例房乙',
      turns: [ge('他', '1000000002', '只有群里的回放')],
    }), { id: sidNoOwner })
    ingestSession(h.db, noOwner, {}, { unwrapBridge: (t) => unwrapBridge(t) })
    assert.equal(seamAllowPrivateSessionHit({ dbPath: dbFile, sessionId: sidNoOwner, allow: ['1000000002'], minSpeakers: 1, requireOwner: true }), false)
  } finally {
    h.close()
  }
})

test('单人群信封（不满足旧式 ≥2 位说话人）不享受 seamAllow 私有场次兼容', () => {
  const dbFile = join(tmp, 'single.db')
  const h = openDb(dbFile)
  try {
    const sid = 'session-single-ge'
    const parsed = parseSession(sessionText({
      id: sid,
      title: '跟示例主人说话',
      turns: [
        '## 这次\n\n## 他跟你说话了\n\n会话:private:1000000001\n在吗',
        ge('示例群友甲', '1000000002', '晚上好'),
      ],
    }), { id: sid })
    assert.equal(parsed.session.scene, 'private')
    ingestSession(h.db, parsed, {}, { unwrapBridge: (t) => unwrapBridge(t) })
    assert.equal(seamAllowPrivateSessionHit({ dbPath: dbFile, sessionId: sid, allow: ['1000000002'] }), false)
  } finally {
    h.close()
  }
})