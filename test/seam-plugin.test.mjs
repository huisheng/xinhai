import '../support/hub-store.mjs'
/**
 * seam-plugin.test.mjs —— 观隙与心海核心的集成：探针装载 / 工具注册顺序 / 设置层生效 /
 * 真机形态的 pre-step 断档提醒 / 停机摘除 / 换线演练（注入 adapter）。
 * 全程临时数据目录与临时 DSH_HOME；不碰 live 库与配置。
 */

import { test, before, after, beforeEach } from 'node:test'
import { createGate } from '../lib/zhongshu/gate.js'
import assert from 'node:assert/strict'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createRequire } from 'node:module'
import { fileURLToPath } from 'node:url'
import { apply } from '../lib/zhongshu/index.js'
import { ALL_FEATURES_ON, FEATURES_ALL_OFF } from '../lib/store/config.js'

const HAS_SEAM = existsSync(fileURLToPath(new URL('../lib/seam/index.js', import.meta.url)))
const skip = HAS_SEAM ? false : '附属模块 lib/seam 未安装（卸载演练态）'
const entry = HAS_SEAM ? await import('../lib/seam/index.js') : null
const require = createRequire(import.meta.url)
// 观隙 brief 对同年日期显示 MM-DD、跨年保留完整日期（与 briefDateText 同口径）。
const briefDate = (ymd) => (ymd.slice(0, 4) === String(new Date().getFullYear()) ? `${Number(ymd.slice(5, 7))}-${Number(ymd.slice(8, 10))}` : ymd)

let root
let prevDshHome
before(() => {
  root = mkdtempSync(join(tmpdir(), 'xinhai-seam-plugin-'))
  prevDshHome = process.env.DSH_HOME
  process.env.DSH_HOME = join(root, 'env-dsh')
  mkdirSync(process.env.DSH_HOME, { recursive: true })
})
beforeEach(() => {
  // 每个用例的 patch 配置独立；否则上一例迁入 settings 的 features 会串到下一例。
  for (const suffix of ['', '.bak', '.patch-migrate.bak']) rmSync(`${settingsFile()}${suffix}`, { force: true })
})
after(() => {
  rmSync(root, { recursive: true, force: true })
  if (prevDshHome === undefined) delete process.env.DSH_HOME
  else process.env.DSH_HOME = prevDshHome
})

const pad = (n) => String(n).padStart(2, '0')
const fmt = (d) => `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`
const todayLocal = () => fmt(new Date())
const daysAgoLocal = (n) => {
  const now = new Date()
  return fmt(new Date(now.getFullYear(), now.getMonth(), now.getDate() - n))
}
const toKey = (p) => p.replace(/\\/g, '/').toLowerCase()

function settingsFile() {
  return join(process.env.DSH_HOME, 'state', 'dsh-fish-xinhai', 'settings.json')
}

function mockCtx() {
  const registered = []
  const hooks = []
  const logs = { info: [], warn: [] }
  const ctx = {
    logger: {
      warn: (m) => logs.warn.push(String(m)),
      info: (m) => logs.info.push(String(m)),
      error: () => {},
    },
    tools: {
      register(def) {
        registered.push(def)
        return () => {
          const i = registered.indexOf(def)
          if (i >= 0) registered.splice(i, 1)
        }
      },
    },
    on(ev, handler, opts) {
      const item = { ev, handler, opts, off: false }
      hooks.push(item)
      return () => { item.off = true }
    },
    _registered: registered,
    _hooks: hooks,
    _logs: logs,
  }
  return ctx
}

async function waitFor(fn, timeout = 3000) {
  const started = Date.now()
  while (Date.now() - started < timeout) {
    if (fn()) return true
    await new Promise((resolve) => setTimeout(resolve, 10))
  }
  return !!fn()
}

test('未配置 seam：核心探针装入但未启用，不注册 xh_seam、不挂提醒，diag 一行', { skip }, async () => {
  const ctx = mockCtx()
  const app = apply(ctx, {
    dataDir: join(root, 't1', 'data'),
    fishRoot: join(root, 't1', 'fish'),
    features: FEATURES_ALL_OFF,
  })
  assert.equal(await waitFor(() => ctx._logs.info.some((l) => l.includes('附属模块：'))), true, '应有附属模块日志')
  assert.equal(ctx._registered.some((d) => d.name === 'xh_seam'), false)
  assert.equal(ctx._hooks.some((h) => h.ev === 'agent/pre-step'), false)
  assert.equal(ctx._logs.info.some((l) => l.includes('附属模块：已安装（未启用）')), true)
  app.close()
})

