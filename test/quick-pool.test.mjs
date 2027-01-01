import '../support/hub-store.mjs'
/**
 * quick-pool.test.mjs —— S4-5 快通道前置收池 V0（resolveScope 等价抽层）契约测试。
 *
 * 覆盖：
 *   1) 出厂默认 quickPoolEnabled=true（34 键：31 true / 3 false）；ALL_FEATURES_ON 也开；
 *   2) resolveScope 只保留 session/cwd/cwdPrefixes/since/until/requireCwd，按现状归一；
 *      空值 / 非法值不产生隐式维度，scene / identities / visibleSession 等字段不进入返回；
 *   3) 开关关：不调用 resolveScope（注入 spy 验证），与旧 filters 路径一致；
 *   4) 等价：开/关两路 hits 顺序/分数/total/totalCandidates/候选 id/打分全集逐条相同
 *      ——固定六条 + 30 条基准（scripts/bench-cases.json）+ 作用域组合（session / cwd /
 *      cwdPrefixes / since / until / requireCwd 并存、空值）；
 *   5) 不放大：作用域开时候选池 ⊆ 按 cwd 墙 / requireCwd 成立的池；
 *   6) 出口文本不变：同一 find 开/关出口逐字相同，且不出现收池文案（V0 无文案）。
 */

import { test, before, after } from 'node:test'
import assert from 'node:assert/strict'
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { openDb } from '../lib/store/raw/db/db.js'
import { parseSession } from '../lib/store/hinge/process/parse.js'
import { ingestSession } from '../lib/store/hinge/index.js'
import { search } from '../lib/hub/scan/exact.js'
import { resolveScope, SCOPE_KEYS } from '../lib/hub/scan/scope.js'
import { runAction } from '../lib/hub/actions.js'
import { BudgetTracker } from '../lib/hub/budget.js'
import { DEFAULTS, ALL_FEATURES_ON, resolveConfig } from '../lib/store/config.js'
import { normalizeCwd } from '../lib/store/hinge/derive/normalize.js'

let tmp
let db

const TS = 1733452800000
const line = (obj) => JSON.stringify(obj)

function buildSession(id, lines) {
  return parseSession(lines.join('\n'), { id })
}

const FIXED_SIX = ['星图环带', '量子灯塔', '午饭', '剑来', '环带 吃饭', '星图']
const ON = { ...ALL_FEATURES_ON, quickPoolEnabled: true }
const OFF = { ...ALL_FEATURES_ON, quickPoolEnabled: false }

before(() => {
  tmp = mkdtempSync(join(tmpdir(), 'xinhai-quick-pool-'))
  const opened = openDb(join(tmp, 'frames.db'))
  db = opened.db

  const sessionLines = (id, cwd, userText, assistantText, offset = 0, withCwd = true) => {
    const session = { type: 'session', id, createdAt: TS + offset, agentPreset: 'desktop', data: {} }
    if (withCwd) session.cwd = cwd
    return [
      line(session),
      line({ type: 'turn/start', seq: 1, time: TS + offset, data: { turn: 1 } }),
      line({ type: 'user/message', seq: 2, time: TS + offset + 1000, data: { source: { kind: 'user' }, content: [{ type: 'text', text: userText }] } }),
      line({ type: 'assistant/message', seq: 3, time: TS + offset + 2000, data: { turn: 1, message: { content: [{ type: 'text', text: assistantText }] } } }),
    ]
  }

  const sessions = [
    buildSession('session-A', sessionLines('session-A', 'C:/x', '帮我看下星图的环带结构', '好的，环带分内外两层。', 0)),
    buildSession('session-B', sessionLines('session-B', 'C:/x', '今天中午吃饭了', '记下了。', 5000)),
    buildSession('session-C', sessionLines('session-C', 'C:/x', '我在重读《剑来》这本小说', '记下了，剑来的事。', 10000)),
    buildSession('session-D', sessionLines('session-D', 'C:/y', '量子灯塔的坐标记一下', '记下了。', 20000)),
    // 给 30 条基准留几个可命中的正例段（不是基准的全部，只保证等价对照有非零命中）。
    buildSession('session-E', sessionLines(
      'session-E', 'C:/y',
      '你答应过要陪我走到底的那句。每天中午查账那次。有人在等我醒来。屋子还是原来的样子。我说不用道歉的那一回。先别想永别那天，只过今天。',
      '记下了。',
      30000,
    )),
    // 空目录会话：用来验证 requireCwd 真能收掉空 cwd 条目（而不是靠 cwd 精确匹配碰巧收掉）。
    buildSession('session-F', sessionLines('session-F', '', '空目录里的环带笔记', '记下了。', 40000, false)),
  ]
  for (const s of sessions) ingestSession(db, s)
})
after(() => {
  db?.close()
  rmSync(tmp, { recursive: true, force: true })
})

