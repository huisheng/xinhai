import '../support/hub-store.mjs'
/**
 * recall-entry.test.mjs —— 阶段 2「中枢收口」：
 *   1) hub/index.js 入口真值表（群/私聊主人/私聊外人/判不出 × chat/books/struct/lite）；
 *   2) audienceOf 判定顺序（channel → scene → cwd 认屋 → 人；冲突取严；判不出关）；
 *   3) hub 只读：lib/hub 下无写 SQL、无写盘调用；
 *   4) sources 适配器经入口取数；观隙 adapter 的取数 / 判定走中枢结论。
 */

import { test, before, after } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, readdirSync, rmSync, statSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, relative } from 'node:path'
import { fileURLToPath } from 'node:url'
import { openDb } from '../lib/store/raw/db/db.js'
import { parseSession } from '../lib/store/hinge/process/parse.js'
import { ingestSession } from '../lib/store/hinge/index.js'
import { audienceOf, SIDE } from '../lib/hub/audience.js'
import { gateSource, recall, SOURCES } from '../lib/hub/index.js'
import { createAdapt } from '../lib/seam/adapt.js'
import { roomOfCwd } from '../lib/store/config.js'

const TS = 1733452800000
const line = (obj) => JSON.stringify(obj)
const ROOT = fileURLToPath(new URL('..', import.meta.url))

let tmp
before(() => {
  tmp = mkdtempSync(join(tmpdir(), 'xinhai-recall-entry-'))
})
after(() => {
  rmSync(tmp, { recursive: true, force: true })
})

const ROOMS = [
  { name: '书房', cwd: 'C:/rooms/study' },
  { name: '里屋', cwd: 'C:/rooms/study/deep' },
  { name: '隔壁', cwd: 'C:/rooms/next' },
]

function buildLines({ id, cwd = 'C:/rooms/study', userText, assistantText }) {
  return [
    line({ type: 'session', id, createdAt: TS, cwd, agentPreset: 'desktop', data: {} }),
    line({ type: 'turn/start', seq: 1, time: TS, data: { turn: 1 } }),
    line({
      type: 'user/message',
      seq: 2,
      time: TS + 1000,
      data: { source: { kind: 'user' }, content: [{ type: 'text', text: userText }] },
    }),
    line({
      type: 'assistant/message',
      seq: 3,
      time: TS + 2000,
      data: { turn: 1, message: { content: [{ type: 'text', text: assistantText }] } },
    }),
  ].join('\n')
}

function seed(db) {
  ingestSession(db, parseSession(
    buildLines({
      id: 'session-private',
      userText: '主人私下问的星图环带参数',
      assistantText: '模型私下回的星图环带答复',
    }),
    { id: 'session-private' },
  ))
  ingestSession(db, parseSession(
    buildLines({
      id: 'qqb-g-1',
      userText: '本群朋友问的星图问题',
      assistantText: '本群模型回的星图答复',
    }),
    { id: 'qqb-g-1' },
  ))
  // 世界判定专用帧（只看 frames.channel / frames.scene，不需要条目）
  const addFrame = (frameId, sessionId, scene, channel) => {
    db.prepare(
      `INSERT INTO frames (frameId, sessionId, seq, ts, date, time, cwd, scene, channel, title, messageCount, createdAt)
       VALUES (?, ?, 1, ?, '2026-12-06', '10:00', 'C:/rooms/study', ?, ?, '', 1, ?)`,
    ).run(frameId, sessionId, TS, scene, channel ?? null, TS)
  }
  addFrame('f-ch-group', 's-ch-group', 'private', 'qq-group:123')
  addFrame('f-ch-priv', 's-ch-priv', 'private', 'qq-private:777')
  addFrame('f-scene-group', 's-scene-group', 'group', null)
  addFrame('f-conflict', 's-conflict', 'group', 'qq-private:789')
  addFrame('f-null', 's-null', 'private', null)
  addFrame('f-empty-ch', 's-empty-ch', 'private', '')
  addFrame('f-bad-ch', 's-bad-ch', 'group', 'weird')
}

