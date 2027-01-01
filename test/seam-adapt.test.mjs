import '../support/hub-store.mjs'
/**
 * seam-adapt.test.mjs —— 观隙适配层：帧库只读计数 / 会话信息 / fish 台账 / 手写本占位。
 * 全程临时库与临时 fishRoot；只读 live 之外的临时文件。
 */

import { test, before, after } from 'node:test'
import assert from 'node:assert/strict'
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createRequire } from 'node:module'
import { fileURLToPath } from 'node:url'

const HAS_SEAM = existsSync(fileURLToPath(new URL('../lib/seam/index.js', import.meta.url)))
const skip = HAS_SEAM ? false : '附属模块 lib/seam 未安装（卸载演练态）'
const seam = HAS_SEAM ? await import('../lib/seam/adapt.js') : null
const require = createRequire(import.meta.url)

let root
let dbPath
let fishRoot
const S_A = 'session-11111111-1111-1111-1111-111111111111'
const S_B = 'session-22222222-2222-2222-2222-222222222222'
const ROOM = 'C:/Users/Test/隔壁'
const ROOM_OTHER = 'C:/Users/Test/示例工作区'

before(() => {
  root = mkdtempSync(join(tmpdir(), 'xinhai-seam-adapt-'))
  dbPath = join(root, 'frames.db')
  const { DatabaseSync } = require('node:sqlite')
  const db = new DatabaseSync(dbPath)
  db.exec(`
    CREATE TABLE frames (
      sessionId TEXT, cwd TEXT, date TEXT, scene TEXT, messageCount INTEGER
    )
  `)
  const insert = db.prepare('INSERT INTO frames (sessionId, cwd, date, scene, messageCount) VALUES (?, ?, ?, ?, ?)')
  // 库内 cwd 为小写正斜杠
  insert.run(S_A, ROOM.toLowerCase(), '2026-12-18', 'private', 2)
  insert.run(S_A, ROOM.toLowerCase(), '2026-12-20', 'group', 3)
  insert.run(S_A, ROOM.toLowerCase(), '2026-12-20', 'private', 1)
  insert.run(S_B, ROOM_OTHER.toLowerCase(), '2026-12-19', 'group', 4)
  // 子目录里的会话也算本屋（分段前缀），「隔壁旧」不算
  insert.run('session-66666666-6666-6666-6666-666666666666', `${ROOM}/sub`.toLowerCase(), '2026-12-17', 'private', 1)
  insert.run('session-88888888-8888-8888-8888-888888888888', `${ROOM}旧`.toLowerCase(), '2026-12-16', 'private', 1)
  db.close()
  fishRoot = join(root, 'fish')
  mkdirSync(fishRoot, { recursive: true })
})

after(() => {
  rmSync(root, { recursive: true, force: true })
})

test('sessionInfo：认全串与短号，返回 cwd / 首末日 / 帧数；查不到或库不可用回 null', { skip }, () => {
  const { sessionInfo } = seam
  const full = sessionInfo(dbPath, S_A)
  assert.equal(full.cwd, ROOM.toLowerCase())
  assert.equal(full.firstDate, '2026-12-18')
  assert.equal(full.lastDate, '2026-12-20')
  assert.equal(full.count, 3)
  const short = sessionInfo(dbPath, S_A.slice('session-'.length))
  assert.equal(short.cwd, ROOM.toLowerCase(), '不带 session- 前缀也能查')
  assert.equal(sessionInfo(dbPath, 'session-99999999-9999-9999-9999-999999999999'), null)
  assert.equal(sessionInfo(join(root, 'no-such.db'), S_A), null)
  assert.equal(sessionInfo('', S_A), null)
})

test('days：按归一化 cwd 计数（群私都算），日期区间过滤，不读正文', { skip }, () => {
  const { days } = seam
  const all = days(dbPath, { cwd: 'c:\\users\\test\\隔壁\\' })
  assert.deepEqual(all.days, [
    { date: '2026-12-17', entries: 1, frames: 1 },
    { date: '2026-12-18', entries: 1, frames: 1 },
    { date: '2026-12-20', entries: 2, frames: 2 },
  ], '子目录算本屋；隔壁旧与别的屋不混')
  const ranged = days(dbPath, { cwd: ROOM.toUpperCase(), since: '2026-12-19', until: '2026-12-20' })
  assert.deepEqual(ranged.days, [{ date: '2026-12-20', entries: 2, frames: 2 }])
  const other = days(dbPath, { cwd: ROOM_OTHER })
  assert.deepEqual(other.days, [{ date: '2026-12-19', entries: 1, frames: 1 }])
  assert.deepEqual(days(dbPath, { cwd: 'C:/Users/Test/隔壁旧' }).days, [{ date: '2026-12-16', entries: 1, frames: 1 }], '隔壁旧是另一间屋')
  assert.deepEqual(days(dbPath, { cwd: 'C:/Users/Test/别处' }).days, [])
  assert.throws(() => days(dbPath, { cwd: '' }), /取不到当前目录/)
  assert.throws(() => days(join(root, 'missing.db'), { cwd: ROOM }), /日期取不到/)
})

