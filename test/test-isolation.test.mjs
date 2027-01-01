/**
 * 测试隔离回归：父进程已带 DSH_HOME / DSH_FISH_HOME（DSH 宿主就是如此）时，
 * 测试进程仍必须改用一次性临时目录，不能删写现役 settings.json。
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync, existsSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, relative, isAbsolute } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

const preload = fileURLToPath(new URL('./isolate-dsh-home.mjs', import.meta.url))
const smoke = fileURLToPath(new URL('./smoke.test.mjs', import.meta.url))

function sentinelHome(root) {
  const home = join(root, 'real-dsh')
  const fish = join(root, 'real-fish')
  const state = join(home, 'state', 'dsh-fish-xinhai')
  mkdirSync(state, { recursive: true })
  const files = {
    settings: join(state, 'settings.json'),
    bak: join(state, 'settings.json.bak'),
    migrate: join(state, 'settings.json.patch-migrate.bak'),
  }
  writeFileSync(files.settings, '{"sentinel":"settings"}', 'utf8')
  writeFileSync(files.bak, '{"sentinel":"bak"}', 'utf8')
  writeFileSync(files.migrate, '{"sentinel":"migrate"}', 'utf8')
  return { home, fish, files }
}

function isUnder(child, parent) {
  const rel = relative(parent, child)
  return rel === '' || (!rel.startsWith('..') && !isAbsolute(rel))
}

test('隔离预加载：父环境已有 DSH_HOME / DSH_FISH_HOME 也强制改用临时目录，不碰现役 settings', () => {
  const root = mkdtempSync(join(tmpdir(), 'xinhai-isolation-preload-'))
  try {
    const s = sentinelHome(root)
    const r = spawnSync(process.execPath, ['--import', pathToFileURL(preload).href, '-e', 'console.log(JSON.stringify({ dsh: process.env.DSH_HOME, fish: process.env.DSH_FISH_HOME }))'], {
      encoding: 'utf8',
      env: { ...process.env, DSH_HOME: s.home, DSH_FISH_HOME: s.fish },
    })
    assert.equal(r.status, 0, r.stderr)
    const out = JSON.parse(r.stdout)
    assert.equal(isUnder(out.dsh, s.home), false, `DSH_HOME 不应指向现役：${out.dsh}`)
    assert.equal(isUnder(out.fish, s.fish), false, `DSH_FISH_HOME 不应指向现役：${out.fish}`)
    assert.equal(readFileSync(s.files.settings, 'utf8'), '{"sentinel":"settings"}')
    assert.equal(readFileSync(s.files.bak, 'utf8'), '{"sentinel":"bak"}')
    assert.equal(readFileSync(s.files.migrate, 'utf8'), '{"sentinel":"migrate"}')
  } finally {
    try { rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }); } catch { /* Windows 句柄延迟 */ }
  }
})

test('smoke 裸跑（不经预加载）：父环境 DSH_HOME 指向现役时也不删现役 settings 与备份', () => {
  const root = mkdtempSync(join(tmpdir(), 'xinhai-isolation-smoke-'))
  try {
    const s = sentinelHome(root)
    const env = { ...process.env, DSH_HOME: s.home, DSH_FISH_HOME: s.fish }
    delete env.NODE_TEST_CONTEXT
    const r = spawnSync(process.execPath, ['--test', '--test-reporter=tap', smoke], {
      encoding: 'utf8',
      env,
      timeout: 120000,
    })
    assert.equal(r.status, 0, (r.stderr || '') + (r.stdout || ''))
    assert.match(r.stdout || '', /# tests 20\b/, '裸跑应实际执行全部 smoke 用例')
    for (const [name, content] of [['settings', '{"sentinel":"settings"}'], ['bak', '{"sentinel":"bak"}'], ['migrate', '{"sentinel":"migrate"}']]) {
      assert.equal(existsSync(s.files[name]), true, `现役 ${name} 文件不应被删除`)
      assert.equal(readFileSync(s.files[name], 'utf8'), content, `现役 ${name} 内容不应被改写`)
    }
  } finally {
    try { rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }); } catch { /* Windows 句柄延迟 */ }
  }
})
