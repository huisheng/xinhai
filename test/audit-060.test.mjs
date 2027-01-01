import '../support/hub-store.mjs'
/**
 * audit-060.test.mjs —— 0.6.0 全量审计回改回归（2026-12-21）。
 *
 * 钉住：
 *   - P1-1：宿主系统材料 / 固定前缀提示按正文级判定（上游 dsh-fish 1.4.2 同尺），不进 entries；
 *   - P1-2：段 B 索引写失败时 collectRun / importAll 汇总记 indexFailed（不静默）；
 *   - P2-1：channels 同步载入（启动窗口不再按空映射判场景）；
 *   - P2-3：冷存思考读取拒绝对路径 / `..`（不得逃出 coldDir）。
 */

import { test, before, after } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { parseSession } from '../lib/store/hinge/process/parse.js'
import { ingestSession } from '../lib/store/hinge/index.js'
import { openDb } from '../lib/store/raw/db/db.js'
import { looksLikeSystemHeard } from '../lib/store/hinge/process/text.js'
import { loadChannelMapsSync } from '../lib/store/hinge/intake/channels.js'
import { importAll } from '../lib/store/hinge/index.js'
import { readThinkingCold } from '../lib/hub/scan/thinking-cold.js'
import { runAction } from '../lib/hub/actions.js'
import { BudgetTracker } from '../lib/hub/budget.js'
import { FEATURES_ALL_OFF, ALL_FEATURES_ON, DEFAULTS } from '../lib/store/config.js'

const TS = 1733452800000
const line = (obj) => JSON.stringify(obj)

let tmp
before(() => {
  tmp = mkdtempSync(join(tmpdir(), 'xinhai-audit060-'))
})
after(() => {
  rmSync(tmp, { recursive: true, force: true })
})

function sessionText({ id, texts }) {
  const lines = [
    line({ type: 'session', id, createdAt: TS, cwd: 'C:/fish/home', agentPreset: 'standard', data: {} }),
    line({ type: 'turn/start', seq: 1, time: TS, data: { turn: 1 } }),
  ]
  texts.forEach((text, i) => {
    lines.push(line({
      type: 'user/message', seq: 2 + i, time: TS + 1000 * (i + 1),
      data: { source: { kind: 'user' }, content: [{ type: 'text', text }] },
    }))
  })
  return lines.join('\n')
}

test('P1-1 looksLikeSystemHeard：固定前缀与带 source=/file= 属性标签都按系统文本', () => {
  assert.equal(looksLikeSystemHeard('Browser time zone for this request: Asia/Shanghai'), true)
  assert.equal(looksLikeSystemHeard('Time sampled while preparing turn 3'), true)
  assert.equal(looksLikeSystemHeard('[Model changed] x'), true)
  assert.equal(looksLikeSystemHeard('[Retrieved memory reference] ...'), true)
  assert.equal(looksLikeSystemHeard('User set model to ...'), true)
  assert.equal(looksLikeSystemHeard('The following workspace instructions ...'), true)
  assert.equal(looksLikeSystemHeard('<user_message>hi</user_message>'), true)
  assert.equal(looksLikeSystemHeard('... assistant turns above this point ...'), true)
  assert.equal(looksLikeSystemHeard('<memory-context source="memory" file="a.md">\n...</memory-context>'), true)
  assert.equal(looksLikeSystemHeard("<note file='x'>"), true)
  assert.equal(looksLikeSystemHeard('今天群里有人提到示例群友丙'), false)
  assert.equal(looksLikeSystemHeard('<b>加粗</b>'), false)
  assert.equal(looksLikeSystemHeard(''), false)
})

test('P1-1 系统文本 user/message 不进 entries，算注入；正常 user 消息照常进 entries', () => {
  const text = sessionText({
    id: 's-system-heard',
    texts: [
      '<memory-context source="memory" file="notes.md">\n系统塞进来的记忆材料\n</memory-context>',
      'Browser time zone for this request: Asia/Shanghai',
      '晚上好，今天怎么样？',
    ],
  })
  const parsed = parseSession(text, { id: 's-system-heard' })
  const inbounds = parsed.frames.flatMap((f) => f.entries).filter((e) => e.role === 'inbound')
  assert.equal(inbounds.length, 1)
  assert.equal(inbounds[0].text, '晚上好，今天怎么样？')
  assert.equal(parsed.stats.injections, 2)
  const injected = parsed.frames.flatMap((f) => f.injections ?? [])
  assert.equal(injected.filter((x) => x.shell === 'system').length, 2)
})

