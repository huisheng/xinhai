/**
 * p2i-channel-admin.test.mjs —— P2-I：心海自持场次映射（paths.channelsXinhai）安全写入口。
 *
 * 覆盖：校验 / 无文件新增 / 更新与保留未知字段 / 清除 / 坏原文件不覆盖 / 数组根兼容 /
 * fish sentinel 只读 / 写失败回滚 / 写后校验失败回滚 / 瞬时 rename 重试 / fsync 原子写 /
 * 并发串行 / 安全摘要 / panel 真实 handler 的回环 + 同源 + CSRF + 方法 + content-type +
 * 错误码 / boot 接线后 channelMap 即时改变 + own 覆盖 fish + 重启读回。
 */

import { test, before, after } from 'node:test'
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { rename as fsRename, open as fsOpen } from 'node:fs/promises'
import { basename, dirname, join } from 'node:path'
import { tmpdir } from 'node:os'
import {
  CHANNEL_SCENES, SESSION_ID_MAX_LENGTH, validateSessionId, validateScene,
  summarizeChannelLoad, setOwnChannelScene, clearOwnChannelScene, readOwnChannelSummary,
} from '../lib/store/channel-admin.js'
import { loadChannelMapsSync } from '../lib/store/hinge/intake/channels.js'
import { registerRoutes, buildState, isAllowedPath } from '../lib/zhongshu/ui/panel.js'
import { apply } from '../lib/zhongshu/index.js'
import { FEATURES_ALL_OFF, resolveConfig, resolvePaths } from '../lib/store/config.js'
import { openDb } from '../lib/store/raw/db/db.js'

let tmp
let seq = 0
let prevDshHome
before(() => {
  tmp = mkdtempSync(join(tmpdir(), 'xinhai-p2i-'))
  prevDshHome = process.env.DSH_HOME
  process.env.DSH_HOME = join(tmp, 'env-dsh')
})
after(() => {
  if (prevDshHome === undefined) delete process.env.DSH_HOME
  else process.env.DSH_HOME = prevDshHome
  rmSync(tmp, { recursive: true, force: true })
})

const p = (name) => join(tmp, (++seq) + '-' + name)
const sha = (file) => createHash('sha256').update(readFileSync(file)).digest('hex')
const tmpFiles = (dir) => readdirSync(dir).filter((n) => n.endsWith('.tmp'))
const readText = (file) => readFileSync(file, 'utf8')

/* ------------------------------------------------------------------ */
/* 纯校验                                                              */
/* ------------------------------------------------------------------ */

test('validateSessionId：非空有限长；接受 trim 后合法值；拒路径 / 空白 / 控制字符', () => {
  assert.deepEqual(CHANNEL_SCENES, ['group', 'private'])
  assert.deepEqual(validateSessionId('  sess-1  '), { ok: true, value: 'sess-1' })
  assert.equal(validateSessionId('x'.repeat(SESSION_ID_MAX_LENGTH)).ok, true)
  assert.equal(validateSessionId('sess:with:colon').ok, true)
  const bad = [
    undefined, null, 1, {}, [], '', '   ', 'a/b', 'a\\b', 'a\nb', 'a\rb', 'a\tb', 'a b',
    '.', '..', 'a\u0000b', 'x'.repeat(SESSION_ID_MAX_LENGTH + 1), 'sess-\u007f',
  ]
  for (const value of bad) {
    const r = validateSessionId(value)
    assert.equal(r.ok, false, '应拒绝：' + JSON.stringify(value))
    assert.equal(r.code, 'invalid_session_id')
    assert.equal(typeof r.error, 'string')
    assert.ok(r.error.length > 0)
  }
})

test('validateScene：只收 group / private（大小写、空值、旧 channel 都不收）', () => {
  assert.deepEqual(validateScene('group'), { ok: true, value: 'group' })
  assert.deepEqual(validateScene('private'), { ok: true, value: 'private' })
  for (const value of [undefined, null, '', 'Group', 'PRIVATE', 'channel', 'private ', 1, {}]) {
    const r = validateScene(value)
    assert.equal(r.ok, false, '应拒绝：' + JSON.stringify(value))
    assert.equal(r.code, 'invalid_scene')
  }
})

/* ------------------------------------------------------------------ */
/* 安全读-改-写                                                        */
/* ------------------------------------------------------------------ */

test('无文件新增：新建 {version,list}，加载器可读，摘要安全，目录无临时残留', async () => {
  const dir = p('new-dir')
  mkdirSync(dir)
  const own = join(dir, 'channels.json')
  assert.equal(existsSync(own), false)
  const res = await setOwnChannelScene({ ownFile: own, sessionId: 's-new', scene: 'group' })
  assert.equal(res.ok, true, JSON.stringify(res))
  assert.equal(res.action, 'set')
  assert.equal(res.changed, true)
  assert.equal(res.count, 1)
  const doc = JSON.parse(readText(own))
  assert.equal(doc.version, 1)
  assert.deepEqual(doc.list, [{ sessionId: 's-new', scene: 'group' }])
  assert.deepEqual(readdirSync(dir), ['channels.json'])

  const load = loadChannelMapsSync({ ownFile: own })
  assert.equal(load.map.get('s-new'), 'group')
  assert.equal(load.sources.own.status, 'loaded')
  assert.equal(load.sources.own.loaded, 1)
  const summary = summarizeChannelLoad(load)
  assert.deepEqual(summary, { own: { status: 'loaded', exists: true, count: 1 }, effectiveCount: 1, errors: 0 })
  assert.equal(JSON.stringify(summary).includes('s-new'), false, '摘要不得带 sessionId')

  const read = await readOwnChannelSummary({ ownFile: own })
  assert.equal(read.ok, true)
  assert.deepEqual(read.own, summary.own)
})

