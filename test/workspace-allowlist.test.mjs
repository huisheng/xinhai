import '../support/hub-store.mjs'
/**
 * workspace-allowlist.test.mjs —— T-39 检索可见目录白名单回归。
 *
 * 口径：检索白名单与采集 collect.scope 分开；前缀匹配（树下都算）；空数组只看当前目录；
 * 外人侧不享受名单；旧 allWorkspaces 布尔兼容。
 */

import { test, before, after } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { openDb } from '../lib/store/raw/db/db.js'
import { parseSession } from '../lib/store/hinge/process/parse.js'
import { ingestSession } from '../lib/store/hinge/index.js'
import { runAction } from '../lib/hub/actions.js'
import { BudgetTracker } from '../lib/hub/budget.js'
import { DEFAULTS, resolveConfig, roomOfCwd, workspaceAllowlistForCwd } from '../lib/store/config.js'
import { buildCwdClause, normalizeCwdPrefixes } from '../lib/store/hinge/derive/normalize.js'
import { recall } from '../lib/hub/index.js'

let tmp
before(() => {
  tmp = mkdtempSync(join(tmpdir(), 'xinhai-ws-allow-'))
})
after(() => {
  rmSync(tmp, { recursive: true, force: true })
})

const TS = 1733452800000
const line = (obj) => JSON.stringify(obj)

function buildSession(id, userText, cwd) {
  const text = [
    line({ type: 'session', id, createdAt: TS, cwd, agentPreset: 'desktop', data: {} }),
    line({ type: 'turn/start', seq: 1, time: TS, data: { turn: 1 } }),
    line({
      type: 'user/message', seq: 2, time: TS + 1000,
      data: { source: { kind: 'user' }, content: [{ type: 'text', text: userText }] },
    }),
    line({
      type: 'assistant/message', seq: 4, time: TS + 2000,
      data: { turn: 1, message: { content: [{ type: 'text', text: '记下了。' }] } },
    }),
  ].join('\n')
  return parseSession(text, { id })
}

function seed(db) {
  ingestSession(db, buildSession('s-room', '环带结构怎么分层', 'C:/fish/home/room'))
  ingestSession(db, buildSession('s-sub', '陨石坑的形成年代', 'C:/fish/home/sub'))
  ingestSession(db, buildSession('s-sib', '深海鲸鱼洄游路线', 'C:/fish-other/x'))
}

function findSessions(db, args) {
  const budget = new BudgetTracker(DEFAULTS.budget)
  const res = runAction(db, 'find', args, budget)
  return (res.hits ?? []).map((h) => h.sessionId)
}

test('配置解析：白名单逐项规整、去空去重，与采集 scope 分开', () => {
  const cfg = resolveConfig({ xinhai: { workspace: { allowlist: ['C:/fish/home/', ' C:/fish/home ', ''] } } })
  assert.deepEqual(cfg.workspace.allowlist, ['c:/fish/home'])
  assert.deepEqual(cfg.collect.scope, [])
})

test('buildCwdClause：当前目录等值 + 前缀树下 LIKE，平级目录不误纳', () => {
  const { clause, params } = buildCwdClause('C:/fish/home/room', ['C:/fish/home'])
  assert.ok(clause.includes('f.cwd = ?'))
  assert.ok(clause.includes('f.cwd LIKE ?'))
  assert.ok(params.includes('c:/fish/home/room'))
  assert.ok(params.includes('c:/fish/home/%'))
  // 空作用域返回空 clause（离线 / 降级不限目录）
  assert.deepEqual(buildCwdClause('', []), { clause: '', params: [] })
  assert.deepEqual(normalizeCwdPrefixes(['', '  ']), [])
})

test('检索贯通：前缀树下可见，平级 fish-other 排除，当前目录始终可见', () => {
  const { db, close } = openDb(join(tmp, 'a1.db'))
  try {
    seed(db)
    const allow = ['C:/fish/home']
    // 当前目录条目可见
    assert.ok(findSessions(db, { query: '环带', cwd: 'C:/fish/home/room', __workspaceAllowlist: allow }).includes('s-room'))
    // 前缀树下子目录可见
    assert.ok(findSessions(db, { query: '陨石坑', cwd: 'C:/fish/home/room', __workspaceAllowlist: allow }).includes('s-sub'))
    // 平级 fish-other 不在前缀内，排除
    assert.deepEqual(findSessions(db, { query: '鲸鱼', cwd: 'C:/fish/home/room', __workspaceAllowlist: allow }), [])
  } finally {
    close()
  }
})

