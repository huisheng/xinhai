import '../support/hub-store.mjs'
/**
 * seam-actions.test.mjs —— 观隙动作接口与分发：四动作接口定死、search 必须「没有这个动作」、
 * A2 门序（cwd → 房间 → 群私 → 未就绪）、渲染不混排、静态边界。
 */

import { test, before, after } from 'node:test'
import assert from 'node:assert/strict'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, relative } from 'node:path'
import { fileURLToPath } from 'node:url'

const HAS_SEAM = existsSync(fileURLToPath(new URL('../lib/seam/index.js', import.meta.url)))
const skip = HAS_SEAM ? false : '附属模块 lib/seam 未安装（卸载演练态）'
const actions = HAS_SEAM ? await import('../lib/seam/actions.js') : null
const entry = HAS_SEAM ? await import('../lib/seam/index.js') : null

let root
before(() => {
  root = mkdtempSync(join(tmpdir(), 'xinhai-seam-actions-'))
})
after(() => {
  rmSync(root, { recursive: true, force: true })
})

const ROOM_CWD = 'C:/Users/Test/示例房甲'
const SID = 'session-aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa'

function seamWith(roomOverrides = {}) {
  const ledgerDir = join(root, 'diary')
  mkdirSync(ledgerDir, { recursive: true })
  return {
    enabled: true,
    thresholdDays: 1,
    rooms: [
      {
        name: '示例房甲',
        cwd: ROOM_CWD,
        ledger: ledgerDir,
        form: 'daily-files',
        books: ['示例手写本.md', '示例房甲·来时路.md'],
        ...roomOverrides,
      },
    ],
  }
}

function execIn(cwd = ROOM_CWD, id = SID) {
  return { agent: { session: { header: { id, cwd } } } }
}

function privateAdapter(overrides = {}) {
  const days = overrides.days ?? (() => ({ days: [] }))
  return {
    sessionWorld: () => ({ ok: true, world: 'private', channel: '', scene: 'private', source: 'scene' }),
    days,
    ...overrides,
  }
}

test('SEAM_ACTIONS：只有四个动作，search 不在其中', { skip }, () => {
  assert.deepEqual([...actions.SEAM_ACTIONS], ['books', 'books read', 'gaps', 'brief'])
  assert.equal(actions.SEAM_ACTIONS.includes('search'), false)
  assert.equal(Object.isFrozen(actions.SEAM_ACTIONS), true)
})

test('门序：无 cwd →「取不到当前目录」；落不进房间 →「这不是任何一间屋」', { skip }, () => {
  const { runSeamAction } = actions
  const seam = seamWith()
  const adapter = privateAdapter()
  for (const action of ['books', 'books read', 'gaps', 'brief']) {
    assert.deepEqual(runSeamAction({ action, seam, adapter, exec: null }), { ok: false, error: '取不到当前目录' })
    assert.deepEqual(
      runSeamAction({ action, seam, adapter, exec: { agent: { session: { header: { id: SID, cwd: '' } } } } }),
      { ok: false, error: '取不到当前目录' },
    )
    assert.deepEqual(
      runSeamAction({ action, seam, adapter, exec: execIn('C:/Users/example/.dsh') }),
      { ok: false, error: '这不是任何一间屋' },
      `${action}: 非房间 cwd 必须拒`,
    )
    assert.deepEqual(
      runSeamAction({ action, seam, adapter, exec: execIn('C:/Users/Test/示例房甲旧') }),
      { ok: false, error: '这不是任何一间屋' },
      `${action}: 隔壁旧不得混入`,
    )
  }
})

test('判群私：group / unknown / 会话判不出 →「手写本是私账，这里不翻」；库坏 →「日期取不到」', { skip }, () => {
  const { runSeamAction } = actions
  const seam = seamWith()
  const group = privateAdapter({ sessionWorld: () => ({ ok: true, world: 'group' }) })
  const unknown = privateAdapter({ sessionWorld: () => ({ ok: true, world: 'unknown', source: 'none' }) })
  const broken = privateAdapter({ sessionWorld: () => ({ ok: false, error: '日期取不到' }) })
  const throws = privateAdapter({ sessionWorld: () => { throw new Error('busy') } })
  for (const action of ['books', 'books read', 'gaps', 'brief']) {
    assert.deepEqual(runSeamAction({ action, seam, adapter: group, exec: execIn() }), { ok: false, error: '手写本是私账，这里不翻' })
    assert.deepEqual(runSeamAction({ action, seam, adapter: unknown, exec: execIn() }), { ok: false, error: '手写本是私账，这里不翻' })
    assert.deepEqual(runSeamAction({ action, seam, adapter: broken, exec: execIn() }), { ok: false, error: '日期取不到' })
    assert.deepEqual(runSeamAction({ action, seam, adapter: throws, exec: execIn() }), { ok: false, error: '日期取不到' })
  }
  // 会话 id 拿不到：判不出群私 → 拒（不是默认放行，也不去猜房间 cwd）
  const noSid = { agent: { session: { header: { cwd: ROOM_CWD } } } }
  assert.deepEqual(runSeamAction({ action: 'gaps', seam, adapter: privateAdapter(), exec: noSid }), { ok: false, error: '手写本是私账，这里不翻' })
})

