/**
 * cli-features.test.mjs —— F4（0.6.1）：--features 档位映射。
 *   - 缺省（未给）→ DEFAULTS.features（出厂默认）；
 *   - 显式 off → FEATURES_ALL_OFF（全关）；
 *   - 显式 on → ALL_FEATURES_ON（27 开 / 4 项收紧与放宽开关保持关，非字面全开）。
 * 另验证 import-all / admin collect 的 CLI 接线（不是只在库里有常量）。
 */

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { zstdCompressSync } from 'node:zlib'
import { DEFAULTS, ALL_FEATURES_ON, FEATURES_ALL_OFF, resolveCliFeatures } from '../lib/store/config.js'

const importScript = fileURLToPath(new URL('../scripts/import-all.mjs', import.meta.url))
const adminScript = fileURLToPath(new URL('../scripts/admin.mjs', import.meta.url))

function sessionText(id) {
  const ts = 1733452800000
  return [
    JSON.stringify({ type: 'session', id, createdAt: ts, cwd: 'C:/work', agentPreset: 'desktop', data: {} }),
    JSON.stringify({ type: 'turn/start', seq: 1, time: ts, data: { turn: 1 } }),
    // 短应答「嗯」：trivialFilterEnabled 开时整条被剔（只剩 assistant 1 条），关时保留（2 条）。
    JSON.stringify({ type: 'user/message', seq: 2, time: ts + 1000, data: { source: { kind: 'user' }, content: [{ type: 'text', text: '嗯' }] } }),
    JSON.stringify({ type: 'assistant/message', seq: 4, time: ts + 2000, data: { turn: 1, message: { content: [{ type: 'text', text: '内环偏冷色，外环偏暖色，中间有尘埃带。' }] } } }),
  ].join('\n')
}

function writeSession(dshHome, id) {
  const dir = join(dshHome, 'sessions', 'ws', id)
  mkdirSync(dir, { recursive: true })
  writeFileSync(join(dir, 'session.v4.jsonl.zstd'), zstdCompressSync(Buffer.from(sessionText(id))))
}

function runCli(script, args, root) {
  return spawnSync(process.execPath, ['--experimental-sqlite', '--no-warnings', script, ...args], {
    encoding: 'utf8',
    env: { ...process.env, DSH_FISH_HOME: join(root, 'iso-fish'), DSH_HOME: join(root, 'iso-home') },
  })
}

function entryCount(stdout) {
  const m = /正文条目 (\d+)/.exec(stdout)
  assert.ok(m, `找不到「正文条目」汇总：\n${stdout}`)
  return Number(m[1])
}

test('F4 档位映射：缺省=DEFAULTS、off=FEATURES_ALL_OFF、on=ALL_FEATURES_ON（4 项收紧/放宽仍关）', () => {
  assert.equal(resolveCliFeatures(undefined), DEFAULTS.features)
  assert.equal(resolveCliFeatures(''), DEFAULTS.features)
  assert.equal(resolveCliFeatures('off'), FEATURES_ALL_OFF)
  assert.equal(resolveCliFeatures('on'), ALL_FEATURES_ON)

  for (const [k, v] of Object.entries(FEATURES_ALL_OFF)) assert.equal(v, false, `off 应全关：${k}`)
  for (const k of ['dropCoveredSingleEnabled', 'tagStopwordFloorEnabled', 'tagMultiCharOnlyEnabled', 'audienceNoCtxOwnerEnabled']) {
    assert.equal(ALL_FEATURES_ON[k], false, `ALL_FEATURES_ON 应保持 ${k} 关`)
  }
  assert.equal(DEFAULTS.features.dropCoveredSingleEnabled, true, 'DEFAULTS 与 ALL_FEATURES_ON 在 dropCoveredSingle 上应不同')
  assert.equal(DEFAULTS.features.audienceNoCtxOwnerEnabled, false)
  // 三者不是同一个对象，避免脚本把缺省落进 off 还看不出来。
  assert.notEqual(resolveCliFeatures(undefined), FEATURES_ALL_OFF)
  assert.notEqual(resolveCliFeatures('on'), DEFAULTS.features)
})

test('F4 import-all CLI：无 --features 走 DEFAULTS（短应答被剔），--features off 走全关（短应答保留）', () => {
  const root = mkdtempSync(join(tmpdir(), 'xinhai-f4-cli-'))
  try {
    const dshHome = join(root, 'dsh')
    writeSession(dshHome, 'session-f4')
    mkdirSync(join(root, 'fish'), { recursive: true })
    const base = ['--fish-root', join(root, 'fish'), '--dsh-home', dshHome, '--scope', 'C:/work']
    const dflt = runCli(importScript, [...base, '--data-dir', join(root, 'data-default')], root)
    assert.equal(dflt.status, 0, dflt.stderr || dflt.stdout)
    assert.equal(entryCount(dflt.stdout), 1, `缺省档应过滤「嗯」：\n${dflt.stdout}`)

    const off = runCli(importScript, [...base, '--data-dir', join(root, 'data-off'), '--features', 'off'], root)
    assert.equal(off.status, 0, off.stderr || off.stdout)
    assert.equal(entryCount(off.stdout), 2, `off 档应全关、保留「嗯」：\n${off.stdout}`)

    const on = runCli(importScript, [...base, '--data-dir', join(root, 'data-on'), '--features', 'on'], root)
    assert.equal(on.status, 0, on.stderr || on.stdout)
    assert.equal(entryCount(on.stdout), 1, `on 档（trivial 仍开）应过滤「嗯」：\n${on.stdout}`)
  } finally {
    rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 })
  }
})

test('F4 admin collect 转发 --features off / --scope（parseArgv 之前漏了这两个分支）', () => {
  const root = mkdtempSync(join(tmpdir(), 'xinhai-f4-admin-'))
  try {
    const dshHome = join(root, 'dsh')
    writeSession(dshHome, 'session-f4-admin')
    mkdirSync(join(root, 'fish'), { recursive: true })
    const r = runCli(
      adminScript,
      ['collect', '--fish-root', join(root, 'fish'), '--dsh-home', dshHome, '--data-dir', join(root, 'data-admin'), '--scope', 'C:/work', '--features', 'off'],
      root,
    )
    assert.equal(r.status, 0, r.stderr || r.stdout)
    assert.match(r.stdout, /枚举 1 份 · 待采 1 · 本次导入 1/, r.stdout)
    assert.equal(entryCount(r.stdout), 2, `admin collect --features off 应保留「嗯」：\n${r.stdout}`)
  } finally {
    rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 })
  }
})