function summarize(result) {
  return {
    hits: result.hits.map((h) => ({
      entryId: h.entryId,
      score: h.score,
      gateScore: h.gateScore,
      bm25: h.bm25,
      relevance: h.relevance,
      cover: h.cover,
      ts: h.ts,
      sessionId: h.sessionId,
    })),
    total: result.total,
    totalCandidates: result.totalCandidates,
    relaxed: result.relaxed,
    topScore: result.topScore,
    tailScore: result.tailScore,
    maxCover: result.maxCover,
    terms: result.query?.terms,
    expansions: result.query?.expansions,
    aliasAmbiguous: result.query?.aliasAmbiguous,
  }
}

function candidateRows(ids) {
  if (!ids.length) return []
  const marks = ids.map(() => '?').join(',')
  return db
    .prepare(`SELECT e.entryId, e.sessionId, f.cwd AS cwd FROM entries e JOIN frames f ON f.frameId = e.frameId WHERE e.entryId IN (${marks})`)
    .all(...ids)
}

test('S4-5 出厂默认：quickPoolEnabled=true；31 键 26 true / 5 false（含召回诊断默认关；S4-2 的 fail-open 仍默认关；T-168/T-169/T-543 三键默认开；三个无消费旧占位已移除）', () => {
  const cfg = resolveConfig({})
  assert.equal(DEFAULTS.features.quickPoolEnabled, true)
  assert.equal(cfg.features.quickPoolEnabled, true)
  assert.equal(ALL_FEATURES_ON.quickPoolEnabled, true)
  const keys = Object.keys(DEFAULTS.features)
  const falseKeys = keys.filter((k) => !cfg.features[k])
  assert.equal(keys.length, 31)
  assert.equal(keys.filter((k) => cfg.features[k]).length, 26)
  assert.equal(falseKeys.length, 5)
  assert.deepEqual(falseKeys.sort(), ['audienceNoCtxOwnerEnabled', 'recallBoostEnabled', 'tagMultiCharOnlyEnabled', 'tagStopwordFloorEnabled', 'usageLogEnabled'].sort())
})

test('S4-5 resolveScope：只保留六个允许字段并按现状归一，额外字段一律不进返回', () => {
  const got = resolveScope({
    session: '  session-A  ',
    cwd: 'C:\\X\\',
    cwdPrefixes: ['C:\\Y\\', 'C:/Y/', '   '],
    since: ' 2026-01-01 ',
    until: '2026-02-01',
    requireCwd: 1,
    scene: 'group',
    identities: ['heard'],
    identity: 'owner',
    visibleSession: 'vs',
    visible: true,
    query: '星图',
  })
  assert.deepEqual(got, {
    session: 'session-A',
    cwd: normalizeCwd('C:/x'),
    cwdPrefixes: [normalizeCwd('C:/y')],
    since: '2026-01-01',
    until: '2026-02-01',
    requireCwd: true,
  })
  for (const k of Object.keys(got)) assert.ok(SCOPE_KEYS.includes(k), `出现非允许字段 ${k}`)
  for (const k of ['scene', 'identities', 'identity', 'visibleSession', 'visible', 'query']) {
    assert.equal(Object.hasOwn(got, k), false, `${k} 不应出现在 resolveScope 返回里`)
  }

  // 缺省 / 空值 / 非法值：不产生隐式维度，也不抛错。
  assert.deepEqual(resolveScope(), {})
  assert.deepEqual(resolveScope(null), {})
  assert.deepEqual(resolveScope({}), {})
  assert.deepEqual(
    resolveScope({ session: '', cwd: '   ', cwdPrefixes: 'C:/x', since: '', until: null, requireCwd: 0, scene: 'group', identities: ['heard'], visibleSession: 's' }),
    {},
  )
  assert.deepEqual(
    resolveScope({ session: {}, cwdPrefixes: 42, since: [], until: {}, requireCwd: false }),
    {},
  )
})

