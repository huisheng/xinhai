import '../support/hub-store.mjs'
/**
 * scan-base.test.mjs —— 阶段 6：真主干 hub/scan/base.js 接口验收。
 *
 * 覆盖：
 *   - scanBase 签名 / rows 固定字段 / text 截断与 chars / hitTerms / 无相关性字段；
 *   - terms=[] 正常用法：不加词面条件、limit 缺省 200、按 (seq, entryId) keyset 连翻全量不重不漏；
 *   - 同 seq 跨会话（真实 fish 事件序号非全局唯一）连翻三页不重不漏、写期间不漂；
 *   - 快 / 慢路结果集逐条一致（成员相同、打分一致，含实体命中）、cost.scanned 慢路明显大于快路；
 *   - 删 index.db → 慢路仍出结果 + degraded index-missing + 重建回快路；
 *   - 删表 / 清词典 / 坏版本 / 水位落后 → 各有命中、降级码与 find 「这次走的是慢路」文案；
 *   - useBlocks=true → blocks-missing 并落表路；
 *   - 主干静态约束：依赖白名单、grep 不到打分 / 阈值 / 可见性 / 配置 / 路由，保留签名注释。
 */

import { test, before, after } from 'node:test'
import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { openDb } from '../lib/store/raw/db/db.js'
import { DEFAULTS, ALL_FEATURES_ON } from '../lib/store/config.js'
import { parseSession } from '../lib/store/hinge/process/parse.js'
import { ingestSession } from '../lib/store/hinge/index.js'
import { runAction } from '../lib/hub/actions.js'
import { BudgetTracker } from '../lib/hub/budget.js'
import { scanBase } from '../lib/hub/scan/base.js'
import { search } from '../lib/hub/scan/exact.js'
import { rebuildIndex } from '../lib/store/hinge/derive/index-sync.js'

let tmp
let seq = 0

before(() => {
  tmp = mkdtempSync(join(tmpdir(), 'xinhai-scan-base-'))
})

after(() => {
  try {
    rmSync(tmp, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 })
  } catch {
    /* Windows 上残留连接会晚一步释放；临时目录清不掉不影响测试结论 */
  }
})

const TS = 1733452800000
const TERMS = ['星图', '图环', '环带']
const ROW_FIELDS = [
  'entryId', 'frameId', 'sessionId', 'seq', 'ts', 'role', 'speaker', 'userId',
  'identity', 'channel', 'mentionedUserIds', 'quotedUserIds', 'cwd', 'text', 'chars', 'hitTerms',
]
const line = (obj) => JSON.stringify(obj)
const budget = () => new BudgetTracker(DEFAULTS.budget)
const dirOf = (name) => {
  const dir = join(tmp, `${++seq}-${name}`)
  mkdirSync(dir, { recursive: true })
  return dir
}

/** 打开一套独立库目录，返回句柄与 index.db 路径。 */
function openStore(name) {
  const dir = dirOf(name)
  const dbPath = join(dir, 'frames.db')
  const indexPath = join(dir, 'index.db')
  const store = openDb(dbPath)
  return { dir, dbPath, indexPath, store, db: store.db }
}

function buildSession(id, userText, assistantText, cwd = 'C:/x', ts = TS, userSeq = 2, assistantSeq = userSeq + 2) {
  const lines = [
    line({ type: 'session', id, createdAt: ts, cwd, agentPreset: 'desktop', data: {} }),
    line({ type: 'turn/start', seq: 1, time: ts, data: { turn: 1 } }),
    line({ type: 'user/message', seq: userSeq, time: ts + 1000, data: { source: { kind: 'user' }, content: [{ type: 'text', text: userText }] } }),
    line({ type: 'assistant/message', seq: assistantSeq, time: ts + 2000, data: { turn: 1, message: { content: [{ type: 'text', text: assistantText }] } } }),
  ]
  return parseSession(lines.join('\n'), { id })
}

function seed(db, id, userText = '星图环带分内外两层怎么区分', assistantText = '内环偏冷色，外环偏暖色，中间有尘埃带。', cwd = 'C:/x', ts = TS, userSeq = 2) {
  return ingestSession(db, buildSession(id, userText, assistantText, cwd, ts, userSeq, userSeq + 2))
}

