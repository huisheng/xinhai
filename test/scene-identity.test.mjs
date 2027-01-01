/**
 * scene-identity.test.mjs —— P0-1 场景 / 身份判定回归。
 *
 * 真机口径：v4 流水不带 scene/channel，agentPreset 多为 standard，靠 channels.json 映射优先，
 * 标题关键词兜底，再回退旧桥前缀约定；身份随定稿场景回填（群=heard，私=owner）。
 */

import { test, before, after } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, writeFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { parseSession } from '../lib/store/hinge/process/parse.js'
import { loadChannelMap, loadFishChannelMap } from '../lib/store/hinge/intake/channels.js'
import { sceneOf } from '../lib/store/hinge/process/text.js'

const TS = 1733452800000
const line = (obj) => JSON.stringify(obj)

/** 真机桥形态：session-xxx id、standard 预设；标题由 session/title 事件晚到。 */
function bridgeText({ id, title, sourceScene }) {
  return [
    line({ type: 'session', id, createdAt: TS, cwd: 'C:/fish/home', agentPreset: 'standard', data: {} }),
    line({ type: 'session/title', seq: 1, time: TS, data: { title } }),
    line({ type: 'turn/start', seq: 2, time: TS, data: { turn: 1 } }),
    line({
      type: 'user/message', seq: 3, time: TS + 1000,
      data: { source: { kind: 'user', scene: sourceScene }, content: [{ type: 'text', text: '群里在聊星图轨道' }] },
    }),
  ].join('\n')
}

function inboundOf(parsed) {
  return parsed.frames[0].entries.find((e) => e.role === 'inbound')
}

let tmp
before(() => {
  tmp = mkdtempSync(join(tmpdir(), 'xinhai-scene-'))
})
after(() => {
  rmSync(tmp, { recursive: true, force: true })
})

test('映射优先：channels 命中 group，标题不含群也判群，身份 heard', () => {
  const map = new Map([['session-map-g', 'group']])
  const parsed = parseSession(bridgeText({ id: 'session-map-g', title: '私人备忘' }), { id: 'session-map-g' }, { channelMap: map })
  assert.equal(parsed.session.scene, 'group')
  assert.equal(inboundOf(parsed).identity, 'heard')
})

test('标题兜底：无映射，standard 预设 + 标题含「群聊」判群，身份 heard', () => {
  const parsed = parseSession(bridgeText({ id: 'session-title-g', title: '深夜群聊' }), { id: 'session-title-g' })
  assert.equal(parsed.session.scene, 'group')
  assert.equal(inboundOf(parsed).identity, 'heard')
})

test('无映射无标题无前缀：standard 私形态判 private，身份 owner（不替主人猜群）', () => {
  const parsed = parseSession(bridgeText({ id: 'session-private', title: '' }), { id: 'session-private' })
  assert.equal(parsed.session.scene, 'private')
  assert.equal(inboundOf(parsed).identity, 'owner')
})

test('source.scene 直给：映射未命中时沿用事件自带场景', () => {
  const parsed = parseSession(bridgeText({ id: 'session-src', title: '', sourceScene: 'group' }), { id: 'session-src' })
  assert.equal(parsed.session.scene, 'group')
})

test('身份随定稿场景回填：标题晚到后先落 inbound，定稿群后身份改 heard', () => {
  const map = new Map([['session-late', 'group']])
  const parsed = parseSession(bridgeText({ id: 'session-late', title: '' }), { id: 'session-late' }, { channelMap: map })
  assert.equal(parsed.session.scene, 'group')
  assert.equal(inboundOf(parsed).identity, 'heard')
})

test('sceneOf 优先级：映射 > source.scene > 标题 > 旧前缀约定', () => {
  const mapGroup = new Map([['s1', 'group']])
  assert.equal(sceneOf({ scene: 'private' }, { id: 's1', title: '群聊' }, { channelMap: mapGroup }), 'group')
  assert.equal(sceneOf({ scene: 'group' }, { id: 's2', title: '私人' }), 'group')
  assert.equal(sceneOf({}, { id: 's3', title: '三人群聊' }), 'group')
  assert.equal(sceneOf({}, { id: 'qqb-g-9' }), 'group')
  assert.equal(sceneOf({}, { id: 'qqb-p-9' }), 'private')
  assert.equal(sceneOf({}, { id: 's9', title: '' }), 'private')
})

test('channels.json：{version,list} 取 sessionId/scene、key 前缀兜底；loadChannelMap 旧语义保留，fish 口只认带 key 行', async () => {
  const f = join(tmp, 'channels.json')
  writeFileSync(f, JSON.stringify({
    version: 1,
    list: [
      { key: 'qq-group:100', scene: 'group', sessionId: 'c-100' },
      { key: 'qq-private:200', sessionId: 'c-200' },
      { sessionId: 'c-300', scene: 'private' },
      { scene: 'group' }, // 缺 sessionId 跳过
    ],
  }), 'utf8')
  // 通用口（xinhai 自持 / 旧调用）保留旧语义：无 key 行也认。
  const generic = await loadChannelMap(f)
  assert.equal(generic.get('c-100'), 'group')
  assert.equal(generic.get('c-200'), 'private')
  assert.equal(generic.get('c-300'), 'private')
  assert.equal(generic.has('c-400'), false)
  // fish 只读口（S4-4）：无 key 行忽略，只认带 key 的行。
  const fish = await loadFishChannelMap(f)
  assert.equal(fish.get('c-100'), 'group')
  assert.equal(fish.get('c-200'), 'private')
  assert.equal(fish.has('c-300'), false, 'fish 无 key 行不得生效')
  assert.equal(fish.size, 2)
})

test('channels.json：顶层数组兼容；缺文件 / 坏 JSON / 非对象条目静默回空 Map；fish 顶层数组须带 key', async () => {
  assert.equal((await loadChannelMap(join(tmp, 'no-such.json'))).size, 0)
  const bad = join(tmp, 'bad.json')
  writeFileSync(bad, '{不是合法json', 'utf8')
  assert.equal((await loadChannelMap(bad)).size, 0)

  const arr = join(tmp, 'arr.json')
  writeFileSync(arr, JSON.stringify([{ sessionId: 'a1', scene: 'group' }, null, { id: 'a2', scene: 'private' }]), 'utf8')
  const map = await loadChannelMap(arr)
  assert.equal(map.get('a1'), 'group')
  assert.equal(map.get('a2'), 'private')
  assert.equal((await loadFishChannelMap(arr)).size, 0, 'fish 顶层数组无 key 行也不认')

  const keyed = join(tmp, 'arr-keyed.json')
  writeFileSync(keyed, JSON.stringify([
    { key: 'qq-group:1', sessionId: 'k1', scene: 'group' },
    null,
    { key: 'qq-private:2', id: 'k2', scene: 'private' },
  ]), 'utf8')
  const fishKeyed = await loadFishChannelMap(keyed)
  assert.equal(fishKeyed.get('k1'), 'group')
  assert.equal(fishKeyed.get('k2'), 'private')
})
