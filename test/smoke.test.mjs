/**
 * smoke.test.mjs —— 骨架冒烟：入口能挂载、帧库能建表、工具能调用、库缺失能静默降级。
 */

import { test, before, after, beforeEach } from 'node:test'
import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve, sep } from 'node:path'
import { apply, name, featFingerprint, timingFingerprint, boundaryFingerprint } from '../lib/zhongshu/index.js'
import { openDb } from '../lib/store/raw/db/db.js'
import { parseSession } from '../lib/store/hinge/process/parse.js'
import { ingestSession } from '../lib/store/hinge/index.js'
import { DEFAULTS, resolveConfig, ALL_FEATURES_ON , FEATURES_ALL_OFF } from '../lib/store/config.js'
import { stateDirectory } from '../lib/store/index.js'

let tmp
before(() => {
  tmp = mkdtempSync(join(tmpdir(), 'xinhai-smoke-'))
  // 不经预加载直接跑本文件时也自保：把状态目录与数据根固定到本次临时目录，绝不碰现役。
  process.env.DSH_HOME = join(tmp, 'dsh-home')
  process.env.DSH_FISH_HOME = join(tmp, 'dsh-fish')
  mkdirSync(process.env.DSH_HOME, { recursive: true })
})
beforeEach(() => {
  const dir = stateDirectory()
  const base = resolve(tmp)
  if (resolve(dir) !== base && !resolve(dir).startsWith(base + sep)) {
    throw new Error(`smoke 测试隔离失效，拒绝清理：${dir}`)
  }
  for (const suffix of ['', '.bak', '.patch-migrate.bak']) rmSync(join(dir, `settings.json${suffix}`), { force: true })
})
after(() => {
  rmSync(tmp, { recursive: true, force: true })
})

/** 主人侧执行上下文（私有桥前缀 → 场景 private → owner）；S4-2 后无 exec 的 tool 调用默认 fail-closed 成 guest 拒答。 */
const ownerExec = {
  agent: {
    session: {
      id: 'qqb-p-smoke',
      header: { id: 'qqb-p-smoke', cwd: 'C:/x', agentPreset: 'standard', identity: 'owner' },
    },
  },
}

function mockCtx() {
  const registered = []
  const ctx = {
    logger: { warn() {}, info() {}, error() {} },
    tools: {
      register(def) {
        registered.push(def)
      },
    },
    _registered: registered,
  }
  return ctx
}

test('插件名与入口导出', () => {
  assert.equal(name, 'fish-xinhai')
})

test('挂载后注册 xh_suliu 工具，execute 返回占位且不抛错', async () => {
  const ctx = mockCtx()
  const app = apply(ctx, { dataDir: join(tmp, 'fish'), features: ALL_FEATURES_ON })

  const def = ctx._registered.find((d) => d.name === 'xh_suliu')
  assert.ok(def, '应注册 xh_suliu')
  assert.ok(typeof def.execute === 'function')

  const out = await def.execute({ action: 'list', limit: 5 }, ownerExec)
  assert.equal(out.ok, true)
  assert.ok(out.text.includes('心海'))
  assert.match(out.text, /耗时 \d+ms|耗时 \d+\.\d+s/)
  app.close()
})

test('帧库表已建好', () => {
  const { db, close } = openDb(join(tmp, 'fish', 'frames.db'))
  const namesIn = (schema) => db
    .prepare(`SELECT name FROM ${schema}.sqlite_master WHERE type='table' ORDER BY name`)
    .all()
    .map((r) => r.name)
  const rows = namesIn('main')
  for (const table of [
    'frames',
    'entries',
    'sidecar',
    'recalls',
    'query_log',
    'ingest_batches',
  ]) {
    assert.ok(rows.includes(table), `缺表 ${table}`)
  }
  // 阶段 5（T-167）：派生索引表住同目录 index.db（别名 ix）。
  const ixRows = namesIn('ix')
  for (const table of ['entities', 'terms', 'trigrams', 'block_notes', 'index_meta']) {
    assert.ok(ixRows.includes(table), `缺索引表 ${table}`)
  }
  close()
})

test('库不可用时 execute 静默降级，不抛错', async () => {
  const ctx = mockCtx()
  const app = apply(ctx, {
    openStore: () => {
      throw new Error('boom')
    },
    features: ALL_FEATURES_ON,
  })
  const def = ctx._registered[0]
  const out = await def.execute({ action: 'find', query: '测试' })
  assert.equal(out.ok, false)
  assert.ok(out.note.length > 0)
  app.close()
})

