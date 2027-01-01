import '../support/hub-store.mjs'
/**
 * garden-remind.test.mjs —— 花园未读主动投递（三期 3a）：
 * 花园只供数与记自己的标记；重明统一 pre-step 投递（日期→日记→花园），brief 不再附花园提醒。
 * 全部临时目录 / 临时 DSH_HOME；不碰真实留言板、设置与库。
 */

import { test, after } from 'node:test'
import assert from 'node:assert/strict'
import { appendFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'

import {
  attachGarden,
  commitGardenNotice,
  formatEntryLine,
  gardenRemindPath,
  parseGardenConfig,
  probeGardenNotice,
  stateFilePath,
} from '../lib/garden/index.js'
import { createChongmingHandler } from '../lib/chongming/index.js'
import { runSeamAction } from '../lib/seam/actions.js'
import { buildSeamTool } from '../lib/seam/index.js'
import { apply } from '../lib/zhongshu/index.js'
import { openDb } from '../lib/store/raw/db/db.js'

const ROOT = mkdtempSync(join(tmpdir(), 'xinhai-garden-remind-'))
after(() => rmSync(ROOT, { recursive: true, force: true }))

const REMINDER_TEXT = '（提醒：日记几天没写了。写不写都行，写点感受、情绪、想法就好，别写成账本。）'
const lineOf = (no, text = '留言') => formatEntryLine({ no, time: '2026-12-26 09:40', name: '隔壁', text })

function seedBoard(boardPath, count) {
  mkdirSync(dirname(boardPath), { recursive: true })
  const lines = []
  for (let i = 1; i <= count; i += 1) lines.push(lineOf(i, '第' + i + '条'))
  writeFileSync(boardPath, lines.join('\n') + '\n', 'utf8')
}

function writeState(boardPath, roomName, value) {
  const sf = stateFilePath(boardPath, roomName)
  mkdirSync(dirname(sf), { recursive: true })
  writeFileSync(sf, value, 'utf8')
  return sf
}

function userMsg() {
  return { role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: '在吗' }] }
}