test('更新：保留未知顶层 / 其他条目 / 行内未知字段；id 别名也能更新（不新增重复项）', async () => {
  const dir = p('update-dir')
  mkdirSync(dir)
  const own = join(dir, 'channels.json')
  writeFileSync(own, JSON.stringify({
    version: 1,
    note: 'top-level-unknown',
    extra: { nested: [1, 2] },
    list: [
      { sessionId: 's-a', scene: 'group', keep: 'yes' },
      { sessionId: 's-b', scene: 'private', other: 2 },
      { id: 's-c', scene: 'group', old: true },
    ],
  }, null, 2))

  const res = await setOwnChannelScene({ ownFile: own, sessionId: 's-a', scene: 'private' })
  assert.equal(res.ok, true, JSON.stringify(res))
  assert.equal(res.count, 3)
  let doc = JSON.parse(readText(own))
  assert.equal(doc.note, 'top-level-unknown')
  assert.deepEqual(doc.extra, { nested: [1, 2] })
  assert.equal(doc.list.length, 3)
  assert.deepEqual(doc.list[0], { sessionId: 's-a', scene: 'private', keep: 'yes' })
  assert.deepEqual(doc.list[1], { sessionId: 's-b', scene: 'private', other: 2 })
  assert.deepEqual(doc.list[2], { id: 's-c', scene: 'group', old: true })
  assert.equal(res.count, 3)

  const viaAlias = await setOwnChannelScene({ ownFile: own, sessionId: 's-c', scene: 'private' })
  assert.equal(viaAlias.ok, true, JSON.stringify(viaAlias))
  doc = JSON.parse(readText(own))
  assert.equal(doc.list.length, 3, '按 id 别名更新不得新增重复行')
  assert.equal(doc.list.filter((x) => (x.sessionId ?? x.id) === 's-c').length, 1)
  assert.deepEqual(doc.list[2], { id: 's-c', scene: 'private', old: true })
  assert.equal(doc.note, 'top-level-unknown')
})

test('清除：只删目标条目、保留其他与未知字段；未命中不改写；坏文件也拒绝', async () => {
  const dir = p('clear-dir')
  mkdirSync(dir)
  const own = join(dir, 'channels.json')
  writeFileSync(own, JSON.stringify({
    version: 1,
    keepTop: true,
    list: [
      { sessionId: 's-a', scene: 'group', note: 'x' },
      { sessionId: 's-b', scene: 'private' },
      { id: 's-c', scene: 'group' },
    ],
  }))
  const res = await clearOwnChannelScene({ ownFile: own, sessionId: 's-a' })
  assert.equal(res.ok, true, JSON.stringify(res))
  assert.equal(res.action, 'clear')
  assert.equal(res.changed, true)
  assert.equal(res.count, 2)
  let doc = JSON.parse(readText(own))
  assert.equal(doc.keepTop, true)
  assert.deepEqual(doc.list.map((x) => x.sessionId ?? x.id), ['s-b', 's-c'])

  const beforeMiss = readFileSync(own)
  const miss = await clearOwnChannelScene({ ownFile: own, sessionId: 'not-there' })
  assert.equal(miss.ok, true)
  assert.equal(miss.changed, false)
  assert.equal(miss.count, 2)
  assert.deepEqual(readFileSync(own), beforeMiss, '未命中不得改写文件')

  // 把最后一条也清掉：保留空 list 与其他顶层。
  await clearOwnChannelScene({ ownFile: own, sessionId: 's-b' })
  await clearOwnChannelScene({ ownFile: own, sessionId: 's-c' })
  doc = JSON.parse(readText(own))
  assert.deepEqual(doc.list, [])
  assert.equal(doc.keepTop, true)
  assert.equal(doc.version, 1)

  // 坏文件：clear 也必须拒绝并保原字节。
  writeFileSync(own, '{broken')
  const raw = readFileSync(own)
  const bad = await clearOwnChannelScene({ ownFile: own, sessionId: 's-a' })
  assert.equal(bad.ok, false)
  assert.equal(bad.code, 'malformed_own_file')
  assert.deepEqual(readFileSync(own), raw)
  assert.deepEqual(tmpFiles(dir), [])
})

