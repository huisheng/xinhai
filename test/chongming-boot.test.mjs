import { test } from 'node:test'
import assert from 'node:assert/strict'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { apply } from '../lib/zhongshu/index.js'
import { openDb } from '../lib/store/raw/db/db.js'

function mockCtx() {
  const registered = []; const hooks = []; const logs = { info: [], warn: [] }
  return {
    logger: { warn: (m) => logs.warn.push(String(m)), info: (m) => logs.info.push(String(m)), error: () => {} },
    tools: { register(def) { registered.push(def); return () => { const i = registered.indexOf(def); if (i >= 0) registered.splice(i, 1) } } },
    on(ev, handler, opts) { const h = { ev, handler, opts, off: false }; hooks.push(h); return () => { h.off = true } },
    _registered: registered, _hooks: hooks, _logs: logs,
  }
}
async function waitFor(fn, timeout = 4000) { const started = Date.now(); while (Date.now() - started < timeout) { if (fn()) return true; await new Promise((r) => setTimeout(r, 10)) } return !!fn() }
function seed(path, sid, cwd, { scene, channel, identity }) {
  const { db, close } = openDb(path)
  try {
    db.prepare('INSERT INTO ingest_batches (batchId,status) VALUES (?,?)').run(`b-${sid}`, 'committed')
    db.prepare('INSERT INTO frames (frameId,sessionId,cwd,date,scene,channel,batchId,messageCount) VALUES (?,?,?,?,?,?,?,?)').run(`f-${sid}`, sid, cwd, '2026-12-30', scene, channel, `b-${sid}`, 1)
    db.prepare('INSERT INTO entries (entryId,frameId,sessionId,role,identity,text,tombstone) VALUES (?,?,?,?,?,?,?)').run(`e-${sid}`, `f-${sid}`, sid, 'inbound', identity, '在吗', 0)
  } finally { close() }
}

test('boot: feature off by default attaches no hook; explicit enable injects only owner-private top-level and writes its own state', async () => {
  const root = mkdtempSync(join(tmpdir(), 'xinhai-chongming-boot-'))
  const prevHome = process.env.DSH_HOME
  process.env.DSH_HOME = join(root, 'dsh-home'); mkdirSync(process.env.DSH_HOME, { recursive: true })
  try {
    // 默认关：不挂钩子、不写重明状态
    const offRoot = join(root, 'off'); const offCtx = mockCtx()
    const offApp = apply(offCtx, { dataDir: join(offRoot, 'data'), fishRoot: join(offRoot, 'fish'), features: { collectEnabled: false }, timeZone: 'Asia/Shanghai' })
    try {
      assert.equal(await waitFor(() => offCtx._logs.info.some((l) => l.includes('已挂载（帧库'))), true)
      await new Promise((r) => setTimeout(r, 150))
      assert.equal(offCtx._hooks.some((h) => h.ev === 'agent/pre-step'), false, 'default off attaches no pre-step')
      assert.equal(offCtx._logs.info.some((l) => l.includes('重明：已挂载')), false)
      assert.equal(existsSync(join(offRoot, 'data', 'chongming-state.json')), false)
    } finally { offApp.close() }

    // 显式开：主人私聊顶层会注入；群世界不投、不写状态。
    const onRoot = join(root, 'on'); const dataDir = join(onRoot, 'data'); const fishRoot = join(onRoot, 'fish')
    const roomDir = join(onRoot, 'room')
    mkdirSync(roomDir, { recursive: true })
    const cwd = roomDir.replace(/\\/g, '/').toLowerCase()
    const dbPath = join(dataDir, 'frames.db')
    const sidOwner = 'session-cm-owner'; const sidGroup = 'session-cm-group'
    seed(dbPath, sidOwner, cwd, { scene: 'private', channel: 'qq-private:42', identity: 'owner' })
    seed(dbPath, sidGroup, cwd, { scene: 'group', channel: 'qq-group:99', identity: 'heard' })
    const ctx = mockCtx()
    const app = apply(ctx, {
      dataDir, fishRoot, timeZone: 'Asia/Shanghai',
      features: { chongmingEnabled: true, collectEnabled: false },
      chongming: { festivalEnabled: false },
      rooms: [{ name: '测试屋', cwd: roomDir }],
      seam: { enabled: false },
    })
    try {
      assert.equal(await waitFor(() => ctx._hooks.some((h) => h.ev === 'agent/pre-step')), true, 'enabled attaches hook after async import')
      const pre = ctx._hooks.filter((h) => h.ev === 'agent/pre-step')
      assert.equal(pre.length, 1); assert.deepEqual(pre[0].opts, { prepend: true })
      assert.equal(ctx._logs.info.some((l) => l.includes('重明：已挂载（日期时间行、天气、节日节气、观隙日记断档提醒、花园未读')), true)
      const user = { role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: '在吗' }] }
      const makePayload = (sid, cwdNow = roomDir) => ({ step: 1, messages: [user], agent: { session: { header: { id: sid, cwd: cwdNow } } } })
      const makeDecision = () => ({ kind: 'enter', messages: [{ role: 'assistant', source: { kind: 'model' }, content: [{ type: 'text', text: '上一句' }] }, user] })
      const out = await pre[0].handler(makePayload(sidOwner), async () => makeDecision())
      assert.equal(out.messages.length, 3); assert.equal(out.messages[1], user)
      assert.equal(out.messages[2].role, 'user'); assert.equal(out.messages[2].source.kind, 'plugin:xh-chongming'); assert.equal(out.messages[2].source.form, 'date-time')
      assert.match(out.messages[2].content[0].text, /^(?:\d{4}-)?\d{2}-\d{2} 周[一二三四五六日] \d{2}:\d{2}$/)
      const stateFile = join(dataDir, 'chongming-state.json')
      assert.equal(existsSync(stateFile), true)
      const firstState = JSON.parse(readFileSync(stateFile, 'utf8'))
      assert.equal(firstState.version, 2); assert.deepEqual(Object.keys(firstState.dateLine), ['room:测试屋']); assert.match(firstState.dateLine['room:测试屋'], /^\d{4}-\d{2}-\d{2}$/); assert.deepEqual(firstState.diaryGap, {})
      assert.equal(existsSync(join(dataDir, 'seam-state.json')), false)
      const again = await pre[0].handler(makePayload(sidOwner), async () => makeDecision())
      assert.equal(again.messages.length, 2, 'same room same local day only one line')
      const beforeGroup = readFileSync(stateFile, 'utf8')
      const groupDecision = makeDecision()
      const groupOut = await pre[0].handler(makePayload(sidGroup), async () => groupDecision)
      assert.equal(groupOut, groupDecision, 'group world does not inject'); assert.equal(readFileSync(stateFile, 'utf8'), beforeGroup, 'rejected group leaves state untouched')
      // 子体/旁路不在顶层：仍不注入
      const subHeader = { id: sidOwner, cwd: roomDir, origin: 'subagent' }
      const subPayload = { step: 1, messages: [user], agent: { session: { header: subHeader } } }
      const subDecision = makeDecision(); const subOut = await pre[0].handler(subPayload, async () => subDecision)
      assert.equal(subOut, subDecision); assert.equal(readFileSync(stateFile, 'utf8'), beforeGroup)
    } finally { app.close() }
  } finally {
    if (prevHome === undefined) delete process.env.DSH_HOME; else process.env.DSH_HOME = prevHome
    rmSync(root, { recursive: true, force: true })
  }
})