test('resolveConfig：缺项回退默认，合法覆盖生效，非法值回退默认，兼容 xinhai 包裹', () => {
  // 无覆盖：全部取 DEFAULTS。
  const base = resolveConfig({})
  assert.deepEqual(base.budget, DEFAULTS.budget)
  assert.deepEqual(base.relevance, DEFAULTS.relevance)
  assert.equal(Object.hasOwn(base, 'recall'), false)
  assert.equal(Object.hasOwn(DEFAULTS.budget, 'thinking'), false)

  // 平铺覆盖：只改给定键，其余保留默认。
  const mixed = resolveConfig({ budget: { find: 999 }, relevance: { minScore: 0.3 } })
  assert.equal(mixed.budget.find, 999)
  assert.equal(mixed.budget.list, DEFAULTS.budget.list)
  assert.equal(mixed.relevance.minScore, 0.3)
  assert.equal(mixed.relevance.satK, DEFAULTS.relevance.satK)

  // 非法值（NaN / 字符串）回退默认。
  const bad = resolveConfig({ budget: { read: 'abc' } })
  assert.equal(bad.budget.read, DEFAULTS.budget.read)

  // 旧 recall 覆盖键不再出现在解析结果里（没有运行时消费者）。
  const legacy = resolveConfig({ recall: { tauDays: 7 } })
  assert.equal(Object.hasOwn(legacy, 'recall'), false)

  // 嵌套打分参数覆盖：bm25 / fusion / identity 逐项回退默认，非法值回退默认项。
  const tuned = resolveConfig({
    relevance: { bm25: { k1: 2.2 }, fusion: { tag: 0.9 }, identity: { owner: 1.5 } },
  })
  assert.equal(tuned.relevance.bm25.k1, 2.2)
  assert.equal(tuned.relevance.bm25.b, DEFAULTS.relevance.bm25.b)
  assert.equal(tuned.relevance.fusion.tag, 0.9)
  assert.equal(tuned.relevance.fusion.trigram, DEFAULTS.relevance.fusion.trigram)
  assert.equal(tuned.relevance.identity.owner, 1.5)
  assert.equal(tuned.relevance.identity.model, DEFAULTS.relevance.identity.model)
  const badNested = resolveConfig({ relevance: { bm25: { k1: 'x' } } })
  assert.equal(badNested.relevance.bm25.k1, DEFAULTS.relevance.bm25.k1)

  // features 出厂即全开（2026-12-20 自用口径）；例外是两项未做基线验证的收紧开关与 S4-2 默认关的 fail-open 放宽开关。
  const OFF_BY_DEFAULT = new Set(['tagStopwordFloorEnabled', 'tagMultiCharOnlyEnabled', 'audienceNoCtxOwnerEnabled', 'recallBoostEnabled', 'usageLogEnabled'])
  const baseFeat = resolveConfig({}).features
  for (const key of Object.keys(FEATURES_ALL_OFF)) {
    assert.equal(baseFeat[key], !OFF_BY_DEFAULT.has(key), `${key} 出厂应为${OFF_BY_DEFAULT.has(key) ? '关闭' : '开启'}`)
  }
  const on = resolveConfig({ features: { recallEnabled: 'true', entitiesEnabled: 1 } }).features
  assert.equal(on.recallEnabled, true)
  assert.equal(on.entitiesEnabled, true, '非 true / "true" 的合法值以外，回退默认值（出厂开则仍是开）')
  const off = resolveConfig({ features: { recallEnabled: 'false' } }).features
  assert.equal(off.recallEnabled, false, '显式 false 能关掉出厂开着的开关')
  const wrappedFeat = resolveConfig({ xinhai: { features: { clusterEnabled: true } } }).features
  assert.equal(wrappedFeat.clusterEnabled, true)
})

test('collect 撤出本体工具面；面板通道可执行采集，独立写库工具不再注册', async () => {
  const ctx = mockCtx()
  const app = apply(ctx, {
    dataDir: join(tmp, 'collect'),
    dshHome: join(tmp, 'empty-dsh'),
    features: ALL_FEATURES_ON,
  })
  assert.equal(ctx._registered.find((d) => d.name === 'her_xinhai_collect'), undefined, '独立写库工具不应再注册')
  const def = ctx._registered.find((d) => d.name === 'xh_suliu')
  assert.ok(def, '应注册 xh_suliu')
  // 本体工具面：collect 属管理动作，直接拦，本体调不动。
  const toolOut = await def.execute({ action: 'collect' })
  assert.equal(toolOut.ok, false)
  assert.match(toolOut.note, /面板|命令行|工具面/)
  // 面板主人通道：空目录跑通汇总，不抛错。
  const panelOut = await app.adminAction('collect', {})
  assert.equal(panelOut.ok, true)
  assert.ok(panelOut.text.includes('采集完成'))
  app.close()
})