test('空白名单：只看当前目录，子目录也不放宽', () => {
  const { db, close } = openDb(join(tmp, 'a2.db'))
  try {
    seed(db)
    assert.ok(findSessions(db, { query: '环带', cwd: 'C:/fish/home/room' }).includes('s-room'))
    assert.deepEqual(findSessions(db, { query: '陨石坑', cwd: 'C:/fish/home/room' }), [])
  } finally {
    close()
  }
})

test('旧布尔 allWorkspaces=true：放开全库，不受名单收窄', () => {
  const { db, close } = openDb(join(tmp, 'a3.db'))
  try {
    seed(db)
    const hits = findSessions(db, { query: '鲸鱼', allWorkspaces: true })
    assert.ok(hits.includes('s-sib'))
  } finally {
    close()
  }
})

test('T-158 跨区改配置项：workspace.allWorkspaces 出厂 false，显式 true 才放开，非法值回 false', () => {
  assert.equal(DEFAULTS.workspace.allWorkspaces, false)
  assert.equal(resolveConfig({}).workspace.allWorkspaces, false)
  assert.equal(resolveConfig({ workspace: { allWorkspaces: 'true' } }).workspace.allWorkspaces, true)
  assert.equal(resolveConfig({ xinhai: { workspace: { allWorkspaces: true } } }).workspace.allWorkspaces, true)
  assert.equal(resolveConfig({ workspace: { allWorkspaces: 'abc' } }).workspace.allWorkspaces, false)
})

test('房间按房间收紧：示例房甲只翻示例房甲，隔壁只翻隔壁；全局 allowlist 与 allWorkspaces 都不越屋', () => {
  const rooms = [
    { name: '示例房甲', cwd: 'C:/fish/home' },
    { name: '隔壁', cwd: 'C:/fish-other' },
  ]
  const globalAllow = ['C:/fish/home', 'C:/fish-other']
  assert.deepEqual(workspaceAllowlistForCwd('C:/fish/home/room', rooms, globalAllow), ['c:/fish/home'])
  assert.deepEqual(workspaceAllowlistForCwd('C:/fish-other/x', rooms, globalAllow), ['c:/fish-other'])
  assert.deepEqual(workspaceAllowlistForCwd('C:/elsewhere', rooms, globalAllow), globalAllow, '非房间 cwd 才沿用全局名单')

  const dbPath = join(tmp, 'a4.db')
  const { db, close } = openDb(dbPath)
  try {
    seed(db)
    const cfg = { workspace: { allowlist: globalAllow } }
    const run = (cwd, query, extra = {}) => {
      const room = roomOfCwd(cwd, rooms)
      const audience = { side: 'owner', world: 'private', tier: 'owner', cwd, room }
      return recall({
        source: 'chat', action: 'find', cwd, audience, db, rooms, cfg,
        budget: new BudgetTracker(DEFAULTS.budget), query, ...extra,
      })
    }
    const echoHit = run('C:/fish/home/room', '环带')
    assert.equal(echoHit.ok, true)
    assert.ok((echoHit.hits ?? []).some((h) => h.sessionId === 's-room'), '本房间会话可见')
    assert.ok((run('C:/fish/home/room', '陨石坑').hits ?? []).some((h) => h.sessionId === 's-sub'), '本房间子树可见')
    assert.equal((run('C:/fish/home/room', '鲸鱼').hits ?? []).length, 0, '示例房甲翻不到隔壁')
    assert.equal((run('C:/fish/home/room', '鲸鱼', { allWorkspaces: true }).hits ?? []).length, 0, '房间会话不认 allWorkspaces 跨区')
    assert.ok((run('C:/fish-other/x', '鲸鱼').hits ?? []).some((h) => h.sessionId === 's-sib'), '隔壁只翻自己的')
    assert.equal((run('C:/fish-other/x', '环带').hits ?? []).length, 0, '隔壁翻不到示例房甲')
  } finally {
    close()
  }
})
