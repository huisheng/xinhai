import '../support/hub-store.mjs'
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync, existsSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { ALL_FEATURES_ON, DEFAULTS, FEATURES_ALL_OFF, resolveConfig } from '../lib/store/config.js'
import { readClockFacts } from '../lib/chongming/clock-source.js'
import { createGate } from '../lib/zhongshu/gate.js'
import { createChongmingDateLineHandler, claimDateLine, chongmingStatePath, dateLineBucket, evaluateChongmingDateLine, readChongmingState, renderDateTimeLine, CHONGMING_DATE_TIME_FORM, CHONGMING_SOURCE_KIND } from '../lib/chongming/index.js'

const CFG_ON = { features: { chongmingEnabled: true } }
const NOW = new Date('2026-12-29T11:14:00.000Z') // 上海 2026-12-29 19:14 周二
const userMsg = { role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: '在吗' }] }
function payloadOf({ sid = 's1', claimed = [userMsg], step = 1, header = {} } = {}) {
  return { step, messages: claimed, agent: { session: { header: { id: sid, cwd: 'C:/room', ...header } } } }
}
function decisionOf(user = userMsg) {
  const old = { role: 'assistant', source: { kind: 'model' }, content: [{ type: 'text', text: '上一句' }] }
  return { kind: 'enter', messages: [old, user] }
}
function mockCtx() {
  const hooks = []
  return { hooks, on(ev, fn) { const h = { ev, fn }; hooks.push(h); return () => { const i = hooks.indexOf(h); if (i >= 0) hooks.splice(i, 1) } } }
}
function targetFor(sid = 's1', roomName = '书房') { return () => ({ ok: true, sessionId: sid, roomName }) }

test('clock facts use the given timeZone and format date line with cross-year boundaries', () => {
  const f = readClockFacts({ now: new Date('2026-12-29T11:14:00Z'), timeZone: 'Asia/Shanghai' })
  assert.deepEqual({ dateKey: f.dateKey, weekdayLabel: f.weekdayLabel, hour: f.hour, minute: f.minute, inCrossYearWindow: f.inCrossYearWindow }, { dateKey: '2026-12-29', weekdayLabel: '周二', hour: 19, minute: 14, inCrossYearWindow: false })
  assert.equal(renderDateTimeLine(f), '12-29 周二 19:14')
  const dec31 = readClockFacts({ now: new Date('2026-12-31T15:59:00Z'), timeZone: 'Asia/Shanghai' })
  assert.equal(renderDateTimeLine(dec31), '2026-12-31 周四 23:59')
  const jan1 = readClockFacts({ now: new Date('2026-12-31T16:00:00Z'), timeZone: 'Asia/Shanghai' })
  assert.equal(jan1.dateKey, '2027-01-01'); assert.equal(jan1.weekdayLabel, '周五'); assert.equal(jan1.inCrossYearWindow, true)
  assert.equal(renderDateTimeLine(jan1), '2027-01-01 周五 00:00')
  const jan3 = readClockFacts({ now: new Date('2027-01-03T15:59:00Z'), timeZone: 'Asia/Shanghai' })
  assert.equal(renderDateTimeLine(jan3), '2027-01-03 周日 23:59')
  const jan4 = readClockFacts({ now: new Date('2027-01-03T16:00:00Z'), timeZone: 'Asia/Shanghai' })
  assert.equal(renderDateTimeLine(jan4), '01-04 周一 00:00')
  assert.throws(() => readClockFacts({ now: NOW, timeZone: '' }))
  assert.throws(() => readClockFacts({ now: NOW, timeZone: 'Not/AZone' }))
  assert.throws(() => readClockFacts({ now: 'not-a-date', timeZone: 'Asia/Shanghai' }))
  assert.throws(() => renderDateTimeLine({ dateKey: '2026-13-40', weekdayLabel: '周一', hour: 1, minute: 2 }))
})

