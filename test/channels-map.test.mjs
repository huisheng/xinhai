import '../support/hub-store.mjs'
/**
 * channels-map.test.mjs —— S4-4：channels 映射自持 + 只读 fish 带 key + 载入错误可见。
 *
 * 钉住：fish channels.json 只认带 key 行（无 key 行忽略）；心海自持 channelsXinhai 可读并覆盖
 * 同一会话；缺文件不算错；坏 JSON / 读失败进 errors 并在 diag 出一行；全程不写 fish 文件。
 */

import { test, before, after } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { loadChannelMap, loadFishChannelMap, loadChannelMaps } from '../lib/store/hinge/intake/channels.js'
import { resolvePaths } from '../lib/store/config.js'
import { importAll } from '../lib/store/hinge/index.js'
import { apply } from '../lib/zhongshu/index.js'
import { runAction } from '../lib/hub/actions.js'
import { openDb } from '../lib/store/raw/db/db.js'
import { BudgetTracker } from '../lib/hub/budget.js'
import { DEFAULTS, FEATURES_ALL_OFF } from '../lib/store/config.js'

let tmp
let seq = 0
before(() => {
  tmp = mkdtempSync(join(tmpdir(), 'xinhai-channels-'))
})
after(() => {
  rmSync(tmp, { recursive: true, force: true })
})
const p = (name) => join(tmp, `${++seq}-${name}`)
const put = (name, value) => {
  const f = p(name)
  writeFileSync(f, typeof value === 'string' ? value : JSON.stringify(value), 'utf8')
  return f
}

test('resolvePaths：channelsXinhai = root/channels.json；fish channels 仍在 fishRoot', () => {
  const paths = resolvePaths({ fishRoot: p('fish-root'), dataDir: p('xinhai-root') })
  assert.equal(paths.channels, join(paths.fishRoot, 'channels.json'))
  assert.equal(paths.channelsXinhai, join(paths.root, 'channels.json'))
})

test('loadFishChannelMap：只认带 key 行；无 key / 空 key / 缺 id 忽略；顶层数组带 key 兼容', async () => {
  const f = put('fish.json', {
    version: 1,
    list: [
      { key: 'qq-group:100', scene: 'group', sessionId: 'c-100' },
      { key: 'qq-private:200', sessionId: 'c-200' },
      { sessionId: 'c-300', scene: 'private' }, // 无 key：fish 不认
      { key: '   ', scene: 'group', sessionId: 'c-400' }, // 空 key：不认
      { key: 'qq-group:500', id: 'c-500', scene: 'group' }, // id 别名
      { key: 'qq-group:600', scene: 'bogus', sessionId: 'c-600' }, // 非法 scene 忽略
      { key: 'qq-group:700', scene: 'group' }, // 缺 sessionId 跳过
      null,
    ],
  })
  const map = await loadFishChannelMap(f)
  assert.equal(map.get('c-100'), 'group')
  assert.equal(map.get('c-200'), 'private')
  assert.equal(map.get('c-500'), 'group')
  assert.equal(map.has('c-300'), false, '无 key 行不得生效')
  assert.equal(map.has('c-400'), false, '空 key 行不得生效')
  assert.equal(map.has('c-600'), false)
  assert.equal(map.size, 3)

  const arr = put('fish-arr.json', [
    { key: 'qq-group:1', sessionId: 'a1', scene: 'group' },
    { sessionId: 'a2', scene: 'private' }, // 无 key：忽略
    null,
  ])
  assert.deepEqual([...(await loadFishChannelMap(arr))], [['a1', 'group']])
})

test('loadChannelMap 旧语义保留：无 key 行也认、缺文件/坏 JSON 静默回空 Map', async () => {
  const f = put('generic.json', {
    version: 1,
    list: [{ sessionId: 'o-1', scene: 'group' }, { scene: 'private' }],
  })
  const map = await loadChannelMap(f)
  assert.equal(map.get('o-1'), 'group')
  assert.equal(map.size, 1)

  const bad = put('generic-bad.json', '{不是json')
  assert.equal((await loadChannelMap(bad)).size, 0)
  assert.equal((await loadChannelMap(join(tmp, 'nope.json'))).size, 0)
})