/** 一个会话里塞多条用户消息（seq 2,4,6,8…），用于造 >200 条原文。 */
function buildMultiUserSession(id, texts, cwd = 'C:/x', ts = TS) {
  const lines = [line({ type: 'session', id, createdAt: ts, cwd, agentPreset: 'desktop', data: {} })]
  texts.forEach((text, i) => {
    lines.push(line({ type: 'user/message', seq: 2 + i * 2, time: ts + (i + 1) * 1000, data: { source: { kind: 'user' }, content: [{ type: 'text', text }] } }))
  })
  return parseSession(lines.join('\n'), { id })
}

function find(db, args = {}) {
  return runAction(db, 'find', { cwd: 'C:/x', ...args }, budget(), {})
}

function rmIndexFiles(indexPath) {
  for (const suffix of ['', '-wal', '-shm']) {
    rmSync(indexPath + suffix, { force: true, maxRetries: 5, retryDelay: 50 })
  }
}

function assertOrdered(rows, msg = '') {
  for (let i = 1; i < rows.length; i++) {
    const a = rows[i - 1]
    const b = rows[i]
    assert.ok(
      a.seq < b.seq || (a.seq === b.seq && a.entryId < b.entryId),
      `${msg} 行序应为 (seq, entryId) 升序：${a.seq}/${a.entryId} → ${b.seq}/${b.entryId}`,
    )
  }
}

test('主干字段 / 截断 / chars / hitTerms / 无分值字段与调用形态', () => {
  const s = openStore('fields')
  const longText = `${'前缀'.repeat(200)}星图环带${'后缀'.repeat(300)}`
  seed(s.db, 's-fields', longText, '内环偏冷色，外环偏暖色。')

  const r = scanBase(s.db, { cwd: 'c:/x', terms: TERMS, limit: 10 })
  assert.equal(r.degraded, '')
  assert.equal(r.cost.path, 'index')
  assert.equal(typeof r.cost.ms, 'number')
  assert.equal(r.cost.candidates, r.rows.length)
  assert.ok(r.cost.scanned >= 1)
  assert.equal(r.hasMore, false)
  assert.equal(r.rows.length, 1)

  const row = r.rows[0]
  assert.deepEqual(Object.keys(row).sort(), [...ROW_FIELDS].sort(), 'rows 固定字段表')
  assert.ok(!('score' in row), '主干不给相关性 / 分值')
  assert.equal(row.entryId, 's-fields:2')
  assert.equal(row.frameId, 's-fields:t1')
  assert.equal(row.sessionId, 's-fields')
  assert.equal(row.seq, 2)
  assert.equal(row.ts, TS + 1000)
  assert.equal(row.role, 'inbound')
  assert.equal(row.speaker, '')
  assert.equal(row.userId, '')
  assert.equal(row.identity, 'owner')
  assert.equal(row.channel, '')
  assert.deepEqual(row.mentionedUserIds, [])
  assert.deepEqual(row.quotedUserIds, [])
  assert.equal(row.cwd, 'c:/x')

  const full = s.db.prepare("SELECT textNorm FROM entries WHERE entryId = 's-fields:2'").get().textNorm
  assert.equal(full, longText)
  assert.equal(row.chars, full.length)
  assert.equal(row.text.length, 500, 'text 只带前 500 字')
  assert.equal(row.text, full.slice(0, 500))
  assert.ok(row.chars > row.text.length, 'chars > text.length 表截断')
  assert.deepEqual(row.hitTerms, [
    { term: '星图', field: 'text', pos: 400 },
    { term: '图环', field: 'text', pos: 401 },
    { term: '环带', field: 'text', pos: 402 },
  ])
  assert.ok(row.hitTerms.every((h) => h.field === 'text' && Number.isInteger(h.pos) && h.pos >= 0))

  // 调用形态：db 第一参；也兼容 scanBase({ db, ...params })；缺句柄抛 TypeError。
  const compat = scanBase({ db: s.db, cwd: 'c:/x', terms: TERMS, limit: 10 })
  assert.deepEqual(compat.rows, r.rows)
  assert.throws(() => scanBase({ cwd: 'c:/x', terms: TERMS }), /数据库连接句柄/)

  // 短正文：chars === text.length，未截断；terms=[] 时 hitTerms 为空数组。
  const short = scanBase(s.db, { cwd: 'c:/x', terms: [], limit: 10, seqRange: [4, 4] })
  assert.equal(short.rows.length, 1)
  assert.equal(short.rows[0].entryId, 's-fields:4')
  assert.equal(short.rows[0].role, 'outbound')
  assert.equal(short.rows[0].chars, short.rows[0].text.length)
  assert.deepEqual(short.rows[0].hitTerms, [])
  assert.equal(short.cost.path, 'table')
  assert.equal(short.degraded, '')
  s.store.close()
})

