import '../support/hub-store.mjs'
/**
 * t35-mixed-audience.test.mjs —— T-35 混合会话归属：外人侧按「条目有没有群证据」给，
 * 不再按整间会话的 scene 一刀切（避开观隙那种一间一个世界判定的缺陷）。
 *
 * 三件事：
 *   1) 书房混合场（场次仍 private）：群友只看到那几条 heard（群信封条），主人的 plain 条看不到；
 *   2) 正方向：private 会话里夹的真群信封条，对群友可见；
 *   3) 兜底：老数据没有逐条 tag 的纯群房，仍按 f.scene='group' 整间放行。
 */

import { test, before, after } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { openDb } from '../lib/store/raw/db/db.js'
import { parseSession } from '../lib/store/hinge/process/parse.js'
import { ingestSession } from '../lib/store/hinge/index.js'
import { unwrapBridge } from '../lib/store/hinge/process/text.js'
import { buildAudience } from '../lib/hub/audience.js'
import { runAction } from '../lib/hub/actions.js'
import { BudgetTracker } from '../lib/hub/budget.js'
import { DEFAULTS } from '../lib/store/config.js'

const TS = 1766100000000
const line = (obj) => JSON.stringify(obj)
const budget = () => new BudgetTracker(DEFAULTS.budget)

let tmp
before(() => { tmp = mkdtempSync(join(tmpdir(), 'xinhai-t35-')) })
after(() => { rmSync(tmp, { recursive: true, force: true }) })

function buildSession({ id, title = '', cwd = 'C:/fish/home', texts = [] }) {
  const out = [
    line({ type: 'session', id, createdAt: TS, cwd, agentPreset: 'standard', data: {} }),
    line({ type: 'session/title', seq: 1, time: TS, data: { title } }),
  ]
  let seq = 2
  texts.forEach((t, i) => {
    out.push(line({ type: 'turn/start', seq: seq++, time: TS + i * 10000, data: { turn: i + 1 } }))
    out.push(line({
      type: 'user/message', seq: seq++, time: TS + i * 10000 + 1000,
      data: { source: { kind: 'user' }, content: [{ type: 'text', text: t }] },
    }))
    out.push(line({
      type: 'assistant/message', seq: seq++, time: TS + i * 10000 + 2000,
      data: { turn: i + 1, message: { content: [{ type: 'text', text: '在。' }] } },
    }))
  })
  return out.join('\n')
}

const parse = (opts) => parseSession(buildSession(opts), { id: opts.id })
const GUEST_SID = 'session-t35-study'

test('T-35 混合会话：场次仍 private，但主人的私聊条对群友不可见、群信封条可见', () => {
  const h = openDb(join(tmp, 'study.db'))
  try {
    const parsed = parse({
      id: GUEST_SID,
      title: '跟示例主人说话',
      texts: [
        '## 这次\n\n## 他跟你说话了\n\n会话:private:1000000001\n在吗',
        '## 群里有人跟你说话\n\n_ 示例群友在群里说：\n【群聊提醒】群号:1000000002(群聊)\n晚上好',
        '## 群里有人跟你说话\n\n_ 示例群友在群里说：\n【群聊提醒】群号:1000000002(群聊)\n在忙吗',
        '## 群里有人跟你说话\n\n_ 示例群友乙在群里说：\n【群聊提醒】群号:1000000002(群聊)\n嗨',
        '主人私房话：抢答也比不答要好',
      ],
    })
    assert.equal(parsed.session.scene, 'private', '会话场次只由来源定：多位群说话人不升 group（声声 cccc 口径）')
    assert.equal(parsed.session.channel, 'qq-private:1000000001')
    ingestSession(h.db, parsed, {}, { unwrapBridge: (t) => unwrapBridge(t) })

    const guest = buildAudience({ side: 'guest', sessionId: GUEST_SID, cwd: 'C:/fish/home' })
    const listed = runAction(h.db, 'list', { cwd: 'C:/fish/home', session: GUEST_SID, limit: 50, __audience: guest }, budget())
    assert.ok(listed.ok, listed.note)
    assert.match(listed.text, /晚上好/, '群条要看得见')
    assert.match(listed.text, /在忙吗/)
    assert.match(listed.text, /嗨/)
    assert.doesNotMatch(listed.text, /抢答也比不答要好/, '同一间里主人自己的话不给群友')
    assert.doesNotMatch(listed.text, /在吗/, '那一条是私聊信封，不是群信封')

    const owned = runAction(h.db, 'list', { cwd: 'C:/fish/home', session: GUEST_SID, limit: 50, allWorkspaces: true }, budget())
    assert.match(owned.text, /抢答也比不答要好/, '主人侧照旧全给')
  } finally {
    h.close()
  }
})

test('T-35 正方向：private 会话里夹的真群信封条，群友也能看见', () => {
  const h = openDb(join(tmp, 'mixed-private.db'))
  try {
    const parsed = parse({
      id: 'session-t35-private',
      title: '',
      texts: [
        '咱们今晚吃什么',
        '## 群里有人跟你说话\n\n_ 示例群友甲在群里说：\n【群聊提醒】群号:1000000002(群聊)\n群里的回声你听见没',
      ],
    })
    assert.equal(parsed.session.scene, 'private', '会话场次只由来源定（private）')
    ingestSession(h.db, parsed, {}, { unwrapBridge: (t) => unwrapBridge(t) })

    const guest = buildAudience({ side: 'guest', sessionId: 'session-t35-private', cwd: 'C:/fish/home' })
    const listed = runAction(h.db, 'list', { cwd: 'C:/fish/home', session: 'session-t35-private', limit: 50, __audience: guest }, budget())
    assert.ok(listed.ok, listed.note)
    assert.match(listed.text, /群里的回声你听见没/, '条级群证据够，就不该被整间 scene 拦掉')
    assert.doesNotMatch(listed.text, /今晚吃什么/, '主人的私聊条仍然不给')
  } finally {
    h.close()
  }
})

test('T-35 兜底：没有逐条 tag 的老纯群房，仍整间按 scene 放行', () => {
  const h = openDb(join(tmp, 'legacy.db'))
  try {
    const parsed = parse({
      id: 'session-t35-legacy',
      title: '旧群房',
      texts: ['今晚吃什么'],
    })
    for (const f of parsed.frames) {
      f.scene = 'group'
      for (const e of f.entries) if (e.role === 'inbound') e.identity = 'heard'
    }
    ingestSession(h.db, parsed)
    const tags = h.db.prepare("SELECT tags FROM entries WHERE sessionId = 'session-t35-legacy' AND role = 'inbound'").all()
    assert.ok(tags.every((r) => !String(r.tags ?? '').includes('groupEnvelope')), '老数据确实没有群信封 tag（只有 attribution 风险注）')

    const guest = buildAudience({ side: 'guest', sessionId: 'session-t35-legacy', cwd: 'C:/fish/home' })
    const listed = runAction(h.db, 'list', { cwd: 'C:/fish/home', session: 'session-t35-legacy', limit: 20, __audience: guest }, budget())
    assert.ok(listed.ok, listed.note)
    assert.match(listed.text, /今晚吃什么/, '没有条级证据时整间兜底放行')
  } finally {
    h.close()
  }
})
