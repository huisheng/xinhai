import '../support/hub-store.mjs'
/**
 * seam-book.test.mjs —— 观隙 C（手写本库）/ 记忆库侧：手写本收录与读盘解析（归藏各归属模块）、迁移、
 * 脚本、装载 / 采集两条触发（不依赖 lib/seam，卸载演练照跑），以及经 xh_seam 的 books/read 集成。
 * 全程临时目录与临时库；不碰 live 库与配置。
 */

import { test, before, after } from 'node:test'
import assert from 'node:assert/strict'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createRequire } from 'node:module'
import { fileURLToPath } from 'node:url'
import { apply } from '../lib/zhongshu/index.js'
import { ALL_FEATURES_ON, FEATURES_ALL_OFF } from '../lib/store/config.js'
import { booksDbPath } from '../lib/store/raw/books.js'
import { migrateLegacyRooms, roomsFromConfig } from '../lib/store/config.js'
import { syncBooks } from '../lib/store/hinge/intake/books.js'
import { listBooks, readBook } from '../lib/hub/sources/books.js'
import { runCli } from '../scripts/sync-books.mjs'

const require = createRequire(import.meta.url)
const HAS_SEAM = existsSync(fileURLToPath(new URL('../lib/seam/index.js', import.meta.url)))
const skipSeam = HAS_SEAM ? false : '附属模块 lib/seam 未安装（卸载演练态）'

