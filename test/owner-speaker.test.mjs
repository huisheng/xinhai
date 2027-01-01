/**
 * T-144 归属原料落库（谁说的）——只落标签，不猜、不外扩。
 *
 * 验收口径：
 *  ① 主人自己的入站条目补固定标签（默认「主人」）；
 *  ② 群里听到的条目一个都不动，保持空（补号另有 nicknameIdResolver 那一套，与本条无关）；
 *  ③ 配成空串 = 不落；身份判不出来也不落（存量老行不回填）。
 */
import { test, before, after } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { openDb } from '../lib/store/raw/db/db.js'
import { parseSession } from '../lib/store/hinge/process/parse.js'
import { ingestSession } from '../lib/store/hinge/index.js'
import { importAll } from '../lib/store/hinge/index.js'
import { FEATURES_ALL_OFF, resolveConfig } from '../lib/store/config.js'

let tmp
let db
const TS = 1733452800000

const line = (obj) => JSON.stringify(obj)
const frame = (sid, cwd) => line({ type: 'session', id: sid, createdAt: TS, cwd, agentPreset: 'desktop', data: {} })
const userMsg = (seq, text, time, scene) =>
  line({
    type: 'user/message',
    seq,
    time,
    data: { source: scene ? { kind: 'user', scene } : { kind: 'user' }, content: [{ type: 'text', text }] },
  })

function sessionText(sid, cwd, texts, scene) {
  return [
    frame(sid, cwd),
    line({ type: 'turn/start', seq: 1, time: TS, data: { turn: 1 } }),
    ...texts.map((t, i) => userMsg(2 + i * 2, t, TS + 1000 * (i + 1), scene)),
  ].join('\n')
}

function ingest(sid, cwd, texts, options, scene) {
  return ingestSession(db, parseSession(sessionText(sid, cwd, texts, scene), { id: sid }), {}, options)
}

const rowOf = (sid) => db.prepare('SELECT speaker, identity FROM entries WHERE sessionId = ?').all(sid)[0]

before(() => {
  tmp = mkdtempSync(join(tmpdir(), 'xinhai-owner-speaker-'))
  db = openDb(join(tmp, 'frames.db')).db
})

after(() => {
  try { db.close() } catch { /* ignore */ }
  rmSync(tmp, { recursive: true, force: true })
})

test('主人侧入站补固定标签', () => {
  ingest('session-P', 'C:/p', ['私聊里主人自己说的一句'], { ownerSpeaker: '主人' })
  const row = rowOf('session-P')
  assert.equal(row.identity, 'owner')
  assert.equal(row.speaker, '主人')
})

test('群里听到的条目不补标签', () => {
  ingest('session-G', 'C:/g', ['群里有人说的一句闲话'], { ownerSpeaker: '主人' }, 'group')
  const row = rowOf('session-G')
  assert.equal(row.identity, 'heard')
  assert.equal(row.speaker, '')
})

test('配成空串就不落', () => {
  ingest('session-P2', 'C:/p2', ['第二段私聊里主人自己说的一句'], { ownerSpeaker: '' })
  const row = rowOf('session-P2')
  assert.equal(row.identity, 'owner')
  assert.equal(row.speaker, '')
})

test('importAll 重导链路也把 ownerSpeaker 落成 speaker（P1-3 传参位）', async () => {
  // 走过 writeSession 包装层与 importAll 编排：ownerSpeaker 必须在第 6 参 extra，
  // 放进第 3 参 meta 会被 store.js 丢掉（T-144 存量标签被写回空的根因）。
  const sid = 'session-P-IMPORT'
  const text = sessionText(sid, 'C:/p', ['走 importAll 重导的一句私聊'], undefined)
  const res = await importAll({
    db,
    paths: {
      dshHome: '/virtual-dsh',
      fishRoot: '/virtual-fish',
      cold: '/virtual-cold',
      channels: '/virtual/channels.json',
      bridgeHistory: '/virtual/bridge.jsonl',
    },
    features: FEATURES_ALL_OFF,
    isSessionErasureBlocked: () => false,
    ownerSpeaker: '主人',
    channelMap: new Map(),
    listFiles: async () => [{ id: sid, file: `/virtual/${sid}`, size: 1, mtimeMs: 0, cwd: 'C:/p' }],
    copyFile: async () => ({ copy: `/virtual/${sid}`, sha256: 'x' }),
    captureRaw: () => ({ ok: true, record: { sha256: 'x' } }),
    ingest: async () => parseSession(text, { id: sid }),
    writeThinking: async () => null,
  })
  assert.equal(res.ok, true)
  assert.equal(res.imported, 1)
  assert.equal(res.failed, 0)
  const row = rowOf(sid)
  assert.equal(row.identity, 'owner')
  assert.equal(row.speaker, '主人', 'importAll / rebuild / t125 重导也要保留 T-144 主人标签')
})

test('T-37 称呼标签来源分档：没写配置算 default，写了（含空串）算 config', () => {
  // 起点是「配置显式 > 出厂默认」两档。事件流那一档（旧 name-set: / 新 owner-name:）心海不读：
  // 本体 events 属上游、只追加，插件按边界只读帧库；上游 1.4.2 也已把旧标记显式作废。
  const bare = resolveConfig({})
  assert.equal(bare.collect.ownerSpeaker, '主人', '出厂值不动')
  assert.equal(bare.collect.ownerSpeakerSource, 'default', '没写就是 default，启动会提示一句')

  const explicit = resolveConfig({ collect: { ownerSpeaker: '阿辰' } })
  assert.equal(explicit.collect.ownerSpeaker, '阿辰')
  assert.equal(explicit.collect.ownerSpeakerSource, 'config')

  const silent = resolveConfig({ collect: { ownerSpeaker: '' } })
  assert.equal(silent.collect.ownerSpeaker, '', '空串 = 不要这个标签')
  assert.equal(silent.collect.ownerSpeakerSource, 'config', '写空串也是显式表态，不是漏配')
})