test('P1-1 整块带属性标签的系统材料不进 entries', () => {
  const text = sessionText({
    id: 's-tag',
    texts: ['<memory-context source="x" file="y">\n内容\n</memory-context>'],
  })
  const parsed = parseSession(text, { id: 's-tag' })
  const inbounds = parsed.frames.flatMap((f) => f.entries).filter((e) => e.role === 'inbound')
  assert.equal(inbounds.length, 0)
  assert.equal(parsed.stats.injections, 1)
})

test('1.4.2 契约跟进：旧事件正文的「（她主动说）」旁注入库前剥掉（同上游 clip.js 口径）', () => {
  const text = [
    line({ type: 'session', id: 's-proactive', createdAt: TS, cwd: 'C:/fish/home', agentPreset: 'standard', data: {} }),
    line({ type: 'turn/start', seq: 1, time: TS, data: { turn: 1 } }),
    line({
      type: 'assistant/message', seq: 2, time: TS + 1000,
      data: { message: { content: [{ type: 'text', text: '（她主动说）晚上好，我在这儿' }] } },
    }),
  ].join('\n')
  const parsed = parseSession(text, { id: 's-proactive' })
  const outs = parsed.frames.flatMap((f) => f.entries).filter((e) => e.role === 'outbound' && e.text)
  assert.equal(outs.length, 1)
  assert.equal(outs[0].text, '晚上好，我在这儿')
  assert.equal(outs[0].text.includes('她主动说'), false)
})

test('P1-2 importAll 汇总记 indexFailed：索引段失败不静默', async () => {
  const res = await importAll({
    paths: { dshHome: join(tmp, 'ia-dsh'), cold: join(tmp, 'ia-cold'), fishRoot: tmp, channels: join(tmp, 'no-fish.json'), channelsXinhai: join(tmp, 'no-own.json') },
    knownIds: new Set(),
    listFiles: async () => [{ id: 's1', file: '/s/s1', size: 1, mtimeMs: 0 }],
    copyFile: async (file) => ({ copy: file, sha256: 'x' }),
    captureRaw: () => ({ ok: true, record: { sha256: 'x' } }),
    ingest: async (_file, meta) => ({ session: { id: meta.id }, frames: [], stats: { injections: 0, badLines: 0 } }),
    writeThinking: async () => null,
    write: () => ({ frames: 1, entries: 2, indexed: false, indexError: 'index-busy' }),
    features: FEATURES_ALL_OFF,
    isSessionErasureBlocked: () => false,
  })
  assert.equal(res.ok, true)
  assert.equal(res.totals.indexFailed, 1)
  assert.equal(res.totals.indexError, 'index-busy')
  assert.equal(res.totals.indexed, 0)
})

test('P2-1 loadChannelMapsSync：同步合并 fish(keyed) + 自持覆盖', () => {
  const fish = join(tmp, 'ch-fish.json')
  const own = join(tmp, 'ch-own.json')
  writeFileSync(fish, JSON.stringify({ version: 1, list: [{ key: 'qq-group:1', sessionId: 's-f', scene: 'group' }, { sessionId: 's-nokey', scene: 'group' }] }))
  writeFileSync(own, JSON.stringify({ version: 1, list: [{ sessionId: 's-f', scene: 'private' }, { sessionId: 's-o', scene: 'group' }] }))
  const res = loadChannelMapsSync({ fishFile: fish, ownFile: own })
  assert.equal(res.map.get('s-f'), 'private')
  assert.equal(res.map.get('s-o'), 'group')
  assert.equal(res.map.has('s-nokey'), false)
  assert.deepEqual(res.errors, [])
})