test('terms=[] 正常用法：按 (seq, entryId) 翻全量、limit 缺省 200、不重不漏', () => {
  const s = openStore('terms-empty')
  const SESSIONS = 56
  for (let i = 0; i < SESSIONS; i++) {
    const id = `bulk-${String(i).padStart(2, '0')}`
    ingestSession(s.db, buildMultiUserSession(id, [
      `${id} 第一条甲`,
      `${id} 第二条乙`,
      `${id} 第三条丙`,
      `${id} 第四条丁`,
    ]))
  }
  const total = SESSIONS * 4
  const allIds = () => new Set(
    s.db.prepare(`SELECT e.entryId FROM entries e JOIN frames f ON f.frameId = e.frameId
      WHERE e.tombstone = 0 AND e.textNorm IS NOT NULL AND e.textNorm != ''
        AND f.batchId IN (SELECT batchId FROM ingest_batches WHERE status = 'committed')`).all().map((x) => x.entryId),
  )
  const expected = allIds()
  assert.equal(expected.size, total)

  // 缺省 limit = 200：第一页 200 条，第二页余下 24 条；每行 hitTerms = []。
  const p1 = scanBase(s.db, {})
  assert.equal(p1.degraded, '')
  assert.equal(p1.cost.path, 'table', 'terms=[] 不加词面条件，始终走表扫描')
  assert.equal(p1.rows.length, 200)
  assert.equal(p1.hasMore, true)
  assert.ok(p1.cursor !== null && p1.cursor !== undefined)
  assert.ok(p1.rows.every((row) => Array.isArray(row.hitTerms) && row.hitTerms.length === 0))
  assertOrdered(p1.rows, '第一页')

  const p2 = scanBase(s.db, { cursor: p1.cursor })
  assert.equal(p2.rows.length, total - 200)
  assert.equal(p2.hasMore, false)
  assertOrdered(p2.rows, '第二页')
  assert.ok(p1.rows[p1.rows.length - 1].seq <= p2.rows[0].seq)

  const seen = new Set([...p1.rows, ...p2.rows].map((row) => row.entryId))
  assert.equal(seen.size, total, '两页合并不重不漏')
  assert.deepEqual(seen, expected)

  // 小 limit 连翻所有页（每页 7 条）：按 (seq, entryId) 稳定推进，不重不漏。
  const collected = []
  let cursor
  let pages = 0
  for (;;) {
    const r = scanBase(s.db, cursor === undefined ? { limit: 7 } : { limit: 7, cursor })
    assertOrdered(r.rows, `第 ${pages + 1} 页`)
    collected.push(...r.rows.map((row) => row.entryId))
    pages += 1
    if (!r.hasMore) break
    cursor = r.cursor
    assert.ok(pages < 40, '翻页应有限步结束')
  }
  assert.equal(pages, Math.ceil(total / 7))
  assert.equal(collected.length, total)
  assert.equal(new Set(collected).size, total)
  s.store.close()
})

