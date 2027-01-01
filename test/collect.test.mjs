/**
 * collect 分批编排单测：planBatch 过滤已归档、按 offset/batchSize 切片、进度与剩余计算。
 */

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { planBatch } from '../lib/zhongshu/index.js'

const files = (ids) => ids.map((id) => ({ id, file: `/s/${id}`, size: 1, mtimeMs: 0 }))

test('默认跳过已 committed 的会话，只留待补', () => {
  const plan = planBatch(files(['a', 'b', 'c']), new Set(['a']), { batchSize: 5 })
  assert.equal(plan.total, 2)
  assert.deepEqual(plan.list.map((f) => f.id), ['b', 'c'])
  assert.equal(plan.done, 2)
  assert.equal(plan.remaining, 0)
})

test('分批切片：首批 2 份，offset 续跑取剩余', () => {
  const known = new Set()
  const first = planBatch(files(['a', 'b', 'c', 'd']), known, { batchSize: 2, offset: 0 })
  assert.deepEqual(first.slice.map((f) => f.id), ['a', 'b'])
  assert.equal(first.done, 2)
  assert.equal(first.remaining, 2)

  const second = planBatch(files(['a', 'b', 'c', 'd']), known, { batchSize: 2, offset: first.done })
  assert.deepEqual(second.slice.map((f) => f.id), ['c', 'd'])
  assert.equal(second.done, 4)
  assert.equal(second.remaining, 0)
})

test('R4-07：单补 session 也遵守 known 过滤；refresh=true 才强制重扫', () => {
  const plan = planBatch(files(['a', 'b']), new Set(['a']), { onlySession: 'a', batchSize: 5 })
  assert.equal(plan.total, 0)
  assert.equal(plan.slice.length, 0)
  const fresh = planBatch(files(['a', 'b']), new Set(['a']), { onlySession: 'a', refresh: true, batchSize: 5 })
  assert.equal(fresh.total, 1)
  assert.equal(fresh.slice[0].id, 'a')
})

test('refresh=true 强制重扫已归档', () => {
  const plan = planBatch(files(['a', 'b']), new Set(['a']), { refresh: true, batchSize: 5 })
  assert.equal(plan.total, 2)
  assert.deepEqual(plan.list.map((f) => f.id), ['a', 'b'])
})

test('offset 超出范围：空批，remaining 为负兜底为 0', () => {
  const plan = planBatch(files(['a', 'b']), new Set(), { batchSize: 2, offset: 99 })
  assert.equal(plan.slice.length, 0)
  assert.equal(plan.done, 99)
  assert.equal(plan.remaining, 0)
})

test('增量指纹：Map 口径按文件 size 比对，一致跳过、变化或未采重采', () => {
  const list = [
    { id: 'same', file: '/s/same', size: 100, mtimeMs: 0 },
    { id: 'grown', file: '/s/grown', size: 200, mtimeMs: 0 },
    { id: 'new', file: '/s/new', size: 50, mtimeMs: 0 },
  ]
  const known = new Map([['same', 100], ['grown', 120]])
  const plan = planBatch(list, known, { batchSize: 5 })
  assert.deepEqual(plan.list.map((f) => f.id), ['grown', 'new'])
})

test('单补认短号前缀：唯一命中放行，命中多份不猜', () => {
  const list = [
    { id: 'session-0a1b2c3d-1403', file: '/s/1', size: 10, mtimeMs: 0 },
    { id: 'session-2e14aa11-bb22', file: '/s/2', size: 10, mtimeMs: 0 },
    { id: 'session-2e14cc33-dd44', file: '/s/3', size: 10, mtimeMs: 0 },
  ]
  const one = planBatch(list, new Map(), { onlySession: 'session-0a1b', batchSize: 5 })
  assert.deepEqual(one.list.map((f) => f.id), ['session-0a1b2c3d-1403'])

  const ambiguous = planBatch(list, new Map(), { onlySession: 'session-2e14', batchSize: 5 })
  assert.deepEqual(ambiguous.list, [], '前缀命中多份时按没匹配处理，不误采')

  const missing = planBatch(list, new Map(), { onlySession: 'session-nope', batchSize: 5 })
  assert.deepEqual(missing.list, [])
})

test('listSessionFiles：sessions 目录不存在＝空；读不进去必须报错（不再 0/0 当成功）', async () => {
  const { listSessionFiles } = await import('../lib/store/hinge/intake/collect.js')
  const { mkdtempSync, mkdirSync, writeFileSync, rmSync } = await import('node:fs')
  const { tmpdir } = await import('node:os')
  const { join } = await import('node:path')
  const root = mkdtempSync(join(tmpdir(), 'xinhai-collect-eno-'))
  try {
    // 没有 sessions/：真空，返回空数组
    assert.deepEqual(await listSessionFiles(root), [])
    // sessions 是个文件：readdir 会报 ENOTDIR，必须上抛而不是返回 []
    writeFileSync(join(root, 'sessions'), 'not a dir')
    await assert.rejects(() => listSessionFiles(root), /枚举会话目录失败/)
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})
