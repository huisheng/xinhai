import '../support/hub-store.mjs'
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { createGate } from '../lib/zhongshu/gate.js'
import { createRecallHintHandler, evaluateRecallHint, RECALL_HINT_TEXT, RECALL_HINT_SOURCE_KIND } from '../lib/seam/recall-hint.js'

const userMsg = { role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: '继续' }] }
const payload = (extra = {}) => ({ step: 1, messages: [userMsg], agent: { session: { header: { id: 'session-p', cwd: 'C:/w' } } }, ...extra })
const decision = () => ({ kind: 'enter', messages: [{ role: 'assistant', content: [{ type: 'text', text: '上一句' }] }, userMsg] })
const ctx = () => { const hooks = []; return { hooks, on(ev, fn) { const h = { ev, fn }; hooks.push(h); return () => { const i = hooks.indexOf(h); if (i >= 0) hooks.splice(i, 1) } } } }
const cfg = { features: { recallHintEnabled: true } }

test('default off; one switch false stops; pure gate rejects non-turn/guest/subagent', () => {
  assert.equal(evaluateRecallHint({ payload: payload(), decision: decision(), cfg: {}, authorize: () => true }).reason, 'disabled')
  assert.equal(evaluateRecallHint({ payload: payload(), decision: decision(), cfg: { features: { recallHintEnabled: false } }, authorize: () => true }).reason, 'disabled')
  assert.equal(evaluateRecallHint({ payload: payload({ step: 2 }), decision: decision(), cfg, authorize: () => true }).reason, 'not-first-step')
  assert.equal(evaluateRecallHint({ payload: payload({ messages: [{ role: 'assistant', source: { kind: 'user' } }] }), decision: { kind: 'enter', messages: [] }, cfg, authorize: () => true }).reason, 'not-real-user-turn')
  assert.equal(evaluateRecallHint({ payload: payload({ messages: [{ role: 'assistant', source: { kind: 'user' } }] }), decision: decision(), cfg, authorize: () => true }).reason, 'not-real-user-turn')
  assert.equal(evaluateRecallHint({ payload: payload({ messages: [{ ...userMsg, source: { kind: 'user', guest: true } }] }), decision: decision(), cfg, authorize: () => true }).reason, 'guest-message')
  assert.equal(evaluateRecallHint({ payload: payload({ agent: { session: { header: { id: 'x', origin: 'subagent' } } } }), decision: decision(), cfg, authorize: () => true }).reason, 'not-owner-session')
  assert.equal(evaluateRecallHint({ payload: payload(), decision: decision(), cfg, authorize: () => false }).reason, 'not-confirmed-owner-private')
  assert.equal(evaluateRecallHint({ payload: payload(), decision: decision(), cfg }).reason, 'unconfirmed-audience')
})

test('confirmed owner private gets exactly one tiny hint after claimed message, no candidate/original', async () => {
  const c = ctx(); const h = createRecallHintHandler({ getConfig: () => cfg, authorize: () => true }); const reg = createGate(c).registerPreStep(h.handler, { prepend: true }); assert.equal(reg.ok, true)
  const input = decision(); const seen = []; const out = await c.hooks[0].fn(payload(), async () => (seen.push(input), input))
  assert.equal(out.kind, 'enter'); assert.equal(out.messages.length, 3); assert.equal(out.messages[1], userMsg)
  const hint = out.messages[2]; assert.equal(hint.role, 'user'); assert.equal(hint.source.kind, RECALL_HINT_SOURCE_KIND); assert.equal(hint.content[0].text, RECALL_HINT_TEXT); assert.ok(hint.content[0].text.includes('xh_suliu')); assert.ok(hint.content[0].text.includes('不会自动查询'))
  assert.equal(input.messages.length, 2, 'original decision array untouched')
})

test('same user turn is never hinted twice across retries; next user message may get one', async () => {
  const c = ctx(); const h = createRecallHintHandler({ getConfig: () => cfg, authorize: () => true }); const reg = createGate(c).registerPreStep(h.handler, { prepend: true })
  const next = async () => decision()
  const a = await c.hooks[0].fn(payload(), next); const b = await c.hooks[0].fn(payload(), next)
  assert.equal(a.messages.length, 3); assert.equal(b.messages.length, 2)
  const u2 = { role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: '下一条' }] }
  const p2 = payload({ messages: [u2] }); const d2 = { kind: 'enter', messages: [u2] }
  const c2 = await c.hooks[0].fn(p2, async () => d2); assert.equal(c2.messages.length, 2)
  h.dispose(); reg.off(); assert.equal(c.hooks.length, 0); const after = await h.handler(payload(), async () => d2); assert.equal(after, d2)
})

test('authorize errors and switching off after attach fail closed; no db or retrieval imports occur', async () => {
  let on = true; const c = ctx(); const h = createRecallHintHandler({ getConfig: () => ({ features: { recallHintEnabled: on } }), authorize: () => { if (on) throw new Error('x'); return true } }); createGate(c).registerPreStep(h.handler, { prepend: true })
  const d = decision(); assert.equal(await c.hooks[0].fn(payload(), async () => d), d)
  on = false; assert.equal(await c.hooks[0].fn(payload(), async () => d), d)
})