test('坏 JSON / 结构不符：set 与 clear 均拒绝覆盖，原字节逐字节保持，无临时残留', async () => {
  const dir = p('bad-dir')
  mkdirSync(dir)
  const own = join(dir, 'channels.json')
  const bads = ['{oops', '{"version":1}', '{"list":{}}', '{"list":"x"}', 'null', '"str"', '42', '']
  for (const raw of bads) {
    writeFileSync(own, raw)
    const expected = readFileSync(own)
    for (const kind of ['set', 'clear']) {
      const r = kind === 'set'
        ? await setOwnChannelScene({ ownFile: own, sessionId: 's-a', scene: 'group' })
        : await clearOwnChannelScene({ ownFile: own, sessionId: 's-a' })
      assert.equal(r.ok, false, kind + ' 应拒绝：' + raw)
      assert.equal(r.code, 'malformed_own_file', kind + ' ' + raw)
      assert.equal(typeof r.error, 'string')
      assert.deepEqual(readFileSync(own), expected, kind + ' 后原字节应不变：' + raw)
    }
  }
  assert.deepEqual(tmpFiles(dir), [])
})

test('顶层数组（旧式）也兼容：set 保持数组并追加/更新，clear 保持数组', async () => {
  const dir = p('array-dir')
  mkdirSync(dir)
  const own = join(dir, 'channels.json')
  writeFileSync(own, JSON.stringify([{ sessionId: 's-1', scene: 'group', note: 'keep' }, { id: 's-2', scene: 'private' }]))
  let r = await setOwnChannelScene({ ownFile: own, sessionId: 's-1', scene: 'private' })
  assert.equal(r.ok, true, JSON.stringify(r))
  let doc = JSON.parse(readText(own))
  assert.ok(Array.isArray(doc))
  assert.equal(doc.length, 2)
  assert.deepEqual(doc[0], { sessionId: 's-1', scene: 'private', note: 'keep' })
  r = await setOwnChannelScene({ ownFile: own, sessionId: 's-3', scene: 'group' })
  assert.equal(r.ok, true)
  doc = JSON.parse(readText(own))
  assert.equal(doc.length, 3)
  assert.equal(loadChannelMapsSync({ ownFile: own }).map.get('s-3'), 'group')
  r = await clearOwnChannelScene({ ownFile: own, sessionId: 's-2' })
  assert.equal(r.ok, true)
  doc = JSON.parse(readText(own))
  assert.deepEqual(doc.map((x) => x.sessionId ?? x.id), ['s-1', 's-3'])
})

test('只写自持：fish channels.json 哈希/字节不动；同路径（含大小写变体）拒绝 unsafe_own_path', async () => {
  const dir = p('fish-dir')
  mkdirSync(dir)
  const own = join(dir, 'own-channels.json')
  const fish = join(dir, 'fish-channels.json')
  writeFileSync(fish, JSON.stringify({ version: 1, list: [{ key: 'qq-group:1', sessionId: 'fish-s', scene: 'group' }] }) + '\n')
  const hash0 = sha(fish)
  const raw0 = readFileSync(fish)

  let r = await setOwnChannelScene({ ownFile: own, fishFile: fish, sessionId: 's-1', scene: 'private' })
  assert.equal(r.ok, true, JSON.stringify(r))
  assert.equal(sha(fish), hash0)
  assert.deepEqual(readFileSync(fish), raw0)
  r = await clearOwnChannelScene({ ownFile: own, fishFile: fish, sessionId: 's-1' })
  assert.equal(r.ok, true)
  assert.equal(sha(fish), hash0)

  const same = await setOwnChannelScene({ ownFile: fish, fishFile: fish, sessionId: 'x', scene: 'group' })
  assert.equal(same.ok, false)
  assert.equal(same.code, 'unsafe_own_path')
  assert.deepEqual(readFileSync(fish), raw0, '同路径必须拒绝且不碰 fish')

  if (process.platform === 'win32') {
    const alt = join(dir, 'FISH-CHANNELS.JSON')
    const variant = await setOwnChannelScene({ ownFile: alt, fishFile: fish, sessionId: 'x', scene: 'group' })
    assert.equal(variant.ok, false)
    assert.equal(variant.code, 'unsafe_own_path', 'Windows 路径大小写不同也是同一文件')
    assert.deepEqual(readFileSync(fish), raw0)
  }
})

test('写失败回滚（rename 抛错）：旧字节不动、临时清掉、队列不堵，重试可成功', async () => {
  const dir = p('renamefail-dir')
  mkdirSync(dir)
  const own = join(dir, 'channels.json')
  writeFileSync(own, JSON.stringify({ version: 1, top: 'keep', list: [{ sessionId: 'old', scene: 'group' }] }, null, 2))
  const before = readFileSync(own)
  let renameCalls = 0
  const io = {
    rename: async () => {
      renameCalls += 1
      const error = new Error('simulated rename EIO')
      error.code = 'EIO'
      throw error
    },
  }
  const r = await setOwnChannelScene({ ownFile: own, sessionId: 'new-one', scene: 'private', io })
  assert.equal(r.ok, false)
  assert.equal(r.code, 'write_failed')
  assert.match(r.error, /写入失败/)
  assert.deepEqual(readFileSync(own), before, '旧内容必须原样保留')
  assert.equal(renameCalls, 1)
  assert.deepEqual(tmpFiles(dir), [], '临时文件必须清掉')

  const retry = await setOwnChannelScene({ ownFile: own, sessionId: 'new-one', scene: 'private' })
  assert.equal(retry.ok, true, JSON.stringify(retry))
  assert.equal(loadChannelMapsSync({ ownFile: own }).map.get('new-one'), 'private')
})