function withSeedDb(name, fn) {
  const { db, close } = openDb(join(tmp, `${name}.db`))
  try {
    seed(db)
    return fn(db)
  } finally {
    close()
  }
}

// ===== 一、入口真值表 =====

test('入口真值表：4 种世界 × 4 个源（gateSource 与 recall 同结论）', () => {
  withSeedDb('truth', (db) => {
    const group = audienceOf({ sessionId: 'qqb-g-1', db, cwd: 'C:/rooms/study', rooms: ROOMS })
    const owner = audienceOf({ sessionId: 'session-private', db, cwd: 'C:/rooms/study', rooms: ROOMS, identity: 'owner' })
    const guest = audienceOf({
      sessionId: 'session-private', db, cwd: 'C:/rooms/study', rooms: ROOMS, identity: 'heard',
    })
    const unknown = audienceOf({ sessionId: 's-missing', db, cwd: '', rooms: ROOMS })
    const noRoom = audienceOf({ sessionId: 'session-private', db, cwd: 'C:/elsewhere', rooms: ROOMS, identity: 'heard' })

    assert.equal(group.world, 'group')
    assert.equal(group.side, SIDE.GUEST)
    assert.equal(owner.world, 'private')
    assert.equal(owner.side, SIDE.OWNER)
    assert.equal(guest.world, 'private')
    assert.equal(guest.side, SIDE.GUEST)
    assert.equal(unknown.world, 'unknown')
    assert.equal(unknown.side, SIDE.GUEST)
    assert.equal(noRoom.world, 'private')
    assert.equal(noRoom.room, null)

    // gateSource 的行结果（纯入口真值表）；recall 放行后各源再按自身数据回 ok/占位。
    const allow = {
      group: { chat: true, books: false, struct: false, lite: false },
      owner: { chat: true, books: true, struct: true, lite: true },
      guest: { chat: true, books: false, struct: false, lite: false },
      noRoom: { chat: false, books: false, struct: false, lite: false },
      unknown: { chat: false, books: false, struct: false, lite: false },
    }
    // 放行后的源结果：chat/lite 本测试有数据 → ok；books 无手写本库 → 未就绪；struct 占位。
    const allowedOk = {
      chat: true,
      books: false,
      struct: false,
      lite: true,
    }
    const rows = [
      ['group', group, 'C:/rooms/study'],
      ['owner', owner, 'C:/rooms/study'],
      ['guest', guest, 'C:/rooms/study'],
      ['noRoom', noRoom, 'C:/elsewhere'],
      ['unknown', unknown, ''],
    ]
    for (const [rowName, aud, cwd] of rows) {
      for (const source of SOURCES) {
        const expected = allow[rowName][source]
        const gate = gateSource({ source, audience: aud, cwd, allWorkspaces: false, rooms: ROOMS })
        assert.equal(gate.ok, expected, `${rowName} × ${source} gateSource`)
        const res = recall({
          source,
          cwd,
          audience: aud,
          db,
          rooms: ROOMS,
          paths: { root: join(tmp, 'books-empty') },
          timeZone: 'Asia/Shanghai',
        })
        if (!expected) {
          assert.equal(res.ok, false, `${rowName} × ${source} recall 应被入口门拒`)
          assert.ok(res.code, `${rowName} × ${source} 应带拒绝 code`)
          assert.ok(res.note, `${rowName} × ${source} 拒绝时应有 note`)
          assert.equal(res.text, '')
        } else {
          assert.equal(res.code, undefined, `${rowName} × ${source} 应过入口门`)
          assert.equal(res.ok, allowedOk[source], `${rowName} × ${source} 源结果`)
        }
      }
    }

    // 群世界：chat 的条目可见性仍由 guest 受众矩阵行权，绝不等于「全放」。
    for (const source of ['books', 'struct', 'lite']) {
      const res = recall({ source, cwd: 'C:/rooms/study', audience: group, db })
      assert.match(res.note, /群/, `${source} 群世界拒绝文案`)
    }
    // 私聊外人：books 的拒绝原因应挂到 error 上（观隙 adapter 读 error）。
    const guestBooks = recall({ source: 'books', cwd: 'C:/rooms/study', audience: guest })
    assert.equal(guestBooks.ok, false)
    assert.equal(guestBooks.error, guestBooks.note)
    // 认不出屋：有 rooms 配置而落不进 → 全拒（chat 也一样）；不传 rooms 的旧直调 chat 仍兼容放行。
    const noRoomBooks = recall({ source: 'books', cwd: 'C:/elsewhere', audience: noRoom })
    assert.equal(noRoomBooks.ok, false)
    assert.match(noRoomBooks.note, /手写本是私账/)
    const noRoomLite = recall({ source: 'lite', cwd: 'C:/elsewhere', audience: noRoom, db })
    assert.equal(noRoomLite.ok, false)
    const noRoomChatRooms = recall({ source: 'chat', action: 'list', cwd: 'C:/elsewhere', audience: noRoom, db, rooms: ROOMS })
    assert.equal(noRoomChatRooms.ok, false)
    assert.match(noRoomChatRooms.note, /认不出当前房间/)
    const noRoomChatLegacy = recall({ source: 'chat', action: 'list', cwd: 'C:/elsewhere', audience: noRoom, db })
    assert.equal(noRoomChatLegacy.ok, true, '不传 rooms 的旧直调 chat 兼容放行')
    // 判不出世界：chat 沿用旧受众门的拒绝文案。
    const noCtx = recall({ source: 'chat', action: 'list', cwd: '', audience: unknown, db })
    assert.equal(noCtx.ok, false)
    assert.match(noCtx.note, /取不到当前群目录，已拦截防串区。/)
    const unknownChat = recall({ source: 'chat', action: 'list', cwd: 'C:/elsewhere', audience: unknown, db })
    assert.equal(unknownChat.ok, false)
    assert.equal(unknownChat.note, '判不出世界，已拒绝。')
    // 非法源
    assert.equal(gateSource({ source: 'nope', audience: owner }).ok, false)
  })
})

