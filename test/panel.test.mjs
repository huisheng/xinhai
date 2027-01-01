/**
 * panel.test.mjs —— 面板后端：白名单、覆盖层合并、回环校验、只读快照口径。
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, rmSync, readFileSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DEFAULTS, resolveConfig , FEATURES_ALL_OFF } from '../lib/store/config.js'
import {
  FileStore, deepMerge, isAllowedPath, isAdmitted, isSameOrigin, buildState, registerRoutes, pkg, VERSION,
} from '../lib/zhongshu/ui/panel.js'
import { resolvePaths } from '../lib/store/config.js'

test('VERSION：读到根 package.json 版本，不回退 0.0.0', () => {
  const manifest = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8'))
  assert.equal(VERSION, manifest.version)
  assert.notEqual(VERSION, '0.0.0')
})

test('白名单：日常档 / 进阶档可写，焊死项与路径键拒收', () => {
  assert.equal(isAllowedPath('features.recallEnabled'), true)
  assert.equal(isAllowedPath('budget.resultLimit'), true)
  assert.equal(isAllowedPath('relevance.fusion.phrase'), true)
  assert.equal(isAllowedPath('relevance.identity.owner'), true)
  assert.equal(isAllowedPath('relevance.bm25.k1'), true)
  assert.equal(isAllowedPath('custom.stopSingle'), true)

  // 焊死 / 不开放段：自动采集开关、库路径、注入句柄、延迟回填。
  assert.equal(isAllowedPath('autoCollect.onCompaction'), false)
  assert.equal(isAllowedPath('autoCollect.gc.autoGcEnabled'), false)
  assert.equal(isAllowedPath('paths.db'), false)
  assert.equal(isAllowedPath('openStore'), false)
  assert.equal(isAllowedPath('reclusterDelayMs'), false)
  assert.equal(isAllowedPath('features.notAKey'), false)
  assert.equal(isAllowedPath(''), false)
  assert.equal(isAllowedPath('relevance'), false)
  assert.equal(isAllowedPath('recall.tauDays'), false)
  assert.equal(isAllowedPath('budget.thinking'), false)
})

test('deepMerge：覆盖层逐层盖到部署默认，不丢未覆盖段', () => {
  const base = { budget: { resultLimit: 20, listClip: 60 } }
  const override = { budget: { listClip: 90 } }
  const out = deepMerge(base, override)
  assert.equal(out.budget.resultLimit, 20)
  assert.equal(out.budget.listClip, 90)
  // 入参不被改写。
  assert.equal(base.budget.listClip, 60)
})

test('isAdmitted：只放行回环主机，跨源主机拒收', () => {
  const admit = (host) => isAdmitted({ headers: { host } })
  assert.equal(admit('localhost'), true)
  assert.equal(admit('localhost:5173'), true)
  assert.equal(admit('127.0.0.1:3000'), true)
  assert.equal(admit('[::1]'), true)
  assert.equal(admit('example.com'), false)
  assert.equal(admit('192.168.1.8'), false)
  assert.equal(admit(''), false)
  assert.equal(admit(undefined), false)
})

test('isSameOrigin：同源 Origin / Referer 放行，跨站与 cross-site 拒；无头直连放行', () => {
  const check = (headers) => isSameOrigin({ headers })
  // 同源 Origin。
  assert.equal(check({ host: '127.0.0.1:3000', origin: 'http://127.0.0.1:3000' }), true)
  // 跨站 Origin。
  assert.equal(check({ host: '127.0.0.1:3000', origin: 'http://example.com' }), false)
  // sec-fetch-site 标记跨站。
  assert.equal(check({ host: '127.0.0.1:3000', 'sec-fetch-site': 'cross-site' }), false)
  // 同源 Referer 回落。
  assert.equal(check({ host: 'localhost:5173', referer: 'http://localhost:5173/settings' }), true)
  // 异源 Referer。
  assert.equal(check({ host: 'localhost:5173', referer: 'http://evil.example/a' }), false)
  // 无 Origin / Referer（curl / 内部直连）放行。
  assert.equal(check({ host: '127.0.0.1:3000' }), true)
})

test('FileStore：坏 settings 不当空对象——读会报错，写也不覆盖原文件', async () => {
  const dir = mkdtempSync(join(tmpdir(), `xinhai-panel-bad-${pkg}-`))
  try {
    const file = join(dir, 'settings.json')
    writeFileSync(file, '{"budget": {"resultLimit": 7}, 这里坏了', 'utf8')
    const store = new FileStore({ dir, file: 'settings.json' })
    await assert.rejects(() => store.read(), /无法解析/)
    await assert.rejects(() => store.mutate((cur) => ({ ...cur, features: { recallEnabled: true } })), /无法解析/)
    // 原文件一个字节都不该被改掉（否则面板点一下保存就只剩一个键）
    assert.match(readFileSync(file, 'utf8'), /这里坏了/)
    assert.match(readFileSync(file, 'utf8'), /"resultLimit": 7/)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('FileStore：文件不存在仍按空覆盖层处理（还没从面板改过）', async () => {
  const dir = mkdtempSync(join(tmpdir(), `xinhai-panel-empty-${pkg}-`))
  try {
    const store = new FileStore({ dir, file: 'settings.json' })
    assert.deepEqual(await store.read(), {})
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('FileStore：串行读写覆盖层，value=null 删除该键回落默认', async () => {
  const dir = mkdtempSync(join(tmpdir(), `xinhai-panel-${pkg}-`))
  try {
    const store = new FileStore({ dir, file: 'settings.json' })
    await store.mutate((cur) => ({ ...cur, budget: { resultLimit: 10 } }))
    await store.mutate((cur) => ({ ...cur, features: { recallEnabled: true } }))
    let layer = await store.read()
    assert.equal(layer.budget.resultLimit, 10)
    assert.equal(layer.features.recallEnabled, true)

    // 删除覆盖键：深路径置回 undefined 后由 resolveConfig 回落部署默认。
    await store.mutate((cur) => {
      delete cur.features?.recallEnabled
      return cur
    })
    layer = await store.read()
    assert.equal(layer.features?.recallEnabled, undefined)
    assert.equal(layer.budget.resultLimit, 10)

    const onDisk = JSON.parse(readFileSync(join(dir, 'settings.json'), 'utf8'))
    assert.equal(onDisk.budget.resultLimit, 10)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('前端面板会写的路径全部在白名单内', () => {
  const frontPaths = [
    // features 键（按 FEATURES_ALL_OFF 实际枚举）
    ...Object.keys(FEATURES_ALL_OFF).map((k) => `features.${k}`),
    // budget 键（按 DEFAULTS.budget 实际枚举）
    ...Object.keys(DEFAULTS.budget).map((k) => `budget.${k}`),
    // relevance 日常 + 进阶标量
    'relevance.minScore', 'relevance.relaxFactor', 'relevance.phraseIdfFloor',
    'relevance.coverageDemoteLambda', 'relevance.weakBand', 'relevance.marginGap',
    'relevance.coverageTagFloor',
    ...Object.keys(DEFAULTS.relevance.fusion).map((k) => `relevance.fusion.${k}`),
    ...Object.keys(DEFAULTS.relevance.identity).map((k) => `relevance.identity.${k}`),
    ...Object.keys(DEFAULTS.relevance.bm25).map((k) => `relevance.bm25.${k}`),
    'custom.stopSingle', 'custom.synonyms', 'custom.aliases',
    'audience.whitelist', 'audience.blacklist',
  ]
  for (const p of frontPaths) assert.equal(isAllowedPath(p), true, `白名单应收录 ${p}`)
})

test('buildState：只读快照给计数 / 路径存在性 / 生效与默认值，不带原文身份字段', () => {
  const dir = mkdtempSync(join(tmpdir(), `xinhai-state-${pkg}-`))
  try {
    const wiring = {
      cfg: resolveConfig({}),
      paths: resolvePaths({ dataDir: dir, dshHome: dir }),
      store: null,
      storeReason: '',
      registeredTools: [],
      layer: {},
    }
    const state = buildState(wiring)
    assert.equal(state.ok, true)
    assert.equal(state.plugin.name, pkg)
    assert.deepEqual(Object.keys(state.effective).sort(), [
      'audience', 'autoCollect', 'budget', 'custom', 'features', 'relevance',
    ])
    assert.equal(state.effective.budget.resultLimit, state.defaults.budget.resultLimit)
    assert.ok(state.whitelist.includes('features.recallEnabled'))
    assert.ok(!state.whitelist.includes('autoCollect.onCompaction'))
    assert.deepEqual(state.patchIgnored, [], '默认没有 patch 忽略项')
    const ignored = buildState({ ...wiring, patchIgnored: ['features.recallEnabled'] })
    assert.deepEqual(ignored.patchIgnored, ['features.recallEnabled'], '诊断快照列出 patch 被忽略的键')

    // 库段：只有计数与路径布尔，无原文 / 昵称 / userId / 会话 id。
    assert.equal(typeof state.db.entries, 'number')
    assert.equal(typeof state.db.frames, 'number')
    assert.equal(typeof state.db.sessions, 'number')
    assert.equal(typeof state.db.entities, 'number')
    assert.equal(typeof state.db.paths.db, 'boolean')
    // 阶段 5（T-167）：paths 增加 index（索引独立库路径）。
    assert.deepEqual(Object.keys(state.db.paths).sort(), [
      'cold', 'db', 'dshHome', 'fishRoot', 'index', 'logs', 'root',
    ])
    const serialized = JSON.stringify(state)
    for (const leak of ['userId', 'nickname', 'sessionId', 'content', 'text']) {
      assert.ok(!serialized.includes(`"${leak}"`), `快照不应泄露字段 ${leak}`)
    }
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

/** 造一个最小 req/res：request 要能 async 迭代出 body，response 收状态码与 JSON 串。 */
function fakeReq(body, headers = {}) {
  const chunks = [Buffer.from(body, 'utf8')]
  return {
    method: 'POST',
    headers: { host: '127.0.0.1:5173', 'content-type': 'application/json', ...headers },
    async *[Symbol.asyncIterator]() {
      for (const c of chunks) yield c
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

/** 本机 webServer 只用到 register({kind,path,auth,handler})；这里按 path 存 handler。 */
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

test('registerRoutes：未 inject webServer 时绕过 Cordis 代理抛错，改走 ctx.get 挂上路由', () => {
  const specs = []
  const server = { register(spec) { specs.push(spec); return () => {} } }
  const ctx = { get: (name) => (name === 'webServer' ? server : undefined) }
  Object.defineProperty(ctx, 'webServer', {
    get() { throw new Error('cannot get property "webServer" without inject') },
  })
  const off = registerRoutes(ctx, { logger: {} })
  assert.equal(typeof off, 'function')
  const paths = specs.map((s) => s.path)
  for (const path of [
    '/api/dsh-fish-xinhai/state',
    '/api/dsh-fish-xinhai/settings',
    '/api/dsh-fish-xinhai/action',
    '/api/dsh-fish-xinhai/channels',
    '/api/dsh-fish-xinhai/bench',
  ]) assert.ok(paths.includes(path), `应挂上 ${path}`)
  assert.ok(specs.every((s) => s.kind === 'exact' && s.auth === 'required' && typeof s.handler === 'function'))
  off()
})

test('P1-1：面板保存设置走 settings 覆盖层，不再 500（帧库 store 没有 mutate）', async () => {
  const dir = mkdtempSync(join(tmpdir(), `xinhai-panel-post-${pkg}-`))
  try {
    const server = fakeServer()
    const wiring = {
      cfg: resolveConfig({}),
      paths: resolvePaths({ dataDir: dir, dshHome: dir }),
      store: { db: null }, // 帧库 store：故意不带 mutate，复现原报错条件
      storeReason: '',
      registeredTools: [],
      layer: {},
      fileStore: new FileStore({ dir, file: 'settings.json' }),
      reload: null,
      logger: {},
    }
    let reloaded = 0
    wiring.reload = () => { reloaded++ }

    const off = registerRoutes({ webServer: server }, wiring)
    assert.equal(typeof off, 'function')
    const handler = server.routes.get('/api/dsh-fish-xinhai/settings')
    assert.equal(typeof handler, 'function')

    const res = fakeRes()
    await handler(fakeReq(JSON.stringify({ path: 'features.recallEnabled', value: true })), res)
    assert.equal(res.out.status, 200, res.out.body)

    const onDisk = JSON.parse(readFileSync(join(dir, 'settings.json'), 'utf8'))
    assert.equal(onDisk.features.recallEnabled, true)
    assert.equal(wiring.layer?.features?.recallEnabled, true)
    assert.equal(reloaded, 1, '保存后要重算生效配置')

    // 未就绪时给明确 500，不是 TypeError 五百。
    const noStore = fakeRes()
    const wiring2 = { ...wiring, fileStore: null }
    registerRoutes({ webServer: server }, wiring2)
    await server.routes.get('/api/dsh-fish-xinhai/settings')(
      fakeReq(JSON.stringify({ path: 'features.recallEnabled', value: false })),
      noStore,
    )
    assert.equal(noStore.out.status, 500)
    assert.match(noStore.out.body, /配置写入未就绪/)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('P3-1：/bench 回环同源抽检；GET 摘要，POST 抽题/判题，原句不混进 /state', async () => {
  const dir = mkdtempSync(join(tmpdir(), `xinhai-panel-bench-${pkg}-`))
  try {
    mkdirSync(join(dir, 'bench-review'), { recursive: true })
    writeFileSync(join(dir, 'bench-review', 'bank.json'), JSON.stringify({
      schema: 'xinhai-bench-review-bank/1',
      items: [{
        id: 'P-1', kind: 'positive', query: '只应出现在抽检接口的原句', category: '短查询',
        note: '机标·测试', expect: { sessionId: 'session-1' },
      }],
    }), 'utf8')
    const server = fakeServer()
    const wiring = {
      cfg: resolveConfig({}),
      paths: resolvePaths({ dataDir: dir, dshHome: dir }),
      store: { db: null },
      storeReason: '',
      registeredTools: [],
      layer: {},
      fileStore: new FileStore({ dir, file: 'settings.json' }),
      reload: null,
      logger: {},
    }
    registerRoutes({ webServer: server }, wiring)
    const handler = server.routes.get('/api/dsh-fish-xinhai/bench')
    assert.equal(typeof handler, 'function')

    const getRes = fakeRes()
    await handler({ method: 'GET', headers: { host: '127.0.0.1:5173' } }, getRes)
    assert.equal(getRes.out.status, 200, getRes.out.body)
    const initial = JSON.parse(getRes.out.body)
    assert.equal(initial.ok, true)
    assert.equal(initial.ready, true)
    assert.equal(initial.summary.total, 1)
    assert.equal(initial.item, null)

    const drawRes = fakeRes()
    await handler(fakeReq(JSON.stringify({ action: 'draw', size: 10 })), drawRes)
    assert.equal(drawRes.out.status, 200, drawRes.out.body)
    const drawn = JSON.parse(drawRes.out.body)
    assert.equal(drawn.item.id, 'P-1')
    assert.equal(drawn.item.contextUnavailable, true)

    const judgeRes = fakeRes()
    await handler(fakeReq(JSON.stringify({ action: 'judge', id: 'P-1', verdict: 'agree' })), judgeRes)
    assert.equal(judgeRes.out.status, 200, judgeRes.out.body)
    const judged = JSON.parse(judgeRes.out.body)
    assert.equal(judged.summary.reviewed, 1)
    assert.equal(judged.summary.agree, 1)

    // 跨站 Origin 被拒；GET 快照不混入抽检原句。
    const crossRes = fakeRes()
    await handler({ method: 'GET', headers: { host: '127.0.0.1:5173', origin: 'http://evil.example' } }, crossRes)
    assert.equal(crossRes.out.status, 403)
    const state = JSON.stringify(buildState(wiring))
    assert.equal(state.includes('只应出现在抽检接口的原句'), false)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})