test('写后校验失败（verify 返回 false）：旧字节恢复；新建文件被撤掉；返回 verify_failed', async () => {
  const dir = p('verifyfail-dir')
  mkdirSync(dir)
  const own = join(dir, 'channels.json')
  writeFileSync(own, JSON.stringify({ version: 1, top: 1, list: [{ sessionId: 'old', scene: 'group' }] }, null, 2))
  const before = readFileSync(own)
  const badIo = { verify: async () => false }
  const r = await setOwnChannelScene({ ownFile: own, sessionId: 'new-one', scene: 'private', io: badIo })
  assert.equal(r.ok, false)
  assert.equal(r.code, 'verify_failed')
  assert.deepEqual(readFileSync(own), before, 'verify 失败应恢复旧字节')
  assert.deepEqual(tmpFiles(dir), [])

  // 新建路径的 verify 失败：撤掉新文件，不留半成品。
  const fresh = join(dir, 'fresh.json')
  const r2 = await setOwnChannelScene({ ownFile: fresh, sessionId: 's-new', scene: 'group', io: badIo })
  assert.equal(r2.ok, false)
  assert.equal(r2.code, 'verify_failed')
  assert.equal(existsSync(fresh), false)
  assert.deepEqual(tmpFiles(dir), [])

  // 正常路径仍可用（队列不被失败卡住）。
  const r3 = await setOwnChannelScene({ ownFile: own, sessionId: 'new-one', scene: 'private' })
  assert.equal(r3.ok, true, JSON.stringify(r3))
})

test('rename 瞬时占用（EPERM）：退避重试后成功', async () => {
  const dir = p('retry-dir')
  mkdirSync(dir)
  const own = join(dir, 'channels.json')
  let attempts = 0
  const io = {
    rename: async (from, to) => {
      attempts += 1
      if (attempts <= 2) {
        const error = new Error('simulated transient busy')
        error.code = 'EPERM'
        throw error
      }
      return fsRename(from, to)
    },
  }
  const r = await setOwnChannelScene({ ownFile: own, sessionId: 's-retry', scene: 'private', io })
  assert.equal(r.ok, true, JSON.stringify(r))
  assert.equal(attempts, 3)
  assert.equal(loadChannelMapsSync({ ownFile: own }).map.get('s-retry'), 'private')
  assert.deepEqual(tmpFiles(dir), [])
})

test('原子写：使用同目录随机临时名、fsync 后再 rename；成功无 .tmp 残留', async () => {
  const dir = p('atomic-dir')
  mkdirSync(dir)
  const own = join(dir, 'channels.json')
  let opened = ''
  let openedFlags = ''
  let syncs = 0
  const io = {
    open: async (file, flags) => {
      opened = file
      openedFlags = flags
      const handle = await fsOpen(file, flags)
      const original = handle.sync.bind(handle)
      handle.sync = async () => { syncs += 1; return original() }
      return handle
    },
  }
  const r = await setOwnChannelScene({ ownFile: own, sessionId: 's-atomic', scene: 'group', io })
  assert.equal(r.ok, true, JSON.stringify(r))
  assert.equal(syncs, 1, '写入后必须 fsync')
  assert.equal(openedFlags, 'wx')
  assert.equal(dirname(opened), dir, '临时文件必须与目标同目录')
  assert.notEqual(basename(opened), 'channels.json')
  assert.match(basename(opened), /^\.channels\.json\.p2i-\d+-[0-9a-f]+\.tmp$/)
  assert.deepEqual(tmpFiles(dir), [])
  assert.equal(loadChannelMapsSync({ ownFile: own }).map.get('s-atomic'), 'group')
})

test('并发：同一自持文件 12 个并发 set 全部保留（串行队列，无丢失/损坏）', async () => {
  const dir = p('concurrent-dir')
  mkdirSync(dir)
  const own = join(dir, 'channels.json')
  const ids = Array.from({ length: 12 }, (_, i) => 'p2i-concurrent-' + i)
  const results = await Promise.all(ids.map((id, i) => setOwnChannelScene({
    ownFile: own, sessionId: id, scene: i % 2 === 0 ? 'group' : 'private',
  })))
  for (const r of results) assert.equal(r.ok, true, JSON.stringify(r))
  const doc = JSON.parse(readText(own))
  assert.equal(doc.list.length, 12, '并发不能覆盖丢条目')
  const map = loadChannelMapsSync({ ownFile: own }).map
  assert.equal(map.size, 12)
  for (let i = 0; i < ids.length; i += 1) {
    assert.equal(map.get(ids[i]), i % 2 === 0 ? 'group' : 'private')
  }
  assert.equal(results.at(-1).count, 12)
  assert.deepEqual(tmpFiles(dir), [])
})

