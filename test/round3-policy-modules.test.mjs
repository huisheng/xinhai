/** 第三轮政策的模块级验收：原始留档、独立清除账、恢复拦截。 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, existsSync, rmSync, readdirSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, dirname } from 'node:path'
import { fileURLToPath } from 'node:url'
import { spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { DatabaseSync } from 'node:sqlite'
import { captureRawSource, listRawVersions, pruneRawArchive, backupRawArchive, decryptRawBackupFile, invalidateRawForSession, rawArchivePaths } from '../lib/store/raw-archive.js'
import { previewErasure, eraseEntry, restoreBlockReason, readErasureLedger, defaultErasureRoot } from '../lib/governance/erasure-ledger.js'
import { openDb } from '../lib/store/raw/db/db.js'

function shaFile(file) { return createHash('sha256').update(readFileSync(file)).digest('hex') }

test('原始留档：整份内容寻址去重、独立加密备份可解、共享对象不被单会话误删、到期预览后才清理', () => {
  const tmp = mkdtempSync(join(tmpdir(), 'xinhai-r3-raw-'))
  try {
    const root = join(tmp, 'xinhai'), out = join(tmp, 'offsite')
    const srcA = join(tmp, 'a.bin'), srcB = join(tmp, 'b.bin'), keyFile = join(tmp, 'key.txt')
    writeFileSync(srcA, 'SAME-RAW-BYTES-甲'); writeFileSync(srcB, 'OTHER-RAW-BYTES-乙'); writeFileSync(keyFile, '11'.repeat(32))
    const now = new Date('2026-12-27T00:00:00.000Z')
    const a1 = captureRawSource({ root, sourcePath: srcA, sessionId: 's1', cleanVersion: 'r3', now })
    assert.equal(a1.ok, true); assert.equal(a1.deduplicated, false); assert.equal(a1.created, true)
    const aAgain = captureRawSource({ root, sourcePath: srcA, sessionId: 's1', now })
    assert.equal(aAgain.deduplicated, true); assert.equal(aAgain.created, false); assert.equal(aAgain.record.sha256, a1.record.sha256)
    const back = backupRawArchive({ root, outDir: out, keyFile, now })
    assert.equal(back.ok, true); assert.equal(back.count, 1)
    const key = Buffer.from('11'.repeat(32), 'hex')
    const encFile = join(out, a1.record.sha256 + '.raec')
    assert.deepEqual(decryptRawBackupFile(encFile, key), readFileSync(srcA), '认证标签+内容哈希均通过才返回')
    const tampered = Buffer.from(readFileSync(encFile)); tampered[tampered.length - 1] ^= 1; const bad = join(tmp, 'bad.raec'); writeFileSync(bad, tampered)
    assert.throws(() => decryptRawBackupFile(bad, key))
    assert.throws(() => decryptRawBackupFile(encFile, Buffer.alloc(32, 0)))
    // 另一个会话也保存了相同整份字节：只撤 s1，共享对象与 s2 版本仍完整。
    const a2 = captureRawSource({ root, sourcePath: srcA, sessionId: 's2', now })
    assert.equal(a2.deduplicated, false); assert.equal(a2.created, false)
    const inv = invalidateRawForSession({ root, sessionId: 's1', now })
    assert.equal(inv.ok, true); assert.equal(inv.blobsDeleted, 0)
    const afterInv = listRawVersions({ root, now, retainDays: 0 })
    assert.deepEqual(afterInv.versions.map((v) => v.sessionId), ['s2']); assert.equal(afterInv.versions[0].intact, true)
    const b = captureRawSource({ root, sourcePath: srcB, sessionId: 's3', now })
    assert.equal(b.created, true)
    const future = new Date('2028-01-02T00:00:00.000Z')
    const listed = listRawVersions({ root, now: future, retainDays: 365 })
    assert.equal(listed.versions.length, 2); assert.equal(listed.versions.every((v) => v.expired), true)
    assert.equal(existsSync(join(out, 'manifest.json')), true)
    const pv = pruneRawArchive({ root, now: future, retainDays: 365 })
    assert.equal(pv.preview, true); assert.equal(pv.due, 2); assert.equal(existsSync(join(rawArchivePaths(root).blobs, b.record.sha256.slice(0,2), b.record.sha256 + '.zst')), true, '预览不删')
    const pr = pruneRawArchive({ root, now: future, retainDays: 365, confirm: true })
    assert.equal(pr.ok, true); assert.equal(pr.deleted, 2)
    assert.equal(listRawVersions({ root, now: future, retainDays: 365 }).versions.length, 0)
  } finally { rmSync(tmp, { recursive: true, force: true }) }
})

function makeErasureFixture(tmp) {
  const dataRoot = join(tmp, 'xinhai'); mkdirSync(dataRoot, { recursive: true })
  const TS = 1733452800000
  const store = openDb(join(dataRoot, 'frames.db')); const fdb = store.db
  const insFrame = fdb.prepare('INSERT INTO frames(frameId,sessionId,seq,ts,date,title,firstSentence,topic,clusterId,hash,toolRefs,injections,createdAt) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?)')
  insFrame.run('f1', 's1', 1, TS, '2026-12-27', 'title1', 'first1', 'topic1', 'fc1', 'fh1', 't', 'i', TS)
  insFrame.run('f2', 's2', 1, TS, '2026-12-27', 'stay-title', 'stay-first', 'stay-topic', 'fc2', 'fh2', 't2', 'i2', TS)
  const insE = fdb.prepare('INSERT INTO entries(entryId,frameId,sessionId,seq,role,sourceKind,text,textNorm,textHash,topic,tags,userId,mentionedUserIds,msgId,toolRefs,injections,thinkingRef,thinkingChars,hasThinking,clusterId,quotedUserIds,speaker,chars,tombstone,ts,createdAt) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)')
  const row = (id, fr, sid, body) => insE.run(id, fr, sid, 1, 'user', 'user', body, body, 'hash-' + id, 'topic-' + id, '["tag"]', 'user-' + id, '["m"]', 'msg-' + id, '["tool"]', '["inj"]', 'think.jsonl', 9, 1, 'cluster-' + id, '["q"]', 'speaker-' + id, body.length, 0, TS, TS)
  row('s1:1', 'f1', 's1', 'SECRET-TARGET-正文'); row('s2:1', 'f2', 's2', 'KEEP-OTHER-正文'); row('s1:2', 'f1', 's1', 'SECRET-SAME-FRAME-另一条')
  fdb.exec("INSERT INTO sidecar(entryId,frameId,type) VALUES ('s1:1','f1','x'),('s2:1','f2','x'),('s1:2','f1','x'); INSERT INTO recalls(refType,refId,at) VALUES ('entry','s1:1',1),('frame','f1',1),('entry','s2:1',2),('entry','s1:2',3); INSERT INTO query_log(query) VALUES ('SECRET-QUERY'),('x'); INSERT INTO usage_samples(terms) VALUES ('词一'),('词二');")
  // 真 schema：terms/trigrams.entry 是 entries.rowid 整数（v4）。旧 TEXT 假表回归已迁移到 round5-erasure。
  const ridOf = (id) => Number(fdb.prepare('SELECT rowid AS r FROM entries WHERE entryId=?').get(id).r)
  const rids = { target: ridOf('s1:1'), other: ridOf('s2:1'), same: ridOf('s1:2') }
  const insTerm = fdb.prepare('INSERT INTO ix.terms(term, entry, tf) VALUES (?, ?, ?)')
  for (const [term, rid] of [['秘密', rids.target], ['保留', rids.other], ['同帧另一条', rids.same]]) insTerm.run(term, rid, 1)
  const insTri = fdb.prepare('INSERT INTO ix.trigrams(term, entry) VALUES (?, ?)')
  for (const [term, rid] of [['秘密三', rids.target], ['保留三', rids.other]]) insTri.run(term, rid)
  fdb.prepare('INSERT INTO ix.entities(name, normalized, kind, entryId, frameId) VALUES (?,?,?,?,?)').run('秘密', '秘密', 'person', 's1:1', 'f1')
  fdb.prepare('INSERT INTO ix.entities(name, normalized, kind, entryId, frameId) VALUES (?,?,?,?,?)').run('保留', '保留', 'person', 's2:1', 'f2')
  fdb.exec("INSERT INTO ix.block_notes(entryId,blockId,blockTopic) VALUES ('s1:1','b1','secret-topic'),('s2:1','b2','keep-topic')")
  fdb.prepare("INSERT INTO ix.index_meta(key,value) VALUES ('fixture-marker','5')").run()
  store.close()
  mkdirSync(join(dataRoot, 'cold', 's1'), { recursive: true }); mkdirSync(join(dataRoot, 'cold', 's2'), { recursive: true })
  writeFileSync(join(dataRoot, 'cold', 's1', 'reasoning.jsonl'), 'SECRET-COLD'); writeFileSync(join(dataRoot, 'cold', 's2', 'reasoning.jsonl'), 'KEEP-COLD')
  const src = join(tmp, 'source.bin'); writeFileSync(src, 'raw-source-secret'); captureRawSource({ root: dataRoot, sourcePath: src, sessionId: 's1' })
  const dupDir = join(dataRoot, 'duplicate-actions.json.backups'); mkdirSync(dupDir, { recursive: true })
  writeFileSync(join(dupDir, 'backup-old.json'), JSON.stringify({ actions: [{ actionId: 'A-OLD', entryIds: ['s1:1','s2:1'] }] }))
  writeFileSync(join(dupDir, 'backup-keep.json'), JSON.stringify({ actions: [{ actionId: 'A-KEEP', entryIds: ['s2:1'] }] }))
  writeFileSync(join(dupDir, 'backup-bad.json'), '{bad')
  // 重复治理账必须过 validateDuplicateLedger（旧夹具是不合法的简化形状，新 mutator 会按 fail-closed 拒绝）。
  const dbAbs = join(dataRoot, 'frames.db'); const at = '2026-12-27T00:00:00.000Z'
  const base = (entryIds, planId, extra) => ({ planId, entryIds, size: entryIds.length, sessionCount: 2, by: 'textHash', createdAt: at, dbPath: dbAbs, ...extra })
  const pending = [base(['s1:1','s2:1'], 'P-AAAA1111', { candidateId: 'D0001' }), base(['s2:1','s2:9'], 'P-BBBB2222', { candidateId: 'D0002' })]
  const actions = [base(['s1:1','s1:2'], 'P-CCCC1111', { actionId: 'A-AAAA1111', actor: 'owner', kind: 'fold-exact-duplicates', scope: ['list','find'], status: 'active', events: [{ type: 'confirmed', at, actor: 'owner' }] }), base(['s2:1','s2:9'], 'P-DDDD2222', { actionId: 'A-BBBB2222', actor: 'owner', kind: 'fold-exact-duplicates', scope: ['list','find'], status: 'active', events: [{ type: 'confirmed', at, actor: 'owner' }] })]
  writeFileSync(join(dataRoot, 'duplicate-actions.json'), JSON.stringify({ version: 1, updatedAt: at, pending, actions }, null, 2))
  return { dataRoot, src, rids }
}

test('彻底清除：仅预览不改字节；确认清条目/派生/索引/sidecar/recalls/两张统计整表/冷存/留档/重复账；恢复拦截', () => {
  const tmp = mkdtempSync(join(tmpdir(), 'xinhai-r3-erase-'))
  try {
    const { dataRoot, rids } = makeErasureFixture(tmp)
    const dupDir = join(dataRoot, 'duplicate-actions.json.backups')
    const snap = ['frames.db','index.db','duplicate-actions.json'].map((f) => [f, shaFile(join(dataRoot, f))])
    const pv = previewErasure({ dataRoot, entryId: 's1:1' })
    assert.equal(pv.ok, true); assert.equal(pv.preview, true); assert.equal(pv.effective, false); assert.equal(pv.impact.queryLogWholeTable, 2); assert.equal(pv.impact.usageSamplesWholeTable, 2); assert.equal(pv.impact.coldSessionDirectory, 1)
    assert.ok(!JSON.stringify(pv).includes('SECRET-TARGET'), '预览不带正文')
    assert.deepEqual(snap.map(([f, h]) => [f, shaFile(join(dataRoot, f))]), snap, '预览逐字节不变')
    const noConfirm = eraseEntry({ dataRoot, entryId: 's1:1' }); assert.equal(noConfirm.preview, true)
    assert.equal(readErasureLedger(defaultErasureRoot(dataRoot)).exists, false, '无确认不写清除账')
    const out = eraseEntry({ dataRoot, entryId: 's1:1', confirm: true, invalidateRaw: invalidateRawForSession })
    assert.equal(out.ok, true, JSON.stringify(out)); assert.equal(out.status, 'erased')
    const fdb = new DatabaseSync(join(dataRoot, 'frames.db'), { readOnly: true })
    const e = fdb.prepare("SELECT * FROM entries WHERE entryId='s1:1'").get()
    for (const k of ['text','textNorm','textHash','topic','tags','userId','mentionedUserIds','msgId','toolRefs','injections','thinkingRef','thinkingChars','hasThinking','clusterId','quotedUserIds','speaker','chars']) assert.equal(e[k], null, k)
    assert.equal(e.tombstone, 1)
    assert.equal(fdb.prepare("SELECT text FROM entries WHERE entryId='s1:2'").get().text, 'SECRET-SAME-FRAME-另一条', '同帧其他条目原话保留')
    const f1 = fdb.prepare("SELECT * FROM frames WHERE frameId='f1'").get(); assert.equal(f1.title, null); assert.equal(f1.clusterId, null); assert.equal(f1.hash, null)
    assert.equal(fdb.prepare("SELECT title FROM frames WHERE frameId='f2'").get().title, 'stay-title')
    assert.deepEqual(fdb.prepare('SELECT entryId FROM sidecar ORDER BY entryId').all().map(x=>x.entryId), ['s1:2','s2:1'])
    assert.deepEqual(fdb.prepare('SELECT refId FROM recalls ORDER BY refId').all().map(x=>x.refId), ['s1:2','s2:1'])
    assert.equal(fdb.prepare('SELECT COUNT(*) n FROM query_log').get().n, 0); assert.equal(fdb.prepare('SELECT COUNT(*) n FROM usage_samples').get().n, 0)
    fdb.close()
    const idb = new DatabaseSync(join(dataRoot, 'index.db'), { readOnly: true })
    for (const [t, c] of [['entities','entryId'],['block_notes','entryId']]) { const vals = idb.prepare('SELECT ' + c + ' v FROM ' + t).all().map(x=>x.v); assert.equal(vals.includes('s1:1'), false, t + ' 已清目标'); assert.equal(vals.includes('s2:1'), true, t + ' 保留他条') }
    assert.equal(idb.prepare('SELECT COUNT(*) n FROM terms WHERE entry=?').get(rids.target).n, 0, 'terms 按 entries.rowid 清目标')
    assert.equal(idb.prepare('SELECT COUNT(*) n FROM trigrams WHERE entry=?').get(rids.target).n, 0, 'trigrams 按 entries.rowid 清目标')
    assert.ok(idb.prepare('SELECT COUNT(*) n FROM terms WHERE entry=?').get(rids.other).n > 0, 'terms 保留他条 rowid')
    assert.ok(idb.prepare('SELECT COUNT(*) n FROM trigrams WHERE entry=?').get(rids.other).n > 0, 'trigrams 保留他条 rowid')
    assert.equal(typeof idb.prepare('SELECT entry FROM terms LIMIT 1').get().entry, 'number', '真 schema 是 INTEGER rowid')
    assert.equal(idb.prepare("SELECT value FROM index_meta WHERE key='fixture-marker'").get().value, '5', 'index_meta 不误清')
    idb.close()
    assert.equal(existsSync(join(dataRoot, 'cold', 's1')), false); assert.equal(existsSync(join(dataRoot, 'cold', 's2', 'reasoning.jsonl')), true)
    const rv = listRawVersions({ root: dataRoot, retainDays: 0 }); assert.equal(rv.versions.some((v) => v.sessionId === 's1'), false)
    const dup = JSON.parse(readFileSync(join(dataRoot, 'duplicate-actions.json'), 'utf8'))
    assert.deepEqual(dup.actions.map((a)=>a.actionId), ['A-BBBB2222']); assert.deepEqual(dup.pending.map((p)=>p.planId), ['P-BBBB2222'])
    assert.equal(existsSync(join(dupDir, 'backup-old.json')), false, '涉及目标条的旧规则备份删除')
    assert.equal(existsSync(join(dupDir, 'backup-keep.json')), true, '不涉及目标的备份保留')
    assert.equal(existsSync(join(dupDir, 'backup-bad.json')), true, '坏备份不盲删')
    assert.equal(out.steps.duplicateBackupsRemoved, 1); assert.equal(out.steps.duplicateBackupsKept, 1); assert.equal(out.steps.duplicateBackupsUnverified, 1)
    assert.match(restoreBlockReason(defaultErasureRoot(dataRoot)), /彻底清除记录/)
    const led = readErasureLedger(defaultErasureRoot(dataRoot)); assert.equal(led.ok, true); assert.equal(led.actions[0].status, 'erased'); assert.equal(JSON.stringify(led).includes('SECRET-TARGET'), false, '清除账无正文')
    // 恢复演练入口在任何解包/写盘前读取独立清除账并拒绝。
    const drill = spawnSync(process.execPath, ['scripts/drill-restore.mjs', '--data-dir', dataRoot, '--erasure-root', defaultErasureRoot(dataRoot)], { cwd: join(dirname(fileURLToPath(import.meta.url)), '..'), encoding: 'utf8' })
    assert.equal(drill.status, 1); assert.match(drill.stderr, /彻底清除记录/)
  } finally { rmSync(tmp, { recursive: true, force: true }) }
})

test('恢复拦截 fail-closed：坏清除账或未知状态一律不放行，空清除账才不拦', () => {
  const tmp = mkdtempSync(join(tmpdir(), 'xinhai-r3-guard-'))
  try {
    const er = join(tmp, 'xinhai-erasure'); assert.equal(restoreBlockReason(er), '', '缺账=无清除记录')
    mkdirSync(er, { recursive: true })
    writeFileSync(join(er, 'erasure-actions.json'), '{bad json')
    assert.match(restoreBlockReason(er), /损坏/); assert.equal(readErasureLedger(er).ok, false)
    writeFileSync(join(er, 'erasure-actions.json'), JSON.stringify({ v: 1, actions: [{ id: 'E-1', status: 'unknown' }] }))
    assert.equal(readErasureLedger(er).ok, false); assert.match(restoreBlockReason(er), /损坏/)
  } finally { rmSync(tmp, { recursive: true, force: true }) }
})