let root
let prevDshHome
before(() => {
  root = mkdtempSync(join(tmpdir(), 'xinhai-seam-book-'))
  prevDshHome = process.env.DSH_HOME
  process.env.DSH_HOME = join(root, 'state-home')
  mkdirSync(process.env.DSH_HOME, { recursive: true })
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
const shortMd = (ymd) => (ymd.slice(0, 4) === todayLocal().slice(0, 4) ? `${Number(ymd.slice(5, 7))}-${Number(ymd.slice(8, 10))}` : ymd)
const toKey = (p) => p.replace(/\\/g, '/').toLowerCase()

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

async function waitFor(fn, timeout = 4000) {
  const started = Date.now()
  while (Date.now() - started < timeout) {
    if (fn()) return true
    await new Promise((resolve) => setTimeout(resolve, 10))
  }
  return !!fn()
}

function roomOf(name, dir, opts = {}) {
  return {
    name,
    cwd: dir,
    cwdKey: toKey(dir),
    ledger: opts.ledger ?? dir,
    form: opts.form ?? 'daily-files',
    books: opts.books ?? null,
  }
}

function countDocs(dbFile) {
  const { DatabaseSync } = require('node:sqlite')
  const db = new DatabaseSync(dbFile, { readOnly: true })
  try {
    return Number(db.prepare('SELECT COUNT(*) AS n FROM book_docs').get().n)
  } finally {
    db.close()
  }
}

test('store/books：增量同步（新增 / 未变跳过 / 内容变整篇替换 / 本地删标失存 / 恢复清零；读库标来自库）', () => {
  const base = join(root, 's1')
  const roomDir = join(base, 'room')
  const dataDir = join(base, 'data')
  mkdirSync(roomDir, { recursive: true })
  writeFileSync(join(roomDir, '2026-12-18.md'), '# 十八\n', 'utf8')
  writeFileSync(join(roomDir, '2026-12-19.md'), '# 十九\n', 'utf8')
  writeFileSync(join(roomDir, '示例手写本.md'), '## 11-18 第一笔\n正文\n', 'utf8')
  const room = roomOf('测试屋', roomDir, { books: ['示例手写本.md'] })
  const paths = { root: dataDir, fishRoot: join(base, 'fish'), timeZone: '' }
  const dbFile = join(dataDir, 'seam-texts.db')
  assert.equal(booksDbPath(paths), dbFile)

  const r1 = syncBooks({ paths, rooms: [room], today: '2026-12-20' })
  assert.equal(r1.ok, true)
  assert.equal(r1.added, 3)
  assert.equal(r1.updated, 0)
  assert.equal(r1.unchanged, 0)
  assert.equal(existsSync(dbFile), true)

  const r2 = syncBooks({ paths, rooms: [room], today: '2026-12-20' })
  assert.equal(r2.added, 0)
  assert.equal(r2.updated, 0)
  assert.equal(r2.unchanged, 3, '哈希没变就跳过')

  // 内容变了 → 整篇替换（无版本历史）
  writeFileSync(join(roomDir, '2026-12-19.md'), '# 十九（改）\n变长了一点\n', 'utf8')
  const r3 = syncBooks({ paths, rooms: [room], today: '2026-12-20' })
  assert.equal(r3.updated, 1)
  assert.equal(r3.unchanged, 2)
  assert.equal(r3.added, 0)

  // 本地删了 → 不删行、只标失存；列与读都标「来自库」
  rmSync(join(roomDir, '2026-12-18.md'))
  const r4 = syncBooks({ paths, rooms: [room], today: '2026-12-20' })
  assert.equal(r4.stale, 1)
  assert.equal(r4.unchanged, 2)
  const listed = listBooks({ paths, room, today: '2026-12-20' })
  assert.equal(listed.ok, true)
  assert.equal(listed.items.length, 3)
  assert.deepEqual(
    listed.items.find((item) => item.name === '2026-12-18.md'),
    { name: '2026-12-18.md', date: '2026-12-18', size: Buffer.byteLength('# 十八\n'), present: false, source: 'books-db' },
  )
  assert.equal(listed.note, '本地已无 1 篇（来自库）')
  const fromLib = readBook({ paths, room, name: '2026-12-18', today: '2026-12-20' })
  assert.equal(fromLib.ok, true)
  assert.equal(fromLib.present, false)
  assert.equal(fromLib.source, 'books-db')
  assert.equal(fromLib.note, '来自库')
  assert.equal(fromLib.text, '# 十八\n')
  const changed = readBook({ paths, room, name: '2026-12-19', today: '2026-12-20' })
  assert.equal(changed.ok, true)
  assert.equal(changed.source, 'books')
  assert.equal(changed.text, '# 十九（改）\n变长了一点\n')

  // 文件恢复 → stale 清零
  writeFileSync(join(roomDir, '2026-12-18.md'), '# 十八\n', 'utf8')
  const r5 = syncBooks({ paths, rooms: [room], today: '2026-12-20' })
  assert.equal(r5.unchanged, 3)
  assert.equal(r5.stale, 0)
  const restored = listBooks({ paths, room, today: '2026-12-20' })
  assert.equal(restored.items.find((item) => item.name === '2026-12-18.md').present, true)
  assert.equal(restored.note, undefined)
  assert.equal(countDocs(dbFile), 3, '行数只增不减（不跟删）')
})

test('store/books：single-file 账本 + 白名单相对/绝对路径、排序与区间、按日期读、缺篇给最近三篇', () => {
  const base = join(root, 's2')
  const roomDir = join(base, 'room')
  mkdirSync(join(roomDir, '子目录'), { recursive: true })
  writeFileSync(join(roomDir, '流水账.md'), '## 12-18 · 第十八笔\n\n## 12-20 夜 · 第二十笔\n', 'utf8')
  writeFileSync(join(roomDir, '日记.md'), '## 12-19 第一笔\n', 'utf8')
  writeFileSync(join(roomDir, '子目录', '路上.md'), '## 12-17 第一笔\n', 'utf8')
  writeFileSync(join(roomDir, '绝对.md'), '## 12-16 第一笔\n', 'utf8')
  // 伪装成 .md 的目录不算手写本
  mkdirSync(join(roomDir, '2026-12-21.md'), { recursive: true })
  const room = roomOf('路过', roomDir, {
    form: 'single-file',
    ledger: join(roomDir, '流水账.md'),
    books: ['日记.md', '子目录/路上.md', join(roomDir, '绝对.md'), join(roomDir, '日期缺.md')],
  })
  const paths = { root: join(base, 'data'), fishRoot: join(base, 'fish'), timeZone: '' }
  assert.deepEqual(listBooks({ paths, room: null }), { ok: false, error: '这不是任何一间屋' })
  assert.deepEqual(
    listBooks({ paths: { root: join(base, 'empty-data') }, room, today: '2026-12-20' }),
    { ok: false, error: '手写本通道未就绪' },
  )

  const r = syncBooks({ paths, rooms: [room], today: '2026-12-20' })
  assert.equal(r.ok, true)
  assert.equal(r.added, 4, '流水账 + 日记 + 路上 + 绝对')
  assert.equal(r.errors.some((line) => line.includes('日期缺.md')), true, '白名单里不存在的手写本记一条未收录')

  const listed = listBooks({ paths, room, today: '2026-12-20' })
  assert.equal(listed.ok, true)
  assert.deepEqual(listed.items.map((item) => item.name), ['流水账.md', '日记.md', '路上.md', '绝对.md'])
  assert.deepEqual(listed.items.map((item) => item.date), ['2026-12-20', '2026-12-19', '2026-12-17', '2026-12-16'])
  assert.equal(listed.items.every((item) => item.present && item.source === 'books'), true)

  const ranged = listBooks({ paths, room, today: '2026-12-20', dateRange: ['2026-12-17', '2026-12-19'] })
  assert.deepEqual(ranged.items.map((item) => item.name), ['日记.md', '路上.md'])

  const byDate = readBook({ paths, room, date: '12-19', today: '2026-12-20' })
  assert.equal(byDate.ok, true)
  assert.equal(byDate.name, '日记.md')
  assert.match(byDate.text, /12-19/)
  const byName = readBook({ paths, room, name: '流水账', today: '2026-12-20' })
  assert.equal(byName.ok, true)
  assert.equal(byName.name, '流水账.md')
  const missing = readBook({ paths, room, name: '没有这一本', today: '2026-12-20' })
  assert.deepEqual(missing, { ok: false, error: '没有这一篇', note: '最近三篇：《流水账》《日记》《路上》' })
  const noArgs = readBook({ paths, room, today: '2026-12-20' })
  assert.equal(noArgs.ok, false)
  assert.equal(noArgs.error, '没有这一篇')
})

test('store/books：配置顶层 rooms 权威、旧 seam.rooms 只读回退；迁移三态（旧段搬家 / 并存只报冲突 / 已顶层不动）', () => {
  const base = join(root, 'm1')
  mkdirSync(base, { recursive: true })
  const oldRoom = { name: '旧屋', cwd: 'C:/ws/旧', ledger: 'C:/ws/旧', form: 'daily-files' }
  const topRoom = { name: '顶层屋', cwd: 'C:/ws/顶', ledger: 'C:/ws/顶', form: 'daily-files' }
  assert.equal(roomsFromConfig({ seam: { enabled: true, rooms: [oldRoom] } })[0].name, '旧屋')
  assert.equal(
    roomsFromConfig({ rooms: [topRoom], seam: { enabled: true, rooms: [oldRoom] } })[0].name,
    '顶层屋',
    '并存以顶层为准',
  )

  // 只有旧段：dryRun 不动文件；正式迁移备份 .bak → 搬顶层 → 删旧段 → 一行日志
  const file = join(base, 'settings.json')
  const original = {
    seam: { enabled: true, thresholdDays: 1, rooms: [oldRoom] },
    features: { recall: true },
  }
  writeFileSync(file, JSON.stringify(original, null, 2), 'utf8')
  const dry = migrateLegacyRooms({ settingsPath: file, dryRun: true })
  assert.equal(dry.wouldMigrate, true)
  assert.equal(existsSync(`${file}.bak`), false)
  assert.deepEqual(JSON.parse(readFileSync(file, 'utf8')), original)

  const logs = { info: [], warn: [] }
  const logger = { info: (m) => logs.info.push(String(m)), warn: (m) => logs.warn.push(String(m)) }
  const res = migrateLegacyRooms({ settingsPath: file, logger })
  assert.equal(res.migrated, true)
  const next = JSON.parse(readFileSync(file, 'utf8'))
  assert.equal(next.rooms[0].name, '旧屋')
  assert.equal('rooms' in next.seam, false, '旧段必须删掉')
  assert.equal(next.seam.enabled, true, 'seam 其余键保留')
  assert.deepEqual(next.features, { recall: true })
  assert.deepEqual(JSON.parse(readFileSync(`${file}.bak`, 'utf8')), original)
  assert.equal(logs.info.some((line) => line.includes('旧版 seam.rooms 已迁到顶层 rooms')), true)

  // 新旧并存：只报冲突，顶层为准，不删不合并不动文件
  const bothFile = join(base, 'both.json')
  const both = { rooms: [topRoom], seam: { enabled: true, rooms: [oldRoom] } }
  writeFileSync(bothFile, JSON.stringify(both, null, 2), 'utf8')
  const logs2 = { info: [], warn: [] }
  const res2 = migrateLegacyRooms({
    settingsPath: bothFile,
    logger: { info: (m) => logs2.info.push(String(m)), warn: (m) => logs2.warn.push(String(m)) },
  })
  assert.equal(res2.conflict, true)
  assert.equal(res2.migrated, false)
  assert.deepEqual(JSON.parse(readFileSync(bothFile, 'utf8')), both)
  assert.equal(logs2.warn.some((line) => line.includes('新旧配置并存')), true)
  assert.equal(existsSync(`${bothFile}.bak`), false)

  // 已是顶层 / 坏 JSON / 不存在
  const topFile = join(base, 'top.json')
  writeFileSync(topFile, JSON.stringify({ rooms: [topRoom] }), 'utf8')
  assert.equal(migrateLegacyRooms({ settingsPath: topFile }).reason, 'already-top')
  const badFile = join(base, 'bad.json')
  writeFileSync(badFile, '{oops', 'utf8')
  assert.equal(migrateLegacyRooms({ settingsPath: badFile }).reason, 'bad-settings')
  assert.equal(migrateLegacyRooms({ settingsPath: join(base, 'none.json') }).reason, 'no-settings')
})

test('scripts/sync-books.mjs：默认 dry-run 不写；--apply 迁移 + 建库；再跑无变化；无 rooms 跳过', () => {
  const base = join(root, 'c1')
  const roomDir = join(base, '房间')
  mkdirSync(roomDir, { recursive: true })
  writeFileSync(join(roomDir, '2026-12-18.md'), '# 18\n', 'utf8')
  writeFileSync(join(roomDir, '2026-12-19.md'), '# 19\n', 'utf8')
  const file = join(base, 'settings.json')
  writeFileSync(
    file,
    JSON.stringify({ seam: { enabled: true, rooms: [{ name: '测试屋', cwd: roomDir, ledger: roomDir, form: 'daily-files' }] } }),
    'utf8',
  )
  const dbPath = join(base, 'data', 'seam-texts.db')

  const logs = []
  const errs = []
  const dry = runCli(['--settings', file, '--db', dbPath, '--today', '2026-12-20'], {
    log: (m) => logs.push(String(m)),
    error: (m) => errs.push(String(m)),
  })
  assert.equal(dry.ok, true)
  assert.equal(dry.dryRun, true)
  assert.equal(existsSync(dbPath), false, 'dry-run 不建库')
  assert.equal(existsSync(`${file}.bak`), false, 'dry-run 不备份/不迁移')
  assert.equal(JSON.parse(readFileSync(file, 'utf8')).seam.rooms.length, 1)
  assert.equal(logs.some((line) => line.includes('将迁移')), true)
  assert.equal(dry.result.added, 2, 'dry-run 也要报会新增多少')

  const logs1 = []
  const first = runCli(['--apply', '--settings', file, '--db', dbPath, '--today', '2026-12-20'], {
    log: (m) => logs1.push(String(m)),
    error: () => {},
  })
  assert.equal(first.ok, true)
  assert.equal(first.dryRun, false)
  assert.equal(existsSync(dbPath), true)
  assert.equal(existsSync(`${file}.bak`), true)
  const migrated = JSON.parse(readFileSync(file, 'utf8'))
  assert.equal(migrated.rooms[0].name, '测试屋')
  assert.equal('rooms' in migrated.seam, false)
  assert.equal(countDocs(dbPath), 2)
  assert.equal(logs1.some((line) => line.includes('已迁移')), true)

  const logs2 = []
  const second = runCli(['--apply', '--settings', file, '--db', dbPath, '--today', '2026-12-20'], {
    log: (m) => logs2.push(String(m)),
    error: () => {},
  })
  assert.equal(second.ok, true)
  assert.equal(second.result.unchanged, 2)
  assert.equal(second.result.added, 0)
  assert.equal(second.result.updated, 0)

  // 没有 rooms：跳过、不建库
  const emptySettings = join(base, 'empty.json')
  writeFileSync(emptySettings, '{}', 'utf8')
  const emptyDb = join(base, 'none', 'seam-texts.db')
  const skipped = runCli(['--apply', '--settings', emptySettings, '--db', emptyDb], {
    log: () => {},
    error: () => {},
  })
  assert.equal(skipped.ok, true)
  assert.equal(skipped.skipped, true)
  assert.equal(existsSync(emptyDb), false)
})

test('配置单源：只有顶层 rooms、没有 seam 段时，手写本库侧仍能列（记忆库不依赖 seam 段）', () => {
  const base = join(root, 's3')
  const roomDir = join(base, 'room')
  mkdirSync(roomDir, { recursive: true })
  writeFileSync(join(roomDir, '2026-12-20.md'), '## 12-20\n', 'utf8')
  const rawConfig = { rooms: [{ name: '单源屋', cwd: roomDir, ledger: roomDir, form: 'daily-files' }] }
  const room = roomsFromConfig(rawConfig)[0]
  const paths = { root: join(base, 'data'), fishRoot: join(base, 'fish'), timeZone: '' }
  const r = syncBooks({ paths, rawConfig, today: '2026-12-20' })
  assert.equal(r.ok, true)
  assert.equal(r.added, 1)
  const listed = listBooks({ paths, room, today: '2026-12-20' })
  assert.equal(listed.ok, true)
  assert.deepEqual(listed.items.map((item) => item.name), ['2026-12-20.md'])
})

test('触发 ①装载 ②采集收尾：apply（rooms 无 seam 段）建手写本库并收录；collect 后补新篇', async () => {
  const base = join(root, 't1')
  const roomDir = join(base, 'room')
  const dataDir = join(base, 'data')
  const dshHome = join(base, 'dsh')
  mkdirSync(roomDir, { recursive: true })
  mkdirSync(join(dshHome, 'sessions'), { recursive: true })
  writeFileSync(join(roomDir, '2026-12-18.md'), '# 18\n', 'utf8')
  writeFileSync(join(roomDir, '2026-12-19.md'), '# 19\n', 'utf8')
  const ctx = mockCtx()
  const app = apply(ctx, {
    dataDir,
    fishRoot: join(base, 'fish'),
    dshHome,
    features: FEATURES_ALL_OFF,
    rooms: [{ name: '测试屋', cwd: roomDir, ledger: roomDir, form: 'daily-files' }],
  })
  try {
    const dbFile = join(dataDir, 'seam-texts.db')
    assert.equal(await waitFor(() => existsSync(dbFile)), true, '装载时应同步建手写本库')
    assert.equal(await waitFor(() => countDocs(dbFile) === 2), true)

    // 采集收尾：新增一篇 → collect 后收录（不依赖 lib/seam）
    writeFileSync(join(roomDir, '2026-12-20.md'), '# 20\n', 'utf8')
    const res = await app.adminAction('collect', {})
    assert.equal(res.ok, true, JSON.stringify(res))
    assert.equal(await waitFor(() => countDocs(dbFile) === 3), true, '采集收尾应按白名单补收录')
  } finally {
    app.close()
  }
})

test('seam 集成：xh_seam books/read 列库读文；本地删了标来自库；删手写本库只 books 报错，gaps/brief/提醒照常', { skip: skipSeam }, async () => {
  const base = join(root, 'i1')
  const roomDir = join(base, '房间')
  const dataDir = join(base, 'data')
  const dshHome = join(base, 'dsh')
  mkdirSync(roomDir, { recursive: true })
  mkdirSync(join(dshHome, 'sessions'), { recursive: true })
  const ledgerDay = daysAgoLocal(2)
  const firstDay = daysAgoLocal(3)
  writeFileSync(join(roomDir, `${ledgerDay}.md`), '# 那一天\n手写本正文\n', 'utf8')
  const sid = 'session-11112222-3333-4444-8555-666677778888'
  const ctx = mockCtx()
  let app
  try {
    app = apply(ctx, {
      dataDir,
      fishRoot: join(base, 'fish'),
      dshHome,
      features: { ...FEATURES_ALL_OFF, chongmingEnabled: true },
      chongming: { festivalEnabled: false },
      rooms: [{ name: '测试屋', cwd: roomDir, ledger: roomDir, form: 'daily-files' }],
      seam: { enabled: true, thresholdDays: 1 },
    })
    assert.equal(await waitFor(() => ctx._registered.some((d) => d.name === 'xh_seam')), true)
    const def = ctx._registered.find((d) => d.name === 'xh_seam')
    assert.equal(await waitFor(() => ctx._hooks.some((h) => h.ev === 'agent/pre-step')), true, '重明开启后由统一钩子投递')
    const pre = ctx._hooks.find((h) => h.ev === 'agent/pre-step')
    assert.ok(pre)

    // 补两帧：firstDay + today（私聊）；账本只有 ledgerDay
    const { DatabaseSync } = require('node:sqlite')
    const db = new DatabaseSync(join(dataDir, 'frames.db'))
    db.exec('PRAGMA busy_timeout = 5000')
    const ins = db.prepare(
      'INSERT INTO frames (frameId, sessionId, cwd, date, scene, channel, messageCount) VALUES (?, ?, ?, ?, ?, ?, ?)',
    )
    ins.run('i-a', sid, toKey(roomDir), firstDay, 'private', 'qq-private:1', 1)
    ins.run('i-b', sid, toKey(roomDir), todayLocal(), 'private', 'qq-private:1', 1)
    db.exec("INSERT INTO ingest_batches (batchId,sessionId,status) VALUES ('b-book','"+sid+"','committed')")
    db.prepare('UPDATE frames SET batchId=? WHERE sessionId=?').run('b-book', sid)
    db.prepare('INSERT INTO entries (entryId,frameId,sessionId,role,identity,text,tombstone) VALUES (?,?,?,?,?,?,?)').run('e-book','i-a',sid,'inbound','owner','在吗',0)
    db.close()
    const exec = { agent: { session: { header: { id: sid, cwd: roomDir, identity: 'owner' } } } }

    // books 列本屋手写本
    const listed = await def.execute({ action: 'books' }, exec)
    assert.equal(listed.ok, true)
    assert.equal(listed.action, 'books')
    assert.equal(listed.room, '测试屋')
    assert.deepEqual(
      listed.items.map((item) => ({ name: item.name, date: item.date, present: item.present, source: item.source })),
      [{ name: `${ledgerDay}.md`, date: ledgerDay, present: true, source: 'books' }],
    )
    // read 本地优先
    const read = await def.execute({ action: 'books read', name: ledgerDay }, exec)
    assert.equal(read.ok, true)
    assert.equal(read.action, 'books read')
    assert.equal(read.source, 'books')
    assert.equal(read.present, true)
    assert.equal(read.text, '# 那一天\n手写本正文\n')

    // 本地删了 → 列标来自库、读走库副本
    rmSync(join(roomDir, `${ledgerDay}.md`))
    const staleList = await def.execute({ action: 'books' }, exec)
    assert.equal(staleList.ok, true)
    assert.deepEqual(
      staleList.items.map((item) => ({ present: item.present, source: item.source })),
      [{ present: false, source: 'books-db' }],
    )
    assert.equal(staleList.note, '本地已无 1 篇（来自库）')
    const fromLib = await def.execute({ action: 'books read', date: ledgerDay }, exec)
    assert.equal(fromLib.ok, true)
    assert.equal(fromLib.source, 'books-db')
    assert.equal(fromLib.present, false)
    assert.equal(fromLib.note, '来自库')
    assert.equal(fromLib.text, '# 那一天\n手写本正文\n')

    // 恢复本地文件（stale 清零，后续 gaps/brief 读账本要用）
    writeFileSync(join(roomDir, `${ledgerDay}.md`), '# 那一天\n手写本正文\n', 'utf8')
    const restored = await def.execute({ action: 'books' }, exec)
    assert.equal(restored.ok, true)
    assert.equal(restored.items[0].present, true)

    // gaps：水位线口径——落笔（ledgerDay）之前的 firstDay 不报，今天是今天也不算 → 没有缺口
    const gaps = await def.execute({ action: 'gaps' }, exec)
    assert.equal(gaps.ok, true)
    assert.deepEqual(gaps.items.map((item) => item.date), [])
    const brief = await def.execute({ action: 'brief' }, exec)
    assert.equal(brief.ok, true)
    assert.equal(brief.note, `上次落笔 ${shortMd(ledgerDay)}，可以先读《${ledgerDay}》`)

    // 删手写本库：只 books 报错，gaps / brief / 断档提醒照常
    rmSync(join(dataDir, 'seam-texts.db'))
    assert.deepEqual(await def.execute({ action: 'books' }, exec), { ok: false, error: '手写本通道未就绪' })
    const gaps2 = await def.execute({ action: 'gaps' }, exec)
    assert.equal(gaps2.ok, true)
    const brief2 = await def.execute({ action: 'brief' }, exec)
    assert.equal(brief2.ok, true)

    const claimed = [{ role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: '在吗' }] }]
    const payload = {
      step: 1,
      messages: claimed,
      agent: { session: { header: { id: sid, cwd: roomDir, createdAt: Date.now() - 10 * 86400000 } } },
    }
    const out = await pre.handler(payload, async () => ({ kind: 'enter', messages: [claimed[0]] }))
    assert.equal(out.messages.length, 3, '重明统一顺序：日期时间行在前，日记断档提醒在后')
    assert.equal(out.messages[1].source.kind, 'plugin:xh-chongming')
    assert.equal(out.messages[1].source.form, 'date-time')
    assert.match(out.messages[1].content[0].text, /^(?:\d{4}-)?\d{2}-\d{2} 周[一二三四五六日] \d{2}:\d{2}$/)
    assert.equal(out.messages[2].source.kind, 'plugin:xh-seam')
    assert.equal(out.messages[2].source.form, 'seam-reminder')
    assert.equal(out.messages[2].content[0].text, '（提醒：日记几天没写了。写不写都行，写点感受、情绪、想法就好，别写成账本。）')
    assert.equal(existsSync(join(dataDir, 'seam-state.json')), true)
    const seamState = JSON.parse(readFileSync(join(dataDir, 'seam-state.json'), 'utf8'))
    assert.equal(seamState.rooms.测试屋.lastWriteSeen, ledgerDay)
    assert.equal('reportCount' in seamState.rooms.测试屋, false, '提醒计数已迁出 seam-state')
    const cmState = JSON.parse(readFileSync(join(dataDir, 'chongming-state.json'), 'utf8'))
    assert.equal(cmState.version, 2)
    assert.equal(cmState.diaryGap['room:测试屋'].gapKey, ledgerDay)
    assert.equal(cmState.diaryGap['room:测试屋'].reportCount, 1)
  } finally {
    try { app?.close() } catch { /* 已关 */ }
  }
})

