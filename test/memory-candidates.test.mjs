import { test, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, readFileSync, readdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { openDb } from '../lib/store/raw/db/db.js';
import {
  REPORT_VERSION, parseArgs, inspectCandidateBox, renderSummary, renderGroup, main,
} from '../scripts/memory-candidates.mjs';

let tmp;
beforeEach(() => { tmp = mkdtempSync(join(tmpdir(), 'xinhai-candidates-')); });
afterEach(() => { try { rmSync(tmp, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }); } catch { /* Windows 延迟句柄 */ } });

const SECRET_MARKERS = [
  '机密原话_A', '机密原话_B', '机密原话_C', '机密原话_D', '机密原话_U',
  'sess_ALPHA', 'sess_BETA', 'sess_GAMMA', 'sess_DELTA',
  'entry_ALPHA', 'entry_BETA', 'entry_GAMMA', 'entry_DELTA',
  'HASH_ALPHA', 'HASH_BETA', 'HASH_GAMMA', 'HASH_DELTA', 'HASH_EMPTY', 'HASH_UNIQUE',
  'norm_ALPHA', 'norm_BETA', 'norm_GAMMA', 'norm_DELTA',
];

function addEntry(db, id, sessionId, seq, o = {}) {
  const ts = o.ts ?? 1700000000000 + seq * 1000;
  db.prepare(
    'INSERT INTO entries(entryId,frameId,sessionId,seq,role,identity,sourceKind,text,textNorm,textHash,tombstone,ts,createdAt) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?)'
  ).run(
    id, o.frameId ?? 'f_' + sessionId, sessionId, seq,
    o.role ?? 'user', o.identity ?? 'owner', o.sourceKind ?? 'user',
    o.text ?? '', o.textNorm ?? o.text ?? '', o.textHash ?? null,
    o.tombstone ?? 0, ts, o.createdAt ?? ts
  );
}

function fixtureDb(name = 'candidates.db') {
  const file = join(tmp, name);
  const store = openDb(file);
  const db = store.db;
  // A：三条同文，跨两个会话（默认最大组 → D0001）
  addEntry(db, 'entry_ALPHA_1', 'sess_ALPHA_1', 1, { text: '机密原话_A 星图环带', textNorm: 'norm_ALPHA', textHash: 'HASH_ALPHA', ts: 1700000001000 });
  addEntry(db, 'entry_ALPHA_2', 'sess_ALPHA_2', 2, { text: '机密原话_A 星图环带', textNorm: 'norm_ALPHA', textHash: 'HASH_ALPHA', role: 'assistant', identity: 'model', sourceKind: 'model', ts: 1700000002000 });
  addEntry(db, 'entry_ALPHA_3', 'sess_ALPHA_1', 3, { text: '机密原话_A 星图环带', textNorm: 'norm_ALPHA', textHash: 'HASH_ALPHA', ts: 1700000003000 });
  // B：同会话两条同文（D0002；同会话已有出口折叠，不改）
  addEntry(db, 'entry_BETA_1', 'sess_BETA_1', 10, { text: '机密原话_B 回声', textNorm: 'norm_BETA', textHash: 'HASH_BETA', ts: 1700000010000 });
  addEntry(db, 'entry_BETA_2', 'sess_BETA_1', 11, { text: '机密原话_B 回声', textNorm: 'norm_BETA', textHash: 'HASH_BETA', role: 'assistant', identity: 'model', sourceKind: 'model', ts: 1700000011000 });
  // C：只有 textNorm 相同，textHash 不同（按 textHash 不算重复）
  addEntry(db, 'entry_GAMMA_1', 'sess_GAMMA_1', 20, { text: '机密原话_C 原写法一', textNorm: 'norm_GAMMA', textHash: 'HASH_GAMMA_1', ts: 1700000020000 });
  addEntry(db, 'entry_GAMMA_2', 'sess_GAMMA_2', 21, { text: '机密原话_C 原写法二', textNorm: 'norm_GAMMA', textHash: 'HASH_GAMMA_2', ts: 1700000021000 });
  // D：默认有一条墓碑，alive 后不重复；显式含墓碑才成组
  addEntry(db, 'entry_DELTA_1', 'sess_DELTA_1', 30, { text: '机密原话_D 已撤回', textNorm: 'norm_DELTA', textHash: 'HASH_DELTA', tombstone: 1, ts: 1700000030000 });
  addEntry(db, 'entry_DELTA_2', 'sess_DELTA_2', 31, { text: '机密原话_D 已撤回', textNorm: 'norm_DELTA', textHash: 'HASH_DELTA', ts: 1700000031000 });
  // E：空正文完全同 hash，不算候选
  addEntry(db, 'entry_EMPTY_1', 'sess_EMPTY', 40, { text: '', textNorm: '', textHash: 'HASH_EMPTY', ts: 1700000040000 });
  addEntry(db, 'entry_EMPTY_2', 'sess_EMPTY', 41, { text: '', textNorm: '', textHash: 'HASH_EMPTY', ts: 1700000041000 });
  // U：唯一正文，不算候选
  addEntry(db, 'entry_UNIQUE', 'sess_UNIQUE', 50, { text: '机密原话_U 唯一', textNorm: 'norm_UNIQUE', textHash: 'HASH_UNIQUE', ts: 1700000050000 });
  store.close();
  return file;
}

