/**
 * client.test.mjs —— 前端 bundle 契约：IIFE 注册、factory 产物、端点路径、字典完整。
 * client.js 是浏览器 IIFE，这里用函数沙箱喂入 module / window 桩后加载。
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { dirname, join } from 'node:path'

const here = dirname(fileURLToPath(import.meta.url))
const clientPath = join(here, '..', 'lib', 'zhongshu', 'ui', 'client.js')
const code = readFileSync(clientPath, 'utf8')

function loadClient() {
  const moduleObj = { exports: {} }
  const fn = new Function('module', 'exports', 'window', code)
  fn(moduleObj, moduleObj.exports, undefined)
  return moduleObj.exports
}

const reactStub = {
  createElement: () => null,
  useState: () => [null, () => {}],
  useEffect: () => undefined,
  useCallback: (cb) => cb,
  useRef: (v) => ({ current: v }),
}

function makeClient() {
  const registration = loadClient()
  const client = registration.factory((name) => (name === 'react' ? reactStub : undefined))
  return { registration, client }
}

test('REGISTRATION：id 为包名，factory 是函数', () => {
  const { registration } = makeClient()
  assert.equal(registration.id, 'dsh-fish-xinhai')
  assert.equal(typeof registration.factory, 'function')
})

test('factory：注入 slots/locale，返回 apply、端点路径与测试面组件', () => {
  const { client } = makeClient()
  assert.deepEqual(client.inject, ['slots', 'locale'])
  assert.equal(typeof client.apply, 'function')
  assert.equal(client.panel.paths.STATE_PATH, '/api/dsh-fish-xinhai/state')
  assert.equal(client.panel.paths.SETTINGS_PATH, '/api/dsh-fish-xinhai/settings')
  assert.equal(client.panel.paths.CHANNELS_PATH, '/api/dsh-fish-xinhai/channels')
  assert.equal(client.panel.paths.BENCH_PATH, '/api/dsh-fish-xinhai/bench')
  assert.ok(client.panel.components.PanelPage)
  assert.ok(client.panel.components.ChannelAdminField)
  assert.ok(client.panel.components.BenchReviewSection)
  assert.ok(client.panel.components.BoolField)
  assert.ok(client.panel.components.NumberField)
  assert.ok(client.panel.components.StopSingleField)
  assert.ok(client.panel.components.SynonymsField)
})

test('字典：zh/en 键集合一致，无缺译', () => {
  const { client } = makeClient()
  const { zh, en } = client.panel.dictionaries
  const zhKeys = Object.keys(zh).sort()
  const enKeys = Object.keys(en).sort()
  assert.deepEqual(enKeys, zhKeys)
  assert.ok(zhKeys.length >= 20)
  for (const key of zhKeys) {
    assert.ok(typeof zh[key] === 'string' && zh[key] !== '', `zh ${key} 非空`)
    assert.ok(typeof en[key] === 'string' && en[key] !== '', `en ${key} 非空`)
  }
})

test('apply：同时注册插件配置卡与 DSH 设置分区「心海」入口', () => {
  const { client } = makeClient()
  const registrations = []
  const ctx = {
    locale: {
      register: () => () => {},
      bind: () => (key) => key,
      subscribe: () => () => {},
    },
    slots: {
      inject: (name, fn) => fn(),
      register: (meta) => { registrations.push(meta); return () => {} },
    },
    effect: (fn) => { fn() },
  }
  client.apply(ctx)
  assert.deepEqual(registrations.map((r) => r.name), ['plugins.bundle.config', 'settings.section'])
  const section = registrations[1]
  assert.equal(section.id, 'dsh-fish-xinhai')
  assert.equal(typeof section.order, 'number')
  assert.equal(section.label(), 'entry.xinhai')
})

test('apply：往 fish 共享控制台册子登记「心海」一节，不额外注册侧栏槽位', () => {
  const { client } = makeClient()
  const registrations = []
  const cleanups = []
  const ctx = {
    locale: {
      register: () => () => {},
      bind: () => (key) => key,
      subscribe: () => () => {},
    },
    slots: {
      inject: (name, fn) => fn(),
      register: (meta) => { registrations.push(meta); return () => {} },
    },
    effect: (fn) => { const off = fn(); if (typeof off === 'function') cleanups.push(off) },
  }
  try {
    client.apply(ctx)
    const hub = globalThis[Symbol.for('mochi-fish.console')]
    assert.ok(hub && hub.sections instanceof Map)
    const section = hub.sections.get('xinhai')
    assert.ok(section, '心海一节已登记进共享册子')
    assert.equal(section.pkg, 'dsh-fish-xinhai')
    assert.equal(section.title, 'entry.xinhai')
    assert.equal(section.order, 50)
    assert.notEqual(section.icon, 'plug')
    assert.match(section.icon, /^M7\.6 11\.2A7\.86/)
    assert.equal(section.icon.split('M').length - 1, 3, '双弧点瞳由上下两段圆弧与中心一点三段组成')
    assert.equal(section.pages.length, 1)
    assert.equal(section.pages[0].heading, '')
    assert.equal(section.pages[0].wide, true)
    assert.equal(typeof section.view, 'function')
    // 只挂册子，不抢 shared main / sidebar.panellist 槽位
    assert.deepEqual(registrations.map((r) => r.name), ['plugins.bundle.config', 'settings.section'])
  } finally {
    for (const off of cleanups) off()
  }
})
