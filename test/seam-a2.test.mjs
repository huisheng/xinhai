import '../support/hub-store.mjs'
/**
 * seam-a2.test.mjs —— 观隙 A2：gaps / brief 接真 + 判群私 + 失败矩阵（用临时库与临时账本）。
 *
 * 覆盖：
 *   - 示例房甲式 daily-files：gaps 按水位线（最后落笔之后、今天之前）报缺口、群会话也算；
 *     brief 落笔 + 先读哪两篇（cap 2、去重、去 .md）；
 *   - 示例工作区式 single-file：`## 12-18` 算已落账、brief 取账本名《流水账》；
 *   - 判群私：channel 优先 / scene 回退（group 拒、unknown 拒、无会话 id 拒）；
 *   - 失败矩阵：取不到当前目录 / 这不是任何一间屋 / 该房间未配置账本目录 / 读不出账本 / 日期取不到；
 *   - brief 无记录「这边没记录」、自定义 briefHint、跨年日期、30 条封顶。
 */

import { test, before, after } from 'node:test'
import assert from 'node:assert/strict'
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createRequire } from 'node:module'
import { fileURLToPath } from 'node:url'

const HAS_SEAM = existsSync(fileURLToPath(new URL('../lib/seam/index.js', import.meta.url)))
const skip = HAS_SEAM ? false : '附属模块 lib/seam 未安装（卸载演练态）'
const actions = HAS_SEAM ? await import('../lib/seam/actions.js') : null
const adapt = HAS_SEAM ? await import('../lib/seam/adapt.js') : null
const roomsMod = HAS_SEAM ? await import('../lib/store/config.js') : null
const ledgerMod = HAS_SEAM ? await import('../lib/store/hinge/serve/books.js') : null
const require = createRequire(import.meta.url)

const ROOM_HUI = 'C:/Users/Test/示例房甲'
const ROOM_LU = 'C:/Users/Test/示例工作区'
const ROOM_GE = 'C:/Users/Test/隔壁'
const ROOM_NO_LEDGER = 'C:/Users/Test/未配'
const ROOM_EMPTY = 'C:/Users/Test/空账'
const ROOM_BAD = 'C:/Users/Test/坏账'
const ROOM_CUSTOM = 'C:/Users/Test/自定'
const ROOM_CAP = 'C:/Users/Test/封顶'
const ROOM_YEAR = 'C:/Users/Test/跨年'

const S_HUI = 'session-aaaaaaaa-1111-4111-8111-111111111111'
const S_HUI_GROUP = 'session-aaaaaaaa-2222-4222-8222-222222222222'
const S_LU = 'session-aaaaaaaa-3333-4333-8333-333333333333'
const S_GE = 'session-aaaaaaaa-4444-4444-8444-444444444444'
const S_NO_LEDGER = 'session-aaaaaaaa-5555-4555-8555-555555555555'
const S_EMPTY = 'session-aaaaaaaa-6666-4666-8666-666666666666'
const S_BAD = 'session-aaaaaaaa-7777-4777-8777-777777777777'
const S_UNKNOWN = 'session-aaaaaaaa-9999-4999-8999-999999999999'

let root
let dbPath
let diaryHui
let diaryGe
let luLedger
let emptyDir
let fishRoot
let seam
let adapter

function execFor(cwd, id) {
  return { agent: { session: { header: { id, cwd, identity: 'owner' } } } }
}

const TODAY = '2026-12-20'
const run = (action, opts = {}) =>
  actions.runSeamAction({ action, seam, adapter, today: TODAY, ...opts })