test('返回不带其他条目、不回显坏 id；摘要不带 sessionId', async () => {
  const dir = p('noleak-dir')
  mkdirSync(dir)
  const own = join(dir, 'channels.json')
  await setOwnChannelScene({ ownFile: own, sessionId: 'secret-other-session', scene: 'private' })
  const r = await setOwnChannelScene({ ownFile: own, sessionId: 'mine-1', scene: 'group' })
  assert.equal(r.ok, true)
  assert.equal(JSON.stringify(r).includes('secret-other-session'), false)
  assert.deepEqual(Object.keys(r).sort(), ['action', 'changed', 'count', 'ok'])

  const m = loadChannelMapsSync({ ownFile: own })
  const summary = summarizeChannelLoad(m)
  assert.equal(summary.own.count, 2)
  assert.equal(JSON.stringify(summary).includes('secret-other-session'), false)
  assert.equal(JSON.stringify(summary).includes('mine-1'), false)

  const bad = await setOwnChannelScene({ ownFile: own, sessionId: 'bad\nsecret-id', scene: 'group' })
  assert.equal(bad.ok, false)
  assert.equal(bad.code, 'invalid_session_id')
  assert.equal(JSON.stringify(bad).includes('secret-id'), false, '错误信息不回显输入')

  // 摘要状态：missing / error 都不抛、不泄内容。
  const missing = summarizeChannelLoad({ map: new Map(), errors: [], sources: { own: { status: 'missing', loaded: 0 } } })
  assert.deepEqual(missing, { own: { status: 'missing', exists: false, count: 0 }, effectiveCount: 0, errors: 0 })
  const err = summarizeChannelLoad({ map: new Map(), errors: ['自持映射 …'], sources: { own: { status: 'error', loaded: 0 } } })
  assert.equal(err.own.status, 'error')
  assert.equal(err.own.exists, true)
  assert.equal(err.errors, 1)
})

test('不把自持路径塞进 settings 白名单（写入口只有 channels 路由）', () => {
  assert.equal(isAllowedPath('paths.channelsXinhai'), false)
  assert.equal(isAllowedPath('paths.channels'), false)
  assert.equal(isAllowedPath('channels'), false)
  assert.equal(isAllowedPath('channelAdmin'), false)
})

/* ------------------------------------------------------------------ */
/* panel HTTP：真实 handler 的鉴权 / 方法 / content-type / 错误码     */
/* ------------------------------------------------------------------ */

function fakeReq(body, options = {}) {
  const method = options.method ?? (body === undefined ? 'GET' : 'POST')
  const headers = { host: '127.0.0.1:5173', 'content-type': 'application/json', ...(options.headers ?? {}) }
  const chunks = body === undefined ? [] : [Buffer.isBuffer(body) ? body : Buffer.from(String(body), 'utf8')]
  return {
    method,
    headers,
    async *[Symbol.asyncIterator]() {
      for (const chunk of chunks) yield chunk
    },
  }
}
function fakeRes() {
  const out = { status: 0, body: '' }
  return {
    out,
    writeHead(status) { out.status = status },
    end(text) { out.body = String(text ?? '') },
  }
}
function fakeServer() {
  const routes = new Map()
  return {
    routes,
    register({ path, handler }) {
      routes.set(path, handler)
      return () => routes.delete(path)
    },
  }
}
function emptyChannelLoad() {
  return {
    map: new Map(),
    errors: [],
    sources: { fish: { status: 'missing', loaded: 0, ignored: 0 }, own: { status: 'missing', loaded: 0, ignored: 0 } },
  }
}
function makePanelWiring(channelLoad = emptyChannelLoad(), channelAdmin = null) {
  return {
    cfg: resolveConfig({}),
    paths: resolvePaths({ dataDir: tmp, dshHome: tmp }),
    store: { db: null },
    storeReason: '',
    registeredTools: [],
    layer: {},
    fileStore: null,
    reload: null,
    logger: {},
    channelLoad,
    channelAdmin,
  }
}
const CHANNELS = '/api/dsh-fish-xinhai/channels'

test('channels GET：回环只读安全摘要（own 状态 / 数量 / 生效数），不泄 sessionId；buildState 同摘要', async () => {
  const load = {
    map: new Map([['leaky-session-id', 'group']]),
    errors: [],
    sources: {
      fish: { status: 'missing', loaded: 0, ignored: 0 },
      own: { status: 'loaded', loaded: 1, ignored: 0 },
    },
  }
  const wiring = makePanelWiring(load)
  const server = fakeServer()
  const off = registerRoutes({ webServer: server }, wiring)
  try {
    const handler = server.routes.get(CHANNELS)
    assert.equal(typeof handler, 'function')
    const res = fakeRes()
    await handler(fakeReq(undefined, { method: 'GET' }), res)
    assert.equal(res.out.status, 200)
    const body = JSON.parse(res.out.body)
    assert.equal(body.ok, true)
    assert.deepEqual(body.own, { status: 'loaded', exists: true, count: 1 })
    assert.equal(body.effectiveCount, 1)
    assert.equal(body.errors, 0)
    assert.equal(res.out.body.includes('leaky-session-id'), false, 'HTTP 摘要不得带 sessionId')

    const state = buildState(wiring)
    assert.deepEqual(state.channels, { own: body.own, effectiveCount: body.effectiveCount, errors: body.errors })
    assert.equal(JSON.stringify(state).includes('leaky-session-id'), false, '通用 state 也不得带 sessionId')
    assert.equal(state.whitelist.includes('paths.channelsXinhai'), false)

    const head = fakeRes()
    await handler(fakeReq(undefined, { method: 'HEAD' }), head)
    assert.equal(head.out.status, 200)
  } finally { off?.() }
})

