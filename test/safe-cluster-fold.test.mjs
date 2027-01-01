import '../support/hub-store.mjs'
/** 外部审阅后的自动折叠回归：只折同源，不把不同说话人的相同文字并掉；自动折必须报份数。 */
import { test, before, after } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { openDb } from '../lib/store/raw/db/db.js'
import { parseSession } from '../lib/store/hinge/process/parse.js'
import { ingestSession } from '../lib/store/hinge/index.js'
import { runAction } from '../lib/hub/actions.js'
import { collapseClusters, clusterFoldScope, autoFoldSuffix } from '../lib/hub/scan/cluster.js'
import { BudgetTracker } from '../lib/hub/budget.js'
import { DEFAULTS } from '../lib/store/config.js'

let tmp
before(() => { tmp = mkdtempSync(join(tmpdir(), 'xinhai-safefold-')) })
after(() => { rmSync(tmp, { recursive: true, force: true }) })
const TS = 1733452800000
const line = (obj) => JSON.stringify(obj)
function buildDupSession(id, dupText, reply = '回应里没有重复那句', cwd = 'C:/x') {
  return parseSession([
    line({ type: 'session', id, createdAt: TS, cwd, agentPreset: 'desktop', data: {} }),
    line({ type: 'turn/start', seq: 1, time: TS, data: { turn: 1 } }),
    line({ type: 'user/message', seq: 2, time: TS + 1000, data: { source: { kind: 'user' }, content: [{ type: 'text', text: dupText }] } }),
    line({ type: 'user/message', seq: 3, time: TS + 1500, data: { source: { kind: 'user' }, content: [{ type: 'text', text: dupText }] } }),
    line({ type: 'assistant/message', seq: 4, time: TS + 2000, data: { turn: 1, message: { content: [{ type: 'text', text: reply }] } } }),
  ].join('\n'), { id })
}
function buildEchoSession(id, sameText, cwd = 'C:/x') {
  return parseSession([
    line({ type: 'session', id, createdAt: TS, cwd, agentPreset: 'desktop', data: {} }),
    line({ type: 'turn/start', seq: 1, time: TS, data: { turn: 1 } }),
    line({ type: 'user/message', seq: 2, time: TS + 1000, data: { source: { kind: 'user' }, content: [{ type: 'text', text: sameText }] } }),
    line({ type: 'assistant/message', seq: 3, time: TS + 2000, data: { turn: 1, message: { content: [{ type: 'text', text: sameText }] } } }),
  ].join('\n'), { id })
}
const budget = () => new BudgetTracker(DEFAULTS.budget)
const inboundIds = (db) => db.prepare("SELECT entryId FROM entries WHERE role='inbound' ORDER BY seq").all().map(r => r.entryId)

test('纯折叠：owner/model 同源才自动折；heard/其他/未知身份及来源混在一起的簇不折', () => {
  const mk = (entryId, identity, extra = {}) => ({ entryId, clusterId: 'c_same:hash', identity, ...extra })
  const owner = [mk('o1','owner'), mk('o2','owner'), mk('m1','model'), mk('m2','model')]
  const out = collapseClusters(owner)
  assert.deepEqual(out.map(x => x.entryId), ['o1','m1'])
  assert.equal(out[0].clusterSize, 2); assert.equal(out[1].clusterSize, 2)
  assert.equal(autoFoldSuffix(out[0]), '同文共2条')
  assert.equal(clusterFoldScope({ identity: 'heard', userId: 'u1' }), null)
  for (const identity of ['heard','unknown','auto','plugin','external','']) {
    const rows = [mk('a', identity, { userId: 'u1' }), mk('b', identity, { userId: 'u1' })]
    assert.equal(collapseClusters(rows).length, 2, identity + ' 不应自动合并')
  }
  const heardSameKnown = [mk('h1','heard',{userId:'u1'}), mk('h2','heard',{userId:'u1'})]
  assert.equal(collapseClusters(heardSameKnown).length, 2)
  const missing = [{ entryId: 'x1', clusterId: 'c_same:hash' }, { entryId: 'x2', clusterId: 'c_same:hash' }]
  assert.equal(collapseClusters(missing).length, 2)
})

test('list/find 真实 owner 同文：仍自动折但行尾明确报「同文共2条」', () => {
  const { db, close } = openDb(join(tmp, 'owner.db'))
  try {
    ingestSession(db, buildDupSession('s-owner', '星图环带双层结构'))
    const ids = inboundIds(db); assert.equal(ids.length, 2)
    const list = runAction(db, 'list', {}, budget())
    const shown = list.text.split('\n').filter(l => ids.some(id => l.includes(id)))
    assert.equal(list.hits, 2); assert.equal(shown.length, 1); assert.match(shown[0], /同文共2条/)
    const find = runAction(db, 'find', { query: '环带双层' }, budget())
    assert.equal(find.hits.length, 1); assert.equal(find.hits[0].clusterSize, 2)
    assert.match(find.text, /同文共2条/)
  } finally { close() }
})

test('list/find 群 heard 即使同号也先不自动折；不同号更不并', () => {
  const { db, close } = openDb(join(tmp, 'heard.db'))
  try {
    ingestSession(db, buildDupSession('s-heard', '星图环带双层结构'))
    const ids = inboundIds(db); assert.equal(ids.length, 2)
    db.prepare("UPDATE entries SET identity='heard', userId=? WHERE role='inbound'").run('u-north')
    let list = runAction(db, 'list', {}, budget())
    for (const id of ids) assert.ok(list.text.split('\n').some(l => l.includes(id) && !l.includes('同文共')), '同号也不自动折：' + id)
    let find = runAction(db, 'find', { query: '环带双层' }, budget())
    assert.equal(find.hits.length, 2)
    db.prepare("UPDATE entries SET userId=CASE seq WHEN 2 THEN 'u-north' ELSE 'u-south' END WHERE role='inbound'").run()
    list = runAction(db, 'list', {}, budget())
    for (const id of ids) assert.ok(list.text.split('\n').some(l => l.includes(id) && !l.includes('同文共')), '不同号都保留：' + id)
    find = runAction(db, 'find', { query: '环带双层' }, budget())
    assert.equal(find.hits.length, 2); assert.ok(find.hits.every(h => h.clusterSize === undefined))
  } finally { close() }
})

test('list/find owner 与 model 同文不互相折：两条都保留且不报同文计数', () => {
  const { db, close } = openDb(join(tmp, 'mixed.db'))
  try {
    ingestSession(db, buildEchoSession('s-mixed', '星图环带双层结构'))
    const all = db.prepare('SELECT entryId FROM entries ORDER BY ts').all().map(r=>r.entryId); assert.equal(all.length, 2)
    const list = runAction(db, 'list', {}, budget())
    for (const id of all) assert.ok(list.text.split('\n').some(l => l.includes(id) && !l.includes('同文共')), '两个来源都应出现：' + id)
    const find = runAction(db, 'find', { query: '环带双层' }, budget())
    assert.equal(find.hits.length, 2); assert.ok(find.hits.every(h => h.clusterSize === undefined))
  } finally { close() }
})
