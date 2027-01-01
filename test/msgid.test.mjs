/**
 * T-124 采集补链路单测：
 *   - 事件触发：turn/end 去抖、窗口内多次只采一次、采集中再来的事件合并、dispose 后不再触发；
 *   - msgId：解析取值、幂等迁移（补列 + 索引、数据不动）、按 sessionId+msgId 去重、缺号留空。
 */

import { test, before, after } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { openDb } from '../lib/store/raw/db/db.js'
import { ensureEntryMsgId } from '../lib/store/raw/db/schema.js'
import { parseSession } from '../lib/store/hinge/process/parse.js'
import { ingestSession } from '../lib/store/hinge/index.js'
import { resolveConfig } from '../lib/store/config.js'
import { registerAutoCollect } from '../lib/store/hinge/auto-collect.js'

let tmp
before(() => { tmp = mkdtempSync(join(tmpdir(), 'xinhai-msgid-')) })
after(() => { rmSync(tmp, { recursive: true, force: true }) })

const TS = 1733452800000
const line = (obj) => JSON.stringify(obj)

// ---------------- A. 事件触发（turn/end 去抖） ----------------

/** 手搓时钟：可 advance，定时器按到期顺序执行。 */
function fakeClock() {
  let now = 0
  const timers = new Map()
  let seq = 0
  return {
    setTimeoutFn(fn, ms) {
      const handle = { id: ++seq }
      timers.set(handle, { at: now + ms, fn })
      return handle
    },
    clearTimeoutFn(handle) {
      if (handle) timers.delete(handle)
    },
    advance(ms) {
      now += ms
      let guard = 0
      for (;;) {
        const due = [...timers.entries()].filter(([, t]) => t.at <= now).sort((a, b) => a[1].at - b[1].at)
        if (due.length === 0) break
        const [handle, t] = due[0]
        timers.delete(handle)
        t.fn()
        if ((guard += 1) > 100) break
      }
    },
    pending: () => timers.size,
  }
}

const basePaths = { dshHome: 'x' }
const baseStore = { db: {} }

function hookWith(overrides = {}) {
  const clock = fakeClock()
  const calls = []
  const handlers = {}
  const ctx = {
    registerSessionEvent(cb) { handlers['session/event'] = cb; return { ok: true, off: () => { handlers['session/event'] = null } } },
  }
  const cfg = { ...resolveConfig({}).autoCollect, ...overrides }
  const hook = registerAutoCollect(ctx, {
    paths: basePaths,
    store: baseStore,
    cfg,
    collect: async (args) => { calls.push(args) },
    knownIds: () => new Set(),
    listFiles: async () => [],
    log: () => {},
    setTimeoutFn: clock.setTimeoutFn,
    clearTimeoutFn: clock.clearTimeoutFn,
  })
  return { clock, calls, handlers, hook }
}

test('turn/end 事件触发：去抖窗口内多次事件只采一次，窗口走完才采', async () => {
  const { clock, calls, handlers, hook } = hookWith({ onTurnEnd: true, eventTriggerSeconds: 180 })
  const cb = handlers['session/event']
  assert.equal(typeof cb, 'function')

  cb({ header: { id: 's1' } }, { type: 'turn/end' })
  clock.advance(60 * 1000)
  cb({ header: { id: 's1' } }, { type: 'turn/end' })
  clock.advance(60 * 1000)
  cb({ header: { id: 's1' } }, { type: 'turn/end' })
  assert.equal(calls.length, 0, '窗口内不应触发采集')

  clock.advance(180 * 1000)
  await Promise.resolve()
  assert.deepEqual(calls.map((c) => c.session), ['s1'])
  assert.equal(clock.pending(), 0)
  hook.dispose()
})

test('turn/end 去抖按会话分开：两个会话各自计时', async () => {
  const { clock, calls, handlers, hook } = hookWith({ onTurnEnd: true, eventTriggerSeconds: 180 })
  const cb = handlers['session/event']
  cb({ header: { id: 's1' } }, { type: 'turn/end' })
  cb({ header: { id: 's2' } }, { type: 'turn/end' })
  clock.advance(180 * 1000)
  await Promise.resolve()
  assert.deepEqual(calls.map((c) => c.session).sort(), ['s1', 's2'])
  hook.dispose()
})

