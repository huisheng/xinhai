import '../support/hub-store.mjs'
/**
 * 重复治理阶段 C：逐组预演 → 明确确认 → 出口折叠 → 撤回。
 * 所有库/账本都在临时目录；绝不触碰活库。
 */
import { test, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, readFileSync, writeFileSync, readdirSync, existsSync, utimesSync, mkdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { createHash } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { openDb } from '../lib/store/raw/db/db.js';
import { parseSession } from '../lib/store/hinge/process/parse.js';
import { ingestSession } from '../lib/store/hinge/index.js';
import { runAction } from '../lib/hub/actions.js';
import { search } from '../lib/hub/scan/exact.js';
import { BudgetTracker } from '../lib/hub/budget.js';
import { DEFAULTS, ALL_FEATURES_ON } from '../lib/store/config.js';
import { inspectCandidateBox } from '../scripts/memory-candidates.mjs';
import {
  previewAction, confirmAction, revokeAction, listActions, checkActionableGroup, parseArgs,
  renderPreview, renderConfirm, renderRevoke, renderList, renderHelp, main,
} from '../scripts/duplicate-action.mjs';
import {
  duplicateActionsFile, emptyDuplicateLedger, validateDuplicateLedger, readDuplicateLedger,
  mutateDuplicateLedger, activeFoldRules, DUPLICATE_LEDGER_FILE,
} from '../lib/governance/duplicate-actions.js';
import { applyApprovedFolds, approvedFoldSuffix, loadApprovedFoldRules } from '../lib/hub/scan/approved-fold.js';
import { readApprovedFoldRules } from '../lib/governance/index.js';

let tmp;
const openStores = [];
beforeEach(() => { tmp = mkdtempSync(join(tmpdir(), 'xinhai-dupa-')); });
afterEach(() => {
  for (const store of openStores.splice(0)) { try { store.close(); } catch { /* 已关闭 */ } }
  try { rmSync(tmp, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }); } catch { /* Windows 延迟句柄 */ }
});

const TS = 1766800000000;
const DUP = '灯塔共有的重复句子甲';
const line = (o) => JSON.stringify(o);
function rawSession(id, userText, reply, time = TS, cwd = 'C:/x') {
  return parseSession([
    line({ type: 'session', id, createdAt: time, cwd, agentPreset: 'desktop', data: {} }),
    line({ type: 'turn/start', seq: 1, time, data: { turn: 1 } }),
    line({ type: 'user/message', seq: 2, time: time + 1000, data: { source: { kind: 'user' }, content: [{ type: 'text', text: userText }] } }),
    line({ type: 'assistant/message', seq: 3, time: time + 2000, data: { turn: 1, message: { content: [{ type: 'text', text: reply }] } } }),
  ].join('\n'), { id });
}
function rawTwoSameUsers(id, text, reply, time = TS) {
  return parseSession([
    line({ type: 'session', id, createdAt: time, cwd: 'C:/x', agentPreset: 'desktop', data: {} }),
    line({ type: 'turn/start', seq: 1, time, data: { turn: 1 } }),
    line({ type: 'user/message', seq: 2, time: time + 1000, data: { source: { kind: 'user' }, content: [{ type: 'text', text }] } }),
    line({ type: 'user/message', seq: 3, time: time + 1500, data: { source: { kind: 'user' }, content: [{ type: 'text', text }] } }),
    line({ type: 'assistant/message', seq: 4, time: time + 2000, data: { turn: 1, message: { content: [{ type: 'text', text: reply }] } } }),
  ].join('\n'), { id });
}
function makeDb(extra = false) {
  const file = join(tmp, 'frames.db');
  const store = openDb(file);
  openStores.push(store);
  ingestSession(store.db, rawSession('session_ZXCV_1111', DUP, '甲回答无关内容', TS));
  ingestSession(store.db, rawSession('session_ZXCV_2222', DUP, '乙回答也无关', TS + 9000));
  if (extra) ingestSession(store.db, rawSession('session_ZXCV_3333', DUP, '丙回答也无关', TS + 18000));
  return { file, store, db: store.db };
}
function cfgFor(root) {
  return { paths: { root, timeZone: 'Asia/Shanghai' }, approvedFoldLoader: readApprovedFoldRules, features: Object.assign({}, ALL_FEATURES_ON, { recallBoostEnabled: false, usageLogEnabled: false }) };
}
function loadRules(db, root) {
  return loadApprovedFoldRules(db, root, readApprovedFoldRules);
}
function run(db, action, args, cfg) {
  return runAction(db, action, args, new BudgetTracker(DEFAULTS.budget), cfg);
}
function hash(file) { return createHash('sha256').update(readFileSync(file)).digest('hex'); }
function planFor(dbFile, ledger, candidate = 'D0001', by = 'textHash') {
  return previewAction({ db: dbFile, ledger, candidate, by });
}
function activeFor(planId, ledger) { return confirmAction({ plan: planId, ledger }); }