test('knownHerSessions：home.json / channels 带 key 行 / bridge.json；无 key 行与随机文件不算', { skip }, () => {
  const { knownHerSessions } = seam
  const S_C = 'session-33333333-3333-3333-3333-333333333333'
  const S_D = 'session-44444444-4444-4444-4444-444444444444'
  const S_E = 'session-55555555-5555-5555-5555-555555555555'
  writeFileSync(join(fishRoot, 'home.json'), JSON.stringify({ sessionId: S_A, rotatedFrom: S_B, turns: 7 }), 'utf8')
  writeFileSync(join(fishRoot, 'channels.json'), JSON.stringify({
    version: 1,
    list: [
      { key: 'qq-group:1', sessionId: S_C, scene: 'group' },
      { sessionId: S_D, scene: 'group' }, // 无 key：与 fish seed 同口径，不算
    ],
  }), 'utf8')
  writeFileSync(join(fishRoot, 'bridge.json'), JSON.stringify({ claims: [{ sessionId: S_E }] }), 'utf8')

  const ids = knownHerSessions({ fishRoot, channels: join(fishRoot, 'channels.json') })
  assert.equal(ids.has(S_A), true)
  assert.equal(ids.has(S_B), true, 'rotatedFrom 也是她的')
  assert.equal(ids.has(S_C), true)
  assert.equal(ids.has(S_D), false, '无 key 行不算')
  assert.equal(ids.has(S_E), true)
  assert.equal(knownHerSessions({ fishRoot: join(root, 'nope') }).size, 0)
  assert.equal(knownHerSessions({}).size, 0)
})

