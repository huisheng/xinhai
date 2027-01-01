import '../support/hub-store.mjs'
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { SEAM_STORE_PORT, GARDEN_STORE_PORT, CHONGMING_STORE_PORT } from '../lib/store/index.js'
import { SEAM_HUB_PORT, GARDEN_HUB_PORT, recall } from '../lib/hub/index.js'
import * as seamPort from '../lib/seam/runtime-port.js'
import * as gardenPort from '../lib/garden/runtime-port.js'
import * as chongmingPort from '../lib/chongming/runtime-port.js'
import { daysBetween, isYmd, parseSeamConfig, parseYmd, roomOfCwd, roomsFromConfig, ymdOf } from '../lib/store/config.js'
import { statePathFor } from '../lib/store/state.js'
import { resolveWithinRoot } from '../lib/store/path-guard.js'
import { parseChannel, audienceOfSession, probeSessionWorld, seamAllowPrivateSessionHit } from '../lib/hub/audience.js'
import { daysFact, knownHerSessionsFact, lastWriteFact, scanFact, sessionInfoFact } from '../lib/hub/sources/lite.js'

test('辅助模块运行时端口：归藏/溯流公共入口提供冻结的规范端口，组件同源', () => {
  assert.equal(Object.isFrozen(SEAM_STORE_PORT), true)
  assert.equal(Object.isFrozen(SEAM_STORE_PORT.config), true)
  assert.equal(Object.isFrozen(SEAM_STORE_PORT.state), true)
  assert.equal(Object.isFrozen(GARDEN_STORE_PORT), true)
  assert.equal(Object.isFrozen(CHONGMING_STORE_PORT), true)
  assert.equal(Object.isFrozen(SEAM_HUB_PORT), true)
  assert.equal(Object.isFrozen(GARDEN_HUB_PORT), true)
  assert.equal(SEAM_STORE_PORT.config.isYmd, isYmd)
  assert.equal(SEAM_STORE_PORT.config.roomOfCwd, roomOfCwd)
  assert.equal(SEAM_STORE_PORT.config.parseSeamConfig, parseSeamConfig)
  assert.equal(GARDEN_STORE_PORT.roomsFromConfig, roomsFromConfig)
  assert.equal(CHONGMING_STORE_PORT.resolveWithinRoot, resolveWithinRoot)
  assert.equal(SEAM_HUB_PORT.recall, recall)
  assert.equal(SEAM_HUB_PORT.parseChannel, parseChannel)
  assert.equal(SEAM_HUB_PORT.audienceOfSession, audienceOfSession)
  assert.equal(SEAM_HUB_PORT.probeSessionWorld, probeSessionWorld)
  assert.equal(SEAM_HUB_PORT.seamAllowPrivateSessionHit, seamAllowPrivateSessionHit)
  assert.equal(SEAM_HUB_PORT.daysFact, daysFact)
  assert.equal(SEAM_HUB_PORT.knownHerSessionsFact, knownHerSessionsFact)
  assert.equal(SEAM_HUB_PORT.lastWriteFact, lastWriteFact)
  assert.equal(SEAM_HUB_PORT.scanFact, scanFact)
  assert.equal(SEAM_HUB_PORT.sessionInfoFact, sessionInfoFact)
  assert.equal(GARDEN_HUB_PORT.audienceOfSession, audienceOfSession)
  assert.equal(GARDEN_HUB_PORT.parseChannel, parseChannel)
  assert.equal(GARDEN_HUB_PORT.seamAllowPrivateSessionHit, seamAllowPrivateSessionHit)
  assert.throws(() => { SEAM_STORE_PORT.config.isYmd = null }, TypeError)
  assert.throws(() => { SEAM_HUB_PORT.recall = null }, TypeError)
  assert.throws(() => { GARDEN_STORE_PORT.roomsFromConfig = null }, TypeError)
  assert.throws(() => { CHONGMING_STORE_PORT.resolveWithinRoot = null }, TypeError)
})