test('纯出口折叠：保留第一位、只计本次可见成员、不改输入与顺序', () => {
  const input = [
    { entryId: 'a1', text: 'A', score: 9, clusterSize: 2 },
    { entryId: 'x1', text: 'X', score: 8 },
    { entryId: 'b1', text: 'A', score: 7 },
    { entryId: 'a2', text: 'A', score: 6 },
    { entryId: 'y1', text: 'Y', score: 5 },
  ];
  const rules = [{ actionId: 'A-AAAABBBBCCCC', entryIds: ['a1', 'b1', 'a2'] }];
  const out = applyApprovedFolds(input, rules);
  assert.deepEqual(out.map((x) => x.entryId), ['a1', 'x1', 'y1']);
  assert.equal(out[0].approvedFoldId, 'A-AAAABBBBCCCC');
  assert.equal(out[0].approvedFoldSize, 3);
  assert.equal(out[0].clusterSize, 4);
  assert.equal(out[0].score, 9);
  assert.equal(out[0].text, 'A');
  assert.equal(input[0].approvedFoldId, undefined);
  assert.equal(input[0].clusterSize, 2);
  assert.equal(input[2].approvedFoldId, undefined);
  assert.match(approvedFoldSuffix(out[0]), /已确认折叠同文·共4条/);
  assert.equal(approvedFoldSuffix(out[1]), '');
  // 只看到一个组员时绝不凭规则里的隐藏成员计数。
  const one = applyApprovedFolds([input[1], input[2]], rules);
  assert.deepEqual(one.map((x) => x.entryId), ['x1', 'b1']);
  assert.equal(one[1].approvedFoldId, undefined);
  assert.equal(one[1].clusterSize, undefined);
  // 没规则或重叠的坏规则原样返回，不抛、不改。
  assert.equal(applyApprovedFolds(input, []), input);
  assert.equal(applyApprovedFolds(input, [rules[0], { actionId: 'A-CCCCDDDDEEEE', entryIds: ['a2', 'y1'] }]), input);
});

test('参数与候选条件：必须跨会话、alive、会话完整；命令默认不碰账本', () => {
  const hint = parseArgs(['confirm', '--plan', 'P-1234567890AB', '--ledger=x.json']);
  assert.equal(hint.command, 'confirm');
  assert.equal(hint.ledger, 'x.json');
  assert.equal(parseArgs(['--help']).command, 'help');
  assert.equal(parseArgs(['list', '--json']).json, true);
  assert.throws(() => parseArgs(['preview']), /需要 --candidate/);
  assert.throws(() => parseArgs(['confirm', '--plan', 'bad']), /计划编号/);
  assert.throws(() => parseArgs(['revoke', '--action', 'A-1234567890AB']), /需要 --reason/);
  assert.throws(() => parseArgs(['list', '--candidate', 'D0001']), /不接受/);
  assert.throws(() => parseArgs(['preview', '--bogus']), /未识别参数/);
  const base = { by: 'textHash', size: 2, sessionCount: 2, disposition: { code: 'defer' }, entries: [
    { entryId: 'e1', sessionId: 's1', tombstone: false }, { entryId: 'e2', sessionId: 's2', tombstone: false },
  ] };
  assert.deepEqual(checkActionableGroup(base).entryIds, ['e1', 'e2']);
  assert.throws(() => checkActionableGroup({ ...base, sessionCount: 1, entries: [{ entryId: 'e1', sessionId: 's1', tombstone: false }, { entryId: 'e2', sessionId: 's1', tombstone: false }] }), /只处理跨会话/);
  assert.throws(() => checkActionableGroup({ ...base, entries: [{ ...base.entries[0], tombstone: true }, base.entries[1]] }), /墓碑/);
  assert.throws(() => checkActionableGroup({ ...base, entries: [{ ...base.entries[0], sessionId: '' }, base.entries[1]] }), /会话信息不完整/);
});

