import { test } from 'node:test'
import assert from 'node:assert/strict'
import { existsSync, readFileSync, readdirSync } from 'node:fs'
import { dirname, join, posix } from 'node:path'
import { fileURLToPath } from 'node:url'

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..')
const BASELINE_TRANSITION_LIMIT = 0

function stripComments(src) {
  return src.replace(/\/\*[\s\S]*?\*\//g, '').replace(/(^|[^:])\/\/[^\n]*/g, '$1')
}

function specsOf(src) {
  const s = stripComments(src)
  const out = []
  for (const m of s.matchAll(/\bimport\s+(?!\()(?:[^'"]*?\s+from\s+)?['"]([^'"]+)['"]/gs)) out.push({ spec: m[1], kind: 'import' })
  for (const m of s.matchAll(/\bexport\s+(?:\*(?:\s+as\s+[A-Za-z_$][\w$]*)?|\{[^}]*\})\s+from\s+['"]([^'"]+)['"]/gs)) out.push({ spec: m[1], kind: 'export' })
  for (const m of s.matchAll(/\bimport\s*\(\s*['"]([^'"]+)['"]\s*\)/g)) out.push({ spec: m[1], kind: 'dynamic' })
  // GLM 审核 2026-12-31 第 4 项：`const x = new URL('../seam/index.js', import.meta.url); import(x.href)` 这种
  // 变量形式的动态导入，import(...) 处抓不到字面量；把 new URL('….js', import.meta.url) 当作动态入口边一并扫描
  // （只看 .js；读 package.json 之类非模块资源不算）。
  for (const m of s.matchAll(/\bnew\s+URL\s*\(\s*['"]([^'"]+\.js)['"]\s*,\s*import\.meta\.url\s*\)/g)) out.push({ spec: m[1], kind: 'url-entry' })
  return out
}

function walkJs(dir, out = []) {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    if (entry.name.includes('.bak-')) continue
    const file = join(dir, entry.name)
    if (entry.isDirectory()) walkJs(file, out)
    else if (entry.name.endsWith('.js')) out.push(file)
  }
  return out
}

function collect() {
  const files = walkJs(join(ROOT, 'lib'))
  const edges = []
  const allSpecs = new Map()
  for (const file of files) {
    const rel = file.slice(ROOT.length + 1).split('\\').join('/')
    const specs = specsOf(readFileSync(file, 'utf8'))
    allSpecs.set(rel, specs)
    for (const sp of specs) {
      if (!sp.spec.startsWith('.')) continue
      let to = posix.normalize(posix.join(posix.dirname(rel), sp.spec))
      if (!to.endsWith('.js')) {
        if (existsSync(join(ROOT, to + '.js'))) to += '.js'
        else if (existsSync(join(ROOT, to, 'index.js'))) to += '/index.js'
      }
      edges.push({ from: rel, to, kind: sp.kind })
    }
  }
  return { files, edges, allSpecs }
}

const PUBLIC_ENTRY = /^lib\/(?!zhongshu\/)[^/]+\/index\.js$/

function classify(edge) {
  const { from, to } = edge
  if (from === 'lib/zhongshu/contract.js') return 'fatal'
  if (from === 'lib/boot/index.js') return to === 'lib/zhongshu/index.js' ? 'allowed' : 'fatal'
  if (from.startsWith('lib/boot/') || to.startsWith('lib/boot/') || to.startsWith('lib/ui/')) return 'fatal'
  if (from === 'lib/zhongshu/index.js') return to === 'lib/zhongshu/engine.js' ? 'allowed' : 'fatal'
  if (from === 'lib/zhongshu/gate.js') return (to === 'lib/zhongshu/contract.js' || to.startsWith('lib/zhongshu/ui/') || PUBLIC_ENTRY.test(to)) ? 'allowed' : 'fatal'
  if (from.startsWith('lib/zhongshu/ui/')) {
    if (to.startsWith('lib/zhongshu/ui/') || to === 'lib/zhongshu/contract.js' || PUBLIC_ENTRY.test(to)) return 'allowed'
    return 'fatal'
  }
  if (from === 'lib/zhongshu/engine.js') return (to.startsWith('lib/zhongshu/') || PUBLIC_ENTRY.test(to)) ? 'allowed' : 'fatal'
  if (from.startsWith('lib/zhongshu/')) return to.startsWith('lib/zhongshu/') ? 'allowed' : 'transition'
  const top = from.split('/')[1]
  if (to.startsWith('lib/' + top + '/')) return 'allowed'
  if (to === 'lib/zhongshu/contract.js') return 'allowed'
  if (to.startsWith('lib/zhongshu/')) return 'fatal'
  return 'transition'
}

const fmt = (edge) => edge.kind + ' ' + edge.from + ' -> ' + edge.to

test('依赖方向：契无导入；boot shim 已清理；门与门侧 UI 只接契/UI/业务公共入口；启可走业务公共入口；业务模块只许自身子树与契；特殊边先判错', () => {
  const { files, edges, allSpecs } = collect()
  assert.ok(files.length > 100, '应扫描到完整 lib 树')
  assert.deepEqual(allSpecs.get('lib/zhongshu/contract.js'), [], '契不得有任何 import/export/动态 import')
  assert.deepEqual(files.filter((f) => existsSync(f)).length, files.length)
  const unresolved = edges.filter((e) => !files.includes(join(ROOT, e.to)))
  assert.deepEqual(unresolved.map(fmt), [], '相对引用都应能解析到 lib 内文件')
  const fatal = edges.filter((e) => classify(e) === 'fatal').map(fmt).sort()
  assert.deepEqual(fatal, [], '越过永久边界的引用（含动态 import/export from）必须为零')
  const dynamic = edges.filter((e) => e.kind === 'dynamic').map(fmt).sort()
  assert.deepEqual(dynamic, [
    'dynamic lib/zhongshu/engine.js -> lib/chongming/index.js',
    'dynamic lib/zhongshu/engine.js -> lib/seam/index.js',
  ], '动态 import 也纳入依赖扫描')
  const urlEntries = edges.filter((e) => e.kind === 'url-entry').map(fmt).sort()
  assert.deepEqual(urlEntries, [
    'url-entry lib/zhongshu/engine.js -> lib/garden/index.js',
    'url-entry lib/zhongshu/engine.js -> lib/seam/index.js',
  ], 'new URL(…, import.meta.url) 形式的动态入口也纳入扫描，且只许启经业务公共入口')
  assert.deepEqual(edges.filter((e) => e.kind === 'url-entry' && !PUBLIC_ENTRY.test(e.to)).map(fmt), [], 'URL 入口不得指向业务模块内部文件')
  const engineOutbound = edges.filter((e) => e.from === 'lib/zhongshu/engine.js' && !e.to.startsWith('lib/zhongshu/'))
  assert.ok(engineOutbound.length >= 4, '启应经业务公共入口取用所需能力')
  assert.deepEqual(engineOutbound.filter((e) => !PUBLIC_ENTRY.test(e.to)).map(fmt), [], '启只经业务公共入口引用业务模块，不深引内部文件')
  const storeOrHubToGov = edges.filter((e) => (e.from.startsWith('lib/store/') || e.from.startsWith('lib/hub/')) && e.to.startsWith('lib/governance/')).map(fmt)
  assert.deepEqual(storeOrHubToGov, [], '归藏与溯流不得直接依赖治理账（检查器/规则加载器由启注入）')
  const engineToGov = engineOutbound.filter((e) => e.to.startsWith('lib/governance/')).map(fmt)
  assert.ok(engineToGov.includes('import lib/zhongshu/engine.js -> lib/governance/index.js'), '启经治理公共入口注入清除检查器与折叠规则加载器')
})

test('过渡白名单：精确匹配实际跨模块引用，只减不增', () => {
  const { edges } = collect()
  const allowFile = JSON.parse(readFileSync(join(ROOT, 'test', 'zhongshu-dependency-allowlist.json'), 'utf8'))
  assert.equal(allowFile.version, 1)
  assert.equal(allowFile.maxEntries, BASELINE_TRANSITION_LIMIT, '白名单容量上限不得上调')
  assert.ok(Array.isArray(allowFile.entries))
  assert.ok(allowFile.entries.length <= BASELINE_TRANSITION_LIMIT)
  assert.equal(new Set(allowFile.entries).size, allowFile.entries.length, '白名单不得有重复项')
  const actual = edges.filter((e) => classify(e) === 'transition').map(fmt).sort()
  const listed = allowFile.entries.slice().sort()
  const actualSet = new Set(actual)
  const listedSet = new Set(listed)
  const added = actual.filter((x) => !listedSet.has(x))
  const removed = listed.filter((x) => !actualSet.has(x))
  assert.deepEqual(added, [], '新增了未登记的跨模块引用')
  assert.deepEqual(removed, [], '实际引用已减少，请同步从白名单删除（白名单只减不增）')
  assert.ok(actual.length <= BASELINE_TRANSITION_LIMIT, '过渡边总数超过基线上限')
})

test('宿主接线静态边界：只有门直接调用 ctx.on / tools.register；启通过 createGate 装配', () => {
  const files = walkJs(join(ROOT, 'lib'))
  const gateFile = join(ROOT, 'lib', 'zhongshu', 'gate.js')
  const gateCode = stripComments(readFileSync(gateFile, 'utf8'))
  assert.match(gateCode, /ctx\.on\s*\(/)
  assert.match(gateCode, /tools\.register\s*\(/)
  for (const file of files) {
    if (file === gateFile) continue
    const code = stripComments(readFileSync(file, 'utf8'))
    const name = file.slice(ROOT.length + 1).split('\\').join('/')
    assert.doesNotMatch(code, /\bctx\s*\.\s*on\s*\(/, name + ' 不应直接 ctx.on')
    assert.doesNotMatch(code, /\bctx\s*\.\s*tools\s*\.\s*register\s*\(/, name + ' 不应直接 ctx.tools.register')
    assert.doesNotMatch(code, /\btools\s*\.\s*register\s*\(/, name + ' 不应直接 tools.register')
    assert.doesNotMatch(code, /\btoolRegister\b/, name + ' 不应接收 toolRegister 注入')
  }
  const engineCode = stripComments(readFileSync(join(ROOT, 'lib', 'zhongshu', 'engine.js'), 'utf8'))
  assert.match(engineCode, /const gate = createGate\(ctx\)/, '启只建一个门并从此转接')
  assert.equal(/\bcreateGate\(/.test(stripComments(readFileSync(join(ROOT, 'lib', 'store', 'hinge', 'auto-collect.js'), 'utf8'))), false, '采集调度不得自建门')
  assert.equal(existsSync(join(ROOT, 'lib', 'zhongshu', 'auto-collect.js')), false)
  assert.equal(existsSync(join(ROOT, 'lib', 'zhongshu', 'reconcile.js')), false)
  assert.equal(existsSync(join(ROOT, 'lib', 'boot')), false, '临时兼容 boot shim 已清理')
  assert.equal(existsSync(join(ROOT, 'lib', 'ui')), false, 'UI 已归门，旧 lib/ui 不保留')
  assert.equal(existsSync(join(ROOT, 'lib', 'zhongshu', 'ui', 'panel.js')), true, '门侧面板后端')
  assert.equal(existsSync(join(ROOT, 'lib', 'zhongshu', 'ui', 'client.js')), true, '门侧前端 bundle')
  assert.equal(existsSync(join(ROOT, 'lib', 'hub', 'world.js')), false, '旧世界转发口已清理')
  assert.equal(existsSync(join(ROOT, 'lib', 'hub', 'audience-ctx.js')), false, '旧受众转发口已清理')
  const panelCode = stripComments(readFileSync(join(ROOT, 'lib', 'zhongshu', 'ui', 'panel.js'), 'utf8'))
  assert.equal(/\bSELECT\b/.test(panelCode), false, 'UI 不直读库，库统计走归藏公共入口')
  assert.equal(/node:sqlite/.test(panelCode), false, 'UI 不直接碰 SQLite')
  assert.match(panelCode, /from '..\/..\/store\/index\.js'/)
  assert.match(panelCode, /from '..\/..\/hub\/index\.js'/)
  assert.equal(existsSync(join(ROOT, 'lib', 'store', 'duplicate-actions.js')), false)
  assert.equal(existsSync(join(ROOT, 'lib', 'governance', 'duplicate-actions.js')), true)
  assert.equal(existsSync(join(ROOT, 'lib', 'governance', 'index.js')), true, '治理账公共入口')
  const erasureGateCode = stripComments(readFileSync(join(ROOT, 'lib', 'store', 'hinge', 'intake', 'erasure-gate.js'), 'utf8'))
  assert.equal(/governance|erasure-ledger/.test(erasureGateCode), false, '归藏清除闸只接受注入检查器，不直接依赖治理账')
  assert.equal(existsSync(join(ROOT, 'lib', 'governance', 'raw-archive.js')), false, '原始留档已归归藏')
  assert.equal(existsSync(join(ROOT, 'lib', 'store', 'raw-archive.js')), true)
  assert.equal(existsSync(join(ROOT, 'lib', 'store', 'hinge', 'auto-collect.js')), true)
  assert.equal(existsSync(join(ROOT, 'lib', 'store', 'hinge', 'reconcile.js')), true)
  assert.equal(existsSync(join(ROOT, 'lib', 'store', 'index.js')), true)
  assert.equal(existsSync(join(ROOT, 'lib', 'hub', 'tool.js')), true, 'xh_suliu 工具定义/执行体在 hub/tool.js')
  assert.equal(existsSync(join(ROOT, 'lib', 'store', 'collect.js')), true, '采集与书库同步包装在 store/collect.js')
  assert.equal(existsSync(join(ROOT, 'lib', 'store', 'hub-port.js')), true, '归藏只读端口对象在 store/hub-port.js')
  const hubStorePortCode = stripComments(readFileSync(join(ROOT, 'lib', 'hub', 'store-port.js'), 'utf8'))
  assert.equal(/from\s+['"][^'"]*store\//.test(hubStorePortCode), false, 'hub/store-port.js 不直接依赖归藏')
  assert.match(hubStorePortCode, /getStorePort\(\)\.rules\.normalizeChannel/, '纯规则经归藏端口取用')
  assert.match(engineCode, /configureHubStorePort\(HUB_STORE_PORT\)/, '启在装配最前把归藏端口注入溯流')
  assert.match(stripComments(readFileSync(join(ROOT, 'lib', 'hub', 'index.js'), 'utf8')), /export \{ configureHubStorePort \} from '\.\/store-port\.js'/, '溯流公共入口显式转出端口装配')
  const erasureCode = stripComments(readFileSync(join(ROOT, 'lib', 'governance', 'erasure-ledger.js'), 'utf8'))
  assert.equal(/from\s+['"]\.\.\/store\//.test(erasureCode), false, '清除账不得直接依赖归藏（失效器由调用方注入）')
  assert.equal(/raw-archive/.test(erasureCode), false, '清除账不再引用原始留档模块')
  // 第五批：观隙 / 花园 / 重明不再直接依赖 hub/store，各自经自身 runtime-port 接收启注入的冻结端口。
  for (const rel of [
    'lib/store/aux-ports.js', 'lib/hub/aux-ports.js',
    'lib/seam/runtime-port.js', 'lib/garden/runtime-port.js', 'lib/chongming/runtime-port.js',
  ]) assert.equal(existsSync(join(ROOT, rel)), true, rel + ' 应存在')
  const auxPortSpecs = new Map(collect().allSpecs)
  for (const rel of ['lib/seam/runtime-port.js', 'lib/garden/runtime-port.js', 'lib/chongming/runtime-port.js']) {
    assert.deepEqual(auxPortSpecs.get(rel), [], rel + ' 自身不得 import/export from 任何模块，只接收注入')
  }
  for (const rel of ['lib/seam', 'lib/garden', 'lib/chongming']) {
    for (const [file, specs] of auxPortSpecs) {
      if (!file.startsWith(rel + '/')) continue
      const bad = specs.filter((sp) => sp.spec.startsWith('../') || sp.spec.startsWith('../../')).map((sp) => file + ' -> ' + sp.spec)
      assert.deepEqual(bad, [], rel + ' 模块不得跨顶层模块引用（端口由启注入）')
    }
  }
  const storeIndexText = stripComments(readFileSync(join(ROOT, 'lib', 'store', 'index.js'), 'utf8'))
  const hubIndexText = stripComments(readFileSync(join(ROOT, 'lib', 'hub', 'index.js'), 'utf8'))
  assert.match(storeIndexText, /export \{ SEAM_STORE_PORT, GARDEN_STORE_PORT, CHONGMING_STORE_PORT \} from '\.\/aux-ports\.js'/)
  assert.match(hubIndexText, /export \{ GARDEN_HUB_PORT \} from '\.\/aux-ports\.js'/)
  assert.match(hubIndexText, /export const SEAM_HUB_PORT = Object\.freeze\(\{ \.\.\.SEAM_HUB_PORT_BASE, recall \}\)/)
  assert.match(engineCode, /mod\.configureSeamRuntimePort\(SEAM_AUX_PORT\)/, '启给观隙注入运行时端口')
  assert.match(engineCode, /mod\.configureGardenRuntimePort\(GARDEN_AUX_PORT\)/, '启给花园注入运行时端口')
  assert.match(engineCode, /mod\.configureChongmingRuntimePort\(CHONGMING_AUX_PORT\)/, '启给重明注入运行时端口')
  const supportHelper = stripComments(readFileSync(join(ROOT, 'support', 'hub-store.mjs'), 'utf8'))
  for (const call of ['configureHubStorePort(HUB_STORE_PORT)', 'configureSeamRuntimePort(', 'configureGardenRuntimePort(', 'configureChongmingRuntimePort(']) {
    assert.ok(supportHelper.includes(call), '测试装配 helper 应装配 ' + call)
  }
})

