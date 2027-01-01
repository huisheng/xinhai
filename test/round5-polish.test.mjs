import '../support/hub-store.mjs'
/**
 * round5-polish.test.mjs —— 第四轮 P2 保留项（R4-20）只读验证：
 *   - 面板路由前的回环 Host / 同源检查（Origin、Referer、sec-fetch-site、端口）；
 *   - 管理动作通道：tool 一律拒；panel / cli / direct 可走；boot 的面板闭包强制 __channel='panel'，
 *     外来 __channel 不能把面板调用伪装成 cli（也不能伪装成 tool 逃开面板语义）；
 *   - admin.mjs 的 delete-entry / gc 不带 --confirm 只预览，库内条目 / 冷存文件都还在；带 --confirm 才动。
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, mkdirSync, rmSync, readFileSync, writeFileSync, utimesSync, existsSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { spawnSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import { isAdmitted, isSameOrigin, registerRoutes, pkg } from '../lib/zhongshu/ui/panel.js'
import { runAction } from '../lib/hub/actions.js'
import { BudgetTracker } from '../lib/hub/budget.js'
import { resolveConfig, resolvePaths } from '../lib/store/config.js'
import { openDb } from '../lib/store/raw/db/db.js'
import { apply } from '../lib/zhongshu/index.js'

const ROOT = fileURLToPath(new URL('..', import.meta.url))
const TS = 1733452800000

function makeRoot() {
  const tmp = mkdtempSync(join(tmpdir(), 'xh-r420-'))
  const dirs = { tmp, dataDir: join(tmp, 'xinhai'), fishRoot: join(tmp, 'fish'), dshHome: join(tmp, 'home') }
  for (const d of [dirs.dataDir, dirs.fishRoot, dirs.dshHome]) mkdirSync(d, { recursive: true })
  return dirs
}

function seedEntry(dbPath, entryId = 'r420:1', text = 'R4-20 待删正文') {
  const store = openDb(dbPath)
  try {
    store.db.prepare('INSERT INTO entries (entryId, frameId, sessionId, seq, role, identity, sourceKind, text, textNorm, textHash, tombstone, ts, createdAt) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?)')
      .run(entryId, 'f:1', 'sess_r420', 1, 'inbound', 'owner', 'user', text, text, 'hash-r420', 0, TS, TS)
  } finally { store.close() }
}

function readEntry(dbPath, entryId = 'r420:1') {
  const store = openDb(dbPath)
  try { return store.db.prepare('SELECT entryId, tombstone, textNorm, textHash FROM entries WHERE entryId = ?').get(entryId) }
  finally { store.close() }
}

test('R4-20 回环 Host：只认裸 localhost / 127.0.0.1 / ::1，后缀与内网地址不混进', () => {
  const admit = (host) => isAdmitted({ headers: { host } })
  assert.equal(admit('localhost'), true)
  assert.equal(admit('LOCALHOST:5173'), true, '大小写归一')
  assert.equal(admit('127.0.0.1:5173'), true)
  assert.equal(admit('[::1]:9999'), true)
  assert.equal(admit('127.0.0.1.evil.example'), false)
  assert.equal(admit('localhost.evil.example'), false)
  assert.equal(admit('evil.example/127.0.0.1'), false)
  assert.equal(admit('0.0.0.0'), false)
  assert.equal(admit('192.168.1.8:5173'), false)
  assert.equal(admit(undefined), false)
})

test('R4-20 同源：端口 / 主机不同拒；Origin 在就按 Origin 裁决（空串 / null 不回落 Referer）；sec-fetch-site 跨站拒', () => {
  const check = (headers) => isSameOrigin({ headers })
  assert.equal(check({ host: '127.0.0.1:5173', origin: 'http://127.0.0.1:5173' }), true)
  assert.equal(check({ host: '127.0.0.1:5173', origin: 'http://127.0.0.1:5174' }), false, '同主机不同端口拒')
  assert.equal(check({ host: 'localhost:5173', origin: 'http://127.0.0.1:5173' }), false, 'hostname 不等不算同源')
  assert.equal(check({ host: '127.0.0.1:80', origin: 'http://127.0.0.1' }), true, '默认端口可比')
  assert.equal(check({ host: '127.0.0.1:5173', origin: 'null' }), false)
  assert.equal(check({ host: '127.0.0.1:5173', origin: '' }), false)
  assert.equal(check({ host: '127.0.0.1:5173', origin: '', referer: 'http://127.0.0.1:5173/settings' }), false, 'Origin 出现即裁决，不回落 Referer')
  assert.equal(check({ host: '127.0.0.1:5173', origin: 'not a url', referer: 'http://127.0.0.1:5173/settings' }), false)
  assert.equal(check({ host: '127.0.0.1:5173', referer: 'http://127.0.0.1:5173/settings' }), true)
  assert.equal(check({ host: '127.0.0.1:5173', referer: 'http://127.0.0.1:5174/settings' }), false)
  assert.equal(check({ host: '127.0.0.1:5173', 'sec-fetch-site': 'cross-site', origin: 'http://127.0.0.1:5173' }), false)
  assert.equal(check({ host: '127.0.0.1:5173', 'sec-fetch-site': 'same-site' }), false)
  assert.equal(check({ host: '127.0.0.1:5173', 'sec-fetch-site': 'none' }), true)
  assert.equal(check({ host: '127.0.0.1:5173' }), true, '无 Origin / Referer 的 curl 直连放行')
  assert.equal(check({ 'sec-fetch-site': 'none' }), false, '缺 Host 不放行')
})

/** 最小 req/res：路由要 async 迭代 body，res 收状态码与 JSON 串。 */
function fakeReq(body, headers = {}) {
  const chunks = [Buffer.from(body, 'utf8')]
  return {
    method: 'POST',
    headers: { host: '127.0.0.1:5173', 'content-type': 'application/json', ...headers },
    async *[Symbol.asyncIterator]() { for (const c of chunks) yield c },
  }
}
function fakeRes() {
  const out = { status: 0, body: '' }
  return { out, writeHead(status) { out.status = status }, end(text) { out.body = String(text ?? '') } }
}
function fakeServer() {
  const routes = new Map()
  return { routes, register({ path, handler }) { routes.set(path, handler); return () => routes.delete(path) } }
}