test('seam.enabled：注册 xh_seam（xh_suliu 仍第 0 个）、挂 agent/pre-step、装完日志、停机摘除', { skip }, async () => {
  const roomDir = join(root, 't2', '房间')
  const diaryDir = join(root, 't2', '日记')
  mkdirSync(roomDir, { recursive: true })
  mkdirSync(diaryDir, { recursive: true })
  writeFileSync(join(roomDir, '示例手写本.md'), '# 示例手写本\n', 'utf8')
  const ctx = mockCtx()
  const app = apply(ctx, {
    dataDir: join(root, 't2', 'data'),
    fishRoot: join(root, 't2', 'fish'),
    features: ALL_FEATURES_ON,
    rooms: [{ name: '测试屋', cwd: roomDir, ledger: diaryDir, form: 'daily-files', books: ['示例手写本.md'] }],
    seam: { enabled: true, thresholdDays: 1 },
  })
  try {
    assert.equal(ctx._registered[0]?.name, 'xh_suliu', '同步注册时 xh_suliu 仍第 0 个（异步装入的 xh_seam 排在后面）')
    assert.equal(ctx._registered.some((d) => d.name === 'xh_seam'), false)
    assert.equal(await waitFor(() => ctx._registered.some((d) => d.name === 'xh_seam')), true)
    const seamIdx = ctx._registered.findIndex((d) => d.name === 'xh_seam')
    assert.ok(seamIdx >= 0)
    assert.equal(ctx._registered.some((d) => d.name === 'xh_suliu'), true)
    // 观隙自己不再挂 pre-step；提醒改由重明统一投递（重明默认关，此时不应有钩子）
    assert.equal(ctx._hooks.some((h) => h.ev === 'agent/pre-step'), false)
    assert.equal(ctx._logs.info.some((l) => l.includes('附属模块：已安装（xh_seam；断档提醒由重明投递）')), true)
    assert.equal(ctx._logs.warn.some((l) => l.includes('未找到顶层 rooms')), false, '新配置（顶层 rooms）不该报旧段回退')

    // 补一帧私聊会话，走通群私门后测四动作
    const sid = 'session-dddddddd-dddd-dddd-dddd-dddddddddddd'
    const { DatabaseSync } = require('node:sqlite')
    const db = new DatabaseSync(join(root, 't2', 'data', 'frames.db'))
    db.exec('PRAGMA busy_timeout = 5000')
    db.prepare(
      'INSERT INTO frames (frameId, sessionId, cwd, date, scene, channel, messageCount) VALUES (?, ?, ?, ?, ?, ?, ?)',
    ).run('f-t2', sid, toKey(roomDir), todayLocal(), 'private', 'qq-private:1', 1)
    db.exec("INSERT INTO ingest_batches (batchId,status) VALUES ('b-t2','committed')")
    db.prepare('INSERT INTO entries (entryId,frameId,sessionId,role,identity,text,tombstone) VALUES (?,?,?,?,?,?,?)').run('e-t2','f-t2',sid,'inbound','owner','在吗',0)
    db.prepare('UPDATE frames SET batchId=? WHERE frameId=?').run('b-t2','f-t2')
    db.close()
    const exec = { agent: { session: { header: { id: sid, cwd: roomDir, identity: 'owner' } } } }

    const def = ctx._registered[seamIdx]
    assert.deepEqual(await def.execute({ action: 'books' }, null), { ok: false, error: '取不到当前目录' })
    const listed = await def.execute({ action: 'books' }, exec)
    assert.equal(listed.ok, true)
    assert.equal(listed.action, 'books')
    assert.equal(listed.room, '测试屋')
    assert.deepEqual(
      listed.items.map((item) => ({ name: item.name, present: item.present, source: item.source })),
      [{ name: '示例手写本.md', present: true, source: 'books' }],
      'books 列白名单里的手写本',
    )
    const read = await def.execute({ action: 'books read', name: '示例手写本' }, exec)
    assert.equal(read.ok, true)
    assert.equal(read.action, 'books read')
    assert.equal(read.source, 'books')
    assert.equal(read.text, '# 示例手写本\n')
    const missing = await def.execute({ action: 'books read', name: '没有这本' }, exec)
    assert.deepEqual(missing, { ok: false, error: '没有这一篇', note: '最近三篇：《示例手写本》' })
    const gaps = await def.execute({ action: 'gaps' }, exec)
    assert.equal(gaps.ok, true)
    assert.equal(gaps.action, 'gaps')
    assert.equal(gaps.room, '测试屋')
    assert.deepEqual(gaps.items.map((i) => i.date), [], '账本没落笔 + 会话只在今天 → 水位线口径下无缺口')
    const brief = await def.execute({ action: 'brief' }, exec)
    assert.equal(brief.ok, true)
    assert.equal(brief.note, '这边没记录', '账本没落笔时 brief 回这边没记录（不拿白名单硬凑）')
    assert.deepEqual(await def.execute({ action: 'search', query: '手写本' }, exec), { ok: false, error: '没有这个动作' })
  } finally {
    app.close()
  }
  assert.equal(ctx._registered.some((d) => d.name === 'xh_seam'), false, '停机后摘掉 xh_seam')
  assert.equal(ctx._registered.some((d) => d.name === 'xh_suliu'), false, '停机后摘掉 xh_suliu')
  assert.equal(ctx._hooks.some((h) => h.ev === 'agent/pre-step'), false, '观隙没有自己的 pre-step 钩子')
})

