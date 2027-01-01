import '../support/hub-store.mjs'
/**
 * t152-private-owner-mix.test.mjs —— 2026-12-28 R-06 修订：
 * private 会话未显式给身份时，凭 committed 入站证据补认主：
 * 唯一 owner，或 owner + 仅带群信封的 heard（旧群回放残留）。
 * heard 无信封、混入其他身份、群世界、显式非 owner 身份都仍按 guest。
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { openDb } from '../lib/store/raw/db/db.js'
import { parseSession } from '../lib/store/hinge/process/parse.js'
import { ingestSession } from '../lib/store/hinge/index.js'
import { unwrapBridge } from '../lib/store/hinge/process/text.js'
import { audienceOf, audienceOfSession, SIDE } from '../lib/hub/audience.js'
import { runAction } from '../lib/hub/actions.js'
import { BudgetTracker } from '../lib/hub/budget.js'
import { DEFAULTS } from '../lib/store/config.js'

const TS = 1766900000000
const line = (o) => JSON.stringify(o)
const ge = (speaker, gid, msg) => `## 群里有人跟你说话\n\n_ ${speaker}在群里说：\n【群聊提醒】群号:${gid}(群聊)\n${msg}`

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

function setup(dbDir) {
  const dbPath = join(dbDir, 'frames.db')
  const h = openDb(dbPath)
  const mixedId = 'session-mixed'
  const mixed = parseSession(sessionText({
    id: mixedId,
    title: '跟示例主人说话',
    turns: [
      '## 这次\n\n## 他跟你说话了\n\n会话:private:1000000001\n主人私聊一句',
      ge('示例群友甲', '1000000002', '群里的旧回放'),
    ],
  }), { id: mixedId })
  ingestSession(h.db, mixed, {}, { unwrapBridge: (t) => unwrapBridge(t) })
  const otherId = 'session-other'
  const other = parseSession(sessionText({
    id: otherId,
    title: '别的会话',
    turns: ['别的会话里的主人旧话'],
  }), { id: otherId })
  ingestSession(h.db, other, {}, { unwrapBridge: (t) => unwrapBridge(t) })
  return { h, dbPath, mixedId, otherId }
}

test('私聊 owner + 群信封 heard：无显式身份时认 owner，且能经溯流翻到别的会话', () => {
  const dir = mkdtempSync(join(tmpdir(), 'xinhai-t152-pos-'))
  try {
    const { h, dbPath, mixedId, otherId } = setup(dir)
    try {
      const exec = { agent: { session: { header: { id: mixedId, title: '跟示例主人说话' }, agentPreset: 'standard' } } }
      const liveAud = audienceOf(exec, 'C:/fish/home', new Map(), {}, h.db)
      assert.equal(liveAud.world, 'private')
      assert.equal(liveAud.side, SIDE.OWNER, '私聊 live 路径应凭库内证据补认 owner')
      const sessAud = audienceOfSession({ dbPath, sessionId: mixedId, cwd: 'C:/fish/home' })
      assert.equal(sessAud.side, SIDE.OWNER, '库内会话受众同样认 owner')

      const res = runAction(
        h.db,
        'list',
        { cwd: 'C:/fish/home', session: otherId, __audience: liveAud },
        new BudgetTracker(DEFAULTS.budget),
      )
      assert.equal(res.ok, true)
      assert.match(res.text, /别的会话里的主人旧话/, '主人侧跨会话可见')
    } finally { h.close() }
  } finally { rmSync(dir, { recursive: true, force: true }) }
})

test('负向：无信封 heard / 其他身份 / 群世界 / 显式非 owner 身份都不补认 owner', () => {
  const dir = mkdtempSync(join(tmpdir(), 'xinhai-t152-neg-'))
  try {
    const { h, dbPath, mixedId } = setup(dir)
    try {
      const exec = { agent: { session: { header: { id: mixedId, title: '跟示例主人说话' }, agentPreset: 'standard' } } }
      assert.equal(audienceOfSession({ dbPath, sessionId: mixedId, cwd: 'C:/fish/home' }).side, SIDE.OWNER)
      // 显式非 owner 身份不被库内证据覆盖
      const explicitHeard = { agent: { session: { header: { id: mixedId, identity: 'heard' } } } }
      assert.equal(audienceOf(explicitHeard, 'C:/fish/home', new Map(), {}, h.db).side, SIDE.GUEST)

      // 去掉群信封 tag 的 heard 不能当无害回放
      h.db.prepare("UPDATE entries SET tags = NULL WHERE sessionId = ? AND identity = 'heard'").run(mixedId)
      assert.equal(audienceOf(exec, 'C:/fish/home', new Map(), {}, h.db).side, SIDE.GUEST)
      assert.equal(audienceOfSession({ dbPath, sessionId: mixedId, cwd: 'C:/fish/home' }).side, SIDE.GUEST)

      // 恢复群信封 tag，再混入 external：不认主
      h.db.prepare("UPDATE entries SET tags = '{\"groupEnvelope\":true}' WHERE sessionId = ? AND identity = 'heard'").run(mixedId)
      assert.equal(audienceOf(exec, 'C:/fish/home', new Map(), {}, h.db).side, SIDE.OWNER)
      h.db.prepare("INSERT INTO entries(entryId,frameId,sessionId,seq,role,identity,sourceKind,text,textNorm,tombstone) SELECT 'mix-external',frameId,sessionId,999,'inbound','external','external','外部转述','外部转述',0 FROM entries WHERE sessionId=? LIMIT 1").run(mixedId)
      assert.equal(audienceOf(exec, 'C:/fish/home', new Map(), {}, h.db).side, SIDE.GUEST)

      // 即使有 owner + 群信封 heard，群世界仍一律 guest
      h.db.prepare("DELETE FROM entries WHERE entryId = 'mix-external'").run()
      h.db.prepare("UPDATE frames SET scene = 'group', channel = 'qq-group:1000000002' WHERE sessionId = ?").run(mixedId)
      assert.equal(audienceOf(exec, 'C:/fish/home', new Map(), {}, h.db).side, SIDE.GUEST)
    } finally { h.close() }
  } finally { rmSync(dir, { recursive: true, force: true }) }
})