test('books / books read：过门后仍回「手写本通道未就绪」；gaps / brief 已接真', { skip }, () => {
  const { runSeamAction } = actions
  const seam = seamWith()
  const adapter = privateAdapter()
  assert.deepEqual(runSeamAction({ action: 'books', seam, adapter, exec: execIn() }), { ok: false, error: '手写本通道未就绪' })
  assert.deepEqual(runSeamAction({ action: 'books read', seam, adapter, exec: execIn(), args: { name: '示例手写本' } }), { ok: false, error: '手写本通道未就绪' })
  assert.equal(actions.NOT_READY_BOOKS, '手写本通道未就绪')

  const gaps = runSeamAction({ action: 'gaps', seam, adapter, exec: execIn(), today: '2026-12-20' })
  assert.equal(gaps.ok, true)
  assert.equal(gaps.action, 'gaps')
  assert.equal(gaps.room, '示例房甲')
  assert.deepEqual(gaps.items, [])
  assert.equal(gaps.note, '没有缺口')

  writeFileSync(join(seam.rooms[0].ledger, '2026-12-20.md'), '# 20\n', 'utf8')
  const brief = runSeamAction({ action: 'brief', seam, adapter, exec: execIn(), today: '2026-12-20' })
  assert.equal(brief.ok, true)
  assert.equal(brief.action, 'brief')
  assert.equal(brief.room, '示例房甲')
  assert.equal(brief.note, '上次落笔 12-20，可以先读《2026-12-20》《示例手写本》')
})

test('runSeamAction：search / 未知 / 空动作 都回「没有这个动作」，且不读库不读配置', { skip }, () => {
  const { runSeamAction, NO_SUCH_ACTION } = actions
  assert.equal(NO_SUCH_ACTION, '没有这个动作')
  assert.deepEqual(runSeamAction({ action: 'search', args: { query: '手写本' } }), { ok: false, error: '没有这个动作' })
  const trap = {
    get books() { throw new Error('分发不应读 adapter') },
    days() { throw new Error('分发不应读 adapter') },
    sessionWorld() { throw new Error('分发不应读 adapter') },
    get proxy() { throw new Error('分发不应读 adapter') },
  }
  const trapSeam = {
    get enabled() { throw new Error('分发不应读 seam') },
    get rooms() { throw new Error('分发不应读 seam') },
  }
  for (const input of [
    { action: 'search' },
    { action: 'SEARCH' },
    { action: 'list' },
    { action: 'read' },
    { action: '' },
    { action: undefined },
    { action: 42 },
    {},
  ]) {
    const out = runSeamAction({ ...input, adapter: trap, seam: trapSeam, paths: { root: 'x' }, exec: null })
    assert.deepEqual(out, { ok: false, error: '没有这个动作' }, JSON.stringify(input))
  }
})

test('renderSeamOutput：失败回一句话；成功按 note / items 渲染，不混排', { skip }, () => {
  const { renderSeamOutput } = actions
  assert.deepEqual(renderSeamOutput({}, { ok: false, error: '手写本通道未就绪' }), [{ type: 'text', text: '手写本通道未就绪' }])
  assert.deepEqual(renderSeamOutput({}, { ok: false, error: '没有这个动作' }), [{ type: 'text', text: '没有这个动作' }])
  assert.deepEqual(renderSeamOutput({}, { ok: false, note: '无' }), [{ type: 'text', text: '无' }])
  assert.deepEqual(renderSeamOutput({}, { ok: false }), [{ type: 'text', text: '手写本暂时看不到' }])

  assert.deepEqual(renderSeamOutput({}, { ok: true, note: '上次落笔 12-19' }), [{ type: 'text', text: '上次落笔 12-19' }])
  assert.deepEqual(
    renderSeamOutput({}, {
      ok: true,
      items: [
        { name: '示例手写本', date: '2026-12-19', present: true },
        { name: '旧账', date: '2026-11-02', present: false },
      ],
    }),
    [{ type: 'text', text: '示例手写本 · 2026-12-19\n旧账 · 2026-11-02 · （不在）' }],
  )
  assert.deepEqual(renderSeamOutput({}, { ok: true, items: [] }), [{ type: 'text', text: '这边没记录' }])
  assert.deepEqual(renderSeamOutput({}, { ok: true }), [{ type: 'text', text: '这边没记录' }])
})