before(() => {
  if (!HAS_SEAM) return
  root = mkdtempSync(join(tmpdir(), 'xinhai-seam-a2-'))
  dbPath = join(root, 'frames.db')
  const { DatabaseSync } = require('node:sqlite')
  const db = new DatabaseSync(dbPath)
  db.exec('CREATE TABLE frames (sessionId TEXT, cwd TEXT, date TEXT, scene TEXT, channel TEXT, messageCount INTEGER, frameId TEXT, batchId TEXT)')
  db.exec('CREATE TABLE ingest_batches (batchId TEXT PRIMARY KEY, status TEXT)')
  db.exec('CREATE TABLE entries (frameId TEXT, sessionId TEXT, identity TEXT, role TEXT, tombstone INTEGER)')
  const ins = db.prepare('INSERT INTO frames (sessionId, cwd, date, scene, channel, messageCount) VALUES (?, ?, ?, ?, ?, ?)')
  const add = (sid, cwd, date, scene, channel, n = 1) => ins.run(sid, cwd.toLowerCase(), date, scene, channel, n)
  // 示例房甲：私聊会话 12-16/18/19/20；群会话 12-17（gaps 群会话也算）
  add(S_HUI, ROOM_HUI, '2026-12-16', 'private', 'qq-private:4321', 2)
  add(S_HUI, ROOM_HUI, '2026-12-18', 'private', 'qq-private:4321', 1)
  add(S_HUI, ROOM_HUI, '2026-12-19', 'private', 'qq-private:4321', 3)
  add(S_HUI, ROOM_HUI, '2026-12-20', 'private', 'qq-private:4321', 1)
  add(S_HUI_GROUP, ROOM_HUI, '2026-12-17', 'group', 'qq-group:9999', 4)
  // 示例工作区：12-17 没落账；12-18/19/20 有 `## 12-18` 等
  add(S_LU, ROOM_LU, '2026-12-17', 'private', 'qq-private:5555', 1)
  add(S_LU, ROOM_LU, '2026-12-18', 'private', 'qq-private:5555', 1)
  add(S_LU, ROOM_LU, '2026-12-19', 'private', 'qq-private:5555', 1)
  add(S_LU, ROOM_LU, '2026-12-20', 'private', 'qq-private:5555', 1)
  // 隔壁：只有 12-20，已落账 → 没有缺口
  add(S_GE, ROOM_GE, '2026-12-20', 'private', 'qq-private:6666', 2)
  // 其他门测试用的私聊会话
  add(S_NO_LEDGER, ROOM_NO_LEDGER, '2026-12-20', 'private', 'qq-private:7777', 1)
  add(S_EMPTY, ROOM_EMPTY, '2026-12-20', 'private', 'qq-private:7888', 1)
  add(S_BAD, ROOM_BAD, '2026-12-20', 'private', 'qq-private:7999', 1)
  db.exec("INSERT INTO ingest_batches VALUES ('b-a2','committed')")
  db.exec("UPDATE frames SET frameId='f-'||rowid, batchId='b-a2' WHERE rowid IN (SELECT MIN(rowid) FROM frames GROUP BY sessionId)")
  db.exec("INSERT INTO entries SELECT frameId, sessionId, 'owner', 'inbound', 0 FROM frames WHERE scene='private'")
  db.close()

  diaryHui = join(root, 'diary-hui')
  diaryGe = join(root, 'diary-ge')
  emptyDir = join(root, 'empty-diary')
  for (const dir of [diaryHui, diaryGe, emptyDir]) mkdirSync(dir, { recursive: true })
  writeFileSync(join(diaryHui, '2026-12-18.md'), '# 18\n', 'utf8')
  writeFileSync(join(diaryHui, '2026-12-19.md'), '# 19\n', 'utf8')
  writeFileSync(join(diaryGe, '2026-12-20.md'), '# 20\n', 'utf8')
  luLedger = join(root, '流水账.md')
  writeFileSync(luLedger, '# 流水账\n\n## 12-18 · 第十八笔 · 门牌\n正文\n\n## 12-19 夜 · 第十九笔\n正文\n\n## 12-20 凌晨 · 第二十笔\n正文\n', 'utf8')

  fishRoot = join(root, 'fish')
  mkdirSync(fishRoot, { recursive: true })
  seam = roomsMod.parseSeamConfig({
    rooms: [
      { name: '示例房甲', cwd: ROOM_HUI, ledger: diaryHui, form: 'daily-files', books: ['示例手写本.md', '示例房甲·来时路.md'] },
      { name: '示例工作区', cwd: ROOM_LU, ledger: luLedger, form: 'single-file', books: ['日记.md'] },
      { name: '隔壁', cwd: ROOM_GE, ledger: diaryGe, form: 'daily-files', books: [] },
      { name: '未配', cwd: ROOM_NO_LEDGER, form: 'daily-files' },
      { name: '空账', cwd: ROOM_EMPTY, ledger: emptyDir, form: 'daily-files', books: ['示例手写本.md'] },
      { name: '坏账', cwd: ROOM_BAD, ledger: join(root, 'no-such-ledger.md'), form: 'daily-files', books: [] },
      { name: '自定', cwd: ROOM_CUSTOM, ledger: diaryGe, form: 'daily-files', briefHint: '上次写到 {date}，先翻 {books}', word: '小账', books: ['示例手写本.md', '示例房甲·来时路.md', '第三本.md'] },
      { name: '封顶', cwd: ROOM_CAP, ledger: emptyDir, form: 'daily-files', books: [] },
      { name: '跨年', cwd: ROOM_YEAR, ledger: diaryGe, form: 'daily-files', books: [] },
    ],
    seam: { enabled: true, thresholdDays: 1 },
  })
  adapter = adapt.createAdapt({ paths: { db: dbPath, fishRoot } })
})