test('旧配置自动迁移：settings.json 里只有 seam.rooms → 备份 .bak、搬顶层、删旧段、留迁移日志；工具按顶层屋工作', { skip }, async () => {
  const roomDir = join(root, 't3', '房间')
  mkdirSync(roomDir, { recursive: true })
  writeFileSync(join(roomDir, '2026-12-20.md'), '# 20\n', 'utf8')
  const file = settingsFile()
  mkdirSync(join(file, '..'), { recursive: true })
  const original = JSON.stringify({
    seam: {
      enabled: true,
      thresholdDays: 1,
      rooms: [{ name: '测试屋', cwd: roomDir, ledger: roomDir, form: 'daily-files' }],
    },
  })
  writeFileSync(file, original, 'utf8')
  try {
    const ctx = mockCtx()
    const app = apply(ctx, {
      dataDir: join(root, 't3', 'data'),
      fishRoot: join(root, 't3', 'fish'),
      features: FEATURES_ALL_OFF,
    })
    try {
      assert.equal(await waitFor(() => ctx._registered.some((d) => d.name === 'xh_seam')), true, '迁移后覆盖层应启用 xh_seam')
      assert.equal(ctx._hooks.some((h) => h.ev === 'agent/pre-step'), false, '重明默认关，观隙不再自挂提醒钩子')
      assert.equal(ctx._logs.info.some((l) => l.includes('旧版 seam.rooms 已迁到顶层 rooms')), true, '应留一行迁移日志')
      assert.equal(ctx._logs.warn.some((l) => l.includes('未找到顶层 rooms')), false, '迁移后不该再报旧段回退')
      const migrated = JSON.parse(readFileSync(file, 'utf8'))
      assert.equal(Array.isArray(migrated.rooms), true, '房间应搬到顶层 rooms')
      assert.equal(migrated.rooms[0].name, '测试屋')
      assert.equal('rooms' in (migrated.seam || {}), false, '旧段必须删掉')
      assert.equal(migrated.seam.enabled, true, 'seam 其余键保留')
      const backup = JSON.parse(readFileSync(`${file}.bak`, 'utf8'))
      assert.deepEqual(backup, JSON.parse(original), '备份应是迁移前的原文件')
      // 迁移后的顶层屋可被工具用：补一帧私聊 → brief 认 12-20 落笔
      const sid = 'session-ffffffff-ffff-ffff-ffff-ffffffffffff'
      const { DatabaseSync } = require('node:sqlite')
      const db = new DatabaseSync(join(root, 't3', 'data', 'frames.db'))
      db.exec('PRAGMA busy_timeout = 5000')
      db.prepare(
        'INSERT INTO frames (frameId, sessionId, cwd, date, scene, channel, messageCount) VALUES (?, ?, ?, ?, ?, ?, ?)',
      ).run('f-t3', sid, toKey(roomDir), '2026-12-20', 'private', 'qq-private:2', 1)
      db.exec("INSERT INTO ingest_batches (batchId,sessionId,status) VALUES ('b-t3','"+sid+"','committed')")
      db.prepare('UPDATE frames SET batchId=? WHERE frameId=?').run('b-t3','f-t3')
      db.prepare('INSERT INTO entries (entryId,frameId,sessionId,role,identity,text,tombstone) VALUES (?,?,?,?,?,?,?)').run('e-t3','f-t3',sid,'inbound','owner','在吗',0)
      db.close()
      const def = ctx._registered.find((d) => d.name === 'xh_seam')
      const brief = await def.execute(
        { action: 'brief' },
        { agent: { session: { header: { id: sid, cwd: roomDir } } } },
      )
      assert.equal(brief.ok, true)
      assert.equal(brief.room, '测试屋')
      assert.equal(brief.note, `上次落笔 ${briefDate('2026-12-20')}，可以先读《2026-12-20》`)
    } finally {
      app.close()
    }
  } finally {
    rmSync(file, { force: true })
    rmSync(`${file}.bak`, { force: true })
  }
})