test('辅助模块运行时端口：已由 helper 装配；非法配置被拒，完整新端口可替换（热重载重绑），同对象幂等', () => {
  assert.equal(seamPort.isSeamRuntimePortConfigured(), true)
  assert.equal(gardenPort.isGardenRuntimePortConfigured(), true)
  assert.equal(chongmingPort.isChongmingRuntimePortConfigured(), true)
  assert.equal(seamPort.getSeamRuntimePort().store, SEAM_STORE_PORT)
  assert.equal(seamPort.getSeamRuntimePort().hub, SEAM_HUB_PORT)
  assert.equal(gardenPort.getGardenRuntimePort().store, GARDEN_STORE_PORT)
  assert.equal(gardenPort.getGardenRuntimePort().hub, GARDEN_HUB_PORT)
  assert.equal(chongmingPort.getChongmingRuntimePort().store, CHONGMING_STORE_PORT)
  const seamSame = seamPort.getSeamRuntimePort()
  const gardenSame = gardenPort.getGardenRuntimePort()
  const chongmingSame = chongmingPort.getChongmingRuntimePort()
  assert.equal(seamPort.configureSeamRuntimePort(seamSame), seamSame)
  assert.equal(gardenPort.configureGardenRuntimePort(gardenSame), gardenSame)
  assert.equal(chongmingPort.configureChongmingRuntimePort(chongmingSame), chongmingSame)
  assert.equal(seamPort.getSeamRuntimePort(), seamSame)
  assert.equal(gardenPort.getGardenRuntimePort(), gardenSame)
  assert.equal(chongmingPort.getChongmingRuntimePort(), chongmingSame)
  for (const configure of [seamPort.configureSeamRuntimePort, gardenPort.configureGardenRuntimePort, chongmingPort.configureChongmingRuntimePort]) {
    assert.throws(() => configure(null), /不成立/)
    assert.throws(() => configure('port'), /不成立/)
    assert.throws(() => configure({}), /不成立/)
  }
  assert.throws(() => seamPort.configureSeamRuntimePort({ store: { config: {}, state: {} }, hub: {} }), /不成立/)
  assert.throws(() => gardenPort.configureGardenRuntimePort({ store: {}, hub: {} }), /不成立/)
  assert.throws(() => chongmingPort.configureChongmingRuntimePort({ store: {} }), /不成立/)
  assert.equal(seamPort.getSeamRuntimePort(), seamSame, '拒绝非法端口不得破坏原绑定')
  assert.equal(gardenPort.getGardenRuntimePort(), gardenSame, '拒绝非法端口不得破坏原绑定')
  assert.equal(chongmingPort.getChongmingRuntimePort(), chongmingSame, '拒绝非法端口不得破坏原绑定')
  assert.equal(seamPort.configureSeamRuntimePort(Object.freeze({ store: SEAM_STORE_PORT, hub: SEAM_HUB_PORT })), seamPort.getSeamRuntimePort())
  assert.equal(gardenPort.configureGardenRuntimePort(Object.freeze({ store: GARDEN_STORE_PORT, hub: GARDEN_HUB_PORT })), gardenPort.getGardenRuntimePort())
  assert.equal(chongmingPort.configureChongmingRuntimePort(Object.freeze({ store: CHONGMING_STORE_PORT })), chongmingPort.getChongmingRuntimePort())
  const seamReplacement = Object.freeze({
    store: Object.freeze({ ...SEAM_STORE_PORT, config: Object.freeze({ ...SEAM_STORE_PORT.config, roomOfCwd: () => ({ name: '热重载新屋' }) }) }),
    hub: SEAM_HUB_PORT,
  })
  assert.equal(seamPort.configureSeamRuntimePort(seamReplacement), seamReplacement)
  assert.equal(seamPort.getSeamRuntimePort(), seamReplacement)
  assert.deepEqual(seamPort.roomOfCwd('C:/x', {}), { name: '热重载新屋' })
  const gardenReplacement = Object.freeze({
    store: Object.freeze({ ...GARDEN_STORE_PORT, roomsFromConfig: () => [{ name: '热重载花园屋' }] }),
    hub: GARDEN_HUB_PORT,
  })
  assert.equal(gardenPort.configureGardenRuntimePort(gardenReplacement), gardenReplacement)
  assert.equal(gardenPort.getGardenRuntimePort(), gardenReplacement)
  assert.deepEqual(gardenPort.roomsFromConfig({}), [{ name: '热重载花园屋' }])
  const chongmingReplacement = Object.freeze({ store: Object.freeze({ resolveWithinRoot: () => 'replacement-root' }) })
  assert.equal(chongmingPort.configureChongmingRuntimePort(chongmingReplacement), chongmingReplacement)
  assert.equal(chongmingPort.getChongmingRuntimePort(), chongmingReplacement)
  assert.equal(chongmingPort.resolveWithinRoot('C:/x', 'a'), 'replacement-root')
  assert.equal(seamPort.configureSeamRuntimePort(Object.freeze({ store: SEAM_STORE_PORT, hub: SEAM_HUB_PORT })), seamPort.getSeamRuntimePort())
  assert.equal(gardenPort.configureGardenRuntimePort(Object.freeze({ store: GARDEN_STORE_PORT, hub: GARDEN_HUB_PORT })), gardenPort.getGardenRuntimePort())
  assert.equal(chongmingPort.configureChongmingRuntimePort(Object.freeze({ store: CHONGMING_STORE_PORT })), chongmingPort.getChongmingRuntimePort())
})