test('buildSeamTool：接口定死（四动作 + name/date，无 enum），execute 走真实分发与门序', { skip }, async () => {
  const { buildSeamTool, TOOL_NAME } = entry
  const seam = seamWith()
  writeFileSync(join(seam.rooms[0].ledger, '2026-12-20.md'), '# 20\n', 'utf8')
  const adapter = privateAdapter()
  const def = buildSeamTool({
    seamConfig: { enabled: true, rooms: [] },
    adapter,
    now: () => new Date(2026, 11, 20, 12, 0, 0),
  })
  assert.equal(TOOL_NAME, 'xh_seam')
  assert.equal(def.name, 'xh_seam')
  assert.match(def.description, /手写本/)
  assert.match(def.description, /不检索原文/)
  assert.deepEqual(Object.keys(def.parameters.properties).sort(), ['action', 'date', 'name'])
  assert.equal(def.parameters.additionalProperties, false)
  assert.equal('enum' in def.parameters.properties.action, false, 'search 必须进分发，不能被 enum 挡在外面')
  assert.deepEqual(def.output.schema.required, ['ok'])

  // 无 exec：四个动作都先拒 cwd（不再直接回未就绪）
  assert.deepEqual(await def.execute({ action: 'books' }, null), { ok: false, error: '取不到当前目录' })
  assert.deepEqual(await def.execute({ action: 'search', query: '手写本' }, null), { ok: false, error: '没有这个动作' })
  assert.deepEqual(await def.execute({}, null), { ok: false, error: '没有这个动作' })
  assert.deepEqual(await def.execute(null, null), { ok: false, error: '没有这个动作' })

  // 房间 + 私聊：books 壳、gaps/brief 真结果
  const def2 = buildSeamTool({ seamConfig: seam, adapter, now: () => new Date(2026, 11, 20, 12, 0, 0) })
  assert.deepEqual(await def2.execute({ action: 'books' }, execIn()), { ok: false, error: '手写本通道未就绪' })
  const gaps = await def2.execute({ action: 'gaps' }, execIn())
  assert.equal(gaps.ok, true)
  assert.equal(gaps.note, '没有缺口')
  const brief = await def2.execute({ action: 'brief' }, execIn())
  assert.equal(brief.ok, true)
  assert.equal(brief.note, '上次落笔 12-20，可以先读《2026-12-20》《示例手写本》')
  assert.deepEqual(await def2.execute({ action: 'search', query: '手写本' }, execIn()), { ok: false, error: '没有这个动作' })
  assert.deepEqual(def2.output.render({ action: 'books' }, await def2.execute({ action: 'books' }, execIn())), [{ type: 'text', text: '手写本通道未就绪' }])
  assert.deepEqual(def2.output.render({ action: 'brief' }, brief), [{ type: 'text', text: brief.note }])
})