test('旧 seam.rooms 只读回退：没有顶层 rooms 也没有覆盖层 → 告警一行、仍能工作，不写 settings.json', { skip }, async () => {
  const base = join(root, 't7')
  const roomDir = join(base, '房间')
  mkdirSync(roomDir, { recursive: true })
  writeFileSync(join(roomDir, '2026-12-19.md'), '# 19\n', 'utf8')
  const ctx = mockCtx()
  const app = apply(ctx, {
    dataDir: join(base, 'data'),
    fishRoot: join(base, 'fish'),
    seam: {
      enabled: true,
      thresholdDays: 1,
      rooms: [{ name: '旧屋', cwd: roomDir, ledger: roomDir, form: 'daily-files' }],
    },
  })
  try {
    assert.equal(await waitFor(() => ctx._registered.some((d) => d.name === 'xh_seam')), true)
    assert.equal(await waitFor(() => ctx._logs.warn.some((l) => l.includes('未找到顶层 rooms'))), true, '旧段只读回退应留一行告警')
    assert.equal(existsSync(settingsFile()), false, '没有覆盖层时不该凭空写 settings.json')
  } finally {
    app.close()
  }
})

test('配置分两段：顶层 rooms 与旧 seam.rooms 并存 → 顶层为准、告警一行、工具按顶层屋工作', { skip }, async () => {
  const base = join(root, 't6')
  const topDir = join(base, '顶层')
  const oldDir = join(base, '旧屋')
  mkdirSync(topDir, { recursive: true })
  mkdirSync(oldDir, { recursive: true })
  writeFileSync(join(topDir, '2026-12-20.md'), '# 20\n', 'utf8')
  const sid = 'session-eeeeeeee-eeee-eeee-eeee-eeeeeeeeeeee'
  const ctx = mockCtx()
  let app
  try {
    app = apply(ctx, {
      dataDir: join(base, 'data'),
      fishRoot: join(base, 'fish'),
      features: FEATURES_ALL_OFF,
      rooms: [{ name: '顶层屋', cwd: topDir, ledger: topDir, form: 'daily-files' }],
      seam: { enabled: true, rooms: [{ name: '旧屋', cwd: oldDir, ledger: oldDir, form: 'daily-files' }] },
    })
    assert.equal(await waitFor(() => ctx._registered.some((d) => d.name === 'xh_seam')), true)
    assert.equal(await waitFor(() => ctx._logs.warn.some((l) => l.includes('新旧配置并存'))), true, '并存应告警一行')
    const { DatabaseSync } = require('node:sqlite')
    const db = new DatabaseSync(join(base, 'data', 'frames.db'))
    db.exec('PRAGMA busy_timeout = 5000')
    db.prepare(
      'INSERT INTO frames (frameId, sessionId, cwd, date, scene, channel, messageCount) VALUES (?, ?, ?, ?, ?, ?, ?)',
    ).run('f-t6', sid, toKey(topDir), '2026-12-20', 'private', 'qq-private:9', 1)
    db.exec("INSERT INTO ingest_batches (batchId,sessionId,status) VALUES ('b-t6','"+sid+"','committed')")
    db.prepare('UPDATE frames SET batchId=? WHERE frameId=?').run('b-t6','f-t6')
    db.prepare('INSERT INTO entries (entryId,frameId,sessionId,role,identity,text,tombstone) VALUES (?,?,?,?,?,?,?)').run('e-t6','f-t6',sid,'inbound','owner','在吗',0)
    db.close()
    const def = ctx._registered.find((d) => d.name === 'xh_seam')
    const brief = await def.execute(
      { action: 'brief' },
      { agent: { session: { header: { id: sid, cwd: topDir, identity: 'owner' } } } },
    )
    assert.equal(brief.ok, true)
    assert.equal(brief.room, '顶层屋', '以顶层 rooms 为准，忽略旧 seam.rooms')
    assert.equal(brief.note, `上次落笔 ${briefDate('2026-12-20')}，可以先读《2026-12-20》`)
  } finally {
    try { app?.close() } catch { /* 已关 */ }
  }
})

