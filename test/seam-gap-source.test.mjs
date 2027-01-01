import '../support/hub-store.mjs'
/**
 * seam-gap-source.test.mjs —— 观隙断档供数（资格、固定原句、落笔事实、旧计数交还重明迁移）。
 */
import { test, before, after } from 'node:test'
import assert from 'node:assert/strict'
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { lastWriteFact } from '../lib/hub/sources/lite.js'
import { parseSeamConfig } from '../lib/store/config.js'
import { emptyState, readState } from '../lib/store/state.js'
import { createDiaryGapSource, evaluateDiaryGapSource, isGuestMessage, reminderText, sessionIdOf } from '../lib/seam/gap-source.js'

let root
before(() => { root = mkdtempSync(join(tmpdir(), 'xinhai-gap-source-')) })
after(() => { rmSync(root, { recursive: true, force: true }) })

const REMINDER = '（提醒：日记几天没写了。写不写都行，写点感受、情绪、想法就好，别写成账本。）'
const ROOM_CWD = 'C:/Users/Test/示例工作区'
const SID = 'session-aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa'
const SID_TODAY = 'session-bbbbbbbb-bbbb-bbbb-bbbb-bbbbbbbbbbbb'
const HISTORY_CREATED = new Date(2026, 10, 14, 9, 0, 0).getTime()

function seamConfig(overrides = {}, roomOverrides = {}) {
  return { enabled: true, thresholdDays: 1, ...overrides, rooms: [{ name: '示例工作区', cwd: ROOM_CWD, ledger: ROOM_CWD + '/流水账.md', form: 'single-file', ...roomOverrides }] }
}
function makeAdapt({ sessions = {}, known = [] } = {}) {
  const map = new Map()
  for (const [id, info] of Object.entries(sessions)) { map.set(id, info); if (id.startsWith('session-')) map.set(id.slice(8), info) }
  const her = new Set(known)
  for (const id of known) if (id.startsWith('session-')) her.add(id.slice(8))
  return { sessionInfo: (id) => map.get(id) ?? null, knownHerSessions: () => her, ownerPrivate: () => true }
}
const ROOM_INFO = { cwd: ROOM_CWD, firstDate: '2026-11-14', lastDate: '2026-12-20', count: 5 }
function makePayload({ id = SID, createdAt = HISTORY_CREATED, step = 1, messages = [{ role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: '在吗' }] }], header = {} } = {}) {
  return { step, messages, agent: { session: { header: { id, createdAt, ...header } } } }
}
function ledgerAt(date, source = 'single-file') { return () => ({ ok: true, date, source, reliable: true }) }

test('供数资格：日差到门槛给固定原句，落笔事实写回；每天一次和同一断档上限不归这里', { skip: false }, () => {
  const state = emptyState()
  const base = { payload: makePayload(), seam: seamConfig(), state, today: '2026-12-20', adapt: makeAdapt({ sessions: { [SID]: ROOM_INFO } }), ledgerFn: ledgerAt('2026-12-18') }
  const out = evaluateDiaryGapSource(base)
  assert.equal(out.active, true); assert.equal(out.eligible, true); assert.equal(out.reason, 'gap-due'); assert.equal(out.text, REMINDER)
  assert.equal(out.gapDays, 2); assert.equal(out.gapKey, '2026-12-18'); assert.equal(out.roomName, '示例工作区')
  assert.equal(out.factsChanged, true); assert.deepEqual(out.legacyRooms, [])
  assert.equal('insert' in out, false, '供数器不决定投递')
  assert.deepEqual(state.rooms.示例工作区, { lastWriteSeen: '2026-12-18', lastWriteSource: 'single-file', lastReportDate: null, reportCount: 0 })
  // 同一天再问仍然 eligible：每日闸与同断档两次由重明状态决定
  const twice = evaluateDiaryGapSource({ ...base, state: emptyState() })
  assert.equal(twice.eligible, true)
})

test('thresholdDays：0 差 1 天即达门槛；2 差 2 天不够、差 3 天才够；不足时给 no-gap 且不改计数', { skip: false }, () => {
  const adapt = makeAdapt({ sessions: { [SID]: ROOM_INFO } })
  const call = (thresholdDays, today, date = '2026-12-18') => evaluateDiaryGapSource({ payload: makePayload(), seam: seamConfig({ thresholdDays }), state: emptyState(), today, adapt, ledgerFn: ledgerAt(date) })
  assert.equal(call(0, '2026-12-19').eligible, true)
  const early = call(2, '2026-12-20'); assert.equal(early.eligible, false); assert.equal(early.reason, 'no-gap'); assert.equal(early.gapDays, 2)
  const due = call(2, '2026-12-21'); assert.equal(due.eligible, true); assert.equal(due.text, REMINDER)
})