test('seam 集成：seam 启用但 rooms 为空 →「这不是任何一间屋」', { skip: skipSeam }, async () => {
  const base = join(root, 'i2')
  const dataDir = join(base, 'data')
  const dshHome = join(base, 'dsh')
  mkdirSync(join(dshHome, 'sessions'), { recursive: true })
  const ctx = mockCtx()
  let app
  try {
    app = apply(ctx, {
      dataDir,
      fishRoot: join(base, 'fish'),
      dshHome,
      features: FEATURES_ALL_OFF,
      seam: { enabled: true, thresholdDays: 1 },
    })
    assert.equal(await waitFor(() => ctx._registered.some((d) => d.name === 'xh_seam')), true)
    const def = ctx._registered.find((d) => d.name === 'xh_seam')
    const out = await def.execute(
      { action: 'books' },
      { agent: { session: { header: { id: 'session-00000000-0000-4000-8000-000000000000', cwd: 'C:/Users/Test/某屋' } } } },
    )
    assert.deepEqual(out, { ok: false, error: '这不是任何一间屋' })
  } finally {
    try { app?.close() } catch { /* 已关 */ }
  }
})

test('derive/books.bookDate：正文里的 `## M-D` 不抢落笔日（T-178）', async () => {
  const { bookDate } = await import('../lib/store/hinge/derive/books.js')
  const tz = 'Asia/Shanghai'
  const today = '2026-12-21'
  const cand = { name: '灯下记.md', stat: { mtimeMs: Date.parse('2026-12-20T04:00:00Z') } } // 12-20 12:00 +08
  // 标题日期不晚于修改日：照用
  assert.equal(bookDate(cand, '## 12-19\n今天写得晚。', today, tz), '2026-12-19')
  // 跨时区差一天仍在容忍内
  assert.equal(bookDate(cand, '## 12-21\n今天写得晚。', today, tz), '2026-12-21')
  // 正文里的待办小标题写了将来：不采用，回退修改日
  assert.equal(
    bookDate(cand, '今天写完就睡。\n\n## 12-25\n那天要交的东西：……', today, tz),
    '2026-12-20',
  )
  // 没有修改时间可依：仍按标题
  assert.equal(bookDate({ name: '没时间.md' }, '## 12-19\n……', today, tz), '2026-12-19')
  // 同一篇里多日小标题：取最新那个（不晚于修改日）
  assert.equal(bookDate(cand, '## 12-18\n早。\n\n## 12-19\n晚。', today, tz), '2026-12-19')
  // 跨年补写：元旦补写去年年底那篇，仍归去年
  const newYear = { name: '补写.md', stat: { mtimeMs: Date.parse('2026-01-02T04:00:00Z') } }
  assert.equal(bookDate(newYear, '## 12-30\n年底那篇。', today, tz), '2025-12-30')
  // 文件名日期优先，压过上面两条判据
  assert.equal(bookDate({ name: '2026-12-15.md', stat: { mtimeMs: Date.parse('2026-12-20T04:00:00Z') } }, '## 12-25\n……', today, tz), '2026-12-15')
})
