import '../support/hub-store.mjs'
/** 第五轮 R4-01/02/04/05/06/25 回归：真 schema rowid 索引清除、清除账查询闸门、重复账本锁内清除、留档锁/清理次序。 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, existsSync, rmSync, readdirSync, utimesSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, dirname } from 'node:path'
import { pathToFileURL } from 'node:url'
import { spawnSync, spawn } from 'node:child_process'

import { openDb } from '../lib/store/raw/db/db.js'
import { parseSession } from '../lib/store/hinge/process/parse.js'
import { ingestSession } from '../lib/store/hinge/index.js'
import { search } from '../lib/hub/scan/exact.js'
import * as erasure from '../lib/governance/erasure-ledger.js'
import * as rawArchive from '../lib/store/raw-archive.js'
const {
  eraseEntry, defaultErasureRoot, isSessionErasureBlocked,
  acquireErasureLock, releaseErasureLock,
} = erasure
const {
  captureRawSource, listRawVersions, pruneRawArchive, backupRawArchive, rawArchivePaths,
} = rawArchive
import { validateDuplicateLedger } from '../lib/governance/duplicate-actions.js'

const TS = 1733452800000

function withTmp(prefix, fn) {
  const tmp = mkdtempSync(join(tmpdir(), prefix))
  try { return fn(tmp) } finally { try { rmSync(tmp, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }) } catch {} }
}
function deadPid() {
  for (let i = 0; i < 5; i++) {
    const r = spawnSync(process.execPath, ['-e', 'process.stdout.write(String(process.pid))'], { encoding: 'utf8' })
    const pid = Number(String(r.stdout || '').trim())
    if (!Number.isInteger(pid) || pid <= 0) continue
    try { process.kill(pid, 0) } catch (e) { if (e && e.code === 'ESRCH') return pid }
  }
  throw new Error('拿不到一个已退出的 pid')
}
function makeSmallEntryDb(dataRoot, entryId = 's1:1', sessionId = 's1') {
  mkdirSync(dataRoot, { recursive: true })
  const store = openDb(join(dataRoot, 'frames.db'))
  try {
    store.db.prepare('INSERT INTO entries (entryId,frameId,sessionId,seq,role,text,textNorm,textHash,tombstone,ts,createdAt) VALUES (?,?,?,?,?,?,?,?,?,?,?)')
      .run(entryId, 'f1', sessionId, 1, 'user', 'target body', 'target body', 'h-' + entryId, 0, TS, TS)
  } finally { store.close() }
}

test('R4-01：真 schema 下按 entries.rowid 清 terms/trigrams，清后检索无命中；旧 TEXT 查法在真表上永远命中不了', () => {
  withTmp('xh-r5-rowid-', (tmp) => {
    const dataRoot = join(tmp, 'xinhai'); mkdirSync(dataRoot, { recursive: true })
    const store = openDb(join(dataRoot, 'frames.db'))
    const lines = [
      { type: 'session', id: 's1', createdAt: TS, cwd: 'C:/x', agentPreset: 'desktop', data: {} },
      { type: 'turn/start', seq: 1, time: TS, data: { turn: 1 } },
      { type: 'user/message', seq: 2, time: TS + 1000, data: { source: { kind: 'user' }, content: [{ type: 'text', text: '星图环带 秘密靶子正文' }] } },
      { type: 'assistant/message', seq: 3, time: TS + 2000, data: { turn: 1, message: { content: [{ type: 'text', text: '好的，环带分内外两层。' }] } } },
    ].map((o) => JSON.stringify(o)).join('\n')
    ingestSession(store.db, parseSession(lines, { id: 's1' }))
    const target = store.db.prepare("SELECT rowid AS rid, entryId FROM entries WHERE text LIKE '%秘密靶子%'").get()
    const other = store.db.prepare('SELECT rowid AS rid, entryId FROM entries WHERE rowid <> ? LIMIT 1').get(target.rid)
    assert.ok(target && other, 'ingestSession 建出两条真条目')
    const entryCol = store.db.prepare('PRAGMA ix.table_info(terms)').all().find((c) => c.name === 'entry')
    assert.match(String(entryCol?.type || ''), /INT/i, 'schema.js 的 terms.entry 是 INTEGER rowid')
    // 其他写入口也带文本 entryId：必须仍然按文本清。
    store.db.prepare('INSERT INTO ix.entities(name,normalized,kind,entryId,frameId) VALUES (?,?,?,?,?)').run('星图', '星图', 'topic', target.entryId, null)
    store.db.prepare('INSERT INTO ix.entities(name,normalized,kind,entryId,frameId) VALUES (?,?,?,?,?)').run('环带', '环带', 'topic', other.entryId, null)
    store.db.prepare('INSERT INTO ix.block_notes(entryId,blockId,blockTopic) VALUES (?,?,?)').run(target.entryId, 'b1', 'secret-topic')
    store.db.prepare('INSERT INTO ix.block_notes(entryId,blockId,blockTopic) VALUES (?,?,?)').run(other.entryId, 'b2', 'keep-topic')
    const cnt = (sql, ...args) => Number(store.db.prepare(sql).get(...args).n)
    const before = { terms: cnt('SELECT COUNT(*) n FROM terms WHERE entry = ?', target.rid), trigrams: cnt('SELECT COUNT(*) n FROM trigrams WHERE entry = ?', target.rid) }
    assert.ok(before.terms > 0 && before.trigrams > 0, '目标 rowid 的词项/三元组已建好')
    assert.equal(cnt('SELECT COUNT(*) n FROM terms WHERE entry = ?', String(target.entryId)), 0, '旧 TEXT 假表查法在真 INTEGER 表上查不到任何行')
    const hitBefore = search(store.db, '星图环带', { limit: 10 })
    assert.ok(hitBefore.hits.some((h) => h.entryId === target.entryId), '清除前能检索到目标')
    store.close()

    const out = eraseEntry({ dataRoot, entryId: target.entryId, confirm: true, invalidateRaw: rawArchive.invalidateRawForSession })
    assert.equal(out.ok, true, JSON.stringify(out)); assert.equal(out.status, 'erased')
    assert.equal(out.steps.entryRowId, Number(target.rid), '步骤记录来自 frames.db entries.rowid')
    assert.ok(out.steps.indexRows >= before.terms + before.trigrams)
    assert.equal(existsSync(join(defaultErasureRoot(dataRoot), 'erasure-actions.json.lock')), false, '清除账锁已按 token 释放')

    const post = openDb(join(dataRoot, 'frames.db'))
    try {
      assert.equal(Number(post.db.prepare('SELECT COUNT(*) n FROM terms WHERE entry = ?').get(target.rid).n), 0, 'terms 中目标 rowid 被清')
      assert.equal(Number(post.db.prepare('SELECT COUNT(*) n FROM trigrams WHERE entry = ?').get(target.rid).n), 0, 'trigrams 中目标 rowid 被清')
      assert.ok(Number(post.db.prepare('SELECT COUNT(*) n FROM terms WHERE entry = ?').get(other.rid).n) > 0, '他条 rowid 的词项保留')
      assert.ok(Number(post.db.prepare('SELECT COUNT(*) n FROM trigrams WHERE entry = ?').get(other.rid).n) > 0, '他条 rowid 的三元组保留')
      assert.equal(Number(post.db.prepare('SELECT COUNT(*) n FROM ix.entities WHERE entryId = ?').get(target.entryId).n), 0, 'entities 文本 entryId 被清')
      assert.ok(Number(post.db.prepare('SELECT COUNT(*) n FROM ix.entities WHERE entryId = ?').get(other.entryId).n) > 0, '其他 entities 保留')
      assert.equal(Number(post.db.prepare('SELECT COUNT(*) n FROM ix.block_notes WHERE entryId = ?').get(target.entryId).n), 0, 'block_notes 文本 entryId 被清')
      assert.ok(Number(post.db.prepare('SELECT COUNT(*) n FROM ix.block_notes WHERE entryId = ?').get(other.entryId).n) > 0)
      const tomb = post.db.prepare('SELECT text, tombstone FROM entries WHERE entryId = ?').get(target.entryId)
      assert.equal(tomb.text, null); assert.equal(Number(tomb.tombstone), 1)
      const after = search(post.db, '星图环带', { limit: 10 })
      assert.equal(after.hits.some((h) => h.entryId === target.entryId), false, '清除后搜不到目标')
      assert.ok(after.hits.every((h) => h.entryId === other.entryId), '只剩另一条不相关词面命中')
      const after2 = search(post.db, '秘密靶子', { limit: 10 })
      assert.equal(after2.total, 0); assert.equal(after2.hits.length, 0, '清除后原句检索也无命中')
    } finally { post.close() }
    assert.equal(isSessionErasureBlocked(dataRoot, 's1'), true, '清除后同会话被统一闸门拦住')
  })
})

test('R4-02：isSessionErasureBlocked 按 sessionId 读清除账；缺账 false、他会话不误伤、坏账 fail closed、erasureRoot 可显式指定且不靠 cwd', () => {
  withTmp('xh-r5-gate-', (tmp) => {
    const dataRoot = join(tmp, 'xinhai'); mkdirSync(dataRoot, { recursive: true })
    const er = defaultErasureRoot(dataRoot)
    const file = join(er, 'erasure-actions.json')
    const put = (doc) => { mkdirSync(er, { recursive: true }); writeFileSync(file, typeof doc === 'string' ? doc : JSON.stringify(doc)) }
    assert.equal(isSessionErasureBlocked(dataRoot, 'sess-a'), false, '账本缺 false')
    put({ v: 1, actions: [] }); assert.equal(isSessionErasureBlocked(dataRoot, 'sess-a'), false, '空账本 false')
    put({ v: 1, actions: [{ id: 'E-1', status: 'erasing', sessionId: 'sess-a' }] })
    assert.equal(isSessionErasureBlocked(dataRoot, 'sess-a'), true, 'erasing 也拦')
    assert.equal(isSessionErasureBlocked(dataRoot, 'sess-b'), false, '他会话不误伤')
    put({ v: 1, actions: [{ id: 'E-1', status: 'erased', sessionId: 'sess-a' }] })
    assert.equal(isSessionErasureBlocked(dataRoot, 'sess-a'), true, 'erased 拦')
    const custom = join(tmp, 'custom-erasure'); mkdirSync(custom, { recursive: true })
    writeFileSync(join(custom, 'erasure-actions.json'), JSON.stringify({ v: 1, actions: [{ id: 'E-2', status: 'erased', sessionId: 'sess-b' }] }))
    assert.equal(isSessionErasureBlocked(dataRoot, 'sess-b', { erasureRoot: custom }), true, 'options.erasureRoot 生效')
    assert.equal(isSessionErasureBlocked(dataRoot, 'sess-b'), false, '显式根不会污染默认根')
    const oldCwd = process.cwd()
    try { process.chdir(tmp); assert.equal(isSessionErasureBlocked(dataRoot, 'sess-a'), true, '不靠 cwd') } finally { process.chdir(oldCwd) }
    put('{bad json'); assert.equal(isSessionErasureBlocked(dataRoot, 'sess-a'), true, '坏 JSON fail closed')
    put({ v: 2, actions: [] }); assert.equal(isSessionErasureBlocked(dataRoot, 'sess-a'), true, '版本异常 fail closed')
    put({ v: 1, actions: [{ id: 'E-1', status: 'unknown', sessionId: 'sess-a' }] }); assert.equal(isSessionErasureBlocked(dataRoot, 'sess-a'), true, '未知状态 fail closed')
    put({ v: 1, actions: [{ id: 'E-1', status: 'erased' }] }); assert.equal(isSessionErasureBlocked(dataRoot, 'sess-a'), true, '缺 sessionId 形状异常 fail closed')
    put({ v: 1, actions: [{ id: 'E-1', status: 'erased', sessionId: 'sess-a' }] })
    rmSync(file); mkdirSync(file) // 读不了的“账本”（目录）也必须 fail closed
    assert.equal(isSessionErasureBlocked(dataRoot, 'sess-a'), true, '读账失败 fail closed')
  })
})

test('R4-04：清除在清除账锁内调用重复账本 mutator；与持锁写入并发时等锁并保留对方新增，且不复活被清除条目', async () => {
  const tmp = mkdtempSync(join(tmpdir(), 'xh-r5-dup-'))
  try {
    const dataRoot = join(tmp, 'xinhai'); mkdirSync(dataRoot, { recursive: true })
    makeSmallEntryDb(dataRoot, 's1:1', 's1')
    const dbAbs = join(dataRoot, 'frames.db'); const at = '2026-12-27T00:00:00.000Z'
    const pending = { planId: 'P-AAAA1111', entryIds: ['s1:1', 's2:1'], size: 2, sessionCount: 2, by: 'textHash', createdAt: at, dbPath: dbAbs, candidateId: 'D0001' }
    const action = { actionId: 'A-AAAA1111', planId: 'P-AAAA9999', entryIds: ['s1:1', 's1:2'], size: 2, sessionCount: 2, by: 'textHash', createdAt: at, actor: 'owner', kind: 'fold-exact-duplicates', scope: ['list', 'find'], dbPath: dbAbs, status: 'active', events: [{ type: 'confirmed', at, actor: 'owner' }] }
    const ledgerFile = join(dataRoot, 'duplicate-actions.json')
    writeFileSync(ledgerFile, JSON.stringify({ version: 1, updatedAt: at, pending: [pending], actions: [action] }, null, 2))
    assert.equal(validateDuplicateLedger(JSON.parse(readFileSync(ledgerFile, 'utf8'))).ok, true)

    const dupUrl = pathToFileURL(join(import.meta.dirname, '..', 'lib', 'governance', 'duplicate-actions.js')).href
    const childPending = { planId: 'P-CCCC3333', entryIds: ['s2:1', 's2:8'], size: 2, sessionCount: 2, by: 'textHash', createdAt: at, dbPath: dbAbs, candidateId: 'D0003' }
    const childCode = [
      "import { writeSync } from 'node:fs'",
      "import { mutateDuplicateLedger } from " + JSON.stringify(dupUrl),
      "const ledger = process.argv[2]",
      "const pending = " + JSON.stringify(childPending),
      "mutateDuplicateLedger(ledger, (doc) => {",
      "  writeSync(1, 'LOCKED\\n')",
      "  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 800)",
      "  doc.pending.push(pending)",
      "  return { changed: true }",
      "}, { lockTimeoutMs: 5000 })",
      "writeSync(1, 'DONE\\n')",
    ].join('\n')
    const childFile = join(tmp, 'dup-child.mjs'); writeFileSync(childFile, childCode)
    const child = spawn(process.execPath, [childFile, ledgerFile], { cwd: join(import.meta.dirname, '..'), stdio: ['ignore', 'pipe', 'pipe'] })
    let cOut = '', cErr = ''
    const exitPromise = new Promise((resolve) => child.once('close', (code) => resolve(code)))
    const locked = new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('child 未在期限内拿到重复账本锁: ' + cErr)), 15000)
      child.stdout.on('data', (d) => { cOut += String(d); if (cOut.includes('LOCKED')) { clearTimeout(timer); resolve(null) } })
      child.stderr.on('data', (d) => { cErr += String(d) })
      child.once('exit', (code) => { if (!cOut.includes('LOCKED')) { clearTimeout(timer); reject(new Error('child 提前退出 ' + code + ': ' + cErr)) } })
    })
    await locked
    // child 此刻已拿住 duplicate-actions.json.lock 并在 mutator 里等 800ms（draft 是改前账本，含目标）
    const out = eraseEntry({ dataRoot, entryId: 's1:1', confirm: true, invalidateRaw: rawArchive.invalidateRawForSession })
    const code = await exitPromise
    assert.equal(code, 0, cErr); assert.match(cOut, /DONE/)
    assert.equal(out.ok, true, JSON.stringify(out))
    assert.equal(out.steps.duplicateRulesCleared, true)
    assert.equal(out.steps.duplicateRulesRemoved, 2)
    const finalDoc = JSON.parse(readFileSync(ledgerFile, 'utf8'))
    assert.equal(validateDuplicateLedger(finalDoc).ok, true, JSON.stringify(validateDuplicateLedger(finalDoc)))
    assert.deepEqual(finalDoc.actions.map((a) => a.actionId), [], '涉及目标的动作已清')
    assert.deepEqual(finalDoc.pending.map((p) => p.planId), ['P-CCCC3333'], '并发方新增 pending 保留，目标 pending 清掉')
    assert.equal(finalDoc.pending.some((p) => p.entryIds.includes('s1:1')), false)
    assert.equal(finalDoc.actions.some((a) => a.entryIds.includes('s1:1')), false)
    const bdir = ledgerFile + '.backups'
    if (existsSync(bdir)) for (const f of readdirSync(bdir)) {
      if (!f.endsWith('.json')) continue
      assert.equal(readFileSync(join(bdir, f), 'utf8').includes('s1:1'), false, '旧备份里涉及目标的也被选择性清掉: ' + f)
    }
  } finally { try { rmSync(tmp, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }) } catch {} }
})

test('R4-05：原始留档锁只回收 pid 已确认退出的陈锁（JSON/旧纯 pid 皆可），活锁再旧也不抢', () => {
  withTmp('xh-r5-rawl-', (tmp) => {
    const root = join(tmp, 'xinhai'); mkdirSync(root, { recursive: true })
    const paths = rawArchivePaths(root)
    const src1 = join(tmp, 'a.bin'); writeFileSync(src1, 'RAW-A')
    const a = captureRawSource({ root, sourcePath: src1, sessionId: 's1' }); assert.equal(a.ok, true)
    const src2 = join(tmp, 'b.bin'); writeFileSync(src2, 'RAW-B')

    const dead = deadPid()
    writeFileSync(paths.lock, JSON.stringify({ v: 1, pid: dead, token: 'stale-token', startedAt: '2000-01-01T00:00:00.000Z' }))
    const b = captureRawSource({ root, sourcePath: src2, sessionId: 's2' })
    assert.equal(b.ok, true, '死 pid 的 JSON 锁被回收后可采集')
    assert.equal(existsSync(paths.lock), false, '采集结束锁释放')

    const src3 = join(tmp, 'c.bin'); writeFileSync(src3, 'RAW-C')
    writeFileSync(paths.lock, String(dead))
    const c = captureRawSource({ root, sourcePath: src3, sessionId: 's3' })
    assert.equal(c.ok, true, '旧格式纯 pid 死锁也被回收')
    assert.equal(existsSync(paths.lock), false)

    const src4 = join(tmp, 'd.bin'); writeFileSync(src4, 'RAW-D')
    const liveRaw = JSON.stringify({ v: 1, pid: process.pid, token: 'live-other-owner', startedAt: '2000-01-01T00:00:00.000Z' })
    writeFileSync(paths.lock, liveRaw); utimesSync(paths.lock, new Date(0), new Date(0))
    assert.throws(() => captureRawSource({ root, sourcePath: src4, sessionId: 's4', lockTimeoutMs: 200 }), /原始留档正被另一个进程写入/, '活 pid 锁不得抢')
    assert.equal(readFileSync(paths.lock, 'utf8'), liveRaw, '活锁字节未动，token 仍是别人的')
    writeFileSync(paths.lock, String(process.pid)); utimesSync(paths.lock, new Date(0), new Date(0))
    assert.throws(() => captureRawSource({ root, sourcePath: src4, sessionId: 's4', lockTimeoutMs: 200 }), /原始留档正被另一个进程写入/, '旧格式活 pid 锁也不抢')
    assert.equal(readFileSync(paths.lock, 'utf8'), String(process.pid))

    rmSync(paths.lock, { force: true })
    const d = captureRawSource({ root, sourcePath: src4, sessionId: 's4' })
    assert.equal(d.ok, true, '人工释放活锁后正常采集')
    assert.equal(listRawVersions({ root, retainDays: 0 }).versions.length, 4)
  })
})

test('R4-06：prune 先持久写 prune 意图再删 blob；两步之间崩溃后 list/verify/backup 仍健康，下次 prune 对账清孤儿', () => {
  withTmp('xh-r5-prune-', (tmp) => {
    const root = join(tmp, 'xinhai'); mkdirSync(root, { recursive: true })
    const old = new Date('2024-01-01T00:00:00.000Z'); const future = new Date('2027-01-02T00:00:00.000Z')
    const s1 = join(tmp, 'one.bin'), s2 = join(tmp, 'two.bin'); writeFileSync(s1, 'EXPIRED-ONE'); writeFileSync(s2, 'EXPIRED-TWO')
    const c1 = captureRawSource({ root, sourcePath: s1, sessionId: 's1', now: old })
    const c2 = captureRawSource({ root, sourcePath: s2, sessionId: 's2', now: old })
    assert.equal(c1.ok, true); assert.equal(c2.ok, true)
    assert.equal(listRawVersions({ root, now: future, retainDays: 365 }).versions.length, 2)

    let seen = null
    assert.throws(() => pruneRawArchive({ root, now: future, retainDays: 365, confirm: true, hooks: { afterPruneIntent: (info) => { seen = info; assert.equal(existsSync(info.blob), true); throw new Error('simulated crash between intent and unlink') } } }), /simulated crash/)
    assert.ok(seen && seen.sha256)
    const orphanBlob = join(rawArchivePaths(root).blobs, seen.sha256.slice(0, 2), seen.sha256 + '.zst')
    assert.equal(existsSync(orphanBlob), true, '崩溃点在落盘意图之后、删 blob 之前：blob 仍在')

    const after = listRawVersions({ root, now: future, retainDays: 365 })
    assert.equal(after.ok, true); assert.equal(after.warnings.length, 0)
    assert.equal(after.versions.length, 1, '已写 prune 意图的版本从 list 消失')
    assert.equal(after.versions.every((v) => v.intact), true)
    assert.equal(after.invalidated.includes(seen.sha256), true)
    const secondBlob = join(rawArchivePaths(root).blobs, after.versions[0].sha256.slice(0, 2), after.versions[0].sha256 + '.zst')
    assert.equal(existsSync(secondBlob), true)

    const ver = spawnSync(process.execPath, [join(import.meta.dirname, '..', 'scripts', 'raw-archive.mjs'), 'verify', '--root', root, '--retain-days', '365'], { cwd: join(import.meta.dirname, '..'), encoding: 'utf8' })
    assert.equal(ver.status, 0, ver.stderr + ver.stdout)
    const keyFile = join(tmp, 'key.txt'); writeFileSync(keyFile, '11'.repeat(32))
    const bk = backupRawArchive({ root, outDir: join(tmp, 'out'), keyFile, now: future })
    assert.equal(bk.ok, true, bk.error); assert.equal(bk.count, 1, '崩溃后 backup 仍只备有效版本且成功')

    const rec = pruneRawArchive({ root, now: future, retainDays: 365, confirm: true })
    assert.equal(rec.ok, true); assert.equal(rec.reconciledBlobs, 1, '对账清掉上次残留孤儿 blob')
    assert.equal(rec.deleted, 1); assert.equal(rec.blobsDeleted, 1)
    assert.equal(existsSync(orphanBlob), false, '孤儿 blob 已由对账删除')
    assert.equal(listRawVersions({ root, now: future, retainDays: 365 }).versions.length, 0)
    assert.equal(existsSync(secondBlob), false)
  })
})

test('R4-25：清除账锁带 owner token；旧 owner 释放不了别人刚换上的新锁，活锁不被抢，死锁按 token 安全回收', () => {
  withTmp('xh-r5-esrl-', (tmp) => {
    const root = join(tmp, 'xinhai-erasure'); mkdirSync(root, { recursive: true })
    const lockFile = join(root, 'erasure-actions.json.lock')
    const lock = acquireErasureLock(root, { timeoutMs: 200 })
    assert.ok(lock, '拿到锁'); assert.equal(lock.file, lockFile)
    const disk = JSON.parse(readFileSync(lockFile, 'utf8'))
    assert.equal(disk.token, lock.token); assert.equal(disk.pid, process.pid)

    // 模拟锁被新 owner 获得（老 owner 还拿着旧 token）：旧 owner 的 release 不得删新锁。
    const newToken = 'new-owner-token'; writeFileSync(lockFile, JSON.stringify({ v: 1, pid: process.pid, token: newToken, startedAt: new Date().toISOString() }))
    assert.equal(releaseErasureLock(lock), false, '旧 token 不能删新锁')
    assert.equal(JSON.parse(readFileSync(lockFile, 'utf8')).token, newToken)
    assert.equal(releaseErasureLock({ file: lockFile, token: newToken }), true, '新 token 能删自己的锁')
    assert.equal(existsSync(lockFile), false)

    writeFileSync(lockFile, JSON.stringify({ v: 1, pid: process.pid, token: 'live-other', startedAt: '2000-01-01T00:00:00.000Z' }))
    utimesSync(lockFile, new Date(0), new Date(0))
    assert.equal(acquireErasureLock(root, { timeoutMs: 200 }), null, '活 pid 的锁再旧也不抢')
    assert.equal(JSON.parse(readFileSync(lockFile, 'utf8')).token, 'live-other', '活锁没有被改写')

    rmSync(lockFile); const stale = deadPid()
    writeFileSync(lockFile, JSON.stringify({ v: 1, pid: stale, token: 'stale-token', startedAt: '2000-01-01T00:00:00.000Z' }))
    const got = acquireErasureLock(root, { timeoutMs: 2000 })
    assert.ok(got, '死 pid 的锁可以被回收后取得'); assert.notEqual(got.token, 'stale-token')
    assert.equal(JSON.parse(readFileSync(lockFile, 'utf8')).token, got.token)
    assert.equal(releaseErasureLock(got), true); assert.equal(existsSync(lockFile), false)

    writeFileSync(lockFile, String(stale) + ' ' + new Date(0).toISOString())
    const got2 = acquireErasureLock(root, { timeoutMs: 2000 })
    assert.ok(got2, '旧格式纯 pid 死锁可以回收'); assert.equal(releaseErasureLock(got2), true); assert.equal(existsSync(lockFile), false)
  })
})