after(() => {
  if (root) rmSync(root, { recursive: true, force: true })
})

test('示例房甲 gaps：水位线口径——落笔（12-19）之前的不再报，今天（12-20）也不算', { skip }, () => {
  const out = run('gaps', { exec: execFor(ROOM_HUI, S_HUI) })
  assert.equal(out.ok, true)
  assert.equal(out.action, 'gaps')
  assert.equal(out.room, '示例房甲')
  assert.deepEqual(out.items, [], '12-16/12-17 在水位之前，12-20 是今天')
  assert.equal(out.note, '没有缺口')
  assert.equal(out.error, undefined)
  const dump = JSON.stringify(out)
  for (const d of ['2026-12-16', '2026-12-17', '2026-12-20']) {
    assert.equal(dump.includes(d), false, `${d} 不该进缺口`)
  }
})

test('示例房甲 gaps：水位之后真漏一天 → 报出来；仍不回溯水位之前', { skip }, () => {
  // today 推到 12-22：水位仍是 12-19，12-20 有会话没落账 → 唯一缺口
  const out = run('gaps', { exec: execFor(ROOM_HUI, S_HUI), today: '2026-12-22' })
  assert.equal(out.ok, true)
  assert.deepEqual(out.items.map((i) => i.date), ['2026-12-20'])
  assert.equal(out.note, '有会话没落账 1 天：2026-12-20')
  const dump = JSON.stringify(out)
  assert.equal(dump.includes('2026-12-16'), false, '水位之前的旧空档不再列出')
  assert.equal(dump.includes('2026-12-17'), false, '水位之前的旧空档不再列出')
})

test('示例房甲 brief：上次落笔 + 最新一篇排第一 + 白名单顺序，cap 2、去 .md、去空格', { skip }, () => {
  const out = run('brief', { exec: execFor(ROOM_HUI, S_HUI) })
  assert.equal(out.ok, true)
  assert.equal(out.action, 'brief')
  assert.equal(out.room, '示例房甲')
  assert.deepEqual(out.items, [])
  assert.equal(out.note, '上次落笔 12-19，可以先读《2026-12-19》《示例手写本》')
  assert.equal(out.note.includes('上次说话'), false, 'brief 不写上次说话')
})

test('示例工作区 gaps/brief：single-file 认 ## 12-18；brief 取账本名《流水账》', { skip }, () => {
  const gaps = run('gaps', { exec: execFor(ROOM_LU, S_LU) })
  assert.equal(gaps.ok, true)
  assert.equal(gaps.room, '示例工作区')
  assert.deepEqual(gaps.items, [], '12-17 在水位（12-20 落笔）之前，不再报')
  assert.equal(gaps.note, '没有缺口')

  const brief = run('brief', { exec: execFor(ROOM_LU, S_LU) })
  assert.equal(brief.ok, true)
  assert.equal(brief.note, '上次落笔 12-20，可以先读《流水账》《日记》')
})

test('隔壁：没有缺口；brief 只有落笔那一篇（白名单空）', { skip }, () => {
  const gaps = run('gaps', { exec: execFor(ROOM_GE, S_GE) })
  assert.equal(gaps.ok, true)
  assert.deepEqual(gaps.items, [])
  assert.equal(gaps.note, '没有缺口')
  const brief = run('brief', { exec: execFor(ROOM_GE, S_GE) })
  assert.equal(brief.note, '上次落笔 12-20，可以先读《2026-12-20》')
})

