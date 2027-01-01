import '../support/hub-store.mjs'
/**
 * t54-path-guard.test.mjs —— T-54 数据根边界守卫：集中纯函数 + 真实文件调用点。
 * 只写临时目录；所有越界 / traversal / junction 逃出必须拒绝，合法路径结果保持。
 */

import { test, before, after } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync, mkdirSync, writeFileSync, existsSync, symlinkSync, readFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import {
  resolveWithinRoot,
  assertWithinRoot,
  isSafeRelativePath,
  isAbsoluteLike,
  isPathInside,
  isWithinRootRealSync,
  PathGuardError,
  PATH_ESCAPE,
} from '../lib/store/path-guard.js'
import { resolvePaths } from '../lib/store/config.js'
import { openDb } from '../lib/store/raw/db/db.js'
import { statePathFor } from '../lib/store/state.js'
import { copyToCold } from '../lib/store/hinge/intake/collect.js'
import { writeThinkingCold } from '../lib/store/hinge/process/thinking.js'
import { readThinkingCold } from '../lib/hub/scan/thinking-cold.js'

const NUL = String.fromCharCode(0)
let tmp
let root
let data
let cold
let outside
before(() => {
  tmp = mkdtempSync(join(tmpdir(), 'xinhai-t54-guard-'))
  root = join(tmp, 'root')
  data = join(root, 'data')
  cold = join(data, 'cold')
  outside = join(tmp, 'outside')
  mkdirSync(cold, { recursive: true })
  mkdirSync(outside, { recursive: true })
})
after(() => {
  rmSync(tmp, { recursive: true, force: true })
})

/** Windows 目录联接：不需要管理员权限；建不成时明确 skip，不假装覆盖。 */
function junction(target, link, t) {
  try {
    symlinkSync(target, link, 'junction')
    return true
  } catch (error) {
    t.skip('无法创建 junction（' + (error?.code ?? error?.message ?? error) + '），跳过符号链接逃出断言')
    return false
  }
}

test('集中纯函数：合法相对落点留在根内，绝对/盘符/UNC/../NUL 等一律拒绝', () => {
  const ok = resolveWithinRoot(root, 'sess-1/reasoning.jsonl')
  assert.equal(ok, resolve(root, 'sess-1/reasoning.jsonl'))
  assert.equal(resolveWithinRoot(root, 'a\\b\\c.bin'), resolve(root, 'a', 'b', 'c.bin'))
  assert.equal(resolveWithinRoot(root, '.', { allowRoot: true }), resolve(root))
  assert.equal(resolveWithinRoot(root, '.'), null, '默认不接受 target==root')
  assert.equal(isPathInside(root, ok), true)
  assert.equal(isPathInside(root, join(tmp, 'root2', 'x')), false)
  const bads = [
    '../outside/x', '..\\outside\\x', 'a/../../outside/x', 'a\\..\\..\\outside\\x',
    '.. /x', '..', 'a/.. /x',
    '/etc/passwd', '\\Windows\\win.ini', '//server/share/x', '\\\\server\\share\\x',
    'C:\\Windows\\win.ini', 'C:/Windows/win.ini', 'c:relative.txt',
    'file.txt:stream', '', '   ', null, undefined, 42, 'a' + NUL + 'b', '../', '..\\',
  ]
  for (const bad of bads) {
    assert.equal(resolveWithinRoot(root, bad), null, '应拒绝 ' + JSON.stringify(bad))
    assert.equal(isSafeRelativePath(bad), false, 'isSafeRelativePath 应拒绝 ' + JSON.stringify(bad))
  }
  for (const abs of ['C:\\x', 'C:/x', 'c:rel', '\\\\srv\\s\\x', '/x', '\\x', 'a' + NUL + 'b']) {
    assert.equal(isAbsoluteLike(abs), true, 'isAbsoluteLike ' + JSON.stringify(abs))
  }
  assert.equal(isAbsoluteLike('sess-1/reasoning.jsonl'), false)
  assert.throws(() => assertWithinRoot(root, '../escape', { label: 'demo' }), (error) => {
    assert.ok(error instanceof PathGuardError)
    assert.equal(error.code, PATH_ESCAPE)
    assert.match(error.message, /demo/)
    return true
  })
})