test('S4-5 开关关不调用 resolveScope；开时调用一次并作为收池输入；options.quickPool 显式覆盖生效', () => {
  let calls = 0
  let seen = null
  const spy = (filters) => {
    calls += 1
    seen = filters
    return resolveScope(filters)
  }

  // features.quickPoolEnabled=false：不调 resolveScope，旧路径对照。
  const off = search(db, '星图环带', { features: OFF, limit: 10, resolveScope: spy, debugInternals: true })
  assert.equal(calls, 0, '开关关时不得调用 resolveScope')
  assert.ok(off.hits.length > 0)

  // 开关开：调一次，且拿到的输入仍是旧 filters（scene/visibleSession 不在作用域字段里，但由 recallCandidates 继续读 filters）。
  const on = search(db, '星图环带', { features: ON, limit: 10, resolveScope: spy, debugInternals: true })
  assert.equal(calls, 1, '开关开时应调用 resolveScope 一次')
  assert.equal(seen.cwd, undefined)
  assert.deepEqual(summarize(on), summarize(off))

  // options.quickPool 是内部显式覆盖：false 关、true 开（对应 features 默认值不参与这次覆盖）。
  search(db, '星图环带', { quickPool: false, limit: 10, resolveScope: spy })
  assert.equal(calls, 1)
  search(db, '星图环带', { quickPool: true, limit: 10, resolveScope: spy })
  assert.equal(calls, 2)
})

test('S4-5 等价（固定六条 + 30 条基准）：开/关 hits 顺序/分数/total/totalCandidates/候选 id 逐条相同', () => {
  // 基准卷是按 gitignore 留在本机的；发布仓里没有时用 example 卷兜底，免得这条等价测试在裸仓里直接红。
  const benchFile = existsSync(new URL('../scripts/bench-cases.json', import.meta.url))
    ? new URL('../scripts/bench-cases.json', import.meta.url)
    : new URL('../scripts/bench-cases.example.json', import.meta.url)
  const bench = JSON.parse(readFileSync(benchFile, 'utf8'))
  const benchQueries = bench.cases.map((c) => c.query)
  const queries = [...new Set([...FIXED_SIX, ...benchQueries])]
  let nonEmpty = 0
  for (const q of queries) {
    const off = search(db, q, { features: OFF, limit: 20, debugInternals: true })
    const on = search(db, q, { features: ON, limit: 20, debugInternals: true })
    assert.deepEqual(summarize(on), summarize(off), `query=${q} 开/关结果不一致`)
    assert.deepEqual(on.internals, off.internals, `query=${q} 候选/打分全集不一致`)
    if (off.hits.length > 0) nonEmpty += 1
  }
  assert.ok(nonEmpty >= 5, `固定样本要有实际命中才有判别力（当前 nonEmpty=${nonEmpty}）`)
})