test('入口兼容：legacyOwner / 无 audience（门关或放宽路径）只在显式 legacyOwner 时放行', () => {
  assert.equal(gateSource({ source: 'chat' }).ok, false)
  assert.equal(gateSource({ source: 'books' }).ok, false)
  for (const source of SOURCES) {
    const gate = gateSource({ source, legacyOwner: true })
    assert.equal(gate.ok, true, `${source} legacyOwner`)
    assert.equal(gate.world, 'legacy')
  }
  const noAud = recall({ source: 'chat', action: 'list', legacyOwner: true, db: null })
  assert.equal(noAud.ok, false, '无库时 chat 源失败但不越界抛错')
  assert.match(noAud.note, /chat 源失败/)
})

// ===== 二、audienceOf 判定序 =====

test('audienceOf 判定序：channel 有值才用 → scene → cwd 认屋 → 人；冲突取严', () => {
  withSeedDb('audience-order', (db) => {
    // 1) frames.channel 优先；空 / 坏值退 scene。
    const chGroup = audienceOf({ sessionId: 's-ch-group', db, cwd: 'C:/rooms/study', rooms: ROOMS })
    assert.equal(chGroup.world, 'group')
    assert.equal(chGroup.channel, 'qq-group:123')
    assert.equal(chGroup.channelSource, 'channel')

    const chPriv = audienceOf({ sessionId: 's-ch-priv', db, cwd: 'C:/rooms/study', rooms: ROOMS })
    assert.equal(chPriv.world, 'private')
    assert.equal(chPriv.channelSource, 'channel')

    const sceneGroup = audienceOf({ sessionId: 's-scene-group', db, cwd: 'C:/rooms/study', rooms: ROOMS })
    assert.equal(sceneGroup.world, 'group')
    assert.equal(sceneGroup.channelSource, 'scene')

    const conflict = audienceOf({ sessionId: 's-conflict', db, cwd: 'C:/rooms/study', rooms: ROOMS })
    assert.equal(conflict.world, 'group', 'channel=private + scene=group 取严')
    assert.equal(conflict.channelSource, 'channel+scene')

    const nullCh = audienceOf({ sessionId: 's-null', db, cwd: 'C:/rooms/study', rooms: ROOMS })
    assert.equal(nullCh.world, 'private')
    assert.equal(nullCh.channelSource, 'scene')

    const emptyCh = audienceOf({ sessionId: 's-empty-ch', db, cwd: 'C:/rooms/study', rooms: ROOMS })
    assert.equal(emptyCh.world, 'private', '空 channel 退 scene')

    const badCh = audienceOf({ sessionId: 's-bad-ch', db, cwd: 'C:/rooms/study', rooms: ROOMS })
    assert.equal(badCh.world, 'group')

    // 2) channels.json 只补充 / 收紧，不许把群翻回私聊。
    const mapLoosen = audienceOf({
      sessionId: 'qqb-g-1', db, cwd: 'C:/rooms/study', rooms: ROOMS,
      channelMap: new Map([['qqb-g-1', 'private']]),
    })
    assert.equal(mapLoosen.world, 'group', '映射 private 不能把群翻回私聊')
    const mapTightenPrivate = audienceOf({
      sessionId: 'session-private', db, cwd: 'C:/rooms/study', rooms: ROOMS,
      channelMap: new Map([['session-private', 'group']]),
    })
    assert.equal(mapTightenPrivate.world, 'group', '映射 group 可以把私聊收紧成群')

    // 3) cwd 分段认屋：最长前缀、隔壁旧不命中、盘符 / 斜杠归一。
    assert.equal(roomOfCwd('C:\\Rooms\\Study\\Deep\\x', ROOMS).name, '里屋')
    assert.equal(roomOfCwd('C:/rooms/study/old', ROOMS).name, '书房')
    assert.equal(roomOfCwd('C:/rooms/nextdoor', ROOMS), null, '隔壁旧不认')
    assert.equal(roomOfCwd('C:/rooms/next/sub', ROOMS).name, '隔壁')
    assert.equal(roomOfCwd('D:/elsewhere', ROOMS), null)
    assert.equal(
      audienceOf({ sessionId: 's-null', db, cwd: 'C:/rooms/study/deep/x', rooms: ROOMS }).room.name,
      '里屋',
    )

    // 4) 人：私聊才看人档；群世界始终外人（含主人在内）。
    const owner = audienceOf({ sessionId: 'session-private', db, cwd: 'C:/rooms/study', rooms: ROOMS, identity: 'owner' })
    assert.equal(audienceOf({ sessionId: 'session-private', db, cwd: 'C:/rooms/study', rooms: ROOMS }).side, SIDE.OWNER, 'R-06：私聊无显式身份时凭 committed owner 入站证据认主')
    assert.equal(audienceOf({ sessionId: 's-null', db, cwd: 'C:/rooms/study', rooms: ROOMS }).side, SIDE.GUEST, 'R-06：私聊无身份也无 owner 证据仍 guest')
    assert.equal(owner.side, SIDE.OWNER, '明确 owner 身份才放行')
    assert.equal(
      audienceOf({ sessionId: 'session-private', db, cwd: 'C:/rooms/study', rooms: ROOMS, identity: 'owner' }).side,
      SIDE.OWNER,
    )
    assert.equal(
      audienceOf({ sessionId: 'session-private', db, cwd: 'C:/rooms/study', rooms: ROOMS, identity: 'heard' }).side,
      SIDE.GUEST,
    )
    assert.equal(
      audienceOf({ sessionId: 'session-private', db, cwd: 'C:/rooms/study', rooms: ROOMS, identity: 'heard', userId: '100', whitelist: ['100'] }).side,
      SIDE.OWNER,
      '白名单主人',
    )
    assert.equal(
      audienceOf({ sessionId: 'session-private', db, cwd: 'C:/rooms/study', rooms: ROOMS, identity: 'heard', userId: '200', whitelist: ['100'] }).side,
      SIDE.GUEST,
      '有号但不在主人白名单',
    )
    assert.equal(
      audienceOf({ sessionId: 'session-private', db, cwd: 'C:/rooms/study', rooms: ROOMS, identity: 'heard', whitelist: ['100'] }).side,
      SIDE.GUEST,
      'heard 但 userId 空 → 外人',
    )
    // 私聊渠道自带 peer 号：white list 不含它就是外人。
    assert.equal(
      audienceOf({ sessionId: 's-ch-priv', db, cwd: 'C:/rooms/study', rooms: ROOMS, whitelist: ['100'] }).side,
      SIDE.GUEST,
    )
    assert.equal(
      audienceOf({ sessionId: 's-ch-priv', db, cwd: 'C:/rooms/study', rooms: ROOMS, whitelist: ['777'] }).side,
      SIDE.OWNER,
    )
    assert.equal(
      audienceOf({ sessionId: 'qqb-g-1', db, cwd: 'C:/rooms/study', rooms: ROOMS, identity: 'owner' }).side,
      SIDE.GUEST,
      '群世界含主人也是外人',
    )
    const unknown = audienceOf({ sessionId: 's-missing', db, cwd: '', rooms: ROOMS })
    assert.equal(unknown.world, 'unknown')
    assert.equal(unknown.side, SIDE.GUEST)

    // 显式 channel / scene 参数只紧不松。
    const explicitChannel = audienceOf({ sessionId: 's-missing', channel: 'qq-group:9', cwd: 'C:/rooms/study', rooms: ROOMS })
    assert.equal(explicitChannel.world, 'group')
    const explicitGroup = audienceOf({ sessionId: 'session-private', db, cwd: 'C:/rooms/study', rooms: ROOMS, scene: 'group' })
    assert.equal(explicitGroup.world, 'group')
  })
})

