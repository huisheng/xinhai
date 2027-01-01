import '../support/hub-store.mjs'
/**
 * S4-1：guest `read --block` 不报块数、不泄露不可见块的存在。
 *
 * 规范：
 * - guest 只在「对其可见条目所属的块」里解析块号；不可见块等同不存在。
 * - 0 个可见块 → 统一中性文案「这块不在心海里（或已撤回）。」；
 *   >1 个可见块 → 「块号不够具体，请给更长的编号。」（不报 N）；=1 个 → 正常回放。
 * - 块不存在 与 存在但不可见 必须同一句；owner 侧行为不变（撞号仍报 N、块头报条数）。
 */
import { test, before, after } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { openDb } from '../lib/store/raw/db/db.js'
import { parseSession } from '../lib/store/hinge/process/parse.js'
import { ingestSession } from '../lib/store/hinge/index.js'
import { runAction } from '../lib/hub/actions.js'
import { buildAudience } from '../lib/hub/audience.js'
import { DEFAULTS } from '../lib/store/config.js'
import { BudgetTracker } from '../lib/hub/budget.js'
import { upsertBlockNotes as putBlockNotes } from '../lib/store/hinge/derive/block-notes.js'

let tmp
let db
const TS = 1733452800000
const line = (obj) => JSON.stringify(obj)
const budget = () => new BudgetTracker(DEFAULTS.budget)

function buildGroupSession(id, cwd, turns) {
  const lines = [line({ type: 'session', id, createdAt: TS, cwd, agentPreset: 'desktop', data: {} })]
  let seq = 1
  turns.forEach((t, i) => {
    const turn = i + 1
    lines.push(line({ type: 'turn/start', seq: seq++, time: TS + i * 3000, data: { turn } }))
    lines.push(line({
      type: 'user/message', seq: seq++, time: TS + i * 3000 + 1000,
      data: { source: { kind: 'user' }, content: [{ type: 'text', text: t.user }] },
    }))
    lines.push(line({
      type: 'assistant/message', seq: seq++, time: TS + i * 3000 + 2000,
      data: { turn, message: { content: [{ type: 'text', text: t.assistant }] } },
    }))
  })
  return parseSession(lines.join('\n'), { id })
}

function entryIdOf(text) {
  const row = db.prepare("SELECT entryId FROM entries WHERE textNorm LIKE ? ORDER BY seq LIMIT 1").get(`%${text}%`)
  assert.ok(row, `夹具条目应存在：${text}`)
  return row.entryId
}

before(() => {
  tmp = mkdtempSync(join(tmpdir(), 'xinhai-block-audience-'))
  db = openDb(join(tmp, 'frames.db')).db
  ingestSession(db, buildGroupSession('qqb-g-100', 'C:/g', [
    { user: '群一甲说到环带', assistant: '群一答复甲收到' },
    { user: '群一乙说到轨道', assistant: '群一答复乙收到' },
    { user: '群一丙说到潮汐', assistant: '群一答复丙收到' },
  ]))
  ingestSession(db, buildGroupSession('qqb-g-200', 'C:/h', [
    { user: '群二甲说到星图', assistant: '群二答复甲收到' },
    { user: '群二乙说到灯塔', assistant: '群二答复乙收到' },
  ]))
  // 白名单跨群案例：群二 heard 条目带本人号，只有白名单 guest 才看得到（必须走 entryVisible）。
  db.prepare("UPDATE entries SET userId = '10001' WHERE sessionId = 'qqb-g-200'").run()

  const note = (text, blockId, session, topic = '块主题') => ({
    entryId: entryIdOf(text), blockId, session, topic, date: '2026-12-16', size: 10,
  })
  putBlockNotes(db, [
    // 可见块 b1：heard + model 混排（guest 只该看到 heard，owner 看两条）
    note('群一甲', 'qqb-g-100#b1', 'qqb-g-100', '群一主题一'),
    note('群一答复甲', 'qqb-g-100#b1', 'qqb-g-100', '群一主题一'),
    // 可见块 b2：与 b1 同前缀 → guest 用 qqb-g-100#b 应撞多块
    note('群一乙', 'qqb-g-100#b2', 'qqb-g-100', '群一主题二'),
    note('群一答复乙', 'qqb-g-100#b2', 'qqb-g-100', '群一主题二'),
    // 全不可见块 b3（只有 model 条目）：同前缀但不能把可见块数搅成 3
    note('群一答复丙', 'qqb-g-100#b3', 'qqb-g-100', '隐藏块'),
    // x1 可见 / x2 全不可见且同前缀：guest 用 qqb-g-100#x 应唯一解析到 x1
    note('群一丙', 'qqb-g-100#x1', 'qqb-g-100', '唯一可见块'),
    note('群二答复甲', 'qqb-g-100#x2', 'qqb-g-200', '隐藏块'),
    // 别群块：普通 guest 不可见；白名单 guest（userId=10001）可见
    note('群二甲', 'qqb-g-200#b1', 'qqb-g-200', '别群块'),
    note('群二乙', 'qqb-g-200#b1', 'qqb-g-200', '别群块'),
  ])
})

after(() => {
  try { db.close() } catch { /* ignore */ }
  rmSync(tmp, { recursive: true, force: true })
})