test('P2-3 冷存思考读取拒绝对路径与 ../ 穿越：cold 外是真实可用的 reasoning.jsonl 也不读', () => {
  const base = join(tmp, 'p2-3')
  const cold = join(base, 'cold')
  mkdirSync(join(cold, 's1'), { recursive: true })
  writeFileSync(join(cold, 's1', 'reasoning.jsonl'), line({ entryId: 'e1', sessionId: 's1', seq: 1, chars: 2, text: '想' }) + '\n')
  // 旧的 3 条拒绝样本（纯文本/无匹配记录）在未修路径守卫的旧码上也会返回 null；这里放真实 JSONL，
  // 旧码 resolve 后能读出匹配记录，新码必须在 relative/absolute 判定处直接拒绝。
  const outside = join(base, 'outside-reasoning')
  mkdirSync(outside, { recursive: true })
  writeFileSync(
    join(outside, 'reasoning.jsonl'),
    [
      line({ entryId: 'e-out', sessionId: 's-out', seq: 3, chars: 4, text: '外部一' }),
      line({ entryId: 'e-out2', sessionId: '../outside-reasoning', seq: 4, chars: 4, text: '外部二' }),
    ].join('\n') + '\n',
  )
  const ok = readThinkingCold(cold, 's1/reasoning.jsonl', { entryId: 'e1' })
  assert.equal(ok.text, '想')
  assert.equal(readThinkingCold(cold, '../outside-reasoning/reasoning.jsonl', { entryId: 'e-out' }), null)
  assert.equal(readThinkingCold(cold, join(outside, 'reasoning.jsonl'), { entryId: 'e-out' }), null)
  assert.equal(readThinkingCold(cold, '', { sessionId: '../outside-reasoning', seq: 4 }), null)
})

test('P2-3 guest 受众：heard 脏数据带 hasThinking 时 read 可读正文但不泄思考原文（owner 照常）', () => {
  const base = join(tmp, 'guest-thinking')
  const cold = join(base, 'cold')
  const sid = 'session-guest-heard'
  mkdirSync(base, { recursive: true })
  const { db, close } = openDb(join(base, 'frames.db'))
  try {
    const parsed = parseSession(sessionText({ id: sid, texts: ['群里有人问，这条是 heard 且脏数据带了思考指针。'] }), { id: sid })
    ingestSession(db, parsed, {})
    const row = db.prepare('SELECT entryId, seq FROM entries WHERE sessionId = ?').get(sid)
    assert.ok(row, '应已入库一条 heard 源消息')
    // 造 P2-3 所说的脏数据：本应外人可见的 heard 条目带 hasThinking/thinkingRef，冷存里确实有思考原文。
    mkdirSync(join(cold, sid), { recursive: true })
    writeFileSync(
      join(cold, sid, 'reasoning.jsonl'),
      line({ entryId: row.entryId, sessionId: sid, seq: row.seq, chars: 10, text: '脏数据里的绝密思考' }) + '\n',
    )
    db.prepare("UPDATE frames SET scene = 'group' WHERE sessionId = ?").run(sid)
    db.prepare("UPDATE entries SET identity = 'heard', hasThinking = 1, thinkingChars = 10, thinkingRef = ? WHERE entryId = ?")
      .run(`${sid}/reasoning.jsonl`, row.entryId)

    const features = { ...ALL_FEATURES_ON }
    const budget = new BudgetTracker(DEFAULTS.budget)
    const res = runAction(db, 'read', {
      entry: row.entryId, thinking: true, cwd: 'C:/fish/home',
      __audience: {
        side: 'guest', tier: 'guest', sessionId: sid, scene: 'group', cwd: 'C:/fish/home',
        userId: 'u-guest', whitelist: [], blacklist: [],
      },
    }, budget, { features, paths: { cold } })
    assert.equal(res.ok, true, JSON.stringify(res))
    assert.match(res.text, /这条是 heard 且脏数据带了思考指针/)
    assert.doesNotMatch(res.text, /绝密思考/)
    assert.doesNotMatch(res.text, /思考原文/)
    assert.doesNotMatch(res.text, /思考块：/)

    // 同一脏数据在主人侧仍按原样回捞（证明不是冷存/指针构造坏了，而是 guest 闸挡住了）。
    const owner = runAction(
      db,
      'read',
      { entry: row.entryId, thinking: true },
      new BudgetTracker(DEFAULTS.budget),
      { features, paths: { cold } },
    )
    assert.equal(owner.ok, true, JSON.stringify(owner))
    assert.doesNotMatch(owner.text, /绝密思考/)
    assert.match(owner.text, /日常回看不再展示冷存思考原文/)
  } finally {
    close()
  }
})