test('真机形态端到端：观隙供数、重明统一投递并分别写状态；日期在前日记在后，同日再进不插', { skip }, async () => {
  const base = join(root, 't4')
  const roomDir = join(base, '房间')
  const diary = join(base, '日记')
  const dataDir = join(base, 'data')
  mkdirSync(roomDir, { recursive: true })
  mkdirSync(diary, { recursive: true })
  const sid = 'session-cccccccc-cccc-cccc-cccc-cccccccccccc'
  const ledgerDay = daysAgoLocal(2)
  writeFileSync(join(diary, `${ledgerDay}.md`), '# 前天\n', 'utf8')
  const firstDay = daysAgoLocal(3)
  const createdAt = Date.now() - 10 * 86400000

  let app
  try {
  const ctx = mockCtx()
  app = apply(ctx, {
    dataDir,
    fishRoot: join(base, 'fish'),
    features: { ...FEATURES_ALL_OFF, chongmingEnabled: true },
    chongming: { festivalEnabled: false },
    rooms: [{ name: '测试屋', cwd: roomDir, ledger: diary, form: 'daily-files' }],
    seam: { enabled: true, thresholdDays: 1 },
  })
  assert.equal(await waitFor(() => ctx._registered.some((d) => d.name === 'xh_seam')), true)
  assert.equal(await waitFor(() => ctx._hooks.some((h) => h.ev === 'agent/pre-step')), true, '由重明挂唯一 pre-step')
  const pre = ctx._hooks.find((h) => h.ev === 'agent/pre-step')
  assert.ok(pre)

  // 往帧库补两帧私聊；DB 有 committed owner 入站证据，重明受众判据与观隙供数都认主人
  const { DatabaseSync } = require('node:sqlite')
  const db = new DatabaseSync(join(dataDir, 'frames.db'))
  db.exec('PRAGMA busy_timeout = 5000')
  const ins = db.prepare('INSERT INTO frames (frameId, sessionId, cwd, date, scene, messageCount) VALUES (?, ?, ?, ?, ?, ?)')
  ins.run('frame-a', sid, toKey(roomDir), firstDay, 'private', 2)
  ins.run('frame-b', sid, toKey(roomDir), todayLocal(), 'private', 1)
  db.exec("INSERT INTO ingest_batches (batchId,status) VALUES ('b-t4','committed')")
  db.prepare('INSERT INTO entries (entryId,frameId,sessionId,role,identity,text,tombstone) VALUES (?,?,?,?,?,?,?)').run('e-t4', 'frame-a', sid, 'inbound', 'owner', '在吗', 0)
  db.prepare('UPDATE frames SET batchId=? WHERE sessionId=?').run('b-t4', sid)
  db.close()

  const claimed = [{ role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: '在吗' }] }]
  const payload = {
    step: 1,
    messages: claimed,
    agent: { session: { header: { id: sid, cwd: roomDir, createdAt, identity: 'owner' } } },
  }
  const decision = { kind: 'enter', messages: [claimed[0]] }
  const out = await pre.handler(payload, async () => decision)
  assert.equal(out.messages.length, 3)
  const dateLine = out.messages[1]
  assert.equal(dateLine.role, 'user')
  assert.deepEqual(dateLine.source, { kind: 'plugin:xh-chongming', form: 'date-time' })
  assert.match(dateLine.content[0].text, /^(?:\d{4}-)?\d{2}-\d{2} 周[一二三四五六日] \d{2}:\d{2}$/)
  const reminder = out.messages[2]
  assert.equal(reminder.role, 'user')
  assert.deepEqual(reminder.source, { kind: 'plugin:xh-seam', form: 'seam-reminder' })
  assert.deepEqual(reminder.content, [{ type: 'text', text: '（提醒：日记几天没写了。写不写都行，写点感受、情绪、想法就好，别写成账本。）' }])

  const dateKey = JSON.parse(readFileSync(join(dataDir, 'chongming-state.json'), 'utf8')).dateLine['room:测试屋']
  assert.match(dateKey, /^\d{4}-\d{2}-\d{2}$/)
  assert.ok(dateLine.content[0].text.includes(dateKey.slice(5)), '日期行与状态同一自然日')

  const state = JSON.parse(readFileSync(join(dataDir, 'seam-state.json'), 'utf8'))
  assert.equal(state.rooms.测试屋.lastWriteSeen, ledgerDay)
  assert.equal(state.rooms.测试屋.lastWriteSource, 'daily-files')
  assert.equal('lastReportDate' in state.rooms.测试屋, false, '提醒计数已迁入重明状态')
  assert.equal('reportCount' in state.rooms.测试屋, false)
  const cm = JSON.parse(readFileSync(join(dataDir, 'chongming-state.json'), 'utf8'))
  assert.equal(cm.version, 2)
  assert.deepEqual(cm.diaryGap['room:测试屋'], { gapKey: ledgerDay, lastReportDate: dateKey, reportCount: 1 })

  // 同日再进：日期与日记都不再插
  const again = await pre.handler(payload, async () => ({ kind: 'enter', messages: [claimed[0]] }))
  assert.equal(again.messages.length, 1)

  // 库边界：手写本库归记忆库；观隙只写落笔事实 seam-state，重明写自己的 chongming-state
  assert.equal(existsSync(join(dataDir, 'seam-texts.db')), true, '装载时（有房间配置）应同步手写本库')
  const entries = readdirSync(dataDir)
  assert.ok(entries.every((name) => name === 'frames.db' || name.startsWith('frames.db-') || name === 'seam-state.json' || name === 'chongming-state.json' || name === 'seam-texts.db' || name.startsWith('seam-texts.db-') || name === 'index.db' || name.startsWith('index.db-')), `意外文件：${entries.join(',')}`)

  app.close()
  assert.equal(pre.off, true)
  } finally {
    try { app?.close() } catch { /* 已关 */ }
  }
})