test('probeGardenNotice / commitGardenNotice：只读探针 + 提交标记；N、一天一次、同批一次、坏输入不投', () => {
  const base = mkdtempSync(join(ROOT, 'probe-'))
  const boardPath = join(base, 'garden', '留言板.md')
  const room = '示例房甲'
  const sf = stateFilePath(boardPath, room)
  const mark = gardenRemindPath(boardPath, room)

  const noBoard = probeGardenNotice({ boardPath, roomName: room, today: '2026-12-26' })
  assert.equal(noBoard.ready, false)
  assert.equal(existsSync(boardPath), false)
  assert.equal(existsSync(mark), false)

  seedBoard(boardPath, 5)
  const noState = probeGardenNotice({ boardPath, roomName: room, today: '2026-12-26' })
  assert.equal(noState.ready, false, '没读过 state（算不出 N）不投')
  assert.equal(existsSync(sf), false)
  assert.equal(existsSync(mark), false)

  writeState(boardPath, room, '2\n')
  const first = probeGardenNotice({ boardPath, roomName: room, today: '2026-12-26' })
  assert.equal(first.ready, true)
  assert.equal(first.text, '花园有 3 条新的。')
  assert.equal(first.boardMax, 5)
  assert.equal(first.markPath, mark)
  assert.equal(existsSync(mark), false, '探针不写标记')
  assert.equal(readFileSync(sf, 'utf8'), '2\n', '不推进 read state')

  assert.equal(commitGardenNotice(first), true)
  assert.deepEqual(JSON.parse(readFileSync(mark, 'utf8')), { boardMax: 5, date: '2026-12-26' })
  assert.equal(probeGardenNotice({ boardPath, roomName: room, today: '2026-12-26' }).ready, false)
  assert.equal(probeGardenNotice({ boardPath, roomName: room, today: '2026-12-27' }).ready, false, '同一批只报一次')
  assert.equal(commitGardenNotice({ ready: false }), false)
  assert.equal(commitGardenNotice(null), false)

  appendFileSync(boardPath, lineOf(6, '新来的') + '\n', 'utf8')
  const second = probeGardenNotice({ boardPath, roomName: room, today: '2026-12-27' })
  assert.equal(second.ready, true)
  assert.equal(second.text, '花园有 4 条新的。')
  assert.equal(commitGardenNotice(second), true)
  assert.deepEqual(JSON.parse(readFileSync(mark, 'utf8')), { boardMax: 6, date: '2026-12-27' })
  assert.equal(probeGardenNotice({ boardPath, roomName: room, today: '2026-12-27' }).ready, false)

  writeState(boardPath, room, '6\n')
  appendFileSync(boardPath, lineOf(7, '又一条') + '\n', 'utf8')
  const third = probeGardenNotice({ boardPath, roomName: room, today: '2026-12-28' })
  assert.equal(third.ready, true)
  assert.equal(third.text, '花园有 1 条新的。')
  assert.equal(commitGardenNotice(third), true)

  const markBefore = readFileSync(mark, 'utf8')
  assert.equal(probeGardenNotice({ boardPath, roomName: room, today: '2026-02-30' }).ready, false)
  writeState(boardPath, room, 'abc\n')
  assert.equal(probeGardenNotice({ boardPath, roomName: room, today: '2026-12-29' }).ready, false)
  writeState(boardPath, room, '99\n')
  assert.equal(probeGardenNotice({ boardPath, roomName: room, today: '2026-12-29' }).ready, false)
  assert.equal(readFileSync(mark, 'utf8'), markBefore)

  const dirBoard = join(base, 'board-is-dir')
  mkdirSync(dirBoard, { recursive: true })
  assert.equal(probeGardenNotice({ boardPath: dirBoard, roomName: room, today: '2026-12-29' }).ready, false)

  // 标记损坏：不投
  const base2 = mkdtempSync(join(ROOT, 'probe-corrupt-'))
  const board2 = join(base2, 'garden', '留言板.md')
  seedBoard(board2, 3)
  writeState(board2, room, '0\n')
  writeFileSync(gardenRemindPath(board2, room), '{坏的', 'utf8')
  assert.equal(probeGardenNotice({ boardPath: board2, roomName: room, today: '2026-12-26' }).ready, false)

  // 提交标记失败：返回 false 并 warn（目录占住标记路径）
  const base3 = mkdtempSync(join(ROOT, 'probe-commit-fail-'))
  const board3 = join(base3, 'garden', '留言板.md')
  seedBoard(board3, 3)
  writeState(board3, room, '0\n')
  const probe3 = probeGardenNotice({ boardPath: board3, roomName: room, today: '2026-12-26' })
  assert.equal(probe3.ready, true)
  mkdirSync(probe3.markPath, { recursive: true })
  const warns = []
  assert.equal(commitGardenNotice(probe3, { logger: { warn: (m) => warns.push(String(m)) } }), false)
  assert.equal(warns.some((m) => m.includes('花园提醒标记没写进去')), true)
})

test('parseGardenConfig：unreadReminderEnabled 默认真、仅显式 false 关闭；xh_garden 工具仍按 path 启用', () => {
  assert.equal(parseGardenConfig({ garden: { path: 'C:/g/b.md' } }).unreadReminderEnabled, true)
  assert.equal(parseGardenConfig({ garden: { path: 'C:/g/b.md', unreadReminderEnabled: false } }).unreadReminderEnabled, false)
  assert.equal(parseGardenConfig({ garden: { path: 'C:/g/b.md', unreadReminderEnabled: 'false' } }).unreadReminderEnabled, true)
  assert.equal(parseGardenConfig({ xinhai: { garden: { path: 'C:/g/b.md', unreadReminderEnabled: false } } }).unreadReminderEnabled, false)
  assert.equal(parseGardenConfig({ garden: { unreadReminderEnabled: false } }).enabled, false)
})