test('资格闸：未启用、独立关闭、无会话、子体、访客、非明确主人私聊、无房、新会话今天首帧都拒；有历史/正证放行', { skip: false }, () => {
  const adapt = makeAdapt({ sessions: { [SID]: ROOM_INFO } })
  const base = { payload: makePayload(), seam: seamConfig(), state: emptyState(), today: '2026-12-20', adapt, ledgerFn: ledgerAt('2026-12-18') }
  const call = (o) => evaluateDiaryGapSource({ ...base, ...o })
  assert.deepEqual([call({ seam: seamConfig({ enabled: false }) }).active, call({ seam: seamConfig({ enabled: false }) }).reason], [false, 'disabled'])
  assert.deepEqual([call({ seam: seamConfig({ gapReminderEnabled: false }) }).active, call({ seam: seamConfig({ gapReminderEnabled: false }) }).reason], [false, 'reminder-disabled'])
  assert.equal(call({ payload: makePayload({ id: '' }) }).reason, 'no-session')
  for (const header of [{ origin: 'subagent' }, { origin: 'side' }, { origin: 'rewind' }, { parentSession: 'session-x' }, { delegationDepth: 1 }]) {
    const out = call({ payload: makePayload({ header }) }); assert.equal(out.eligible, false); assert.equal(out.reason, 'not-owner')
  }
  for (const message of [{ role: 'user', source: { kind: 'user', guest: true } }, { role: 'user', source: { kind: 'user', principal: { kind: 'guest' } } }]) {
    const out = call({ payload: makePayload({ messages: [message] }) }); assert.equal(out.eligible, false); assert.equal(out.reason, 'guest-side')
  }
  for (const [label, a] of [['missing', { ...adapt, ownerPrivate: undefined }], ['false', { ...adapt, ownerPrivate: () => false }], ['throws', { ...adapt, ownerPrivate: () => { throw new Error('no') } }]]) {
    const state = emptyState(); const out = evaluateDiaryGapSource({ ...base, state, adapt: a })
    assert.equal(out.eligible, false, label); assert.equal(out.reason, 'not-owner-private', label); assert.deepEqual(state.rooms, {}, label)
  }
  assert.equal(call({ adapt: { ...adapt, sessionInfo: undefined } }).reason, 'no-room')
  assert.equal(call({ adapt: { ...adapt, sessionInfo: () => ({ cwd: 'C:/outside' }) } }).reason, 'no-room')
  const todayCreated = new Date(2026, 11, 20, 22, 47, 0).getTime()
  const fresh = { ...ROOM_INFO, firstDate: '2026-12-20' }
  assert.equal(call({ payload: makePayload({ id: SID_TODAY, createdAt: todayCreated }), adapt: makeAdapt({ sessions: { [SID_TODAY]: fresh } }) }).reason, 'new-session-today')
  assert.equal(call({ payload: makePayload({ id: SID_TODAY, createdAt: todayCreated }), adapt: makeAdapt({ sessions: { [SID_TODAY]: { ...ROOM_INFO, firstDate: '2026-12-19' } } }) }).eligible, true)
  assert.equal(call({ payload: makePayload({ id: SID_TODAY, createdAt: undefined }), adapt: makeAdapt({ sessions: { [SID_TODAY]: fresh } }) }).eligible, true)
  assert.equal(call({ payload: makePayload({ id: SID_TODAY, createdAt: todayCreated }), adapt: makeAdapt({ sessions: { [SID_TODAY]: fresh }, known: [SID_TODAY] }) }).eligible, true)
  assert.equal(call({ payload: makePayload({ id: SID, createdAt: todayCreated }), adapt: makeAdapt({ sessions: { [SID]: { ...ROOM_INFO, firstDate: '2026-12-20' } }, known: [SID.slice(8)] }) }).eligible, true, '短号台账也认')
})