test('采集中再来的事件合并：同一会话在跑时不并发第二次', async () => {
  const clock = fakeClock()
  const handlers = {}
  let release
  let running = 0
  let maxRunning = 0
  const calls = []
  const cfg = { ...resolveConfig({}).autoCollect, onTurnEnd: true, eventTriggerSeconds: 180 }
  const hook = registerAutoCollect(
    { registerSessionEvent(cb) { handlers['session/event'] = cb; return { ok: true, off: () => { handlers['session/event'] = null } } } },
    {
      paths: basePaths,
      store: baseStore,
      cfg,
      collect: (args) => {
        calls.push(args)
        running += 1
        maxRunning = Math.max(maxRunning, running)
        return new Promise((r) => { release = () => { running -= 1; r() } })
      },
      knownIds: () => new Set(),
      listFiles: async () => [],
      log: () => {},
      setTimeoutFn: clock.setTimeoutFn,
      clearTimeoutFn: clock.clearTimeoutFn,
    },
  )
  const cb = handlers['session/event']

  cb({ header: { id: 's1' } }, { type: 'turn/end' })
  clock.advance(180 * 1000)      // 第一次触发，采集卡住不返回
  await Promise.resolve()
  assert.equal(calls.length, 1)

  cb({ header: { id: 's1' } }, { type: 'turn/end' })
  clock.advance(180 * 1000)      // 第二次到点时上一次还在跑 → 合并掉
  await Promise.resolve()
  assert.equal(maxRunning, 1, '同一会话不允许并发采集')

  release()
  await Promise.resolve()
  hook.dispose()
})

test('onTurnEnd 关 / eventTriggerSeconds=0：不挂 turn/end 触发', async () => {
  const off1 = hookWith({ onTurnEnd: false, eventTriggerSeconds: 180 })
  off1.handlers['session/event']?.({ header: { id: 's1' } }, { type: 'turn/end' })
  off1.clock.advance(1000 * 1000)
  await Promise.resolve()
  assert.equal(off1.calls.length, 0)
  off1.hook.dispose()

  const off2 = hookWith({ onTurnEnd: true, eventTriggerSeconds: 0 })
  off2.handlers['session/event']?.({ header: { id: 's1' } }, { type: 'turn/end' })
  off2.clock.advance(1000 * 1000)
  await Promise.resolve()
  assert.equal(off2.calls.length, 0)
  off2.hook.dispose()
})

test('dispose 清去抖定时器：已排队的那次不再采', async () => {
  const { clock, calls, handlers, hook } = hookWith({ onTurnEnd: true, eventTriggerSeconds: 180 })
  handlers['session/event']({ header: { id: 's1' } }, { type: 'turn/end' })
  hook.dispose()
  clock.advance(1000 * 1000)
  await Promise.resolve()
  assert.equal(calls.length, 0)
})

test('compaction/end 与 turn/end 共用一条监听：开哪路只认哪路', async () => {
  const { clock, calls, handlers, hook } = hookWith({ onCompaction: true, onTurnEnd: false })
  const cb = handlers['session/event']
  cb({ header: { id: 'c1' } }, { type: 'compaction/end' })
  await Promise.resolve()
  cb({ header: { id: 'c1' } }, { type: 'turn/end' })
  clock.advance(1000 * 1000)
  await Promise.resolve()
  assert.deepEqual(calls.map((c) => c.session), ['c1'])
  hook.dispose()
})

// ---------------- B. msgId ----------------

function sess(extra = []) {
  return [
    line({ type: 'session', id: 'session-m1', createdAt: TS, cwd: 'C:/x', agentPreset: 'desktop', data: {} }),
    line({ type: 'turn/start', seq: 1, time: TS, data: { turn: 1 } }),
    line({
      type: 'user/message', seq: 2, time: TS + 1000,
      data: { id: 'u-aaa', source: { kind: 'user' }, content: [{ type: 'text', text: '帮我看下星图的环带结构' }] },
    }),
    line({
      type: 'assistant/message', seq: 3, time: TS + 2000,
      data: { turn: 1, message: { id: 'a-bbb', content: [{ type: 'text', text: '好的，环带分内外两层。' }] } },
    }),
    ...extra,
  ].join('\n')
}

test('解析：msgId 取 data.id / data.message.id，缺号留空不瞎填', () => {
  const extra = [
    line({
      type: 'user/message', seq: 4, time: TS + 3000,
      data: { source: { kind: 'user' }, content: [{ type: 'text', text: '这条没有消息号，看看留空对不对' }] },
    }),
  ]
  const parsed = parseSession(sess(extra), { id: 'session-m1' })
  const all = parsed.frames.flatMap((f) => f.entries)
  assert.equal(all.find((e) => e.text.includes('环带结构')).msgId, 'u-aaa')
  assert.equal(all.find((e) => e.text.includes('环带分内外两层')).msgId, 'a-bbb')
  assert.equal(all.find((e) => e.text.includes('没有消息号')).msgId, '')
})

