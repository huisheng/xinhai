/**
 * t151-recalc.test.mjs —— T-151 一次性重算脚本（scripts/t151-recalc.mjs）的副本验收。
 *
 * 在临时目录里造一份「T-151 修前被整屋升级污染」的小帧库 + 冷存会话文件，验证：
 *   1) 默认 dry-run 不写库、不建备份；
 *   2) --apply 先备份 frames.db.bak-scene-<时间戳>，再在单事务里改 frames.scene/channel、entries.channel 与 inbound identity/tags；
 *   3) 单人回放式群信封（aaaa1111 / bbbb2222 型）帧场景 group → private、渠道 qq-group → 私聊证据（无证据则空），
 *      信封条保留 heard + groupEnvelope 审计 tag + qq-group 渠道，其余 inbound 回 owner，失效的未复核 attribution 风险清掉，
 *      条目渠道按条回填，正文 / speaker 不动；
 *   4) 多人真群信封也不再升整场（示例房甲 cccc 口径）：场次保持来源 private、渠道回 qq-private，信封条各自 qq-group；
 *   5) 再跑一次是幂等的（0 变更、不建第二份备份）；缺冷存的会话跳过、保持原样。
 */

import { test, before, after } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, readdirSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { zstdCompressSync } from 'node:zlib'
import { DatabaseSync } from 'node:sqlite'
import { openDb } from '../lib/store/raw/db/db.js'
import { parseSession } from '../lib/store/hinge/process/parse.js'
import { recalc } from '../scripts/t151-recalc.mjs'

const TS = 1766100000000
const line = (obj) => JSON.stringify(obj)
const GROUP_ENVELOPE = (speaker, gid, msg) =>
  `## 这次\n\n## 群里有人跟你说话\n\n（这是外部群聊，不是他私下跟你说话。这里的话不算"他来找过你"。回一句就行，不想回也可以不回。）\n\n${speaker}在群里说：\n【群聊提醒】群号:${gid}(群聊)\n${msg}\n\n回一句给群里。`

