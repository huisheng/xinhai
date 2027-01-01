/**
 * patch-settings-migration.test.mjs —— features/custom 只认 settings.json：
 * 启动时把 patch 独有的键搬进 settings，之后忽略并告警；坏 settings 不搬家、不覆盖。
 */
import { test, before, after } from 'node:test'
import assert from 'node:assert/strict'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { apply } from '../lib/zhongshu/index.js'
import {
  stripPatchSettings, patchSettingPaths, fillMissingSettings,
} from '../lib/store/settings.js'

let root
let prevDshHome
before(() => {
  root = mkdtempSync(join(tmpdir(), 'xinhai-patch-settings-'))
  prevDshHome = process.env.DSH_HOME
})
after(() => {
  if (prevDshHome === undefined) delete process.env.DSH_HOME
  else process.env.DSH_HOME = prevDshHome
  rmSync(root, { recursive: true, force: true })
})

function useHome(name) {
  const home = join(root, name)
  mkdirSync(home, { recursive: true })
  process.env.DSH_HOME = home
  const dir = join(home, 'state', 'dsh-fish-xinhai')
  return { home, dir, file: join(dir, 'settings.json') }
}

function mockCtx() {
  const registered = []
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
    _registered: registered,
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

test('stripPatchSettings / patchSettingPaths：剥掉 features/custom，其余段落原样保留', () => {
  const patch = {
    dataDir: 'D:/data',
    features: { recallEnabled: false, entitiesEnabled: false },
    custom: { stopSingle: ['喔'] },
    audience: { blacklist: ['x'] },
  }
  const stripped = stripPatchSettings(patch)
  assert.deepEqual(stripped, { dataDir: 'D:/data', audience: { blacklist: ['x'] } })
  assert.equal('features' in patch, true, '不改入参')
  assert.deepEqual(patchSettingPaths(patch), [
    'features.recallEnabled', 'features.entitiesEnabled', 'custom.stopSingle',
  ])
})

test('fillMissingSettings：只补缺失键，settings 已有键不覆盖，不改入参', () => {
  const current = { features: { recallEnabled: true }, autoCollect: { onTurnEnd: false } }
  const patch = {
    features: { recallEnabled: false, entitiesEnabled: false },
    custom: { stopSingle: ['喔'], synonyms: [['甲', '乙']] },
  }
  const { next, moved } = fillMissingSettings(current, patch)
  assert.equal(next.features.recallEnabled, true, '已有键以 settings 为准')
  assert.equal(next.features.entitiesEnabled, false, '缺失键从 patch 补入')
  assert.deepEqual(next.custom.stopSingle, ['喔'])
  assert.deepEqual(next.custom.synonyms, [['甲', '乙']])
  assert.equal(next.autoCollect.onTurnEnd, false)
  assert.deepEqual(moved, ['features.entitiesEnabled', 'custom.stopSingle', 'custom.synonyms'])
  assert.equal('entitiesEnabled' in current.features, false, '不改入参')
  assert.equal('custom' in current, false, '不改入参')
})

test('启动搬家：settings 缺失键从 patch 补齐，备份原文件；之后 patch 再改被忽略并告警', async () => {
  const { dir, file } = useHome('migrate')
  mkdirSync(dir, { recursive: true })
  const original = JSON.stringify({ autoCollect: { onTurnEnd: false } }, null, 2) + '\n'
  writeFileSync(file, original, 'utf8')
  const patch = {
    dataDir: join(root, 'migrate', 'data'),
    fishRoot: join(root, 'migrate', 'fish'),
    features: { recallEnabled: false },
    custom: { stopSingle: ['喔'] },
  }
  const ctx1 = mockCtx()
  const app1 = apply(ctx1, patch)
  try {
    assert.equal(await waitFor(() => ctx1._logs.warn.some((l) => l.includes('已不再生效'))), true, '应告警 patch 配置被忽略')
    const migrated = JSON.parse(readFileSync(file, 'utf8'))
    assert.equal(migrated.features.recallEnabled, false)
    assert.deepEqual(migrated.custom.stopSingle, ['喔'])
    assert.equal(migrated.autoCollect.onTurnEnd, false, '原有 settings 内容保留')
    assert.deepEqual(JSON.parse(readFileSync(`${file}.patch-migrate.bak`, 'utf8')), JSON.parse(original), '备份搬家前 settings')
    assert.equal(ctx1._logs.info.some((l) => l.includes('patch 索引配置已迁入 settings.json')), true)
    assert.equal(ctx1._registered.some((d) => d.name === 'xh_suliu'), false, '迁入的 recallEnabled=false 生效')
  } finally { app1.close() }

  // 第二次启动：patch 改成 true 也不覆盖已有 settings；不重复搬家，也不改 settings。
  const before = readFileSync(file, 'utf8')
  const ctx2 = mockCtx()
  const app2 = apply(ctx2, {
    ...patch,
    features: { recallEnabled: true },
    custom: { stopSingle: ['啊'] },
  })
  try {
    assert.equal(await waitFor(() => ctx2._logs.warn.some((l) => l.includes('已不再生效'))), true)
    assert.equal(readFileSync(file, 'utf8'), before, '已有 settings 键不被 patch 覆盖')
    assert.equal(ctx2._registered.some((d) => d.name === 'xh_suliu'), false, '仍按 settings 的 false 运行')
  } finally { app2.close() }
})

test('settings 缺失：patch 独有键照常迁入创建 settings，不留不存在的备份', async () => {
  const { file } = useHome('missing')
  const ctx = mockCtx()
  const app = apply(ctx, {
    dataDir: join(root, 'missing', 'data'),
    fishRoot: join(root, 'missing', 'fish'),
    features: { recallEnabled: false },
  })
  try {
    assert.equal(await waitFor(() => existsSync(file)), true, '应创建 settings.json')
    const saved = JSON.parse(readFileSync(file, 'utf8'))
    assert.equal(saved.features.recallEnabled, false)
    assert.equal(existsSync(`${file}.patch-migrate.bak`), false, '原文件不存在时不留空备份')
    assert.equal(ctx._registered.some((d) => d.name === 'xh_suliu'), false)
  } finally { app.close() }
})

test('settings 已写同键：以 settings 为准、不写盘，仍提示 patch 同键被忽略', async () => {
  const { dir, file } = useHome('settings-wins')
  mkdirSync(dir, { recursive: true })
  const original = JSON.stringify({ features: { recallEnabled: true } }, null, 2) + '\n'
  writeFileSync(file, original, 'utf8')
  const ctx = mockCtx()
  const app = apply(ctx, {
    dataDir: join(root, 'settings-wins', 'data'),
    fishRoot: join(root, 'settings-wins', 'fish'),
    features: { recallEnabled: false },
  })
  try {
    assert.equal(await waitFor(() => ctx._logs.warn.some((l) => l.includes('features.recallEnabled'))), true)
    assert.equal(readFileSync(file, 'utf8'), original, '已有键不应被改写')
    assert.equal(existsSync(`${file}.patch-migrate.bak`), false, '没有搬家就不备份')
    assert.equal(ctx._registered.some((d) => d.name === 'xh_suliu'), true, 'settings 的 true 生效')
  } finally { app.close() }
})

test('坏 settings：不把空对象当配置搬家、不覆盖原文件，告警并继续按默认运行', async () => {
  const { dir, file } = useHome('bad-settings')
  mkdirSync(dir, { recursive: true })
  const bad = '{bad json'
  writeFileSync(file, bad, 'utf8')
  const ctx = mockCtx()
  const app = apply(ctx, {
    dataDir: join(root, 'bad-settings', 'data'),
    fishRoot: join(root, 'bad-settings', 'fish'),
    features: { recallEnabled: false },
  })
  try {
    assert.equal(await waitFor(() => ctx._logs.warn.some((l) => l.includes('覆盖层配置读取失败'))), true, '应告警读失败')
    assert.equal(ctx._logs.warn.some((l) => l.includes('迁移未执行')), true, '应说明搬家未执行')
    assert.equal(ctx._logs.warn.some((l) => l.includes('暂按旧口径兜底')), true, '读失败时保留 patch 旧口径兜底')
    assert.equal(readFileSync(file, 'utf8'), bad, '坏文件不得被覆盖')
    assert.equal(existsSync(`${file}.patch-migrate.bak`), false, '坏档不备份也不搬家')
    assert.equal(ctx._registered.some((d) => d.name === 'xh_suliu'), false, '读失败时仍按 patch 的旧口径运行，不改行为')
  } finally { app.close() }
})

test('xinhai 包装层：三函数识别内层 features/custom，并保留包装形状', () => {
  const patch = {
    xinhai: {
      dataDir: 'D:/data',
      features: { recallEnabled: false },
      custom: { stopSingle: ['喔'] },
      audience: { blacklist: ['x'] },
    },
  }
  assert.deepEqual(stripPatchSettings(patch), {
    xinhai: { dataDir: 'D:/data', audience: { blacklist: ['x'] } },
  })
  assert.deepEqual(patchSettingPaths(patch), [
    'xinhai.features.recallEnabled', 'xinhai.custom.stopSingle',
  ])
  const fresh = fillMissingSettings({}, patch)
  assert.deepEqual(fresh.next, {
    xinhai: { features: { recallEnabled: false }, custom: { stopSingle: ['喔'] } },
  })
  assert.deepEqual(fresh.moved, ['xinhai.features.recallEnabled', 'xinhai.custom.stopSingle'])
  assert.deepEqual(fresh.invalidGroups, [])

  const existing = fillMissingSettings({ xinhai: { features: { recallEnabled: true } } }, patch)
  assert.equal(existing.next.xinhai.features.recallEnabled, true, '包装层已有键以 settings 为准')
  assert.deepEqual(existing.next.xinhai.custom.stopSingle, ['喔'], '包装层缺失组补入')
  assert.deepEqual(existing.moved, ['xinhai.custom.stopSingle'])
})

test('xinhai 包装层端到端：启动迁移写入包装形状的 settings，并告警 patch 键被忽略', async () => {
  const { file } = useHome('wrapped')
  const ctx = mockCtx()
  const app = apply(ctx, {
    dataDir: join(root, 'wrapped', 'data'),
    fishRoot: join(root, 'wrapped', 'fish'),
    xinhai: { features: { recallEnabled: false }, custom: { stopSingle: ['喔'] } },
  })
  try {
    assert.equal(await waitFor(() => existsSync(file)), true, '应创建包装形状的 settings.json')
    const saved = JSON.parse(readFileSync(file, 'utf8'))
    assert.equal(saved.xinhai.features.recallEnabled, false)
    assert.deepEqual(saved.xinhai.custom.stopSingle, ['喔'])
    assert.equal('features' in saved, false, '迁移不另写一份平铺副本')
    assert.equal(await waitFor(() => ctx._logs.warn.some((l) => l.includes('xinhai.features.recallEnabled'))), true)
    assert.equal(ctx._logs.warn.some((l) => l.includes('已不再生效')), true)
    assert.equal(ctx._registered.some((d) => d.name === 'xh_suliu'), false, '迁入的 recallEnabled=false 生效')
  } finally { app.close() }
})

test('settings 组非对象：单独报告 invalidGroups，不覆盖原值，其他组照常迁移', () => {
  const current = { features: null, custom: { aliases: [['甲', '乙']] } }
  const patch = {
    features: { recallEnabled: false },
    custom: { stopSingle: ['喔'], aliases: [['丙', '丁']] },
  }
  const { next, moved, invalidGroups } = fillMissingSettings(current, patch)
  assert.deepEqual(invalidGroups, ['features'])
  assert.equal(next.features, null, '非对象组不被覆盖')
  assert.deepEqual(next.custom, { aliases: [['甲', '乙']], stopSingle: ['喔'] }, '已有键保留，缺失键补入')
  assert.deepEqual(moved, ['custom.stopSingle'])
})

test('settings 组非对象端到端：告警说明 patch 对应键未迁入', async () => {
  const { dir, file } = useHome('bad-group')
  mkdirSync(dir, { recursive: true })
  const original = JSON.stringify({ features: 'bad' }, null, 2) + '\n'
  writeFileSync(file, original, 'utf8')
  const ctx = mockCtx()
  const app = apply(ctx, {
    dataDir: join(root, 'bad-group', 'data'),
    fishRoot: join(root, 'bad-group', 'fish'),
    features: { recallEnabled: false },
  })
  try {
    assert.equal(await waitFor(() => ctx._logs.warn.some((l) => l.includes('features 不是对象'))), true, '应单独告警非对象组')
    assert.equal(ctx._logs.warn.some((l) => l.includes('patch 对应键未迁入')), true)
    assert.equal(readFileSync(file, 'utf8'), original, '没有可迁键时不改写原文件')
    assert.equal(existsSync(`${file}.patch-migrate.bak`), false)
  } finally { app.close() }
})

test('退役键不造成假迁移日志与无谓备份：patch 只写退役键时不创建 settings', async () => {
  const { file } = useHome('retired-only')
  const patch = { features: { bridgeIdAttachEnabled: true } }
  assert.deepEqual(patchSettingPaths(patch), [], '退役键不计入被忽略的 settings 专属键')
  const filled = fillMissingSettings({}, patch)
  assert.deepEqual(filled.moved, [])
  assert.deepEqual(filled.next, {}, '退役键不写进 settings')
  const ctx = mockCtx()
  const app = apply(ctx, {
    dataDir: join(root, 'retired-only', 'data'),
    fishRoot: join(root, 'retired-only', 'fish'),
    ...patch,
  })
  try {
    await new Promise((resolve) => setTimeout(resolve, 120))
    assert.equal(existsSync(file), false, '没有可迁键时不创建 settings.json')
    assert.equal(existsSync(`${file}.patch-migrate.bak`), false, '没有可迁键时不备份')
    assert.equal(ctx._logs.info.some((l) => l.includes('已迁入 settings.json')), false, '不输出假迁移日志')
    assert.equal(ctx._logs.warn.some((l) => l.includes('已不再生效')), false, '退役键不触发 patch 被忽略告警')
  } finally { app.close() }
})