// ===== 三、hub 只读 =====

test('hub 只读：lib/hub 下没有写 SQL，也没有写盘调用', () => {
  const dir = join(ROOT, 'lib', 'hub')
  const files = []
  const walk = (d) => {
    for (const name of readdirSync(d)) {
      const p = join(d, name)
      if (statSync(p).isDirectory()) walk(p)
      else if (p.endsWith('.js')) files.push(p)
    }
  }
  walk(dir)
  assert.ok(files.length >= 10, '应扫描到 hub 源文件')
  const sqlWrite = /(?<![A-Za-z_])(INSERT|UPDATE|DELETE)(?![A-Za-z_])/
  const fsWrite = /\b(writeFileSync|writeFile|openSync|appendFileSync|appendFile|rmSync|unlinkSync|renameSync|mkdirSync)\b/
  for (const file of files) {
    const text = readFileSync(file, 'utf8')
    const rel = relative(ROOT, file)
    assert.equal(sqlWrite.test(text), false, `${rel} 不应出现写 SQL 关键字`)
    assert.equal(fsWrite.test(text), false, `${rel} 不应出现写盘调用`)
  }
})

// ===== 四、sources 适配器（经入口取数） =====

test('chat 源经入口：主人 list / find 走通；群世界只回本群可见条目；search 别名', () => {
  withSeedDb('chat-source', (db) => {
    const owner = audienceOf({ sessionId: 'session-private', db, cwd: 'C:/rooms/study', rooms: ROOMS, identity: 'owner' })
    const group = audienceOf({ sessionId: 'qqb-g-1', db, cwd: 'C:/rooms/study', rooms: ROOMS })

    const list = recall({ source: 'chat', action: 'list', cwd: 'C:/rooms/study', audience: owner, db })
    assert.equal(list.ok, true)
    assert.equal(list.source, 'chat')
    assert.match(list.text, /主人私下问的星图环带参数/)

    const find = recall({ source: 'chat', action: 'find', query: '星图环带', cwd: 'C:/rooms/study', audience: owner, db })
    assert.equal(find.ok, true)
    assert.ok(Array.isArray(find.hits))
    assert.ok(find.hits.length > 0)

    const search = recall({ source: 'chat', action: 'search', query: '星图环带', cwd: 'C:/rooms/study', audience: owner, db })
    assert.equal(search.ok, true)
    assert.equal(search.action, 'find')

    const groupList = recall({ source: 'chat', action: 'list', cwd: 'C:/rooms/study', audience: group, db })
    assert.equal(groupList.ok, true)
    assert.doesNotMatch(groupList.text, /主人私下问的星图环带参数/, '群世界不得泄露私聊条目')
    assert.match(groupList.text, /本群朋友问的星图问题/)
  })
})

