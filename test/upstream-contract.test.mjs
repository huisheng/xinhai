import '../support/hub-store.mjs'
/**
 * upstream-contract.test.mjs —— 上下游契约试纸（T-180）。
 *
 * 为什么单列一份：fish 1.4.2 改过引语前缀和系统消息口径，钉版本号挡不住；要能测出来。
 * 这份测试只干四件事，**每次 DSH 或 @ssamurias/dsh-fish 升级后先跑它**：
 *
 *   1. 读 fixture：上游会话流水的四类事件（session / session/title / turn/start / user|assistant message）
 *      还能按老位置解析成帧与条目；
 *   2. 守卫拒 / 放：群信封条归 heard、纯私聊条归 owner；系统材料与回执壳不进正文；
 *   3. 工具注册齐全：xh_suliu 第 0 个、action 枚举不缩水；配了 rooms 后 xh_seam 装上且动作齐全；
 *   4. 路由命中：channel 串能解析出世界与号，会话号前缀能定位。
 *
 * 一处红就说明上游契约变了，先照这四条定位，别先怀疑检索。
 * 全程临时目录与临时 DSH_HOME，不碰 live 库。
 */

import { test, before, after } from 'node:test'
import assert from 'node:assert/strict'
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { apply } from '../lib/zhongshu/index.js'
import { parseSession } from '../lib/store/hinge/process/parse.js'
import { ALL_FEATURES_ON } from '../lib/store/config.js'
import { channelWorld, parseChannel, sessionIdOfExec } from '../lib/hub/audience.js'

const HAS_SEAM = existsSync(fileURLToPath(new URL('../lib/seam/index.js', import.meta.url)))
const skip = HAS_SEAM ? false : '附属模块 lib/seam 未安装（卸载演练态）'

const TS = 1766000000000
const line = (obj) => JSON.stringify(obj)

// ── fixture：上游四类事件，一字不多 ────────────────────────────────────────────
// 上游若改了事件名 / 把正文搬出 content[0].text / 给 user/message 换了 source 形状，这里先红。

function buildFixture({ id, cwd = 'C:/fish/home', title = '', messages = [] }) {
  const out = [
    line({ type: 'session', id, createdAt: TS, cwd, agentPreset: 'standard', data: {} }),
    line({ type: 'session/title', seq: 1, time: TS, data: { title } }),
    line({ type: 'turn/start', seq: 2, time: TS, data: { turn: 1 } }),
  ]
  let seq = 3
  for (const m of messages) {
    if (m.role === 'user') {
      out.push(line({
        type: 'user/message',
        seq: seq++,
        time: TS + 1000,
        data: {
          source: { kind: m.kind ?? 'user', ...(m.scene ? { scene: m.scene } : {}) },
          content: [{ type: 'text', text: m.text }],
        },
      }))
    } else {
      out.push(line({
        type: 'assistant/message',
        seq: seq++,
        time: TS + 2000,
        data: { turn: 1, message: { content: [{ type: 'text', text: m.text }] } },
      }))
    }
  }
  return out.join('\n')
}

/** 上游桥信封的两种抬头（群 / 私聊），与 qq-bridge 当前实际发出的一致。 */
const GROUP_ENVELOPE = (body) => `## 群里有人跟你说话\n（这是外部群聊，不是他私下跟你说话。这里的话不算"他来找过你"。回一句就行，不想回也可以）\n\n${body}`
const PRIVATE_ENVELOPE = (body) => `## 他跟你说话了\n会话:private:123456789\n\n${body}`
/** 上游系统材料：带属性的标签块，作为 user/message 正文塞进来（1.4.2 的 SYSTEM_HEARD）。 */
const SYSTEM_BLOCK = '<memory-context source="auto-recall" file="ctx.md">\n这一段是系统材料\n</memory-context>'
/** 带引语前缀的系统材料（T-542）：引语壳不该挡住 SYSTEM_HEARD 的识别。 */
const SYSTEM_BLOCK_WITH_PREFIX = '你（主人）说的：<memory-context source="auto-recall" file="ctx.md">\n这一段是系统材料\n</memory-context>'