function noSecret(text) {
  for (const marker of SECRET_MARKERS) assert.equal(text.includes(marker), false, '不得泄露：' + marker);
}

test('候选参数：默认只读汇总；--by / --show / --include-tombstones 和坏值', () => {
  assert.deepEqual(parseArgs([]), { json: false, help: false, db: null, dataDir: null, by: 'textHash', includeTombstones: false, show: null });
  assert.deepEqual(parseArgs(['--by=textNorm', '--show=D0002', '--include-tombstones', '--json', '--db=x.db']), {
    json: true, help: false, db: 'x.db', dataDir: null, by: 'textNorm', includeTombstones: true, show: 'D0002',
  });
  assert.equal(parseArgs(['--help']).help, true);
  assert.throws(() => parseArgs(['--by', 'fuzzy']), /只收 textHash 或 textNorm/);
  assert.throws(() => parseArgs(['--show', 'HASH_ALPHA']), /候选编号/);
  assert.throws(() => parseArgs(['--show']), /缺少候选编号/);
  assert.throws(() => parseArgs(['--bogus']), /未识别参数/);
  assert.throws(() => parseArgs(['--db']), /缺少路径/);
});

test('默认汇总：只出编号/条数/倾向，不含原文、会话、条目 id、哈希；库文件不变', () => {
  const file = fixtureDb();
  const before = readFileSync(file);
  const namesBefore = readdirSync(tmp).sort();
  const r = inspectCandidateBox(file);
  assert.deepEqual(readFileSync(file), before, '只读汇总不得改库文件');
  // SQLite 在 WAL 模式可能补建/使用瞬时 shm/wal 伴随文件；不得多出报告、正文或任何非 SQLite 文件。
  const unexpected = readdirSync(tmp).filter((name) => !namesBefore.includes(name) && !/\.db-(shm|wal)$/.test(name));
  assert.deepEqual(unexpected, [], '只读汇总不得新落报告或正文文件');
  assert.equal(r.reportVersion, REPORT_VERSION);
  assert.equal(r.readOnly, true);
  assert.equal(r.measured, true);
  assert.deepEqual(r.query, { by: 'textHash', includeTombstones: false });
  assert.deepEqual(r.counts, { groups: 2, rowsInGroups: 5, redundantRows: 3, maxGroupSize: 3, sizeHistogram: { 2: 1, 3: 1 } });
  assert.deepEqual(r.groups, [
    { id: 'D0001', size: 3, disposition: 'defer' },
    { id: 'D0002', size: 2, disposition: 'leave' },
  ]);
  assert.equal(r.group, null);
  assert.deepEqual(r.dispositionCounts, { leave: 1, defer: 1 });
  const json = JSON.stringify(r);
  noSecret(json);
  const text = renderSummary(r);
  assert.match(text, /记忆候选清单（阶段 A · 只读 · 仅供人审 · 不会改库）/);
  assert.match(text, /候选：2 组 \/ 组内 5 条 \/ 冗余 3 条 \/ 最大组 3 条/);
  assert.match(text, /2 条 ×1 组；3 条 ×1 组/);
  assert.match(text, /D0001 · 3 条 · 倾向 待议/);
  assert.match(text, /D0002 · 2 条 · 倾向 不改/);
  assert.match(text, /默认只见编号、条数和倾向/);
  assert.match(text, /只读：未改库、未写操作账/);
  noSecret(text);
});

