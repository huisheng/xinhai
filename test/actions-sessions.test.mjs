import '../support/hub-store.mjs'
/**
 * T-116 备用库「翻得开」出口：sessions 会话清单 / list 按会话与日期翻 / 时间正序。
 * 只测目录视图，不碰检索打分链路。
 */

import { test, before, after } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { openDb } from '../lib/store/raw/db/db.js'
import { parseSession } from '../lib/store/hinge/process/parse.js'
import { ingestSession } from '../lib/store/hinge/index.js'
import { buildAudience } from '../lib/hub/audience.js'
import { runAction } from '../lib/hub/actions.js'
import { BudgetTracker } from '../lib/hub/budget.js'
import { DEFAULTS , FEATURES_ALL_OFF } from '../lib/store/config.js'

let tmp
before(() => {
  tmp = mkdtempSync(join(tmpdir(), 'xinhai-sessions-'))
})
after(() => {
  rmSync(tmp, { recursive: true, force: true })
})

const TS = 1733452800000
const line = (obj) => JSON.stringify(obj)
const budget = () => new BudgetTracker(DEFAULTS.budget)

/** 造一份会话：turns 每项一轮，time 递增，方便验时间正序。 */
function buildSession(id, turns, { cwd = 'C:/x/默认区', gapMs = 3000 } = {}) {
  const lines = [line({ type: 'session', id, createdAt: TS, cwd, agentPreset: 'desktop', data: {} })]
  let seq = 1
  turns.forEach((t, i) => {
    const turn = i + 1
    lines.push(line({ type: 'turn/start', seq: seq++, time: TS + i * gapMs, data: { turn } }))
    lines.push(line({
      type: 'user/message', seq: seq++, time: TS + i * gapMs + 1000,
      data: { source: { kind: 'user' }, content: [{ type: 'text', text: t.user }] },
    }))
    lines.push(line({
      type: 'assistant/message', seq: seq++, time: TS + i * gapMs + 2000,
      data: { turn, message: { content: [{ type: 'text', text: t.assistant }] } },
    }))
  })
  return parseSession(lines.join('\n'), { id })
}

function seed(db) {
  ingestSession(db, buildSession('session-AAA', [
    { user: '第一条：先把存档捋一遍', assistant: '好，先列会话。' },
    { user: '第二条：顺手看看环带', assistant: '环带分内外两层。' },
    { user: '第三条：今天就到这儿', assistant: '收到。' },
  ], { cwd: 'C:/Users/example/Documents/deepseek-harness/客厅' }))
  ingestSession(db, buildSession('session-BBB', [
    { user: '另一个会话的开头', assistant: '嗯。' },
  ], { cwd: 'C:/Users/example/.dsh-fish/home' }))
}

test('sessions：列会话清单，带短号 / 条数 / 轮数 / 目录 / 开头一句', () => {
  const { db, close } = openDb(join(tmp, 's1.db'))
  try {
    seed(db)
    const res = runAction(db, 'sessions', { allWorkspaces: true }, budget())
    assert.ok(res.ok)
    assert.equal(res.total, 2)
    assert.match(res.text, /session-AAA/)
    assert.match(res.text, /session-BBB/)
    assert.match(res.text, /条\/\d+轮/)
    assert.match(res.text, /第一条：先把存档捋一遍/)
    assert.match(res.text, /共 2 个会话/)
    // 目录只露末两段，不甩整条路径
    assert.match(res.text, /deepseek-harness\/客厅/)
    assert.doesNotMatch(res.text, /C:\/Users\/example/)
  } finally {
    close()
  }
})

test('sessions：limit / offset 分页，total 仍是全量', () => {
  const { db, close } = openDb(join(tmp, 's2.db'))
  try {
    seed(db)
    const first = runAction(db, 'sessions', { allWorkspaces: true, limit: 1 }, budget())
    assert.equal(first.total, 2)
    assert.equal(first.hits, 1)
    const second = runAction(db, 'sessions', { allWorkspaces: true, limit: 1, offset: 1 }, budget())
    assert.equal(second.hits, 1)
    assert.notEqual(first.text.split('\n')[0], second.text.split('\n')[0])
  } finally {
    close()
  }
})