test('channels HTTP 鉴权：非回环 / 跨站 Origin / 端口不同 / sec-fetch-site cross-site 都 403，且不触写', async () => {
  let calls = 0
  const admin = {
    summary: () => summarizeChannelLoad(emptyChannelLoad()),
    setScene: async () => { calls += 1; return { ok: true, action: 'set', changed: true, count: 1 } },
    clearScene: async () => { calls += 1; return { ok: true, action: 'clear', changed: true, count: 0 } },
  }
  const server = fakeServer()
  registerRoutes({ webServer: server }, makePanelWiring(emptyChannelLoad(), admin))
  const handler = server.routes.get(CHANNELS)
  const body = JSON.stringify({ action: 'set', sessionId: 's-auth', scene: 'private' })
  const cases = [
    { host: 'evil.example' },
    { host: '192.168.1.9:5173' },
    { host: '127.0.0.1:5173', origin: 'http://evil.example' },
    { host: '127.0.0.1:5173', origin: 'http://127.0.0.1:5999' },
    { host: '127.0.0.1:5173', referer: 'http://evil.example/x' },
    { host: '127.0.0.1:5173', 'sec-fetch-site': 'cross-site' },
    { host: '127.0.0.1:5173', origin: 'null' },
    { host: '127.0.0.1:5173', origin: '' },
    { host: '127.0.0.1:5173', origin: '   ' },
    { host: '127.0.0.1:5173', origin: 'http://127.0.0.1:5173@evil.example' },
    { host: '127.0.0.1:5173', referer: '' },
    { host: '127.0.0.1:5173', 'sec-fetch-site': 'same-site' },
    { host: '127.0.0.1:5173', 'sec-fetch-site': 'no-cors' },
    { host: '' },
  ]
  for (const headers of cases) {
    const res = fakeRes()
    await handler(fakeReq(body, { method: 'POST', headers }), res)
    assert.equal(res.out.status, 403, JSON.stringify(headers) + ' → ' + res.out.body)
  }
  for (const headers of cases) {
    const res = fakeRes()
    await handler(fakeReq(undefined, { method: 'GET', headers }), res)
    assert.equal(res.out.status, 403, 'GET ' + JSON.stringify(headers))
  }
  assert.equal(calls, 0, '被拒的请求不能进 admin 写回调')
})

test('channels POST：同源成功走 set / clear，忽略请求里的路径字段，返回新摘要', async () => {
  const load = emptyChannelLoad()
  const calls = []
  const admin = {
    summary: () => summarizeChannelLoad(load),
    setScene: async (sessionId, scene) => { calls.push(['set', sessionId, scene]); return { ok: true, action: 'set', changed: true, count: 1 } },
    clearScene: async (sessionId) => { calls.push(['clear', sessionId]); return { ok: true, action: 'clear', changed: true, count: 0 } },
  }
  const server = fakeServer()
  registerRoutes({ webServer: server }, makePanelWiring(load, admin))
  const handler = server.routes.get(CHANNELS)
  const same = { host: '127.0.0.1:5173', origin: 'http://127.0.0.1:5173', 'sec-fetch-site': 'same-origin' }

  let res = fakeRes()
  await handler(fakeReq(JSON.stringify({ action: 'set', sessionId: 's-1', scene: 'private', ownFile: 'C:/evil.json', fishFile: 'C:/fish.json' }), { headers: same }), res)
  assert.equal(res.out.status, 200, res.out.body)
  let body = JSON.parse(res.out.body)
  assert.equal(body.ok, true)
  assert.deepEqual(calls.at(-1), ['set', 's-1', 'private'], '路径字段不得传给写回调')
  assert.equal(body.channels.own.status, 'missing')
  assert.equal(res.out.body.includes('C:/evil.json'), false)

  res = fakeRes()
  await handler(fakeReq(JSON.stringify({ action: 'clear', sessionId: 's-1' }), { headers: { host: 'localhost:5173', referer: 'http://localhost:5173/settings' } }), res)
  assert.equal(res.out.status, 200, res.out.body)
  body = JSON.parse(res.out.body)
  assert.deepEqual(calls.at(-1), ['clear', 's-1'])
  assert.equal(body.action, 'clear')

  // 缺 action 当 set；显式带 ; charset 的 content-type 也收。
  res = fakeRes()
  await handler(fakeReq(JSON.stringify({ sessionId: 's-2', scene: 'group' }), { headers: { ...same, 'content-type': 'application/json; charset=utf-8' } }), res)
  assert.equal(res.out.status, 200, res.out.body)
  assert.deepEqual(calls.at(-1), ['set', 's-2', 'group'])
})