const guest = buildAudience({ side: 'guest', sessionId: 'qqb-g-100', cwd: 'C:/g' })
const wlGuest = buildAudience({
  side: 'guest', sessionId: 'qqb-g-100', cwd: 'C:/g', userId: '10001', whitelist: ['10001'],
})
const gBase = { cwd: 'C:/g', __audience: guest }
const wlBase = { cwd: 'C:/g', __audience: wlGuest }
const readBlock = (base, block) => runAction(db, 'read', { ...base, block }, budget(), { features: {} })

test('S4-1 guest 0 可见块：不存在 / 别群存在 / 同会话全不可见 / 前缀仅命中不可见块 → 同一句中性文案', () => {
  const nonexistent = readBlock(gBase, 'nope')
  const otherGroup = readBlock(gBase, 'qqb-g-200#b1')
  const allHidden = readBlock(gBase, 'qqb-g-100#b3')
  const hiddenPrefix = readBlock(gBase, 'qqb-g-2')
  for (const res of [nonexistent, otherGroup, allHidden, hiddenPrefix]) {
    assert.equal(res.ok, false)
    assert.equal(res.text, '', '不返回任何块内容')
    assert.equal(res.note, '这块不在心海里（或已撤回）。', '不可见与不存在必须同一句')
    assert.doesNotMatch(res.note, /匹配到|没有这个块|\d/)
  }
})

test('S4-1 guest 通配前缀 %%%% 不报块数、不报「匹配到」，只回一句中性文案', () => {
  const res = readBlock(gBase, '%%%%')
  assert.equal(res.ok, false)
  assert.equal(res.text, '')
  assert.match(res.note, /^(这块不在心海里（或已撤回）。|块号不够具体，请给更长的编号。)$/)
  assert.doesNotMatch(res.note, /匹配到|\d|qqb-g-/)
})

test('S4-1 guest 唯一可见块：撞号集里只一个可见时仍解析成功；回放不报条数 / 条数 / 被挡数', () => {
  // 前缀命中 x1（可见）与 x2（全不可见）；guest 侧只按可见块解析 → 唯一 x1
  const uniquePrefix = readBlock(gBase, 'qqb-g-100#x')
  assert.equal(uniquePrefix.ok, true, '不可见候选不应把可见块拖成撞号')
  assert.match(uniquePrefix.text, /群一丙/)
  assert.equal(uniquePrefix.hits, 1)
  assert.equal(uniquePrefix.total, 1)
  assert.doesNotMatch(uniquePrefix.text, /块内已入库 \d+|映射 \d+|看不到|其中 \d+ 条|群二答复甲/)

  // 精确可见块：b1 两条入库（heard + model），guest 只能看到 heard 一条，且不泄露被挡数
  const exact = readBlock(gBase, 'qqb-g-100#b1')
  assert.equal(exact.ok, true)
  assert.match(exact.text, /群一甲/)
  assert.doesNotMatch(exact.text, /群一答复甲/, 'model 条目不展示')
  assert.equal(exact.hits, 1)
  assert.equal(exact.total, 1)
  assert.doesNotMatch(exact.text, /块内已入库 \d+|映射 \d+|看不到|其中 \d+ 条/)
})

test('S4-1 guest 多可见块：>1 时只说「块号不够具体」，不报 N（隐藏块不计入）', () => {
  // qqb-g-100#b 命中 b1、b2（可见）与 b3（全不可见）→ 可见块 2 个
  const res = readBlock(gBase, 'qqb-g-100#b')
  assert.equal(res.ok, false)
  assert.equal(res.text, '')
  assert.equal(res.note, '块号不够具体，请给更长的编号。')
  assert.doesNotMatch(res.note, /\d|匹配到/)
})

test('S4-1 guest 白名单豁免：跨群块按 entryVisible 可见，普通 guest 同前缀仍中性', () => {
  const hidden = readBlock(gBase, 'qqb-g-2')
  assert.equal(hidden.ok, false)
  assert.equal(hidden.note, '这块不在心海里（或已撤回）。')

  const visible = readBlock(wlBase, 'qqb-g-2')
  assert.equal(visible.ok, true, '白名单本人发言的别群块应可见')
  assert.match(visible.text, /群二甲/)
  assert.match(visible.text, /群二乙/)
  assert.equal(visible.hits, 2)
  assert.equal(visible.total, 2)
  assert.doesNotMatch(visible.text, /块内已入库 \d+|映射 \d+|看不到|其中 \d+ 条/)
})

test('S4-1 owner 行为不变：撞号仍报 N、块头仍报条数、查不到仍说没有这个块', () => {
  const ownerBase = {}
  const ambiguous = readBlock(ownerBase, 'qqb-g-100#x')
  assert.equal(ambiguous.ok, false)
  assert.equal(ambiguous.note, '块号 qqb-g-100#x 匹配到 2 个块，请给更长的编号。')

  const bAmbiguous = readBlock(ownerBase, 'qqb-g-100#b')
  assert.equal(bAmbiguous.ok, false)
  assert.match(bAmbiguous.note, /匹配到 3 个块/)

  const exact = readBlock(ownerBase, 'qqb-g-100#b1')
  assert.equal(exact.ok, true)
  assert.match(exact.text, /块内已入库 2 条（映射 2 条）/)
  assert.match(exact.text, /群一甲/)
  assert.match(exact.text, /群一答复甲/)
  assert.equal(exact.hits, 2)
  assert.equal(exact.total, 2)

  const miss = readBlock(ownerBase, 'nope')
  assert.equal(miss.ok, false)
  assert.match(miss.note, /没有这个块（nope）/)
  assert.equal(miss.text, '')
})
