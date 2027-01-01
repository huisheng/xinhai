import '../support/hub-store.mjs'
/**
 * bridge-replay.test.mjs —— P3-19 真机桥形态回放夹具。
 *
 * 现行桥产出：`session-<hex>` 随机后缀 id、agentPreset=`standard`、事件正文走桥接信封；
 * 旧测试的 `qqb-g-` 前缀 + `desktop` 形态抓不到这条链路。这里用匿名化事件骨架（不写真人名 /
 * 群号 / 本机路径）回放真机形态，落库后断言 scene / identity 定稿，并经真实受众门验可见性。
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
import { BudgetTracker } from '../lib/hub/budget.js'
import { DEFAULTS } from '../lib/store/config.js'
import { buildAudience } from '../lib/hub/audience.js'

const TS = 1733452800000
const line = (obj) => JSON.stringify(obj)

/**
 * 真机桥形态骨架：session-hex id、standard 预设、标题由 session/title 晚到。
 * @param {string} id 会话 id（随机 hex 后缀，无 qqb- 前缀）
 * @param {{title?:string, channelMap?:Map<string,string>, sourceScene?:string, envelope?:string}} [opts]
 */
function bridgeParsed(id, { title = '', channelMap, sourceScene, envelope } = {}) {
  const lines = [
    line({ type: 'session', id, createdAt: TS, cwd: 'C:/fish/home', agentPreset: 'standard', data: {} }),
    line({ type: 'session/title', seq: 1, time: TS, data: { title } }),
    line({ type: 'turn/start', seq: 2, time: TS, data: { turn: 1 } }),
    line({
      type: 'user/message', seq: 3, time: TS + 1000,
      data: { source: { kind: 'user', scene: sourceScene }, content: [{ type: 'text', text: envelope ?? '群里在聊星图轨道' }] },
    }),
    line({
      type: 'assistant/message', seq: 4, time: TS + 2000,
      data: { turn: 1, message: { content: [{ type: 'text', text: '模型回的轨道答复' }] } },
    }),
  ]
  return parseSession(lines.join('\n'), { id }, { channelMap })
}

const identityOf = (db, sessionId, role) => db
  .prepare('SELECT identity FROM entries WHERE sessionId = ? AND role = ?')
  .get(sessionId, role)?.identity

const sceneOfDb = (db, sessionId) => db
  .prepare('SELECT scene FROM frames WHERE sessionId = ?')
  .get(sessionId)?.scene

let tmp
before(() => {
  tmp = mkdtempSync(join(tmpdir(), 'xinhai-bridge-replay-'))
})
after(() => {
  rmSync(tmp, { recursive: true, force: true })
})

test('映射判群：standard + session-hex 经 channels 映射定 group，inbound=heard、outbound=model', () => {
  const { db, close } = openDb(join(tmp, 'br-map.db'))
  try {
    const map = new Map([['session-af57c9', 'group']])
    ingestSession(db, bridgeParsed('session-af57c9', { channelMap: map }))

    assert.equal(sceneOfDb(db, 'session-af57c9'), 'group')
    assert.equal(identityOf(db, 'session-af57c9', 'inbound'), 'heard')
    assert.equal(identityOf(db, 'session-af57c9', 'outbound'), 'model')

    const budget = new BudgetTracker(DEFAULTS.budget)
    const guest = buildAudience({ side: 'guest', sessionId: 'session-af57c9', cwd: 'C:/fish/home' })
    const res = runAction(db, 'list', { cwd: 'C:/fish/home', __audience: guest }, budget)
    assert.ok(res.ok)
    assert.match(res.text, /星图轨道/) // heard 原话对同群外人可见
    assert.doesNotMatch(res.text, /模型回的轨道答复/) // model 对外人隐藏
  } finally {
    close()
  }
})

test('标题兜底判群：无映射，standard + 标题含「群聊」定 group，heard 对同群外人可见', () => {
  const { db, close } = openDb(join(tmp, 'br-title.db'))
  try {
    ingestSession(db, bridgeParsed('session-b721aa', { title: '深夜群聊' }))

    assert.equal(sceneOfDb(db, 'session-b721aa'), 'group')
    assert.equal(identityOf(db, 'session-b721aa', 'inbound'), 'heard')

    const budget = new BudgetTracker(DEFAULTS.budget)
    const guest = buildAudience({ side: 'guest', sessionId: 'session-b721aa', cwd: 'C:/fish/home' })
    const res = runAction(db, 'list', { cwd: 'C:/fish/home', __audience: guest }, budget)
    assert.ok(res.ok)
    assert.match(res.text, /星图轨道/)
  } finally {
    close()
  }
})

test('兜底私形态：无映射无标题，standard 判 private，inbound=owner；外人侧看不到该条', () => {
  const { db, close } = openDb(join(tmp, 'br-priv.db'))
  try {
    ingestSession(db, bridgeParsed('session-9f30d2', { title: '' }))

    assert.equal(sceneOfDb(db, 'session-9f30d2'), 'private')
    assert.equal(identityOf(db, 'session-9f30d2', 'inbound'), 'owner')

    const budget = new BudgetTracker(DEFAULTS.budget)
    const guest = buildAudience({ side: 'guest', sessionId: 'session-9f30d2', cwd: 'C:/fish/home' })
    const res = runAction(db, 'list', { cwd: 'C:/fish/home', __audience: guest }, budget)
    // owner 条目不在外人可见矩阵内；库里有条目也不该把原话漏给群外人。
    assert.doesNotMatch(res.text, /星图轨道/)
  } finally {
    close()
  }
})

test('T-151：私聊里引述「群里有人说」不判群；真群抬头只按条记 heard（单人不足升整场）', () => {
  // 散句 / 引述（不是消息开头的桥自带抬头）：不判群、不按群条记身份，整场仍按来源定 private。
  const withEnvelope = bridgeParsed('session-env-x', {
    title: '',
    envelope: '（这是外部群聊，不是私下跟你说话）示例群友甲在群里说：能听到吗',
  })
  assert.equal(withEnvelope.session.scene, 'private')
  assert.equal(withEnvelope.session.groupEnvelopeSeen, 0)
  const quotedEntry = withEnvelope.frames[0].entries.find((e) => e.role === 'inbound')
  assert.equal(quotedEntry.identity, 'owner')
  assert.equal(quotedEntry.channel, '')

  // 真群抬头（桥自带、在消息开头）：那一条按条 heard + 群渠道；只有一位说话人时整场仍看来源（private）。
  const real = bridgeParsed('session-env-z', {
    title: '',
    envelope: '## 这次\n\n## 群里有人跟你说话\n\n_ 示例群友甲在群里说：\n【群聊提醒】群号:123456(群聊)\n能听到吗',
  })
  assert.equal(real.session.scene, 'private')
  assert.equal(real.session.groupEnvelopeSeen, 1)
  const groupEntry = real.frames[0].entries.find((e) => e.role === 'inbound')
  assert.equal(groupEntry.identity, 'heard')
  assert.equal(groupEntry.groupEnvelope, true)
  assert.equal(groupEntry.channel, 'qq-group:123456')

  // 只出现「群聊」这个词（不是信封抬头）不足以判群，仍按私形态走。
  const wordOnly = bridgeParsed('session-env-y', {
    title: '',
    envelope: '今天把群聊记录整理一下，别遗漏',
  })
  assert.equal(wordOnly.session.scene, 'private')
})