test('判群私：真群（channel=qq-group）四动作都拒「手写本是私账，这里不翻」', { skip }, () => {
  for (const action of ['books', 'books read', 'gaps', 'brief']) {
    assert.deepEqual(
      run(action, { exec: execFor(ROOM_HUI, S_HUI_GROUP) }),
      { ok: false, error: '手写本是私账，这里不翻' },
      `${action}: 群会话必须拒`,
    )
  }
  // 库正常但没有这个会话 → unknown → 也拒（不默认放行）
  for (const action of ['books', 'gaps', 'brief']) {
    assert.deepEqual(run(action, { exec: execFor(ROOM_HUI, S_UNKNOWN) }), { ok: false, error: '手写本是私账，这里不翻' })
  }
  // 会话 id 判不出 → 拒
  assert.deepEqual(
    run('gaps', { exec: { agent: { session: { header: { cwd: ROOM_HUI } } } } }),
    { ok: false, error: '手写本是私账，这里不翻' },
  )
})

test('门序：cwd / 房间 / 隔壁旧 / 大小写斜杠 / 子目录', { skip }, () => {
  assert.deepEqual(run('gaps', { exec: null }), { ok: false, error: '取不到当前目录' })
  assert.deepEqual(run('gaps', { exec: execFor('C:/Users/Test/隔壁旧', S_GE) }), { ok: false, error: '这不是任何一间屋' })
  assert.deepEqual(run('gaps', { exec: execFor('C:/Users/example/.dsh', S_GE) }), { ok: false, error: '这不是任何一间屋' })
  // 大小写 + 反斜杠 + 尾斜杠归一
  const normalized = run('brief', { exec: execFor('c:\\users\\test\\示例房甲\\', S_HUI) })
  assert.equal(normalized.ok, true)
  assert.equal(normalized.room, '示例房甲')
  // 子目录算本屋
  const sub = run('brief', { exec: execFor('C:/Users/Test/示例房甲/sub/dir', S_HUI) })
  assert.equal(sub.ok, true)
  assert.equal(sub.room, '示例房甲')
})

test('失败矩阵：账本未配只回未配置；账本读不出；空账本 brief 回这边没记录', { skip }, () => {
  for (const action of ['gaps', 'brief']) {
    assert.deepEqual(run(action, { exec: execFor(ROOM_NO_LEDGER, S_NO_LEDGER) }), { ok: false, error: '该房间未配置账本目录' })
    assert.deepEqual(run(action, { exec: execFor(ROOM_BAD, S_BAD) }), { ok: false, error: '读不出账本' })
  }
  // 账本未配时 books 仍是「手写本通道未就绪」（books 不碰账本）
  assert.deepEqual(run('books', { exec: execFor(ROOM_NO_LEDGER, S_NO_LEDGER) }), { ok: false, error: '手写本通道未就绪' })

  // 空账本：没有落笔日 → 水位为空，只报今天以前的会话日（本例唯一会话日就是今天，故无缺口）
  const gaps = run('gaps', { exec: execFor(ROOM_EMPTY, S_EMPTY) })
  assert.equal(gaps.ok, true)
  assert.deepEqual(gaps.items.map((i) => i.date), [], '只有今天有会话，今天还没到写的时候')
  assert.equal(gaps.note, '没有缺口')
  const brief = run('brief', { exec: execFor(ROOM_EMPTY, S_EMPTY) })
  assert.equal(brief.ok, true)
  assert.equal(brief.note, '这边没记录', 'lastWrite 取不到 → 这边没记录（白名单有也不硬凑）')
})

test('brief 自定义 briefHint / 跨年日期 / 白名单 cap 2', { skip }, () => {
  const custom = run('brief', {
    exec: execFor(ROOM_CUSTOM, S_GE),
    today: '2026-12-20',
  })
  assert.equal(custom.ok, true)
  assert.equal(custom.note, '上次写到 12-20，先翻《2026-12-20》《示例手写本》')

  const year = run('brief', {
    exec: execFor(ROOM_YEAR, S_GE),
    today: '2027-01-05',
  })
  assert.equal(year.ok, true)
  assert.equal(year.note, '上次落笔 2026-12-20，可以先读《2026-12-20》')
})