test('pure policy rejects all non-turns before calling the target resolver', () => {
  let calls = 0
  const resolver = () => { calls += 1; return { ok: true, sessionId: 's1', roomName: '书房' } }
  const evalWith = (overrides = {}) => evaluateChongmingDateLine({ payload: payloadOf(), decision: decisionOf(), cfg: CFG_ON, resolveTarget: resolver, now: NOW, timeZone: 'Asia/Shanghai', ...overrides })
  assert.equal(evalWith({ cfg: {} }).reason, 'disabled')
  assert.equal(evalWith({ cfg: { features: { chongmingEnabled: false } } }).reason, 'disabled')
  assert.equal(evalWith({ cfg: { features: { recallHintEnabled: true } } }).reason, 'disabled')
  assert.equal(evalWith({ payload: payloadOf({ step: 2 }) }).reason, 'not-first-step')
  assert.equal(evalWith({ decision: { kind: 'continue', messages: [] } }).reason, 'not-enter')
  assert.equal(evalWith({ payload: { step: 1, messages: [userMsg], agent: { session: { header: { cwd: 'C:/room' } } } } }).reason, 'no-session')
  for (const header of [{ origin: 'subagent' }, { origin: 'side' }, { origin: 'rewind' }, { delegationDepth: 1 }, { parentSession: 's0' }]) {
    assert.equal(evalWith({ payload: payloadOf({ header }) }).reason, 'not-owner-session')
  }
  assert.equal(evalWith({ payload: payloadOf({ claimed: [] }) }).reason, 'no-claimed-messages')
  assert.equal(evalWith({ payload: payloadOf({ claimed: [{ ...userMsg, source: { kind: 'user', guest: true } }, userMsg] }) }).reason, 'guest-message')
  assert.equal(evalWith({ payload: payloadOf({ claimed: [{ ...userMsg, source: { kind: 'user', principal: { kind: 'guest' } } }] }) }).reason, 'guest-message')
  assert.equal(evalWith({ payload: payloadOf({ claimed: [{ role: 'assistant', source: { kind: 'model' } }] }), decision: { kind: 'enter', messages: [{ role: 'assistant', source: { kind: 'model' } }] } }).reason, 'last-claimed-not-real-user')
  const earlier = { role: 'user', source: { kind: 'user' } }; const tail = { role: 'assistant', source: { kind: 'model' } }
  assert.equal(evalWith({ payload: payloadOf({ claimed: [earlier, tail] }), decision: { kind: 'enter', messages: [earlier, tail] } }).reason, 'last-claimed-not-real-user')
  const other = { role: 'user', source: { kind: 'user' } }
  assert.equal(evalWith({ payload: payloadOf({ claimed: [other] }), decision: decisionOf() }).reason, 'claimed-not-in-decision')
  assert.equal(evalWith({ resolveTarget: null }).reason, 'no-target-resolver')
  assert.equal(calls, 0, 'target resolver must not be called for rejected turns')
})

test('confirmed owner-private turn renders one line and target/clock failures fail closed', () => {
  const p = payloadOf(); const d = decisionOf()
  let called = 0; const resolver = (arg) => { called += 1; assert.equal(arg, p); return { ok: true, sessionId: 's1', roomName: '  书房  ' } }
  const ok = evaluateChongmingDateLine({ payload: p, decision: d, cfg: CFG_ON, resolveTarget: resolver, now: NOW, timeZone: 'Asia/Shanghai' })
  assert.equal(ok.insert, true); assert.equal(ok.reason, 'confirmed'); assert.equal(ok.line, '12-29 周二 19:14'); assert.equal(ok.dateKey, '2026-12-29'); assert.equal(ok.roomName, '书房'); assert.equal(ok.insertAt, 2); assert.equal(called, 1)
  const thrown = evaluateChongmingDateLine({ payload: p, decision: d, cfg: CFG_ON, resolveTarget: () => { throw new Error('x') }, now: NOW, timeZone: 'Asia/Shanghai' })
  assert.equal(thrown.reason, 'target-error')
  assert.equal(evaluateChongmingDateLine({ payload: p, decision: d, cfg: CFG_ON, resolveTarget: () => null, now: NOW, timeZone: 'Asia/Shanghai' }).reason, 'not-confirmed-owner-private')
  assert.equal(evaluateChongmingDateLine({ payload: p, decision: d, cfg: CFG_ON, resolveTarget: () => ({ ok: true, sessionId: 'other', roomName: '书房' }), now: NOW, timeZone: 'Asia/Shanghai' }).reason, 'target-session-mismatch')
  assert.equal(evaluateChongmingDateLine({ payload: p, decision: d, cfg: CFG_ON, resolveTarget: () => ({ ok: true, sessionId: 's1', roomName: 123 }), now: NOW, timeZone: 'Asia/Shanghai' }).reason, 'invalid-target-room')
  assert.equal(evaluateChongmingDateLine({ payload: p, decision: d, cfg: CFG_ON, resolveTarget: resolver, now: NOW, timeZone: '' }).reason, 'clock-unavailable')
  const noRoom = evaluateChongmingDateLine({ payload: p, decision: d, cfg: CFG_ON, resolveTarget: targetFor('s1', ''), now: NOW, timeZone: 'Asia/Shanghai' })
  assert.equal(noRoom.insert, true); assert.equal(noRoom.roomName, '')
})