const parse = (opts) => parseSession(buildFixture(opts), { id: opts.id }, { channelMap: opts.channelMap })

let root
let prevDshHome
before(() => {
  root = mkdtempSync(join(tmpdir(), 'xinhai-contract-'))
  prevDshHome = process.env.DSH_HOME
  process.env.DSH_HOME = join(root, 'env-dsh')
  mkdirSync(process.env.DSH_HOME, { recursive: true })
})
after(() => {
  rmSync(root, { recursive: true, force: true })
  if (prevDshHome === undefined) delete process.env.DSH_HOME
  else process.env.DSH_HOME = prevDshHome
})

function mockCtx() {
  const registered = []
  const hooks = []
  const logs = { info: [], warn: [] }
  return {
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
      const item = { ev, handler, opts }
      hooks.push(item)
      return () => { item.off = true }
    },
    _registered: registered,
    _hooks: hooks,
    _logs: logs,
  }
}

async function waitFor(fn, timeout = 3000) {
  const started = Date.now()
  while (Date.now() - started < timeout) {
    if (fn()) return true
    await new Promise((resolve) => setTimeout(resolve, 10))
  }
  return !!fn()
}

// ── 1. 读 fixture：四类事件 → 帧 + 条目 ───────────────────────────────────────

test('契约① 上游四类事件仍能解析成帧与条目', () => {
  const parsed = parse({
    id: 'session-aaaaaaaa-1111-2222-3333-444444444444',
    messages: [
      { role: 'user', text: '今天把备份脚本看了一遍' },
      { role: 'assistant', text: '看完了，三库同快照没问题。' },
    ],
  })
  assert.equal(parsed.frames.length, 1, 'turn/start 应该开出一帧')
  const entries = parsed.frames[0].entries
  assert.equal(entries.length, 2, '一问一答两条条目')
  assert.equal(entries[0].role, 'inbound')
  assert.equal(entries[1].role, 'outbound')
  assert.equal(entries[0].text, '今天把备份脚本看了一遍')
  assert.equal(parsed.session.id, 'session-aaaaaaaa-1111-2222-3333-444444444444')
  assert.equal(parsed.session.cwd, 'C:/fish/home')
})

// ── 2. 守卫拒 / 放 ────────────────────────────────────────────────────────────

test('契约② 群信封条归 heard、纯私聊条归 owner', () => {
  const parsed = parse({
    id: 'session-bbbbbbbb-1111-2222-3333-444444444444',
    messages: [
      { role: 'user', text: GROUP_ENVELOPE('老张：这周末聚不聚') },
      { role: 'user', text: '我这边看情况' },
      { role: 'assistant', text: '好' },
    ],
  })
  const entries = parsed.frames[0].entries
  const heard = entries.find((e) => e.identity === 'heard')
  const owner = entries.find((e) => e.text === '我这边看情况')
  assert.ok(heard, '群信封那条应该是 heard')
  assert.equal(owner?.identity, 'owner', '没有信封的主人原话仍是 owner')
})

test('契约② 系统材料与回执壳不进正文', () => {
  const parsed = parse({
    id: 'session-cccccccc-1111-2222-3333-444444444444',
    messages: [
      { role: 'user', text: SYSTEM_BLOCK },
      { role: 'user', text: '刚才那间房有人跟你说话，你回过了。' },
      { role: 'user', text: '真的原话' },
      { role: 'assistant', text: '在。' },
    ],
  })
  const texts = parsed.frames[0].entries.map((e) => e.text)
  assert.deepEqual(texts.filter((t) => t && t.includes('这一段是系统材料')), [], '系统材料不该落进条目')
  assert.deepEqual(texts.filter((t) => t && t.includes('刚才那间房')), [], '回执壳不该落进条目')
  assert.ok(texts.includes('真的原话'), '系统材料前后的真原话要留下来')
})