test('明确 --show 才显示一组原话和会话/时间；倾向不改或待议，仍不改库', () => {
  const file = fixtureDb();
  const before = readFileSync(file);
  const r = inspectCandidateBox(file, { show: 'D0001' });
  assert.deepEqual(readFileSync(file), before, '展开也只读');
  assert.equal(r.group.id, 'D0001');
  assert.equal(r.group.size, 3);
  assert.equal(r.group.sessionCount, 2);
  assert.equal(r.group.disposition.code, 'defer');
  assert.equal(r.group.disposition.label, '待议');
  assert.deepEqual(r.group.entries.map((e) => e.entryId), ['entry_ALPHA_1', 'entry_ALPHA_2', 'entry_ALPHA_3']);
  assert.deepEqual(r.group.entries.map((e) => e.sessionId), ['sess_ALPHA_1', 'sess_ALPHA_2', 'sess_ALPHA_1']);
  assert.equal(r.group.entries.every((e) => e.text === '机密原话_A 星图环带'), true);
  assert.equal(r.group.entries[0].time, new Date(1700000001000).toISOString());
  assert.equal(JSON.stringify(r.group).includes('HASH_ALPHA'), false, '展开也不输出内部键');
  assert.equal(JSON.stringify(r.groups).includes('sess_ALPHA'), false, '汇总骨架仍不泄会话');
  noSecret(JSON.stringify(r.groups));
  const detail = renderGroup(r);
  assert.match(detail, /记忆候选组详情（阶段 A · 只读 · 仅供人审 · 不会改库）/);
  assert.match(detail, /建议处置：待议 —— 跨会话完全重复/);
  assert.match(detail, /下面原话只因此次明确 --show D0001 才显示/);
  assert.match(detail, /\[1\] 时间 2023-11-14T22:13:21\.000Z \| 会话 sess_ALPHA_1 \| 序号 1 \| 条目 entry_ALPHA_1/);
  assert.match(detail, /    机密原话_A 星图环带/);
  assert.match(detail, /没有执行折叠、删除、打标或确认/);

  const same = inspectCandidateBox(file, { show: 'D0002' });
  assert.equal(same.group.disposition.code, 'leave');
  assert.equal(same.group.disposition.label, '不改');
  assert.match(renderGroup(same), /建议处置：不改 —— 全部落在同一个会话/);
  assert.match(renderGroup(same), /quote 不折叠/);
  assert.throws(() => inspectCandidateBox(file, { show: 'D9999' }), /没有这个候选编号：D9999/);
  assert.deepEqual(readFileSync(file), before);
});

test('textNorm 口径与显式含墓碑：只换已定口径；墓碑默认不列', () => {
  const file = fixtureDb();
  const norm = inspectCandidateBox(file, { by: 'textNorm' });
  assert.equal(norm.measured, true);
  assert.deepEqual(norm.query, { by: 'textNorm', includeTombstones: false });
  assert.deepEqual(norm.counts, { groups: 3, rowsInGroups: 7, redundantRows: 4, maxGroupSize: 3, sizeHistogram: { 2: 2, 3: 1 } });
  assert.deepEqual(norm.groups, [
    { id: 'D0001', size: 3, disposition: 'defer' },
    { id: 'D0002', size: 2, disposition: 'leave' },
    { id: 'D0003', size: 2, disposition: 'defer' },
  ]);
  noSecret(JSON.stringify(norm));
  const gamma = inspectCandidateBox(file, { by: 'textNorm', show: 'D0003' });
  assert.equal(gamma.group.match, '归一正文相同');
  assert.deepEqual(gamma.group.entries.map((e) => e.text), ['机密原话_C 原写法一', '机密原话_C 原写法二']);
  assert.equal(gamma.group.entries.every((e) => e.tombstone === false), true);
  assert.match(renderGroup(gamma), /归一正文相同/);

  const withTomb = inspectCandidateBox(file, { includeTombstones: true });
  assert.deepEqual(withTomb.query, { by: 'textHash', includeTombstones: true });
  assert.deepEqual(withTomb.counts, { groups: 3, rowsInGroups: 7, redundantRows: 4, maxGroupSize: 3, sizeHistogram: { 2: 2, 3: 1 } });
  assert.deepEqual(withTomb.groups, [
    { id: 'D0001', size: 3, disposition: 'defer' },
    { id: 'D0002', size: 2, disposition: 'leave' },
    { id: 'D0003', size: 2, disposition: 'defer' },
  ]);
  const dshow = inspectCandidateBox(file, { includeTombstones: true, show: 'D0003' });
  assert.deepEqual(dshow.group.entries.map((e) => e.entryId), ['entry_DELTA_1', 'entry_DELTA_2']);
  assert.deepEqual(dshow.group.entries.map((e) => e.tombstone), [true, false]);
  assert.match(renderGroup(dshow), /含墓碑（显式展开）/);
  assert.match(renderGroup(dshow), /条目 entry_DELTA_1 \| 墓碑/);
  assert.match(renderSummary(withTomb), /含墓碑（显式）/);
  assert.throws(() => inspectCandidateBox(file, { show: 'D0003' }), /没有这个候选编号/);
  noSecret(JSON.stringify(withTomb));
});