test('books / lite / struct 源：入口放行后各自回自己的结果 / 占位；失败不抛', () => {
  withSeedDb('other-sources', (db) => {
    const owner = audienceOf({ sessionId: 'session-private', db, cwd: 'C:/rooms/study', rooms: ROOMS, identity: 'owner' })
    // books 放行：没有手写本库时回手写本通道未就绪（证明过的是入口门，不是被门拒）。
    const books = recall({
      source: 'books', cwd: 'C:/rooms/study', audience: owner,
      paths: { root: join(tmp, 'books-empty') }, timeZone: 'Asia/Shanghai',
    })
    assert.equal(books.ok, false)
    assert.equal(books.error, '手写本通道未就绪')
    // books 无房间（入口门拒）。
    const noRoomAud = { ...owner, room: null, roomName: '' }
    const denied = recall({ source: 'books', cwd: 'C:/elsewhere', audience: noRoomAud })
    assert.equal(denied.ok, false)
    assert.match(denied.note, /认不出当前房间/)

    // lite 放行：日期计数（只回日期与条数，不返正文）。
    const lite = recall({ source: 'lite', cwd: 'C:/rooms/study', audience: owner, db })
    assert.equal(lite.ok, true)
    assert.equal(lite.source, 'lite')
    assert.ok(Array.isArray(lite.days) && lite.days.length >= 1)
    for (const d of lite.days) {
      assert.equal(typeof d.date, 'string')
      assert.equal(typeof d.entries, 'number')
      assert.equal(typeof d.frames, 'number')
      assert.equal('text' in d, false)
    }
    // lite 缺库 / 缺 cwd：如实失败，不抛。
    const liteNoDb = recall({ source: 'lite', cwd: 'C:/rooms/study', audience: owner, db: null })
    assert.equal(liteNoDb.ok, false)
    assert.equal(liteNoDb.error, '日期取不到')

    // struct 占位：过门后如实说尚未就绪。
    const struct = recall({ source: 'struct', cwd: 'C:/rooms/study', audience: owner })
    assert.equal(struct.ok, false)
    assert.match(struct.note, /阶段 4/)
  })
})