test('collect 指定 session 但无流水时返回未命中提示（面板通道）', async () => {
  const ctx = mockCtx()
  const app = apply(ctx, {
    dataDir: join(tmp, 'collect2'),
    dshHome: join(tmp, 'empty-dsh2'),
    features: ALL_FEATURES_ON,
  })
  const out = await app.adminAction('collect', { session: 'nope-session' })
  assert.equal(out.ok, false)
  assert.ok(out.note.includes('没找到'))
  app.close()
})

test('effect 注册关停：传工厂函数，装载后句柄保持打开，停用才关库', async () => {
  const disposers = []
  const ctx = mockCtx()
  // 模拟 cordis：effect 立即调用传入的工厂，把返回值登记为停用 disposer。
  ctx.effect = (fn) => {
    const disposer = fn()
    if (typeof disposer === 'function') disposers.push(disposer)
  }
  const app = apply(ctx, { dataDir: join(tmp, 'effect'), features: ALL_FEATURES_ON })
  assert.equal(disposers.length, 1)
  assert.equal(typeof disposers[0], 'function')

  const def = ctx._registered.find((d) => d.name === 'xh_suliu')
  const out = await def.execute({ action: 'list', limit: 3 }, ownerExec)
  assert.equal(out.ok, true, '装载后句柄应仍打开，不应 database is not open')

  // 停用 disposer 后旧句柄关闭；下次调用由自愈兜底探测失效并重开，仍可用。
  disposers[0]()
  const out2 = await def.execute({ action: 'list', limit: 3 }, ownerExec)
  assert.equal(out2.ok, true, '句柄失效后应自愈重开，不应直接降级')
  app.close()
})

test('出厂即装：不传 features 也注册检索工具（自用口径全开）', () => {
  const ctx = mockCtx()
  const app = apply(ctx, { dataDir: join(tmp, 'off') })
  assert.ok(ctx._registered.find((d) => d.name === 'xh_suliu'), '出厂应注册检索工具')
  assert.equal(ctx._registered.find((d) => d.name === 'her_xinhai_collect'), undefined, '独立写库工具始终不注册')
  app.close()
})

test('显式全关：不注册检索工具，入口按配置关停', () => {
  const ctx = mockCtx()
  const app = apply(ctx, { dataDir: join(tmp, 'off-all'), features: FEATURES_ALL_OFF })
  assert.equal(ctx._registered.find((d) => d.name === 'xh_suliu'), undefined)
  assert.equal(ctx._registered.find((d) => d.name === 'her_xinhai_collect'), undefined)
  app.close()
})

test('入口单项：只开检索时注册 xh_suliu，不出现独立写库工具', () => {
  const ctx = mockCtx()
  const app = apply(ctx, {
    dataDir: join(tmp, 'recall-only'),
    features: { recallEnabled: true },
  })
  assert.ok(ctx._registered.find((d) => d.name === 'xh_suliu'), '应注册检索工具')
  assert.equal(ctx._registered.find((d) => d.name === 'her_xinhai_collect'), undefined)
  app.close()
})

test('展示开关 latencyLineEnabled 关：检索出口不挂耗时行', async () => {
  const ctx = mockCtx()
  const app = apply(ctx, {
    dataDir: join(tmp, 'latency-off'),
    features: { recallEnabled: true, latencyLineEnabled: false },
  })
  const def = ctx._registered.find((d) => d.name === 'xh_suliu')
  const out = await def.execute({ action: 'list', limit: 5 }, ownerExec)
  assert.equal(out.ok, true)
  assert.doesNotMatch(out.text, /（耗时/)
  app.close()
})

test('展示开关 latencyLineEnabled 单项开：出口末尾挂耗时行', async () => {
  const ctx = mockCtx()
  const app = apply(ctx, {
    dataDir: join(tmp, 'latency-on'),
    features: { recallEnabled: true, latencyLineEnabled: true },
  })
  const def = ctx._registered.find((d) => d.name === 'xh_suliu')
  const out = await def.execute({ action: 'list', limit: 5 }, ownerExec)
  assert.equal(out.ok, true)
  assert.match(out.text, /耗时 \d+ms|耗时 \d+\.\d+s/)
  app.close()
})