test('copyToCold：合法 sessionId 结果不变（绝对副本路径），traversal/盘符/UNC 拒绝且不落盘', async () => {
  const src = join(tmp, 'src-session.zstd')
  writeFileSync(src, Buffer.from('frame-bytes'))
  const good = await copyToCold(src, cold, 'sess-ok')
  assert.equal(good.copy, resolve(cold, 'sess-ok', 'session.v4.jsonl.zstd'))
  assert.equal(readFileSync(good.copy, 'utf8'), 'frame-bytes')
  assert.equal(good.size, 11)
  const badIds = [
    '../outside/evil-a', '..\\outside\\evil-b', 'a/../../outside/evil-c',
    join(outside, 'evil-abs'), 'C:\\Windows\\evil', '\\\\server\\share\\evil',
  ]
  for (const sid of badIds) {
    await assert.rejects(() => copyToCold(src, cold, sid), (error) => {
      assert.equal(error.code, PATH_ESCAPE, 'sid=' + JSON.stringify(sid) + ' 应是 PATH_ESCAPE，实际 ' + error.message)
      return true
    })
  }
  for (const sid of ['', '   ']) {
    await assert.rejects(() => copyToCold(src, cold, sid), /冷存目标会话 id 无效/)
  }
  for (const name of ['evil-a', 'evil-b', 'evil-c', 'evil-abs']) {
    assert.equal(existsSync(join(outside, name, 'session.v4.jsonl.zstd')), false)
    assert.equal(existsSync(join(outside, name)), false)
  }
})

test('junction 逃出：copyToCold / writeThinkingCold / readThinkingCold 都按真实路径拦住', async (t) => {
  const link = join(cold, 'link-out')
  if (!junction(outside, link, t)) return
  assert.equal(isWithinRootRealSync(cold, join(link, 'x')), false)
  assert.equal(isWithinRootRealSync(cold, join(cold, 'not-yet', 'x')), true, '尚不存在的根内尾段按最近祖先判定')
  const src = join(tmp, 'src-junction.zstd')
  writeFileSync(src, Buffer.from('junction-src'))
  await assert.rejects(() => copyToCold(src, cold, 'link-out'), (error) => {
    assert.equal(error.code, PATH_ESCAPE)
    return true
  })
  assert.equal(existsSync(join(outside, 'session.v4.jsonl.zstd')), false)

  const parsed = {
    session: { id: 'sess-link' },
    frames: [{ entries: [{ entryId: 'e-link', seq: 1, ts: 1, thinking: { has: true, text: '不能写出去', chars: 5 } }] }],
  }
  await assert.rejects(() => writeThinkingCold(cold, 'link-out', parsed), (error) => {
    assert.equal(error.code, PATH_ESCAPE)
    return true
  })
  assert.equal(existsSync(join(outside, 'reasoning.jsonl')), false)

  // 外层放一份真实文件：词法看似 cold 内，真实路径在 outside，读侧必须回 null。
  writeFileSync(join(outside, 'reasoning.jsonl'), JSON.stringify({ entryId: 'e-link', sessionId: 'link-out', seq: 1, chars: 5, text: '外面的思考' }) + '\n')
  assert.equal(readThinkingCold(cold, 'link-out/reasoning.jsonl', { entryId: 'e-link' }), null)
  assert.equal(readThinkingCold(cold, null, { entryId: 'e-link', sessionId: 'link-out', seq: 1 }), null)
  rmSync(link, { recursive: true, force: true })
})

test('thinking 冷存：合法写入/读取保持原结果；越界 sessionId / 指针拒绝或读 null', async () => {
  const parsed = {
    session: { id: 'sess-think' },
    frames: [{ entries: [{ entryId: 'e-think', seq: 3, ts: 100, thinking: { has: true, text: '先想一层', chars: 4 } }] }],
  }
  const rel = await writeThinkingCold(cold, 'sess-think', parsed)
  assert.equal(rel, 'sess-think/reasoning.jsonl')
  assert.equal(existsSync(join(cold, 'sess-think', 'reasoning.jsonl')), true)
  assert.deepEqual(readThinkingCold(cold, rel, { entryId: 'e-think' }), { text: '先想一层', chars: 4 })
  assert.deepEqual(readThinkingCold(cold, null, { sessionId: 'sess-think', seq: 3 }), { text: '先想一层', chars: 4 })
  assert.equal(await writeThinkingCold(cold, 'sess-think', { session: { id: 'sess-think' }, frames: [] }), null, '无思考条目不写文件')
  for (const sid of ['../outside/evil', '..\\outside\\evil', join(outside, 'abs-evil'), 'C:\\Windows\\evil', '\\\\server\\share\\evil']) {
    await assert.rejects(() => writeThinkingCold(cold, sid, parsed), (error) => {
      assert.equal(error.code, PATH_ESCAPE, 'sid=' + JSON.stringify(sid))
      return true
    })
  }
  assert.equal(existsSync(join(outside, 'evil', 'reasoning.jsonl')), false)
  assert.equal(existsSync(join(outside, 'abs-evil', 'reasoning.jsonl')), false)
  const outsideRef = join(outside, 'evil', 'reasoning.jsonl')
  for (const ref of ['../outside/evil/reasoning.jsonl', '..\\outside\\evil\\reasoning.jsonl', outsideRef, 'C:\\Windows\\evil\\reasoning.jsonl']) {
    assert.equal(readThinkingCold(cold, ref, { entryId: 'e-think', sessionId: 'sess-think', seq: 3 }), null, 'ref=' + ref)
  }
})