test('channels HTTP：方法 405、content-type 415、坏 JSON / 缺体 / 非对象 / 坏 action 400', async () => {
  const calls = []
  const admin = {
    summary: () => summarizeChannelLoad(emptyChannelLoad()),
    setScene: async () => { calls.push('set'); return { ok: true, action: 'set', changed: true, count: 0 } },
    clearScene: async () => { calls.push('clear'); return { ok: true, action: 'clear', changed: true, count: 0 } },
  }
  const server = fakeServer()
  registerRoutes({ webServer: server }, makePanelWiring(emptyChannelLoad(), admin))
  const handler = server.routes.get(CHANNELS)

  const expectStatus = async (req, status, hint) => {
    const res = fakeRes()
    await handler(req, res)
    assert.equal(res.out.status, status, hint + ' → ' + res.out.body)
    return res
  }
  await expectStatus(fakeReq('{}', { method: 'PUT' }), 405, 'PUT')
  await expectStatus(fakeReq('{}', { method: 'DELETE' }), 405, 'DELETE')
  await expectStatus(fakeReq('{}', { headers: { 'content-type': 'text/plain' } }), 415, 'text/plain')
  await expectStatus(fakeReq('{}', { headers: { 'content-type': 'application/x-www-form-urlencoded' } }), 415, 'form')
  await expectStatus(fakeReq('{oops'), 400, 'bad json')
  await expectStatus(fakeReq('[]'), 400, 'array body')
  await expectStatus(fakeReq('null'), 400, 'null body')
  await expectStatus(fakeReq(undefined, { method: 'POST' }), 400, 'missing body')
  await expectStatus(fakeReq(JSON.stringify({ action: 'delete', sessionId: 's' }), {}), 400, 'bad action')
  await expectStatus(fakeReq(JSON.stringify({ action: 1, sessionId: 's' }), {}), 400, 'action number')
  assert.equal(calls.length, 0, '这些请求都不该进写回调')
})

test('channels HTTP：admin 业务错误按 code 映射 400 / 409 / 500，未就绪 500', async () => {
  const answers = [
    ['invalid_session_id', 400],
    ['invalid_scene', 400],
    ['malformed_own_file', 409],
    ['unsafe_own_path', 409],
    ['write_failed', 500],
    ['verify_failed', 500],
    ['rollback_failed', 500],
    ['something_else', 500],
  ]
  for (const [code, status] of answers) {
    const admin = {
      summary: () => summarizeChannelLoad(emptyChannelLoad()),
      setScene: async () => ({ ok: false, code, error: 'stub ' + code }),
      clearScene: async () => ({ ok: false, code, error: 'stub ' + code }),
    }
    const server = fakeServer()
    registerRoutes({ webServer: server }, makePanelWiring(emptyChannelLoad(), admin))
    const handler = server.routes.get(CHANNELS)
    const res = fakeRes()
    await handler(fakeReq(JSON.stringify({ action: 'set', sessionId: 's', scene: 'group' })), res)
    assert.equal(res.out.status, status, code + ' → ' + res.out.body)
    const body = JSON.parse(res.out.body)
    assert.equal(body.ok, false)
    assert.equal(body.code, code)
    assert.equal(typeof body.error, 'string')
  }

  // 没接 channelAdmin：500，不是 404 或 200。
  const server = fakeServer()
  registerRoutes({ webServer: server }, makePanelWiring(emptyChannelLoad(), null))
  const res = fakeRes()
  await server.routes.get(CHANNELS)(fakeReq(JSON.stringify({ action: 'set', sessionId: 's', scene: 'group' })), res)
  assert.equal(res.out.status, 500)
  assert.match(res.out.body, /映射写入未就绪/)
})

/* ------------------------------------------------------------------ */
/* boot 集成：真实 wiring + 真实 channel-admin + 真实路由                */
/* ------------------------------------------------------------------ */

function lastQuerySide(dbPath) {
  const { db, close } = openDb(dbPath)
  try {
    const row = db.prepare('SELECT side FROM query_log ORDER BY id DESC LIMIT 1').get()
    return row ? row.side : null
  } finally { close() }
}