test('账本：校验、先备份再原子改、坏账不乱修也不生效', () => {
  const ledger = join(tmp, 'state', 'duplicate-actions.json');
  assert.equal(readDuplicateLedger(ledger).exists, false);
  const p = { planId: 'P-1234567890AB', createdAt: '2026-12-27T13:00:00.000Z', dbPath: join(tmp, 'frames.db'), candidateId: 'D0001', by: 'textHash', entryIds: ['e1', 'e2'], size: 2, sessionCount: 2 };
  assert.equal(validateDuplicateLedger(emptyDuplicateLedger()).ok, true);
  const added = mutateDuplicateLedger(ledger, (doc) => { doc.pending.push(p); return { changed: true, value: { added: true } }; });
  assert.equal(added.added, true);
  assert.equal(readDuplicateLedger(ledger).doc.pending.length, 1);
  mutateDuplicateLedger(ledger, (doc) => { doc.pending[0].size = 2; doc.pending[0].entryIds = ['e1', 'e2']; return { changed: true, value: {} }; });
  const backupDir = join(dirname(ledger), 'duplicate-actions.json.backups');
  assert.equal(readdirSync(backupDir).filter((n) => n.endsWith('.json')).length >= 1, true, '每次真实改写前留旧账备份');
  // 直接构造重叠 active，validator 拒绝整本。
  const now = new Date().toISOString();
  const action = (id) => ({ actionId: id, planId: 'P-' + id.slice(2), createdAt: now, actor: 'owner', scope: ['list', 'find'], kind: 'fold-exact-duplicates', dbPath: join(tmp, 'frames.db'), by: 'textHash', entryIds: ['e1', 'e2'], size: 2, sessionCount: 2, status: 'active', events: [{ type: 'confirmed', at: now, actor: 'owner' }] });
  const bad = emptyDuplicateLedger();
  bad.actions = [action('A-111122223333'), action('A-444455556666')];
  assert.equal(validateDuplicateLedger(bad).ok, false);
  assert.match(validateDuplicateLedger(bad).error, /重叠/);
  const missingDb = emptyDuplicateLedger(); missingDb.actions = [{ ...action('A-777788889999'), dbPath: '' }];
  assert.equal(validateDuplicateLedger(missingDb).ok, false);
  assert.match(validateDuplicateLedger(missingDb).error, /数据库路径/);
  const future = emptyDuplicateLedger(); future.version = 2;
  assert.equal(validateDuplicateLedger(future).ok, false);
  // 损坏 JSON：读拒绝、改拒绝，原字节不动。
  const corrupt = '{"version":1,"pending":' + 'not-json';
  writeFileSync(ledger, corrupt, 'utf8');
  assert.equal(readDuplicateLedger(ledger).ok, false);
  assert.throws(() => mutateDuplicateLedger(ledger, (doc) => { doc.pending = []; return { changed: true, value: {} }; }), /JSON 损坏/);
  assert.equal(readFileSync(ledger, 'utf8'), corrupt);
  // 长操作持锁超过年龄阈值：写入进程还活着时，别的操作不得按 mtime 抢锁。
  const lockLedger = join(tmp, 'state', 'lock-owner.json'); const lockFile = lockLedger + '.lock';
  let nestedBlocked = false;
  const live = mutateDuplicateLedger(lockLedger, () => {
    const past = new Date(Date.now() - 120000); utimesSync(lockFile, past, past);
    assert.throws(() => mutateDuplicateLedger(lockLedger, () => ({ changed: true, value: {} }), { lockTimeoutMs: 90 }), /正被另一项操作占用/);
    nestedBlocked = true;
    return { changed: false, value: { done: true } };
  }, { lockTimeoutMs: 800 });
  assert.equal(live.done, true); assert.equal(nestedBlocked, true);
  assert.equal(existsSync(lockFile), false, '持锁者完成后仍会正常释放');
  // 只有确认锁记录的进程已经不在，旧的遗留锁才可被下一次操作清理。
  const dead = spawnSync(process.execPath, ['-e', ''], { windowsHide: true });
  assert.equal(dead.status, 0); const deadPid = dead.pid;
  writeFileSync(lockFile, JSON.stringify({ pid: deadPid, startedAt: new Date().toISOString(), token: 'dead-owner' }));
  const past = new Date(Date.now() - 120000); utimesSync(lockFile, past, past);
  const reclaimed = mutateDuplicateLedger(lockLedger, (doc) => { doc.updatedAt = doc.updatedAt; return { changed: false, value: { reclaimed: true } }; }, { lockTimeoutMs: 3000 });
  assert.equal(reclaimed.reclaimed, true); assert.equal(existsSync(lockFile), false, '死进程遗留锁可恢复且本次完成后释放');
});

test('预演只写待确认：不改库、只输出原话到当次报告、账本不含原话/哈希/归一正文', () => {
  const f = makeDb();
  const secretRow = f.db.prepare('SELECT textHash, textNorm FROM entries WHERE text = ? LIMIT 1').get(DUP);
  const ledger = join(tmp, 'state', 'c-ledger.json');
  const before = hash(f.file);
  const first = planFor(f.file, ledger);
  assert.equal(first.effective, false);
  assert.equal(first.alreadyPending, false);
  assert.match(first.plan.planId, /^P-[A-F0-9]{12}$/);
  assert.equal(first.report.group.entries.length, 2);
  const raw = readFileSync(ledger, 'utf8');
  assert.equal(raw.includes(DUP), false, '账本不得存原话');
  assert.equal(raw.includes(secretRow.textHash), false, '账本不存正文指纹');
  assert.equal(raw.includes(secretRow.textNorm), false, '账本不存归一正文');
  for (const e of first.report.group.entries) assert.equal(raw.includes(e.entryId), true, '活跃规则需要精确条目编号（编号本身可能带会话前缀）');
  assert.equal(raw.includes('"sessionId"'), false, '账本不另存会话字段或对话正文');
  const got = readDuplicateLedger(ledger); assert.equal(got.ok, true); assert.equal(got.doc.actions.length, 0); assert.equal(got.doc.pending.length, 1);
  const again = planFor(f.file, ledger);
  assert.equal(again.alreadyPending, true); assert.equal(again.refreshed, false); assert.equal(again.plan.planId, first.plan.planId);
  assert.equal(readDuplicateLedger(ledger).doc.pending.length, 1);
  assert.equal(hash(f.file), before, 'preview 不写帧库');
  const backupDir = join(tmp, 'state', 'c-ledger.json.backups');
  assert.equal(existsSync(backupDir), false, '新账本及无改动的重复预演不造备份');
  // 库会继续增长/会话归属可能被修正：同一成员组再次点名预演时，待确认快照
  // 必须能刷新候选编号/会话数，否则旧计划会永久确认不了；刷新仍不生效。
  const staleDoc = JSON.parse(readFileSync(ledger, 'utf8'));
  staleDoc.pending[0].candidateId = 'D9999'; staleDoc.pending[0].sessionCount = 3;
  staleDoc.pending[0].createdAt = '2026-12-27T13:00:00.000Z';
  writeFileSync(ledger, JSON.stringify(staleDoc, null, 2) + '\n');
  const refreshed = planFor(f.file, ledger);
  assert.equal(refreshed.plan.planId, first.plan.planId); assert.equal(refreshed.alreadyPending, true); assert.equal(refreshed.refreshed, true);
  assert.equal(refreshed.plan.candidateId, 'D0001'); assert.equal(refreshed.plan.sessionCount, 2);
  assert.notEqual(refreshed.plan.createdAt, '2026-12-27T13:00:00.000Z');
  const afterRefresh = readDuplicateLedger(ledger); assert.equal(afterRefresh.doc.pending.length, 1); assert.equal(afterRefresh.doc.actions.length, 0);
  assert.equal(existsSync(backupDir), true, '刷新已有待确认快照前留备份');
  assert.match(renderPreview(refreshed), /按当前快照刷新/);
  assert.equal(hash(f.file), before, '刷新仍不写帧库');
  assert.match(renderPreview(first), /尚未生效/);
  assert.match(renderPreview(first), /confirm --plan/);
});