test('账本读不出/空/未配置都只回供数失败；mtime 兜底照旧记录 source', { skip: false }, () => {
  const adapt = makeAdapt({ sessions: { [SID]: ROOM_INFO } })
  const cases = [
    { lw: { ok: false, error: 'unreadable' }, reason: 'ledger-unreadable', logs: ['读不出账本（示例工作区）：读不出账本'] },
    { lw: { ok: false, error: 'empty' }, reason: 'ledger-empty', logs: [] },
    { lw: { ok: false, error: 'unconfigured' }, reason: 'ledger-unconfigured', logs: ['读不出账本（示例工作区）：未配置账本目录'] },
  ]
  for (const c of cases) {
    const state = emptyState(); const logs = []
    const out = evaluateDiaryGapSource({ payload: makePayload(), seam: seamConfig(), state, today: '2026-12-20', adapt, ledgerFn: () => c.lw, log: (m) => logs.push(m) })
    assert.equal(out.eligible, false, c.reason); assert.equal(out.reason, c.reason); assert.deepEqual(state.rooms, {}); assert.deepEqual(logs, c.logs)
  }
  const state = emptyState()
  const out = evaluateDiaryGapSource({ payload: makePayload(), seam: seamConfig(), state, today: '2026-12-20', adapt, ledgerFn: () => ({ ok: true, date: '2026-12-18', source: 'mtime', reliable: false }) })
  assert.equal(out.eligible, true); assert.equal(state.rooms.示例工作区.lastWriteSource, 'mtime')
  const thrown = evaluateDiaryGapSource({ payload: makePayload(), seam: seamConfig(), state: emptyState(), today: '2026-12-20', adapt, ledgerFn: () => { throw new Error('boom') } })
  assert.equal(thrown.reason, 'ledger-unreadable'); assert.equal(thrown.eligible, false)
})

test('日记轨、工具小函数与文本：有 diary 按日计算、没配回退 ledger；提醒固定原句不随 word 变', { skip: false }, () => {
  const dir = mkdtempSync(join(root, 'diary-'))
  try {
    const ledger = join(dir, '流水账.md'); const diary = join(dir, '日记.md')
    writeFileSync(ledger, '# 流水账\n\n## 12-18 · 第十八笔\n\n账\n', 'utf8')
    writeFileSync(diary, '# 日记\n\n## 12-20 · 一篇\n\n话\n', 'utf8')
    const room = { name: '屋', cwd: dir, ledger, form: 'single-file', diary }
    assert.equal(lastWriteFact({ room, today: '2026-12-21' }).date, '2026-12-18')
    assert.equal(lastWriteFact({ room, today: '2026-12-21', track: 'diary' }).date, '2026-12-20')
    assert.equal(lastWriteFact({ room: { ...room, diary: '' }, today: '2026-12-21', track: 'diary' }).date, '2026-12-18')
  } finally { rmSync(dir, { recursive: true, force: true }) }
  assert.equal(reminderText({ word: '账' }), REMINDER)
  assert.equal(sessionIdOf({ header: { id: 'a' } }), 'a'); assert.equal(sessionIdOf({ session: { header: { id: 'b' } } }), 'b'); assert.equal(sessionIdOf({ id: 'c' }), 'c'); assert.equal(sessionIdOf({}), ''); assert.equal(sessionIdOf(null), '')
  assert.equal(isGuestMessage({ source: { guest: true } }), true); assert.equal(isGuestMessage({ source: { principal: { kind: 'guest' } } }), true); assert.equal(isGuestMessage({ source: { kind: 'user' } }), false); assert.equal(isGuestMessage(null), false)
  const cfg = seamConfig({ gapReminderEnabled: true })
  const out = evaluateDiaryGapSource({ payload: makePayload(), seam: cfg, state: emptyState(), today: '2026-12-20', adapt: makeAdapt({ sessions: { [SID]: ROOM_INFO } }), ledgerFn: ledgerAt('2026-12-18') })
  assert.equal(out.text, REMINDER)
})

test('parseSeamConfig：gapReminderEnabled 默认 true，只有显式 false 关；顶层/旧段都能读', { skip: false }, () => {
  const room = { name: '屋', cwd: 'C:/x' }
  assert.equal(parseSeamConfig({ rooms: [room], seam: { enabled: true } }).gapReminderEnabled, true)
  assert.equal(parseSeamConfig({ rooms: [room], seam: { enabled: true, gapReminderEnabled: false } }).gapReminderEnabled, false)
  assert.equal(parseSeamConfig({ rooms: [room], gapReminderEnabled: false }).gapReminderEnabled, false)
  assert.equal(parseSeamConfig({ seam: { enabled: true, gapReminderEnabled: 'false', rooms: [room] } }).gapReminderEnabled, true, '只认布尔 false')
  assert.equal(parseSeamConfig({ xinhai: { rooms: [room], seam: { enabled: true, gapReminderEnabled: false } } }).gapReminderEnabled, false)
  assert.equal(parseSeamConfig({}).gapReminderEnabled, true)
})