function buildSession({ id, title, turns }) {
  const out = [
    line({ type: 'session', id, createdAt: TS, cwd: 'C:/fish/home', agentPreset: 'standard' }),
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

/** 按「修前」污染状态手插：帧 scene=group、channel=qq-group:<pollutedGroup>；entries.channel 留 NULL（旧迁移）；
 *  inbound identity=heard、缺 speaker 的记 attribution 风险。 */
function insertPolluted(db, parsed, { pollutedScene = 'group', pollutedGroup = '1000000003', allHeard = true } = {}) {
  const frameIns = db.prepare(
    `INSERT INTO frames (frameId, sessionId, seq, ts, date, time, cwd, scene, channel, title, messageCount, createdAt)
     VALUES (?,?,?,?,?,?,?,?,?,?,?,?)`,
  )
  const ins = db.prepare(
    `INSERT INTO entries (entryId, frameId, sessionId, seq, role, speaker, userId, identity, sourceKind, channel, text, textNorm, tags, date, ts, chars, textHash, createdAt)
     VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
  )
  for (const f of parsed.frames) {
    frameIns.run(f.frameId, parsed.session.id, f.seq ?? 0, f.ts ?? TS, f.date ?? '', f.time ?? '', parsed.session.cwd, pollutedScene, `qq-group:${pollutedGroup}`, parsed.session.title, f.entries.length, TS)
    for (const e of f.entries) {
      const identity = e.role === 'inbound' && allHeard ? 'heard' : e.identity
      const tags = e.role === 'inbound' && !e.speaker && !e.groupEnvelope && identity !== 'owner' ? '{"risk":["attribution"]}' : null
      ins.run(e.entryId, e.frameId, parsed.session.id, e.seq, e.role, e.speaker ?? '', e.userId ?? '', identity, e.sourceKind ?? '', null, e.text ?? '', e.textNorm ?? '', tags, e.date ?? '', e.ts ?? TS, e.chars ?? 0, e.textHash ?? '', TS)
    }
  }
}

const readDb = (file) => new DatabaseSync(file, { readOnly: true })
const sessionRows = (file, sid) => {
  const db = readDb(file)
  const frames = db.prepare('SELECT frameId, scene, channel FROM frames WHERE sessionId = ?').all(sid)
  const entries = db.prepare('SELECT entryId, seq, role, speaker, identity, channel, tags, text FROM entries WHERE sessionId = ? ORDER BY seq').all(sid)
  db.close()
  return { frames, entries }
}

let tmp
before(() => { tmp = mkdtempSync(join(tmpdir(), 'xinhai-t151-recalc-')) })
after(() => { rmSync(tmp, { recursive: true, force: true }) })

test('T-151 重算：dry-run → apply（备份 + 改 scene/channel/identity/tags）→ 幂等 → 缺 cold 跳过', async () => {
  const cold = join(tmp, 'cold')
  const dbDir = join(tmp, 'db')
  const backupDir = join(tmp, 'bak')
  mkdirSync(cold, { recursive: true })
  mkdirSync(dbDir, { recursive: true })
  mkdirSync(backupDir, { recursive: true })

  // A：私聊房里 1 条「他」的群抬头回放坨（aaaa1111 / bbbb2222 型），修前整屋被升 group。
  const sidA = 'session-aaaa1111'
  const textA = buildSession({
    id: sidA, title: '隔壁', turns: [
      { users: [{ text: '普通私聊一句' }], assistants: [{ text: '回私聊' }] },
      { users: [{ text: GROUP_ENVELOPE('他', '1000000003', '收到了吗') }], assistants: [{ text: '回群' }] },
    ],
  })
  const parsedA = parseSession(textA, { id: sidA }, { channelMap: new Map() })
  // B：私聊房里 2 位不同说话人的群信封（示例房甲 cccc 口径），修前也是 group，修后回 private + 私聊渠道。
  const sidB = 'session-bbbb2222'
  const textB = buildSession({
    id: sidB, title: '跟示例主人说话', turns: [
      { users: [{ text: '## 这次\n\n## 他跟你说话了\n\n会话:private:1000000001\n主人私聊一句' }], assistants: [{ text: '回主人' }] },
      { users: [{ text: GROUP_ENVELOPE('示例主人', '1000000003', '能听到吗') }, { text: GROUP_ENVELOPE('六眼飞鱼', '1000000003', '收费的') }], assistants: [{ text: '回群里' }] },
    ],
  })
  const parsedB = parseSession(textB, { id: sidB }, { channelMap: new Map() })
  for (const [sid, text] of [[sidA, textA], [sidB, textB]]) {
    mkdirSync(join(cold, sid), { recursive: true })
    writeFileSync(join(cold, sid, 'session.v4.jsonl.zstd'), zstdCompressSync(Buffer.from(text)))
  }

  const dbFile = join(dbDir, 'frames.db')
  const { db, close } = await openDb(dbFile)
  insertPolluted(db, parsedA)
  insertPolluted(db, parsedB)
  // C：冷存缺失的会话（旧库残留）——应跳过、保持原样。
  const sidC = 'session-cccc3333'
  db.prepare(
    `INSERT INTO frames (frameId, sessionId, seq, ts, date, time, cwd, scene, title, messageCount, createdAt)
     VALUES (?,?,?,?,?,?,?,?,?,?,?)`,
  ).run(`${sidC}:t1`, sidC, 1, TS, '', '', 'C:/fish/home', 'group', '孤立会话', 0, TS)
  close()

  const silent = () => {}
  // 1) dry-run：不写库、不建备份
  const dry = await recalc({ db: dbFile, cold, backupDir, channelMap: new Map(), log: silent })
  assert.equal(dry.dryRun, true)
  assert.ok(dry.changed > 0)
  let a = sessionRows(dbFile, sidA)
  assert.equal(a.frames[0].scene, 'group')
  assert.equal(a.entries.every((e) => e.role !== 'inbound' || e.identity === 'heard'), true)
  assert.equal(readdirSync(backupDir).length, 0)

  // 2) apply：先备份，再改帧/条
  const res = await recalc({ db: dbFile, cold, backupDir, channelMap: new Map(), apply: true, log: silent })
  assert.ok(res.backupPath, '应生成备份')
  assert.ok(readdirSync(backupDir).some((n) => n.startsWith('frames.db.bak-scene-')))
  assert.equal(res.frames, 4, 'A、B 各两帧从 group 改回 private（并同步渠道）')
  assert.equal(res.entries, 5, 'A: 1 私聊主人 + 1 信封；B: 1 私聊主人 + 2 信封 = 5 条身份/tag 变更')
  assert.equal(res.channels, 7, 'A: 信封 + 群回 = 2；B: 3 inbound + 2 outbound = 5 条渠道回填')

  // A：单人回放坨 → 场景 private、无桥私聊证据渠道回空；信封条仍 heard + groupEnvelope + qq-group；plain 回 owner 且 attribution 清掉
  a = sessionRows(dbFile, sidA)
  assert.equal(a.frames.length, 2)
  assert.equal(a.frames.every((f) => f.scene === 'private' && f.channel === null), true, '两帧回 private，旧群渠道清空')
  const aIn = a.entries.filter((e) => e.role === 'inbound')
  const aPlain = aIn.find((e) => e.text === '普通私聊一句')
  const aEnv = aIn.find((e) => e.text.includes('收到了吗'))
  assert.equal(aPlain.identity, 'owner')
  assert.equal(aPlain.tags, null, '失效的未复核 attribution 应清掉')
  assert.equal(aPlain.channel, null)
  assert.equal(aEnv.identity, 'heard')
  assert.equal(aEnv.tags, '{"groupEnvelope":true}')
  assert.equal(aEnv.channel, 'qq-group:1000000003', '信封条保留条级群渠道')
  const aOut = a.entries.filter((e) => e.role === 'outbound')
  assert.equal(aOut.every((e) => e.identity === 'model'), true)
  assert.equal(aOut.find((e) => e.text === '回群').channel, 'qq-group:1000000003', '出站跟随本帧唯一群渠道')
  assert.equal(aOut.find((e) => e.text === '回私聊').channel, null)

  // B：2 位说话人不再升整场 → private + qq-private；主人 plain 仍 owner；信封 heard + tag + qq-group
  const b = sessionRows(dbFile, sidB)
  assert.equal(b.frames.every((f) => f.scene === 'private' && f.channel === 'qq-private:1000000001'), true)
  const bIn = b.entries.filter((e) => e.role === 'inbound')
  assert.equal(bIn.find((e) => e.text.includes('主人私聊一句')).identity, 'owner')
  assert.equal(bIn.find((e) => e.text.includes('主人私聊一句')).channel, 'qq-private:1000000001')
  assert.equal(bIn.find((e) => e.text.includes('能听到吗')).identity, 'heard')
  assert.equal(bIn.find((e) => e.text.includes('能听到吗')).tags, '{"groupEnvelope":true}')
  assert.equal(bIn.find((e) => e.text.includes('能听到吗')).channel, 'qq-group:1000000003')
  assert.equal(bIn.find((e) => e.text.includes('收费的')).identity, 'heard')
  assert.equal(bIn.find((e) => e.text.includes('收费的')).channel, 'qq-group:1000000003')

  // C：缺 cold → 保持原样
  const c = sessionRows(dbFile, sidC)
  assert.equal(c.frames[0].scene, 'group')

  // 3) 幂等：再 apply 不产生变更、不再备份
  const res2 = await recalc({ db: dbFile, cold, backupDir, channelMap: new Map(), apply: true, log: silent })
  assert.equal(res2.changed, 0)
  assert.equal(res2.backupPath, undefined)
  assert.equal(readdirSync(backupDir).length, 1)

  // 4) 备份是 apply 前状态（A 帧还是 group、tags 还是 attribution）
  const bakFile = join(backupDir, readdirSync(backupDir)[0])
  const old = sessionRows(bakFile, sidA)
  assert.equal(old.frames[0].scene, 'group')
  assert.equal(old.frames[0].channel, 'qq-group:1000000003')
  assert.equal(old.entries.find((e) => e.text === '普通私聊一句').identity, 'heard')
  assert.equal(old.entries.find((e) => e.text === '普通私聊一句').tags, '{"risk":["attribution"]}')

  // 5) 坏 tags 原样不动（不因坏 JSON 丢审计）
  const db3 = new DatabaseSync(dbFile)
  db3.prepare("UPDATE entries SET tags = 'not-json' WHERE sessionId = ? AND text = '普通私聊一句'").run(sidA)
  db3.close()
  const res3 = await recalc({ db: dbFile, cold, backupDir, channelMap: new Map(), log: silent })
  assert.equal(res3.dryRun, true)
  const afterBad = sessionRows(dbFile, sidA)
  assert.equal(afterBad.entries.find((e) => e.text === '普通私聊一句').tags, 'not-json')
})