test('loadChannelMaps：fish(keyed) 先 + 自持覆盖；自持无 key 行可认；无 errors', async () => {
  const fish = put('m-fish.json', {
    version: 1,
    list: [
      { key: 'qq-group:1', scene: 'group', sessionId: 's-f' },
      { key: 'qq-private:2', sessionId: 's-p' },
      { sessionId: 's-nokey', scene: 'group' },
    ],
  })
  const own = put('m-own.json', {
    version: 1,
    list: [
      { sessionId: 's-f', scene: 'private' }, // own 覆盖 fish
      { sessionId: 's-own', scene: 'group' },
    ],
  })
  const r = await loadChannelMaps({ fishFile: fish, ownFile: own })
  assert.deepEqual(r.errors, [])
  assert.equal(r.map.get('s-f'), 'private')
  assert.equal(r.map.get('s-p'), 'private')
  assert.equal(r.map.get('s-own'), 'group')
  assert.equal(r.map.has('s-nokey'), false)
  assert.equal(r.sources.fish.status, 'loaded')
  assert.equal(r.sources.fish.loaded, 2)
  assert.equal(r.sources.fish.ignored, 1)
  assert.equal(r.sources.own.status, 'loaded')
  assert.equal(r.sources.own.loaded, 2)
  assert.equal(r.sources.own.ignored, 0)
})

test('loadChannelMaps：缺文件不算错；own 缺回退 fish；两者皆缺回空', async () => {
  const fish = put('miss-fish.json', {
    version: 1,
    list: [{ key: 'qq-group:1', sessionId: 'a', scene: 'group' }],
  })
  let r = await loadChannelMaps({ fishFile: fish, ownFile: join(tmp, 'no-own.json') })
  assert.deepEqual(r.errors, [])
  assert.equal(r.sources.own.status, 'missing')
  assert.equal(r.map.get('a'), 'group')

  r = await loadChannelMaps({ fishFile: join(tmp, 'no-fish.json'), ownFile: fish })
  assert.deepEqual(r.errors, [])
  assert.equal(r.sources.fish.status, 'missing')
  assert.equal(r.map.get('a'), 'group')

  r = await loadChannelMaps({})
  assert.deepEqual(r.errors, [])
  assert.equal(r.map.size, 0)
  assert.equal(r.sources.fish.status, 'missing')
  assert.equal(r.sources.own.status, 'missing')
})

test('loadChannelMaps：坏 JSON 收进 errors（fish / own 各自一行）且另一侧仍生效，不抛', async () => {
  const bad = put('bad.json', '{not json')
  const good = put('good.json', { version: 1, list: [{ key: 'qq-group:1', sessionId: 'g', scene: 'group' }] })

  const fishBad = await loadChannelMaps({ fishFile: bad, ownFile: good })
  assert.equal(fishBad.errors.length, 1)
  assert.match(fishBad.errors[0], /fish 映射/)
  assert.match(fishBad.errors[0], /JSON 解析失败/)
  assert.equal(fishBad.sources.fish.status, 'error')
  assert.equal(fishBad.sources.own.status, 'loaded')
  assert.equal(fishBad.map.get('g'), 'group')

  const ownBad = await loadChannelMaps({ fishFile: good, ownFile: bad })
  assert.equal(ownBad.errors.length, 1)
  assert.match(ownBad.errors[0], /自持映射/)
  assert.equal(ownBad.sources.own.status, 'error')
  assert.equal(ownBad.map.get('g'), 'group')

  // 合法 JSON 但结构不符（没有 list 数组）也当作坏件，不静默回空。
  const noList = put('no-list.json', '{"version":1}')
  const malformed = await loadChannelMaps({ fishFile: noList, ownFile: join(tmp, 'missing-own2.json') })
  assert.equal(malformed.errors.length, 1)
  assert.match(malformed.errors[0], /结构不符/)
  assert.equal(malformed.sources.fish.status, 'error')
})

test('loadChannelMaps：读失败（目录）记 errors，不抛', async () => {
  const dir = p('a-dir')
  mkdirSync(dir)
  const r = await loadChannelMaps({ fishFile: dir, ownFile: join(tmp, 'missing-own.json') })
  assert.equal(r.errors.length, 1)
  assert.match(r.errors[0], /fish 映射/)
  assert.match(r.errors[0], /读取失败/)
  assert.equal(r.sources.fish.status, 'error')
  assert.equal(r.map.size, 0)
})