test('createDiaryGapSource：写落笔事实不写计数；旧计数保留待交还；clearLegacy 后只余事实；开关关闭不写', { skip: false }, () => {
  const dir = mkdtempSync(join(root, 'factory-'))
  try {
    const stateFile = join(dir, 'seam-state.json')
    const config = { rooms: [{ name: '示例工作区', cwd: ROOM_CWD, ledger: ROOM_CWD + '/流水账.md', form: 'single-file' }], seam: { enabled: true, thresholdDays: 1 } }
    const adapter = makeAdapt({ sessions: { [SID]: ROOM_INFO } })
    let current = config
    const logs = []
    const source = createDiaryGapSource({ paths: { root: dir, timeZone: 'Asia/Shanghai' }, getConfig: () => current, logger: { warn: (m) => logs.push(m) }, adapter, statePath: stateFile, ledgerFn: ledgerAt('2026-12-18') })
    const p1 = source.probe(makePayload(), { now: new Date('2026-12-20T04:00:00Z'), timeZone: 'Asia/Shanghai' })
    assert.equal(p1.eligible, true); assert.equal(p1.factsChanged, true); assert.deepEqual(p1.legacyRooms, [])
    const rawFacts = JSON.parse(readFileSync(stateFile, 'utf8'))
    assert.deepEqual(rawFacts, { version: 1, rooms: { 示例工作区: { lastWriteSeen: '2026-12-18', lastWriteSource: 'single-file' } } })
    assert.deepEqual(readState(stateFile).rooms.示例工作区, { lastWriteSeen: '2026-12-18', lastWriteSource: 'single-file', lastReportDate: null, reportCount: 0 })

    // 旧格式：目标房计数因账本前进清零但 lastReportDate 保留；另一间旧计数原样。写事实时仍保留四字段等重明迁走
    writeFileSync(stateFile, JSON.stringify({ version: 1, rooms: {
      示例工作区: { lastWriteSeen: '2026-12-15', lastWriteSource: 'single-file', lastReportDate: '2026-12-19', reportCount: 2 },
      别屋: { lastWriteSeen: '2026-12-17', lastWriteSource: 'daily-files', lastReportDate: '2026-12-18', reportCount: 2 },
    } }), 'utf8')
    const p2 = source.probe(makePayload(), { now: new Date('2026-12-20T04:00:00Z'), timeZone: 'Asia/Shanghai' })
    assert.equal(p2.eligible, true); assert.equal(p2.factsChanged, true)
    assert.deepEqual(p2.legacyRooms, [
      { roomName: '示例工作区', gapKey: '2026-12-18', lastReportDate: '2026-12-19', reportCount: 0 },
      { roomName: '别屋', gapKey: '2026-12-17', lastReportDate: '2026-12-18', reportCount: 2 },
    ])
    const held = JSON.parse(readFileSync(stateFile, 'utf8')).rooms
    assert.equal(held.示例工作区.reportCount, 0); assert.equal(held.示例工作区.lastReportDate, '2026-12-19'); assert.equal(held.别屋.reportCount, 2)
    assert.equal(source.clearLegacy(), true)
    const factsOnly = JSON.parse(readFileSync(stateFile, 'utf8')).rooms
    assert.deepEqual(factsOnly.示例工作区, { lastWriteSeen: '2026-12-18', lastWriteSource: 'single-file' })
    assert.deepEqual(factsOnly.别屋, { lastWriteSeen: '2026-12-17', lastWriteSource: 'daily-files' })
    const p3 = source.probe(makePayload(), { now: new Date('2026-12-20T04:00:00Z'), timeZone: 'Asia/Shanghai' })
    assert.deepEqual(p3.legacyRooms, [], '清理后不再有旧计数')

    // 独立开关只影响断档供数：关掉直接 active false，不读账本也不写状态
    const before = readFileSync(stateFile, 'utf8')
    current = { ...config, seam: { ...config.seam, gapReminderEnabled: false } }
    const off = source.probe(makePayload(), { now: new Date('2026-12-20T04:00:00Z'), timeZone: 'Asia/Shanghai' })
    assert.equal(off.active, false); assert.equal(off.reason, 'reminder-disabled'); assert.equal(readFileSync(stateFile, 'utf8'), before)
    assert.equal(existsSync(stateFile), true); assert.deepEqual(logs, [])
  } finally { rmSync(dir, { recursive: true, force: true }) }
})