test('观隙运行时端口：纯规则、受众函数、落笔事实与状态包装逐项委托归藏唯一实现', () => {
  const cfg = { rooms: [{ name: '甲屋', cwd: 'C:/rooms/甲屋' }] }
  assert.equal(seamPort.isYmd('2026-12-31'), isYmd('2026-12-31'))
  assert.equal(seamPort.isYmd('2026-02-30'), false)
  assert.deepEqual(seamPort.parseYmd('2026-12-31'), parseYmd('2026-12-31'))
  assert.equal(seamPort.ymdOf('2026-12-29T11:14:00Z', 'Asia/Shanghai'), ymdOf('2026-12-29T11:14:00Z', 'Asia/Shanghai'))
  assert.equal(seamPort.daysBetween('2026-12-30', '2026-12-31'), daysBetween('2026-12-30', '2026-12-31'))
  assert.deepEqual(seamPort.parseSeamConfig(cfg), parseSeamConfig(cfg))
  assert.deepEqual(seamPort.roomOfCwd('C:/rooms/甲屋/sub', cfg), roomOfCwd('C:/rooms/甲屋/sub', cfg))
  assert.deepEqual(seamPort.parseChannel('qq-group:12345'), parseChannel('qq-group:12345'))
  const root = mkdtempSync(join(tmpdir(), 'xh-aux-port-'))
  try {
    assert.equal(seamPort.statePathFor({ root }), statePathFor({ root }))
    const state = { version: 1, rooms: {} }
    seamPort.putRoomState(state, '甲屋', { lastWriteSeen: '2026-12-30', lastWriteSource: 'single-file' })
    assert.deepEqual(state, { version: 1, rooms: { 甲屋: { lastWriteSeen: '2026-12-30', lastWriteSource: 'single-file', lastReportDate: null, reportCount: 0 } } })
    assert.deepEqual(seamPort.roomStateOf(state, '甲屋'), state.rooms['甲屋'])
  } finally { rmSync(root, { recursive: true, force: true }) }
})

test('花园与重明运行时端口：纯规则/受众函数/路径守卫委托唯一实现', () => {
  const cfg = { rooms: [{ name: '甲屋', cwd: 'C:/rooms/甲屋' }] }
  assert.deepEqual(gardenPort.roomsFromConfig(cfg), roomsFromConfig(cfg))
  assert.deepEqual(gardenPort.roomOfCwd('C:/rooms/甲屋/sub', cfg), roomOfCwd('C:/rooms/甲屋/sub', cfg))
  assert.equal(gardenPort.isYmd('2026-12-31'), true)
  assert.equal(gardenPort.isYmd('2026-02-30'), false)
  assert.deepEqual(gardenPort.parseChannel('qq-private:42'), parseChannel('qq-private:42'))
  const root = mkdtempSync(join(tmpdir(), 'xh-aux-port-'))
  try {
    assert.equal(chongmingPort.resolveWithinRoot(root, 'chongming-state.json'), resolveWithinRoot(root, 'chongming-state.json'))
    assert.equal(chongmingPort.resolveWithinRoot(root, '../outside.json'), null)
    assert.equal(chongmingPort.resolveWithinRoot(root, '../outside.json'), resolveWithinRoot(root, '../outside.json'))
  } finally { rmSync(root, { recursive: true, force: true }) }
})
