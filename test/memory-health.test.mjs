import { test, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, readFileSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { openDb } from '../lib/store/raw/db/db.js';
import { REPORT_VERSION, parseArgs, defaultDbPath, inspectMemoryDb, renderText, main } from '../scripts/memory-health.mjs';

let tmp;
beforeEach(() => { tmp = mkdtempSync(join(tmpdir(), 'xinhai-health-')); });
afterEach(() => { try { rmSync(tmp, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }); } catch { /* Windows 句柄延迟 */ } });

function addFrame(db, frameId, sessionId, seq, scene, batchId, messageCount) {
  db.prepare('INSERT INTO frames(frameId,sessionId,seq,scene,batchId,messageCount) VALUES(?,?,?,?,?,?)').run(frameId, sessionId, seq, scene, batchId, messageCount);
}
function addEntry(db, id, frameId, sessionId, seq, o = {}) {
  const row = {
    entryId: id, frameId, sessionId, seq,
    role: o.role ?? 'user', identity: o.identity === undefined ? 'owner' : o.identity,
    sourceKind: o.sourceKind === undefined ? 'user' : o.sourceKind,
    text: o.text === undefined ? '正文' : o.text, textNorm: o.textNorm === undefined ? o.text ?? '正文' : o.textNorm,
    tags: o.tags ?? null, hasThinking: o.hasThinking ?? 0, thinkingRef: o.thinkingRef ?? null,
    toolRefs: o.toolRefs ?? null, injections: o.injections ?? null, textHash: o.textHash ?? null, tombstone: o.tombstone ?? 0,
  };
  db.prepare('INSERT INTO entries(entryId,frameId,sessionId,seq,role,identity,sourceKind,text,textNorm,tags,hasThinking,thinkingRef,toolRefs,injections,textHash,tombstone) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)')
    .run(row.entryId, row.frameId, row.sessionId, row.seq, row.role, row.identity, row.sourceKind, row.text, row.textNorm, row.tags, row.hasThinking, row.thinkingRef, row.toolRefs, row.injections, row.textHash, row.tombstone);
}

function fixtureDb(name = 'fixture.db') {
  const file = join(tmp, name);
  const store = openDb(file);
  const db = store.db;
  db.prepare('INSERT INTO ingest_batches(batchId,status) VALUES(?,?)').run('b1', 'committed');
  db.prepare('INSERT INTO ingest_batches(batchId,status) VALUES(?,?)').run('b2', 'committed');
  db.prepare('INSERT INTO ingest_batches(batchId,status) VALUES(?,?)').run('b3', 'pending');
  addFrame(db, 'f1', 's1', 1, 'private', 'b1', 3);
  addFrame(db, 'f2', 's1', 2, 'group', 'b1', 2);
  addFrame(db, 'f3', 's2', 1, 'group', 'b1', 3);
  addFrame(db, 'f4', 's3', 1, 'group', 'b1', 0);
  addFrame(db, 'f4b', 's3', 2, 'private', 'b1', 0);
  addFrame(db, 'f5', 's4', 1, 'group', 'b3', 1);
  const base = '这是用于体检的近乎重复的长句子内容甲乙丙丁戊己庚辛壬癸子丑寅卯辰巳午未申酉戌亥甲乙丙丁戊己庚辛壬癸';
  const near = base.replace('子丑', '子丑改');
  addEntry(db, 'e1', 'f1', 's1', 1, { text: '星图环带的记录', textHash: 'h1', tags: '{"groupEnvelope":true}' });
  addEntry(db, 'e2', 'f1', 's1', 2, { text: '星图环带的记录', textHash: 'h1', role: 'assistant', identity: 'model', sourceKind: 'model', tags: '{"groupEnvelope":true}' });
  addEntry(db, 'e3', 'f2', 's1', 1, { text: '', textNorm: '', textHash: 'hEmpty', role: 'assistant', identity: 'model', sourceKind: 'model', hasThinking: 1, thinkingRef: 's1/reasoning.jsonl', toolRefs: '[]', injections: '[]' });
  addEntry(db, 'e4', 'f2', 's1', 2, { text: '只有原文没有规范', textNorm: '', textHash: 'h2', role: 'assistant', identity: 'model', sourceKind: 'model', tags: '{bad' });
  addEntry(db, 'e5', 'f3', 's2', 1, { text: '旧墓碑', textHash: 'h3', tombstone: 1 });
  addEntry(db, 'e6', 'f3', 's2', 2, { text: base, textNorm: base, textHash: 'h4', role: 'assistant', identity: 'model', sourceKind: 'model', tags: '{"groupEnvelope":true}' });
  addEntry(db, 'e7', 'f3', 's2', 3, { text: near, textNorm: near, textHash: 'h5', role: 'assistant', identity: 'model', sourceKind: 'model' });
  addEntry(db, 'e9', 'f5', 's4', 1, { text: '批次尚未提交的条目', textNorm: '批次尚未提交的条目', textHash: 'h6', role: 'assistant', identity: 'model', sourceKind: 'model' });
  addEntry(db, 'e10', 'ghost', 's5', 1, { text: '找不到帧的条目', textNorm: '找不到帧的条目', textHash: 'h7', role: 'assistant', identity: null, sourceKind: null });
  addEntry(db, 'e11', 'f1', 's9', 1, { text: '会话号不一致的条目', textNorm: '会话号不一致的条目', textHash: 'h8', role: 'assistant', identity: 'unknown', sourceKind: 'model' });
  db.prepare("INSERT INTO meta(key,value) VALUES('entry_count','8')").run();
  store.close();
  return file;
}

