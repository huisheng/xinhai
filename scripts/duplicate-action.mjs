#!/usr/bin/env node
import './hub-store-port.mjs'
/**
 * 重复治理阶段 C — 主人逐组预演、确认、撤回的本机入口。
 *
 * 用法：
 *   node scripts/duplicate-action.mjs preview  --candidate D0001 [--by textHash|textNorm] [--db <frames.db> | --data-dir <目录>] [--ledger <账本>] [--json]
 *   node scripts/duplicate-action.mjs confirm  --plan P-XXXXXXXXXXXX [--db <frames.db> | --data-dir <目录>] [--ledger <账本>] [--json]
 *   node scripts/duplicate-action.mjs revoke   --action A-XXXXXXXXXXXX --reason "..." [--db <frames.db> | --data-dir <目录>] [--ledger <账本>] [--json]
 *   node scripts/duplicate-action.mjs list     [--db <frames.db> | --data-dir <目录>] [--ledger <账本>] [--json]
 *
 * 默认账本统一为解析后库文件所在目录的 duplicate-actions.json（四个子命令一致），--ledger 可显式覆盖。
 * 边界：只把精确条目编号与动作元数据写入该账本；
 * 不保存原话、归一正文或内部哈希，不改 frames.db 的条目。只有后端的 confirm 才让
 * 规则生效；运行期只影响 list/find 出口，quote/read 与原文不变。撤回保留历史，
 * 下一查询立即恢复原样。没有自动确认、自动选择候选、自动执行或自动删除。
 */
import { existsSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { fileURLToPath } from 'node:url';
import { inspectCandidateBox, groupPeople, renderPeopleNotice } from './memory-candidates.mjs';
import { defaultDataDir, DEFAULT_DB_FILE } from './memory-health.mjs';
import { ruleStillHolds } from '../lib/hub/scan/approved-fold.js';
import {
  DUPLICATE_LEDGER_FILE, DUPLICATE_METHODS, DUPLICATE_SCOPE,
  duplicateActionsFile, readDuplicateLedger, mutateDuplicateLedger, newDuplicateId,
} from '../lib/governance/duplicate-actions.js';

export const COMMANDS = Object.freeze(['preview', 'confirm', 'revoke', 'list']);
const PLAN_RE = /^P-[A-F0-9]{8,32}$/;
const ACTION_RE = /^A-[A-F0-9]{8,32}$/;
const CANDIDATE_RE = /^D\d{4,}$/;

function normalizeBy(value) {
  const v = value === undefined || value === null ? 'textHash' : String(value);
  if (!DUPLICATE_METHODS.includes(v)) throw new Error('--by 只收 textHash 或 textNorm');
  return v;
}

function normalizeCandidate(value) {
  const v = String(value ?? '');
  if (!CANDIDATE_RE.test(v)) throw new Error('候选编号形如 D0001');
  return v;
}

export function normalizeReason(value) {
  const text = String(value ?? '').replace(/[\r\n\t]+/g, ' ').replace(/\s+/g, ' ').trim();
  if (!text) throw new Error('撤回要写一个原因（--reason）');
  if (text.length > 200) throw new Error('撤回原因最多 200 字');
  return text;
}

/** 只解析命令行；不读库、不写账。 */
export function parseArgs(argv = []) {
  if (!Array.isArray(argv)) throw new Error('参数必须是数组');
  if (argv.length === 0 || argv[0] === '--help' || argv[0] === '-h') return { command: 'help', help: true, json: false };
  const command = argv[0];
  if (!COMMANDS.includes(command)) throw new Error('未识别命令：' + command + '（可用 preview / confirm / revoke / list）');
  const out = { command, help: false, json: false, db: null, dataDir: null, ledger: null, candidate: null, by: 'textHash', plan: null, action: null, reason: null };
  const given = new Set();
  const take = (i, flag) => {
    const value = argv[i];
    if (value === undefined || value.startsWith('--')) throw new Error(flag + ' 缺少值');
    return value;
  };
  const booleanFlags = new Set(['--json', '--help', '-h']);
  const valueFlags = new Set(['--db', '--data-dir', '--ledger', '--candidate', '--by', '--plan', '--action', '--reason']);
  for (let i = 1; i < argv.length; i++) {
    let raw = argv[i];
    let value = null;
    let inline = false;
    const eq = raw.indexOf('=');
    if (eq > 0 && raw.startsWith('--')) { value = raw.slice(eq + 1); raw = raw.slice(0, eq); inline = true; }
    if (booleanFlags.has(raw)) {
      if (inline) throw new Error(raw + ' 不带值');
      if (raw === '--json') out.json = true;
      else out.help = true;
      continue;
    }
    if (!valueFlags.has(raw)) throw new Error('未识别参数：' + raw);
    if (!inline) value = take(++i, raw);
    if (raw !== '--reason' && value.startsWith('--')) throw new Error(raw + ' 缺少值');
    if (value === '') throw new Error(raw + ' 缺少值');
    given.add(raw);
    if (raw === '--db') out.db = value;
    else if (raw === '--data-dir') out.dataDir = value;
    else if (raw === '--ledger') out.ledger = value;
    else if (raw === '--candidate') out.candidate = normalizeCandidate(value);
    else if (raw === '--by') out.by = normalizeBy(value);
    else if (raw === '--plan') { if (!PLAN_RE.test(value)) throw new Error('计划编号形如 P-XXXXXXXXXXXX'); out.plan = value; }
    else if (raw === '--action') { if (!ACTION_RE.test(value)) throw new Error('动作编号形如 A-XXXXXXXXXXXX'); out.action = value; }
    else if (raw === '--reason') out.reason = normalizeReason(value);
  }
  if (out.help) return out;
  const allowed = {
    preview: new Set(['--db', '--data-dir', '--ledger', '--candidate', '--by']),
    confirm: new Set(['--db', '--data-dir', '--ledger', '--plan']),
    revoke: new Set(['--db', '--data-dir', '--ledger', '--action', '--reason']),
    list: new Set(['--db', '--data-dir', '--ledger']),
  }[command];
  for (const flag of given) if (!allowed.has(flag)) throw new Error(command + ' 不接受 ' + flag);
  if (command === 'preview' && !out.candidate) throw new Error('preview 需要 --candidate D0001（先只读看候选清单再点名）');
  if (command === 'confirm' && !out.plan) throw new Error('confirm 需要 --plan P-...（先 preview 取得计划编号）');
  if (command === 'revoke' && !out.action) throw new Error('revoke 需要 --action A-...');
  if (command === 'revoke' && !out.reason) throw new Error('revoke 需要 --reason 说明为什么撤回');
  return out;
}

function psQuote(text) { return "'" + String(text).replace(/'/g, "''") + "'"; }
function cliBase(ledger, args) { return 'node scripts/duplicate-action.mjs ' + args + ' --ledger ' + psQuote(ledger); }
function defaultLedgerForDb(dbPath) { return join(dirname(resolve(dbPath)), DUPLICATE_LEDGER_FILE); }
function resolveDbPath(args) { return resolve(args.db || join(args.dataDir || defaultDataDir(), DEFAULT_DB_FILE)); }
function resolveLedgerFile(args) { return args.ledger ? resolve(args.ledger) : defaultLedgerForDb(resolveDbPath(args)); }

export function renderHelp() {
  return [
    '重复治理阶段 C · 逐组预演 → 明确确认 → 可撤回（不会自动执行）',
    '',
    '用法：node scripts/duplicate-action.mjs <preview|confirm|revoke|list> [选项]',
    '',
    'preview --candidate D0001 [--by textHash|textNorm] [--db <frames.db> | --data-dir <目录>] [--ledger <账本>] [--json]',
    '    显示该候选的原话、时间、会话与说话人/角色差异；写一条待确认计划（不影响查询、尚未生效）。',
    'confirm --plan P-... [--db <frames.db> | --data-dir <目录>] [--ledger <账本>] [--json]',
    '    重新核对候选没有变化后，才让动作生效。重复 confirm 同一计划是幂等的，并会重新报当前是否实际可折叠。',
    'revoke --action A-... --reason "..." [--db <frames.db> | --data-dir <目录>] [--ledger <账本>] [--json]',
    '    撤回已确认动作，保留历史；下一次 list/find 立即恢复。',
    'list [--db <frames.db> | --data-dir <目录>] [--ledger <账本>] [--json]',
    '    查看生效中、已撤回的动作与待确认计划。',
    '',
    '作用范围只有 list / find 的结果出口：确认过的跨会话完全重复只保留最先出现的一条。',
    '不改原始条目，不删原文；quote / read 等仍可按原条目核对。账本不存原话、正文或哈希。',
    '只接受当前跨会话、未墓碑、会话信息完整的完全重复候选；同会话不走这里，近重复不处理。',
    '默认库：~/.dsh-fish/xinhai/frames.db；默认账本：解析后库文件所在目录的 duplicate-actions.json（四个子命令一致）；--ledger 可显式覆盖。',
    '退出码：成功 0；参数错、候选不可确认、计划过期/未知或账本损坏 1。',
    '',
  ].join('\n');
}

/** 只有跨会话、alive、成员信息完整的完全重复候选才可进入阶段 C。 */
export function checkActionableGroup(group) {
  if (!group || !Array.isArray(group.entries)) throw new Error('候选组没有可核对的内容');
  if (!DUPLICATE_METHODS.includes(group.by)) throw new Error('候选口径不受支持');
  if (group.entries.length !== group.size) throw new Error('候选组成员数与快照不一致');
  if (group.entries.some((e) => e && e.tombstone === true)) throw new Error('候选含墓碑条目（已撤回），阶段 C 不接受；请只对未墓碑候选操作');
  const ids = group.entries.map((e) => e && e.entryId);
  if (ids.some((id) => typeof id !== 'string' || id === '') || new Set(ids).size !== ids.length) throw new Error('候选组成员编号不完整或重复');
  const sessions = group.entries.map((e) => String(e.sessionId ?? '').trim());
  if (sessions.some((sid) => !sid)) throw new Error('会话信息不完整，不能确认出口折叠');
  const unique = new Set(sessions);
  if (!(Number(group.sessionCount) >= 2) || unique.size < 2) throw new Error('阶段 C 只处理跨会话完全重复；同会话重复已有出口折叠规则，不在这里确认');
  if (!group.disposition || group.disposition.code !== 'defer') throw new Error('候选倾向不是待议（跨会话），不提供确认');
  return { entryIds: ids.slice().sort(), size: ids.length, sessionCount: unique.size };
}

function activeOverlap(doc, ids) {
  const wanted = new Set(ids);
  return doc.actions.find((a) => a.status === 'active' && a.entryIds.some((id) => wanted.has(id))) || null;
}

function actionEffectNow(action) {
  if (!action || action.status !== 'active' || typeof action.dbPath !== 'string') return false;
  let db = null;
  try {
    if (!existsSync(action.dbPath)) return false;
    db = new DatabaseSync(action.dbPath, { readOnly: true });
    return ruleStillHolds(db, action);
  } catch { return false; } finally { if (db) { try { db.close(); } catch { /* ignore */ } } }
}

/** 预演：只读候选原话到标准输出，写一条 pending（不参加运行期折叠）。 */
export function previewAction(args) {
  const dbPath = resolveDbPath(args);
  const ledgerFile = resolveLedgerFile(args);
  const report = inspectCandidateBox(dbPath, { by: args.by, includeTombstones: false, show: args.candidate });
  if (!report.measured || !report.group) throw new Error('候选清单未测，不能预演：' + (report.warnings || []).join('；'));
  const checked = checkActionableGroup(report.group);
  const out = mutateDuplicateLedger(ledgerFile, (doc) => {
    const overlap = activeOverlap(doc, checked.entryIds);
    if (overlap) throw new Error('已有生效确认 ' + overlap.actionId + ' 覆盖本候选（或其中部分）；请先撤回原动作，或重新 preview。');
    const same = doc.pending.find((p) => p.dbPath === report.database && p.by === report.group.by && p.size === checked.size
      && p.entryIds.slice().sort().join('\u0000') === checked.entryIds.join('\u0000'));
    const now = new Date().toISOString();
    if (same) {
      // 编号或会话数会随库增长/修复变化：同一成员组再次明确点名预演时，
      // 只刷新待确认快照字段，仍复用同一计划，不新增也不让它因此确认。
      const stale = same.candidateId !== report.group.id || same.sessionCount !== checked.sessionCount;
      if (stale) {
        same.candidateId = report.group.id;
        same.sessionCount = checked.sessionCount;
        same.createdAt = now;
        return { changed: true, value: { plan: same, alreadyPending: true, refreshed: true } };
      }
      return { changed: false, value: { plan: same, alreadyPending: true, refreshed: false } };
    }
    const used = new Set(doc.pending.map((p) => p.planId).concat(doc.actions.map((a) => a.planId)));
    const plan = {
      planId: newDuplicateId('P', used), createdAt: now, dbPath: report.database,
      candidateId: report.group.id, by: report.group.by, entryIds: checked.entryIds, size: checked.size, sessionCount: checked.sessionCount,
    };
    doc.pending.push(plan);
    return { changed: true, value: { plan, alreadyPending: false, refreshed: false } };
  });
  return { ok: true, effective: false, ledgerFile, backup: out && out.backup || null, plan: out.plan, alreadyPending: !!out.alreadyPending, refreshed: !!out.refreshed, report };
}

/** 明确确认：锁内重新读库、再验候选没变、无重叠才加入 active；同计划重复确认幂等。 */
export function confirmAction(args) {
  const ledgerFile = resolveLedgerFile(args);
  const out = mutateDuplicateLedger(ledgerFile, (doc) => {
    const existing = doc.actions.find((a) => a.planId === args.plan);
    if (existing) return { changed: false, value: { ok: true, alreadyConfirmed: true, action: existing } };
    const plan = doc.pending.find((p) => p.planId === args.plan);
    if (!plan) throw new Error('找不到待确认计划 ' + args.plan + '（可能已确认、已撤回或给了另一个账本）；请先重新 preview。');
    let report;
    try {
      report = inspectCandidateBox(plan.dbPath, { by: plan.by, includeTombstones: false, show: plan.candidateId });
    } catch (error) {
      throw new Error('计划已过期：无法重新核对候选（' + String(error && error.message || error).slice(0, 120) + '）；本次未确认，请重新 preview。');
    }
    if (!report.measured || !report.group) throw new Error('候选清单未测，本次未确认');
    let checked;
    try { checked = checkActionableGroup(report.group); } catch (error) {
      throw new Error('计划已失效：' + error.message + '；本次未确认，请重新 preview。');
    }
    const idsSame = checked.entryIds.length === plan.entryIds.length && checked.entryIds.every((id, i) => id === plan.entryIds.slice().sort()[i]);
    if (!idsSame || checked.size !== plan.size || checked.sessionCount !== plan.sessionCount)
      throw new Error('候选分组自预演后已经变化，本次未确认；请重新 preview 后再决定。');
    const overlap = activeOverlap(doc, plan.entryIds);
    if (overlap) throw new Error('已有生效确认 ' + overlap.actionId + ' 覆盖部分或全部条目，本次未确认；请先撤回原动作。');
    const now = new Date().toISOString();
    const action = {
      actionId: newDuplicateId('A', new Set(doc.actions.map((a) => a.actionId))), planId: plan.planId,
      createdAt: now, actor: 'owner', scope: DUPLICATE_SCOPE.slice(), kind: 'fold-exact-duplicates', dbPath: plan.dbPath,
      by: plan.by, entryIds: plan.entryIds.slice(), size: plan.size, sessionCount: plan.sessionCount,
      status: 'active', events: [{ type: 'confirmed', at: now, actor: 'owner' }],
    };
    doc.actions.push(action);
    doc.pending = doc.pending.filter((p) => p.planId !== plan.planId);
    return { changed: true, value: { ok: true, alreadyConfirmed: false, action } };
  });
  // 即使这个计划早已确认，也不能凭账本状态就宣称“仍生效”：数据库里成员可能
  // 已被墓碑或指纹变化。这里与运行期用同一套只读核验，把当前能否折叠如实回报。
  return Object.assign({}, out, { ok: true, effective: actionEffectNow(out.action), ledgerFile });
}

/** 撤回：保留历史；下一次读取账本时不再作为 active 规则，立即恢复原检索出口。 */
export function revokeAction(args) {
  const ledgerFile = resolveLedgerFile(args);
  const reason = normalizeReason(args.reason);
  const out = mutateDuplicateLedger(ledgerFile, (doc) => {
    const action = doc.actions.find((a) => a.actionId === args.action);
    if (!action) throw new Error('找不到动作编号 ' + args.action + '；可先用 list 查看。');
    if (action.status === 'revoked') return { changed: false, value: { ok: true, alreadyRevoked: true, action } };
    const now = new Date().toISOString();
    action.status = 'revoked';
    action.revokedAt = now;
    action.revokeReason = reason;
    action.events.push({ type: 'revoked', at: now, actor: 'owner', reason });
    return { changed: true, value: { ok: true, alreadyRevoked: false, action } };
  });
  return Object.assign({}, out, { ok: true, ledgerFile });
}

export function listActions(args) {
  const ledgerFile = resolveLedgerFile(args);
  const got = readDuplicateLedger(ledgerFile);
  if (!got.ok) throw new Error(got.error);
  const doc = got.doc;
  const actions = doc.actions.map((a) => ({
    actionId: a.actionId, planId: a.planId, status: a.status, actor: a.actor, scope: a.scope.slice(),
    kind: a.kind, by: a.by, size: a.size, sessionCount: a.sessionCount, createdAt: a.createdAt,
    revokedAt: a.revokedAt || null, revokeReason: a.revokeReason || null, events: a.events.map((e) => Object.assign({}, e)),
  }));
  const pending = doc.pending.map((p) => ({ planId: p.planId, createdAt: p.createdAt, candidateId: p.candidateId, by: p.by, size: p.size, sessionCount: p.sessionCount, dbPath: p.dbPath }));
  return { ok: true, ledgerFile, exists: got.exists, counts: { active: actions.filter((a) => a.status === 'active').length, revoked: actions.filter((a) => a.status === 'revoked').length, pending: pending.length }, actions, pending };
}

export function renderPreview(result) {
  const g = result.report.group;
  const ledger = psQuote(result.ledgerFile);
  const lines = [
    '重复治理阶段 C · 预演（计划已记下，尚未生效）',
    '待确认计划：' + result.plan.planId + (result.alreadyPending ? (result.refreshed ? '（同一组已有待确认计划，已按当前快照刷新；未新增，尚未生效）' : '（同组已有待确认计划，沿用；未新增）') : ''),
    '账本：' + result.ledgerFile,
    '库：' + result.report.database,
    '候选 ' + g.id + ' · ' + g.size + ' 条 / ' + g.sessionCount + ' 个会话 · ' + (g.by === 'textHash' ? '原始正文完全相同' : '归一正文相同（原文写法可能不同，已列在下面）'),
    '确认后仅让 list / find 在这 ' + g.size + ' 条已知跨会话完全重复中只保留当前结果中最先出现的一条，并在行内标「已确认折叠同文」。',
    'quote / read 等仍可按原条目核对；不删原文、不改原始条目；不处理近重复、不扩到新条目。',
    renderPeopleNotice(g),
    ...(groupPeople(g).diff.length ? ['⚠ 组内说话人/角色不一致：同文不等于同一人；确认后只保留一条，请逐条核对下列说话人/角色。'] : []),
    '下面原话只因本次 preview 指定了候选而到标准输出；账本只记条目编号与动作信息，不存原话或哈希。',
    '',
  ];
  for (let i = 0; i < g.entries.length; i++) {
    const e = g.entries[i];
    lines.push('[' + (i + 1) + '] ' + (e.time || '未记录') + ' | 会话 ' + e.sessionId + ' | 序号 ' + (e.seq ?? '未记录') + ' | 条目 ' + e.entryId);
    lines.push('    说话人 ' + (e.speaker ? String(e.speaker) : '未记录') + ' · 角色 ' + (e.role || '未记录') + ' · 身份 ' + (e.identity || '未记录') + ' · 来源 ' + (e.sourceKind || '未记录') + (e.userId ? ' · 用户号 ' + e.userId : ''));
    for (const textLine of String(e.text ?? '').split(/\r\n|\r|\n/)) lines.push('    ' + textLine);
  }
  lines.push('');
  lines.push('确认（只有这一步才生效）：' + cliBase(result.ledgerFile, 'confirm --plan ' + result.plan.planId));
  lines.push('撤回（确认后若要恢复）：先用 list 查动作号，再 ' + cliBase(result.ledgerFile, 'revoke --action A-... --reason "撤回原因"'));
  lines.push('现在未生效：没有确认前 list / find 不变。');
  return lines.join('\n') + '\n';
}

export function renderConfirm(result) {
  const a = result.action;
  const heading = result.alreadyConfirmed
    ? (a.status === 'revoked' ? '这个动作此前已经撤回（幂等：没有重复执行）'
      : (result.effective ? '这项确认此前已经生效（幂等：没有重复执行）' : '这项确认此前已记录，但按当前库此刻不能生效（没有重复执行，也没有改库）'))
    : (result.effective ? '已确认生效（只影响 list / find 出口）' : '确认已记录，但按当前库此刻不能生效（未折叠）');
  const lines = [
    heading,
    '动作：' + a.actionId + ' · ' + a.status + ' · ' + a.size + ' 条 / ' + a.sessionCount + ' 个会话 · ' + a.by,
    '范围：' + a.scope.join(' / ') + '；不删除、不改写原条目；quote / read 不受影响。',
    '账本：' + result.ledgerFile,
  ];
  if (a.status === 'active') {
    lines.push('撤回：' + cliBase(result.ledgerFile, 'revoke --action ' + a.actionId + ' --reason "撤回原因"'));
    if (result.effective) lines.push('下一次 list / find 起按当前账本生效；撤回后下一次查询即恢复。');
    else lines.push('当前不会折叠：计划成员已有变化、被墓碑或不再满足已确认口径。要重新处理，请先撤回此动作再重新预演；本次没有改动账本。');
  } else lines.push('该动作已撤回，不再折叠。');
  return lines.join('\n') + '\n';
}

export function renderRevoke(result) {
  const a = result.action;
  return [
    result.alreadyRevoked ? '这个动作此前已经撤回（幂等：没有重复执行）' : '已撤回：历史保留，不再折叠',
    '动作：' + a.actionId + ' · ' + a.status + ' · 撤回时间 ' + (a.revokedAt || '未知'),
    '原因：' + (a.revokeReason || '未知'),
    '账本：' + result.ledgerFile,
    '下一次 list / find 立即按未折叠的原始结果返回；原条目始终没有被改动。',
  ].join('\n') + '\n';
}

export function renderList(result) {
  const c = result.counts;
  const lines = [
    '重复治理阶段 C · 确认与撤回记录（只读查看）',
    '账本：' + result.ledgerFile + (result.exists ? '' : '（尚未建立；当前没有生效动作）'),
    '动作：生效中 ' + c.active + ' · 已撤回 ' + c.revoked + ' · 待确认计划 ' + c.pending,
  ];
  if (!result.actions.length) lines.push('还没有确认过的动作。');
  for (const a of result.actions) {
    const state = a.status === 'active' ? '生效中' : '已撤回';
    let line = a.actionId + ' · ' + state + ' · ' + a.by + ' · ' + a.size + ' 条/' + a.sessionCount + ' 个会话 · 范围 ' + a.scope.join('/') + ' · 确认于 ' + a.createdAt;
    if (a.status === 'revoked') line += ' · 撤回于 ' + a.revokedAt + ' · 原因：' + a.revokeReason;
    lines.push('  ' + line);
  }
  if (result.pending.length) {
    lines.push('待确认计划（尚未生效）：');
    for (const p of result.pending) lines.push('  ' + p.planId + ' · 候选 ' + p.candidateId + ' · ' + p.size + ' 条/' + p.sessionCount + ' 个会话 · 于 ' + p.createdAt);
  }
  lines.push('本命令只查看，不改账本、不启动确认或撤回。');
  return lines.join('\n') + '\n';
}

function execute(args) {
  if (args.command === 'preview') return previewAction(args);
  if (args.command === 'confirm') return confirmAction(args);
  if (args.command === 'revoke') return revokeAction(args);
  if (args.command === 'list') return listActions(args);
  throw new Error('未知命令');
}

export function main(argv = process.argv.slice(2), io = { stdout: process.stdout, stderr: process.stderr }) {
  let args;
  try { args = parseArgs(argv); } catch (error) {
    io.stderr.write('参数错误：' + error.message + '\n运行 node scripts/duplicate-action.mjs --help 查看用法。\n');
    return 1;
  }
  if (args.command === 'help' || args.help) { io.stdout.write(renderHelp()); return 0; }
  try {
    const result = execute(args);
    if (args.json) io.stdout.write(JSON.stringify(result, null, 2) + '\n');
    else if (args.command === 'preview') io.stdout.write(renderPreview(result));
    else if (args.command === 'confirm') io.stdout.write(renderConfirm(result));
    else if (args.command === 'revoke') io.stdout.write(renderRevoke(result));
    else io.stdout.write(renderList(result));
    return 0;
  } catch (error) {
    io.stderr.write('重复治理操作失败：' + (error && error.message ? error.message : String(error)) + '\n');
    return 1;
  }
}

const isMain = process.argv[1] && fileURLToPath(import.meta.url) === resolve(process.argv[1]);
if (isMain) process.exitCode = main();