test('attachGarden.probeReminder / commitReminder：房内主人与授权群各自 scope；未授权/关闭/无配置不投；brief 不再附花园句', () => {
  const base = mkdtempSync(join(ROOT, 'attach-probe-'))
  const roomDir = join(base, '示例房甲')
  mkdirSync(roomDir, { recursive: true })
  const boardPath = join(base, 'garden', '留言板.md')
  seedBoard(boardPath, 4)
  writeState(boardPath, '示例房甲', '1\n')
  const rooms = [{ name: '示例房甲', cwd: roomDir }]
  let config = { rooms, garden: { path: boardPath } }
  const ownerMark = gardenRemindPath(boardPath, '示例房甲')
  const groupMark = gardenRemindPath(boardPath, '示例房甲', 'group-s-group')
  const h = attachGarden({
    getConfig: () => config,
    adapter: { ownerSide: (p) => p.sessionId === 's-owner', groupException: (p) => p.sessionId === 's-group' },
  })
  assert.equal(typeof h.briefNotice, 'undefined')
  assert.equal(h.probeReminder({ sessionId: '', cwd: roomDir, today: '2026-12-26' }), null)
  assert.equal(h.probeReminder({ sessionId: 's-other', cwd: roomDir, today: '2026-12-26' }), null, '未授权者拿不到')
  assert.equal(existsSync(ownerMark), false)

  const ownerProbe = h.probeReminder({ sessionId: 's-owner', cwd: roomDir, today: '2026-12-26' })
  assert.equal(ownerProbe?.text, '花园有 3 条新的。')
  assert.equal(existsSync(ownerMark), false, '探针不写标记')
  assert.equal(h.commitReminder(ownerProbe), true)
  assert.deepEqual(JSON.parse(readFileSync(ownerMark, 'utf8')), { boardMax: 4, date: '2026-12-26' })
  assert.equal(h.probeReminder({ sessionId: 's-owner', cwd: roomDir, today: '2026-12-26' }), null)

  // 授权群有自己独立标记：主人已投不妨碍群，不占主人标记。
  const groupProbe = h.probeReminder({ sessionId: 's-group', cwd: roomDir, today: '2026-12-26' })
  assert.equal(groupProbe?.text, '花园有 3 条新的。')
  assert.equal(groupProbe?.scope, 'group-s-group')
  assert.equal(h.commitReminder(groupProbe), true)
  assert.deepEqual(JSON.parse(readFileSync(groupMark, 'utf8')), { boardMax: 4, date: '2026-12-26' })
  assert.equal(existsSync(ownerMark), true)

  // 单独关闭未读提醒：工具仍启用，但不给主动提醒。
  config = { rooms, garden: { path: boardPath, unreadReminderEnabled: false } }
  assert.deepEqual(h.sync(), { enabled: true })
  assert.equal(h.probeReminder({ sessionId: 's-owner', cwd: roomDir, today: '2026-12-27' }), null)

  config = { rooms }
  assert.deepEqual(h.sync(), { enabled: false })
  assert.equal(h.probeReminder({ sessionId: 's-owner', cwd: roomDir, today: '2026-12-27' }), null)
  h.dispose()
  assert.equal(h.probeReminder({ sessionId: 's-owner', cwd: roomDir, today: '2026-12-27' }), null)

  // 观隙 brief 不再附花园提醒：仍接受（旧调用方）传 gardenNotice 也必须忽略。
  const room = { name: '示例房甲', cwd: roomDir, ledger: join(roomDir, '流水账.md'), form: 'single-file', books: null }
  const seam = { enabled: true, rooms: [room], seamAllow: [] }
  const adapter = { sessionWorld: () => ({ ok: true, world: 'private' }), lastWrite: () => ({ ok: true, date: '2026-12-20' }) }
  const exec = { agent: { session: { header: { id: 's-owner', cwd: roomDir } } } }
  let called = false
  const out = runSeamAction({ action: 'brief', seam, adapter, exec, today: '2026-12-26', gardenNotice: () => { called = true; return '花园有 99 条新的。' } })
  assert.equal(out.ok, true)
  assert.equal(out.note.includes('花园有'), false)
  assert.equal(called, false, 'brief 不再调用花园提醒')
  const tool = buildSeamTool({ seamConfig: () => seam, adapter, paths: { timeZone: '' }, now: () => new Date(2026, 11, 26, 9, 0), gardenNotice: () => '花园有 9 条新的。' })
  return tool.execute({ action: 'brief' }, exec).then((res) => {
    assert.equal(res.ok, true)
    assert.equal(res.note.includes('花园有'), false)
  })
})