test('迁移：老库缺列 → 补列 + 建索引，行数不变；再跑一次幂等', () => {
  const path = join(tmp, 'legacy.db')
  const { db, close } = openDb(path)
  const parsed = parseSession(sess(), { id: 'session-m1' })
  ingestSession(db, parsed)
  const before = db.prepare('SELECT COUNT(*) c FROM entries').get().c
  // 模拟老库：把列拆掉（SQLite 3.35+ 支持 DROP COLUMN）
  db.exec('DROP INDEX IF EXISTS idx_entries_msgid')
  db.exec('ALTER TABLE entries DROP COLUMN msgId')
  assert.equal(db.prepare('PRAGMA table_info(entries)').all().some((c) => c.name === 'msgId'), false)

  const r1 = ensureEntryMsgId(db)
  assert.equal(r1.migrated, true)
  assert.equal(db.prepare('PRAGMA table_info(entries)').all().some((c) => c.name === 'msgId'), true)
  assert.equal(db.prepare('SELECT COUNT(*) c FROM entries').get().c, before, '迁移不许动数据')
  const idx = db.prepare("SELECT name FROM sqlite_master WHERE type='index' AND name='idx_entries_msgid'").all()
  assert.equal(idx.length, 1)

  const r2 = ensureEntryMsgId(db)
  assert.equal(r2.migrated, false)
  assert.equal(r2.reason, 'already-has-msgid')
  close()
})

test('P0-3：0.5.20 之前的老库文件，openDb 整体打开也不许崩（建表语句不再先建 msgId 索引）', () => {
  const path = join(tmp, 'legacy-reopen.db')
  const a = openDb(path)
  const parsed = parseSession(sess(), { id: 'session-m2' })
  ingestSession(a.db, parsed)
  const before = a.db.prepare('SELECT COUNT(*) c FROM entries').get().c
  // 退回没有 msgId 列的老形态，然后整个关掉，模拟"拿到一份旧备份"
  a.db.exec('DROP INDEX IF EXISTS idx_entries_msgid')
  a.db.exec('ALTER TABLE entries DROP COLUMN msgId')
  a.close()

  const b = openDb(path) // 这一步在修复前会抛 no such column: msgId
  assert.equal(b.db.prepare('PRAGMA table_info(entries)').all().some((c) => c.name === 'msgId'), true, '打开即补列')
  assert.equal(
    b.db.prepare("SELECT name FROM sqlite_master WHERE type='index' AND name='idx_entries_msgid'").all().length,
    1,
    '索引由 ensureEntryMsgId 建回来',
  )
  assert.equal(b.db.prepare('SELECT COUNT(*) c FROM entries').get().c, before, '旧库存档一条不许少')
  b.close()
})

test('落库：msgId 写进列；同会话同号同文只留一条；同号异文就地更新不新增', () => {
  const { db, close } = openDb(join(tmp, 'dedupe.db'))
  const p1 = parseSession(sess(), { id: 'session-m1' })
  const r1 = ingestSession(db, p1)
  assert.equal(r1.entries, 2)
  const rows1 = db.prepare('SELECT entryId, msgId FROM entries ORDER BY seq').all()
  assert.deepEqual(rows1.map((r) => r.msgId), ['u-aaa', 'a-bbb'])

  // 同一消息换了个 seq 再来一遍（seq 漂移）：靠 msgId 认出是同一条，不新增
  const moved = sess().replace('seq":2', 'seq":22').replace('seq":3', 'seq":23')
  const p2 = parseSession(moved, { id: 'session-m1' })
  const r2 = ingestSession(db, p2)
  assert.equal(db.prepare('SELECT COUNT(*) c FROM entries').get().c, 2, '同号同文不该多出一条')
  assert.ok(r2.dupByMsgId >= 1)

  // 同号异文（消息被编辑）：沿用原行就地更新，不新建
  const edited = sess().replace('帮我看下星图的环带结构', '帮我看下星图的旋臂结构')
  const p3 = parseSession(edited, { id: 'session-m1' })
  ingestSession(db, p3)
  const rows3 = db.prepare('SELECT msgId, text FROM entries WHERE msgId = ?').all('u-aaa')
  assert.equal(rows3.length, 1)
  assert.ok(rows3[0].text.includes('旋臂'))
  assert.equal(db.prepare('SELECT COUNT(*) c FROM entries').get().c, 2)
  close()
})