test('体检参数：默认路径、--db / --data-dir / --json、未知参数明确报错', () => {
  assert.equal(defaultDbPath().endsWith(join('.dsh-fish', 'xinhai', 'frames.db')), true);
  assert.deepEqual(parseArgs(['--json', '--db', 'x.db']), { json: true, help: false, db: 'x.db', dataDir: null });
  assert.deepEqual(parseArgs(['--data-dir=foo', '--db=bar.db']), { json: false, help: false, db: 'bar.db', dataDir: 'foo' });
  assert.equal(parseArgs(['--help']).help, true);
  assert.throws(() => parseArgs(['--bad']), /未识别参数/);
  assert.throws(() => parseArgs(['--db']), /缺少路径/);
});

test('体检主表：只读快照分类可检索、空正文、身份、scene、关联与 groupEnvelope', () => {
  const file = fixtureDb();
  const before = readFileSync(file);
  const r = inspectMemoryDb(file);
  assert.deepEqual(readFileSync(file), before, '只读体检不改库文件');
  assert.equal(r.reportVersion, REPORT_VERSION);
  assert.equal(r.schema.userVersion, 5);
  assert.deepEqual(r.counts, { total: 10, alive: 9, tombstone: 1, textNonEmpty: 9, textEmpty: 1, textNormNonEmpty: 8, textNormEmpty: 2 });
  assert.deepEqual(r.meta, { entry_count: 8, actual: 8, diff: 0, matches: true });
  assert.equal(r.unsearchable.measured, true);
  assert.equal(r.unsearchable.total, 10);
  assert.deepEqual(r.unsearchable.breakdown, { tombstone: 1, emptyTextNorm: 2, orphanNoFrame: 1, batchNotCommitted: 1 });
  assert.equal(r.unsearchable.retrievable, 5);
  assert.equal(r.unsearchable.sumCheck, true);
  assert.equal(r.emptyText.measured, true);
  assert.equal(r.emptyText.total, 1);
  assert.deepEqual(r.emptyText.by.sourceKind, { model: 1 });
  assert.deepEqual(r.emptyText.by.role, { assistant: 1 });
  assert.deepEqual(r.emptyText.by.hasThinking, { true: 1 });
  assert.deepEqual(r.emptyText.by.thinkingRef, { true: 1 });
  assert.deepEqual(r.emptyText.by.toolRefs, { false: 1 });
  assert.equal(r.emptyText.groups.length, 1);
  assert.equal(r.emptyText.groups[0].count, 1);
  assert.equal(r.identitySource.missingIdentity, 1);
  assert.equal(r.identitySource.missingSourceKind, 1);
  assert.equal(r.identitySource.missingEither, 1);
  assert.equal(r.identitySource.missingBoth, 1);
  assert.equal(r.identitySource.unknownIdentity, 1);
  assert.equal(r.identitySource.nonstandardSourceKind, 0);
  assert.equal(r.integrity.frames, 6);
  assert.equal(r.integrity.frameSessions, 4);
  assert.equal(r.integrity.entrySessions, 5);
  assert.equal(r.integrity.framesWithoutEntries, 2);
  assert.equal(r.integrity.orphanEntries, 1);
  assert.equal(r.integrity.entryFrameSessionMismatch, 1);
  assert.equal(r.integrity.orphanEntrySessions, 1);
  assert.equal(r.integrity.frameMessageCountMismatch, 0);
  assert.equal(r.scene.measured, true);
  assert.deepEqual(r.scene.framesByScene, { group: 4, private: 2 });
  assert.equal(r.scene.mixedSceneSessions, 2);
  assert.deepEqual(r.scene.mixedSceneCombinations, [{ scenes: ['group', 'private'], sessions: 2 }]);
  assert.equal(r.groupEnvelopeInPrivate.exceptions, 2);
  assert.equal(r.groupEnvelopeInPrivate.aliveExceptions, 2);
  assert.equal(r.groupEnvelopeInPrivate.exceptionSessions, 1);
  assert.equal(r.groupEnvelopeInPrivate.exceptionFrames, 1);
  assert.equal(r.groupEnvelopeInPrivate.groupEnvelopeEntries, 3);
  assert.deepEqual(r.groupEnvelopeInPrivate.byScene, { private: 2, group: 1 });
  assert.equal(r.groupEnvelopeInPrivate.invalidTags, 1);
  assert.ok(r.warnings.some((x) => x.includes('entries.tags')));
  assert.equal(r.duplicates.textHash.groups, 1);
  assert.equal(r.duplicates.textHash.redundantRows, 1);
  assert.equal(r.duplicates.textHash.rowsInDuplicateGroups, 2);
  assert.equal(r.duplicates.textNorm.groups, 1);
  assert.equal(r.duplicates.textHash.alive.groups, 1);
  assert.equal(r.nearDuplicates.tested, false);
  assert.equal(r.nearDuplicates.status, 'not_tested');
  assert.equal(JSON.stringify(r).includes('星图环带的记录'), false);
  assert.equal(JSON.stringify(r).includes('e1'), false);
});