test('diag：channels 映射载入状态一行；坏 JSON 进载入错误行', async () => {
  const dbPath = p('diag.db')
  const { db, close } = openDb(dbPath)
  try {
    const fish = put('diag-fish.json', {
      version: 1,
      list: [
        { key: 'qq-group:1', sessionId: 'a', scene: 'group' },
        { sessionId: 'no-key', scene: 'group' },
      ],
    })
    const own = put('diag-own.json', { version: 1, list: [{ sessionId: 'b', scene: 'group' }] })
    const loaded = await loadChannelMaps({ fishFile: fish, ownFile: own })
    const base = {
      paths: { db: dbPath, root: tmp, fishRoot: tmp, dshHome: tmp, cold: join(tmp, 'diag-cold'), logs: join(tmp, 'diag-logs') },
      features: FEATURES_ALL_OFF,
    }
    const budget = () => new BudgetTracker(DEFAULTS.budget)
    const ok = runAction(db, 'diag', {}, budget(), { ...base, channelLoad: loaded })
    assert.equal(ok.ok, true)
    assert.match(ok.text, /渠道映射（channels）：fish 已载 1 条（忽略 1 行） · 自持 已载 1 条/)
    assert.doesNotMatch(ok.text, /载入错误/)

    const bad = put('diag-bad.json', '{oops')
    const failed = await loadChannelMaps({ fishFile: bad, ownFile: own })
    const res = runAction(db, 'diag', {}, budget(), { ...base, channelLoad: failed })
    assert.match(res.text, /渠道映射（channels）：fish 载入失败 · 自持 已载 1 条；载入错误：fish 映射/)
    assert.match(res.text, /JSON 解析失败/)
  } finally {
    close()
  }
})

test('importAll：默认 channels 走 fish keyed + 自持合并（own 覆盖；fish 无 key 不生效）', async () => {
  const fish = put('ia-fish.json', {
    version: 1,
    list: [
      { key: 'qq-group:1', sessionId: 's-f', scene: 'group' },
      { sessionId: 's-nokey', scene: 'group' },
    ],
  })
  const own = put('ia-own.json', {
    version: 1,
    list: [
      { sessionId: 's-f', scene: 'private' },
      { sessionId: 's-o', scene: 'group' },
    ],
  })
  const seen = []
  const res = await importAll({
    paths: { dshHome: join(tmp, 'ia-dsh'), cold: join(tmp, 'ia-cold'), fishRoot: tmp, channels: fish, channelsXinhai: own },
    listFiles: async () => [{ id: 's-f', file: '/s/s-f', size: 1, mtimeMs: 0 }],
    copyFile: async (file) => ({ copy: file, sha256: 'x' }),
    captureRaw: () => ({ ok: true, record: { sha256: 'x' } }),
    ingest: async (_file, meta) => {
      seen.push(meta.channelMap)
      return { session: { id: meta.id }, frames: [], stats: { injections: 0, badLines: 0 } }
    },
    writeThinking: async () => null,
    write: () => ({ frames: 0, entries: 1, thinkingShell: 0, terms: 0 }),
    features: FEATURES_ALL_OFF,
    isSessionErasureBlocked: () => false,
  })
  assert.equal(res.ok, true)
  assert.equal(seen.length, 1)
  assert.equal(seen[0].get('s-f'), 'private')
  assert.equal(seen[0].get('s-o'), 'group')
  assert.equal(seen[0].has('s-nokey'), false)
})

test('S4-4 集成：apply 读 fish 只读 + 自持；坏 fish JSON 在面板 diag 可见且不改写文件', async () => {
  const root = p('integ')
  const fishRoot = join(root, 'fish')
  const xinhai = join(root, 'xinhai')
  const dshHome = join(root, 'dsh')
  mkdirSync(fishRoot, { recursive: true })
  mkdirSync(xinhai, { recursive: true })
  mkdirSync(dshHome, { recursive: true })
  const fishFile = join(fishRoot, 'channels.json')
  const ownFile = join(xinhai, 'channels.json')
  const fishRaw = '{坏JSON'
  const ownRaw = JSON.stringify({ version: 1, list: [{ sessionId: 's-own', scene: 'group' }] })
  writeFileSync(fishFile, fishRaw, 'utf8')
  writeFileSync(ownFile, ownRaw, 'utf8')

  const ctx = {
    logger: { warn() {}, info() {}, error() {} },
    tools: { register() {} },
  }
  const prevDshHome = process.env.DSH_HOME
  let app
  process.env.DSH_HOME = join(root, 'state-home')
  try {
    app = apply(ctx, { fishRoot, dataDir: xinhai, dshHome, features: FEATURES_ALL_OFF })
  } finally {
    if (prevDshHome === undefined) delete process.env.DSH_HOME
    else process.env.DSH_HOME = prevDshHome
  }
  try {
    const diag = await app.adminAction('diag', {})
    assert.equal(diag.ok, true)
    assert.match(diag.text, /渠道映射（channels）：fish 载入失败 · 自持 已载 1 条；载入错误：fish 映射/)
    assert.match(diag.text, /JSON 解析失败/)
    assert.equal(readFileSync(fishFile, 'utf8'), fishRaw, 'fish channels.json 必须只读、不得改写')
    assert.equal(readFileSync(ownFile, 'utf8'), ownRaw, '自持文件首版只读、不得改写')
  } finally {
    app.close()
  }
})