test('attach inserts after the claimed user only after writing state; room and no-room buckets are per-day', async () => {
  const root = mkdtempSync(join(tmpdir(), 'xinhai-chongming-'))
  try {
    const c = mockCtx(); let enabled = true; let now = NOW; let roomName = '书房'
    const h = createChongmingDateLineHandler({ getConfig: () => ({ features: { chongmingEnabled: enabled } }), now: () => now, getPaths: () => ({ root, timeZone: 'Asia/Shanghai' }), resolveTarget: () => ({ ok: true, sessionId: 's1', roomName }) })
    const reg = createGate(c).registerPreStep(h.handler, { prepend: true })
    assert.equal(reg.ok, true); assert.equal(c.hooks.length, 1); assert.equal(c.hooks[0].ev, 'agent/pre-step')
    const d1 = decisionOf(); const oldLen = d1.messages.length; const oldFirst = d1.messages[0]
    const out1 = await c.hooks[0].fn(payloadOf(), async () => d1)
    assert.equal(out1.messages.length, 3); assert.equal(d1.messages.length, oldLen, 'original decision array untouched'); assert.equal(out1.messages[0], oldFirst)
    assert.equal(out1.messages[1], userMsg); const inserted = out1.messages[2]
    assert.equal(inserted.role, 'user'); assert.equal(inserted.source.kind, CHONGMING_SOURCE_KIND); assert.equal(inserted.source.form, CHONGMING_DATE_TIME_FORM); assert.equal(inserted.content[0].text, '12-29 周二 19:14'); assert.equal(typeof inserted.id, 'string'); assert.ok(inserted.id.length > 0)
    const stateFile = join(root, 'chongming-state.json')
    assert.deepEqual(JSON.parse(readFileSync(stateFile, 'utf8')), { version: 2, dateLine: { 'room:书房': '2026-12-29' }, diaryGap: {} })
    assert.equal(existsSync(join(root, 'seam-state.json')), false)
    const out2 = await c.hooks[0].fn(payloadOf(), async () => decisionOf())
    assert.equal(out2.messages.length, 2, 'same room same day only once')
    roomName = ''; const out3 = await c.hooks[0].fn(payloadOf(), async () => decisionOf())
    assert.equal(out3.messages.length, 3); assert.deepEqual(JSON.parse(readFileSync(stateFile, 'utf8')).dateLine, { 'room:书房': '2026-12-29', 'no-room': '2026-12-29' })
    assert.equal((await c.hooks[0].fn(payloadOf(), async () => decisionOf())).messages.length, 2, 'no-room bucket also once per day')
    roomName = '书房'; now = new Date('2026-12-30T01:00:00Z') // 上海 12-30 09:00 周三
    const out4 = await c.hooks[0].fn(payloadOf({ claimed: [userMsg] }), async () => decisionOf())
    assert.equal(out4.messages.length, 3); assert.equal(out4.messages[2].content[0].text, '12-30 周三 09:00')
    assert.equal(JSON.parse(readFileSync(stateFile, 'utf8')).dateLine['room:书房'], '2026-12-30')
    now = new Date('2026-12-31T01:00:00Z'); enabled = false
    const out5 = await c.hooks[0].fn(payloadOf(), async () => decisionOf())
    assert.equal(out5.messages.length, 2, 'switching off hot stops delivery')
    assert.equal(JSON.parse(readFileSync(stateFile, 'utf8')).dateLine['room:书房'], '2026-12-30')
    h.dispose(); reg.off(); assert.equal(c.hooks.length, 0)
  } finally { rmSync(root, { recursive: true, force: true }) }
})

