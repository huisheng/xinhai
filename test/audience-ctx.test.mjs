import '../support/hub-store.mjs'
/**
 * P0-1 受众门真机路径单测：`audienceOf` 必须认库里已落库的 frames.scene。
 *
 * 背景（审阅报告-路过-20261219 P0-1）：现役 `channels.json` 是空表，群会话标题是
 * 「示例会话标题一」这类没有「群聊」二字的，`sceneOf` 于是落 private → 群被当主人侧。
 * 入库侧按群信封早就把 frames.scene 判成 group 了，查询侧必须认它。
 *
 * 阶段 4 · S4-3 追加：库场景不再只是兜底——dbScene 或 guessed 任一为 group → group；
 * 否则任一为 private → private；判不出仍 guest。DB 已判 group 的，映射 private 翻不回主人侧。
 */

import { test, before, after } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { openDb } from '../lib/store/raw/db/db.js'
import { audienceOf, sceneFromDb } from '../lib/hub/audience.js'
import { SIDE } from '../lib/hub/audience.js'

let tmp
let db
before(() => {
  tmp = mkdtempSync(join(tmpdir(), 'xinhai-audience-ctx-'))
  const h = openDb(join(tmp, 'frames.db'))
  db = h.db
  const ins = db.prepare('INSERT INTO frames (frameId, sessionId, scene) VALUES (?,?,?)')
  // 群里聊了 3 段、私聊 1 段：查询侧该认出哪边是群
  ins.run('f1', 'session-group-1', 'group')
  ins.run('f2', 'session-group-1', 'group')
  ins.run('f3', 'session-group-1', 'group')
  ins.run('f4', 'session-private-1', 'private')
})
after(() => { try { db?.close() } catch { /* 已关 */ } rmSync(tmp, { recursive: true, force: true }) })

const execOf = (id, title = '', identity = 'owner') => ({ agent: { session: { header: { id, title, identity }, agentPreset: 'standard' } } })
const emptyMap = new Map()

test('P0-1 核心：channels 空 + 标题没「群聊」+ 库里是 group → 判外人侧', () => {
  const a = audienceOf(execOf('session-group-1', '示例会话标题一'), 'C:/g', emptyMap, {}, db)
  assert.equal(a.side, SIDE.GUEST, '群会话必须落外人侧（修复前落 owner）')
  assert.equal(a.scene, 'group')
})

test('P0-1 反例：库里是 private 的私聊仍判主人侧（不能一刀切成外人）', () => {
  const a = audienceOf(execOf('session-private-1', '示例会话标题二'), 'C:/p', emptyMap, {}, db)
  assert.equal(a.side, SIDE.OWNER)
})

test('P0-1 fail-safe：库里没有、channels 也没有、标题也看不出的会话 → 外人侧', () => {
  const a = audienceOf(execOf('session-unknown-9', '示例会话标题三'), 'C:/g', emptyMap, {}, db)
  assert.equal(a.side, SIDE.GUEST, '判不出就收紧，不默认放行')
  assert.equal(a.scene, 'unknown')
})

test('S4-3 只紧不松：DB 已判 group + 映射 private → 仍判外人侧（映射翻不回主人）', () => {
  const mapP = new Map([['session-group-1', 'private']])
  const a = audienceOf(execOf('session-group-1', '示例会话标题一'), 'C:/g', mapP, {}, db)
  assert.equal(a.side, SIDE.GUEST, 'DB group 强制 group，channels 的 private 映射不得翻回 owner')
  assert.equal(a.scene, 'group')
})

test('映射可把未知/私聊收紧成群：DB 无帧 + 映射 group → guest；DB private + 映射 group → guest', () => {
  const map = new Map([['session-mapped-1', 'group']])
  const a = audienceOf(execOf('session-mapped-1', '随便起的名字'), 'C:/g', map, {}, db)
  assert.equal(a.side, SIDE.GUEST)
  assert.equal(a.scene, 'group')

  const mapP = new Map([['session-private-1', 'group']])
  const b = audienceOf(execOf('session-private-1', '示例会话标题二'), 'C:/p', mapP, {}, db)
  assert.equal(b.side, SIDE.GUEST, '映射把 DB private 收紧成 group（更严方向）')
  assert.equal(b.scene, 'group')
})

test('DB private + 映射 private → 主人侧（不误伤私聊）', () => {
  const mapP = new Map([['session-private-1', 'private']])
  const a = audienceOf(execOf('session-private-1', '示例会话标题二'), 'C:/p', mapP, {}, db)
  assert.equal(a.side, SIDE.OWNER)
  assert.equal(a.scene, 'private')
})

test('S4-3 判不出：映射值非 group/private（如 channel）且库里无帧 → 仍按外人侧收紧', () => {
  const map = new Map([['session-unknown-9', 'channel']])
  const a = audienceOf(execOf('session-unknown-9', '示例会话标题三'), 'C:/g', map, {}, db)
  assert.equal(a.side, SIDE.GUEST)
  assert.equal(a.scene, 'unknown')
})

test('T-155 标题不再参与判定：只写「群聊」二字的标题，判不出就当关（store 侧仍按信封判）', () => {
  const a = audienceOf(execOf('session-titled', '三人群聊'), 'C:/g', emptyMap, {})
  assert.equal(a.side, SIDE.GUEST)
  assert.equal(a.scene, 'unknown', '标题关键词这一档已删，不再凭标题判群')
})

test('T-155 桥前缀照认：会话名 qqb-g- / qq-group: 仍判群，qqb-p- 仍判私', () => {
  const g = audienceOf(execOf('qqb-g-100086'), 'C:/g', emptyMap, {})
  assert.equal(g.side, SIDE.GUEST)
  assert.equal(g.scene, 'group')
  const g2 = audienceOf(execOf('qq-group:100086'), 'C:/g', emptyMap, {})
  assert.equal(g2.scene, 'group')
  const p = audienceOf(execOf('qqb-p-100086'), 'C:/p', emptyMap, {})
  assert.equal(p.side, SIDE.OWNER)
  assert.equal(p.scene, 'private')
})

test('T-155 agentPreset 不再单独定世界：standard 预设 + 无其它证据 → 判不出', () => {
  const a = audienceOf(execOf('session-preset-only'), 'C:/g', emptyMap, {})
  assert.equal(a.scene, 'unknown')
  assert.equal(a.side, SIDE.GUEST)
})

test('取不到 sessionId → 外人侧；完全没有执行上下文 → null（内核直调兼容）', () => {
  const a = audienceOf({ agent: { session: { header: {} } } }, 'C:/g', emptyMap, {}, db)
  assert.equal(a.side, SIDE.GUEST)
  assert.equal(audienceOf(null, 'C:/g', emptyMap, {}, db), null)
})

test('sceneFromDb：帧数多的场景胜出；查不到 / 库坏 → 空串不抛', () => {
  assert.equal(sceneFromDb(db, 'session-group-1'), 'group')
  assert.equal(sceneFromDb(db, 'session-nope'), '')
  assert.equal(sceneFromDb({ prepare() { throw new Error('库坏了') } }, 'session-group-1'), '')
  assert.equal(sceneFromDb(null, 'session-group-1'), '')
})

test('R-06：private 但 header 无 identity、也无白名单号 → guest，不默认主人', () => {
  const noId = { agent: { session: { header: { id: 'session-private-1', title: '普通私聊', agentPreset: 'standard' } } } }
  const a = audienceOf(noId, 'C:/p', new Map([['session-private-1', 'private']]), {}, db)
  assert.equal(a.world, 'private')
  assert.equal(a.side, SIDE.GUEST)
})