test('frames.db 锁死 / 读不出：gaps/brief 回「日期取不到」；账本侧仍可单独读', { skip }, () => {
  const badAdapter = adapt.createAdapt({ paths: { db: join(root, 'missing-frames.db'), fishRoot } })
  for (const action of ['gaps', 'brief', 'books']) {
    assert.deepEqual(
      run(action, { exec: execFor(ROOM_HUI, S_HUI), adapter: badAdapter }),
      { ok: false, error: '日期取不到' },
      `${action}: 库不可用 → 日期取不到`,
    )
  }
  // 注入假 adapter：sessionWorld 说私聊，但 days 抛错 → gaps 回日期取不到
  const daysThrow = {
    sessionWorld: () => ({ ok: true, world: 'private' }),
    days: () => { throw new Error('busy') },
  }
  assert.deepEqual(
    run('gaps', { exec: execFor(ROOM_HUI, S_HUI), adapter: daysThrow }),
    { ok: false, error: '日期取不到' },
  )
})

test('frames.db 被写锁占用：gaps/brief 回「日期取不到」，账本侧照常', { skip }, () => {
  const lockPath = join(root, 'locked.db')
  const { DatabaseSync } = require('node:sqlite')
  const setup = new DatabaseSync(lockPath)
  setup.exec('CREATE TABLE frames (sessionId TEXT, cwd TEXT, date TEXT, scene TEXT, channel TEXT, messageCount INTEGER, frameId TEXT, batchId TEXT)')
  setup.exec('CREATE TABLE ingest_batches (batchId TEXT PRIMARY KEY, status TEXT)')
  setup.exec('CREATE TABLE entries (frameId TEXT, sessionId TEXT, identity TEXT, role TEXT, tombstone INTEGER)')
  setup.exec("INSERT INTO ingest_batches VALUES ('b-lock','committed')")
  setup.prepare('INSERT INTO frames (sessionId, cwd, date, scene, channel, messageCount, frameId, batchId) VALUES (?, ?, ?, ?, ?, ?, ?, ?)')
    .run(S_HUI, ROOM_HUI.toLowerCase(), '2026-12-20', 'private', 'qq-private:4321', 1, 'f-lock', 'b-lock')
  setup.prepare('INSERT INTO entries VALUES (?, ?, ?, ?, ?)').run('f-lock', S_HUI, 'owner', 'inbound', 0)
  setup.close()
  const lockConn = new DatabaseSync(lockPath)
  const lockedAdapter = adapt.createAdapt({ paths: { db: lockPath, fishRoot } })
  lockConn.exec('BEGIN EXCLUSIVE')
  try {
    for (const action of ['gaps', 'brief']) {
      assert.deepEqual(
        run(action, { exec: execFor(ROOM_HUI, S_HUI), adapter: lockedAdapter }),
        { ok: false, error: '日期取不到' },
        `${action}: 库被锁 → 日期取不到`,
      )
    }
    // 账本侧照常：库锁着也能读账本（gapwatch 的账本层不被帧库牵连）
    const room = seam.rooms.find((r) => r.name === '示例房甲')
    const lw = ledgerMod.lastWrite(room, { today: TODAY })
    assert.equal(lw.ok, true)
    assert.equal(lw.date, '2026-12-19')
  } finally {
    try { lockConn.exec('ROLLBACK') } catch { /* 已回滚 */ }
    try { lockConn.close() } catch { /* 已关 */ }
  }
  // 锁放开后 brief 恢复
  const after = run('brief', { exec: execFor(ROOM_HUI, S_HUI), adapter: lockedAdapter })
  assert.equal(after.ok, true)
  assert.equal(after.note, '上次落笔 12-19，可以先读《2026-12-19》《示例手写本》')
})

test('gaps 最多 30 条（只列最近 30 天）；brief 无「上次说话」', { skip }, () => {
  const dates = []
  const start = Date.UTC(2026, 10, 1)
  for (let i = 0; i < 35; i++) {
    const d = new Date(start + i * 86400000)
    dates.push(`${d.getUTCFullYear()}-${String(d.getUTCMonth() + 1).padStart(2, '0')}-${String(d.getUTCDate()).padStart(2, '0')}`)
  }
  const fake = {
    sessionWorld: () => ({ ok: true, world: 'private' }),
    days: () => ({ days: dates.map((date) => ({ date, entries: 1, frames: 1 })) }),
  }
  const out = run('gaps', { exec: execFor(ROOM_CAP, S_GE), adapter: fake, today: '2026-12-06' })
  assert.equal(out.ok, true)
  assert.equal(out.items.length, 30)
  assert.equal(out.items[0].date, dates[5], '超 30 条时保留最近 30 天')
  assert.equal(out.items[29].date, dates[34])
  assert.match(out.note, /^有会话没落账 35 天（只列最近 30 天）：/)
})