test('契约② 系统材料被前置引语前缀时仍认出（T-542）', () => {
  const parsed = parse({
    id: 'session-eeeeeeee-1111-2222-3333-444444444444',
    messages: [
      { role: 'user', text: SYSTEM_BLOCK_WITH_PREFIX },
      { role: 'assistant', text: '在。' },
    ],
  })
  const entries = parsed.frames[0].entries
  const texts = entries.map((e) => e.text)
  assert.deepEqual(texts.filter((t) => t && t.includes('这一段是系统材料')), [], '带引语前缀的系统材料也不该落进条目')
  assert.equal(entries.filter((e) => e.role === 'inbound').length, 0, '带前缀系统材料应整条按注入，不进 entries')
  assert.equal(parsed.stats.injections, 1, '带前缀系统材料应记一条注入')
})

// ── 3. 工具注册齐全 ───────────────────────────────────────────────────────────

test('契约③ 工具面不缩水：xh_suliu 第 0 个、action 齐全；配 rooms 后 xh_seam 动作齐全', { skip }, async () => {
  const roomDir = join(root, 'room')
  const diaryDir = join(root, 'diary')
  mkdirSync(roomDir, { recursive: true })
  mkdirSync(diaryDir, { recursive: true })
  writeFileSync(join(roomDir, '示例本.md'), '# 示例本\n', 'utf8')

  const ctx = mockCtx()
  const app = apply(ctx, {
    dataDir: join(root, 'data'),
    fishRoot: join(root, 'fish'),
    features: ALL_FEATURES_ON,
    rooms: [{ name: '契约屋', cwd: roomDir, ledger: diaryDir, form: 'daily-files', books: ['示例本.md'] }],
    seam: { enabled: true, thresholdDays: 1 },
  })
  try {
    const suliu = ctx._registered[0]
    assert.equal(suliu?.name, 'xh_suliu', 'xh_suliu 应该第一个注册')
    assert.deepEqual(
      suliu.parameters.properties.action.enum,
      ['sessions', 'list', 'find', 'quote', 'state', 'read'],
      'xh_suliu 的 action 枚举变了就是上游/本体契约变了（2026-12-24 加 quote：原话精确入口）',
    )

    assert.equal(await waitFor(() => ctx._registered.some((d) => d.name === 'xh_seam')), true, '配了 rooms 应装上 xh_seam')
    const seam = ctx._registered.find((d) => d.name === 'xh_seam')
    const seamEnum = String(seam.parameters.properties.action.description ?? '')
    for (const act of ['books', 'gaps', 'brief']) {
      assert.ok(String(seam.parameters.properties.action.enum ?? seamEnum).includes(act), `xh_seam 应认得 ${act}`)
    }
  } finally {
    app.close()
  }
})

// ── 4. 路由命中 ───────────────────────────────────────────────────────────────

test('契约④ channel 串能解析出世界与号；会话短号能定位', () => {
  const g = parseChannel('qq-group:123456789')
  assert.equal(g.world, 'group')
  assert.equal(g.id, '123456789')
  const p = parseChannel('qq-private:123456789')
  assert.equal(p.world, 'private')
  assert.equal(p.id, '123456789')
  assert.equal(channelWorld('qq-group:123456789'), 'group')
  assert.equal(channelWorld('qqb-g-123456789'), 'group', '旧前缀仍要归一')
  assert.equal(channelWorld('杂串'), 'unknown', '认不出的往 unknown 收')

  const sessionId = 'session-dddddddd-1111-2222-3333-444444444444'
  const exec = {
    agent: { session: { header: { id: sessionId } } },
    session: { header: { id: sessionId } },
  }
  assert.equal(sessionIdOfExec(exec), sessionId, 'exec 里取会话号的路径没变')
})