test('确认后仅 list/find 折叠：total/页、原文仍可读、quote 不变；撤回立即恢复', () => {
  const f = makeDb();
  const root = tmp; const ledger = duplicateActionsFile(root); // 与运行期默认同路径：<data root>/duplicate-actions.json
  const cfg = cfgFor(root);
  const list0 = run(f.db, 'list', {}, cfg);
  const find0 = run(f.db, 'find', { query: DUP }, cfg);
  assert.equal(list0.total, 4);
  assert.equal(find0.ok, true); assert.equal(find0.total, 2); assert.equal(find0.hits.length, 2);
  const ids0 = find0.hits.map((h) => h.entryId);
  const quote0 = run(f.db, 'quote', { query: DUP }, cfg);
  assert.equal(quote0.total, 2);
  const pv = planFor(f.file, ledger); assert.equal(pv.effective, false);
  // 只有待确认计划时，不生效。
  const listPending = run(f.db, 'list', {}, cfg);
  const findPending = run(f.db, 'find', { query: DUP }, cfg);
  assert.equal(listPending.total, 4); assert.equal(findPending.total, 2);
  assert.doesNotMatch(listPending.text, /已确认折叠同文/);
  assert.equal(loadRules(f.db, root).length, 0);
  const cf = activeFor(pv.plan.planId, ledger);
  assert.equal(cf.effective, true); assert.equal(cf.alreadyConfirmed, false);
  assert.match(cf.action.actionId, /^A-[A-F0-9]{12}$/);
  assert.equal(loadRules(f.db, root).length, 1);
  const list1 = run(f.db, 'list', {}, cfg);
  const find1 = run(f.db, 'find', { query: DUP }, cfg);
  // 未注入 loader 时不读账本（fail-closed）；注入 loader 抛错也不影响检索。
  assert.equal(run(f.db, 'list', {}, { paths: cfg.paths, features: cfg.features }).total, 4);
  assert.deepEqual(loadApprovedFoldRules(f.db, root), []);
  assert.deepEqual(loadApprovedFoldRules(f.db, root, () => { throw new Error('loader 坏') }), []);
  assert.equal(list1.total, 3, '四条目录结果折掉一条重复，总数和页都一致');
  assert.equal(list1.hits, 3);
  assert.equal(find1.total, 1); assert.equal(find1.hits.length, 1);
  assert.equal(find1.hits[0].entryId, find0.hits[0].entryId);
  assert.equal(find1.topScore, find0.topScore); assert.equal(find1.tailScore, find1.topScore);
  assert.equal(find1.hits[0].approvedFoldId, cf.action.actionId);
  assert.equal(find1.hits[0].approvedFoldSize, 2);
  assert.equal(find1.hits[0].clusterSize, 2);
  assert.match(find1.text, /已确认折叠同文·共2条/);
  assert.match(list1.text, /已确认折叠同文·共2条/);
  const shown1 = find0.hits[0].entryId; const hidden = ids0.find((id) => id !== shown1);
  assert.equal(find1.text.includes(hidden), false, '被折的高分以下重复不再单独露出');
  assert.equal(list1.text.split('\n').filter((l) => ids0.some((id) => l.includes(id))).length, 1, 'list 也只保留一条并显示同文折叠');
  assert.equal(list1.text.split('\n').filter((l) => l.includes('已确认折叠同文')).length, 1);
  // 非 list/find 路径原样：quote 仍两条、read 仍可单独核对被折条目。
  const quote1 = run(f.db, 'quote', { query: DUP }, cfg);
  assert.equal(quote1.total, quote0.total);
  assert.equal(quote1.text.includes(hidden), true);
  const readHidden = run(f.db, 'read', { entry: hidden }, cfg);
  assert.equal(readHidden.ok, true); assert.match(readHidden.text, new RegExp(DUP));
  // 同一规则在只看见一个成员时绝不能折或露出隐藏数量（裁决先于折叠）。
  const oneVisible = search(f.db, DUP, {
    limit: 10, approvedFoldRules: loadRules(f.db, root),
    visible: (cand) => cand.entryId === find0.hits[0].entryId,
  });
  assert.equal(oneVisible.total, 1);
  assert.equal(oneVisible.hits[0].approvedFoldSize, undefined);
  assert.equal(oneVisible.hits[0].approvedFoldId, undefined);
  // 幂等重复确认：不增动作、不改动作 ID。
  const cf2 = activeFor(pv.plan.planId, ledger);
  assert.equal(cf2.alreadyConfirmed, true); assert.equal(cf2.action.actionId, cf.action.actionId);
  assert.equal(readDuplicateLedger(ledger).doc.actions.length, 1);
  assert.equal(listActions({ ledger }).counts.active, 1);
  // 撤回：active 清零、历史保留，下一次查询恢复与最初完全相同。
  const rv = revokeAction({ action: cf.action.actionId, reason: '测试撤回：\n不再需要折叠', ledger });
  assert.equal(rv.alreadyRevoked, false); assert.equal(rv.action.status, 'revoked');
  assert.equal(loadRules(f.db, root).length, 0);
  const list2 = run(f.db, 'list', {}, cfg); const find2 = run(f.db, 'find', { query: DUP }, cfg);
  assert.equal(list2.total, list0.total); assert.equal(find2.total, find0.total); assert.equal(find2.topScore, find0.topScore);
  assert.deepEqual(find2.hits.map((h) => h.entryId), ids0);
  assert.doesNotMatch(find2.text, /已确认折叠同文/); assert.doesNotMatch(list2.text, /已确认折叠同文/);
  assert.equal(list2.text, list0.text);
  const rv2 = revokeAction({ action: cf.action.actionId, reason: '再次点了一次', ledger });
  assert.equal(rv2.alreadyRevoked, true);
  const saved = readDuplicateLedger(ledger).doc.actions[0];
  assert.equal(saved.status, 'revoked'); assert.equal(saved.events.length, 2); assert.match(saved.revokeReason, /不再需要折叠/);
  assert.equal(run(f.db, 'read', { entry: hidden }, cfg).ok, true, '整个确认、撤回过程均未删改原文');
});