test('体检文案：JSON 不含正文/id，普通文本写清口径与近重复未测', () => {
  const file = fixtureDb('render.db');
  const r = inspectMemoryDb(file);
  const text = renderText(r);
  assert.match(text, /记忆库体检（只读 · 单事务快照）/);
  assert.match(text, /全表 10 · alive 9 · tombstone 1 · 正文非空 9 · 空正文 1/);
  assert.match(text, /不可检索原因（互斥，合计 10）：墓碑 1 · textNorm 空 2 · 缺帧 1 · 未提交批次 1 → 可入候选池 5/);
  assert.match(text, /空正文 1 条分类/);
  assert.match(text, /同会话混用 2 会话/);
  assert.match(text, /tags\.groupEnvelope 在 private 的例外：2 条/);
  assert.match(text, /近重复：未测（status=not_tested）/);
  assert.equal(text.includes('星图环带的记录'), false);
  assert.equal(text.includes('e1'), false);
});

test('体检残缺库不抛：缺表/缺列标未测并给警告，不编造 0', () => {
  const file = join(tmp, 'empty.db');
  const db = new DatabaseSync(file);
  db.exec('CREATE TABLE entries (entryId TEXT)');
  db.close();
  const r = inspectMemoryDb(file);
  assert.equal(r.counts.total, 0);
  assert.equal(r.counts.textNonEmpty, null);
  assert.equal(r.counts.textNormNonEmpty, null);
  assert.equal(r.unsearchable.measured, false);
  assert.equal(r.duplicates.textHash, null);
  assert.ok(r.schema.missingTables.includes('frames'));
  assert.ok(r.schema.missingColumns.some((x) => x.startsWith('entries.')));
  assert.ok(r.warnings.length > 0);
  assert.match(renderText(r), /不可检索原因：未测/);
});

test('体检 CLI：--json 成功、help 0、坏参数/缺库 1，输出不泄正文', () => {
  const file = fixtureDb('cli.db');
  let out = '';
  let err = '';
  const io = () => ({ stdout: { write: (s) => { out += s; } }, stderr: { write: (s) => { err += s; } } });
  assert.equal(main(['--db', file, '--json'], io()), 0);
  const parsed = JSON.parse(out);
  assert.equal(parsed.reportVersion, REPORT_VERSION);
  assert.equal(parsed.counts.total, 10);
  assert.equal(out.includes('星图环带的记录'), false);
  assert.equal(err, '');
  out = ''; err = '';
  assert.equal(main(['--help'], io()), 0);
  assert.match(out, /记忆库体检（只读）/);
  out = ''; err = '';
  assert.equal(main(['--db', join(tmp, 'nope.db')], io()), 1);
  assert.match(err, /记忆库体检失败/);
  out = ''; err = '';
  assert.equal(main(['--bogus'], io()), 1);
  assert.match(err, /参数错误/);
  assert.equal(existsSync(join(tmp, 'nope.db')), false);
});