test('boot 集成：面板真实路由写后 channelMap 立即改变（own 覆盖 fish）；清除/重启也正确；fish 字节不动', async () => {
  const root = p('boot')
  const fishRoot = join(root, 'fish')
  const dataDir = join(root, 'xinhai')
  const dshHome = join(root, 'dsh')
  mkdirSync(fishRoot, { recursive: true })
  mkdirSync(dataDir, { recursive: true })
  mkdirSync(dshHome, { recursive: true })
  const fishFile = join(fishRoot, 'channels.json')
  const ownFile = join(dataDir, 'channels.json')
  const SID = 'p2i-boot-sid'
  writeFileSync(fishFile, JSON.stringify({
    version: 1,
    list: [{ key: 'qq-group:1', sessionId: SID, scene: 'group' }],
  }, null, 2) + '\n')
  const fishHash = sha(fishFile)
  const fishBytes = readFileSync(fishFile)
  const features = { ...FEATURES_ALL_OFF, recallEnabled: true, audienceGateEnabled: true }
  const exec = { agent: { session: { header: { id: SID, cwd: 'C:/p2i-boot', identity: 'owner', agentPreset: 'standard' } } } }
  const dbPath = join(dataDir, 'frames.db')
  const makeCtx = (registered) => {
    const server = fakeServer()
    const ctx = {
      logger: { warn() {}, info() {}, error() {} },
      tools: { register(def) { registered.push(def); return () => {} } },
      webServer: server,
    }
    return { ctx, server }
  }

  const registered = []
  const { ctx, server } = makeCtx(registered)
  let app = apply(ctx, { fishRoot, dataDir, dshHome, features, logging: { queryLogEnabled: true } })
  try {
    const def = registered.find((d) => d.name === 'xh_suliu')
    assert.ok(def, '应注册 xh_suliu')
    const handler = server.routes.get(CHANNELS)
    assert.equal(typeof handler, 'function', '真实注册了 channels 路由')

    // 起始：自持缺文件，fish 的 group 生效 → guest。
    await def.execute({ action: 'list' }, exec)
    assert.equal(lastQuerySide(dbPath), 'guest', '起始 fish group 应为 guest')

    let res = fakeRes()
    await handler(fakeReq(undefined, { method: 'GET' }), res)
    assert.equal(res.out.status, 200)
    let summary = JSON.parse(res.out.body)
    assert.equal(summary.own.status, 'missing')
    assert.equal(summary.own.count, 0)
    assert.equal(summary.effectiveCount, 1, 'fish 已载 1 条')

    // 写 private：同源 + 回环；请求里夹带 fish 路径 / own 路径都应该被忽略。
    res = fakeRes()
    await handler(fakeReq(JSON.stringify({
      action: 'set', sessionId: SID, scene: 'private', fishFile, ownFile, path: 'paths.channelsXinhai',
    }), { headers: { host: '127.0.0.1:5173', origin: 'http://127.0.0.1:5173', 'sec-fetch-site': 'same-origin' } }), res)
    assert.equal(res.out.status, 200, res.out.body)
    const setBody = JSON.parse(res.out.body)
    assert.equal(setBody.ok, true)
    assert.equal(setBody.channels.own.status, 'loaded')
    assert.equal(setBody.channels.own.count, 1)
    assert.equal(res.out.body.includes(SID), false, '写回包也不回显 sessionId')
    assert.equal(sha(fishFile), fishHash, '写自持不动 fish 一字节')
    assert.equal(JSON.parse(readText(ownFile)).list[0].scene, 'private')
    assert.equal(loadChannelMapsSync({ fishFile, ownFile }).map.get(SID), 'private')

    // 写后内存 channelMap 立即改变：下一次 tool 调用就是 owner；diag 也已是 1 条。
    await def.execute({ action: 'list' }, exec)
    assert.equal(lastQuerySide(dbPath), 'owner', '写 private 后立即按 owner 判')
    const diag = await app.adminAction('diag', {})
    assert.equal(diag.ok, true)
    assert.match(diag.text, /自持 已载 1 条/)

    // 改 group：下一次立即回到 guest。
    res = fakeRes()
    await handler(fakeReq(JSON.stringify({ action: 'set', sessionId: SID, scene: 'group' })), res)
    assert.equal(res.out.status, 200, res.out.body)
    await def.execute({ action: 'list' }, exec)
    assert.equal(lastQuerySide(dbPath), 'guest', '写 group 后立即按 guest 判')

    // 再改 private，然后清除：清掉自持，回落 fish group → guest。
    res = fakeRes()
    await handler(fakeReq(JSON.stringify({ action: 'set', sessionId: SID, scene: 'private' })), res)
    assert.equal(res.out.status, 200)
    res = fakeRes()
    await handler(fakeReq(JSON.stringify({ action: 'clear', sessionId: SID })), res)
    assert.equal(res.out.status, 200, res.out.body)
    assert.equal(JSON.parse(res.out.body).channels.own.count, 0)
    await def.execute({ action: 'list' }, exec)
    assert.equal(lastQuerySide(dbPath), 'guest', '清除后回落 fish 的 group')

    // state 快照（通用只读）也不泄 sessionId；channels 摘要显示 0 条。
    res = fakeRes()
    await server.routes.get('/api/dsh-fish-xinhai/state')(fakeReq(undefined, { method: 'GET' }), res)
    assert.equal(res.out.status, 200)
    assert.equal(res.out.body.includes(SID), false, '通用 state 不得带 sessionId')
    assert.equal(JSON.parse(res.out.body).channels.own.count, 0)

    // 留一条 private 在文件里，关闭后重启（新 ctx、新 server、同目录）应直接读回并生效。
    res = fakeRes()
    await handler(fakeReq(JSON.stringify({ action: 'set', sessionId: SID, scene: 'private' })), res)
    assert.equal(res.out.status, 200, res.out.body)
    app.close()
    app = null

    const registered2 = []
    const second = makeCtx(registered2)
    app = apply(second.ctx, { fishRoot, dataDir, dshHome, features, logging: { queryLogEnabled: true } })
    const def2 = registered2.find((d) => d.name === 'xh_suliu')
    assert.ok(def2, '重启后应注册 xh_suliu')
    await def2.execute({ action: 'list' }, exec)
    assert.equal(lastQuerySide(dbPath), 'owner', '重启后从自持文件读回 private，仍立即生效')
    const res2 = fakeRes()
    await second.server.routes.get(CHANNELS)(fakeReq(undefined, { method: 'GET' }), res2)
    assert.equal(res2.out.status, 200)
    assert.equal(JSON.parse(res2.out.body).own.count, 1)
  } finally {
    if (app) app.close()
  }
  assert.equal(sha(fishFile), fishHash, '全程 fish channels.json 字节不得改变')
  assert.deepEqual(readFileSync(fishFile), fishBytes)
})
