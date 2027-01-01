import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import '../support/hub-store.mjs'
import { readSettingsFile, settingsPathFor, stateDirectory, stripRetiredSettings, pkg } from '../lib/store/settings-read.js'
import { FileStore } from '../lib/store/settings.js'
import { readDiagSettings, settingsPathFor as reportSettingsPathFor } from '../lib/hub/report.js'
import { loadLocalFeatures } from '../scripts/bench-common.mjs'

test('settings 纯读 helper：缺失/严格/宽松模式、剥退役键与路径布局', () => {
  const base = mkdtempSync(join(tmpdir(), 'xh-settings-read-'))
  const home = join(base, 'home')
  mkdirSync(home, { recursive: true })
  try {
    const file = join(home, 'state', pkg, 'settings.json')
    assert.equal(pkg, 'dsh-fish-xinhai')
    assert.equal(settingsPathFor(''), '')
    assert.equal(settingsPathFor(home), file)
    for (const mode of ['strict', 'lenient']) {
      const got = readSettingsFile(file, { mode })
      assert.equal(got.ok, true)
      assert.equal(got.exists, false)
      assert.deepEqual(got.raw, {})
      assert.equal(got.reason, 'missing')
    }
    mkdirSync(join(home, 'state', pkg), { recursive: true })
    writeFileSync(file, JSON.stringify({
      features: { nicknameIdAttachEnabled: true, bridgeIdAttachEnabled: true, thinkingReadEnabled: true, keepF: true },
      keep: 1,
      xinhai: { features: { nicknameIdAttachEnabled: true, bridgeIdAttachEnabled: false, thinkingReadEnabled: true, keepX: false }, other: 'y' },
    }))
    for (const mode of ['strict', 'lenient']) {
      const got = readSettingsFile(file, { mode })
      assert.equal(got.ok, true)
      assert.equal(got.exists, true)
      assert.deepEqual(got.raw, { keep: 1, features: { keepF: true }, xinhai: { features: { keepX: false }, other: 'y' } })
    }
    assert.equal(stripRetiredSettings(null), null)
    assert.equal(stripRetiredSettings('raw'), 'raw')
    writeFileSync(file, '{bad')
    assert.throws(() => readSettingsFile(file, { mode: 'strict' }), (err) => err.settingsReason === 'parse-error' && err.settingsFile === file && err.exists === true && err.code === 'SETTINGS_READ_FAILED')
    const lenientBad = readSettingsFile(file, { mode: 'lenient' })
    assert.equal(lenientBad.ok, false)
    assert.equal(lenientBad.raw, null)
    assert.equal(lenientBad.reason, 'parse-error')
    assert.equal(lenientBad.exists, true)
    for (const badText of ['[]', 'null', '"x"']) {
      writeFileSync(file, badText)
      assert.throws(() => readSettingsFile(file, { mode: 'strict' }), (err) => err.settingsReason === 'not-object' && err.exists === true)
      assert.equal(readSettingsFile(file, { mode: 'lenient' }).reason, 'not-object')
    }
    const dirAsFile = join(base, 'dir-as-file')
    mkdirSync(dirAsFile)
    assert.throws(() => readSettingsFile(dirAsFile, { mode: 'strict' }), (err) => err.settingsReason === 'read-error' && err.exists === null)
    assert.equal(readSettingsFile(dirAsFile, { mode: 'lenient' }).reason, 'read-error')
    assert.throws(() => readSettingsFile(file, { mode: 'other' }), /settings 读取模式无效/)
    const oldHome = process.env.DSH_HOME
    try {
      process.env.DSH_HOME = '  ' + join(base, 'dsh') + '  '
      assert.equal(stateDirectory(), join(base, 'dsh', 'state', pkg))
    } finally {
      if (oldHome === undefined) delete process.env.DSH_HOME
      else process.env.DSH_HOME = oldHome
    }
  } finally {
    rmSync(base, { recursive: true, force: true })
  }
})

test('settings 纯读 helper：FileStore 读取与写入都剥退役键，坏文件仍拒绝覆盖', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'xh-settings-store-'))
  try {
    const file = join(dir, 'settings.json')
    const fresh = new FileStore({ dir, file: 'settings.json' })
    assert.deepEqual(await fresh.read(), {})
    writeFileSync(file, JSON.stringify({ keep: 1, features: { nicknameIdAttachEnabled: true, keepF: true }, xinhai: { features: { bridgeIdAttachEnabled: true, keepX: true } } }))
    const store = new FileStore({ dir, file: 'settings.json' })
    assert.deepEqual(await store.read(), { keep: 1, features: { keepF: true }, xinhai: { features: { keepX: true } } })
    assert.ok(readFileSync(file, 'utf8').includes('nicknameIdAttachEnabled'))
    const next = await store.mutate((cur) => ({ ...cur, keep: 2, features: { ...cur.features, thinkingReadEnabled: true } }))
    assert.deepEqual(next, { keep: 2, features: { keepF: true }, xinhai: { features: { keepX: true } } })
    const disk = JSON.parse(readFileSync(file, 'utf8'))
    assert.deepEqual(disk, { keep: 2, features: { keepF: true }, xinhai: { features: { keepX: true } } })
    writeFileSync(file, '{bad')
    const broken = new FileStore({ dir, file: 'settings.json' })
    await assert.rejects(() => broken.read(), /覆盖层配置无法解析/)
    assert.equal(readFileSync(file, 'utf8'), '{bad')
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('settings 纯读 helper：报告与基准脚本共用同一剥键读法', () => {
  const base = mkdtempSync(join(tmpdir(), 'xh-settings-consumers-'))
  try {
    const home = join(base, 'dsh')
    const file = settingsPathFor(home)
    mkdirSync(join(home, 'state', pkg), { recursive: true })
    writeFileSync(file, JSON.stringify({ features: { chongmingEnabled: true, nicknameIdAttachEnabled: true }, collect: { scope: ['C:/x'] }, keep: 1 }))
    assert.equal(reportSettingsPathFor({ dshHome: home }), file)
    assert.equal(reportSettingsPathFor({ dshHome: '' }), '')
    assert.deepEqual(readDiagSettings({ dshHome: home }), { features: { chongmingEnabled: true }, collect: { scope: ['C:/x'] }, keep: 1 })
    assert.equal(readDiagSettings({ dshHome: join(base, 'missing') }), null)
    writeFileSync(file, '{bad')
    assert.equal(readDiagSettings({ dshHome: home }), null)
    writeFileSync(file, JSON.stringify({ features: { chongmingEnabled: true, thinkingReadEnabled: true } }))
    const loaded = loadLocalFeatures(file)
    assert.equal(loaded.source, 'settings.json')
    assert.deepEqual(loaded.features, { chongmingEnabled: true })
    const fallback = loadLocalFeatures(join(base, 'none', 'settings.json'))
    assert.equal(fallback.source, 'all-on-fallback')
    const fallbackKeys = Object.keys(fallback.features)
    assert.ok(fallbackKeys.length > 0)
    for (const key of fallbackKeys) assert.equal(fallback.features[key], true)
    assert.equal(Object.hasOwn(fallback.features, 'thinkingReadEnabled'), false)
  } finally {
    rmSync(base, { recursive: true, force: true })
  }
})