test('过期与重叠护栏：分组变化后旧计划不能确认；已有生效动作时同组不能再确认/预演', () => {
  const f = makeDb(); const root = tmp; const ledger = duplicateActionsFile(root); const cfg = cfgFor(root);
  const pv = planFor(f.file, ledger);
  // 新增一个同文条目 → 组变大，旧计划过期。
  ingestSession(f.db, rawSession('session_ZXCV_3333', DUP, '丙回答也无关', TS + 18000));
  assert.throws(() => activeFor(pv.plan.planId, ledger), /已经变化|已过期|未确认/);
  assert.equal(readDuplicateLedger(ledger).doc.actions.length, 0);
  assert.equal(run(f.db, 'list', {}, cfg).total, 6, '未确认时不生效（三次会话共六条目录）');
  // 重新预演三人的组并确认；再用旧两计划确认仍应失败（不匹配或重叠），不能多出动作。
  const pv3 = planFor(f.file, ledger); assert.notEqual(pv3.plan.planId, pv.plan.planId);
  const cf = activeFor(pv3.plan.planId, ledger); assert.equal(cf.action.size, 3);
  const list1 = run(f.db, 'list', {}, cfg); const find1 = run(f.db, 'find', { query: DUP }, cfg);
  assert.equal(list1.total, 4); assert.equal(find1.total, 1);
  assert.throws(() => activeFor(pv.plan.planId, ledger), /已经变化|已过期|未确认/);
  assert.throws(() => planFor(f.file, ledger), /已有生效确认/);
  assert.equal(readDuplicateLedger(ledger).doc.actions.length, 1);
  revokeAction({ action: cf.action.actionId, reason: '撤回后重新选择', ledger });
  const pvNew = planFor(f.file, ledger); // 现在可重新预演，旧 revoke 不阻止新动作。
  assert.equal(pvNew.plan.size, 3);
});

