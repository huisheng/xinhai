import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync, readdirSync, existsSync } from 'node:fs'
import { join, dirname } from 'node:path'
import { fileURLToPath } from 'node:url'
import {
  HOST_EVENTS, validateHookRegistration, validateToolDefinition, formatProblems,
} from '../lib/zhongshu/contract.js'
import { createGate, FileStore, deepMerge, stateDirectory, VERSION } from '../lib/zhongshu/gate.js'
import * as zhongshu from '../lib/zhongshu/index.js'

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..')

function codeOnly(text) {
  return text.replace(/\/\*[\s\S]*?\*\//g, '').replace(/(^|[^:])\/\/[^\n]*/g, '$1')
}

function filesUnder(dir) {
  const out = []
  for (const name of readdirSync(dir)) {
    if (name.includes('.bak-')) continue
    const file = join(dir, name)
    if (readdirSync(dir, { withFileTypes: true }).find((e) => e.name === name).isDirectory()) out.push(...filesUnder(file))
    else if (name.endsWith('.js')) out.push(file)
  }
  return out
}

test('契：纯形状校验，无导入/无 IO/不碰权限；pre-step 只收 prepend:true，session/event 不收选项', () => {
  const contractSrc = codeOnly(readFileSync(join(ROOT, 'lib/zhongshu/contract.js'), 'utf8'))
  assert.equal(/\bimport\s*(?:\(|[^\w]|$)/.test(contractSrc), false, '契不导入任何模块')
  assert.equal(/\brequire\s*\(/.test(contractSrc), false, '契不 require')
  assert.equal(/node:/.test(contractSrc), false, '契不触 IO/运行时模块')
  assert.equal(/ctx|audience|access-gate|DatabaseSync|query_log/.test(contractSrc), false, '契不碰宿主/权限/库')
  assert.deepEqual(HOST_EVENTS, { AGENT_PRE_STEP: 'agent/pre-step', SESSION_EVENT: 'session/event' })
  const h = () => {}
  assert.equal(validateHookRegistration({ event: 'agent/pre-step', handler: h, options: { prepend: true } }).ok, true)
  assert.deepEqual(validateHookRegistration({ event: 'agent/pre-step', handler: h }).problems, ['prepend-required'])
  assert.deepEqual(validateHookRegistration({ event: 'agent/pre-step', handler: h, options: {} }).problems, ['prepend-required'])
  assert.deepEqual(validateHookRegistration({ event: 'agent/pre-step', handler: h, options: { prepend: false } }).problems, ['prepend-required'])
  assert.deepEqual(validateHookRegistration({ event: 'agent/pre-step', handler: h, options: { prepend: true, extra: 1 } }).problems, ['options-not-supported'])
  assert.deepEqual(validateHookRegistration({ event: 'agent/pre-step', handler: h, options: 'yes' }).problems, ['options-not-object'])
  assert.deepEqual(validateHookRegistration({ event: 'session/event', handler: h }).problems, [])
  assert.deepEqual(validateHookRegistration({ event: 'session/event', handler: h, options: { prepend: true } }).problems, ['options-not-supported'])
  assert.deepEqual(validateHookRegistration({ event: 'session/event', handler: h, options: {} }).problems, ['options-not-supported'])
  assert.deepEqual(validateHookRegistration({ event: 'other/event', handler: null }).problems, ['unknown-event', 'handler-not-function'])

  const good = { name: 'demo', description: 'd', parameters: { type: 'object' }, execute() {} }
  assert.deepEqual(validateToolDefinition(good), { ok: true, problems: [] })
  assert.deepEqual(validateToolDefinition({ name: 'demo', execute() {} }), { ok: true, problems: [] })
  assert.deepEqual(validateToolDefinition(null), { ok: false, problems: ['definition-not-object'] })
  assert.deepEqual(validateToolDefinition([]), { ok: false, problems: ['definition-not-object'] })
  assert.deepEqual(validateToolDefinition({ name: ' ', description: 7, parameters: [], execute: 'x' }), { ok: false, problems: ['name-required', 'description-not-string', 'parameters-not-object', 'execute-not-function'] })
  assert.equal(formatProblems(validateHookRegistration({ event: 'agent/pre-step', handler: h })), 'prepend-required')
  assert.equal(formatProblems({ ok: true, problems: [] }), '')
  assert.equal(formatProblems(null), '')
})

test('门：钩子只做 ctx.on 薄转发，选项固定，失败返回原因而不抛出', () => {
  const calls = []
  let removed = 0
  const ctx = {
    on(ev, fn, opts) {
      calls.push({ ev, fn, opts, argc: arguments.length })
      return () => { removed += 1 }
    },
  }
  const gate = createGate(ctx)
  const fn = () => {}
  const r1 = gate.registerPreStep(fn)
  assert.equal(r1.ok, true); assert.equal(typeof r1.off, 'function'); r1.off(); assert.equal(removed, 1)
  assert.equal(calls[0].ev, 'agent/pre-step'); assert.equal(calls[0].fn, fn); assert.deepEqual(calls[0].opts, { prepend: true }); assert.equal(calls[0].argc, 3)
  const bad = gate.registerPreStep(fn, { prepend: true, extra: 1 })
  assert.equal(bad.ok, false); assert.match(bad.reason, /^hook 契约不成立：options-not-supported$/); assert.equal(calls.length, 1)
  const noPrepend = gate.registerPreStep(fn, { prepend: false })
  assert.equal(noPrepend.ok, false); assert.match(noPrepend.reason, /prepend-required/)
  const r2 = gate.registerSessionEvent(fn)
  assert.equal(r2.ok, true); assert.equal(typeof r2.off, 'function'); r2.off(); assert.equal(removed, 2)
  assert.equal(calls[1].ev, 'session/event'); assert.equal(calls[1].argc, 2); assert.equal(calls[1].opts, undefined)
  const r3 = gate.registerSessionEvent(fn); assert.equal(r3.ok, true)
  assert.equal(calls[2].argc, 2)

  const throwing = createGate({ on() { throw new Error('宿主拒绝') } })
  const t1 = throwing.registerPreStep(fn)
  assert.equal(t1.ok, false); assert.match(t1.reason, /^agent\/pre-step 挂不上：宿主拒绝$/)
  const t2 = throwing.registerSessionEvent(fn)
  assert.equal(t2.ok, false); assert.match(t2.reason, /^session\/event 挂不上：宿主拒绝$/)
  const none = createGate(null)
  assert.equal(none.registerPreStep(fn).reason, 'ctx.on 不可用')
  assert.equal(none.registerSessionEvent(fn).reason, 'ctx.on 不可用')
  const invalid = gate.registerPreStep(null)
  assert.equal(invalid.ok, false); assert.match(invalid.reason, /handler-not-function/)
})

test('门：工具注册只经 tools.register，停用走 effect/on(dispose)，路由读宿主 webServer', () => {
  const registered = []
  const effects = []
  const routes = []
  const ctx = {
    tools: {
      register(def) {
        registered.push(def)
        return () => { const i = registered.indexOf(def); if (i >= 0) registered.splice(i, 1) }
      },
    },
    effect(factory, label) { effects.push({ factory, label }); return () => {} },
    on(ev, fn, opts) {
      if (ev === 'dispose') return () => {}
      throw new Error('unexpected event ' + ev)
    },
    webServer: { register(spec) { routes.push(spec); return () => {} } },
  }
  const gate = createGate(ctx)
  assert.equal(gate.hasTools, true)
  const def = { name: 'demo_tool', execute: () => 1 }
  const reg = gate.registerTool(def)
  assert.equal(reg.ok, true); assert.equal(typeof reg.off, 'function'); assert.equal(registered[0], def)
  reg.off(); assert.equal(registered.length, 0)
  assert.deepEqual(gate.registerTool({ name: ' ', description: 7, parameters: [], execute: 'x' }), { ok: false, reason: 'tool 定义不成立：name-required,description-not-string,parameters-not-object,execute-not-function' })
  assert.deepEqual(createGate({}).registerTool(def), { ok: false, reason: 'tools.register 不可用' })
  assert.deepEqual(createGate({ tools: { register() { throw new Error('注册炸了') } } }).registerTool(def), { ok: false, reason: '注册炸了' })
  assert.equal(createGate(null).registerTool(null).reason, 'tool 定义不成立：definition-not-object')

  const handler = () => {}
  const life = gate.onShutdown(handler)
  assert.equal(life.ok, true); assert.equal(life.off, null)
  assert.equal(effects.length, 1); assert.equal(effects[0].label, 'xinhai.shutdown'); assert.equal(typeof effects[0].factory, 'function'); assert.equal(effects[0].factory(), handler)
  assert.equal(gate.onShutdown(null).ok, false); assert.match(gate.onShutdown(null).reason, /shutdown handler 不可用/)

  const removed = []
  const disposeCtx = { on(ev, fn) { removed.push({ ev, fn, argc: arguments.length }); return () => { removed.removed = true } } }
  const off = createGate(disposeCtx).onShutdown(handler)
  assert.equal(off.ok, true); assert.equal(typeof off.off, 'function'); assert.equal(removed[0].ev, 'dispose'); assert.equal(removed[0].fn, handler); assert.equal(removed[0].argc, 2)
  off.off(); assert.equal(removed.removed, true)
  assert.deepEqual(createGate({}).onShutdown(handler), { ok: false, reason: '宿主生命周期不可用' })
  assert.equal(createGate({ effect() { throw new Error('effect 坏') } }).onShutdown(handler).reason, 'shutdown 挂不上：effect 坏')

  const cleanup = gate.registerRoutes({ logger: { warn() {} } })
  assert.equal(typeof cleanup, 'function'); assert.ok(routes.length > 0)
  for (const spec of routes) { assert.equal(typeof spec.path, 'string'); assert.equal(typeof spec.handler, 'function') }
  cleanup()
  assert.equal(createGate({}).registerRoutes({}), null)
  assert.equal(typeof FileStore, 'function'); assert.equal(typeof deepMerge, 'function'); assert.equal(typeof stateDirectory, 'function')
  assert.equal(VERSION, JSON.parse(readFileSync(join(ROOT, 'package.json'), 'utf8')).version)
})

test('门：webServer 晚于插件就绪时，由门内 ctx.inject 等它上线后补挂路由并统一拆除', () => {
  const injected = { deps: null, cb: null }
  let disposed = 0
  const ctx = {
    get() { return undefined }, // 应用时 webServer 还没就绪
    inject(deps, cb) { injected.deps = deps; injected.cb = cb; return { dispose() { disposed++ } } },
  }
  Object.defineProperty(ctx, 'webServer', { get() { throw new Error('cannot get property "webServer" without inject') } })
  const cleanup = createGate(ctx).registerRoutes({ logger: { warn() {} } })
  assert.equal(typeof cleanup, 'function')
  assert.deepEqual(injected.deps, ['webServer'])
  const specs = []
  const routeCtx = { get: (name) => (name === 'webServer' ? { register(spec) { specs.push(spec); return () => {} } } : undefined) }
  injected.cb(routeCtx)
  assert.ok(specs.some((s) => s.path === '/api/dsh-fish-xinhai/state'))
  cleanup()
  assert.equal(disposed, 1)
})

test('入口收拢：package main/exports 指中枢，boot shim 已清理，UI 归门且业务模块没有宿主直接注册', () => {
  const pkg = JSON.parse(readFileSync(join(ROOT, 'package.json'), 'utf8'))
  assert.equal(pkg.main, 'lib/zhongshu/index.js')
  assert.deepEqual(pkg.exports, {
    '.': './lib/zhongshu/index.js',
    './client': './lib/zhongshu/ui/client.js',
    './package.json': './package.json',
  })
  assert.equal(typeof zhongshu.apply, 'function')
  assert.equal(existsSync(join(ROOT, 'lib/boot')), false, '临时 boot shim 目录已清理')
  assert.equal(existsSync(join(ROOT, 'lib/ui')), false, 'UI 已归门，不再保留 lib/ui')
  assert.equal(existsSync(join(ROOT, 'lib/zhongshu/ui/panel.js')), true)
  assert.equal(existsSync(join(ROOT, 'lib/zhongshu/ui/client.js')), true)
  const indexSrc = codeOnly(readFileSync(join(ROOT, 'lib/zhongshu/index.js'), 'utf8'))
  assert.deepEqual([...indexSrc.matchAll(/from\s+['"]([^'"]+)['"]/g)].map((m) => m[1]), ['./engine.js'])

  for (const file of filesUnder(join(ROOT, 'lib', 'zhongshu', 'ui'))) {
    const code = codeOnly(readFileSync(file, 'utf8'))
    assert.doesNotMatch(code, /\bctx\s*\.\s*on\s*\(/, file + ' 不应直接 ctx.on')
    assert.doesNotMatch(code, /\bctx\s*\.\s*tools\s*\.\s*register\s*\(/, file + ' 不应直接 ctx.tools.register')
    assert.doesNotMatch(code, /\btools\s*\.\s*register\s*\(/, file + ' 不应碰 tools.register')
  }
  const businessDirs = ['store', 'hub', 'seam', 'chongming', 'garden', 'governance']
  for (const dir of businessDirs) {
    for (const file of filesUnder(join(ROOT, 'lib', dir))) {
      const code = codeOnly(readFileSync(file, 'utf8'))
      assert.doesNotMatch(code, /\bctx\s*\.\s*on\s*\(/, file + ' 不应直接 ctx.on')
      assert.doesNotMatch(code, /\bctx\s*\.\s*tools\s*\.\s*register\s*\(/, file + ' 不应直接 ctx.tools.register')
      assert.doesNotMatch(code, /\btools\s*\.\s*register\s*\(/, file + ' 不应碰 tools.register')
      assert.doesNotMatch(code, /\btoolRegister\b/, file + ' 不应接收 toolRegister 注入')
    }
  }
  const engineCode = codeOnly(readFileSync(join(ROOT, 'lib/zhongshu/engine.js'), 'utf8'))
  assert.doesNotMatch(engineCode, /\bctx\s*\.\s*on\s*\(/)
  assert.doesNotMatch(engineCode, /\bctx\s*\.\s*tools\s*\.\s*register\s*\(/)
  assert.doesNotMatch(engineCode, /\btools\s*\.\s*register\s*\(/)
  assert.equal(existsSync(join(ROOT, 'lib/store/duplicate-actions.js')), false, '账本只迁到治理账目录一处，不并存')
  assert.equal(existsSync(join(ROOT, 'lib/governance/duplicate-actions.js')), true)
})