test('写库门：本体工具面通道拦采集（含群外人）；面板主人通道无上下文放行', async () => {
  const ctx = mockCtx()
  const app = apply(ctx, {
    dataDir: join(tmp, 'collect-gate'),
    dshHome: join(tmp, 'empty-gate'),
    features: ALL_FEATURES_ON,
  })
  const def = ctx._registered.find((d) => d.name === 'xh_suliu')
  const groupExec = { session: { id: 'qqb-g-100', header: { id: 'qqb-g-100' }, source: { kind: 'group' } } }
  const guestOut = await def.execute({ action: 'collect' }, groupExec)
  assert.equal(guestOut.ok, false)
  assert.match(guestOut.note, /面板|命令行|工具面/)

  // 面板 / 后台主人通道不传群外人受众，按主人侧放行。
  const bgOut = await app.adminAction('collect', {})
  assert.ok(bgOut.ok, '面板主人通道无上下文应放行')
  app.close()
})

test('P1-2：工具 schema 不暴露 cwd 与管理动作参数，外人侧传入目录被强制收回', async () => {
  const ctx = mockCtx()
  const app = apply(ctx, { dataDir: join(tmp, 'schema-clean'), features: ALL_FEATURES_ON })
  const def = ctx._registered.find((d) => d.name === 'xh_suliu')
  const props = Object.keys(def.parameters.properties).sort()
  assert.deepEqual(props, [
    'action', 'around', 'block', 'detail', 'entry', 'from', 'kind', 'limit', 'offset', 'order', 'query',
    'session', 'since', 'thinking', 'to', 'until',
  ])
  for (const dead of ['cwd', 'allWorkspaces', 'batchSize', 'refresh', 'olderThan', 'maxBytesMb', 'withEntries', 'confirm', 'vacuum']) {
    assert.equal(def.parameters.properties[dead], undefined, `${dead} 不应再暴露`)
  }

  // 外人侧：哪怕 args 里带 cwd / allWorkspaces，也只按当前会话目录翻。
  const guestExec = {
    session: { id: 'qqb-g-777', header: { id: 'qqb-g-777', cwd: 'C:/x/群七' }, source: { kind: 'group' } },
  }
  const out = await def.execute({ action: 'list', limit: 3, cwd: 'C:/x/别人的目录', allWorkspaces: true }, guestExec)
  assert.equal(out.ok, true)
  assert.doesNotMatch(out.text, /别人的目录/, '外人侧不许认传入目录')
  assert.doesNotMatch(out.text, /群七\/.*别人的/, '应受当前目录限制')
  app.close()
})

test('T-158：工具参数误传 allWorkspaces 不扩大范围，跨区只由配置 workspace.allWorkspaces 决定', async () => {
  const dataDir = join(tmp, 'ws-cfg')
  const ctx = mockCtx()
  const app = apply(ctx, { dataDir, features: ALL_FEATURES_ON })
  const def = ctx._registered.find((d) => d.name === 'xh_suliu')
  // 往这个库里塞一条别的目录（C:/y）的会话：主人侧当前目录是 C:/x，默认不该看见它。
  {
    const { db, close } = openDb(join(dataDir, 'frames.db'))
    try {
      const text = [
        { type: 'session', id: 'session-elsewhere', createdAt: 1733452800000, cwd: 'C:/y', agentPreset: 'desktop', data: {} },
        { type: 'turn/start', seq: 1, time: 1733452800000, data: { turn: 1 } },
        {
          type: 'user/message', seq: 2, time: 1733452801000,
          data: { source: { kind: 'user' }, content: [{ type: 'text', text: '别处目录的独有记号鲸落' }] },
        },
      ].map((o) => JSON.stringify(o)).join('\n')
      ingestSession(db, parseSession(text, { id: 'session-elsewhere' }))
    } finally {
      close()
    }
  }
  const ownerHere = { agent: { session: { header: { id: 'qqb-p-owner', cwd: 'C:/x', identity: 'owner' } } } }
  const limited = await def.execute({ action: 'list', allWorkspaces: true, limit: 10 }, ownerHere)
  assert.equal(limited.ok, true)
  assert.doesNotMatch(limited.text, /鲸落/, '参数里的 allWorkspaces 已不生效，不该跨区')

  // 同一个工具，配置里打开 workspace.allWorkspaces 才真的跨区。
  const ctx2 = mockCtx()
  const app2 = apply(ctx2, { dataDir, features: ALL_FEATURES_ON, workspace: { allWorkspaces: true } })
  const def2 = ctx2._registered.find((d) => d.name === 'xh_suliu')
  const crossed = await def2.execute({ action: 'list', limit: 10 }, ownerHere)
  assert.equal(crossed.ok, true)
  assert.match(crossed.text, /鲸落/, '配置项 open 后主人侧应能跨区')
  app2.close()
  app.close()
})

