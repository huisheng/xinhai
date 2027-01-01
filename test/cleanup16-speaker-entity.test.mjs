import '../support/hub-store.mjs'
/**
 * 整理清减第十六批：慢路实体复用已水合候选的 speaker，不再回查 entries。
 * 独立写预期：同一句正文里没有书名/提及；只有带了说话人昵称‘阿澄’的那条才应得 1 分实体。
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { openDb } from '../lib/store/raw/db/db.js'
import { parseSession } from '../lib/store/hinge/process/parse.js'
import { ingestSession } from '../lib/store/hinge/index.js'
import { rebuildIndex } from '../lib/store/hinge/derive/index-sync.js'
import { refreshLibraryMeta } from '../lib/store/state.js'
import { search } from '../lib/hub/scan/exact.js'
import { recallCandidates } from '../lib/hub/scan/fast.js'
import { prepareQuery } from '../lib/hub/text/query.js'
import { ALL_FEATURES_ON } from '../lib/store/config.js'

const TS = 1733452800000
const line = (o) => JSON.stringify(o)
const QUERY = '阿澄 星图环带'
const BODY = '星图环带分内外两层'

function oneUser(id, seqOffset = 0) {
  const t = TS + seqOffset
  return parseSession([
    line({ type: 'session', id, createdAt: t, cwd: 'C:/x', agentPreset: 'desktop', data: {} }),
    line({ type: 'turn/start', seq: 1, time: t, data: { turn: 1 } }),
    line({ type: 'user/message', seq: 2, time: t + 1000, data: { source: { kind: 'user' }, content: [{ type: 'text', text: BODY }] } }),
  ].join('\n'), { id })
}

function withTemp(name, fn) {
  const dir = mkdtempSync(join(tmpdir(), `xinhai-${name}-`))
  try { return fn(dir) } finally { try { rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }) } catch {} }
}

test('第十六批候选带 speaker 但它是非枚举内部字段，不出现在 hits 对外形态', () => withTemp('cleanup16-candidate', (dir) => {
  const store = openDb(join(dir, 'frames.db'))
  try {
    const db = store.db
    ingestSession(db, oneUser('c16-shape-a', 0))
    const row = db.prepare("SELECT entryId FROM entries WHERE sessionId='c16-shape-a' AND role='inbound'").get()
    db.prepare('UPDATE entries SET speaker=? WHERE entryId=?').run('阿澄', row.entryId)
    const q = prepareQuery('星图环带')
    const rec = recallCandidates(db, q, { features: ALL_FEATURES_ON }, ALL_FEATURES_ON)
    const c = rec.candidates.find((x) => x.entryId === row.entryId)
    assert.ok(c, '更新说话人后仍应召回到该候选')
    assert.equal(c.speaker, '阿澄')
    assert.equal(Object.hasOwn(c, 'speaker'), true)
    assert.equal(Object.prototype.propertyIsEnumerable.call(c, 'speaker'), false, 'speaker 不能进入对外候选枚举字段')
    assert.equal(Object.keys(c).includes('speaker'), false)
    assert.equal(Object.hasOwn(JSON.parse(JSON.stringify(c)), 'speaker'), false)
  } finally { store.close() }
}))

test('第十六批慢路用候选 speaker 计算实体：快慢同分，无 speaker 不抬分，不再 SELECT entries.speaker', () => withTemp('cleanup16-reuse', (dir) => {
  const dbPath = join(dir, 'frames.db')
  const store = openDb(dbPath)
  let namedId, emptyId, fast, namedFast, emptyFast
  try {
    const db = store.db
    ingestSession(db, oneUser('c16-named', 0))
    ingestSession(db, oneUser('c16-empty', 10000))
    refreshLibraryMeta(db)
    namedId = db.prepare("SELECT entryId FROM entries WHERE sessionId='c16-named' AND role='inbound'").get().entryId
    emptyId = db.prepare("SELECT entryId FROM entries WHERE sessionId='c16-empty' AND role='inbound'").get().entryId
    assert.notEqual(namedId, emptyId)
    assert.equal(db.prepare('SELECT speaker FROM entries WHERE entryId=?').get(emptyId).speaker, '', '对照条没有 speaker')
    db.prepare('UPDATE entries SET speaker=? WHERE entryId=?').run('阿澄', namedId)
    const built = rebuildIndex(db, { features: ALL_FEATURES_ON })
    assert.equal(built.ok, true, '先用有 speaker 的索引建快路')
    fast = search(db, QUERY, { features: ALL_FEATURES_ON, limit: 10 })
    assert.equal(fast.degraded, '')
    assert.equal(fast.cost.path, 'index')
    namedFast = fast.hits.find((h) => h.entryId === namedId)
    emptyFast = fast.hits.find((h) => h.entryId === emptyId)
    assert.ok(namedFast && emptyFast, '两条同文候选都应过门，便于只比较实体分')
    assert.equal(namedFast.entityBoost, 1, '说话人昵称命中查询，应只加 1 分')
    assert.equal(emptyFast.entityBoost, 0, '没有说话人、正文也无书名/提及，实体分应为 0')
    assert.equal(Object.hasOwn(namedFast, 'speaker'), false, 'hits 不新增 speaker 字段')
    assert.equal(Object.keys(namedFast).includes('speaker'), false)
  } finally { store.close() }

  rmSync(join(dir, 'index.db'), { force: true })
  rmSync(join(dir, 'index.db-wal'), { force: true })
  rmSync(join(dir, 'index.db-shm'), { force: true })
  const store2 = openDb(dbPath)
  try {
    const db2 = store2.db
    const seen = []
    const proxy = new Proxy(db2, {
      get(target, prop) {
        if (prop === 'prepare') return (sql, ...rest) => { seen.push(String(sql)); return target.prepare(sql, ...rest) }
        const v = Reflect.get(target, prop, target)
        return typeof v === 'function' ? v.bind(target) : v
      },
    })
    const slow = search(proxy, QUERY, { features: ALL_FEATURES_ON, limit: 10 })
    assert.equal(slow.degraded, 'index-missing', '删掉索引后确实走慢路')
    assert.equal(slow.cost.path, 'table')
    const namedSlow = slow.hits.find((h) => h.entryId === namedId)
    const emptySlow = slow.hits.find((h) => h.entryId === emptyId)
    assert.ok(namedSlow && emptySlow)
    assert.equal(namedSlow.entityBoost, 1, '慢路也要从候选 speaker 得到同一个实体分')
    assert.equal(emptySlow.entityBoost, 0)
    assert.equal(namedSlow.entityBoost, namedFast.entityBoost)
    assert.equal(emptySlow.entityBoost, emptyFast.entityBoost)
    assert.ok(Math.abs(namedSlow.score - namedFast.score) < 1e-9)
    assert.ok(Math.abs(emptySlow.score - emptyFast.score) < 1e-9)
    const oldQuery = seen.filter((s) => /SELECT\s+entryId\s*,\s*speaker\s+FROM\s+entries\b/i.test(s))
    assert.deepEqual(oldQuery, [], '不应再有 SELECT entryId, speaker FROM entries 的额外回查')
    assert.equal(Object.hasOwn(namedSlow, 'speaker'), false)
  } finally { store2.close() }
}))