test('statePathFor：空 paths 结果不变，带根结果不变，坏根拒绝', () => {
  assert.equal(statePathFor({}), 'seam-state.json')
  assert.equal(statePathFor({ root: data }), join(data, 'seam-state.json'))
  assert.equal(statePathFor({ root: 'relative-root' }), join('relative-root', 'seam-state.json'))
  assert.throws(() => statePathFor({ root: 'bad' + NUL + 'root' }), /状态路径无效或越出数据根/)
})

test('resolvePaths：正常路径结果不变；相对 indexPath 归到数据根内，越界/空/NUL 拒绝', () => {
  const fishRoot = join(tmp, 'fish')
  const dshHome = join(tmp, 'dsh')
  const cfgRoot = join(tmp, 'xinhai')
  const base = resolvePaths({ fishRoot, dshHome, dataDir: cfgRoot })
  assert.equal(base.root, cfgRoot)
  assert.equal(base.db, join(cfgRoot, 'frames.db'))
  assert.equal(base.index, join(cfgRoot, 'index.db'))
  assert.equal(base.cold, join(cfgRoot, 'cold'))
  assert.equal(base.logs, join(cfgRoot, 'logs'))
  assert.equal(base.bridgeHistory, join(dshHome, 'plugins', 'qq-bridge-lite', 'state', 'history'))
  const rel = resolvePaths({ fishRoot, dshHome, dataDir: cfgRoot, indexPath: 'custom/my-index.db' })
  assert.equal(rel.index, resolve(cfgRoot, 'custom', 'my-index.db'))
  // 既有契约（test/index-split.test.mjs）：显式绝对 indexPath 覆盖（即使位于 dataDir 外）原样保留。
  const absIndex = join(tmp, 'other', 'external-index.db')
  assert.equal(resolvePaths({ fishRoot, dshHome, dataDir: cfgRoot, indexPath: absIndex }).index, absIndex)
  for (const bad of ['../escape.db', '..\\escape.db', 'a/../../escape.db']) {
    assert.throws(() => resolvePaths({ fishRoot, dshHome, dataDir: cfgRoot, indexPath: bad }), /indexPath 越出数据根/)
  }
  assert.throws(() => resolvePaths({ fishRoot, dshHome, dataDir: cfgRoot, indexPath: 'bad' + NUL + '.db' }), /indexPath 配置无效/)
  assert.throws(() => resolvePaths({ fishRoot: '   ', dshHome, dataDir: cfgRoot }), /心海数据目录配置无效/)
  assert.throws(() => resolvePaths({ fishRoot, dshHome, dataDir: 'bad' + NUL + 'root' }), /心海数据目录配置无效/)
})

test('openDb：相对 indexPath 越界拒绝且不产生外部索引；合法相对/绝对覆盖仍可用；坏主库路径拒绝', () => {
  const dbDir = join(tmp, 'db-root')
  const dbPath = join(dbDir, 'frames.db')
  const escapeDir = join(tmp, 'escape-dir')
  const escapedIndex = join(escapeDir, 'escape-index.db')
  // 相对 '../escape-dir/escape-index.db' 从 dbDir 解析后应落在 escapeDir，必须拒绝。
  assert.throws(() => openDb(dbPath, { indexPath: '../escape-dir/escape-index.db' }), /索引库路径越出数据根/)
  assert.equal(existsSync(escapedIndex), false)
  assert.throws(() => openDb(dbPath, { indexPath: '..\\escape-dir\\escape-index.db' }), /索引库路径越出数据根/)
  assert.equal(existsSync(escapedIndex), false)
  assert.throws(() => openDb(dbPath, { indexPath: 'bad' + NUL + '.db' }), /索引库路径无效/)
  assert.throws(() => openDb('', {}), /帧库路径无效/)
  assert.throws(() => openDb('bad' + NUL + '.db', {}), /帧库路径无效/)
  assert.throws(() => openDb('   ', {}), /帧库路径无效/)
  const relStore = openDb(dbPath, { indexPath: 'custom/ok-index.db' })
  try {
    assert.equal(relStore.indexPath, resolve(dbDir, 'custom', 'ok-index.db'))
    assert.equal(existsSync(relStore.indexPath), true)
  } finally { relStore.db.close() }
  const absIndex = join(tmp, 'abs-index', 'external.db')
  const absStore = openDb(join(dbDir, 'frames-abs.db'), { indexPath: absIndex })
  try {
    assert.equal(absStore.indexPath, absIndex)
    assert.equal(existsSync(absIndex), true)
  } finally { absStore.db.close() }
})