test('GLM-1：工具参数误传 cwd / 内部键不扩大范围，目录与通道只认 exec 与装配值', async () => {
  const dataDir = join(tmp, 'ws-inject')
  const ctx = mockCtx()
  const app = apply(ctx, { dataDir, features: ALL_FEATURES_ON })
  const def = ctx._registered.find((d) => d.name === 'xh_suliu')
  {
    const { db, close } = openDb(join(dataDir, 'frames.db'))
    try {
      const text = [
        { type: 'session', id: 'session-elsewhere', createdAt: 1733452800000, cwd: 'C:/y', agentPreset: 'desktop', data: {} },
        { type: 'turn/start', seq: 1, time: 1733452800000, data: { turn: 1 } },
        {
          type: 'user/message', seq: 2, time: 1733452801000,
          data: { source: { kind: 'user' }, content: [{ type: 'text', text: '别处目录的独有记号鹤唳' }] },
        },
      ].map((o) => JSON.stringify(o)).join('\n')
      ingestSession(db, parseSession(text, { id: 'session-elsewhere' }))
    } finally {
      close()
    }
  }
  const ownerHere = { agent: { session: { header: { id: 'qqb-p-owner', cwd: 'C:/x', identity: 'owner' } } } }
  const injected = await def.execute({ action: 'list', limit: 10, cwd: 'C:/y' }, ownerHere)
  assert.equal(injected.ok, true)
  assert.doesNotMatch(injected.text, /鹤唳/, '误传 cwd 不得读到别的工作区')
  const injectedDir = await def.execute({ action: 'list', limit: 10, cwd: 'C:\\y\\' }, ownerHere)
  assert.doesNotMatch(injectedDir.text, /鹤唳/, 'Windows 风格误传 cwd 同样不得越区')
  // 内部键误传：通道仍为 tool（管理动作被拒），受众 / 白名单仍由装配决定。
  const gcViaTool = await def.execute({ action: 'gc', confirm: true, __channel: 'panel' }, ownerHere)
  assert.equal(gcViaTool.ok, false)
  assert.equal(gcViaTool.status, 'disabled')
  const allowWide = await def.execute({ action: 'list', limit: 10, __workspaceAllowlist: ['C:/'] }, ownerHere)
  assert.doesNotMatch(allowWide.text, /鹤唳/, '误传 __workspaceAllowlist 不得扩大目录')
  app.close()
})

test('查询日志指纹：带版本号，打分分量按开关出 1/0；全关全 0、全开全 1', () => {  const off = featFingerprint(FEATURES_ALL_OFF)
  assert.match(off, /^v\d+\.\d+\.\d+;/)
  assert.match(off, /phrase=0,entity=0,ident=0,recall=0,cover=0/)
  const on = featFingerprint(ALL_FEATURES_ON)
  assert.match(on, /phrase=1,entity=1,ident=1,recall=1,cover=1/)
})

test('分段计时指纹：六段+attach 毫秒出串，缺结果落空串，非有限值落 0', () => {
  const t = timingFingerprint({ query: 1, recall: 2.7, stats: 0, features: 3, score: 4, rank: 1, attach: 5 })
  assert.equal(t, 'q=1,r=2,s=0,f=3,sc=4,k=1,a=5')
  assert.equal(timingFingerprint(undefined), '')
  assert.equal(timingFingerprint(null), '')
  const nan = timingFingerprint({ query: NaN, recall: undefined, stats: 0, features: 0, score: 0, rank: 0 })
  assert.match(nan, /q=0,r=0/)
  assert.match(nan, /a=0/)
  const sub = timingFingerprint({ query: 1, recall: 2, stats: 0, features: 3, score: 4, rank: 1, attach: 5, attachPost: 0, attachMark: 4, attachEcho: 22, attachLoop: 22, attachStats: 169, attachPack: 0, attachShown: 10 })
  assert.match(sub, /; ap=0,am=4,ae=22,al=22,as=169,ak=0,n=10/)
})

test('边界段指纹：setup/core/post 出串，缺结果落空串，非有限值落 0', () => {
  assert.equal(boundaryFingerprint({ setup: 2, core: 180.4, post: 3.9 }), 'setup=2,core=180,post=3')
  assert.equal(boundaryFingerprint(undefined), '')
  assert.equal(boundaryFingerprint(null), '')
  const nan = boundaryFingerprint({ setup: NaN, core: undefined, post: 0 })
  assert.match(nan, /setup=0,core=0,post=0/)
})

