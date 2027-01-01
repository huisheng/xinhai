import '../support/hub-store.mjs'
/**
 * thinking-read.test.mjs —— 普通 read/state 永不回捞冷存思考原文的行为契约：
 * 无论是否带 thinking:true 都只回正文与字数提示；缺副本 / 找不到条目中性回退不报错；
 * 外人侧取不到；不再消耗思考预算；jsonl 同会话其他思考不经普通 read 带出。
 */

import { test, before, after } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { openDb } from '../lib/store/raw/db/db.js'
import { parseSession } from '../lib/store/hinge/process/parse.js'
import { writeThinkingCold } from '../lib/store/hinge/process/thinking.js'
import { ingestSession } from '../lib/store/hinge/index.js'
import { runAction } from '../lib/hub/actions.js'
import { BudgetTracker } from '../lib/hub/budget.js'
import { DEFAULTS, ALL_FEATURES_ON } from '../lib/store/config.js'

let tmp
before(() => { tmp = mkdtempSync(join(tmpdir(), 'xinhai-thinkread-')) })
after(() => { rmSync(tmp, { recursive: true, force: true }) })

const TS = 1733452800000
const line = (obj) => JSON.stringify(obj)
const SID = 'session-tr'

function buildSession(id) {
  const text = [
    line({ type: 'session', id, createdAt: TS, cwd: 'C:/x', agentPreset: 'desktop', data: {} }),
    line({ type: 'turn/start', seq: 1, time: TS, data: { turn: 1 } }),
    line({
      type: 'user/message', seq: 2, time: TS + 1000,
      data: { source: { kind: 'user' }, content: [{ type: 'text', text: '帮我看下环带怎么分' }] },
    }),
    line({
      type: 'assistant/message', seq: 3, time: TS + 2000,
      data: { turn: 1, message: { content: [
        { type: 'reasoning', text: '第一段思考：环带分内圈外圈，先确认口径' },
        { type: 'text', text: '好的，环带分内外两层。' },
      ] } },
    }),
    line({
      type: 'assistant/message', seq: 5, time: TS + 3000,
      data: { turn: 1, message: { content: [
        { type: 'reasoning', text: '第二段独立思考词甲乙丙丁戊' },
        { type: 'text', text: '补充一句说明。' },
      ] } },
    }),
  ].join('\n')
  return parseSession(text, { id })
}

async function seed(db, coldDir, id = SID) {
  const parsed = buildSession(id)
  const ref = await writeThinkingCold(coldDir, id, parsed)
  ingestSession(db, parsed, { thinkingRef: ref })
  return ref
}

const features = () => ALL_FEATURES_ON

test('普通 read 带 thinking 参数也不回原文，只出正文', async () => {
  const coldDir = join(tmp, 'cold-off')
  const { db, close } = openDb(join(tmp, 'off.db'))
  try {
    await seed(db, coldDir)
    const entryId = `${SID}:3`
    const budget = new BudgetTracker(DEFAULTS.budget)
    const res = runAction(db, 'read', { entry: entryId, thinking: true }, budget, {
      features: features(), paths: { cold: coldDir },
    })
    assert.ok(res.ok)
    assert.doesNotMatch(res.text, /第一段思考/)
    assert.doesNotMatch(res.text, /当时的思考过程/)
    assert.match(res.text, /环带分内外两层/)
  } finally {
    close()
  }
})

test('read 带 thinking:true：日常 read 不回捞冷存思考原文', async () => {
  const coldDir = join(tmp, 'cold-on')
  const { db, close } = openDb(join(tmp, 'on.db'))
  try {
    await seed(db, coldDir)
    const entryId = `${SID}:3`
    const budget = new BudgetTracker(DEFAULTS.budget)
    const res = runAction(db, 'read', { entry: entryId, thinking: true }, budget, {
      features: features(), paths: { cold: coldDir },
    })
    assert.ok(res.ok)
    assert.doesNotMatch(res.text, /【思考原文】|第一段思考|当时的思考过程/)
    assert.match(res.text, /日常回看不再展示冷存思考原文/)
  } finally {
    close()
  }
})

test('read 不带 thinking 参数：也只挂不回捞提示，不回原文', async () => {
  const coldDir = join(tmp, 'cold-plain')
  const { db, close } = openDb(join(tmp, 'plain.db'))
  try {
    await seed(db, coldDir)
    const entryId = `${SID}:3`
    const budget = new BudgetTracker(DEFAULTS.budget)
    const res = runAction(db, 'read', { entry: entryId }, budget, {
      features: features(), paths: { cold: coldDir },
    })
    assert.ok(res.ok)
    assert.match(res.text, /思考块：\d+ 字/)
    assert.doesNotMatch(res.text, /thinking:true/)
    assert.doesNotMatch(res.text, /第一段思考/)
    assert.doesNotMatch(res.text, /当时的思考过程/)
  } finally {
    close()
  }
})

