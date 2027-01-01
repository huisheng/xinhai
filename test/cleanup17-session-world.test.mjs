import '../support/hub-store.mjs'
/**
 * cleanup17-session-world.test.mjs —— 整理清减第十七批。
 * 会话世界纯规则（多数/并列/渠道优先/场次兜底/冲突取严）只留一份；
 * audience.sessionWorld 与 report.buildRoomLedger 用自己的读取方式得到同一结果。
 */

import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { openDb } from '../lib/store/raw/db/db.js'
import { buildRoomLedger } from '../lib/hub/report.js'
import {
  sessionWorld,
  channelWorld as audienceChannelWorld,
  parseChannel as audienceParseChannel,
} from '../lib/hub/audience.js'
import {
  channelWorld,
  parseChannel,
  majorityValue,
  sessionWorldFromCounts,
} from '../lib/hub/session-world.js'

const counts = (pairs) => new Map(pairs)

test('整理清减第十七批：多数值、渠道优先／场次兜底／冲突取严的纯规则', () => {
  assert.equal(audienceChannelWorld, channelWorld, '公开渠道世界函数就是纯模块这一份')
  assert.equal(audienceParseChannel, parseChannel, '公开解析函数就是纯模块这一份')
  assert.equal(majorityValue(), '')
  assert.equal(majorityValue(counts([])), '')
  assert.equal(majorityValue(counts([['private', 2], ['group', 3]])), 'group')
  assert.equal(majorityValue(counts([['bb', 2], ['aa', 2], ['cc', 1]])), 'aa', '并列取字典序小者，不看插入顺序')
  assert.equal(majorityValue(counts([['cc', 2], ['aa', 2]])), 'aa')
  assert.equal(majorityValue(counts([['\u{1F600}', 1], ['\uE000', 1]])), '\uE000', '并列按 UTF-8 字节序，与原 SQLite BINARY 一致')

  assert.deepEqual(
    sessionWorldFromCounts(counts([['qq-private:2', 2], ['qq-group:1', 1]]), counts([['private', 2]])),
    { world: 'private', channel: 'qq-private:2', scene: 'private', source: 'channel' },
  )
  assert.deepEqual(
    sessionWorldFromCounts(counts([['qq-group:1', 2], ['qq-private:2', 1]]), counts([['private', 3]])),
    { world: 'group', channel: 'qq-group:1', scene: 'private', source: 'channel' },
    '渠道为群时不被少数场次放松，也不记冲突来源',
  )
  assert.deepEqual(
    sessionWorldFromCounts(counts([['qq-private:2', 2], ['qq-group:1', 1]]), counts([['group', 3]])),
    { world: 'group', channel: 'qq-private:2', scene: 'group', source: 'channel+scene' },
    '私聊渠道遇群场次只向严取群',
  )
  assert.deepEqual(
    sessionWorldFromCounts(counts([['qqb-g-42', 2]]), counts([['private', 3]])),
    { world: 'group', channel: 'qq-group:42', scene: 'private', source: 'channel' },
  )
  assert.deepEqual(
    sessionWorldFromCounts(counts([['weird-channel', 2], ['qq-group:1', 1]]), counts([['group', 1]])),
    { world: 'group', channel: '', scene: 'group', source: 'scene' },
    '渠道多数值认不出就退场次，不改挑第二名渠道',
  )
  assert.deepEqual(
    sessionWorldFromCounts(counts([['qq-private:7', 2]]), counts([['odd', 2], ['group', 1]])),
    { world: 'private', channel: 'qq-private:7', scene: '', source: 'channel' },
  )
  assert.deepEqual(
    sessionWorldFromCounts(counts([['qq-private:9', 2], ['qq-group:9', 2]]), counts([['private', 1]])),
    { world: 'group', channel: 'qq-group:9', scene: 'private', source: 'channel' },
    '原始渠道并列也取字典序小者，归一并判世界',
  )
  assert.deepEqual(
    sessionWorldFromCounts(counts([['weird', 2]]), counts([])),
    { world: 'unknown', channel: '', scene: '', source: 'none' },
  )
  assert.equal(channelWorld('qqb-p-3'), 'private')
})