test('R4-20 面板 /action 路由：非回环 Host、跨源 Origin、cross-site、跨端口都在 adminAction 之前 403', async () => {
  const server = fakeServer()
  const calls = []
  const wiring = { adminAction: async (action, args) => { calls.push({ action, args }); return { ok: true, text: 'stub' } } }
  const off = registerRoutes({ webServer: server }, wiring)
  assert.equal(typeof off, 'function')
  const handler = server.routes.get(`/api/${pkg}/action`)
  assert.equal(typeof handler, 'function')
  const call = async (headers) => {
    const res = fakeRes()
    await handler(fakeReq(JSON.stringify({ action: 'diag', args: {} }), headers), res)
    return res.out
  }
  let out = await call({ host: 'example.com' })
  assert.equal(out.status, 403); assert.match(out.body, /来源不匹配/)
  out = await call({ origin: 'http://evil.example' })
  assert.equal(out.status, 403); assert.match(out.body, /非同源来源/)
  out = await call({ 'sec-fetch-site': 'cross-site' })
  assert.equal(out.status, 403)
  out = await call({ origin: 'http://127.0.0.1:5999' })
  assert.equal(out.status, 403)
  assert.equal(calls.length, 0, '被拒的请求根本碰不到 adminAction')
  out = await call({ origin: 'http://127.0.0.1:5173' })
  assert.equal(out.status, 200); assert.equal(JSON.parse(out.body).ok, true)
  assert.equal(calls.length, 1); assert.equal(calls[0].action, 'diag')
  off()
})