test('观隙不再自己挂钩子；工具定义/供数经门与启装配；重明统一投递、开关、换线各归其位', { skip }, async () => {
  const base = join(root, 't5')
  const diaryA = join(base, 'diary-a')
  const diaryB = join(base, 'diary-b')
  mkdirSync(diaryA, { recursive: true })
  mkdirSync(diaryB, { recursive: true })
  writeFileSync(join(diaryA, '2026-12-18.md'), '# 18\n', 'utf8')
  writeFileSync(join(diaryB, '2026-12-18.md'), '# 18\n', 'utf8')
  const statePath = join(base, 'seam-state.json')
  const rooms = [
    { name: '甲屋', cwd: 'C:/fake/a', ledger: diaryA, form: 'daily-files' },
    { name: '乙屋', cwd: 'C:/fake/b', ledger: diaryB, form: 'daily-files', word: '记' },
  ]
  let config = { enabled: false, thresholdDays: 1, rooms }
  const defs = []
  const offs = []
  const hooks = []
  const ctx = {
    tools: {
      register(def) {
        defs.push(def)
        return () => offs.push(def.name)
      },
    },
    on(ev, handler, opts) {
      const item = { ev, handler, opts, off: false }
      hooks.push(item)
      return () => { item.off = true }
    },
  }
  const gate = createGate(ctx)
  const adapterA = {
    sessionInfo: (id) => (id === 'session-aaaa' ? { cwd: 'C:/fake/a', firstDate: '2026-12-01' } : null),
    knownHerSessions: () => new Set(['session-aaaa']),
    ownerPrivate: () => true,
  }
  const adapterB = {
    sessionInfo: (id) => (id === 'session-aaaa' ? { cwd: 'C:/fake/b', firstDate: '2026-12-01' } : null),
    knownHerSessions: () => new Set(['session-aaaa']),
    ownerPrivate: () => true,
  }
  const now = () => new Date(2026, 11, 20, 12, 0, 0)
  const common = {
    paths: { root: base, timeZone: 'Asia/Shanghai' },
    getConfig: () => config,
    logger: { warn() {}, info() {} },
    now,
    statePath,
  }

  const first = entry.attachSeam({ ...common, adapter: adapterA })
  assert.deepEqual(first.initial, { enabled: false })
  assert.equal(defs.length, 0)
  assert.equal(hooks.length, 0, '观隙挂载不创建 pre-step')
  assert.equal(typeof first.diarySource.probe, 'function')
  assert.equal(first.toolDef.name, 'xh_seam')

  config = { ...config, enabled: true }
  assert.deepEqual(first.sync(), { enabled: true }, '观隙只报告 enabled，宿主注册由启交门执行')
  const toolReg = gate.registerTool(first.toolDef)
  assert.equal(toolReg.ok, true)
  assert.equal(defs.length, 1)
  assert.equal(hooks.length, 0, '只开观隙、重明关时没有 pre-step')
  assert.deepEqual(first.sync(), { enabled: true })
  assert.equal(defs.length, 1, '模块自己不重复注册')

  const payload = { step: 1, messages: [{ role: 'user', source: { kind: 'user' } }], agent: { session: { header: { id: 'session-aaaa', createdAt: Date.UTC(2026, 10, 14) } } } }
  const claimed = payload.messages
  const { createChongmingHandler } = await import('../lib/chongming/index.js')
  const registerCM = (diarySource) => {
    const built = createChongmingHandler({ getConfig: () => ({ features: { chongmingEnabled: true } }), logger: { warn() {} }, now, getPaths: () => ({ root: base, timeZone: 'Asia/Shanghai' }), resolveTarget: () => null, diarySource })
    const reg = gate.registerPreStep(built.handler, { prepend: true })
    assert.equal(reg.ok, true)
    return { built, reg }
  }
  const cm1 = registerCM(first.diarySource)
  assert.equal(hooks.length, 1, '重明持有唯一 pre-step')
  const d1 = { kind: 'enter', messages: [claimed[0]] }
  const out1 = await hooks[0].handler(payload, async () => d1)
  assert.equal(out1.messages.length, 2)
  assert.equal(out1.messages[1].content[0].text, '（提醒：日记几天没写了。写不写都行，写点感受、情绪、想法就好，别写成账本。）')
  const cm1State = JSON.parse(readFileSync(join(base, 'chongming-state.json'), 'utf8'))
  assert.deepEqual(cm1State.diaryGap['room:甲屋'], { gapKey: '2026-12-18', lastReportDate: '2026-12-20', reportCount: 1 })
  const seam1 = JSON.parse(readFileSync(statePath, 'utf8'))
  assert.equal(seam1.rooms.甲屋.lastWriteSeen, '2026-12-18')
  assert.equal('reportCount' in seam1.rooms.甲屋, false)
  assert.equal('lastReportDate' in seam1.rooms.甲屋, false)

  // 关掉观隙：供数停，由启摘工具；重明自己的钩子不属于观隙，仍由重明持有
  config = { ...config, enabled: false }
  assert.deepEqual(first.sync(), { enabled: false })
  toolReg.off()
  assert.deepEqual(offs, ['xh_seam'])
  assert.equal(hooks.length, 1)
  assert.equal(hooks[0].off, false, '关观隙不摘重明钩子')
  const sealed = { kind: 'enter', messages: [claimed[0]] }
  const offOut = await hooks[0].handler(payload, async () => sealed)
  assert.equal(offOut, sealed, '观隙关了供数停，重明钩子不报错也不插')
  cm1.built.dispose(); cm1.reg.off()
  assert.equal(hooks[0].off, true)

  // 换线：换 adapter 不换重明状态文件；新映射走乙屋，按房间各自计桶
  config = { ...config, enabled: true }
  const second = entry.attachSeam({ ...common, adapter: adapterB, statePath: join(base, 'seam-state-b.json') })
  const cm2 = registerCM(second.diarySource)
  const hooksB = hooks.filter((h) => !h.off)
  assert.equal(hooksB.length, 1)
  const out2 = await hooksB[0].handler(payload, async () => ({ kind: 'enter', messages: [claimed[0]] }))
  assert.equal(out2.messages.length, 2)
  assert.equal(out2.messages[1].content[0].text, '（提醒：日记几天没写了。写不写都行，写点感受、情绪、想法就好，别写成账本。）')
  const cm2State = JSON.parse(readFileSync(join(base, 'chongming-state.json'), 'utf8'))
  assert.deepEqual(cm2State.diaryGap['room:乙屋'], { gapKey: '2026-12-18', lastReportDate: '2026-12-20', reportCount: 1 })
  assert.equal(cm2State.diaryGap['room:甲屋'].reportCount, 1, '另一间屋的计数仍在')
  const stateB = JSON.parse(readFileSync(join(base, 'seam-state-b.json'), 'utf8'))
  assert.equal(stateB.rooms.乙屋.lastWriteSeen, '2026-12-18')
  assert.equal(stateB.rooms.甲屋, undefined)
  cm2.built.dispose(); cm2.reg.off()
  second.dispose()
  first.dispose()

  // 没有 ctx：观隙工具定义照常产出；重明 handler 产出但门报告挂不上（不再由观隙替它造钩子）
  const noCtx = entry.attachSeam({
    paths: { root: base, timeZone: 'Asia/Shanghai' },
    getConfig: () => ({ ...config, enabled: true }),
    logger: { warn() {}, info() {} },
    adapter: adapterA,
    statePath: join(base, 'seam-state-c.json'),
  })
  assert.deepEqual(noCtx.status(), { enabled: true })
  assert.equal(Object.hasOwn(noCtx.status(), 'watch'), false)
  const noCtxHandler = createChongmingHandler({ getConfig: () => ({ features: { chongmingEnabled: true } }), getPaths: () => ({ root: base, timeZone: 'Asia/Shanghai' }), resolveTarget: () => null })
  const noCtxReg = createGate(null).registerPreStep(noCtxHandler.handler, { prepend: true })
  assert.deepEqual({ ok: noCtxReg.ok, reason: noCtxReg.reason }, { ok: false, reason: 'ctx.on 不可用' })
  noCtx.dispose()
})