test('整理清减第十七批：audience.sessionWorld 与 report.buildRoomLedger 对同一库给相同世界', () => {
  const dir = mkdtempSync(join(tmpdir(), 'xinhai-cleanup17-'))
  const path = join(dir, 'frames.db')
  const h = openDb(path)
  try {
    const cwd = 'C:/Rooms/Probe'
    const addFrame = h.db.prepare(
      'INSERT INTO frames(frameId, sessionId, seq, ts, date, time, cwd, scene, channel, createdAt) VALUES(?,?,?,?,?,?,?,?,?,?)',
    )
    const f = (id, sessionId, scene, channel) => addFrame.run(id, sessionId, 1, 1733452800000, '2026-12-06', '12:00', cwd, scene, channel, 1733452800000)
    f('fA', 'sA', 'private', 'qq-group:100')
    f('fB1', 'sB', 'private', 'qq-private:200')
    f('fB2', 'sB', 'private', 'qq-group:100')
    f('fC1', 'sC', 'group', 'weird-channel')
    f('fC2', 'sC', 'group', 'weird-channel')
    f('fC3', 'sC', null, 'qq-group:100')
    f('fD1', 'sD', 'group', 'qq-private:200')
    f('fD2', 'sD', null, 'qq-private:200')
    f('fD3', 'sD', null, 'qq-group:100')
    f('fE1', 'sE', null, 'weird-channel')
    f('fE2', 'sE', null, 'weird-channel')
    f('fF1', 'sF', 'private', null)
    f('fF2', 'sF', 'private', null)
    f('fF3', 'sF', 'group', null)
    f('fG1', 'sG', 'group', null)
    f('fG2', 'sG', 'private', null)
    const addEntry = h.db.prepare(
      'INSERT INTO entries(entryId, frameId, sessionId, seq, role, sourceKind, text, textNorm, tombstone, textHash, createdAt) VALUES(?,?,?,?,?,?,?,?,?,?,?)',
    )
    const e = (id, frameId, sessionId, seq, tombstone = 0) => addEntry.run(id, frameId, sessionId, seq, 'inbound', 'user', '正文', '正文', tombstone, id, 1733452800000)
    e('eA1', 'fA', 'sA', 1)
    e('eB1', 'fB1', 'sB', 1)
    e('eC1', 'fC1', 'sC', 1)
    e('eD1', 'fD1', 'sD', 1)
    e('eE1', 'fE1', 'sE', 1)
    e('eE2', 'fE1', 'sE', 2)
    e('eE3', 'fE2', 'sE', 3, 1)
    e('eF1', 'fF1', 'sF', 1)
    e('eG1', 'fG1', 'sG', 1)

    const expected = {
      sA: { world: 'group', channel: 'qq-group:100', scene: 'private', source: 'channel' },
      sB: { world: 'group', channel: 'qq-group:100', scene: 'private', source: 'channel' },
      sC: { world: 'group', channel: '', scene: 'group', source: 'scene' },
      sD: { world: 'group', channel: 'qq-private:200', scene: 'group', source: 'channel+scene' },
      sE: { world: 'unknown', channel: '', scene: '', source: 'none' },
      sF: { world: 'private', channel: '', scene: 'private', source: 'scene' },
      sG: { world: 'group', channel: '', scene: 'group', source: 'scene' },
    }
    for (const [sid, want] of Object.entries(expected)) {
      const got = sessionWorld(h.db, sid)
      assert.equal(got.sessionId, sid)
      assert.deepEqual({ world: got.world, channel: got.channel, scene: got.scene, source: got.source }, want, sid)
    }

    const ledger = buildRoomLedger(h.db, { rooms: [{ name: '探针屋', cwd }] })
    assert.equal(ledger.error, '')
    assert.equal(ledger.rooms?.[0]?.unknownWorld, 2, '只把 world=unknown 会话的 2 条活条目算作判不出；墓碑不计')
    assert.equal(ledger.rooms?.[0]?.entries, 8)
  } finally {
    try { h.close() } finally { rmSync(dir, { recursive: true, force: true }) }
  }
})
