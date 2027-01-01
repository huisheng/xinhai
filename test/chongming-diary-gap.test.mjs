import '../support/hub-store.mjs'
/**
 * chongming-diary-gap.test.mjs —— 重明统一投递第二阶段：
 * 日记断档计数/迁移/排序、严格与宽容写失败、旧三房现场形状迁移、独立开关。
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { apply } from '../lib/zhongshu/index.js'
import { openDb } from '../lib/store/raw/db/db.js'
import { createDiaryGapSource } from '../lib/seam/gap-source.js'
import { createGate } from '../lib/zhongshu/gate.js'
import { createChongmingHandler, emptyChongmingState, planDateLineClaim, planDiaryGapDelivery, mergeLegacyDiaryDelivery, readChongmingState } from '../lib/chongming/index.js'

const REMINDER = '（提醒：日记几天没写了。写不写都行，写点感受、情绪、想法就好，别写成账本。）'
const NOW = new Date('2026-12-29T11:14:00.000Z') // 上海 12-29 19:14 周二
const NEXT = new Date('2026-12-30T01:00:00.000Z') // 上海 12-30 09:00 周三
const NEXT2 = new Date('2026-12-31T01:00:00.000Z') // 上海 12-31 09:00 周四（跨年窗）
const OLD_MSG = { role: 'assistant', source: { kind: 'model' }, content: [{ type: 'text', text: '上一句' }] }
const USER_MSG = { role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: '在吗' }] }
function payloadOf(claimed = [USER_MSG]) { return { step: 1, messages: claimed, agent: { session: { header: { id: 's1' } } } } }
function decisionOf(claimed = [USER_MSG]) { return { kind: 'enter', messages: [OLD_MSG, ...claimed] } }
function mockCtx() {
  const hooks = []
  return { hooks, on(ev, handler, opts) { const item = { ev, handler, opts, off: false }; hooks.push(item); return () => { item.off = true } } }
}
const goodTarget = () => ({ ok: true, sessionId: 's1', roomName: '书房' })

test('纯计划：每日一次、同一断档最多两次、gapKey 变化清零并保留旧日闸；不改入参', { skip: false }, () => {
  const s0 = emptyChongmingState()
  const p1 = planDiaryGapDelivery(s0, { roomName: '书房', gapKey: '2026-12-18', today: '2026-12-20' })
  assert.equal(p1.ok, true); assert.equal(p1.insert, true); assert.equal(p1.reason, 'insert'); assert.equal(p1.changed, true)
  assert.deepEqual(s0, emptyChongmingState(), '纯函数不改原 state')
  assert.deepEqual(p1.state.diaryGap['room:书房'], { gapKey: '2026-12-18', lastReportDate: '2026-12-20', reportCount: 1 })
  const sameDay = planDiaryGapDelivery(p1.state, { roomName: '书房', gapKey: '2026-12-18', today: '2026-12-20' })
  assert.equal(sameDay.ok, true); assert.equal(sameDay.insert, false); assert.equal(sameDay.reason, 'already-reported-today'); assert.equal(sameDay.changed, false)
  const p2 = planDiaryGapDelivery(p1.state, { roomName: '书房', gapKey: '2026-12-18', today: '2026-12-21' })
  assert.equal(p2.insert, true); assert.equal(p2.state.diaryGap['room:书房'].reportCount, 2); assert.equal(p2.state.diaryGap['room:书房'].lastReportDate, '2026-12-21')
  for (const today of ['2026-12-22', '2026-12-23']) {
    const capped = planDiaryGapDelivery(p2.state, { roomName: '书房', gapKey: '2026-12-18', today })
    assert.equal(capped.ok, true); assert.equal(capped.insert, false); assert.equal(capped.reason, 'gap-reported'); assert.equal(capped.changed, false); assert.equal(capped.state.diaryGap['room:书房'].lastReportDate, '2026-12-21')
  }
  // 补账后 gapKey 变：次数清零，新断档重新可报
  const fresh = planDiaryGapDelivery(p2.state, { roomName: '书房', gapKey: '2026-12-21', today: '2026-12-23' })
  assert.equal(fresh.insert, true); assert.equal(fresh.changed, true)
  assert.deepEqual(fresh.state.diaryGap['room:书房'], { gapKey: '2026-12-21', lastReportDate: '2026-12-23', reportCount: 1 })
  // 同一天账本又补了（gapKey 变）不能抹掉当天已提醒事实：清零次数但保留 lastReportDate=今天
  const sameDayGapChange = planDiaryGapDelivery(p2.state, { roomName: '书房', gapKey: '2026-12-21', today: '2026-12-23' })
  assert.equal(sameDayGapChange.insert, true, '前一天记的是 12-21，今天 12-23 是新的一天可插')
  const prior = { version: 2, dateLine: {}, diaryGap: { 'room:书房': { gapKey: '2026-12-15', lastReportDate: '2026-12-23', reportCount: 2 } } }
  const changedSame = planDiaryGapDelivery(prior, { roomName: '书房', gapKey: '2026-12-21', today: '2026-12-23' })
  assert.equal(changedSame.ok, true); assert.equal(changedSame.insert, false); assert.equal(changedSame.reason, 'already-reported-today'); assert.equal(changedSame.changed, true)
  assert.deepEqual(changedSame.state.diaryGap['room:书房'], { gapKey: '2026-12-21', lastReportDate: '2026-12-23', reportCount: 0 })
  assert.equal(planDiaryGapDelivery(s0, { roomName: '', gapKey: '2026-12-18', today: '2026-12-20' }).ok, false)
  assert.equal(planDiaryGapDelivery(s0, { roomName: '书房', gapKey: 'bad', today: '2026-12-20' }).ok, false)
})

test('状态格式：v1 兼容为 v2；v2 坏档拒；旧 seam-state 三房计数迁入且不覆盖已有桶，现场升级当天不重复报', { skip: false }, () => {
  const root = mkdtempSync(join(tmpdir(), 'xinhai-cm-state-'))
  try {
    const file = join(root, 'chongming-state.json')
    assert.deepEqual(readChongmingState(file), { ok: true, exists: false, state: { version: 2, dateLine: {}, diaryGap: {} } })
    const v1 = JSON.stringify({ version: 1, dateLine: { 'room:示例房甲': '2026-12-30', 'no-room': '2026-12-30' } })
    writeFileSync(file, v1, 'utf8')
    const read = readChongmingState(file)
    assert.equal(read.ok, true); assert.equal(read.exists, true); assert.equal(read.state.version, 2)
    assert.deepEqual(read.state.dateLine, { 'room:示例房甲': '2026-12-30', 'no-room': '2026-12-30' }); assert.deepEqual(read.state.diaryGap, {})
    assert.equal(readFileSync(file, 'utf8'), v1, '只读兼容不改写原文件')
    const bad = [
      '{"version":2,"dateLine":{}}',
      '{"version":2,"dateLine":{},"diaryGap":{"room:a":{"gapKey":"2026-13-01","lastReportDate":null,"reportCount":0}}}',
      '{"version":2,"dateLine":{},"diaryGap":{"room:a":{"gapKey":"2026-12-01","lastReportDate":"bad","reportCount":0}}}',
      '{"version":2,"dateLine":{},"diaryGap":{"room:a":{"gapKey":"2026-12-01","lastReportDate":null,"reportCount":-1}}}',
      '{"version":3,"dateLine":{},"diaryGap":{}}',
    ]
    for (const raw of bad) { writeFileSync(file, raw, 'utf8'); assert.equal(readChongmingState(file).ok, false, raw) }
    const state = read.state
    // 现场旧 seam-state 形状
    const legacy = [
      { roomName: '示例房乙', gapKey: '2026-12-26', lastReportDate: '2026-12-29', reportCount: 2 },
      { roomName: '隔壁', gapKey: '2026-12-21', lastReportDate: '2026-12-24', reportCount: 2 },
      { roomName: '示例房甲', gapKey: '2026-12-29', lastReportDate: '2026-12-30', reportCount: 0 },
    ]
    const merged = mergeLegacyDiaryDelivery(state, legacy)
    assert.equal(merged.changed, true)
    assert.deepEqual(merged.state.dateLine, { 'room:示例房甲': '2026-12-30', 'no-room': '2026-12-30' }, '迁移不动日期桶')
    assert.deepEqual(merged.state.diaryGap, {
      'room:示例房乙': { gapKey: '2026-12-26', lastReportDate: '2026-12-29', reportCount: 2 },
      'room:隔壁': { gapKey: '2026-12-21', lastReportDate: '2026-12-24', reportCount: 2 },
      'room:示例房甲': { gapKey: '2026-12-29', lastReportDate: '2026-12-30', reportCount: 0 },
    })
    const again = mergeLegacyDiaryDelivery(merged.state, legacy)
    assert.equal(again.changed, false); assert.deepEqual(again.state, merged.state)
    // 已有新桶不被旧计数覆盖
    const occupied = { version: 2, dateLine: {}, diaryGap: { 'room:甲': { gapKey: '2026-12-20', lastReportDate: '2026-12-20', reportCount: 1 } } }
    const kept = mergeLegacyDiaryDelivery(occupied, [{ roomName: '甲', gapKey: '2026-12-01', lastReportDate: '2026-12-02', reportCount: 2 }, { roomName: '', gapKey: '2026-12-01', lastReportDate: '2026-12-02', reportCount: 1 }, { roomName: '无键', gapKey: null, reportCount: 2 }])
    assert.equal(kept.changed, false); assert.deepEqual(kept.state, occupied)
    // 2026-12-30 升级当天：不重复日期，不重复/不重置任何一间房
    assert.equal(planDateLineClaim(merged.state, 'room:示例房甲', '2026-12-30').ok, false)
    assert.equal(planDateLineClaim(merged.state, 'no-room', '2026-12-30').ok, false)
    const lsh = planDiaryGapDelivery(merged.state, { roomName: '示例房乙', gapKey: '2026-12-26', today: '2026-12-30' })
    assert.equal(lsh.insert, false); assert.equal(lsh.reason, 'gap-reported')
    const gb = planDiaryGapDelivery(merged.state, { roomName: '隔壁', gapKey: '2026-12-21', today: '2026-12-30' })
    assert.equal(gb.insert, false); assert.equal(gb.reason, 'gap-reported')
    const echo = planDiaryGapDelivery(merged.state, { roomName: '示例房甲', gapKey: '2026-12-29', today: '2026-12-30' })
    assert.equal(echo.insert, false); assert.equal(echo.reason, 'already-reported-today')
    // 日期仓换日可领新一天；旧日不可回写更早（已由时钟倒退拒绝）
    assert.equal(planDateLineClaim(merged.state, 'room:示例房甲', '2026-12-31').ok, true)
  } finally { rmSync(root, { recursive: true, force: true }) }
})

test('统一钩子：两源都有时日期在前日记在后；同日只一次；次日第二次；封顶后只余日期；状态落独立文件', { skip: false }, async () => {
  const root = mkdtempSync(join(tmpdir(), 'xinhai-cm-hook-'))
  try {
    const c = mockCtx(); let now = NOW; let targetOk = true
    const diary = { active: true, eligible: true, roomName: '书房', gapKey: '2026-12-25', text: REMINDER, legacyRooms: [] }
    const h = createChongmingHandler({ getConfig: () => ({ features: { chongmingEnabled: true } }), now: () => now, getPaths: () => ({ root, timeZone: 'Asia/Shanghai' }), resolveTarget: () => (targetOk ? goodTarget() : null), diarySource: { probe: () => diary, clearLegacy: () => true } })
    const reg = createGate(c).registerPreStep(h.handler, { prepend: true })
    assert.equal(reg.ok, true); assert.equal(c.hooks.length, 1); assert.deepEqual(c.hooks[0].opts, { prepend: true })
    const out1 = await c.hooks[0].handler(payloadOf(), async () => decisionOf())
    assert.deepEqual(out1.messages.slice(2).map((m) => [m.source.kind, m.content[0].text]), [['plugin:xh-chongming', '12-29 周二 19:14'], ['plugin:xh-seam', REMINDER]])
    assert.equal(out1.messages[2].source.form, 'date-time'); assert.equal(out1.messages[3].source.form, 'seam-reminder'); assert.equal(out1.messages[2].role, 'user'); assert.equal(out1.messages[3].role, 'user')
    const stateFile = join(root, 'chongming-state.json')
    assert.deepEqual(JSON.parse(readFileSync(stateFile, 'utf8')), { version: 2, dateLine: { 'room:书房': '2026-12-29' }, diaryGap: { 'room:书房': { gapKey: '2026-12-25', lastReportDate: '2026-12-29', reportCount: 1 } } })
    const dSame = decisionOf(); const same = await c.hooks[0].handler(payloadOf(), async () => dSame)
    assert.equal(same, dSame, '同一天两个源都不再投，原 decision 返回')
    now = NEXT
    const out2 = await c.hooks[0].handler(payloadOf(), async () => decisionOf())
    assert.deepEqual(out2.messages.slice(2).map((m) => m.content[0].text), ['12-30 周三 09:00', REMINDER])
    assert.equal(JSON.parse(readFileSync(stateFile, 'utf8')).diaryGap['room:书房'].reportCount, 2)
    now = NEXT2
    const out3 = await c.hooks[0].handler(payloadOf(), async () => decisionOf())
    assert.equal(out3.messages.length, 3); assert.equal(out3.messages[2].source.kind, 'plugin:xh-chongming')
    assert.equal(out3.messages[2].content[0].text, '2026-12-31 周四 09:00')
    const st3 = JSON.parse(readFileSync(stateFile, 'utf8'))
    assert.equal(st3.diaryGap['room:书房'].reportCount, 2); assert.equal(st3.diaryGap['room:书房'].lastReportDate, '2026-12-30'); assert.equal(st3.dateLine['room:书房'], '2026-12-31')
    assert.equal(c.hooks[0].off, false); h.dispose(); reg.off(); assert.equal(c.hooks[0].off, true)
    void targetOk
  } finally { rmSync(root, { recursive: true, force: true }) }
})

test('写失败：日期严格不投，日记宽容仍投一次；坏档原样不覆盖', { skip: false }, async () => {
  const root = mkdtempSync(join(tmpdir(), 'xinhai-cm-ro-'))
  try {
    const stateFile = join(root, 'chongming-state.json')
    writeFileSync(stateFile, JSON.stringify({ version: 2, dateLine: {}, diaryGap: {} }), 'utf8')
    chmodSync(stateFile, 0o444)
    const before = readFileSync(stateFile)
    const c = mockCtx(); const warns = []
    const hRo = createChongmingHandler({ getConfig: () => ({ features: { chongmingEnabled: true } }), logger: { warn: (m) => warns.push(String(m)) }, now: () => NOW, getPaths: () => ({ root, timeZone: 'Asia/Shanghai' }), resolveTarget: goodTarget, diarySource: { probe: () => ({ active: true, eligible: true, roomName: '书房', gapKey: '2026-12-25', text: REMINDER, legacyRooms: [] }) } }); createGate(c).registerPreStep(hRo.handler, { prepend: true })
    const out = await c.hooks[0].handler(payloadOf(), async () => decisionOf())
    assert.deepEqual(out.messages.map((m) => m.source?.kind), ['model', 'user', 'plugin:xh-seam'], '日期被写失败拦下，日记仍投')
    assert.equal(out.messages[2].content[0].text, REMINDER)
    assert.deepEqual(readFileSync(stateFile), before, '写失败不改坏/旧状态')
    assert.ok(warns.some((l) => l.includes('日期时间行本轮不投；日记提醒照常一次')))
    chmodSync(stateFile, 0o666)
    writeFileSync(stateFile, '{broken', 'utf8'); const broken = readFileSync(stateFile)
    const outBad = await c.hooks[0].handler(payloadOf(), async () => decisionOf())
    assert.equal(outBad.kind, 'enter'); assert.equal(outBad.messages.length, 2, '坏档时两源都不投')
    assert.deepEqual(readFileSync(stateFile), broken, '坏档不被覆盖')
  } finally { try { chmodSync(join(root, 'chongming-state.json'), 0o666) } catch {} ; rmSync(root, { recursive: true, force: true }) }
})

test('迁移端到端：旧 seam-state 三房计数由真实供数交还重明，保留 v1 日期桶并清理旧计数；次日正常继续', { skip: false }, async () => {
  const root = mkdtempSync(join(tmpdir(), 'xinhai-cm-migrate-'))
  try {
    writeFileSync(join(root, 'seam-state.json'), JSON.stringify({ version: 1, rooms: {
      示例房乙: { lastWriteSeen: '2026-12-26', lastWriteSource: 'single-file', lastReportDate: '2026-12-29', reportCount: 2 },
      隔壁: { lastWriteSeen: '2026-12-21', lastWriteSource: 'daily-files', lastReportDate: '2026-12-24', reportCount: 2 },
      示例房甲: { lastWriteSeen: '2026-12-29', lastWriteSource: 'daily-files', lastReportDate: '2026-12-30', reportCount: 0 },
    } }), 'utf8')
    writeFileSync(join(root, 'chongming-state.json'), JSON.stringify({ version: 1, dateLine: { 'room:示例房甲': '2026-12-30', 'no-room': '2026-12-30' } }), 'utf8')
    const config = { features: { chongmingEnabled: true }, rooms: [{ name: '示例房乙', cwd: 'C:/r/lshb' }, { name: '隔壁', cwd: 'C:/r/gb' }, { name: '示例房甲', cwd: 'C:/r/hs' }], seam: { enabled: true, thresholdDays: 1 } }
    const adapter = { sessionInfo: (id) => (id === 's-echo' ? { cwd: 'C:/r/hs', firstDate: '2026-12-01' } : null), knownHerSessions: () => new Set(['s-echo']), ownerPrivate: (id) => id === 's-echo' }
    const source = createDiaryGapSource({ paths: { root, timeZone: 'Asia/Shanghai' }, getConfig: () => config, adapter, ledgerFn: () => ({ ok: true, date: '2026-12-29', source: 'daily-files', reliable: true }), logger: { warn() {} } })
    let now = new Date('2026-12-30T00:27:00.000Z') // 上海 2026-12-30 08:27
    const c = mockCtx()
    const hMig = createChongmingHandler({ getConfig: () => config, logger: { warn() {} }, now: () => now, getPaths: () => ({ root, timeZone: 'Asia/Shanghai' }), resolveTarget: () => ({ ok: true, sessionId: 's-echo', roomName: '示例房甲' }), diarySource: source }); createGate(c).registerPreStep(hMig.handler, { prepend: true })
    const user = { role: 'user', source: { kind: 'user' } }; const old = { role: 'assistant', source: { kind: 'model' } }
    const payload = { step: 1, messages: [user], agent: { session: { header: { id: 's-echo', createdAt: Date.now() - 30 * 86400000 } } } }
    const d1 = { kind: 'enter', messages: [old, user] }
    const first = await c.hooks[0].handler(payload, async () => d1)
    assert.equal(first, d1, '升级当天示例房甲的日期已投过、断档未达门槛，不重复插也不加次数；仅完成迁移落盘')
    const cm = JSON.parse(readFileSync(join(root, 'chongming-state.json'), 'utf8'))
    assert.equal(cm.version, 2)
    assert.deepEqual(cm.dateLine, { 'room:示例房甲': '2026-12-30', 'no-room': '2026-12-30' })
    assert.deepEqual(cm.diaryGap, {
      'room:示例房乙': { gapKey: '2026-12-26', lastReportDate: '2026-12-29', reportCount: 2 },
      'room:隔壁': { gapKey: '2026-12-21', lastReportDate: '2026-12-24', reportCount: 2 },
      'room:示例房甲': { gapKey: '2026-12-29', lastReportDate: '2026-12-30', reportCount: 0 },
    })
    const seamState = JSON.parse(readFileSync(join(root, 'seam-state.json'), 'utf8'))
    assert.deepEqual(Object.keys(seamState.rooms).sort(), ['示例房甲', '隔壁', '示例房乙'].sort())
    assert.deepEqual(seamState.rooms.示例房乙, { lastWriteSeen: '2026-12-26', lastWriteSource: 'single-file' })
    assert.deepEqual(seamState.rooms.隔壁, { lastWriteSeen: '2026-12-21', lastWriteSource: 'daily-files' })
    assert.deepEqual(seamState.rooms.示例房甲, { lastWriteSeen: '2026-12-29', lastWriteSource: 'daily-files' })
    // 次日：示例房甲日期换新一天，断档已满 2 天且旧计数 0 → 日期在前，日记首次插入
    now = new Date('2026-12-31T00:27:00.000Z') // 上海 2026-12-31 08:27
    const second = await c.hooks[0].handler(payload, async () => ({ kind: 'enter', messages: [old, user] }))
    assert.equal(second.messages.length, 4)
    assert.equal(second.messages[2].source.kind, 'plugin:xh-chongming'); assert.equal(second.messages[2].content[0].text, '2026-12-31 周四 08:27')
    assert.equal(second.messages[3].source.kind, 'plugin:xh-seam'); assert.equal(second.messages[3].content[0].text, REMINDER)
    const cm2 = JSON.parse(readFileSync(join(root, 'chongming-state.json'), 'utf8'))
    assert.deepEqual(cm2.diaryGap['room:示例房甲'], { gapKey: '2026-12-29', lastReportDate: '2026-12-31', reportCount: 1 })
    assert.equal(cm2.diaryGap['room:示例房乙'].reportCount, 2); assert.equal(cm2.diaryGap['room:隔壁'].reportCount, 2)
    // 旧计数清理后，第三轮不再次迁移、不动别人计数
    const third = await c.hooks[0].handler(payload, async () => ({ kind: 'enter', messages: [old, user] }))
    assert.equal(third.messages.length, 2, '同一天两个源都投过后不再重复插入')
  } finally { rmSync(root, { recursive: true, force: true }) }
})

test('seam.gapReminderEnabled=false：只关日记断档，日期照投、xh_seam 工具照用；默认开仍投日记', { skip: false }, async () => {
  const root = mkdtempSync(join(tmpdir(), 'xinhai-cm-switch-'))
  const prevHome = process.env.DSH_HOME
  process.env.DSH_HOME = join(root, 'dsh-home'); mkdirSync(process.env.DSH_HOME, { recursive: true })
  const waitFor = async (fn, timeout = 4000) => { const t = Date.now(); while (Date.now() - t < timeout) { if (fn()) return true; await new Promise((r) => setTimeout(r, 10)) } return !!fn() }
  const dateKeyOf = (ms) => { const parts = new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Shanghai', year: 'numeric', month: '2-digit', day: '2-digit' }).formatToParts(new Date(ms)); const pick = (t) => parts.find((p) => p.type === t)?.value; return pick('year') + '-' + pick('month') + '-' + pick('day') }
  const mockCtx = () => { const registered = []; const hooks = []; const logs = { info: [], warn: [] }; return { logger: { warn: (m) => logs.warn.push(String(m)), info: (m) => logs.info.push(String(m)), error: () => {} }, tools: { register(def) { registered.push(def); return () => { const i = registered.indexOf(def); if (i >= 0) registered.splice(i, 1) } } }, on(ev, handler, opts) { const h = { ev, handler, opts, off: false }; hooks.push(h); return () => { h.off = true } }, _registered: registered, _hooks: hooks, _logs: logs } }
  const ledgerDay = dateKeyOf(Date.now() - 2 * 86400000)
  const run = async (base, gapReminderEnabled) => {
    const roomDir = join(base, 'room'); const diaryDir = join(base, 'diary'); const dataDir = join(base, 'data')
    mkdirSync(roomDir, { recursive: true }); mkdirSync(diaryDir, { recursive: true })
    writeFileSync(join(diaryDir, ledgerDay + '.md'), '# 日记\n', 'utf8')
    const sid = 'session-cm-switch'; const cwd = roomDir.replace(/\\/g, '/').toLowerCase()
    const { db, close } = openDb(join(dataDir, 'frames.db'))
    try {
      db.prepare('INSERT INTO ingest_batches (batchId,status) VALUES (?,?)').run('b-sw', 'committed')
      db.prepare('INSERT INTO frames (frameId,sessionId,cwd,date,scene,channel,batchId,messageCount) VALUES (?,?,?,?,?,?,?,?)').run('f-sw', sid, cwd, ledgerDay, 'private', 'qq-private:42', 'b-sw', 1)
      db.prepare('INSERT INTO entries (entryId,frameId,sessionId,role,identity,text,tombstone) VALUES (?,?,?,?,?,?,?)').run('e-sw', 'f-sw', sid, 'inbound', 'owner', '在吗', 0)
    } finally { close() }
    const ctx = mockCtx()
    const seamCfg = { enabled: true, thresholdDays: 1, ...(gapReminderEnabled === undefined ? {} : { gapReminderEnabled }) }
    const app = apply(ctx, { dataDir, fishRoot: join(base, 'fish'), timeZone: 'Asia/Shanghai', features: { collectEnabled: false, chongmingEnabled: true }, chongming: { festivalEnabled: false }, rooms: [{ name: '测试屋', cwd: roomDir, ledger: diaryDir, form: 'daily-files' }], seam: seamCfg })
    try {
      assert.equal(await waitFor(() => ctx._registered.some((d) => d.name === 'xh_seam')), true)
      assert.equal(await waitFor(() => ctx._hooks.some((h) => h.ev === 'agent/pre-step')), true)
      const pre = ctx._hooks.find((h) => h.ev === 'agent/pre-step')
      const user = { role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: '在吗' }] }; const old = { role: 'assistant', source: { kind: 'model' } }
      const payload = { step: 1, messages: [user], agent: { session: { header: { id: sid, cwd: roomDir, createdAt: Date.now() - 10 * 86400000 } } } }
      const out = await pre.handler(payload, async () => ({ kind: 'enter', messages: [old, user] }))
      const def = ctx._registered.find((d) => d.name === 'xh_seam')
      const books = await def.execute({ action: 'books' }, { agent: { session: { header: { id: sid, cwd: roomDir, identity: 'owner' } } } })
      return { out, books, dataDir }
    } finally { app.close() }
  }
  try {
    const off = await run(join(root, 'off'), false)
    assert.equal(off.books.ok, true, '关断档提醒不影响 xh_seam 工具')
    assert.equal(off.out.messages.length, 3, '只有日期行：观隙日记被独立开关关掉')
    assert.equal(off.out.messages[2].source.kind, 'plugin:xh-chongming')
    assert.deepEqual(JSON.parse(readFileSync(join(off.dataDir, 'chongming-state.json'), 'utf8')).diaryGap, {})
    assert.equal(existsSync(join(off.dataDir, 'seam-state.json')), false, '关掉后不读账本不写落笔事实')
    const on = await run(join(root, 'on'), undefined)
    assert.equal(on.books.ok, true)
    assert.equal(on.out.messages.length, 4, '默认开：日期在前，日记断档提醒在后')
    assert.equal(on.out.messages[2].source.kind, 'plugin:xh-chongming'); assert.equal(on.out.messages[3].source.kind, 'plugin:xh-seam')
    assert.equal(on.out.messages[3].content[0].text, REMINDER)
    assert.equal(JSON.parse(readFileSync(join(on.dataDir, 'chongming-state.json'), 'utf8')).diaryGap['room:测试屋'].reportCount, 1)
  } finally {
    if (prevHome === undefined) delete process.env.DSH_HOME; else process.env.DSH_HOME = prevHome
    rmSync(root, { recursive: true, force: true })
  }
})
test('钩子通用闸：非首步/非 enter 原样返回不写状态；日记源 claimed 为空时追加末尾；ctx.on 抛错不硬挂', { skip: false }, async () => {
  const root = mkdtempSync(join(tmpdir(), 'xinhai-cm-gates-'))
  try {
    const c = mockCtx()
    const diary = { active: true, eligible: true, roomName: '书房', gapKey: '2026-12-25', text: REMINDER, legacyRooms: [] }
    const hGate = createChongmingHandler({ getConfig: () => ({ features: { chongmingEnabled: true } }), now: () => NOW, getPaths: () => ({ root, timeZone: 'Asia/Shanghai' }), resolveTarget: () => goodTarget(), diarySource: { probe: () => diary } }); createGate(c).registerPreStep(hGate.handler, { prepend: true })
    const stateFile = join(root, 'chongming-state.json')
    const d = decisionOf()
    const step2 = await c.hooks[0].handler({ ...payloadOf(), step: 2 }, async () => d)
    assert.equal(step2, d); assert.equal(existsSync(stateFile), false, '非首步不投不写')
    const cont = { kind: 'continue', messages: [OLD_MSG] }
    const nonEnter = await c.hooks[0].handler(payloadOf([]), async () => cont)
    assert.equal(nonEnter, cont); assert.equal(existsSync(stateFile), false, '非 enter 不投不写')
    // claimed 为空：旧日记锚点规则是追加末尾；日期源要求有真实用户消息，所以只有日记
    const emptyPayload = { step: 1, messages: [], agent: { session: { header: { id: 's1' } } } }
    const baseDecision = { kind: 'enter', messages: [OLD_MSG] }
    const out = await c.hooks[0].handler(emptyPayload, async () => baseDecision)
    assert.equal(out.messages.length, 2); assert.equal(out.messages[0], OLD_MSG); assert.equal(out.messages[1].source.kind, 'plugin:xh-seam')
    assert.equal(JSON.parse(readFileSync(stateFile, 'utf8')).diaryGap['room:书房'].reportCount, 1)
    assert.equal(JSON.parse(readFileSync(stateFile, 'utf8')).dateLine['room:书房'], undefined, '没有真实用户不投日期')
  } finally { rmSync(root, { recursive: true, force: true }) }
  const throwing = { on() { throw new Error('host refuses') } }
  const failedHandler = createChongmingHandler({ getConfig: () => ({ features: { chongmingEnabled: true } }), getPaths: () => ({ root, timeZone: 'Asia/Shanghai' }), resolveTarget: () => null })
  const failed = createGate(throwing).registerPreStep(failedHandler.handler, { prepend: true })
  assert.equal(failed.ok, false); assert.match(failed.reason, /agent\/pre-step 挂不上/)
})