test('冷存缺失：仍只回中性不回捞提示，不抛栈', async () => {
  const coldDir = join(tmp, 'cold-missing')
  const { db, close } = openDb(join(tmp, 'missing.db'))
  try {
    await seed(db, coldDir)
    // 删掉整份冷存副本。
    rmSync(coldDir, { recursive: true, force: true })
    const entryId = `${SID}:3`
    const budget = new BudgetTracker(DEFAULTS.budget)
    const res = runAction(db, 'read', { entry: entryId, thinking: true }, budget, {
      features: features(), paths: { cold: coldDir },
    })
    assert.ok(res.ok)
    assert.match(res.text, /日常回看不再展示冷存思考原文/)
    assert.doesNotMatch(res.text, /当时的思考过程/)
  } finally {
    close()
  }
})

test('外人侧：受众门拦住，取不到思考原文', async () => {
  const coldDir = join(tmp, 'cold-guest')
  const { db, close } = openDb(join(tmp, 'guest.db'))
  try {
    await seed(db, coldDir)
    const entryId = `${SID}:3`
    const budget = new BudgetTracker(DEFAULTS.budget)
    const res = runAction(db, 'read', {
      entry: entryId, thinking: true, cwd: 'C:/x',
      __audience: { side: 'guest', sessionId: SID, scene: 'group', cwd: 'C:/x' },
    }, budget, { features: features(), paths: { cold: coldDir } })
    assert.equal(res.ok, false)
    assert.doesNotMatch(res.text, /第一段思考/)
  } finally {
    close()
  }
})

test('thinking 参数与独立额度不再回捞或消耗思考预算', async () => {
  const coldDir = join(tmp, 'cold-cut')
  const { db, close } = openDb(join(tmp, 'cut.db'))
  try {
    await seed(db, coldDir)
    const entryId = `${SID}:3`
    const budget = new BudgetTracker(DEFAULTS.budget)
    const res = runAction(db, 'read', { entry: entryId, thinking: true }, budget, {
      features: features(), paths: { cold: coldDir },
    })
    assert.ok(res.ok)
    assert.match(res.text, /日常回看不再展示冷存思考原文/)
    assert.doesNotMatch(res.text, /先确认口径/)
    assert.doesNotMatch(res.text, /当时的思考过程/)
    assert.equal(budget.thinkingUsed, undefined, '空壳 thinking 分账已移除')
    assert.equal(budget.chargeThinking, undefined)
  } finally {
    close()
  }
})

test('jsonl 同会话其他思考也不经日常 read 带出', async () => {
  const coldDir = join(tmp, 'cold-locate')
  const { db, close } = openDb(join(tmp, 'locate.db'))
  try {
    await seed(db, coldDir)
    const entryId = `${SID}:3`
    const budget = new BudgetTracker(DEFAULTS.budget)
    const res = runAction(db, 'read', { entry: entryId, thinking: true }, budget, {
      features: features(), paths: { cold: coldDir },
    })
    assert.ok(res.ok)
    assert.doesNotMatch(res.text, /第一段思考/)
    assert.doesNotMatch(res.text, /第二段独立思考/)
  } finally {
    close()
  }
})

test('state：只给字数与不回捞提示，不摊开原文', async () => {
  const coldDir = join(tmp, 'cold-state')
  const { db, close } = openDb(join(tmp, 'state.db'))
  try {
    await seed(db, coldDir)
    const entryId = `${SID}:3`
    const on = new BudgetTracker(DEFAULTS.budget)
    const resOn = runAction(db, 'state', { entry: entryId }, on, {
      features: features(), paths: { cold: coldDir },
    })
    assert.match(resOn.text, /思考: \d+ 字/)
    assert.doesNotMatch(resOn.text, /thinking:true/)
    assert.match(resOn.text, /日常回看不再回捞冷存原文/)
    assert.doesNotMatch(resOn.text, /第一段思考/)

    const off = new BudgetTracker(DEFAULTS.budget)
    const resOff = runAction(db, 'state', { entry: entryId }, off, {
      features: features(), paths: { cold: coldDir },
    })
    assert.doesNotMatch(resOff.text, /thinking:true/)
  } finally {
    close()
  }
})
