/**
 * rebuild-index 的 settings 口径：重建时必须按本机 settings.json 的特征开关与自定义停用词，
 * 与平时增量索引一致；settings 文件不存在走默认，存在但坏掉时在打开目标库之前 fail-closed。
 */

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { openDb } from '../lib/store/raw/db/db.js'
import { parseSession } from '../lib/store/hinge/process/parse.js'
import { ingestSession } from '../lib/store/hinge/index.js'
import { pkg, settingsPathFor } from '../lib/store/settings-read.js'

const rebuildScript = fileURLToPath(new URL('../scripts/rebuild-index.mjs', import.meta.url))

function sessionText(id) {
  const ts = 1733452800000
  return [
    JSON.stringify({ type: 'session', id, createdAt: ts, cwd: 'C:/work', agentPreset: 'desktop', data: {} }),
    JSON.stringify({ type: 'turn/start', seq: 1, time: ts, data: { turn: 1 } }),
    JSON.stringify({ type: 'user/message', seq: 2, time: ts + 1000, data: { source: { kind: 'user' }, content: [{ type: 'text', text: '请@小明 看《星图手记》 喔' }] } }),
    JSON.stringify({ type: 'assistant/message', seq: 4, time: ts + 2000, data: { turn: 1, message: { content: [{ type: 'text', text: '《星图手记》放在桌上。' }] } } }),
  ].join('\n')
}

function setup() {
  const root = mkdtempSync(join(tmpdir(), 'xinhai-rebuild-settings-'))
  const fishRoot = join(root, 'fish')
  const dshHome = join(root, 'dsh')
  const dataDir = join(fishRoot, 'xinhai')
  const dbPath = join(dataDir, 'frames.db')
  const indexPath = join(dataDir, 'index.db')
  mkdirSync(dataDir, { recursive: true })
  const store = openDb(dbPath)
  try {
    const res = ingestSession(store.db, parseSession(sessionText('session-rebuild-settings'), { id: 'session-rebuild-settings' }))
    assert.equal(res.indexed, true)
  } finally {
    store.close()
  }
  return { root, fishRoot, dshHome, dbPath, indexPath, env: { ...process.env, DSH_FISH_HOME: fishRoot, DSH_HOME: dshHome } }
}

function runRebuild(ctx) {
  return spawnSync(
    process.execPath,
    ['--experimental-sqlite', '--no-warnings', rebuildScript, '--db', ctx.dbPath, '--index', ctx.indexPath],
    { encoding: 'utf8', env: ctx.env },
  )
}

function counts(dbPath) {
  const store = openDb(dbPath)
  try {
    return {
      customStop: Number(store.db.prepare(`SELECT COUNT(*) c FROM ix.terms WHERE term = '喔'`).get().c),
      entities: Number(store.db.prepare('SELECT COUNT(*) c FROM ix.entities').get().c),
    }
  } finally {
    store.close()
  }
}

test('rebuild-index：settings 缺失按默认，存在时传入特征开关与自定义停用词', () => {
  const ctx = setup()
  try {
    const defaults = runRebuild(ctx)
    assert.equal(defaults.status, 0, defaults.stderr || defaults.stdout)
    const before = counts(ctx.dbPath)
    assert.ok(before.customStop > 0, '默认规则下自定义停用字应进入倒排')
    assert.ok(before.entities > 0, '默认规则下应抽出实体')

    const settingsFile = settingsPathFor(ctx.dshHome)
    mkdirSync(join(ctx.dshHome, 'state', pkg), { recursive: true })
    writeFileSync(settingsFile, JSON.stringify({ custom: { stopSingle: ['喔'] }, features: { entitiesEnabled: false } }))

    const configured = runRebuild(ctx)
    assert.equal(configured.status, 0, configured.stderr || configured.stdout)
    const after = counts(ctx.dbPath)
    assert.equal(after.customStop, 0, 'settings 的自定义停用字应生效')
    assert.equal(after.entities, 0, 'settings 的 entitiesEnabled=false 应生效')
  } finally {
    rmSync(ctx.root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 })
  }
})

test('rebuild-index：settings 坏 JSON / 非对象时 fail-closed，打开目标库前停止', () => {
  const ctx = setup()
  try {
    for (const suffix of ['', '-wal', '-shm']) rmSync(ctx.indexPath + suffix, { force: true, maxRetries: 5, retryDelay: 50 })
    const settingsFile = settingsPathFor(ctx.dshHome)
    mkdirSync(join(ctx.dshHome, 'state', pkg), { recursive: true })
    for (const bad of ['{bad', '[]', 'null']) {
      writeFileSync(settingsFile, bad)
      const r = runRebuild(ctx)
      assert.equal(r.status, 1, `${bad} 应退出 1：${r.stderr || r.stdout}`)
      assert.match(r.stderr, /settings\.json/)
      assert.match(r.stderr, /未打开目标库|停止索引重建/)
      assert.equal(existsSync(ctx.indexPath), false, `${bad} 时不应打开目标库重建索引`)
    }
  } finally {
    rmSync(ctx.root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 })
  }
})