test('运行期 fail-closed：账本损坏、成员被改/墓碑或变非跨会话时都不折，其他结果不动', () => {
  const f = makeDb(); const root = tmp; const ledger = duplicateActionsFile(root); const cfg = cfgFor(root);
  const pv = planFor(f.file, ledger); const cf = activeFor(pv.plan.planId, ledger);
  assert.equal(loadRules(f.db, root).length, 1);
  const ids = f.db.prepare("SELECT entryId, sessionId FROM entries WHERE text = ? ORDER BY entryId").all(DUP).map((r) => r.entryId);
  assert.equal(ids.length, 2);
  const originalHash = f.db.prepare('SELECT textHash FROM entries WHERE entryId = ?').get(ids[1]).textHash;
  // 改掉一个成员的指纹 → 规则当前不再成立。
  f.db.prepare('UPDATE entries SET textHash = ? WHERE entryId = ?').run('TAMPERED_HASH', ids[1]);
  assert.equal(loadRules(f.db, root).length, 0);
  assert.equal(run(f.db, 'find', { query: DUP }, cfg).total, 2);
  const dormant = confirmAction({ plan: pv.plan.planId, ledger });
  assert.equal(dormant.alreadyConfirmed, true); assert.equal(dormant.effective, false, '重复确认不能凭旧成功就报生效');
  assert.match(renderConfirm(dormant), /不能生效/); assert.doesNotMatch(renderConfirm(dormant), /下一次 list \/ find 起按当前账本生效/);
  f.db.prepare('UPDATE entries SET textHash = ? WHERE entryId = ?').run(originalHash, ids[1]);
  assert.equal(loadRules(f.db, root).length, 1, '指纹恢复后又可按账本生效');
  const again = confirmAction({ plan: pv.plan.planId, ledger });
  assert.equal(again.alreadyConfirmed, true); assert.equal(again.effective, true); assert.match(renderConfirm(again), /此前已经生效/);
  // 显式墓碑一个成员 → 规则失效（不会悄悄只折剩余成员）。
  f.db.prepare('UPDATE entries SET tombstone = 1 WHERE entryId = ?').run(ids[1]);
  assert.equal(loadRules(f.db, root).length, 0);
  assert.equal(confirmAction({ plan: pv.plan.planId, ledger }).effective, false);
  // 恢复此成员再验证账本损坏：直接破坏 JSON，运行期不抛，按未折处理。
  f.db.prepare('UPDATE entries SET tombstone = 0 WHERE entryId = ?').run(ids[1]);
  assert.equal(loadRules(f.db, root).length, 1);
  writeFileSync(ledger, '{broken', 'utf8');
  assert.deepEqual(loadRules(f.db, root), []);
  const after = run(f.db, 'find', { query: DUP }, cfg); assert.equal(after.ok, true); assert.equal(after.total, 2); assert.doesNotMatch(after.text, /已确认折叠同文/);
  // 仅只读查看/失败操作不覆盖坏账本。
  assert.equal(main(['list', '--ledger', ledger], { stdout: { write() {} }, stderr: { write() {} } }), 1);
  assert.equal(readFileSync(ledger, 'utf8'), '{broken');
});

test('CLI 输出与退出码：preview → confirm → list → revoke，JSON 可读且错误不改状态', () => {
  const f = makeDb(); const ledger = join(tmp, 'state', 'ledger.json'); const cfg = cfgFor(tmp);
  const out = () => ({ text: '', write(s) { this.text += s; } });
  const io = () => ({ stdout: out(), stderr: out() });
  let a = io(); assert.equal(main(['preview', '--db', f.file, '--ledger', ledger, '--candidate', 'D0001', '--json'], a), 0);
  const pv = JSON.parse(a.stdout.text); assert.equal(pv.effective, false); assert.match(pv.plan.planId, /^P-/);
  assert.equal(a.stderr.text, '');
  let bad = io(); assert.equal(main(['confirm', '--plan', 'P-000000000000', '--ledger', ledger, '--json'], bad), 1); assert.match(bad.stderr.text, /找不到待确认计划/);
  a = io(); assert.equal(main(['confirm', '--plan', pv.plan.planId, '--ledger', ledger, '--json'], a), 0);
  const cf = JSON.parse(a.stdout.text); assert.equal(cf.effective, true); assert.equal(cf.action.status, 'active');
  a = io(); assert.equal(main(['list', '--ledger', ledger, '--json'], a), 0); const ls = JSON.parse(a.stdout.text);
  assert.equal(ls.counts.active, 1); assert.equal(ls.counts.pending, 0); assert.equal(ls.actions[0].actionId, cf.action.actionId);
  assert.equal(JSON.stringify(ls).includes(DUP), false, '名单输出不带原话');
  a = io(); assert.equal(main(['revoke', '--action', cf.action.actionId, '--reason', '用户取消', '--ledger', ledger, '--json'], a), 0);
  assert.equal(JSON.parse(a.stdout.text).action.status, 'revoked');
  a = io(); assert.equal(main(['list', '--ledger', ledger, '--json'], a), 0);
  assert.deepEqual(JSON.parse(a.stdout.text).counts, { active: 0, revoked: 1, pending: 0 });
  bad = io(); assert.equal(main(['preview', '--db', f.file, '--ledger', ledger, '--candidate', 'D9999'], bad), 1);
  assert.match(bad.stderr.text, /候选清单失败|没有这个候选编号/);
  // 文本版也能独立读通，没有自动生效、没有把计划转成动作。
  assert.match(renderConfirm(cf), /已确认生效/);
  assert.match(renderRevoke({ alreadyRevoked: false, action: readDuplicateLedger(ledger).doc.actions[0] }), /已撤回/);
  assert.match(renderList(listActions({ ledger })), /已撤回/);
  assert.equal(listActions({ ledger }).counts.revoked, 1);
});