test('sessionWorld：channel 优先、scene 回退、scene=group 只紧不松；未知会话 vs 库坏要分清', { skip }, () => {
  const { sessionWorld } = seam

  // 旧库无 channel 列：退 frames.scene 多数（S_A 两私一群 → private；S_B 全群 → group）
  const a = sessionWorld(dbPath, S_A)
  assert.equal(a.ok, true)
  assert.equal(a.world, 'private')
  assert.equal(a.source, 'scene')
  assert.equal(a.channel, '')
  assert.equal(sessionWorld(dbPath, S_B).world, 'group')
  const none = sessionWorld(dbPath, 'session-77777777-7777-7777-7777-777777777777')
  assert.equal(none.ok, true)
  assert.equal(none.world, 'unknown')
  assert.equal(none.source, 'none')

  // 带 channel 列的新库：channel 多数优先；理由认不出退 scene；scene=group 只紧不松
  const chPath = join(root, 'frames-channel.db')
  const { DatabaseSync } = require('node:sqlite')
  const db = new DatabaseSync(chPath)
  db.exec('CREATE TABLE frames (sessionId TEXT, cwd TEXT, date TEXT, scene TEXT, channel TEXT, messageCount INTEGER)')
  const ins = db.prepare('INSERT INTO frames (sessionId, cwd, date, scene, channel, messageCount) VALUES (?, ?, ?, ?, ?, ?)')
  const put = (sid, scene, channel, n = 3) => {
    for (let i = 0; i < n; i++) ins.run(sid, ROOM.toLowerCase(), `2026-12-${String(10 + i).padStart(2, '0')}`, scene, channel, 1)
  }
  put('session-aaaaaaaa-0001-4000-8000-000000000001', 'private', 'qq-private:1001') // 私聊渠道 + 私聊场次
  put('session-aaaaaaaa-0002-4000-8000-000000000002', 'private', 'qq-group:2002') // 渠道说群：群
  put('session-aaaaaaaa-0003-4000-8000-000000000003', 'group', 'qq-private:3003') // 场次说群：只紧不松 → group
  put('session-aaaaaaaa-0004-4000-8000-000000000004', 'private', 'weird-channel') // 理由认不出 → 退 scene private
  put('session-aaaaaaaa-0005-4000-8000-000000000005', '', 'qq-group:4004') // 无 scene → 渠道 group
  db.close()
  const c1 = sessionWorld(chPath, 'session-aaaaaaaa-0001-4000-8000-000000000001')
  assert.equal(c1.world, 'private')
  assert.equal(c1.source, 'channel')
  assert.equal(c1.channel, 'qq-private:1001')
  const c2 = sessionWorld(chPath, 'session-aaaaaaaa-0002-4000-8000-000000000002')
  assert.equal(c2.world, 'group')
  assert.equal(c2.source, 'channel')
  const c3 = sessionWorld(chPath, 'session-aaaaaaaa-0003-4000-8000-000000000003')
  assert.equal(c3.world, 'group', 'channel 说私聊但场次说群：只紧不松')
  assert.equal(c3.source, 'channel+scene')
  const c4 = sessionWorld(chPath, 'session-aaaaaaaa-0004-4000-8000-000000000004')
  assert.equal(c4.world, 'private')
  assert.equal(c4.source, 'scene')
  const c5 = sessionWorld(chPath, 'session-aaaaaaaa-0005-4000-8000-000000000005')
  assert.equal(c5.world, 'group')
  assert.equal(c5.source, 'channel')
  const chNone = sessionWorld(chPath, 'session-aaaaaaaa-9999-4000-8000-000000000009')
  assert.equal(chNone.ok, true)
  assert.equal(chNone.world, 'unknown')

  // 注入口径一致：注入 impl 返回的世界被采用；impl 抛错 → 日期取不到
  assert.equal(sessionWorld(dbPath, S_A, () => ({ world: 'group' })).world, 'group')
  assert.deepEqual(sessionWorld(dbPath, S_A, () => { throw new Error('x') }), { ok: false, error: '日期取不到' })

  // 库坏 / 缺库 / 无 frames 表：坏与缺 → 日期取不到（交给动作面），无 frames 表 → unknown（不猜）
  const bad = join(root, 'bad.db')
  writeFileSync(bad, 'this is not a sqlite database', 'utf8')
  assert.deepEqual(sessionWorld(bad, S_A), { ok: false, error: '日期取不到' })
  assert.deepEqual(sessionWorld(join(root, 'missing.db'), S_A), { ok: false, error: '日期取不到' })
  assert.deepEqual(sessionWorld('', S_A), { ok: false, error: '日期取不到' })
  const bare = join(root, 'bare.db')
  const bareDb = new DatabaseSync(bare)
  bareDb.exec('CREATE TABLE other (x TEXT)')
  bareDb.close()
  const bareWorld = sessionWorld(bare, S_A)
  assert.equal(bareWorld.ok, true)
  assert.equal(bareWorld.world, 'unknown')

  // 空会话 id：不查库，直接 unknown（动作面按判不出拒）
  const emptySid = sessionWorld(dbPath, '')
  assert.equal(emptySid.ok, true)
  assert.equal(emptySid.world, 'unknown')
})

test('books / book：经记忆库 store 取；拿不到房间拒、手写本库没建回未就绪', { skip }, async () => {
  const { books, book } = seam
  assert.deepEqual(await books({ cwd: 'C:/nope' }), { ok: false, error: '这不是任何一间屋' })
  const room = { name: '示例房甲', cwd: ROOM, cwdKey: ROOM.toLowerCase(), ledger: '', form: 'daily-files', books: null }
  assert.deepEqual(await books({ room }), { ok: false, error: '手写本通道未就绪' })
  assert.deepEqual(await book({ room, name: '示例手写本' }), { ok: false, error: '手写本通道未就绪' })
})

test('createAdapt：注入路径后各接口可调；手写本接口保留', { skip }, async () => {
  const { createAdapt } = seam
  const adapter = createAdapt({ paths: { db: dbPath, fishRoot, channels: join(fishRoot, 'channels.json') } })
  assert.equal(typeof adapter.sessionInfo, 'function')
  assert.equal(adapter.sessionInfo(S_A).firstDate, '2026-12-18')
  assert.equal(adapter.days({ cwd: ROOM }).days.length, 3)
  assert.equal(adapter.sessionWorld(S_A).world, 'private')
  assert.equal(adapter.knownHerSessions().has(S_A), true)
  assert.deepEqual(await adapter.books({ cwd: ROOM }), { ok: false, error: '这不是任何一间屋' })
  const configured = createAdapt({
    paths: { db: dbPath, fishRoot },
    getConfig: () => ({ rooms: [{ name: '示例房甲', cwd: ROOM, ledger: '', form: 'daily-files' }] }),
  })
  assert.deepEqual(await configured.books({ cwd: ROOM }), { ok: false, error: '手写本通道未就绪' })
  assert.deepEqual(await configured.book({ cwd: ROOM, name: '示例手写本' }), { ok: false, error: '手写本通道未就绪' })
})