test('corrupt or unwritable state fails closed without overwriting; state dates validate and clock rollback is refused', async () => {
  const root = mkdtempSync(join(tmpdir(), 'xinhai-chongming-bad-'))
  try {
    const stateFile = chongmingStatePath({ root })
    assert.equal(stateFile, join(root, 'chongming-state.json'))
    assert.equal(dateLineBucket(' 书房 '), 'room:书房'); assert.equal(dateLineBucket(''), 'no-room'); assert.equal(dateLineBucket(null), 'no-room')
    assert.throws(() => chongmingStatePath({ root: '' }))
    assert.equal(readChongmingState(stateFile).ok, true); assert.equal(readChongmingState(stateFile).exists, false)
    writeFileSync(stateFile, '{"version":1,"dateLine":', 'utf8'); const badBytes = readFileSync(stateFile)
    assert.deepEqual(readChongmingState(stateFile), { ok: false, exists: true, state: null, reason: 'bad-json' })
    const c = mockCtx(); const hBad = createChongmingDateLineHandler({ getConfig: () => CFG_ON, now: () => NOW, getPaths: () => ({ root, timeZone: 'Asia/Shanghai' }), resolveTarget: targetFor('s1', '书房') }); createGate(c).registerPreStep(hBad.handler, { prepend: true })
    const untouched = decisionOf(); const out = await c.hooks[0].fn(payloadOf(), async () => untouched)
    assert.equal(out, untouched, 'bad state must not inject'); assert.deepEqual(readFileSync(stateFile), badBytes, 'bad state file must not be overwritten')
    writeFileSync(stateFile, JSON.stringify({ version: 1, dateLine: { 'room:书房': '2026-12-30' } }), 'utf8')
    const before = readFileSync(stateFile, 'utf8'); const back = await c.hooks[0].fn(payloadOf(), async () => decisionOf())
    assert.equal(back.messages.length, 2, 'clock earlier than recorded date must not inject again')
    assert.equal(readFileSync(stateFile, 'utf8'), before, 'clock rollback must not rewrite state')
    assert.equal(claimDateLine({ statePath: stateFile, bucketKey: 'room:书房', dateKey: '2026-12-31' }).ok, true)
    assert.deepEqual(claimDateLine({ statePath: stateFile, bucketKey: 'room:书房', dateKey: '2026-12-30' }), { ok: false, reason: 'clock-before-record' })
    assert.deepEqual(claimDateLine({ statePath: stateFile, bucketKey: 'room:书房', dateKey: 'not-date' }), { ok: false, reason: 'invalid-date' })
    const future = JSON.parse(readFileSync(stateFile, 'utf8')).dateLine['room:书房']; assert.equal(future, '2026-12-31')
    writeFileSync(stateFile, JSON.stringify({ version: 2, dateLine: {} }), 'utf8'); assert.equal(readChongmingState(stateFile).reason, 'bad-shape')
    writeFileSync(stateFile, JSON.stringify({ version: 1, dateLine: { x: '2026-02-30' } }), 'utf8'); assert.equal(readChongmingState(stateFile).reason, 'bad-date')
    writeFileSync(stateFile, JSON.stringify({ version: 1, dateLine: { x: '2025-02-29' } }), 'utf8'); assert.equal(readChongmingState(stateFile).reason, 'bad-date')
  } finally { rmSync(root, { recursive: true, force: true }) }
})

test('hidden switch defaults off, is not enumerable, and ALL_FEATURES_ON does not turn it on', () => {
  assert.equal(Object.keys(DEFAULTS.features).length, 31)
  assert.equal(Object.prototype.propertyIsEnumerable.call(DEFAULTS.features, 'chongmingEnabled'), false)
  assert.equal(DEFAULTS.features.chongmingEnabled, false)
  assert.equal(ALL_FEATURES_ON.chongmingEnabled, false); assert.equal(FEATURES_ALL_OFF.chongmingEnabled, false)
  assert.equal(resolveConfig({}).features.chongmingEnabled, false)
  const clean = resolveConfig({ features: { collectEnabled: false } }).features
  assert.equal(clean.chongmingEnabled, false); assert.equal(Object.keys(clean).includes('chongmingEnabled'), false)
  const on = resolveConfig({ features: { chongmingEnabled: true } }).features
  assert.equal(on.chongmingEnabled, true); assert.equal(Object.keys(on).includes('chongmingEnabled'), true)
  assert.equal(on.recallHintEnabled, false, 'independent from recall hint'); assert.equal(on.negationDownweightEnabled, false)
  assert.equal(resolveConfig({ xinhai: { features: { chongmingEnabled: 'true' } } }).features.chongmingEnabled, true)
  assert.equal(resolveConfig({ features: { chongmingEnabled: false } }).features.chongmingEnabled, false)
})

test('chongming modules stay free of DB, audience and memory imports (static boundary)', () => {
  const root = new URL('../lib/chongming/', import.meta.url)
  const files = ['clock-source.js', 'state.js', 'date-line.js', 'festival.js', 'weather.js', 'turn.js', 'index.js', 'runtime-port.js']
  const text = files.map((f) => readFileSync(new URL(f, root), 'utf8')).join('\n')
  for (const forbidden of ['node:sqlite', 'DatabaseSync', 'audienceOf', 'audience.js', 'sessionWorld', 'seam/watch', 'seam/adapt', 'query_log', 'frames.db', 'SELECT ', 'INSERT ', 'UPDATE ', 'DELETE ']) {
    assert.equal(text.includes(forbidden), false, `must not contain ${forbidden}`)
  }
  const imports = files.flatMap((f) => [...readFileSync(new URL(f, root), 'utf8').matchAll(/from\s+['"]([^'"]+)['"]/g)].map((m) => m[1]))
  assert.deepEqual([...new Set(imports)].sort(), ['./clock-source.js', './date-line.js', './festival.js', './runtime-port.js', './state.js', './turn.js', './weather.js', 'node:crypto', 'node:fs', 'node:path'])
  assert.equal(imports.some((spec) => spec.startsWith('../')), false, '重明不得直接引用其他顶层模块（依赖只经自身 runtime-port 注入）')
})