test('createChongmingHandler：同轮顺序 日期→日记→花园；仅真实用户轮；授权群独立 scope；坏状态不拖累花园', async () => {
  const base = mkdtempSync(join(ROOT, 'handler-order-'))
  const roomDir = join(base, '示例房甲')
  mkdirSync(roomDir, { recursive: true })
  const boardPath = join(base, 'garden', '留言板.md')
  seedBoard(boardPath, 4)
  writeState(boardPath, '示例房甲', '1\n')
  const rooms = [{ name: '示例房甲', cwd: roomDir }]
  const config = { features: { chongmingEnabled: true }, rooms, garden: { path: boardPath } }
  const handle = attachGarden({
    getConfig: () => config,
    adapter: {
      ownerSide: (p) => p.sessionId === 's-owner',
      groupException: (p) => p.sessionId === 's-group',
    },
    logger: { warn: () => {} },
  })
  const gardenSource = {
    probe: (input) => handle.probeReminder(input),
    commit: (probe) => handle.commitReminder(probe),
  }
  const stateRoot = join(base, 'data')
  mkdirSync(stateRoot, { recursive: true })
  const paths = { root: stateRoot, timeZone: 'Asia/Shanghai' }
  const now = new Date('2026-12-26T01:02:00Z')
  const diarySource = {
    probe: (payload) => {
      const id = payload?.agent?.session?.header?.id
      if (id !== 's-owner') return { active: false }
      return { active: true, eligible: true, text: REMINDER_TEXT, roomName: '示例房甲', gapKey: '2026-12-20' }
    },
  }
  const handler = createChongmingHandler({
    getConfig: () => config,
    logger: { warn: () => {} },
    now: () => now,
    resolveTarget: (payload) => (payload?.agent?.session?.header?.id === 's-owner'
      ? { ok: true, sessionId: 's-owner', roomName: '示例房甲' }
      : null),
    getPaths: () => paths,
    diarySource,
    gardenSource,
  })
  const payload = (sid, last = userMsg()) => ({ step: 1, messages: [last], agent: { session: { header: { id: sid, cwd: roomDir } } } })
  const decisionOf = (last = userMsg()) => ({ kind: 'enter', messages: [{ role: 'assistant', source: { kind: 'model' }, content: [{ type: 'text', text: '上一句' }] }, last] })

  const user = userMsg()
  const dec = { kind: 'enter', messages: [{ role: 'assistant', source: { kind: 'model' }, content: [{ type: 'text', text: '上一句' }] }, user] }
  const out = await handler.handler(payload('s-owner', user), async () => dec)
  assert.equal(out.messages.length, 5)
  assert.equal(out.messages[0].role, 'assistant')
  assert.equal(out.messages[1], user)
  assert.equal(out.messages[2].source.kind, 'plugin:xh-chongming')
  assert.equal(out.messages[2].source.form, 'date-time')
  assert.equal(out.messages[2].content[0].text, '12-26 周六 09:02')
  assert.equal(out.messages[3].source.kind, 'plugin:xh-seam')
  assert.equal(out.messages[3].source.form, 'seam-reminder')
  assert.equal(out.messages[3].content[0].text, REMINDER_TEXT)
  assert.equal(out.messages[4].source.kind, 'plugin:xh-garden')
  assert.equal(out.messages[4].source.form, 'unread')
  assert.equal(out.messages[4].content[0].text, '花园有 3 条新的。')
  assert.equal(dec.messages.length, 2, '不改原 decision')
  const stateFile = join(stateRoot, 'chongming-state.json')
  const st = JSON.parse(readFileSync(stateFile, 'utf8'))
  assert.equal(st.version, 2)
  assert.equal(st.dateLine['room:示例房甲'], '2026-12-26')
  assert.equal(st.diaryGap['room:示例房甲'].reportCount, 1)
  const ownerMark = gardenRemindPath(boardPath, '示例房甲')
  assert.deepEqual(JSON.parse(readFileSync(ownerMark, 'utf8')), { boardMax: 4, date: '2026-12-26' })
  assert.equal(readFileSync(stateFilePath(boardPath, '示例房甲'), 'utf8'), '1\n')

  // 同日再次：全部抑制，返回原 decision。
  const dec2 = decisionOf()
  const out2 = await handler.handler(payload('s-owner'), async () => dec2)
  assert.equal(out2, dec2)

  // 授权群：不走日期/日记，但花园独立投递到自己的 scope 标记。
  const groupUser = userMsg()
  const groupDec = { kind: 'enter', messages: [{ role: 'assistant', source: { kind: 'model' }, content: [{ type: 'text', text: '上一句' }] }, groupUser] }
  const gout = await handler.handler(payload('s-group', groupUser), async () => groupDec)
  assert.equal(gout.messages.length, 3)
  assert.equal(gout.messages[2].source.kind, 'plugin:xh-garden')
  assert.equal(gout.messages[2].content[0].text, '花园有 3 条新的。')
  const groupMark = gardenRemindPath(boardPath, '示例房甲', 'group-s-group')
  assert.deepEqual(JSON.parse(readFileSync(groupMark, 'utf8')), { boardMax: 4, date: '2026-12-26' })

  // 插件唤醒轮（最后一条不是真实用户消息）：即便花园可投也不投、不写新标记。
  rmSync(groupMark)
  const wake = { role: 'user', source: { kind: 'plugin:wake' }, content: [{ type: 'text', text: '插件唤醒' }] }
  const wakeDec = { kind: 'enter', messages: [{ role: 'assistant', source: { kind: 'model' }, content: [{ type: 'text', text: '上一句' }] }, wake] }
  const wout = await handler.handler(payload('s-group', wake), async () => wakeDec)
  assert.equal(wout, wakeDec)
  assert.equal(existsSync(groupMark), false)

  // 坏 chongming-state：日期/日记不投，但不拖累花园。
  const base2 = mkdtempSync(join(ROOT, 'handler-bad-state-'))
  const roomDir2 = join(base2, '示例房甲')
  mkdirSync(roomDir2, { recursive: true })
  const board2 = join(base2, 'garden', '留言板.md')
  seedBoard(board2, 4)
  writeState(board2, '示例房甲', '1\n')
  const root2 = join(base2, 'data')
  mkdirSync(root2, { recursive: true })
  writeFileSync(join(root2, 'chongming-state.json'), '{坏的', 'utf8')
  const h2 = attachGarden({ getConfig: () => ({ rooms: [{ name: '示例房甲', cwd: roomDir2 }], garden: { path: board2 } }), adapter: { ownerSide: () => true, groupException: () => false } })
  const warns = []
  const handler2 = createChongmingHandler({
    getConfig: () => config,
    logger: { warn: (m) => warns.push(String(m)) },
    now: () => now,
    resolveTarget: () => ({ ok: true, sessionId: 's-owner', roomName: '示例房甲' }),
    getPaths: () => ({ root: root2, timeZone: 'Asia/Shanghai' }),
    diarySource: { probe: () => { throw new Error('should not probe on bad state') } },
    gardenSource: { probe: (input) => h2.probeReminder(input), commit: (p) => h2.commitReminder(p) },
  })
  const p2 = { step: 1, messages: [userMsg()], agent: { session: { header: { id: 's-owner', cwd: roomDir2 } } } }
  const d2 = { kind: 'enter', messages: [{ role: 'assistant', source: { kind: 'model' }, content: [{ type: 'text', text: '上一句' }] }, p2.messages[0]] }
  const outBad = await handler2.handler(p2, async () => d2)
  assert.equal(outBad.messages.length, 3)
  assert.equal(outBad.messages[2].source.kind, 'plugin:xh-garden')
  assert.equal(readFileSync(join(root2, 'chongming-state.json'), 'utf8'), '{坏的', '不覆盖坏档')
  assert.equal(warns.some((m) => m.includes('重明状态不可用')), true)
})