test('S4-5 等价（作用域组合）：session / cwd / cwdPrefixes / since / until / requireCwd 并存与空值开/关一致', () => {
  const query = '星图 环带 灯塔 吃饭 剑来 每天 中午 查账 屋子 醒来'
  const combos = [
    {},
    { session: 'session-A' },
    { session: '' },
    { cwd: 'C:/x' },
    { cwd: 'C:/x', cwdPrefixes: ['C:/y'] },
    { cwd: '', cwdPrefixes: ['C:/y', 'C:/x/'] },
    { since: '2024-01-01', until: '2027-01-01' },
    { requireCwd: true },
    { session: 'session-B', cwd: 'C:/x', cwdPrefixes: ['C:/y'], since: '2024-01-01', until: '2027-01-01', requireCwd: true },
    { cwd: 'C:/x', cwdPrefixes: 'not-an-array', requireCwd: 'yes' },
  ]
  for (const combo of combos) {
    const off = search(db, query, { ...combo, features: OFF, limit: 50, debugInternals: true })
    const on = search(db, query, { ...combo, features: ON, limit: 50, debugInternals: true })
    assert.deepEqual(summarize(on), summarize(off), `组合 ${JSON.stringify(combo)} 开/关不一致`)
    assert.deepEqual(on.internals, off.internals, `组合 ${JSON.stringify(combo)} 候选/打分全集不一致`)
  }
})

test('S4-5 不放大：开时候选池 ⊆ 按 cwd 墙 / requireCwd 成立的池', () => {
  const query = '星图 环带 灯塔 吃饭 剑来 笔记'

  // cwd 与白名单并存：候选一律位于当前目录或白名单前缀树下。
  const cwdOpts = { cwd: 'C:/x', cwdPrefixes: ['C:/y'], limit: 50, debugInternals: true }
  const onCwd = search(db, query, { ...cwdOpts, features: ON })
  const offCwd = search(db, query, { ...cwdOpts, features: OFF })
  assert.deepEqual(onCwd.internals.candidateIds, offCwd.internals.candidateIds)
  assert.ok(onCwd.internals.candidateIds.length > 0)
  const allowedCwds = new Set([normalizeCwd('C:/x'), normalizeCwd('C:/y')])
  for (const row of candidateRows(onCwd.internals.candidateIds)) {
    assert.ok(allowedCwds.has(row.cwd), `候选 ${row.entryId} 的 cwd=${row.cwd} 超出目录墙`)
  }

  // requireCwd：候选一律 cwd 非空（session-F 的空目录条目不得混进来）。
  const reqOpts = { requireCwd: true, limit: 50, debugInternals: true }
  const onReq = search(db, query, { ...reqOpts, features: ON })
  const offReq = search(db, query, { ...reqOpts, features: OFF })
  assert.deepEqual(onReq.internals.candidateIds, offReq.internals.candidateIds)
  assert.ok(onReq.internals.candidateIds.length > 0)
  for (const row of candidateRows(onReq.internals.candidateIds)) {
    assert.notEqual(row.cwd, '', `候选 ${row.entryId} 是空 cwd，requireCwd 没收到`)
    assert.notEqual(row.sessionId, 'session-F')
  }
})

test('S4-5 出口文本不变：同一 find 开/关文本、命中、total、totalCandidates 逐字相同，且无收池文案', () => {
  const cfgOf = (quick) => ({
    ...DEFAULTS,
    features: { ...ALL_FEATURES_ON, quickPoolEnabled: quick, recallBoostEnabled: false, usageLogEnabled: false },
  })
  const budget = () => new BudgetTracker(DEFAULTS.budget)
  const args = { query: '星图环带', cwd: 'C:/x' }
  const off = runAction(db, 'find', args, budget(), cfgOf(false))
  const on = runAction(db, 'find', args, budget(), cfgOf(true))
  assert.equal(off.ok, true)
  assert.equal(on.ok, true)
  assert.equal(on.text, off.text, 'find 出口文本必须逐字相同')
  assert.equal(on.total, off.total)
  assert.equal(on.totalCandidates, off.totalCandidates)
  assert.deepEqual(
    on.hits.map((h) => ({ entryId: h.entryId, score: h.score, gateScore: h.gateScore })),
    off.hits.map((h) => ({ entryId: h.entryId, score: h.score, gateScore: h.gateScore })),
  )
  assert.doesNotMatch(on.text, /收池|quickPool|resolveScope|scope/i, 'V0 不产生任何收池文案')
})