test('list：相对日期注记开关打开后才补括号，关着就一个字符都不动', () => {
  const { db, close } = openDb(join(tmp, 's10.db'))
  try {
    ingestSession(db, buildSession('session-RD', [
      { user: '昨天那批帧对上了', assistant: '好。' },
      { user: '前天还差两条', assistant: '记下了。' },
    ], { cwd: 'C:/x/相对日期' }))
    const args = { allWorkspaces: true, session: 'session-RD', limit: 10 }
    const off = runAction(db, 'list', args, budget(), {
      features: { ...FEATURES_ALL_OFF, relativeDateNoteEnabled: false },
    })
    assert.doesNotMatch(off.text, /（=\d{4}-\d{2}-\d{2}）/)
    const on = runAction(db, 'list', args, budget(), {
      features: { ...FEATURES_ALL_OFF, relativeDateNoteEnabled: true },
    })
    assert.match(on.text, /昨天（=2024-12-05）/)
    assert.match(on.text, /前天（=2024-12-04）/)
  } finally {
    close()
  }
})

test('list：会话短号前缀就能翻，不必给全串', () => {
  const { db, close } = openDb(join(tmp, 's3.db'))
  try {
    seed(db)
    const res = runAction(db, 'list', { allWorkspaces: true, session: 'session-AAA', limit: 10 }, budget())
    assert.ok(res.ok)
    assert.match(res.text, /第一条：先把存档捋一遍/)
    assert.match(res.text, /第三条：今天就到这儿/)
    assert.doesNotMatch(res.text, /另一个会话的开头/)
  } finally {
    close()
  }
})

test('list：order=asc 从头正序，默认仍最新在前', () => {
  const { db, close } = openDb(join(tmp, 's4.db'))
  try {
    seed(db)
    const asc = runAction(db, 'list', { allWorkspaces: true, session: 'session-AAA', order: 'asc', limit: 10 }, budget())
    const desc = runAction(db, 'list', { allWorkspaces: true, session: 'session-AAA', limit: 10 }, budget())
    const ascText = asc.text
    const descText = desc.text
    assert.ok(ascText.indexOf('第一条：先把存档捋一遍') < ascText.indexOf('第三条：今天就到这儿'))
    assert.ok(descText.indexOf('第三条：今天就到这儿') < descText.indexOf('第一条：先把存档捋一遍'))
  } finally {
    close()
  }
})

test('list：日期认 2026-12-06 / 20261206 / 12-06 三种写法', () => {
  const { db, close } = openDb(join(tmp, 's5.db'))
  try {
    seed(db)
    const day = new Date(TS).toISOString().slice(0, 10)
    const long = runAction(db, 'list', { allWorkspaces: true, since: day, until: day, limit: 20 }, budget())
    const short = runAction(db, 'list', { allWorkspaces: true, since: day.slice(5), until: day.slice(5), limit: 20 }, budget())
    const compact = runAction(db, 'list', { allWorkspaces: true, since: day.replaceAll('-', ''), until: day.replaceAll('-', ''), limit: 20 }, budget())
    assert.ok(long.hits > 0)
    assert.equal(short.hits, long.hits)
    assert.equal(compact.hits, long.hits)
    // 规模行与列表同口径：会话 / 日期收窄后不会退回「本目录无归档」
    assert.match(short.text, /（\d+ 条/)
  } finally {
    close()
  }
})

test('read：会话短号 + 序号能定位到条目', () => {
  const { db, close } = openDb(join(tmp, 's6.db'))
  try {
    seed(db)
    const listed = runAction(db, 'list', { allWorkspaces: true, session: 'session-AAA', order: 'asc', limit: 1 }, budget())
    const seq = /session-AAA:(\d+)\)/.exec(listed.text)?.[1]
    assert.ok(seq, '列表行里应带 会话:序号')
    const read = runAction(db, 'read', { allWorkspaces: true, session: 'session-AAA', entry: seq }, budget())
    assert.ok(read.ok, read.note)
    assert.match(read.text, /第一条：先把存档捋一遍/)
  } finally {
    close()
  }
})

/** 造一个群会话：帧场景改 group，入站条目身份改 heard（与采集落库后的形态一致）。 */
function seedGroup(db, id, cwd, text) {
  const parsed = buildSession(id, [{ user: text, assistant: '在。' }], { cwd })
  for (const f of parsed.frames) {
    f.scene = 'group'
    for (const e of f.entries) if (e.role === 'inbound') e.identity = 'heard'
  }
  ingestSession(db, parsed)
}

