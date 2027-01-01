import { test } from 'node:test'
import assert from 'node:assert/strict'
import * as seamPort from '../lib/seam/runtime-port.js'
import * as gardenPort from '../lib/garden/runtime-port.js'
import * as chongmingPort from '../lib/chongming/runtime-port.js'

test('辅助模块运行时端口未配置时明确报错；非法配置被拒（不静默回退）', () => {
  assert.equal(seamPort.isSeamRuntimePortConfigured(), false)
  assert.equal(gardenPort.isGardenRuntimePortConfigured(), false)
  assert.equal(chongmingPort.isChongmingRuntimePortConfigured(), false)
  assert.throws(() => seamPort.getSeamRuntimePort(), /观隙运行时端口未配置/)
  assert.throws(() => gardenPort.getGardenRuntimePort(), /花园运行时端口未配置/)
  assert.throws(() => chongmingPort.getChongmingRuntimePort(), /重明运行时端口未配置/)
  assert.throws(() => seamPort.isYmd('2026-12-31'), /观隙运行时端口未配置/)
  assert.throws(() => gardenPort.roomsFromConfig({}), /花园运行时端口未配置/)
  assert.throws(() => chongmingPort.resolveWithinRoot('C:/root', 'x.json'), /重明运行时端口未配置/)
  for (const configure of [seamPort.configureSeamRuntimePort, gardenPort.configureGardenRuntimePort, chongmingPort.configureChongmingRuntimePort]) {
    assert.throws(() => configure(null), /不成立/)
    assert.throws(() => configure('port'), /不成立/)
    assert.throws(() => configure({}), /不成立/)
  }
  assert.equal(seamPort.isSeamRuntimePortConfigured(), false)
  assert.equal(gardenPort.isGardenRuntimePortConfigured(), false)
  assert.equal(chongmingPort.isChongmingRuntimePortConfigured(), false)
})