test('同 seq 跨会话 keyset：连翻三页不重不漏，写期间不漂', () => {
  const s = openStore('keyset')
  for (const id of ['a', 'b', 'c', 'd', 'e']) {
    seed(s.db, `keyset-${id}`, '星图环带分内外两层怎么区分', '内环偏冷色，外环偏暖色。', 'C:/x', TS, 4)
  }

  const r1 = scanBase(s.db, { cwd: 'c:/x', terms: TERMS, limit: 2 })
  assert.deepEqual(r1.rows.map((row) => row.entryId), ['keyset-a:4', 'keyset-b:4'])
  assert.equal(r1.hasMore, true)
  assert.equal(r1.cursor, '4|keyset-b:4', '页边界切开同 seq 组时带 entryId 续取')

  // 写期间：第一页之后插入一条更早 seq 的匹配原文（偏移分页会被顶得重复 / 漏行）。
  seed(s.db, 'keyset-f', '星图环带怎样分辨', '没有补充。', 'C:/x', TS, 2)

  const r2 = scanBase(s.db, { cwd: 'c:/x', terms: TERMS, limit: 2, cursor: r1.cursor })
  assert.deepEqual(r2.rows.map((row) => row.entryId), ['keyset-c:4', 'keyset-d:4'])
  assert.equal(r2.hasMore, true)
  assert.equal(r2.cursor, '4|keyset-d:4')

  const r3 = scanBase(s.db, { cwd: 'c:/x', terms: TERMS, limit: 2, cursor: r2.cursor })
  assert.deepEqual(r3.rows.map((row) => row.entryId), ['keyset-e:4'])
  assert.equal(r3.hasMore, false)
  assert.equal(r3.cursor, 4, '组末且无更多时 cursor 为上一页最后 seq 数字')

  const original = ['keyset-a:4', 'keyset-b:4', 'keyset-c:4', 'keyset-d:4', 'keyset-e:4']
  const got = [...r1.rows, ...r2.rows, ...r3.rows].map((row) => row.entryId)
  assert.deepEqual(got, original, '三页连翻不重不漏；期间写入的 seq2 不会插入已翻区间')
  assert.ok(!got.includes('keyset-f:2'))

  // 数字 cursor 语义：只按 seq 续取（seq > cursor），不再比较 entryId。
  seed(s.db, 'keyset-g', '星图环带偏蓝', '没有补充。', 'C:/x', TS, 6)
  const r4 = scanBase(s.db, { cwd: 'c:/x', terms: TERMS, limit: 10, cursor: r3.cursor })
  assert.deepEqual(r4.rows.map((row) => row.entryId), ['keyset-g:6'])
  assert.equal(r4.hasMore, false)
  s.store.close()
})

test('快 / 慢路结果集逐条一致（含实体命中），慢路只报可见候选计数', () => {
  const s = openStore('parity')
  const filler = '小满今天去菜市场买了青椒和豆角。'
  for (let i = 3; i <= 12; i++) {
    seed(s.db, `par-${String(i).padStart(2, '0')}`, filler, '记得把豆角焖透。')
  }
  seed(s.db, 'par-01', '我在《星图》里读到星图环带分内外两层。', '内环偏冷色，外环偏暖色。')
  seed(s.db, 'par-02', '星图环带的图环偏蓝，环带边缘发亮。', '没有补充。')

  const searchOpts = { cwd: 'C:/x', requireCwd: true, features: ALL_FEATURES_ON, limit: 10 }
  const fast = search(s.db, '星图环带', searchOpts)
  assert.ok(fast.hits.length >= 2)
  assert.equal(fast.degraded, '')
  assert.equal(fast.cost.path, 'index')
  const fastMap = new Map(fast.hits.map((h) => [h.entryId, h]))
  assert.ok(fastMap.get('par-01:2')?.entityBoost >= 1, '快路应有实体命中（《星图》）')

  const sf = scanBase(s.db, { cwd: 'c:/x', terms: TERMS, limit: 10 })
  assert.equal(sf.degraded, '')
  assert.equal(sf.cost.path, 'index')
  assert.deepEqual(sf.rows.map((row) => row.entryId).sort(), ['par-01:2', 'par-02:2'])
  assert.equal(sf.cost.scanned, 2)

  // 删 index.db 后重开：同一查询走慢路，结果集成员 / 实体命中 / 分数一致。
  s.store.close()
  rmIndexFiles(s.indexPath)
  const store2 = openDb(s.dbPath)
  const db2 = store2.db
  const slow = search(db2, '星图环带', searchOpts)
  assert.equal(slow.degraded, 'index-missing')
  assert.equal(slow.cost.path, 'table')
  assert.equal(slow.cost.scanned, slow.cost.candidates, 'F-01：cost 只报可见候选数，不泄露隐藏扫描量')
  assert.equal(slow.totalCandidates, fast.totalCandidates, '快 / 慢路可见候选集合规模一致')
  assert.deepEqual(slow.hits.map((h) => h.entryId).sort(), fast.hits.map((h) => h.entryId).sort(), '快 / 慢路结果集逐条一致')

  const slowMap = new Map(slow.hits.map((h) => [h.entryId, h]))
  for (const [id, fh] of fastMap) {
    const sh = slowMap.get(id)
    assert.ok(sh, `慢路缺少 ${id}`)
    assert.equal(sh.entityBoost, fh.entityBoost, `${id} 实体命中分量应一致`)
    assert.ok(Math.abs(sh.score - fh.score) < 1e-9, `${id} 分数应一致：${sh.score} vs ${fh.score}`)
  }

  const ss = scanBase(db2, { cwd: 'c:/x', terms: TERMS, limit: 10 })
  assert.equal(ss.degraded, 'index-missing')
  assert.equal(ss.cost.path, 'table')
  assert.equal(ss.cost.scanned, 24, '慢路扫完整张原文表 24 行')
  assert.ok(ss.cost.scanned > sf.cost.scanned * 5)
  assert.deepEqual(ss.rows.map((row) => row.entryId).sort(), ['par-01:2', 'par-02:2'])
  store2.close()
})