test('R4-20 管理动作通道：tool 拒，panel / cli / direct 放行；boot 强制 panel 通道，外来 __channel 覆盖不了', async () => {
  const { tmp, dataDir, fishRoot, dshHome } = makeRoot()
  try {
    const dbPath = join(dataDir, 'frames.db')
    let s = openDb(dbPath); s.close()
    const cfg = resolveConfig({})
    cfg.paths = resolvePaths({ dataDir, fishRoot, dshHome })
    const opened = openDb(dbPath)
    try {
      const budget = new BudgetTracker(cfg.budget)
      const blocked = runAction(opened.db, 'delete-entry', { entry: 'r420:1', __channel: 'tool' }, budget, cfg)
      assert.equal(blocked.ok, false, '工具通道的管理动作必须被拒')
      assert.match(blocked.note, /管理动作请走本机面板或命令行/)
      for (const channel of ['panel', 'cli', undefined]) {
        const args = { entry: 'r420:1' }
        if (channel) args.__channel = channel
        const res = runAction(opened.db, 'delete-entry', args, budget, cfg)
        assert.equal(res.ok, true, `通道 ${channel} 应放行`)
        assert.match(res.text, /预览/)
      }
    } finally { opened.close() }

    const ctx = { logger: { warn() {}, info() {}, error() {} }, tools: { register() {} } }
    const app = apply(ctx, { dataDir, fishRoot, dshHome, features: {} })
    try {
      // 面板闭包把 __channel 强制写回 panel：传 tool 不会被工具门拦，传 cli 也不能留下 cli 语义。
      const spoofTool = await app.adminAction('delete-entry', { entry: 'r420:spoof', __channel: 'tool' })
      assert.equal(spoofTool.ok, true)
      assert.match(spoofTool.text, /预览/)
      const spoofCli = await app.adminAction('delete-entry', { entry: 'r420:spoof2', __channel: 'cli' })
      assert.equal(spoofCli.ok, true)
      assert.match(spoofCli.text, /预览/)
    } finally { app.dispose() }

    // 源码不变量：面板通道最后写 __channel: 'panel'（展开在前、覆盖在后），CLI 固定 cli，工具面固定 tool；
    // 管理门只按 __channel === 'tool' 拒 —— 所以面板最多只能是 panel，靠 __channel:'cli' 不会绕过任何额外限制。
    const toolSrc = readFileSync(join(ROOT, 'lib', 'hub', 'tool.js'), 'utf8')
    assert.ok(toolSrc.includes("const channelArgs = { ...(args && typeof args === 'object' ? args : {}), __channel: 'panel' }"))
    assert.ok(toolSrc.includes("const effectiveArgs = { ...base, __channel: 'tool' }"))
    assert.equal(existsSync(join(ROOT, 'lib', 'boot', 'index.js')), false, '临时 boot shim 已清理')
    const adminSrc = readFileSync(join(ROOT, 'scripts', 'admin.mjs'), 'utf8')
    assert.ok(adminSrc.includes("{ ...args.flags, __channel: 'cli' }"))
    const actionsSrc = readFileSync(join(ROOT, 'lib', 'hub', 'actions.js'), 'utf8')
    assert.ok(actionsSrc.includes("MANAGEMENT_ACTIONS.has(action) && channelOfArgs(args) === CHANNELS.TOOL"))
  } finally { rmSync(tmp, { recursive: true, force: true }) }
})

test('R4-20 admin.mjs 默认 dry-run：delete-entry / gc 不带 --confirm 只预览，库与冷存都不动；带 --confirm 才动手', () => {
  const { tmp, dataDir, fishRoot, dshHome } = makeRoot()
  try {
    const dbPath = join(dataDir, 'frames.db')
    let s = openDb(dbPath); s.close()
    seedEntry(dbPath, 'r420:1', 'R4-20 待删正文')
    const coldDir = join(dataDir, 'cold')
    mkdirSync(join(coldDir, 'sess_gc'), { recursive: true })
    const coldFile = join(coldDir, 'sess_gc', 'chunk.bin')
    writeFileSync(coldFile, Buffer.alloc(2048, 7))
    const old = Date.now() / 1000 - 30 * 86400
    utimesSync(coldFile, old, old); utimesSync(join(coldDir, 'sess_gc'), old, old)

    const run = (argv) => spawnSync(process.execPath, ['--experimental-sqlite', '--no-warnings', join(ROOT, 'scripts', 'admin.mjs'), ...argv, '--data-dir', dataDir, '--fish-root', fishRoot, '--dsh-home', dshHome], { encoding: 'utf8', cwd: ROOT })

    const del = run(['delete-entry', '--entry', 'r420:1'])
    assert.equal(del.status, 0, del.stderr + del.stdout)
    assert.match(del.stdout, /预览/)
    assert.match(del.stdout, /confirm:true/)
    let row = readEntry(dbPath)
    assert.equal(row.tombstone, 0, '不带 --confirm 的 delete-entry 不能打墓碑')
    assert.equal(row.textNorm, 'R4-20 待删正文', '原句不能被改')

    const gcPreview = run(['gc', '--older-than', '1'])
    assert.equal(gcPreview.status, 0, gcPreview.stderr + gcPreview.stdout)
    assert.match(gcPreview.stdout, /预览清理/)
    assert.match(gcPreview.stdout, /sess_gc/)
    assert.equal(existsSync(coldFile), true, '不带 --confirm 的 gc 不能删冷存')

    // 对照：带 --confirm 才会改（同一临时库，确认默认确实是预览而非真删）。
    const delConfirmed = run(['delete-entry', '--entry', 'r420:1', '--confirm'])
    assert.equal(delConfirmed.status, 0, delConfirmed.stderr + delConfirmed.stdout)
    row = readEntry(dbPath)
    assert.equal(row.tombstone, 1, '带 --confirm 后条目打墓碑')
    const gcConfirmed = run(['gc', '--older-than', '1', '--confirm'])
    assert.equal(gcConfirmed.status, 0, gcConfirmed.stderr + gcConfirmed.stdout)
    assert.match(gcConfirmed.stdout, /已清冷存/)
    assert.equal(existsSync(coldFile), false, '带 --confirm 后才删冷存文件')
  } finally { rmSync(tmp, { recursive: true, force: true }) }
})