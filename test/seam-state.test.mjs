/**
 * seam-state.test.mjs —— 观隙状态文件（阶段 3 已搬入 store/state.js）：原子写、坏档重建、路径兼容。
 */

import { test, before, after } from 'node:test'
import assert from 'node:assert/strict'
import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import * as seam from '../lib/store/state.js'

const skip = false

let root
before(() => {
  root = mkdtempSync(join(tmpdir(), 'xinhai-seam-state-'))
})
after(() => {
  rmSync(root, { recursive: true, force: true })
})

test('statePathFor：落在心海数据根目录下的 seam-state.json', { skip }, () => {
  const { statePathFor } = seam
  assert.equal(statePathFor({ root: join(root, 'xinhai') }), join(root, 'xinhai', 'seam-state.json'))
  assert.equal(statePathFor({}), join('.', 'seam-state.json'))
})

test('readState：缺文件 / 空文件 / 坏 JSON / 形状不对 → 空态重建；正常档只保留四字段', { skip }, () => {
  const { readState, writeState, emptyState } = seam
  const dir = join(root, 'read')
  const file = join(dir, 'seam-state.json')
  assert.deepEqual(readState(file), emptyState())

  writeState(file, emptyState())
  writeFileSync(file, '', 'utf8')
  assert.deepEqual(readState(file), emptyState())

  writeFileSync(file, '{ not json', 'utf8')
  assert.deepEqual(readState(file), emptyState())

  writeFileSync(file, '[]', 'utf8')
  assert.deepEqual(readState(file), emptyState())

  writeFileSync(file, JSON.stringify({ rooms: null }), 'utf8')
  assert.deepEqual(readState(file), emptyState())

  writeState(file, {
    version: 1,
    rooms: {
      屋甲: { lastWriteSeen: '2026-12-18', lastWriteSource: 'daily-files', lastReportDate: '2026-12-20', reportCount: 1, junk: 'x' },
      坏: 'not-an-object',
    },
  })
  const state = readState(file)
  assert.deepEqual(Object.keys(state.rooms), ['屋甲'])
  assert.deepEqual(state.rooms.屋甲, {
    lastWriteSeen: '2026-12-18',
    lastWriteSource: 'daily-files',
    lastReportDate: '2026-12-20',
    reportCount: 1,
  })
})

test('roomStateOf / putRoomState：缺省空记录、负数/非法计数归一、写回替换整条', { skip }, () => {
  const { roomStateOf, putRoomState } = seam
  const state = { version: 1, rooms: {} }
  assert.deepEqual(roomStateOf(state, '示例房甲'), { lastWriteSeen: null, lastWriteSource: null, lastReportDate: null, reportCount: 0 })
  putRoomState(state, '示例房甲', { lastWriteSeen: '2026-12-19', lastWriteSource: 'daily-files', lastReportDate: '2026-12-20', reportCount: 2 })
  assert.equal(state.rooms.示例房甲.reportCount, 2)
  putRoomState(state, '示例房甲', { reportCount: -3, lastWriteSeen: 5 })
  assert.deepEqual(state.rooms.示例房甲, { lastWriteSeen: null, lastWriteSource: null, lastReportDate: null, reportCount: 0 })
})

test('writeState：自动建目录、原子落盘、不留临时文件', { skip }, () => {
  const { writeState, readState, roomStateOf } = seam
  const dir = join(root, 'atomic', 'nested')
  const file = join(dir, 'seam-state.json')
  const state = { version: 1, rooms: { 屋: { lastWriteSeen: '2026-12-18', lastWriteSource: 'single-file', lastReportDate: '2026-12-20', reportCount: 1 } } }
  assert.equal(writeState(file, state), true)
  assert.equal(existsSync(file), true)
  assert.deepEqual(readState(file), state)
  assert.deepEqual(readdirSync(dir), ['seam-state.json'], '不留临时文件')
  assert.equal(roomStateOf(readState(file), '屋').reportCount, 1)
  // 再写一次（覆盖已有文件）
  state.rooms.屋.reportCount = 2
  assert.equal(writeState(file, state), true)
  assert.equal(JSON.parse(readFileSync(file, 'utf8')).rooms.屋.reportCount, 2)
})

test('writeState：目标不可写回 false，不抛', { skip }, () => {
  const { writeState } = seam
  const blocker = join(root, 'file-as-dir')
  writeFileSync(blocker, 'x', 'utf8')
  assert.equal(writeState(join(blocker, 'seam-state.json'), { version: 1, rooms: {} }), false)
})
