import '../support/hub-store.mjs'
/** 第三轮审阅 P0 边界回归（隔离 worktree round4）：受众、隐藏计数、词表、断档提醒。 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, mkdirSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { openDb } from '../lib/store/raw/db/db.js'
import { parseSession } from '../lib/store/hinge/process/parse.js'
import { ingestSession } from '../lib/store/hinge/index.js'
import { audienceOfSession, buildAudience, SIDE } from '../lib/hub/audience.js'
import { runAction } from '../lib/hub/actions.js'
import { BudgetTracker } from '../lib/hub/budget.js'
import { DEFAULTS } from '../lib/store/config.js'
import { evaluateDiaryGapSource } from '../lib/seam/gap-source.js'

const line = (o) => JSON.stringify(o)
const TS = 1766700000000
function sessionText(id, cwd, userText, assistantText) {
  const rows = [line({ type: 'session', id, createdAt: TS, cwd, agentPreset: 'desktop', data: {} }),
    line({ type: 'turn/start', seq: 1, time: TS, data: { turn: 1 } })]
  if (userText) rows.push(line({ type: 'user/message', seq: 2, time: TS + 1000, data: { source: { kind: 'user' }, content: [{ type: 'text', text: userText }] } }))
  if (assistantText) rows.push(line({ type: 'assistant/message', seq: 3, time: TS + 2000, data: { turn: 1, message: { content: [{ type: 'text', text: assistantText }] } } }))
  return rows.join('\n')
}
function withDb(name, fn) {
  const dir = mkdtempSync(join(tmpdir(), name))
  const { db, close } = openDb(join(dir, 'frames.db'))
  try { return fn(db, dir) } finally { close(); rmSync(dir, { recursive: true, force: true }) }
}
const guest = (sid = 'qqb-g-100', cwd = 'C:/g') => buildAudience({ side: 'guest', world: 'group', sessionId: sid, cwd })
const owner = (cwd = 'C:/x') => buildAudience({ side: 'owner', world: 'private', cwd })

test('P0-R06：无身份私聊不默认主人；唯一 committed owner 入站证据可确认，混合证据 fail-closed', () => {
  withDb('xh-r06-', (db, dir) => {
    ingestSession(db, parseSession(sessionText('session-evidence', 'C:/x', '主人私聊原话', '模型答话'), { id: 'session-evidence' }))
    const a = audienceOfSession({ dbPath: join(dir, 'frames.db'), sessionId: 'session-evidence', cwd: 'C:/x' })
    assert.equal(a.side, SIDE.OWNER); assert.equal(a.world, 'private')
    db.prepare("UPDATE entries SET identity='' WHERE sessionId='session-evidence' AND role='inbound'").run()
    assert.equal(audienceOfSession({ dbPath: join(dir, 'frames.db'), sessionId: 'session-evidence', cwd: 'C:/x' }).side, SIDE.GUEST, '无身份的私聊不默认主人')
    db.prepare("UPDATE entries SET identity='heard' WHERE sessionId='session-evidence' AND role='inbound'").run()
    assert.equal(audienceOfSession({ dbPath: join(dir, 'frames.db'), sessionId: 'session-evidence', cwd: 'C:/x' }).side, SIDE.GUEST, 'heard 不能当主人')
    db.prepare("INSERT INTO entries(entryId,frameId,sessionId,seq,role,identity,sourceKind,text,textNorm,tombstone) SELECT 'mixed-owner',frameId,sessionId,99,'inbound','owner','user','第三条','第三条',0 FROM entries WHERE sessionId='session-evidence' LIMIT 1").run()
    assert.equal(audienceOfSession({ dbPath: join(dir, 'frames.db'), sessionId: 'session-evidence', cwd: 'C:/x' }).side, SIDE.GUEST, '混合 evidence 不认主')
  })
})

test('P0-R17：断档提醒只有明确主人私聊 adapter 才插；缺方法/false/抛错/无证据群都不插且 state 不变', () => {
  const dir = mkdtempSync(join(tmpdir(), 'xh-r17-'))
  try {
    const room = join(dir, 'room'); mkdirSync(room)
    const seam = { enabled: true, thresholdDays: 1, rooms: [{ name: '屋', cwd: room, ledger: join(dir, 'ledger.md'), form: 'single-file' }] }
    const payload = { step: 1, messages: [{ role: 'user', source: { kind: 'user' } }], agent: { session: { header: { id: 'sid-owner', createdAt: TS } } } }
    const base = { sessionInfo: () => ({ cwd: room }), knownHerSessions: () => new Set(['sid-owner']), ledgerFn: () => ({ ok: true, date: '2026-12-18', source: 'single-file', reliable: true }), today: '2026-12-27' }
    let state = { rooms: {} }
    const out = evaluateDiaryGapSource({ ...base, adapt: { ...base, ownerPrivate: () => true }, seam, state, payload })
    assert.equal(out.eligible, true); assert.equal(out.reason, 'gap-due')
    for (const [label, adapt] of [['missing', { ...base }], ['false', { ...base, ownerPrivate: () => false }], ['throws', { ...base, ownerPrivate: () => { throw new Error('no') } }]]) {
      state = { rooms: {} }
      const denied = evaluateDiaryGapSource({ ...base, adapt, seam, state, payload })
      assert.equal(denied.eligible, false, label); assert.equal(denied.reason, 'not-owner-private', label); assert.deepEqual(state, { rooms: {} }, label + ' 不写 state')
    }
  } finally { rmSync(dir, { recursive: true, force: true }) }
})

test('P0-R01/R12：访客 find 不查词表、不报隐藏词/计数；全隐藏 list 与真正空库说同一句话', () => {
  withDb('xh-r01-', (db) => {
    ingestSession(db, parseSession(sessionText('qqb-g-100', 'C:/g', '群友问星图环带', '模型私下回答灯芯暗语'), { id: 'qqb-g-100' }))
    // R4-21 R01：不只断言正文不含查询词，直接记下每条 prepare 的 SQL，
    // 断言访客零命中时词表探针（main.terms 的 df 查询）根本没有执行。
    const sql = []
    const spy = new Proxy(db, {
      get(target, prop) {
        if (prop === 'prepare') {
          return (text, ...rest) => { sql.push(String(text)); return target.prepare(text, ...rest) }
        }
        const value = Reflect.get(target, prop, target)
        return typeof value === 'function' ? value.bind(target) : value
      },
    })
    const opts = { query: '灯芯暗语', cwd: 'C:/g', __audience: guest() }
    const res = runAction(spy, 'find', opts, new BudgetTracker(DEFAULTS.budget))
    assert.equal(res.ok, true)
    assert.doesNotMatch(res.text, /灯芯暗语/)
    assert.doesNotMatch(res.text, /模型私下回答/)
    assert.equal(res.total, 0)
    assert.equal(res.hits.length, 0)
    assert.ok(sql.length > 0, 'spy 必须确实截到 SQL，下面的否定断言才有意义')
    assert.equal(sql.some((s) => /\bFROM\s+(?:main\.)?terms\b/i.test(s)), false, '访客零命中不应跑 main.terms 词表探针 SQL')
    assert.equal(sql.some((s) => /COUNT\(\*\)\s+AS\s+c\s+FROM\s+terms\b/i.test(s)), false, '访客零命中不应跑 termProbe 的 df 查询')
    // 对照：同一库换主人侧查一个确实不存在的词，该探针 SQL 必须出现——证明 spy 能抓到它。
    sql.length = 0
    const ownerRes = runAction(spy, 'find', { query: '完全不存在的词汇组合', cwd: 'C:/x', __audience: owner('C:/x') }, new BudgetTracker(DEFAULTS.budget))
    assert.equal(ownerRes.ok, true)
    assert.ok(sql.some((s) => /\bFROM\s+terms\b/i.test(s)), '主人侧零命中应走词表探针 SQL')
  })
  withDb('xh-r12-hidden-', (db) => {
    ingestSession(db, parseSession(sessionText('session-private', 'C:/x', '主人秘密原话', '模型秘密回答'), { id: 'session-private' }))
    const opts = { query: '门禁暗号', cwd: 'C:/g', __audience: guest() }
    const list = runAction(db, 'list', opts, new BudgetTracker(DEFAULTS.budget))
    assert.equal(list.ok, true); assert.equal(list.hits, 0)
    assert.equal(list.text, '这一圈没有对你可见的记忆。')
    assert.doesNotMatch(list.text, /归档进来的旧记忆/)
  })
  withDb('xh-r12-empty-', (db) => {
    const opts = { query: '门禁暗号', cwd: 'C:/g', __audience: guest() }
    const list = runAction(db, 'list', opts, new BudgetTracker(DEFAULTS.budget))
    assert.equal(list.text, '这一圈没有对你可见的记忆。')
  })
})

test('P0-R06 动作侧：无身份同私聊目录的 guest 单不列主人条目；显式 owner 仍可列', () => {
  withDb('xh-r06act-', (db) => {
    ingestSession(db, parseSession(sessionText('session-private', 'C:/x', '主人私聊条目甲', '模型答话'), { id: 'session-private' }))
    const g = buildAudience({ side: 'guest', world: 'private', cwd: 'C:/x' })
    const denied = runAction(db, 'list', { cwd: 'C:/x', __audience: g }, new BudgetTracker(DEFAULTS.budget))
    assert.equal(denied.ok, true); assert.equal(denied.hits, 0); assert.doesNotMatch(denied.text, /主人私聊条目甲/)
    const ok = runAction(db, 'list', { cwd: 'C:/x', __audience: owner('C:/x') }, new BudgetTracker(DEFAULTS.budget))
    assert.equal(ok.ok, true); assert.match(ok.text, /主人私聊条目甲/)
  })
})