test('删 index.db：慢路仍出结果 + index-missing + find 慢路文案；重建后自动回快路', () => {
  const s = openStore('delete-index')
  for (let i = 0; i < 6; i++) {
    seed(s.db, `del-fill-${i}`, '小满今天去菜市场买了青椒和豆角。', '记得把豆角焖透。')
  }
  seed(s.db, 'del-1', '星图环带分内外两层怎么区分', '内环偏冷色，外环偏暖色。')
  seed(s.db, 'del-2', '星图环带在秋天更清楚', '外环偏暖。')

  const fast = scanBase(s.db, { cwd: 'c:/x', terms: TERMS, limit: 10 })
  assert.equal(fast.degraded, '')
  assert.equal(fast.cost.path, 'index')
  assert.equal(fast.rows.length, 2)
  assert.equal(fast.cost.scanned, 2)
  const fFast = find(s.db, { query: '星图环带' })
  assert.equal(fFast.ok, true)
  assert.ok(fFast.hits.length > 0)
  assert.ok(!fFast.text.includes('这次走的是慢路'), fFast.text)

  s.store.close()
  rmIndexFiles(s.indexPath)
  const store2 = openDb(s.dbPath)
  const db2 = store2.db

  const slow = scanBase(db2, { cwd: 'c:/x', terms: TERMS, limit: 10 })
  assert.equal(slow.degraded, 'index-missing')
  assert.equal(slow.cost.path, 'table')
  assert.equal(slow.rows.length, 2)
  assert.ok(slow.rows.every((row) => row.hitTerms.length > 0), '表扫描路同样给出 hitTerms')
  assert.ok(slow.cost.scanned > fast.cost.scanned * 2, `慢路扫 ${slow.cost.scanned} 行 > 快路 ${fast.cost.scanned} 行`)

  const fSlow = find(db2, { query: '星图环带' })
  assert.equal(fSlow.ok, true)
  assert.ok(fSlow.hits.length > 0)
  assert.ok(fSlow.text.includes('索引缺失'), fSlow.text)
  assert.ok(fSlow.text.includes('这次走的是慢路'), fSlow.text)
  assert.equal(fSlow.degraded, 'index-missing')
  assert.equal(fSlow.cost.path, 'table')

  // 恢复索引：重建后自动回快路（degraded 清空、无慢路文案）。
  const rb = rebuildIndex(db2, { note: 'scan-base-test' })
  assert.equal(rb.ok, true)
  const again = scanBase(db2, { cwd: 'c:/x', terms: TERMS, limit: 10 })
  assert.equal(again.degraded, '')
  assert.equal(again.cost.path, 'index')
  assert.equal(again.rows.length, 2)
  const fAgain = find(db2, { query: '星图环带' })
  assert.equal(fAgain.ok, true)
  assert.ok(fAgain.hits.length > 0)
  assert.ok(!fAgain.text.includes('慢路'), fAgain.text)
  store2.close()
})

