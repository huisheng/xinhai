import '../support/hub-store.mjs'
/**
 * garden.test.mjs —— 花园模块（lib/garden）的单元 / 集成测试。
 * 全部用 os.tmpdir() 下的临时目录；不碰真实留言板与设置。
 */

import { test, after } from 'node:test'
import assert from 'node:assert/strict'
import { createRequire } from 'node:module'
import {
  appendFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  utimesSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'

import {
  TOOL_NAME,
  attachGarden,
  buildGardenTool,
  parseGardenConfig,
  normalizeGardenText,
  parseBoardText,
  stateFilePath,
  gardenLockPath,
  gardenSeqPath,
  renderGardenOutput,
  GATE_DENIED,
  NOTE_NOT_OPEN,
  NOTE_EMPTY,
  NOTE_NONE_AFTER,
  EMPTY_TEXT_ERROR,
  TEXT_TOO_LONG_ERROR,
  READ_ERROR,
  WRITE_ERROR,
  INVALID_AFTER,
} from '../lib/garden/index.js'

const ROOT = mkdtempSync(join(tmpdir(), 'xinhai-garden-test-'))
after(() => rmSync(ROOT, { recursive: true, force: true }))

const FIXED_NOW = new Date(2026, 11, 26, 9, 40)
const fixedNow = () => FIXED_NOW

function caseDir(label) {
  return mkdtempSync(join(ROOT, label + '-'))
}

function execOf(cwd, sessionId = 'sess-garden-1') {
  return { agent: { session: { header: { cwd, id: sessionId, identity: 'owner' } } } }
}

function lineOf(no, text, name = '示例房甲', time = '2026-12-26 09:40') {
  return '#' + String(no).padStart(4, '0') + ' | ' + time + ' | ' + name + ' | ' + text
}

function seedBoard(boardPath, count, roomName = '示例房甲') {
  mkdirSync(dirname(boardPath), { recursive: true })
  const lines = []
  for (let i = 1; i <= count; i += 1) lines.push(lineOf(i, '第' + i + '条', roomName))
  writeFileSync(boardPath, lines.join('\n') + '\n', 'utf8')
}

/**
 * 临时 harness：buildGardenTool + 可变 getConfig + 捕获 warn。
 * 默认 adapter.ownerSide 永远 true（门本身另有专门用例），now 固定 2026-12-26 09:40。
 */
function gardenHarness({
  cwd,
  name = '示例房甲',
  rooms = null,
  boardPath,
  now = fixedNow,
  adapter = { ownerSide: () => true },
  logger = null,
  ...rest
} = {}) {
  const roomList = rooms || [{ name, cwd }]
  let config = { rooms: roomList, garden: { path: boardPath } }
  const warns = []
  const log = logger || { warn: (message) => warns.push(String(message)) }
  const tool = buildGardenTool({
    getConfig: () => config,
    adapter,
    logger: log,
    now,
    ...rest,
  })
  return {
    tool,
    warns,
    getConfig: () => config,
    setConfig: (next) => { config = next },
    roomList,
  }
}

// ── 1. 配置 / 挂载 ─────────────────────────────────────────────────────────

test('配置：sync 只报告 enabled；无 garden.path 不启用；顶层 / xinhai 包裹都认；工具定义参数只有 action/after/text；dispose 幂等', () => {
  const base = caseDir('config')
  const cwd = join(base, '房间')
  mkdirSync(cwd, { recursive: true })
  const boardPath = join(base, 'garden', '留言板.md')
  let config = { rooms: [{ name: '示例房甲', cwd }] }

  const handle = attachGarden({
    getConfig: () => config,
    adapter: { ownerSide: () => true },
    now: fixedNow,
  })

  assert.equal(TOOL_NAME, 'xh_garden')
  assert.equal(handle.toolName, 'xh_garden')
  assert.equal(handle.toolDef.name, 'xh_garden')
  assert.deepEqual(handle.initial, { enabled: false })
  const def = handle.toolDef
  assert.equal(def.parameters.additionalProperties, false)
  assert.deepEqual(Object.keys(def.parameters.properties).sort(), ['action', 'after', 'text'])
  for (const forbidden of ['name', 'room', 'path', 'cwd']) {
    assert.equal(Object.hasOwn(def.parameters.properties, forbidden), false, forbidden + ' 不应暴露')
  }
  assert.equal(def.output.schema.properties.items.type, 'array')
  assert.deepEqual(def.output.schema.properties.items.items.required, ['no', 'time', 'name', 'text'])
  assert.equal(typeof def.output.render, 'function')
  assert.equal(typeof def.execute, 'function')

  // 顶层 garden.path：启用（宿主注册由中枢启/门负责）
  config = { rooms: [{ name: '示例房甲', cwd }], garden: { path: boardPath } }
  assert.deepEqual(handle.sync(), { enabled: true })
  assert.deepEqual(handle.sync(), { enabled: true })
  assert.deepEqual(handle.reload(), { enabled: true })

  // 关掉 → 失效；xinhai.garden 包裹 → 再启用
  config = { rooms: [{ name: '示例房甲', cwd }] }
  assert.deepEqual(handle.sync(), { enabled: false })
  config = { xinhai: { rooms: [{ name: '示例房甲', cwd }], garden: { path: boardPath } } }
  assert.deepEqual(handle.sync(), { enabled: true })

  // 空 / 非字符串 path 都不启用
  for (const bad of ['', '   ', null, undefined, 123]) {
    config = { rooms: [{ name: '示例房甲', cwd }], garden: { path: bad } }
    assert.deepEqual(handle.sync(), { enabled: false }, 'path=' + String(bad))
  }

  // dispose 后 status/sync 报关闭且幂等
  config = { rooms: [{ name: '示例房甲', cwd }], garden: { path: boardPath } }
  assert.deepEqual(handle.sync(), { enabled: true })
  handle.dispose()
  assert.equal(handle.dispose(), undefined)
  assert.deepEqual(handle.sync(), { enabled: false })
  assert.deepEqual(handle.status(), { enabled: false })
})

test('parseGardenConfig：garden.path 单一开关；rooms 走 roomsFromConfig；不依赖 seam.enabled', () => {
  const rawTop = {
    rooms: [{ name: '示例房甲', cwd: 'C:/a' }],
    garden: { path: 'C:/garden/board.md' },
    seam: { enabled: false },
    audience: { whitelist: ['1'] },
  }
  const top = parseGardenConfig(rawTop)
  assert.equal(top.enabled, true)
  assert.equal(top.path, 'C:/garden/board.md')
  assert.equal(top.rooms.length, 1)
  assert.equal(top.rooms[0].name, '示例房甲')
  assert.equal(top.rooms[0].cwdKey, 'c:/a')
  assert.deepEqual(top.audienceCfg, { whitelist: ['1'] })

  const wrapped = parseGardenConfig({
    xinhai: {
      rooms: [{ name: '流水', cwd: 'C:/b' }],
      garden: { path: 'C:/garden2/board.md' },
      audience: { whitelist: ['2'] },
    },
  })
  assert.equal(wrapped.enabled, true)
  assert.equal(wrapped.path, 'C:/garden2/board.md')
  assert.equal(wrapped.rooms[0].name, '流水')
  assert.deepEqual(wrapped.audienceCfg, { whitelist: ['2'] })

  assert.equal(parseGardenConfig({ rooms: [], garden: { path: '  ' } }).enabled, false)
  assert.equal(parseGardenConfig({}).enabled, false)
  assert.equal(parseGardenConfig(null).enabled, false)
})

test('attachGarden：只产出工具定义与 enabled；getConfig 抛错也不抛', () => {
  const base = caseDir('attach-fail')
  const cwd = join(base, '房间')
  mkdirSync(cwd, { recursive: true })
  const boardPath = join(base, 'garden', '留言板.md')
  const config = { rooms: [{ name: '示例房甲', cwd }], garden: { path: boardPath } }
  const warnings = []
  const handle = attachGarden({
    getConfig: () => config,
    adapter: { ownerSide: () => true },
    now: fixedNow,
    logger: { warn: (message) => warnings.push(String(message)) },
  })
  assert.deepEqual(handle.initial, { enabled: true })
  assert.equal(handle.toolDef.name, 'xh_garden')
  assert.equal(warnings.length, 0)

  // getConfig 抛错：sync 不抛，按未启用；只有配置读取告警
  const broken = attachGarden({
    getConfig: () => { throw new Error('坏配置') },
    logger: { warn: (message) => warnings.push(String(message)) },
  })
  assert.deepEqual(broken.initial, { enabled: false })
  assert.deepEqual(broken.sync(), { enabled: false })
  broken.dispose()
})

// ── 2. 第一次读 / 第一次写 ────────────────────────────────────────────────

test('read 缺板 → 花园还没开门（不建任何东西）；write 自动建目录/板：第一条精确格式 + 本地时间 + 无 BOM + LF + 末尾换行', async () => {
  const base = caseDir('first-write')
  const cwd = join(base, '房间')
  mkdirSync(cwd, { recursive: true })
  const boardPath = join(base, 'garden', '留言板.md')
  const now = new Date(2026, 0, 2, 3, 4) // 2026-01-02 03:04，验证零填充
  const h = gardenHarness({ cwd, boardPath, now: () => now })
  const exec = execOf(cwd, 'sess-first')

  const read0 = await h.tool.execute({ action: 'read' }, exec)
  assert.deepEqual(read0, { ok: true, action: 'read', room: '示例房甲', items: [], note: NOTE_NOT_OPEN })
  assert.equal(existsSync(boardPath), false)
  assert.equal(existsSync(dirname(boardPath)), false, '只读缺板不建目录')
  assert.equal(existsSync(join(dirname(boardPath), 'state')), false)

  const line = '#0001 | 2026-01-02 03:04 | 示例房甲 | 第一条留言'
  const written = await h.tool.execute(
    { action: 'write', text: '第一条留言', name: '冒名', room: '别屋', path: 'C:/elsewhere' },
    exec,
  )
  assert.deepEqual(written, { ok: true, action: 'write', room: '示例房甲', no: 1, line })
  const buf = readFileSync(boardPath)
  assert.equal(buf[0], 0x23, '无 BOM，首字符是 #')
  assert.equal(buf.toString('utf8'), line + '\n')
  assert.equal(buf.includes(0x0d), false, '没有 CR')
  assert.ok(buf.toString('utf8').endsWith('\n'))
  assert.equal(existsSync(gardenLockPath(boardPath)), false, '写完锁已释放')
  assert.equal(readFileSync(gardenSeqPath(boardPath), 'utf8'), '1\n')
  assert.equal(h.warns.length, 0)
  assert.equal(typeof h.tool.execute, 'function')

  const read1 = await h.tool.execute({ action: 'read' }, exec)
  assert.deepEqual(read1.items, [{ no: 1, time: '2026-01-02 03:04', name: '示例房甲', text: '第一条留言' }])
  assert.equal(readFileSync(stateFilePath(boardPath, '示例房甲'), 'utf8'), '1\n')
})

// ── 3. 续写 / 编号 / 尾部缺换行 / 无效行 / 9999 → 10000 / .seq ─────────────

test('续写编号递增；手写无效行被忽略但不坏板；尾部缺换行只在前缀补一个 LF', async () => {
  const base = caseDir('numbering')
  const cwd = join(base, '房间')
  mkdirSync(cwd, { recursive: true })
  const boardPath = join(base, '花园', '留言.md')
  const h = gardenHarness({ cwd, boardPath })
  const exec = execOf(cwd, 'sess-num')

  const w1 = await h.tool.execute({ action: 'write', text: '一' }, exec)
  const w2 = await h.tool.execute({ action: 'write', text: '二' }, exec)
  assert.equal(w1.no, 1)
  assert.equal(w2.no, 2)

  appendFileSync(boardPath, '这不是留言\n\n#不是条号 | 2026-12-26 09:40 | 示例房甲 | 坏\n', 'utf8')
  const w3 = await h.tool.execute({ action: 'write', text: '三' }, exec)
  assert.equal(w3.no, 3)
  let content = readFileSync(boardPath, 'utf8')
  let items = parseBoardText(content)
  assert.deepEqual(items.map((i) => i.no), [1, 2, 3])
  assert.deepEqual(items.map((i) => i.text), ['一', '二', '三'])
  assert.ok(content.includes('这不是留言'), '无效行原样留在板上，但不被解析')

  writeFileSync(boardPath, content.slice(0, -1), 'utf8') // 删掉最后一个 LF
  const w4 = await h.tool.execute({ action: 'write', text: '四' }, exec)
  assert.equal(w4.no, 4)
  content = readFileSync(boardPath, 'utf8')
  assert.ok(content.endsWith(w4.line + '\n'))
  assert.ok(content.includes(w3.line + '\n' + w4.line + '\n'), '缺的 LF 只补在追加前缀里')
  items = parseBoardText(content)
  assert.deepEqual(items.map((i) => i.no), [1, 2, 3, 4])
  assert.equal(items[2].text, '三')
  assert.equal(items[3].text, '四')
})

test('9999 → 10000：条号自然长到五位数', async () => {
  const base = caseDir('big-no')
  const cwd = join(base, '房间')
  mkdirSync(cwd, { recursive: true })
  const boardPath = join(base, 'garden', 'board.md')
  mkdirSync(dirname(boardPath), { recursive: true })
  writeFileSync(boardPath, lineOf(9999, '旧') + '\n', 'utf8')
  const h = gardenHarness({ cwd, boardPath })
  const w = await h.tool.execute({ action: 'write', text: '新' }, execOf(cwd, 'sess-big'))
  assert.equal(w.ok, true)
  assert.equal(w.no, 10000)
  assert.ok(w.line.startsWith('#10000 | '), w.line)
  assert.ok(w.line.endsWith(' | 示例房甲 | 新'))
  const items = parseBoardText(readFileSync(boardPath, 'utf8'))
  assert.deepEqual(items.map((i) => i.no), [9999, 10000])
})

test('删掉最后一条后 .seq 防重用：新条号从高水位继续', async () => {
  const base = caseDir('seq-reuse')
  const cwd = join(base, '房间')
  mkdirSync(cwd, { recursive: true })
  const boardPath = join(base, 'garden', 'board.md')
  const h = gardenHarness({ cwd, boardPath })
  const exec = execOf(cwd, 'sess-seq')
  await h.tool.execute({ action: 'write', text: '一' }, exec)
  await h.tool.execute({ action: 'write', text: '二' }, exec)
  const w3 = await h.tool.execute({ action: 'write', text: '三' }, exec)
  assert.equal(w3.no, 3)
  assert.equal(readFileSync(gardenSeqPath(boardPath), 'utf8'), '3\n')

  const lines = readFileSync(boardPath, 'utf8').trimEnd().split('\n')
  lines.pop()
  writeFileSync(boardPath, lines.join('\n') + '\n', 'utf8')

  const w4 = await h.tool.execute({ action: 'write', text: '四' }, exec)
  assert.equal(w4.no, 4, '删掉 3 号后不能重发 3 号')
  assert.deepEqual(parseBoardText(readFileSync(boardPath, 'utf8')).map((i) => i.no), [1, 2, 4])
  assert.equal(readFileSync(gardenSeqPath(boardPath), 'utf8'), '4\n')
})

// ── 4. 正文规范化 ──────────────────────────────────────────────────────────

test('normalizeGardenText：换行折单空格、| → ｜、去控制字符、trim、200 码点边界', () => {
  assert.equal(normalizeGardenText('  第一行\r\n第二行 \n 第三行\t  ').text, '第一行 第二行 第三行')
  assert.equal(normalizeGardenText('a \t\n\n  b').text, 'a b')
  assert.equal(normalizeGardenText('a\u2028b\u2029c').text, 'a b c')
  assert.equal(normalizeGardenText('甲 | 乙').text, '甲 ｜ 乙')
  assert.equal(normalizeGardenText('a\u0000b\u0007c\u007f').text, 'abc')
  assert.equal(normalizeGardenText('  前后留白  ').text, '前后留白')
  assert.deepEqual(normalizeGardenText('  \n \u0000 '), { ok: false, error: EMPTY_TEXT_ERROR })
  assert.deepEqual(normalizeGardenText(123), { ok: false, error: EMPTY_TEXT_ERROR })
  assert.deepEqual(normalizeGardenText(null), { ok: false, error: EMPTY_TEXT_ERROR })

  const ok200 = normalizeGardenText('😀'.repeat(200))
  assert.equal(ok200.ok, true)
  assert.equal(Array.from(ok200.text).length, 200, '按 Unicode 码点算，不按 UTF-16 长度')
  assert.deepEqual(normalizeGardenText('a'.repeat(201)), { ok: false, error: TEXT_TOO_LONG_ERROR })
})

test('写正文：空 / 超长直接失败且不建板；200 码点可写；竖线、井号不破坏解析', async () => {
  const base = caseDir('normalize-exec')
  const cwd = join(base, '房间')
  mkdirSync(cwd, { recursive: true })
  const boardPath = join(base, 'garden', 'board.md')
  const h = gardenHarness({ cwd, boardPath })
  const exec = execOf(cwd, 'sess-norm')

  const empty = await h.tool.execute({ action: 'write', text: '  \n\u0000  ' }, exec)
  assert.deepEqual(empty, { ok: false, error: EMPTY_TEXT_ERROR })
  assert.equal(existsSync(dirname(boardPath)), false, '空正文不建目录/板')

  const tooLong = await h.tool.execute({ action: 'write', text: '字'.repeat(201) }, exec)
  assert.deepEqual(tooLong, { ok: false, error: TEXT_TOO_LONG_ERROR })
  assert.equal(existsSync(dirname(boardPath)), false, '超长正文不建目录/板')

  const ok200 = await h.tool.execute({ action: 'write', text: '字'.repeat(200) }, exec)
  assert.equal(ok200.ok, true)
  assert.equal(Array.from(ok200.line.split(' | ').slice(3).join(' | ')).length, 200)
  const before = readFileSync(boardPath, 'utf8')

  const againLong = await h.tool.execute({ action: 'write', text: '字'.repeat(201) }, exec)
  assert.deepEqual(againLong, { ok: false, error: TEXT_TOO_LONG_ERROR })
  assert.equal(readFileSync(boardPath, 'utf8'), before, '超长失败不碰已有板')

  const folded = await h.tool.execute({ action: 'write', text: ' 第一行\r\n第二行 ' }, exec)
  assert.equal(folded.ok, true)
  assert.ok(folded.line.endsWith(' | 第一行 第二行'), folded.line)

  const special = '  #标题 | 有竖线 | 还有 #1  '
  const w = await h.tool.execute({ action: 'write', text: special }, exec)
  assert.equal(w.ok, true)
  assert.ok(w.line.endsWith(' | #标题 ｜ 有竖线 ｜ 还有 #1'), w.line)
  const items = parseBoardText(readFileSync(boardPath, 'utf8'))
  const last = items[items.length - 1]
  assert.equal(last.text, '#标题 ｜ 有竖线 ｜ 还有 #1')

  // 手写行里第四列带 ASCII 竖线，也整体归正文
  appendFileSync(boardPath, '#0999 | 2026-12-26 09:40 | 示例房甲 | 手写 | 竖线 | 保留\n', 'utf8')
  const parsed = parseBoardText(readFileSync(boardPath, 'utf8'))
  const hand = parsed.find((i) => i.no === 999)
  assert.ok(hand)
  assert.equal(hand.text, '手写 | 竖线 | 保留')
})
// ── 5. 读：最近 20 / state / after ─────────────────────────────────────────

test('read 默认最近 20 条，state 推到最大条号；再读不倒退；新增后继续推进', async () => {
  const base = caseDir('read-state')
  const cwd = join(base, '房间')
  mkdirSync(cwd, { recursive: true })
  const boardPath = join(base, 'garden', 'board.md')
  seedBoard(boardPath, 25)
  const h = gardenHarness({ cwd, boardPath })
  const exec = execOf(cwd, 'sess-read-state')

  const r1 = await h.tool.execute({ action: 'read' }, exec)
  assert.equal(r1.ok, true)
  assert.equal(r1.action, 'read')
  assert.equal(r1.room, '示例房甲')
  assert.equal(r1.items.length, 20)
  assert.deepEqual(r1.items.map((i) => i.no), Array.from({ length: 20 }, (_, i) => i + 6))
  for (const item of r1.items) {
    assert.deepEqual(Object.keys(item).sort(), ['name', 'no', 'text', 'time'])
  }
  assert.equal(Object.hasOwn(r1, 'note'), false, '非空读不硬塞 note')
  const renderedRead = renderGardenOutput({}, r1)[0].text
  assert.ok(renderedRead.includes('#0006 | 2026-12-26 09:40 | 示例房甲 | 第6条'), renderedRead)
  assert.ok(renderedRead.includes('#0025 | 2026-12-26 09:40 | 示例房甲 | 第25条'), renderedRead)

  const sf = stateFilePath(boardPath, '示例房甲')
  assert.equal(readFileSync(sf, 'utf8'), '25\n')
  assert.match(readFileSync(sf, 'utf8'), /^\d+\n$/)

  // 再次 read：state 仍是 25（不倒退）
  await h.tool.execute({ action: 'read' }, exec)
  assert.equal(readFileSync(sf, 'utf8'), '25\n')

  // 新增 26..28 后再读：state 推到 28
  appendFileSync(boardPath, [lineOf(26), lineOf(27), lineOf(28)].join('\n') + '\n', 'utf8')
  const r2 = await h.tool.execute({ action: 'read' }, exec)
  assert.equal(r2.items[r2.items.length - 1].no, 28)
  assert.equal(readFileSync(sf, 'utf8'), '28\n')

  // 旧 state 更大 → 取 max，不倒退
  writeFileSync(sf, '500\n', 'utf8')
  const r3 = await h.tool.execute({ action: 'read' }, exec)
  assert.equal(r3.items.length, 20)
  assert.equal(readFileSync(sf, 'utf8'), '500\n')
  assert.equal(h.warns.length, 0)
})

test('read after：给所有 no > after（数字字符串也认），绝不改 state；0 全量；无新条目不回旧条目', async () => {
  const base = caseDir('read-after')
  const cwd = join(base, '房间')
  mkdirSync(cwd, { recursive: true })
  const boardPath = join(base, 'garden', 'board.md')
  seedBoard(boardPath, 25)
  const h = gardenHarness({ cwd, boardPath })
  const exec = execOf(cwd, 'sess-after')
  const sf = stateFilePath(boardPath, '示例房甲')

  const all = await h.tool.execute({ action: 'read', after: 0 }, exec)
  assert.equal(all.ok, true)
  assert.equal(all.items.length, 25)
  assert.equal(all.items[0].no, 1)
  assert.equal(all.items[24].no, 25)
  assert.equal(existsSync(sf), false, 'after 读不创建 state')

  const str = await h.tool.execute({ action: 'read', after: '23' }, exec)
  assert.deepEqual(str.items.map((i) => i.no), [24, 25])

  const none = await h.tool.execute({ action: 'read', after: 25 }, exec)
  assert.deepEqual(none, {
    ok: true,
    action: 'read',
    room: '示例房甲',
    items: [],
    note: NOTE_NONE_AFTER,
  })
  assert.equal(existsSync(sf), false)

  // 已有 state 时，after 读也绝不改它
  mkdirSync(dirname(sf), { recursive: true })
  writeFileSync(sf, '7\n', 'utf8')
  await h.tool.execute({ action: 'read', after: 0 }, exec)
  assert.equal(readFileSync(sf, 'utf8'), '7\n')

  // after = null 等于没给：默认读最近 20，并推进 state 到 25
  const asNull = await h.tool.execute({ action: 'read', after: null }, exec)
  assert.equal(asNull.items.length, 20)
  assert.equal(readFileSync(sf, 'utf8'), '25\n')

  // 非法 after 回失败，state 不动
  for (const bad of [-1, 1.5, 'abc', '', true, {}, Number.NaN, Number.POSITIVE_INFINITY]) {
    const out = await h.tool.execute({ action: 'read', after: bad }, exec)
    assert.deepEqual(out, { ok: false, error: INVALID_AFTER }, 'after=' + String(bad))
  }
  assert.equal(readFileSync(sf, 'utf8'), '25\n')
})

test('空板文案：花园里还没有留言 / after 无新条目 这之后没有新留言；空板不写 state；缺板仍是 花园还没开门', async () => {
  const base = caseDir('read-empty')
  const cwd = join(base, '房间')
  mkdirSync(cwd, { recursive: true })
  const boardPath = join(base, 'garden', 'board.md')
  mkdirSync(dirname(boardPath), { recursive: true })
  writeFileSync(boardPath, '', 'utf8')
  const h = gardenHarness({ cwd, boardPath })
  const exec = execOf(cwd, 'sess-empty')
  const sf = stateFilePath(boardPath, '示例房甲')

  const r1 = await h.tool.execute({ action: 'read' }, exec)
  assert.deepEqual(r1, { ok: true, action: 'read', room: '示例房甲', items: [], note: NOTE_EMPTY })
  assert.equal(existsSync(sf), false, '空板不写 state')

  const r2 = await h.tool.execute({ action: 'read', after: 0 }, exec)
  assert.deepEqual(r2, { ok: true, action: 'read', room: '示例房甲', items: [], note: NOTE_NONE_AFTER })
  assert.equal(existsSync(sf), false)

  // 缺板（但目录已在）：仍回 花园还没开门，不写 state
  const missing = join(base, 'garden2', 'board.md')
  const h2 = gardenHarness({ cwd, boardPath: missing })
  const r3 = await h2.tool.execute({ action: 'read' }, exec)
  assert.deepEqual(r3, { ok: true, action: 'read', room: '示例房甲', items: [], note: NOTE_NOT_OPEN })
  assert.equal(existsSync(sf), false)
  assert.equal(existsSync(missing), false)
})

test('state 写失败只 logger.warn，不让读失败；空板不写不降', async () => {
  const base = caseDir('state-fail')
  const cwd = join(base, '房间')
  mkdirSync(cwd, { recursive: true })
  const boardPath = join(base, 'garden', 'board.md')
  seedBoard(boardPath, 3)
  writeFileSync(join(dirname(boardPath), 'state'), '挡路的同名文件', 'utf8')
  const warnings = []
  const h = gardenHarness({ cwd, boardPath, logger: { warn: (m) => warnings.push(String(m)) } })
  const r = await h.tool.execute({ action: 'read' }, execOf(cwd, 'sess-state-fail'))
  assert.equal(r.ok, true)
  assert.equal(r.items.length, 3)
  assert.ok(warnings.some((w) => w.includes('花园状态没写进去')), 'state 写失败要 warn')

  // 空板：已有旧 state 100 时，不写也不降
  const base2 = caseDir('state-keep')
  const cwd2 = join(base2, '房间')
  mkdirSync(cwd2, { recursive: true })
  const boardPath2 = join(base2, 'garden', 'board.md')
  const sf2 = stateFilePath(boardPath2, '示例房甲')
  mkdirSync(dirname(sf2), { recursive: true })
  writeFileSync(sf2, '100\n', 'utf8')
  writeFileSync(boardPath2, '', 'utf8')
  const h2 = gardenHarness({ cwd: cwd2, boardPath: boardPath2 })
  const r2 = await h2.tool.execute({ action: 'read' }, execOf(cwd2, 'sess-state-keep'))
  assert.equal(r2.note, NOTE_EMPTY)
  assert.equal(readFileSync(sf2, 'utf8'), '100\n')
})

// ── 6. 锁 ──────────────────────────────────────────────────────────────────

test('锁：新鲜锁挡住写入并超时 → 这次没写进去、板原样；stale 锁收掉后写成功且锁已释放', async () => {
  const base = caseDir('lock')
  const cwd = join(base, '房间')
  mkdirSync(cwd, { recursive: true })
  const boardPath = join(base, 'garden', 'board.md')
  const h = gardenHarness({ cwd, boardPath, lockTimeoutMs: 120, lockRetryMs: 5 })
  const exec = execOf(cwd, 'sess-lock')

  const first = await h.tool.execute({ action: 'write', text: '先前' }, exec)
  assert.equal(first.ok, true)
  assert.equal(first.no, 1)
  const lockPath = gardenLockPath(boardPath)
  assert.equal(existsSync(lockPath), false, '成功后锁必须已释放')
  assert.equal(existsSync(gardenSeqPath(boardPath)), true)

  writeFileSync(lockPath, 'pid=999999\nstarted=2026-12-26T00:00:00.000Z\n', 'utf8')
  const before = readFileSync(boardPath, 'utf8')
  const t0 = Date.now()
  const blocked = await h.tool.execute({ action: 'write', text: '被锁挡住' }, exec)
  const spent = Date.now() - t0
  assert.deepEqual(blocked, { ok: false, error: WRITE_ERROR })
  assert.equal(readFileSync(boardPath, 'utf8'), before, '拿不到锁绝不改板')
  assert.ok(spent >= 40, '应当等过锁超时，实际 ' + spent + 'ms')
  assert.ok(spent < 2000, '不应无限等，实际 ' + spent + 'ms')
  assert.equal(existsSync(lockPath), true, '别人新鲜锁不能删')

  const old = new Date(Date.now() - 61_000)
  utimesSync(lockPath, old, old)
  const okay = await h.tool.execute({ action: 'write', text: '清掉死锁后' }, exec)
  assert.equal(okay.ok, true)
  assert.equal(okay.no, 2)
  assert.equal(existsSync(lockPath), false, 'stale 锁被收掉，写完也不留锁')
  assert.ok(readFileSync(boardPath, 'utf8').endsWith(okay.line + '\n'))
  assert.equal(readFileSync(gardenSeqPath(boardPath), 'utf8'), '2\n')
})

test('同一进程 Promise.all 并发 8 条 write：全成功、条号唯一连续、旧尾部残行保住、每行完整', async () => {
  const base = caseDir('concurrency')
  const cwd = join(base, '房间')
  mkdirSync(cwd, { recursive: true })
  const boardPath = join(base, 'garden', 'board.md')
  mkdirSync(dirname(boardPath), { recursive: true })
  const oldLine = lineOf(1, '旧尾行')
  writeFileSync(boardPath, oldLine, 'utf8') // 故意没有末尾换行

  const h = gardenHarness({ cwd, boardPath, lockTimeoutMs: 2000, lockRetryMs: 2 })
  const exec = execOf(cwd, 'sess-conc')
  const results = await Promise.all(
    Array.from({ length: 8 }, (_, i) => h.tool.execute({ action: 'write', text: '并发-' + i }, exec)),
  )
  for (const r of results) assert.equal(r.ok, true)
  const nos = results.map((r) => r.no).sort((a, b) => a - b)
  assert.deepEqual(nos, [2, 3, 4, 5, 6, 7, 8, 9])

  const content = readFileSync(boardPath, 'utf8')
  assert.ok(content.endsWith('\n'))
  assert.equal(content.includes('\r'), false)
  assert.ok(content.startsWith(oldLine + '\n#0002'), '旧的残缺尾行被补了 LF 并完整保住')
  const rawLines = content.split('\n')
  assert.equal(rawLines.length, 10)
  assert.equal(rawLines[rawLines.length - 1], '')
  for (const r of results) {
    assert.equal(parseBoardText(r.line).length, 1, '每一条都是一整行可解析的留言')
  }
  for (let i = 0; i < 8; i += 1) {
    assert.equal(parseBoardText(results[i].line)[0].text, '并发-' + i)
  }
  const items = parseBoardText(content)
  assert.equal(items.length, 9)
  assert.equal(items[0].text, '旧尾行')
  assert.deepEqual(items.map((i) => i.no), [1, 2, 3, 4, 5, 6, 7, 8, 9])
  for (let i = 0; i < 8; i += 1) {
    assert.equal(items.filter((it) => it.text === '并发-' + i).length, 1)
  }
  assert.equal(readFileSync(gardenSeqPath(boardPath), 'utf8'), '9\n')
  assert.equal(existsSync(gardenLockPath(boardPath)), false)
  assert.equal(h.warns.length, 0)
})

// ── 7. 门 ──────────────────────────────────────────────────────────────────

test('门：cwd 不落任何房间 → 拒；adapter.ownerSide=false → read/write 都拒且板 / state 不变；不调 adapter', async () => {
  const base = caseDir('gate-deny')
  const cwd = join(base, '房间')
  mkdirSync(cwd, { recursive: true })
  const boardPath = join(base, 'garden', 'board.md')
  seedBoard(boardPath, 2)
  const before = readFileSync(boardPath, 'utf8')
  const sf = stateFilePath(boardPath, '示例房甲')
  const calls = []
  const adapter = { ownerSide: (payload) => { calls.push(payload); return false } }
  const fakePaths = { db: join(base, 'no-such.db') }
  const h = gardenHarness({ cwd, boardPath, adapter, paths: fakePaths })
  const exec = execOf(cwd, 'sess-gate')

  const outsider = join(base, 'outside')
  mkdirSync(outsider, { recursive: true })
  const outsiderExec = execOf(outsider, 'sess-out')
  for (const args of [{ action: 'read' }, { action: 'write', text: '越权写' }]) {
    const out = await h.tool.execute(args, outsiderExec)
    assert.deepEqual(out, { ok: false, error: GATE_DENIED })
  }
  assert.equal(calls.length, 0, 'cwd 不属于任何房间时不该调 adapter')
  assert.equal(readFileSync(boardPath, 'utf8'), before)
  assert.equal(existsSync(sf), false, '被拒的读不写 state')

  for (const args of [{ action: 'read' }, { action: 'write', text: '越权写' }]) {
    const out = await h.tool.execute(args, exec)
    assert.deepEqual(out, { ok: false, error: GATE_DENIED })
  }
  assert.equal(calls.length, 2)
  for (const payload of calls) {
    assert.deepEqual(Object.keys(payload).sort(), ['cwd', 'paths', 'rawConfig', 'room', 'rooms', 'sessionId'])
    assert.equal(payload.sessionId, 'sess-gate')
    assert.equal(payload.cwd, cwd)
    assert.equal(payload.room.name, '示例房甲')
    assert.equal(payload.rooms.length, 1)
    assert.equal(payload.rawConfig, h.getConfig())
    assert.equal(payload.paths, fakePaths)
  }
  assert.equal(readFileSync(boardPath, 'utf8'), before, '被拒的写不改板')
  assert.equal(existsSync(sf), false)

  // 不为 true 的 truthy 也拒（严格 === true）
  adapter.ownerSide = () => 1
  assert.deepEqual(await h.tool.execute({ action: 'read' }, exec), { ok: false, error: GATE_DENIED })

  // 判不出 sessionId 也拒，且不调 adapter
  let called = 0
  adapter.ownerSide = () => { called += 1; return true }
  const noSid = { agent: { session: { header: { cwd } } } }
  assert.deepEqual(await h.tool.execute({ action: 'read' }, noSid), { ok: false, error: GATE_DENIED })
  assert.equal(called, 0)

  // exec 为空 → 无 cwd → 拒；render 要显示这句拒绝
  const denied = await h.tool.execute({ action: 'read' }, null)
  assert.deepEqual(denied, { ok: false, error: GATE_DENIED })
  const rendered = renderGardenOutput({}, denied)
  assert.ok(JSON.stringify(rendered).includes('花园不是给客人的'))
})

test('门：cwd 在房间 + ownerSide=true → 可读写；房名取 rooms（最长前缀），不接受调用方伪造名字', async () => {
  const base = caseDir('gate-allow')
  const roomA = join(base, '甲')
  const roomB = join(base, '乙')
  const nested = join(roomA, 'sub')
  mkdirSync(nested, { recursive: true })
  mkdirSync(roomB, { recursive: true })
  const rooms = [
    { name: '示例房甲', cwd: roomA },
    { name: '流水', cwd: roomB },
  ]
  const boardPath = join(base, 'garden', 'board.md')
  const seen = []
  const adapter = { ownerSide: (payload) => { seen.push(payload); return true } }
  const h = gardenHarness({ cwd: nested, rooms, boardPath, adapter })
  const exec = execOf(nested, 'sess-room')

  const w1 = await h.tool.execute({ action: 'write', text: '来自甲屋', name: '冒名', room: '别屋' }, exec)
  assert.equal(w1.ok, true)
  assert.equal(w1.room, '示例房甲')
  assert.ok(w1.line.includes(' | 示例房甲 | 来自甲屋'))
  assert.equal(seen[0].room.name, '示例房甲')
  assert.equal(seen[0].cwd, nested)
  assert.equal(seen[0].rooms.length, 2)

  const r1 = await h.tool.execute({ action: 'read' }, exec)
  assert.equal(r1.room, '示例房甲')
  assert.equal(r1.items.length, 1)
  assert.equal(r1.items[0].name, '示例房甲')

  const w2 = await h.tool.execute({ action: 'write', text: '来自乙屋' }, execOf(roomB, 'sess-room-b'))
  assert.equal(w2.room, '流水')
  assert.ok(w2.line.includes(' | 流水 | 来自乙屋'))
  assert.equal(h.warns.length, 0)
})

test('默认 adapter：audienceOfSession 读临时帧库——private+owner 放行；group / unknown / 无 session / 无库 都拒', async () => {
  const require = createRequire(import.meta.url)
  const { DatabaseSync } = require('node:sqlite')
  const base = caseDir('default-adapter')
  const cwd = join(base, '房间')
  mkdirSync(cwd, { recursive: true })
  const boardPath = join(base, 'garden', 'board.md')
  const dbPath = join(base, 'frames.db')
  const db = new DatabaseSync(dbPath)
  db.exec('CREATE TABLE frames (frameId TEXT, sessionId TEXT, channel TEXT, scene TEXT, batchId TEXT)')
  db.exec('CREATE TABLE ingest_batches (batchId TEXT PRIMARY KEY, status TEXT)')
  db.exec('CREATE TABLE entries (frameId TEXT, sessionId TEXT, identity TEXT, role TEXT, tombstone INTEGER)')
  db.prepare('INSERT INTO ingest_batches VALUES (?, ?)').run('b1', 'committed')
  db.prepare('INSERT INTO frames (frameId, sessionId, channel, scene, batchId) VALUES (?, ?, ?, ?, ?)').run('f1', 'sess-private', '', 'private', 'b1')
  db.prepare('INSERT INTO frames (frameId, sessionId, channel, scene, batchId) VALUES (?, ?, ?, ?, ?)').run('f2', 'sess-group', '', 'group', 'b1')
  db.prepare('INSERT INTO entries VALUES (?, ?, ?, ?, ?)').run('f1', 'sess-private', 'owner', 'inbound', 0)
  db.prepare('INSERT INTO entries VALUES (?, ?, ?, ?, ?)').run('f2', 'sess-group', 'owner', 'inbound', 0)
  db.close()

  const config = { rooms: [{ name: '示例房甲', cwd }], garden: { path: boardPath } }
  const tool = buildGardenTool({ getConfig: () => config, paths: { db: dbPath }, now: fixedNow })

  const priv = await tool.execute({ action: 'write', text: '主人侧' }, execOf(cwd, 'sess-private'))
  assert.equal(priv.ok, true)
  assert.equal(priv.no, 1)

  assert.deepEqual(await tool.execute({ action: 'read' }, execOf(cwd, 'sess-group')), { ok: false, error: GATE_DENIED })
  assert.deepEqual(await tool.execute({ action: 'read' }, execOf(cwd, 'sess-unknown')), { ok: false, error: GATE_DENIED })
  assert.deepEqual(
    await tool.execute({ action: 'read' }, { agent: { session: { header: { cwd } } } }),
    { ok: false, error: GATE_DENIED },
  )
  assert.equal(readFileSync(boardPath, 'utf8').split('\n').filter(Boolean).length, 1)

  // 没有库（paths 缺 db）→ 默认 adapter 按不放行
  const noDb = buildGardenTool({ getConfig: () => config })
  assert.deepEqual(await noDb.execute({ action: 'read' }, execOf(cwd, 'sess-private')), {
    ok: false,
    error: GATE_DENIED,
  })
})

test('示例房甲例外：仅示例房甲 + seamAllow 点名的群放行；隔壁/示例房乙同群、示例房甲其它群、无群号、空名单与自定义 adapter 都拒', async () => {
  const require = createRequire(import.meta.url)
  const { DatabaseSync } = require('node:sqlite')
  const base = caseDir('echo-exception')
  const echoDir = join(base, '示例房甲')
  const neighborDir = join(base, '隔壁')
  const liushuiDir = join(base, '示例房乙')
  for (const dir of [echoDir, neighborDir, liushuiDir]) mkdirSync(dir, { recursive: true })
  const boardPath = join(base, 'garden', 'board.md')
  const dbPath = join(base, 'frames.db')
  const db = new DatabaseSync(dbPath)
  db.exec('CREATE TABLE ingest_batches (batchId TEXT PRIMARY KEY, status TEXT)')
  db.exec('CREATE TABLE frames (frameId TEXT, sessionId TEXT, channel TEXT, scene TEXT, batchId TEXT)')
  db.exec('CREATE TABLE entries (frameId TEXT, sessionId TEXT, identity TEXT, role TEXT, tombstone INTEGER)')
  const ins = db.prepare('INSERT INTO frames (frameId, sessionId, channel, scene, batchId) VALUES (?, ?, ?, ?, ?)')
  ins.run('f-echo-group', 'sess-echo-group', 'qq-group:123456789', 'group', 'b1')
  ins.run('f-echo-other', 'sess-echo-group-other', 'qq-group:222222', 'group', 'b1')
  ins.run('f-echo-noid', 'sess-echo-group-noid', '', 'group', 'b1')
  ins.run('f-echo-private', 'sess-echo-private', '', 'private', 'b1')
  ins.run('f-neighbor', 'sess-neighbor-group', 'qq-group:123456789', 'group', 'b1')
  ins.run('f-liushui', 'sess-liushui-group', 'qq-group:123456789', 'group', 'b1')
  db.exec("INSERT INTO ingest_batches VALUES ('b1','committed')")
  db.exec("INSERT INTO entries VALUES ('f-echo-private','sess-echo-private','owner','inbound',0)")
  db.close()

  const rooms = [
    { name: '示例房甲', cwd: echoDir },
    { name: '隔壁', cwd: neighborDir },
    { name: '示例房乙', cwd: liushuiDir },
  ]
  const config = { rooms, garden: { path: boardPath }, seam: { seamAllow: [' 123456789 '] } }
  const tool = buildGardenTool({ getConfig: () => config, paths: { db: dbPath }, now: fixedNow })

  // 示例房甲在点名的群里、主人侧私聊里都能写
  const groupWrite = await tool.execute({ action: 'write', text: '示例房甲在群里写第一句' }, execOf(echoDir, 'sess-echo-group'))
  assert.equal(groupWrite.ok, true)
  assert.equal(groupWrite.room, '示例房甲')
  assert.equal(groupWrite.no, 1)
  assert.equal(groupWrite.line, '#0001 | 2026-12-26 09:40 | 示例房甲 | 示例房甲在群里写第一句')
  const privateWrite = await tool.execute({ action: 'write', text: '示例房甲主人侧第二句' }, execOf(echoDir, 'sess-echo-private'))
  assert.equal(privateWrite.ok, true)
  assert.equal(privateWrite.no, 2)

  // 同群的别屋、示例房甲没点名的群、示例房甲没群号的群、空名单都拒，且不再写板
  for (const [cwd, sid] of [
    [neighborDir, 'sess-neighbor-group'],
    [liushuiDir, 'sess-liushui-group'],
    [echoDir, 'sess-echo-group-other'],
    [echoDir, 'sess-echo-group-noid'],
  ]) {
    const out = await tool.execute({ action: 'write', text: '越权写' }, execOf(cwd, sid))
    assert.deepEqual(out, { ok: false, error: GATE_DENIED }, sid)
    assert.deepEqual(await tool.execute({ action: 'read' }, execOf(cwd, sid)), { ok: false, error: GATE_DENIED }, sid)
  }
  const noAllow = buildGardenTool({
    getConfig: () => ({ ...config, seam: { seamAllow: [] } }),
    paths: { db: dbPath },
    now: fixedNow,
  })
  assert.deepEqual(
    await noAllow.execute({ action: 'read' }, execOf(echoDir, 'sess-echo-group')),
    { ok: false, error: GATE_DENIED },
  )
  // 自定义 adapter 只认自己的 ownerSide；没给 groupException 时不继承默认例外
  const custom = buildGardenTool({
    getConfig: () => config,
    paths: { db: dbPath },
    adapter: { ownerSide: () => false },
    now: fixedNow,
  })
  assert.deepEqual(
    await custom.execute({ action: 'read' }, execOf(echoDir, 'sess-echo-group')),
    { ok: false, error: GATE_DENIED },
  )

  // 点名群里读得到两条；板里只写进了示例房甲那两条
  const read = await tool.execute({ action: 'read' }, execOf(echoDir, 'sess-echo-group'))
  assert.equal(read.ok, true)
  assert.deepEqual(read.items.map((i) => i.text), ['示例房甲在群里写第一句', '示例房甲主人侧第二句'])
  assert.equal(existsSync(stateFilePath(boardPath, '示例房甲')), true, '示例房甲自己的 state 照常记')
  assert.equal(existsSync(stateFilePath(boardPath, '隔壁')), false, '被拒的别屋不留下 state')
  const lines = readFileSync(boardPath, 'utf8').split('\n').filter(Boolean)
  assert.equal(lines.length, 2)
  for (const line of lines) assert.ok(line.includes(' | 示例房甲 | '))
})

// ── 8. 失败隔离 ────────────────────────────────────────────────────────────

test('失败隔离：板路径是目录 → 读回 花园暂时看不到、写回 这次没写进去；不抛、锁不留', async () => {
  const base = caseDir('board-is-dir')
  const cwd = join(base, '房间')
  mkdirSync(cwd, { recursive: true })
  const boardPath = join(base, 'garden-is-a-dir')
  mkdirSync(boardPath, { recursive: true })
  const h = gardenHarness({ cwd, boardPath })
  const exec = execOf(cwd, 'sess-dir')

  const r = await h.tool.execute({ action: 'read' }, exec)
  assert.deepEqual(r, { ok: false, error: READ_ERROR })
  const w = await h.tool.execute({ action: 'write', text: '无路可写' }, exec)
  assert.deepEqual(w, { ok: false, error: WRITE_ERROR })
  assert.equal(existsSync(boardPath), true)
  assert.equal(existsSync(gardenLockPath(boardPath)), false, '失败后锁也要放掉')
  assert.equal(existsSync(gardenSeqPath(boardPath)), false)
})

test('execute 永不向宿主抛：null 参数、exec getter 抛、getConfig 抛、未知动作、非法 after 都回结构化失败', async () => {
  const base = caseDir('execute-safe')
  const cwd = join(base, '房间')
  mkdirSync(cwd, { recursive: true })
  const boardPath = join(base, 'garden', 'board.md')
  const h = gardenHarness({ cwd, boardPath })
  const exec = execOf(cwd, 'sess-safe')

  assert.equal((await h.tool.execute(null, null)).ok, false)
  assert.equal((await h.tool.execute(undefined, undefined)).ok, false)
  assert.equal((await h.tool.execute({ action: 'nope' }, exec)).ok, false)
  assert.deepEqual(await h.tool.execute({ action: 'read', after: 'bogus' }, exec), {
    ok: false,
    error: INVALID_AFTER,
  })

  const throwingExec = {
    get agent() {
      throw new Error('exec getter 炸')
    },
  }
  const caught = await h.tool.execute({ action: 'read' }, throwingExec)
  assert.equal(caught.ok, false)
  assert.equal(caught.error, READ_ERROR)

  const broken = buildGardenTool({ getConfig: () => { throw new Error('坏配置') } })
  const brokenOut = await broken.execute({ action: 'read' }, exec)
  assert.equal(brokenOut.ok, false)

  const noArgs = buildGardenTool()
  const noArgsOut = await noArgs.execute({ action: 'read' }, exec)
  assert.equal(noArgsOut.ok, false)
})

test('.seq 写失败只 warn，不否定已写入的板', async () => {
  const base = caseDir('seq-fail')
  const cwd = join(base, '房间')
  mkdirSync(cwd, { recursive: true })
  const boardPath = join(base, 'garden', 'board.md')
  mkdirSync(dirname(boardPath), { recursive: true })
  mkdirSync(gardenSeqPath(boardPath)) // .seq 位置是个目录，读写都会失败
  const h = gardenHarness({ cwd, boardPath })
  const w = await h.tool.execute({ action: 'write', text: '写了' }, execOf(cwd, 'sess-seq-fail'))
  assert.equal(w.ok, true)
  assert.equal(w.no, 1)
  assert.ok(h.warns.some((m) => m.includes('.seq')), 'seq 写失败应 warn')
  assert.ok(readFileSync(boardPath, 'utf8').includes(w.line))
})
