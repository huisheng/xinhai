import '../support/hub-store.mjs'
import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { normalizeChannel as canonicalChannel } from '../lib/store/hinge/process/text.js'
import { normalizeTimeZone } from '../lib/store/hinge/derive/text.js'
import { channelWorld } from '../lib/hub/audience.js'
import { normalizeChannel as reportNormalizeChannel, channelWorldOf } from '../lib/hub/report.js'
import { parseEntryFilters, dateBoundToMs } from '../lib/hub/filters.js'

test('清减B：report 的渠道与世界出口复用唯一实现（渠道经归藏端口包装）', () => {
  const portSrc = readFileSync(new URL('../lib/hub/store-port.js', import.meta.url), 'utf8')
  const reportSrc = readFileSync(new URL('../lib/hub/report.js', import.meta.url), 'utf8')
  assert.match(reportSrc, /export \{ normalizeChannel \} from '\.\/store-port\.js'/)
  assert.match(portSrc, /getStorePort\(\)\.rules\.normalizeChannel/)
  assert.equal(channelWorldOf, channelWorld)
  for (const raw of ['qq-group:123', ' qqb-g-42 ', 'group:5', 'qq-private:99', 'private-7', '', '未知渠道']) {
    assert.equal(reportNormalizeChannel(raw), canonicalChannel(raw))
    assert.equal(channelWorldOf(raw), channelWorld(raw))
  }
})

test('清减B：过滤时区按 normalizeTimeZone 回退并给同一日界与区间', () => {
  for (const tz of [undefined, null, '', '  ', 'UTC ', 'Invalid/Zone', 'Etc/GMT+8', 0, false]) {
    const canonical = normalizeTimeZone(tz)
    assert.deepEqual(dateBoundToMs('2026-01-02', 'to', tz), dateBoundToMs('2026-01-02', 'to', canonical))
    assert.deepEqual(
      parseEntryFilters({ since: '2026-01-01', from: '2025-12-31T00:00:00Z', to: '2026-01-02T00:00:00Z' }, tz),
      parseEntryFilters({ since: '2026-01-01', from: '2025-12-31T00:00:00Z', to: '2026-01-02T00:00:00Z' }, canonical),
    )
  }
  assert.equal(dateBoundToMs('2026-01-02', 'to', 'Invalid/Zone').value, dateBoundToMs('2026-01-02', 'to', 'Asia/Shanghai').value)
  assert.equal(dateBoundToMs('2026-01-02', 'to', 'UTC').value, Date.UTC(2026, 0, 2, 23, 59, 59, 999))
})