test('删表 / 清词典 / 坏版本 / 水位落后：各有命中、降级码与 find 文案', () => {
  const SCENARIOS = [
    {
      name: 'drop-table',
      code: 'index-missing',
      text: '索引缺失',
      breakIt: (db) => db.exec('DROP TABLE ix.terms'),
    },
    {
      name: 'clear-terms',
      code: 'index-missing',
      text: '索引缺失',
      breakIt: (db) => db.exec('DELETE FROM ix.terms'),
    },
    {
      name: 'bad-version',
      code: 'index-version',
      text: '索引版本不符',
      breakIt: (db) => db.prepare("UPDATE index_meta SET value = '0' WHERE key = 'index.version'").run(),
    },
  ]

  for (const sc of SCENARIOS) {
    const s = openStore(sc.name)
    seed(s.db, `${sc.name}-1`, '星图环带分内外两层怎么区分', '内环偏冷色，外环偏暖色。')
    seed(s.db, `${sc.name}-2`, '星图环带在夜里更清晰', '外环偏暖。')
    seed(s.db, `${sc.name}-fill`, '小满今天去菜市场买了青椒和豆角。', '记得把豆角焖透。')
    sc.breakIt(s.db)

    const r = scanBase(s.db, { cwd: 'c:/x', terms: TERMS, limit: 10 })
    assert.equal(r.degraded, sc.code, `${sc.name}: 降级码`)
    assert.equal(r.cost.path, 'table', `${sc.name}: 落表路`)
    assert.equal(r.rows.length, 2, `${sc.name}: 仍命中 2 条`)
    assert.ok(r.rows.every((row) => row.hitTerms.length > 0), `${sc.name}: hitTerms 仍有`)

    const f = find(s.db, { query: '星图环带' })
    assert.equal(f.ok, true, `${sc.name}: find ok`)
    assert.ok(f.hits.length > 0, `${sc.name}: find 有命中`)
    assert.ok(f.text.includes(sc.text), `${sc.name}: find 文案含 ${sc.text} → ${f.text}`)
    assert.ok(f.text.includes('这次走的是慢路'), `${sc.name}: find 慢路提示 → ${f.text}`)
    assert.equal(f.degraded, sc.code)
    s.store.close()
  }

  // 水位落后：写侧修改 source.rev 后重开。
  const st = openStore('stale')
  seed(st.db, 'stale-1', '星图环带分内外两层怎么区分', '内环偏冷色，外环偏暖色。')
  seed(st.db, 'stale-fill', '小满今天去菜市场买了青椒和豆角。', '记得把豆角焖透。')
  st.store.close()
  const raw = new DatabaseSync(st.dbPath)
  raw.exec(`UPDATE meta SET value = CAST(value AS INTEGER) + 1 WHERE key = 'source.rev'`)
  raw.close()
  const store2 = openDb(st.dbPath)
  const db2 = store2.db
  const r = scanBase(db2, { cwd: 'c:/x', terms: TERMS, limit: 10 })
  assert.equal(r.degraded, 'index-stale')
  assert.equal(r.cost.path, 'table')
  assert.equal(r.rows.length, 1)
  assert.ok(r.rows[0].hitTerms.length > 0)
  const f = find(db2, { query: '星图环带' })
  assert.equal(f.ok, true)
  assert.ok(f.hits.length > 0)
  assert.ok(f.text.includes('索引水位落后'), f.text)
  assert.ok(f.text.includes('这次走的是慢路'), f.text)
  assert.equal(f.degraded, 'index-stale')
  store2.close()
})

test('useBlocks=true → blocks-missing 并落表路，仍出候选', () => {
  const s = openStore('blocks-missing')
  seed(s.db, 'blocks-1', '星图环带分内外两层怎么区分', '内环偏冷色，外环偏暖色。')
  seed(s.db, 'blocks-fill', '小满今天去菜市场买了青椒和豆角。', '记得把豆角焖透。')

  const off = scanBase(s.db, { cwd: 'c:/x', terms: TERMS, limit: 10 })
  assert.equal(off.degraded, '')
  assert.equal(off.cost.path, 'index')

  const on = scanBase(s.db, { cwd: 'c:/x', terms: TERMS, limit: 10, useBlocks: true })
  assert.equal(on.degraded, 'blocks-missing')
  assert.equal(on.cost.path, 'table')
  assert.equal(on.rows.length, 1)
  assert.ok(on.rows[0].hitTerms.length > 0)
  assert.ok(on.cost.scanned > off.cost.scanned)
  s.store.close()
})