test('seam 目录不写盘、不直读原文库、不自己判群私/认屋：经自身 runtime-port 取数与规则', { skip }, () => {
  const dir = fileURLToPath(new URL('../lib/seam/', import.meta.url))
  const files = readdirSync(dir).filter((name) => name.endsWith('.js')).sort()
  assert.deepEqual(files, ['actions.js', 'adapt.js', 'gap-source.js', 'index.js', 'recall-hint.js', 'runtime-port.js'], '核心四件 + 断档供数 + opt-in 回看提示 + 运行时端口模块')
  const texts = {}
  for (const name of files) {
    const text = readFileSync(join(dir, name), 'utf8')
    texts[name] = text
    assert.equal(/seam-texts/.test(text), false, `${name} 不应出现 seam-texts`)
    assert.equal(/\bDatabaseSync\b/.test(text), false, `${name} 不应直接开库（读库经 hub）`)
    assert.equal(/node:sqlite/.test(text), false, `${name} 不应 import node:sqlite`)
    assert.equal(/(?:writeFileSync|writeFile|appendFileSync|appendFile|renameSync|unlinkSync|mkdirSync|rmSync|openSync)\s*\(/.test(text), false, `${name} 不应写盘`)
    assert.equal(/from ['"]\.\.\/store\/books\.js['"]/.test(text), false, `${name} 不应直读手写本库（经 hub books 源）`)
    assert.equal(/from ['"]\.\.\/store\/raw\//.test(text), false, `${name} 不应直接拿库句柄`)
    // 阶段 3 硬边界：seam 下没有读 frames / entries / sessions 的 SQL
    assert.equal(/\bFROM\s+(?:frames|entries|sessions)\b/i.test(text), false, `${name} 不应直读原文库 SQL`)
    assert.equal(/\bINSERT\s+INTO\b|\bUPDATE\s+\w+\s+SET\b|\bDELETE\s+FROM\b/i.test(text), false, `${name} 不应有写库 SQL`)
    assert.equal(/function\s+(?:roomOfCwd|normalizeCwd)\b/.test(text), false, `${name} 不应自己认屋（roomOfCwd 唯一在 store/config.js）`)
  }
  // adapt 取数只经自身运行时端口：books / lite 走 recall，判群私走受众函数
  const adaptText = texts['adapt.js']
  assert.match(adaptText, /from '\.\/runtime-port\.js'/)
  assert.equal(/from '\.\.\/(?:hub|store)\//.test(adaptText), false, 'adapt 不直接依赖 hub/store，能力由启经 runtime-port 注入')
  assert.match(adaptText, /recall\(/)
  assert.equal((adaptText.match(/probeSessionWorld/g) || []).length > 0, true)
  // 断档供数经运行时端口读写落笔事实与旧计数迁移（不自己挂钩子）
  const gapText = texts['gap-source.js']
  assert.match(gapText, /from '\.\/runtime-port\.js'/)
  assert.equal(/from '\.\.\/(?:hub|store)\//.test(gapText), false, 'gap-source 不直接依赖 hub/store，能力由启经 runtime-port 注入')
  assert.equal(/\.on\(['"]agent\/pre-step/.test(gapText), false, '观隙不挂 agent/pre-step，投递归重明')
  const portText = texts['runtime-port.js']
  assert.equal(/from\s+['"]/.test(portText), false, '运行时端口模块自身不得 import 任何文件，由启/helper 注入对象')
  assert.match(portText, /getSeamRuntimePort\(\)\.store\.config\.roomOfCwd/)
  assert.match(portText, /getSeamRuntimePort\(\)\.hub\.recall/)
  // settings.json 只读：lib/seam 里没有写 settings 的代码（迁移与写盘归记忆库侧 task-6）
  for (const name of files) {
    assert.equal(/writeFileSync\([^)]*settings\.json/.test(texts[name]), false, `${name} 不应写 settings.json`)
    assert.equal(/renameSync\([^)]*settings\.json/.test(texts[name]), false, `${name} 不应迁移 settings.json`)
  }
})

test('roomOfCwd 单源：lib 下只有 store/config.js 定义认屋（hub/seam 只调用）', { skip }, () => {
  const libDir = fileURLToPath(new URL('../lib/', import.meta.url))
  const found = []
  const walk = (dir) => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const full = join(dir, entry.name)
      if (entry.isDirectory()) {
        walk(full)
      } else if (entry.isFile() && entry.name.endsWith('.js')) {
        const text = readFileSync(full, 'utf8')
        if (/export\s+function\s+roomOfCwd\s*\(/.test(text)) found.push(relative(libDir, full).replace(/\\/g, '/'))
      }
    }
  }
  walk(libDir)
  assert.deepEqual(found, ['store/config.js'])
})

test('seamAllow（2026-12-21）：点名群视同私聊；没点名 / 认不出群号 / 没配置 → 仍拒', { skip }, () => {
  const { runSeamAction } = actions
  const seam = { ...seamWith(), seamAllow: ['1000000002'] }
  const inGroup = (id) => privateAdapter({
    sessionWorld: () => ({ ok: true, world: 'group', channel: `qq-group:${id}`, scene: 'group', source: 'channel' }),
  })

  // 点名群：四动作都过群私门（books 过门后按未就绪回，gaps 正常出结果）
  assert.deepEqual(
    runSeamAction({ action: 'books', seam, adapter: inGroup('1000000002'), exec: execIn() }),
    { ok: false, error: '手写本通道未就绪' },
  )
  const gaps = runSeamAction({ action: 'gaps', seam, adapter: inGroup('1000000002'), exec: execIn(), today: '2026-12-20' })
  assert.equal(gaps.ok, true)
  assert.equal(gaps.room, '示例房甲')

  // 没点名的群：照旧拒
  assert.deepEqual(
    runSeamAction({ action: 'gaps', seam, adapter: inGroup('999999999'), exec: execIn() }),
    { ok: false, error: '手写本是私账，这里不翻' },
  )
  // 认不出群号（channel 空，只有 scene=group）：名单匹配不上，照旧拒
  const noChannel = privateAdapter({ sessionWorld: () => ({ ok: true, world: 'group', channel: '', scene: 'group' }) })
  assert.deepEqual(
    runSeamAction({ action: 'gaps', seam, adapter: noChannel, exec: execIn() }),
    { ok: false, error: '手写本是私账，这里不翻' },
  )
  // 出厂没写名单：一律拒
  assert.deepEqual(
    runSeamAction({ action: 'gaps', seam: seamWith(), adapter: inGroup('1000000002'), exec: execIn() }),
    { ok: false, error: '手写本是私账，这里不翻' },
  )
})