test('步骤1：--db / --data-dir 对四子命令统一，缺省账本随解析后的库文件目录；--ledger 仍可覆盖', () => {
  const dataDir = join(tmp, 'alt-data'); mkdirSync(dataDir, { recursive: true });
  const dbPath = join(dataDir, 'frames.db'); const store = openDb(dbPath); openStores.push(store);
  ingestSession(store.db, rawSession('session_ALT_1111', DUP + '统一账本', '甲回答无关', TS));
  ingestSession(store.db, rawSession('session_ALT_2222', DUP + '统一账本', '乙回答无关', TS + 9000));
  const ledger = join(dataDir, DUPLICATE_LEDGER_FILE);
  // 1) 解析器接受四子命令的 --db / --data-dir，不写入任何东西。
  assert.equal(parseArgs(['confirm', '--plan', 'P-000000000000', '--data-dir', dataDir]).dataDir, dataDir);
  assert.equal(parseArgs(['revoke', '--action', 'A-000000000000', '--reason', '测试', '--db', dbPath]).db, dbPath);
  assert.equal(parseArgs(['list', '--data-dir', dataDir]).dataDir, dataDir);
  assert.equal(parseArgs(['list', '--db', dbPath]).db, dbPath);
  // 2) preview 以 dataDir 指向库：账本默认落在这份库旁，不落临时根，也不写默认家目录。
  const pv = previewAction({ dataDir, candidate: 'D0001', by: 'textHash' });
  assert.equal(pv.effective, false); assert.equal(pv.ledgerFile, ledger);
  assert.equal(existsSync(ledger), true);
  assert.equal(existsSync(join(tmp, DUPLICATE_LEDGER_FILE)), false);
  // 3) 函数口：confirm 用 dataDir、list 用 --db，仍读同一账本。
  const cf = confirmAction({ dataDir, plan: pv.plan.planId });
  assert.equal(cf.ok, true); assert.equal(cf.effective, true); assert.equal(cf.ledgerFile, ledger);
  const ls1 = listActions({ db: dbPath });
  assert.equal(ls1.ledgerFile, ledger); assert.deepEqual(ls1.counts, { active: 1, revoked: 0, pending: 0 });
  // 4) revoke 用 dataDir，本身不带 --ledger 也能找到并撤回。
  const rv = revokeAction({ dataDir, action: cf.action.actionId, reason: '统一账本测试' });
  assert.equal(rv.ledgerFile, ledger); assert.equal(rv.action.status, 'revoked');
  assert.deepEqual(listActions({ dataDir }).counts, { active: 0, revoked: 1, pending: 0 });
  // 5) CLI：preview 用 --db，confirm / list / revoke 用 --data-dir 或 --db，不必传 --ledger。
  const out = () => ({ text: '', write(s) { this.text += s; } });
  const io = () => ({ stdout: out(), stderr: out() });
  let a = io(); assert.equal(main(['preview', '--db', dbPath, '--candidate', 'D0001', '--json'], a), 0);
  const pj = JSON.parse(a.stdout.text); assert.equal(pj.ledgerFile, ledger); assert.match(pj.plan.planId, /^P-/);
  a = io(); assert.equal(main(['confirm', '--data-dir', dataDir, '--plan', pj.plan.planId, '--json'], a), 0);
  const cj = JSON.parse(a.stdout.text); assert.equal(cj.ledgerFile, ledger); assert.equal(cj.effective, true);
  a = io(); assert.equal(main(['list', '--db', dbPath, '--json'], a), 0);
  const lj = JSON.parse(a.stdout.text); assert.equal(lj.ledgerFile, ledger); assert.deepEqual(lj.counts, { active: 1, revoked: 1, pending: 0 });
  a = io(); assert.equal(main(['revoke', '--db', dbPath, '--action', cj.action.actionId, '--reason', 'CLI统一账本', '--json'], a), 0);
  assert.equal(JSON.parse(a.stdout.text).ledgerFile, ledger);
  a = io(); assert.equal(main(['list', '--data-dir', dataDir, '--json'], a), 0);
  assert.deepEqual(JSON.parse(a.stdout.text).counts, { active: 0, revoked: 2, pending: 0 });
  assert.equal(readDuplicateLedger(ledger).doc.actions.length, 2);
  // 6) 帮助与说明写清四子命令统一。
  const help = renderHelp();
  assert.match(help, /四个子命令一致/);
  for (const name of ['confirm', 'revoke', 'list']) assert.match(help, new RegExp(name + ' .*\[--db <frames\.db> \| --data-dir <目录>\]'));
});