test('残缺库 fail-closed：未测不编造 0；不能确认非墓碑就不列，显式含墓碑可用', () => {
  const oldFile = join(tmp, 'old.db');
  const old = new DatabaseSync(oldFile);
  old.exec('CREATE TABLE entries (entryId TEXT)');
  old.close();
  const missing = inspectCandidateBox(oldFile);
  assert.equal(missing.measured, false);
  assert.deepEqual(missing.counts, { groups: null, rowsInGroups: null, redundantRows: null, maxGroupSize: null, sizeHistogram: null });
  assert.deepEqual(missing.groups, []);
  assert.deepEqual(missing.schema.missingTables, []);
  assert.ok(missing.warnings.some((x) => x.includes('缺少列 entries.textHash')));
  assert.ok(missing.warnings.some((x) => x.includes('无法限定正文非空')));
  assert.match(renderSummary(missing), /候选清单：未测/);

  const blankFile = join(tmp, 'no-table.db');
  const blankDb = new DatabaseSync(blankFile);
  blankDb.exec('CREATE TABLE unrelated (x TEXT)');
  blankDb.close();
  const noTable = inspectCandidateBox(blankFile);
  assert.deepEqual(noTable.schema.missingTables, ['entries']);
  assert.ok(noTable.warnings.some((x) => x.includes('缺少表 entries')));
  assert.equal(noTable.measured, false);
  assert.match(renderSummary(noTable), /候选清单：未测/);
  assert.throws(() => inspectCandidateBox(oldFile, { show: 'D0001' }), /未测，不能展开/);

  const noTombFile = join(tmp, 'no-tombstone.db');
  const raw = new DatabaseSync(noTombFile);
  raw.exec('CREATE TABLE entries (entryId TEXT, text TEXT, textNorm TEXT, textHash TEXT)');
  const ins = raw.prepare('INSERT INTO entries(entryId,text,textNorm,textHash) VALUES(?,?,?,?)');
  ins.run('old_1', '旧库重复正文', '旧库重复正文', 'OLD_HASH');
  ins.run('old_2', '旧库重复正文', '旧库重复正文', 'OLD_HASH');
  raw.close();
  const failClosed = inspectCandidateBox(noTombFile);
  assert.equal(failClosed.measured, false);
  assert.ok(failClosed.warnings.some((x) => x.includes('entries.tombstone')));
  assert.equal(renderSummary(failClosed).includes('旧库重复正文'), false);
  assert.equal(JSON.stringify(failClosed).includes('old_1'), false);
  const explicit = inspectCandidateBox(noTombFile, { includeTombstones: true });
  assert.equal(explicit.measured, true);
  assert.deepEqual(explicit.groups, [{ id: 'D0001', size: 2, disposition: 'defer' }]);
  const detail = inspectCandidateBox(noTombFile, { includeTombstones: true, show: 'D0001' });
  assert.deepEqual(detail.group.entries.map((e) => e.text), ['旧库重复正文', '旧库重复正文']);
  assert.equal(detail.group.entries[0].sessionId, null);
});

test('候选 CLI：默认 --json 不泄正文；显式 --show 才显示；坏参数/缺库/找不到返回 1', () => {
  const file = fixtureDb('cli.db');
  const call = (args) => {
    let out = '';
    let err = '';
    const code = main(args, { stdout: { write: (s) => { out += s; } }, stderr: { write: (s) => { err += s; } } });
    return { code, out, err };
  };
  const summary = call(['--db', file, '--json']);
  assert.equal(summary.code, 0);
  assert.equal(summary.err, '');
  const parsed = JSON.parse(summary.out);
  assert.equal(parsed.reportVersion, REPORT_VERSION);
  assert.equal(parsed.counts.groups, 2);
  assert.equal(parsed.group, null);
  noSecret(summary.out);

  const plain = call(['--db', file]);
  assert.equal(plain.code, 0);
  assert.match(plain.out, /候选：2 组/);
  noSecret(plain.out);

  const detail = call(['--db', file, '--show', 'D0001']);
  assert.equal(detail.code, 0);
  assert.equal(detail.err, '');
  assert.match(detail.out, /机密原话_A 星图环带/);
  assert.match(detail.out, /建议处置：待议/);

  const jsonDetail = call(['--db', file, '--by', 'textNorm', '--show', 'D0003', '--json']);
  assert.equal(jsonDetail.code, 0);
  assert.equal(JSON.parse(jsonDetail.out).group.size, 2);

  for (const [args, pattern] of [
    [['--bogus'], /参数错误/],
    [['--show', 'HASH_ALPHA'], /参数错误/],
    [['--db', file, '--show', 'D9999'], /候选清单失败：没有这个候选编号/],
    [['--db', join(tmp, 'nope.db')], /候选清单失败：帧库不存在/],
  ]) {
    const bad = call(args);
    assert.equal(bad.code, 1);
    assert.match(bad.err, pattern);
  }
  const help = call(['--help']);
  assert.equal(help.code, 0);
  assert.match(help.out, /只有本机明确 --show 才显示该组原话/);
});
