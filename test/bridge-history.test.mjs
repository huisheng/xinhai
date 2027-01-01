/**
 * 桥历史回挂单测：分群/私池、时间窗 + 归一原话对齐、已有号不覆盖、目录缺失不报错；
 * 以及离线编排按开关决定是否回挂。落库 / 解析真链路由其他测试覆盖，这里注入假依赖。
 */

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, writeFileSync, mkdirSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { loadBridgeHistoryPool, attachBridgeIds } from '../lib/store/hinge/intake/bridge-history.js'
import { importAll } from '../lib/store/hinge/index.js'

function makeDir() {
  return mkdtempSync(join(tmpdir(), 'xinhai-bridge-'))
}

function writeLines(dir, name, lines) {
  writeFileSync(join(dir, name), lines.join('\n') + '\n', 'utf8')
}

function parsedWith(entries) {
  return {
    session: { id: 's1' },
    frames: [{ scene: entries[0]?.scene ?? 'group', entries: entries.map((e) => ({ role: 'inbound', userId: '', ...e })) }],
    stats: { injections: 0, badLines: 0 },
  }
}

test('加载历史：分群/私池，坏行与无号记录跳过；目录不存在返回空池', async () => {
  const dir = makeDir()
  writeLines(dir, 'group_100.jsonl', [
    JSON.stringify({ key: 'group:100', userId: '111', plain: '晚上好', time: 1000 }),
    JSON.stringify({ key: 'group:100', userId: '', plain: '没号', time: 1001 }),
    '{坏行',
  ])
  writeLines(dir, 'private_200.jsonl', [
    JSON.stringify({ key: 'private:200', userId: '222', text: '私聊一句', time: 2000 }),
  ])
  const pool = await loadBridgeHistoryPool(dir)
  assert.equal(pool.group.length, 1)
  assert.equal(pool.private.length, 1)
  assert.equal(pool.group[0].userId, '111')
  assert.equal(pool.private[0].userId, '222')

  const empty = await loadBridgeHistoryPool(join(dir, '不存在的目录'))
  assert.deepEqual(empty.group, [])
  assert.deepEqual(empty.private, [])
})

test('R4-08：时间窗内归一相等只计数，绝不回写 userId；超窗不命中', () => {
  const pool = {
    group: [{ userId: '111', norm: '晚上好', time: 10_000 }],
    private: [],
  }
  const hit = parsedWith([{ scene: 'group', text: '晚上好', ts: 10_500 }])
  const r1 = attachBridgeIds(hit, pool)
  assert.equal(r1.matched, 1)
  assert.equal(r1.attached, 0)
  assert.equal(hit.frames[0].entries[0].userId, '')

  const late = parsedWith([{ scene: 'group', text: '晚上好', ts: 60_000 }])
  const r2 = attachBridgeIds(late, pool)
  assert.equal(r2.matched, 0)
  assert.equal(late.frames[0].entries[0].userId, '')
})

test('R4-08：群私分池匹配也不改号；已有号 / 非 inbound 一概不动', () => {
  const pool = {
    group: [{ userId: '111', norm: '你好', time: 1000 }],
    private: [{ userId: '222', norm: '你好', time: 1000 }],
  }
  const p = parsedWith([
    { scene: 'private', text: '你好', ts: 1100 },
    { scene: 'group', text: '你好', ts: 1100, userId: '999' },
  ])
  p.frames[0].entries.push({ role: 'outbound', userId: '', text: '你好', ts: 1100 })
  const r = attachBridgeIds(p, pool)
  assert.equal(r.entries, 2)
  assert.equal(r.matched, 1)
  assert.equal(p.frames[0].entries[0].userId, '')
  assert.equal(p.frames[0].entries[1].userId, '999')
  assert.equal(p.frames[0].entries[2].userId, '')
})

test('R4-08：同窗口「文本包含」只计数，不把别人的号错配给短句', () => {
  const pool = {
    group: [{ userId: '111', norm: '@阿七 今天天气不错！', time: 1000 }],
    private: [],
  }
  const p = parsedWith([{ scene: 'group', text: '今天天气不错', ts: 1000 }])
  const r = attachBridgeIds(p, pool)
  assert.equal(r.matched, 1)
  assert.equal(r.attached, 0)
  assert.equal(p.frames[0].entries[0].userId, '')
  // 反例原样：同窗口乙发「好的谢谢」，甲的「好的」不能被 includes 命中后挂上乙的号。
  const p2 = parsedWith([{ scene: 'group', text: '好的', ts: 1000 }])
  const pool2 = { group: [{ userId: '222', norm: '好的谢谢', time: 1000 }], private: [] }
  const r2 = attachBridgeIds(p2, pool2)
  assert.equal(r2.matched, 1)
  assert.equal(p2.frames[0].entries[0].userId, '')
})

test('R4-08 离线编排：不再读桥历史，也不改条目 userId', async () => {
  const pool = { group: [{ userId: '111', norm: '在吗', time: 1000 }], private: [] }
  const seen = []
  const makeIngest = () => async () => {
    const parsed = {
      session: { id: 'a' },
      frames: [{ scene: 'group', entries: [{ role: 'inbound', userId: '', text: '在吗', ts: 1000 }] }],
      stats: { injections: 0, badLines: 0 },
    }
    seen.push(parsed)
    return parsed
  }
  const base = {
    paths: { dshHome: '/dsh', cold: '/cold', bridgeHistory: '/none' },
    isSessionErasureBlocked: () => false,
    listFiles: async () => [{ id: 'a', file: '/s/a', size: 1, mtimeMs: 0 }],
    copyFile: async (f) => ({ copy: f, sha256: 'x' }),
    captureRaw: () => ({ ok: true, record: { sha256: 'x' } }),
    writeThinking: async () => null,
    write: () => ({ frames: 1, entries: 1, updated: 0, thinkingShell: 0, terms: 0, entities: 0, skipped: 0 }),
  }

  const run = await importAll({ ...base, bridgePool: pool, ingest: makeIngest() })
  assert.equal(run.imported, 1)
  assert.equal(seen[0].frames[0].entries[0].userId, '')
})

test('R4-08：桥历史的 atUserIds 不并入 mentionedUserIds（它会被受众判定当权威关系）', () => {
  const pool = {
    group: [{ userId: '111', norm: '在吗', time: 1000, atUserIds: ['222', '333', '222'] }],
    private: [],
  }
  const p = parsedWith([{ scene: 'group', text: '在吗', ts: 1000, mentionedUserIds: ['333'] }])
  const r = attachBridgeIds(p, pool)
  assert.equal(r.matched, 1)
  assert.equal(r.attached, 0)
  assert.deepEqual(p.frames[0].entries[0].mentionedUserIds, ['333'])
  const q = parsedWith([{ scene: 'group', text: '在吗', ts: 1000 }])
  attachBridgeIds(q, pool)
  assert.equal(q.frames[0].entries[0].mentionedUserIds, undefined)
})

test('加载历史：atUserIds 号数组进池；空 / 坏件归空', async () => {
  const dir = makeDir()
  writeLines(dir, 'group_100.jsonl', [
    JSON.stringify({ key: 'group:100', userId: '111', plain: '戳一下', time: 1000, atUserIds: ['222'] }),
    JSON.stringify({ key: 'group:100', userId: '112', plain: '没 @ 的一条', time: 1001, atUserIds: [] }),
  ])
  const pool = await loadBridgeHistoryPool(dir)
  assert.deepEqual(pool.group[0].atUserIds, ['222'])
  assert.deepEqual(pool.group[1].atUserIds, [])
})