test('主干静态约束：依赖白名单、无打分/阈值/可见性/配置/路由、保留签名注释', () => {
  const src = readFileSync(new URL('../lib/hub/scan/base.js', import.meta.url), 'utf8')
  assert.match(src, /export function scanBase\s*\(/, '主干导出 scanBase')
  assert.ok(src.includes('新枝只许加文件，不许改主干签名'), '签名注释保留')

  const imports = [...src.matchAll(/from\s+['"]([^'"]+)['"]/g)].map((m) => m[1]).sort()
  assert.deepEqual(imports, ['../store-port.js'], '只许依赖归藏注入的端口')
  const portSrc = readFileSync(new URL('../lib/hub/store-port.js', import.meta.url), 'utf8')
  assert.match(portSrc, /getStorePort\(\)\.index\.indexGate/, '索引门禁经端口委托归藏')
  assert.match(src, /getStorePort\(\)\.index\.INDEX_ALIAS/, '索引别名经端口提供')

  // 不 import 其它 hub 模块 / 配置 / 设置。
  assert.ok(!/from\s+['"][^'"]*hub\//.test(src))
  assert.ok(!/from\s+['"][^'"]*config\.js['"]/.test(src))
  assert.ok(!/from\s+['"][^'"]*settings/.test(src))

  // 文件内 grep 不到打分 / 门槛 / 可见性 / 配置 / 路由 / 出货（含代码与注释）。
  const banned = ['gateScore', 'score', 'audience', 'settings', 'route']
  for (const word of banned) {
    assert.ok(!new RegExp(`\\b${word}\\b`, 'i').test(src), `base.js 不应出现 ${word}`)
  }
  assert.ok(!/export\s+(?:async\s+)?function\s+search\b/.test(src), '旧 search 已迁出主干')
  assert.ok(!/offset\b/.test(src), '主干分页不许 offset')
})

test('T-539 时间预算：只允许可选抬权段被跳，必需段照做、结果不空', () => {
  const s = openStore('budget')
  // 造够量的候选：预算按毫秒算，一条两行的小库跑不满 1ms，量小了测不出超时。
  const texts = Array.from({ length: 120 }, (_, i) => `星图环带第 ${i} 层的暗纹怎么读`)
  ingestSession(s.db, buildMultiUserSession('s-budget', texts))

  // 不限时：不产生降级账。
  const free = search(s.db, '星图环带', { cwd: 'c:/x', limit: 10 })
  assert.deepEqual(free.budgetCut, [], '不限时不该跳任何可选段')
  assert.ok(free.hits.length > 0)
  assert.equal(free.degraded, '', '预算降级不写进 degraded（那是索引语义）')

  // 1ms 预算：是否刚好超时取决于机器速度；无论是否发生切割，只允许实体/三元组可选段，
  // 历史回声已退出可选段；必需段和最终命中集合始终完整。
  const tight = search(s.db, '星图环带', { cwd: 'c:/x', limit: 10, timeBudget: 1 })
  assert.ok(tight.budgetCut.every((c) => c === 'entity' || c === 'trigram'), `只允许已知可选段（实际 ${JSON.stringify(tight.budgetCut)}）`)
  assert.ok(!tight.budgetCut.includes('recallBoost'), 'F-05：历史回声已退出可选段，不再出现在预算账')
  assert.equal(tight.degraded, '', '跳可选段不改索引语义')
  assert.ok(tight.hits.length > 0, '超时也不许把结果砍空：统计/打分是必需段')
  assert.equal(tight.totalCandidates, free.totalCandidates, '候选池不受预算影响')
  assert.deepEqual(
    tight.hits.map((h) => h.entryId).sort(),
    free.hits.map((h) => h.entryId).sort(),
    '少了抬权只影响分数与次序，不改变命中集合',
  )

  s.store.close()
})

test('T-534 实体抽取只有户枢一个入口：精确路经注入端口走 entryFacts，不直引规则文件', () => {
  const src = readFileSync(new URL('../lib/hub/scan/exact.js', import.meta.url), 'utf8')
  assert.ok(
    !src.includes('hinge/derive/entities.js'),
    '溯流侧不许直引户枢的规则文件——那是自建第二个人口',
  )
  assert.match(src, /import \{[^}]*\bentryFacts\b[^}]*\} from '\.\.\/store-port\.js'/, '慢路兜底经端口取派生入口')
  assert.ok(src.includes('entryFacts('), '实际调用同口径的派生入口')
  const portSrc = readFileSync(new URL('../lib/hub/store-port.js', import.meta.url), 'utf8')
  assert.match(portSrc, /getStorePort\(\)\.rules\.entryFacts/, '端口包装只委托归藏唯一实现')
  const hubPortSrc = readFileSync(new URL('../lib/store/hub-port.js', import.meta.url), 'utf8')
  assert.match(hubPortSrc, /from '\.\/hinge\/derive\/entry\.js'/, '归藏端口从唯一派生入口取 entryFacts')
  assert.ok(!hubPortSrc.includes('entities.js'), '端口不直接引规则文件')
})