test('观隙 adapter 取数 / 判定改走中枢：群会话判群，手写本 / 日期被入口门拒；私聊主人放行', () => {
  const dbPath = join(tmp, 'seam-routing.db')
  const { db, close } = openDb(dbPath)
  try {
    seed(db)
  } finally {
    close()
  }
  const adapt = createAdapt({
    paths: { db: dbPath },
    getConfig: () => ({ rooms: ROOMS }),
  })

  // 群会话：sessionWorld 仍回原形状；手写本 / 日期经 recall 被拒，不再直读。
  const gWorld = adapt.sessionWorld('qqb-g-1')
  assert.equal(gWorld.ok, true)
  assert.equal(gWorld.world, 'group')
  const gBooks = adapt.books({ cwd: 'C:/rooms/study' })
  assert.equal(gBooks.ok, false)
  assert.match(gBooks.error, /群/)
  assert.throws(() => adapt.days({ cwd: 'C:/rooms/study' }), /群/)

  // 私聊主人：手写本过入口（无手写本库 → 未就绪，不是被门拒）；lite 经入口回日期。
  const pWorld = adapt.sessionWorld('session-private')
  assert.equal(pWorld.ok, true)
  assert.equal(pWorld.world, 'private')
  const pBooks = adapt.books({ cwd: 'C:/rooms/study' })
  assert.equal(pBooks.ok, false)
  assert.equal(pBooks.error, '手写本通道未就绪')
  const pDays = adapt.days({ cwd: 'C:/rooms/study' })
  assert.ok(Array.isArray(pDays.days) && pDays.days.length >= 1)
})