test('落库：没有 msgId 的老口径不变（同文不同 seq 仍各成一条）', () => {
  const { db, close } = openDb(join(tmp, 'nomid.db'))
  try {
    const base = sess().replace(/"id":"[ua]-[a-z]+",?/g, '')
    const p1 = parseSession(base, { id: 'session-m1' })
    ingestSession(db, p1)
    const n1 = db.prepare('SELECT COUNT(*) c FROM entries').get().c
    const moved = base.replace('seq":2', 'seq":22').replace('seq":3', 'seq":23')
    ingestSession(db, parseSession(moved, { id: 'session-m1' }))
    const n2 = db.prepare('SELECT COUNT(*) c FROM entries').get().c
    assert.equal(n1, 2)
    assert.equal(n2, 4, '缺号时按旧口径：不同 seq 各成一条')
    assert.equal(db.prepare('SELECT COUNT(*) c FROM entries WHERE msgId IS NOT NULL').get().c, 0)
  } finally {
    close()
  }
})

// ---------------- C. 增量跳过（T-125） ----------------

const termCount = (db, seq) => db.prepare(
  'SELECT COUNT(*) c FROM terms WHERE entry = (SELECT rowid FROM entries WHERE seq = ?)',
).get(seq).c

test('增量跳过：一字未改的重采整行不动（不计更新、倒排不重写）', () => {
  const { db, close } = openDb(join(tmp, 'skip1.db'))
  try {
    ingestSession(db, parseSession(sess(), { id: 'session-m1' }))
    const t1 = termCount(db, 2)
    const r2 = ingestSession(db, parseSession(sess(), { id: 'session-m1' }))
    assert.equal(r2.entries, 0)
    assert.equal(r2.updated, 0)
    assert.equal(r2.skippedUnchanged, 2)
    assert.equal(termCount(db, 2), t1, '跳过时倒排行数不变')
    assert.equal(db.prepare('SELECT COUNT(*) c FROM entries').get().c, 2)
  } finally {
    close()
  }
})

test('增量跳过可关：skipUnchanged:false 退回逐行覆盖（对照口径）', () => {
  const { db, close } = openDb(join(tmp, 'skip2.db'))
  try {
    ingestSession(db, parseSession(sess(), { id: 'session-m1' }))
    const r2 = ingestSession(db, parseSession(sess(), { id: 'session-m1' }), {}, { skipUnchanged: false })
    assert.equal(r2.skippedUnchanged, 0)
    assert.equal(r2.updated, 2)
  } finally {
    close()
  }
})

test('增量跳过仍补消息号：老行缺 msgId 时只做单列回填，不重写正文与倒排', () => {
  const { db, close } = openDb(join(tmp, 'skip3.db'))
  try {
    // 先按无号入库（模拟老版本采过的行）
    const noId = sess().replace(/"id":"[ua]-[a-z]+",?/g, '')
    ingestSession(db, parseSession(noId, { id: 'session-m1' }))
    const t1 = termCount(db, 2)
    assert.equal(db.prepare("SELECT COUNT(*) c FROM entries WHERE msgId IS NOT NULL AND msgId <> ''").get().c, 0)

    const r2 = ingestSession(db, parseSession(sess(), { id: 'session-m1' }))
    assert.equal(r2.skippedUnchanged, 2, '正文没变仍算跳过')
    assert.equal(r2.updated, 0)
    const rows = db.prepare('SELECT seq, msgId FROM entries ORDER BY seq').all()
    assert.deepEqual(rows.map((r) => r.msgId), ['u-aaa', 'a-bbb'], '跳过时把宿主消息号补上')
    assert.equal(termCount(db, 2), t1, '回填不碰倒排')
  } finally {
    close()
  }
})

test('增量跳过不放过派生缺失：倒排被清掉的老行会被重写回来', () => {
  const { db, close } = openDb(join(tmp, 'skip4.db'))
  try {
    ingestSession(db, parseSession(sess(), { id: 'session-m1' }))
    db.prepare('DELETE FROM terms WHERE entry = (SELECT rowid FROM entries WHERE seq = 2)').run()
    assert.equal(termCount(db, 2), 0)
    const r2 = ingestSession(db, parseSession(sess(), { id: 'session-m1' }))
    assert.equal(r2.skippedUnchanged, 1, '只有派生完好的那条跳过')
    assert.equal(r2.updated, 1, '倒排丢了的那条重写')
    assert.ok(termCount(db, 2) > 0, '倒排补回来了')
  } finally {
    close()
  }
})