test('textNorm 口径也可确认；同会话原有折叠与跨会话确认折叠合并计数不双算', () => {
  // 1) textNorm：原话写法不同、归一后相同，可显式按 textNorm 预演并生效。
  {
    const file = join(tmp, 'norm.db'); const store = openDb(file); openStores.push(store);
    ingestSession(store.db, rawSession('session_NORM_1111', '海风 共有句子', '天回答', TS));
    ingestSession(store.db, rawSession('session_NORM_2222', '海风  共有句子  ', '地回答', TS + 9000));
    const rows = store.db.prepare('SELECT entryId, textNorm, textHash FROM entries WHERE text LIKE ? ORDER BY entryId').all('海风%');
    assert.equal(rows.length, 2); assert.equal(rows[0].textNorm, rows[1].textNorm);
    const ledger = duplicateActionsFile(tmp);
    const pv = previewAction({ db: file, ledger, candidate: 'D0001', by: 'textNorm' });
    assert.equal(pv.report.group.by, 'textNorm'); assert.equal(pv.plan.size, 2);
    const cf = confirmAction({ plan: pv.plan.planId, ledger }); assert.equal(cf.effective, true);
    const cfg = cfgFor(tmp);
    assert.equal(run(store.db, 'list', {}, cfg).total, 3);
    assert.match(run(store.db, 'list', {}, cfg).text, /已确认折叠同文·共2条/);
  }
  // 2) 同会话基线簇先折成一条(clusterSize=2)，再与另一会话成员做已确认折叠，最终共3条。
  {
    const file = join(tmp, 'cluster-plus-approved.db'); const store = openDb(file); openStores.push(store);
    const text = '琥珀同文合并计数';
    ingestSession(store.db, rawTwoSameUsers('session_MIX_1111', text, '甲回答无关', TS));
    ingestSession(store.db, rawSession('session_MIX_2222', text, '乙回答无关', TS + 9000));
    const ledger = duplicateActionsFile(tmp);
    const pv = previewAction({ db: file, ledger, candidate: 'D0001', by: 'textHash' });
    assert.equal(pv.report.group.size, 3); assert.equal(pv.report.group.sessionCount, 2);
    const cf = confirmAction({ plan: pv.plan.planId, ledger });
    const cfg = cfgFor(tmp);
    const res = run(store.db, 'find', { query: text }, cfg);
    assert.equal(res.total, 1); assert.equal(res.hits[0].approvedFoldId, cf.action.actionId);
    assert.equal(res.hits[0].approvedFoldSize, 2, '确认口径的是基线条目代表：两簇');
    assert.equal(res.hits[0].clusterSize, 3, '展示的共3条包含同会话原有折叠成员，不重复计也不漏计');
    assert.match(res.text, /已确认折叠同文·共3条/);
  }
});

test('R4-19 确认预览如实显示说话人差异：男人/女人同文组主人能知情', () => {
  const file = join(tmp, 'speakers.db'); const store = openDb(file); openStores.push(store);
  ingestSession(store.db, rawSession('session_ZXCV_1111', DUP, '甲回答无关内容', TS), {}, { ownerSpeaker: '男人' });
  ingestSession(store.db, rawSession('session_ZXCV_2222', DUP, '乙回答也无关', TS + 9000), {}, { ownerSpeaker: '女人' });
  const ledger = join(tmp, 'state', 'speaker-ledger.json');
  const dbBefore = hash(file);
  const pv = previewAction({ db: file, ledger, candidate: 'D0001', by: 'textHash' });
  assert.equal(pv.report.group.size, 2);
  assert.deepEqual(pv.report.group.entries.map((e) => e.speaker), ['男人', '女人']);
  const out = renderPreview(pv);
  assert.match(out, /组内说话人\/角色不一致（说话人不同）/);
  assert.match(out, /说话人 男人｜女人/);
  assert.match(out, /\[1\][^\n]*\n    说话人 男人 · 角色 inbound · 身份 owner · 来源 user/);
  assert.match(out, /\[2\][^\n]*\n    说话人 女人 · 角色 inbound · 身份 owner · 来源 user/);
  assert.match(out, /同文不等于同一人/);
  // 只进本次 --show / preview 的标准输出和数据返回，不写账本、不改库（账本仍只有编号）。
  const rawLedger = readFileSync(ledger, 'utf8');
  assert.equal(rawLedger.includes('男人'), false);
  assert.equal(rawLedger.includes(DUP), false);
  const ledgerDoc = JSON.parse(rawLedger);
  assert.equal(Object.keys(ledgerDoc.pending[0]).includes('speaker'), false, '账本待确认计划不新增说话人字段');
  assert.equal(/男人|女人|说话人/.test(rawLedger), false, '账本不存姓名与原话');
  assert.equal(hash(file), dbBefore, 'preview 不改帧库');
  // 无 speaker 值时不能装作同一人：明确未记录，并仍按角色/身份/来源展示差异。
  const f = makeDb();
  const pv2 = previewAction({ db: f.file, ledger: join(tmp, 'state', 'nospeaker-ledger.json'), candidate: 'D0001', by: 'textHash' });
  assert.equal(pv2.report.group.entries.every((e) => e.speaker === ''), true);
  const out2 = renderPreview(pv2);
  assert.match(out2, /说话人 未记录/);
  assert.match(out2, /候选数据没有 speaker 值，只能按角色\/身份\/来源区分/);
  const row = f.db.prepare('SELECT entryId FROM entries WHERE text = ? ORDER BY ts LIMIT 1').get(DUP);
  f.db.prepare("UPDATE entries SET identity = 'heard' WHERE entryId = ?").run(row.entryId);
  const pv3 = previewAction({ db: f.file, ledger: join(tmp, 'state', 'nospeaker-ledger.json'), candidate: 'D0001', by: 'textHash' });
  assert.match(renderPreview(pv3), /组内说话人\/角色不一致（身份不同）/);
  assert.match(renderPreview(pv3), /身份 heard｜owner/);
});