test('boot 接线：启用重明后唯一 pre-step 主动投递花园未读，xh_garden 工具照常；无需先调 brief', async () => {
  const root = mkdtempSync(join(ROOT, 'boot-'))
  const prevDshHome = process.env.DSH_HOME
  process.env.DSH_HOME = join(root, 'dshhome')
  mkdirSync(process.env.DSH_HOME, { recursive: true })
  const roomDir = join(root, '示例房甲')
  mkdirSync(roomDir, { recursive: true })
  const boardPath = join(root, 'garden', '留言板.md')
  seedBoard(boardPath, 3)
  writeState(boardPath, '示例房甲', '1\n')
  const dataDir = join(root, 'xinhai')
  const fishRoot = join(root, 'fish')
  const sid = 'session-garden-boot'
  const cwdKey = roomDir.replace(/\\/g, '/').toLowerCase()
  const dbPath = join(dataDir, 'frames.db')
  const seeded = openDb(dbPath)
  try {
    seeded.db.prepare('INSERT INTO ingest_batches (batchId,status) VALUES (?,?)').run('b-' + sid, 'committed')
    seeded.db.prepare('INSERT INTO frames (frameId,sessionId,cwd,date,scene,channel,batchId,messageCount) VALUES (?,?,?,?,?,?,?,?)').run('f-' + sid, sid, cwdKey, '2026-12-26', 'private', 'qq-private:42', 'b-' + sid, 1)
    seeded.db.prepare('INSERT INTO entries (entryId,frameId,sessionId,role,identity,text,tombstone) VALUES (?,?,?,?,?,?,?)').run('e-' + sid, 'f-' + sid, sid, 'inbound', 'owner', '在吗', 0)
  } finally { seeded.close() }

  const registered = []
  const hooks = []
  const logs = { info: [], warn: [] }
  const ctx = {
    logger: { info: (m) => logs.info.push(String(m)), warn: (m) => logs.warn.push(String(m)), error: () => {} },
    tools: { register(def) { registered.push(def); return () => { const i = registered.indexOf(def); if (i >= 0) registered.splice(i, 1) } } },
    on(ev, handler, opts) { const h = { ev, handler, opts }; hooks.push(h); return () => {} },
  }
  const waitFor = async (fn, ms = 4000) => {
    const started = Date.now()
    while (Date.now() - started < ms) { if (fn()) return true; await new Promise((r) => setTimeout(r, 10)) }
    return !!fn()
  }
  const app = apply(ctx, {
    fishRoot, dataDir, dshHome: process.env.DSH_HOME, timeZone: 'Asia/Shanghai',
    features: { chongmingEnabled: true, collectEnabled: false, recallEnabled: false },
    chongming: { festivalEnabled: false },
    rooms: [{ name: '示例房甲', cwd: roomDir }],
    garden: { path: boardPath },
    seam: { enabled: false },
  })
  try {
    assert.equal(await waitFor(() => registered.some((d) => d.name === 'xh_garden')), true, 'xh_garden 工具应挂上')
    assert.equal(await waitFor(() => hooks.some((h) => h.ev === 'agent/pre-step')), true, '重明 pre-step 应挂上')
    const pre = hooks.filter((h) => h.ev === 'agent/pre-step')
    assert.equal(pre.length, 1, '观隙不再自挂第二个 pre-step')
    assert.equal(logs.info.some((l) => l.includes('重明：已挂载（日期时间行、天气、节日节气、观隙日记断档提醒、花园未读')), true)
    const user = userMsg()
    const payload = { step: 1, messages: [user], agent: { session: { header: { id: sid, cwd: roomDir } } } }
    const dec = { kind: 'enter', messages: [{ role: 'assistant', source: { kind: 'model' }, content: [{ type: 'text', text: '上一句' }] }, user] }
    const out = await pre[0].handler(payload, async () => dec)
    assert.equal(out.messages.length, 4, JSON.stringify(out.messages.map((m) => m.source)))
    assert.equal(out.messages[2].source.kind, 'plugin:xh-chongming')
    assert.match(out.messages[2].content[0].text, /^(?:\d{4}-)?\d{2}-\d{2} 周[一二三四五六日] \d{2}:\d{2}$/)
    assert.equal(out.messages[3].source.kind, 'plugin:xh-garden')
    assert.equal(out.messages[3].source.form, 'unread')
    assert.equal(out.messages[3].content[0].text, '花园有 2 条新的。')
    assert.equal(readFileSync(stateFilePath(boardPath, '示例房甲'), 'utf8'), '1\n')
    assert.equal(existsSync(gardenRemindPath(boardPath, '示例房甲')), true)
    assert.equal(existsSync(join(dataDir, 'seam-state.json')), false)
    const againDec = { kind: 'enter', messages: [{ role: 'assistant', source: { kind: 'model' }, content: [{ type: 'text', text: '上一句' }] }, user] }
    const again = await pre[0].handler(payload, async () => againDec)
    assert.equal(again, againDec, '同日第二次不重复')
    const gardenTool = registered.find((d) => d.name === 'xh_garden')
    const readOut = await gardenTool.execute({ action: 'read', after: 0 }, { agent: { session: { header: { id: sid, cwd: roomDir } } } })
    assert.equal(readOut.ok, true)
    assert.equal(readOut.items.length, 3)
  } finally {
    try { app.close() } catch {}
    if (prevDshHome === undefined) delete process.env.DSH_HOME; else process.env.DSH_HOME = prevDshHome
  }
})