test('sessions：外人侧加群墙，只列当前这个群；取不到群号则全空', () => {
  const { db, close } = openDb(join(tmp, 's7.db'))
  try {
    seedGroup(db, 'session-G1', 'C:/x/群一', '群一里说的话')
    seedGroup(db, 'session-G2', 'C:/x/群二', '群二里说的话')
    const guest = buildAudience({ side: 'guest', sessionId: 'session-G1', cwd: 'C:/x/群一' })
    const res = runAction(db, 'sessions', { cwd: 'C:/x/群一', __audience: guest }, budget())
    assert.ok(res.ok)
    assert.match(res.text, /session-G1/)
    // 别的群不该出现在目录里（连开头一句都不该漏）
    assert.doesNotMatch(res.text, /session-G2/)
    assert.doesNotMatch(res.text, /群二里说的话/)

    // 拿不到当前群号：保守给空，不列全库群会话
    const noSid = buildAudience({ side: 'guest', sessionId: '', cwd: 'C:/x/群一' })
    const empty = runAction(db, 'sessions', { cwd: 'C:/x/群一', __audience: noSid }, budget())
    assert.equal(empty.total, 0)
    assert.doesNotMatch(empty.text, /session-G1/)
  } finally {
    close()
  }
})

test('read：外人侧不出「本轮工具」行，主人侧照出', () => {
  const { db, close } = openDb(join(tmp, 's8.db'))
  try {
    const parsed = buildSession('session-TL', [{ user: '看看工具痕迹', assistant: '嗯。' }], { cwd: 'C:/x/群三' })
    for (const f of parsed.frames) {
      f.scene = 'group'
      f.toolRefs = [{ tool: 'read_file', resultChars: 120 }]
      for (const e of f.entries) if (e.role === 'inbound') e.identity = 'heard'
    }
    // 落库要 toolTraceEnabled（帧级痕迹），出口要 toolTraceLineEnabled（这一行）——两个开才看得见。
    const features = { ...FEATURES_ALL_OFF, toolTraceEnabled: true, toolTraceLineEnabled: true }
    ingestSession(db, parsed, {}, features)
    const guest = buildAudience({ side: 'guest', sessionId: 'session-TL', cwd: 'C:/x/群三' })
    // 先用主人侧 list 拿到真实序号（seq 是事件序号，不是轮次）
    const listed = runAction(db, 'list', { allWorkspaces: true, session: 'session-TL', order: 'asc', limit: 1 }, budget())
    const seq = /session-TL:(\d+)\)/.exec(listed.text)?.[1]
    assert.ok(seq, listed.text)
    const guestRead = runAction(db, 'read', {
      cwd: 'C:/x/群三', session: 'session-TL', entry: seq, __audience: guest,
    }, budget(), { features })
    const ownerRead = runAction(db, 'read', {
      cwd: 'C:/x/群三', session: 'session-TL', entry: seq, allWorkspaces: true,
    }, budget(), { features })
    assert.ok(guestRead.ok, guestRead.note)
    assert.ok(ownerRead.ok, ownerRead.note)
    assert.doesNotMatch(guestRead.text, /本轮工具/)
    assert.match(ownerRead.text, /本轮工具/)
  } finally {
    close()
  }
})


test('会话短号：find / gc / reassign 与 read 同口径（唯一才认，不唯一要人补长）', async () => {
  const { mkdirSync, writeFileSync } = await import('node:fs')
  const { db, close } = openDb(join(tmp, 'short-id.db'))
  try {
    seed(db)
    const cold = join(tmp, 'short-id-cold')
    for (const id of ['session-AAA', 'session-BBB']) mkdirSync(join(cold, id), { recursive: true })
    writeFileSync(join(cold, 'session-AAA', 'session.v4.jsonl.zstd'), 'x')

    // find：短号唯一命中 → 照常检索
    const f = runAction(db, 'find', { query: '环带', session: 'session-AA', allWorkspaces: true }, budget(), { relevance: { minScore: 0 } })
    assert.ok(f.ok, f.note)
    assert.ok(Array.isArray(f.hits) && f.hits.length > 0)

    // find：两家共用前缀 → 不猜，直接让人补长
    const amb = runAction(db, 'find', { query: '环带', session: 'session-', allWorkspaces: true }, budget())
    assert.equal(amb.ok, false)
    assert.match(amb.note, /没有唯一匹配/)

    // gc：只认短号 → 预览锁定那一个会话
    const g = runAction(db, 'gc', { session: 'session-AA' }, budget(), { paths: { cold } })
    assert.ok(g.ok, g.note)
    assert.match(g.text, /session-AAA/)
    assert.doesNotMatch(g.text, /session-BBB/)

    // reassign：短号也能归类
    const r = runAction(db, 'reassign', { session: 'session-BB', cwd: 'C:/Users/example/Documents/deepseek-harness/书房' }, budget())
    assert.ok(r.ok, r.note)
    const cwd = db.prepare('SELECT DISTINCT cwd FROM frames WHERE sessionId = ?').all('session-BBB').map((x) => x.cwd)
    assert.deepEqual(cwd, ['c:/users/example/documents/deepseek-harness/书房'])
  } finally {
    close()
  }
})