test('删掉 seam 段（顶层 rooms 留着）→ xh_seam 仍注册、books 仍能列本屋手写本（配置单源验收）', { skip }, async () => {
  const base = join(root, 't8')
  const roomDir = join(base, '房间')
  mkdirSync(roomDir, { recursive: true })
  writeFileSync(join(roomDir, '2026-12-20.md'), '# 20\n', 'utf8')
  writeFileSync(join(roomDir, '示例手写本.md'), '# 示例手写本\n', 'utf8')
  const sid = 'session-aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa'
  const ctx = mockCtx()
  let app
  try {
    app = apply(ctx, {
      dataDir: join(base, 'data'),
      fishRoot: join(base, 'fish'),
      features: FEATURES_ALL_OFF,
      rooms: [{ name: '无seam屋', cwd: roomDir, ledger: roomDir, form: 'daily-files', books: ['示例手写本.md'] }],
    })
    assert.equal(await waitFor(() => ctx._registered.some((d) => d.name === 'xh_seam')), true, '顶层 rooms 即配置单源，删掉 seam 段仍应注册')
    const { DatabaseSync } = require('node:sqlite')
    const db = new DatabaseSync(join(base, 'data', 'frames.db'))
    db.exec('PRAGMA busy_timeout = 5000')
    db.prepare(
      'INSERT INTO frames (frameId, sessionId, cwd, date, scene, channel, messageCount) VALUES (?, ?, ?, ?, ?, ?, ?)',
    ).run('f-t8', sid, toKey(roomDir), '2026-12-20', 'private', 'qq-private:7', 1)
    db.exec("INSERT INTO ingest_batches (batchId,sessionId,status) VALUES ('b-t8','"+sid+"','committed')")
    db.prepare('UPDATE frames SET batchId=? WHERE frameId=?').run('b-t8','f-t8')
    db.prepare('INSERT INTO entries (entryId,frameId,sessionId,role,identity,text,tombstone) VALUES (?,?,?,?,?,?,?)').run('e-t8','f-t8',sid,'inbound','owner','在吗',0)
    db.close()
    const def = ctx._registered.find((d) => d.name === 'xh_seam')
    const books = await def.execute({ action: 'books' }, { agent: { session: { header: { id: sid, cwd: roomDir } } } })
    assert.equal(books.ok, true)
    assert.equal(books.room, '无seam屋')
    assert.equal(books.items.some((i) => i.name === '2026-12-20.md'), true)
    assert.equal(books.items.some((i) => i.name === '示例手写本.md'), true)
  } finally {
    try { app?.close() } catch { /* 忽略 */ }
  }
})

test('删掉 rooms[]（seam 显式启用）→ xh_seam 仍注册，books 回「这不是任何一间屋」', { skip }, async () => {
  const base = join(root, 't9')
  const ctx = mockCtx()
  let app
  try {
    app = apply(ctx, {
      dataDir: join(base, 'data'),
      fishRoot: join(base, 'fish'),
      features: FEATURES_ALL_OFF,
      seam: { enabled: true, thresholdDays: 1 },
    })
    assert.equal(await waitFor(() => ctx._registered.some((d) => d.name === 'xh_seam')), true)
    const def = ctx._registered.find((d) => d.name === 'xh_seam')
    const out = await def.execute({ action: 'books' }, { agent: { session: { header: { id: 'session-bbbbbbbb-bbbb-bbbb-bbbb-bbbbbbbbbbbb', cwd: 'C:/not/a/room' } } } })
    assert.deepEqual(out, { ok: false, error: '这不是任何一间屋' })
  } finally {
    try { app?.close() } catch { /* 忽略 */ }
  }
})

