#!/usr/bin/env node
/**
 * 记忆候选清单（阶段 A，只读、仅供人审）。
 *
 * 用法：
 *   node scripts/memory-candidates.mjs [--data-dir <目录> | --db <frames.db>] [--by textHash|textNorm] [--include-tombstones]
 *   node scripts/memory-candidates.mjs [同上] --show D0001
 *
 * 隐私边界：
 *   - 默认汇总只有候选编号、条数、组大小和倾向，不含原话、会话号、条目 id 或内部哈希。
 *   - 只有主人本机明确用 --show 点名某组，才在该次标准输出里显示原话与会话/时间；不写文件。
 *   - 编号在每次只读快照内按「组大优先、同大小按内部键」生成，只对应当次结果；库变了可能重排。
 *   - 全程 readOnly + query_only + 单一只读事务，最后 ROLLBACK；不改库、不写操作账、不执行建议。
 *
 * 只做完全重复（正文非空）；不含近重复、矛盾、过时或体检异常候选。异常/正常形态仍看 memory-health.mjs。
 */
import { DatabaseSync } from 'node:sqlite';
import { existsSync } from 'node:fs';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { join } from 'node:path';
import { defaultDataDir, defaultDbPath, DEFAULT_DB_FILE } from './memory-health.mjs';

export const REPORT_VERSION = 'memory-candidates/v1';
export const BY_METHODS = Object.freeze(['textHash', 'textNorm']);
const WS = 'char(9, 10, 13, 32, 160, 12288)';

function blankSql(expr) {
  return 'trim(COALESCE(' + expr + ", ''), " + WS + ') = \'\'';
}

function notBlankSql(expr) {
  return 'trim(COALESCE(' + expr + ", ''), " + WS + ') <> \'\'';
}

function normalizeBy(by) {
  const value = by === undefined || by === null ? 'textHash' : String(by);
  if (!BY_METHODS.includes(value)) throw new Error('--by 只收 textHash 或 textNorm');
  return value;
}

function normalizeShow(show) {
  if (show === undefined || show === null) return null;
  const value = String(show);
  if (!/^D\d{4,}$/.test(value)) throw new Error('--show 要给候选编号，形如 D0001');
  return value;
}

export function parseArgs(argv) {
  const out = { json: false, help: false, db: null, dataDir: null, by: 'textHash', includeTombstones: false, show: null };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '--json') {
      out.json = true;
    } else if (arg === '--help' || arg === '-h') {
      out.help = true;
    } else if (arg === '--include-tombstones') {
      out.includeTombstones = true;
    } else if (arg === '--db') {
      const value = argv[++i];
      if (!value || value.startsWith('--')) throw new Error('--db 缺少路径');
      out.db = value;
    } else if (arg.startsWith('--db=')) {
      const value = arg.slice('--db='.length);
      if (!value) throw new Error('--db 缺少路径');
      out.db = value;
    } else if (arg === '--data-dir') {
      const value = argv[++i];
      if (!value || value.startsWith('--')) throw new Error('--data-dir 缺少目录');
      out.dataDir = value;
    } else if (arg.startsWith('--data-dir=')) {
      const value = arg.slice('--data-dir='.length);
      if (!value) throw new Error('--data-dir 缺少目录');
      out.dataDir = value;
    } else if (arg === '--by') {
      const value = argv[++i];
      if (!value || value.startsWith('--')) throw new Error('--by 缺少口径');
      out.by = normalizeBy(value);
    } else if (arg.startsWith('--by=')) {
      out.by = normalizeBy(arg.slice('--by='.length));
    } else if (arg === '--show') {
      const value = argv[++i];
      if (!value || value.startsWith('--')) throw new Error('--show 缺少候选编号');
      out.show = normalizeShow(value);
    } else if (arg.startsWith('--show=')) {
      out.show = normalizeShow(arg.slice('--show='.length));
    } else {
      throw new Error('未识别参数：' + arg);
    }
  }
  return out;
}

function formatHelp() {
  return [
    '记忆候选清单（阶段 A · 只读 · 仅供人审 · 不执行任何改动）',
    '',
    '用法：node scripts/memory-candidates.mjs [选项]',
    '  --db <文件>            直接指定 frames.db（默认 ~/.dsh-fish/xinhai/frames.db）',
    '  --data-dir <目录>      心海数据目录（含 frames.db）；与 --db 同给时以 --db 为准',
    '  --by <口径>            textHash（默认，原始正文完全相同）或 textNorm（归一正文相同）',
    '  --include-tombstones   连墓碑条目一起看（默认只列 alive；墓碑内容可能已被撤回）',
    '  --show <D0001>         仅本组：明确显示原话、会话/时间等供主人核对',
    '  --json                 机器可读 JSON（默认汇总同样不含正文；只有 --show 的输出含该组内容）',
    '  -h, --help             显示本帮助',
    '',
    '默认只输出候选编号、条数和倾向，不含原话、会话号或条目 id。',
    '只有本机明确 --show 才显示该组原话，只写标准输出，不落文件、不写库。',
    '只做正文非空的完全重复；近重复、矛盾、过时和体检异常不在本清单。',
    '退出码：成功 0；参数错误、缺库、--show 找不到 1。',
    '',
  ].join('\n');
}

function quoteIdent(name) {
  return '"' + String(name).replace(/"/g, '""') + '"';
}

function readSchema(db) {
  const tables = new Set(db.prepare("SELECT name FROM sqlite_master WHERE type IN ('table','view')").all().map((row) => String(row.name)));
  const cols = (name) => {
    if (!tables.has(name)) return new Set();
    return new Set(db.prepare('PRAGMA table_info(' + quoteIdent(name) + ')').all().map((row) => String(row.name)));
  };
  return { tables, cols };
}

function toNumber(value, fallback = 0) {
  const n = Number(value);
  return Number.isFinite(n) ? n : fallback;
}

function isoTime(value) {
  if (value === null || value === undefined || value === '') return null;
  const n = Number(value);
  if (!Number.isFinite(n)) return null;
  const d = new Date(n);
  return Number.isNaN(d.getTime()) ? null : d.toISOString();
}

function disposition(code, reason) {
  const label = code === 'leave' ? '不改' : '待议';
  return { code, label, reason };
}

function dispositionFor(sessions) {
  if (sessions === 1) {
    return disposition('leave', '全部落在同一个会话。原话保留；只读同会话完全重复默认由 list/find 的重复簇折叠覆盖（取决于 clusterEnabled），quote 不折叠，不建议删除或合并。');
  }
  if (sessions > 1) {
    return disposition('defer', '跨会话完全重复可能是真实重复发言或同一段被多处保存，原话保留、不删不并。是否值得在检索出口只留一条，先量它是否挤占真实结果位置，再另行讨论；本清单不执行。');
  }
  return disposition('defer', '会话信息不完整，无法判断同会话还是跨会话。原话保留；本清单不提出执行动作。');
}

function methodInfo(by) {
  return by === 'textHash'
    ? { by, label: '原始正文完全相同', summary: 'textHash · 原始正文完全相同' }
    : { by, label: '归一正文相同', summary: 'textNorm · 归一正文相同（原文写法可能不同，展开核对）' };
}

function emptyBox(absolute, options, schema, warnings) {
  return {
    reportVersion: REPORT_VERSION,
    generatedAt: new Date().toISOString(),
    readOnly: true,
    database: absolute,
    schema,
    query: { by: options.by, includeTombstones: options.includeTombstones },
    measured: false,
    warnings,
    counts: { groups: null, rowsInGroups: null, redundantRows: null, maxGroupSize: null, sizeHistogram: null },
    dispositionCounts: null,
    groups: [],
    group: null,
  };
}

function collectBox(db, absolute, options) {
  const schema = readSchema(db);
  const E = schema.cols('entries');
  const missingTables = [];
  const missingColumns = [];
  const warnings = [];
  let userVersion = null;
  try {
    const row = db.prepare('PRAGMA user_version').get();
    if (row && row.user_version !== undefined) userVersion = toNumber(row.user_version, null);
  } catch { userVersion = null; }
  const schemaOut = { userVersion, missingTables, missingColumns };

  if (!schema.tables.has('entries')) {
    missingTables.push('entries');
    warnings.push('缺少表 entries：候选清单未测');
    return emptyBox(absolute, options, schemaOut, warnings);
  }
  missingColumns.push('entries.' + options.by);
  if (!E.has(options.by)) warnings.push('缺少列 entries.' + options.by + '：候选清单未测');
  const useNorm = E.has('textNorm');
  const contentCol = useNorm ? 'textNorm' : E.has('text') ? 'text' : null;
  if (!contentCol) {
    missingColumns.push('entries.textNorm');
    warnings.push('缺少列 entries.textNorm / entries.text：无法限定正文非空，候选清单未测');
  }
  if (!options.includeTombstones && !E.has('tombstone')) {
    missingColumns.push('entries.tombstone');
    warnings.push('缺少列 entries.tombstone：无法排除墓碑条目；默认不列，可显式 --include-tombstones');
  }
  if (!E.has('text')) {
    missingColumns.push('entries.text');
    warnings.push('缺少列 entries.text：无法显示原话，候选清单未测');
  }
  if (warnings.length) {
    // 只保留真实缺列，不把“已有列”写进 schema。
    schemaOut.missingColumns = missingColumns.filter((x) => !(x === 'entries.' + options.by && E.has(options.by)) && !(x === 'entries.tombstone' && E.has('tombstone')));
    return emptyBox(absolute, options, schemaOut, warnings);
  }

  const whereParts = [notBlankSql(options.by)];
  if (contentCol) whereParts.push(notBlankSql(contentCol));
  if (!options.includeTombstones) whereParts.push('COALESCE(tombstone, 0) = 0');
  const where = whereParts.join(' AND ');
  const hasSession = E.has('sessionId');
  const sessionExpr = hasSession ? "COUNT(DISTINCT NULLIF(trim(COALESCE(sessionId, '')), ''))" : '0';
  const groupRows = db.prepare(
    'SELECT ' + options.by + ' AS groupKey, COUNT(*) AS size, ' + sessionExpr + ' AS sessions ' +
    'FROM entries WHERE ' + where + ' GROUP BY ' + options.by + ' HAVING COUNT(*) > 1 ' +
    'ORDER BY size DESC, groupKey ASC'
  ).all();
  const sizeHistogram = {};
  const groups = [];
  const dispositionCounts = { leave: 0, defer: 0 };
  let rowsInGroups = 0;
  let maxGroupSize = 0;
  let selected = null;
  for (let i = 0; i < groupRows.length; i++) {
    const row = groupRows[i];
    const size = toNumber(row.size);
    const id = 'D' + String(i + 1).padStart(4, '0');
    const sessions = toNumber(row.sessions);
    const disp = dispositionFor(sessions);
    if (selected === null && options.show === id) selected = { id, groupKey: row.groupKey, size, sessions, disposition: disp };
    groups.push({ id, size, disposition: disp.code });
    dispositionCounts[disp.code] += 1;
    const bin = String(size);
    sizeHistogram[bin] = (sizeHistogram[bin] || 0) + 1;
    rowsInGroups += size;
    if (size > maxGroupSize) maxGroupSize = size;
  }
  if (options.show && selected === null) throw new Error('没有这个候选编号：' + options.show + '（编号只在当次只读快照内有效；请重新看默认为汇总）');

  const report = {
    reportVersion: REPORT_VERSION,
    generatedAt: new Date().toISOString(),
    readOnly: true,
    database: absolute,
    schema: schemaOut,
    query: { by: options.by, includeTombstones: options.includeTombstones },
    measured: true,
    warnings: [],
    counts: { groups: groups.length, rowsInGroups, redundantRows: rowsInGroups - groups.length, maxGroupSize, sizeHistogram },
    dispositionCounts,
    groups,
    group: null,
  };

  if (selected) {
    const optional = (name) => (E.has(name) ? name : 'NULL AS ' + name);
    const timeCol = E.has('ts') ? 'ts' : E.has('createdAt') ? 'createdAt AS ts' : 'NULL AS ts';
    const createdCol = E.has('createdAt') && E.has('ts') ? 'createdAt' : 'NULL AS createdAt';
    const rows = db.prepare(
      'SELECT entryId, ' + optional('sessionId') + ', ' + optional('seq') + ', ' + timeCol + ', ' +
      createdCol + ', ' + optional('role') + ', ' + optional('speaker') + ', ' + optional('userId') + ', ' + optional('identity') + ', ' + optional('sourceKind') + ', ' +
      optional('tombstone') + ', text FROM entries WHERE ' + where + ' AND ' + options.by + ' = ? ' +
      'ORDER BY COALESCE(ts, 0) ASC, sessionId ASC, entryId ASC'
    ).all(selected.groupKey);
    const info = methodInfo(options.by);
    report.group = {
      id: selected.id,
      by: options.by,
      match: info.label,
      scope: options.includeTombstones ? '含墓碑（显式展开）' : '仅 alive（不含墓碑）',
      size: selected.size,
      sessionCount: selected.sessions,
      disposition: selected.disposition,
      entries: rows.map((row) => ({
        entryId: row.entryId,
        sessionId: row.sessionId ?? null,
        seq: row.seq ?? null,
        ts: row.ts ?? null,
        time: isoTime(row.ts),
        createdAt: row.createdAt ?? null,
        role: row.role ?? null,
        speaker: row.speaker ?? null,
        userId: row.userId ?? null,
        identity: row.identity ?? null,
        sourceKind: row.sourceKind ?? null,
        tombstone: toNumber(row.tombstone, 0) !== 0,
        text: row.text == null ? '' : String(row.text),
      })),
      notice: '只在本次明确点名后显示；不写入文件或数据库。建议不是决定，未执行任何改动。',
    };
  }
  return report;
}

/**
 * 默认返回只读汇总（无正文、无会话号、无条目 id、无内部哈希）。传 show 才返回该组详情。
 * options: { by?: 'textHash'|'textNorm', includeTombstones?: boolean, show?: 'D0001' }
 */
export function inspectCandidateBox(dbPath, options = {}) {
  const opts = {
    by: normalizeBy(options.by),
    includeTombstones: options.includeTombstones === true,
    show: normalizeShow(options.show),
  };
  if (typeof dbPath !== 'string' || dbPath.trim() === '') throw new Error('数据库路径为空');
  const absolute = resolve(dbPath);
  if (!existsSync(absolute)) throw new Error('帧库不存在：' + absolute);
  const db = new DatabaseSync(absolute, { readOnly: true });
  let inTransaction = false;
  try {
    db.exec('PRAGMA query_only = ON');
    db.exec('BEGIN DEFERRED');
    inTransaction = true;
    db.prepare('SELECT COUNT(*) AS n FROM sqlite_master').get();
    const report = collectBox(db, absolute, opts);
    db.exec('ROLLBACK');
    inTransaction = false;
    if (opts.show && !report.measured) throw new Error('候选清单未测，不能展开：' + report.warnings.join('；'));
    return report;
  } catch (error) {
    if (inTransaction) {
      try { db.exec('ROLLBACK'); } catch { /* ignore rollback failure */ }
    }
    throw error;
  } finally {
    try { db.close(); } catch { /* ignore close failure */ }
  }
}

function fmt(value) {
  return value === null || value === undefined ? '未测' : String(value);
}

function binText(hist) {
  if (!hist) return '未测';
  const keys = Object.keys(hist).map(Number).filter((n) => Number.isFinite(n)).sort((a, b) => a - b);
  if (keys.length === 0) return '无候选组';
  return keys.map((k) => k + ' 条 ×' + hist[String(k)] + ' 组').join('；');
}

export function renderSummary(report) {
  const lines = [];
  lines.push('记忆候选清单（阶段 A · 只读 · 仅供人审 · 不会改库）');
  lines.push('库：' + report.database + '（schema v' + fmt(report.schema && report.schema.userVersion) + '）');
  const info = methodInfo(report.query.by);
  lines.push('口径：完全重复 / ' + info.summary + ' / ' + (report.query.includeTombstones ? '含墓碑（显式）' : '仅 alive（不含墓碑）'));
  if (!report.measured) {
    lines.push('候选清单：未测 —— ' + (report.warnings || []).join('；'));
    return lines.join('\n') + '\n';
  }
  const c = report.counts;
  lines.push('候选：' + c.groups + ' 组 / 组内 ' + c.rowsInGroups + ' 条 / 冗余 ' + c.redundantRows + ' 条 / 最大组 ' + c.maxGroupSize + ' 条');
  lines.push('组大小：' + binText(c.sizeHistogram));
  lines.push('倾向：不改 ' + report.dispositionCounts.leave + ' 组 · 待议 ' + report.dispositionCounts.defer + ' 组（只是给主人看的建议，未执行）');
  if (report.groups.length) {
    lines.push('候选编号（只在当次只读快照内有效；不改库）：');
    for (const g of report.groups) lines.push('  ' + g.id + ' · ' + g.size + ' 条 · 倾向 ' + (g.disposition === 'leave' ? '不改' : '待议'));
  } else {
    lines.push('没有可列的完全重复组。');
  }
  lines.push('默认只见编号、条数和倾向，不含原话、会话号或条目 id。');
  if (report.groups.length) lines.push('按需核对某组（主人本机手动执行；原话只到这次标准输出）：node scripts/memory-candidates.mjs --by ' + report.query.by + ' --show ' + report.groups[0].id + (report.query.includeTombstones ? ' --include-tombstones' : '') + ' --db <同一个库>');
  lines.push('只读：未改库、未写操作账；倾向只是给主人的建议，不是决定，也没有执行任何折叠、删除、打标或确认。');
  return lines.join('\n') + '\n';
}

const PEOPLE_FIELDS = [
  ['speaker', '说话人'],
  ['role', '角色'],
  ['identity', '身份'],
  ['sourceKind', '来源'],
  ['userId', '用户号'],
]

function peopleValue(entry, key) {
  const v = entry ? entry[key] : null
  return v === null || v === undefined ? '' : String(v).trim()
}

/** 组内说话人/角色摘要：只读候选条目已有的区别人字段，不重读原话、不写账本。 */
export function groupPeople(group) {
  const entries = Array.isArray(group?.entries) ? group.entries : []
  const dims = {}
  const diff = []
  for (const [key, label] of PEOPLE_FIELDS) {
    const vals = []
    for (const e of entries) {
      const v = peopleValue(e, key)
      if (!vals.includes(v)) vals.push(v)
    }
    dims[key] = vals
    if (vals.length > 1) diff.push(label)
  }
  return { dims, diff, speakerRecorded: dims.speaker.some((v) => v !== '') }
}

/** 诚实说明组内说话人/角色是否一致：空 speaker 写未记录，不拿角色一致冒充同一人。 */
export function renderPeopleNotice(group) {
  const { dims, diff, speakerRecorded } = groupPeople(group)
  const shown = []
  for (const [key, label] of PEOPLE_FIELDS) {
    if (key === 'userId' && dims.userId.every((v) => v === '')) continue
    shown.push(label + ' ' + dims[key].map((v) => (v === '' ? '未记录' : v)).join('｜'))
  }
  const head = diff.length ? '组内说话人/角色不一致（' + diff.join('、') + '不同）—— ' : '组内说话人/角色一致 —— '
  const tail = speakerRecorded ? '' : '（候选数据没有 speaker 值，只能按角色/身份/来源区分）'
  return head + shown.join(' · ') + tail
}

export function renderGroup(report) {
  const g = report.group;
  if (!g) return renderSummary(report);
  const lines = [];
  lines.push('记忆候选组详情（阶段 A · 只读 · 仅供人审 · 不会改库）');
  lines.push('库：' + report.database);
  lines.push('候选 ' + g.id + ' · ' + g.size + ' 条 / ' + fmt(g.sessionCount) + ' 个会话 · 完全重复 / ' + g.by + ' / ' + g.scope);
  lines.push('判定条件：' + g.match);
  lines.push('建议处置：' + g.disposition.label + ' —— ' + g.disposition.reason);
  lines.push(renderPeopleNotice(g));
  if (groupPeople(g).diff.length) lines.push('注意：同文不等于同一人；请逐条核对说话人/角色差异，再决定是否确认。');
  lines.push('下面原话只因此次明确 --show ' + g.id + ' 才显示；只在本次标准输出，不要转贴或归档。');
  for (let i = 0; i < g.entries.length; i++) {
    const e = g.entries[i];
    lines.push('');
    lines.push('[' + (i + 1) + '] 时间 ' + (e.time || '未记录') + ' | 会话 ' + (e.sessionId || '未记录') + ' | 序号 ' + fmt(e.seq) + ' | 条目 ' + e.entryId + (e.tombstone ? ' | 墓碑' : ''));
    lines.push('    说话人 ' + (e.speaker ? String(e.speaker) : '未记录') + ' · 角色 ' + fmt(e.role) + ' · 身份 ' + fmt(e.identity) + ' · 来源 ' + fmt(e.sourceKind) + (e.userId ? ' · 用户号 ' + e.userId : ''));
    for (const textLine of e.text.split(/\r\n|\r|\n/)) lines.push('    ' + textLine);
  }
  lines.push('');
  lines.push(g.notice);
  lines.push('只读：未改库、未写操作账，没有执行折叠、删除、打标或确认。');
  return lines.join('\n') + '\n';
}

export function main(argv = process.argv.slice(2), io = { stdout: process.stdout, stderr: process.stderr }) {
  let args;
  try {
    args = parseArgs(argv);
  } catch (error) {
    io.stderr.write('参数错误：' + error.message + '\n' + formatHelp());
    return 1;
  }
  if (args.help) {
    io.stdout.write(formatHelp());
    return 0;
  }
  const dbPath = args.db || join(args.dataDir || defaultDataDir(), DEFAULT_DB_FILE);
  try {
    const report = inspectCandidateBox(dbPath, { by: args.by, includeTombstones: args.includeTombstones, show: args.show });
    if (args.json) io.stdout.write(JSON.stringify(report, null, 2) + '\n');
    else io.stdout.write(args.show ? renderGroup(report) : renderSummary(report));
    return 0;
  } catch (error) {
    io.stderr.write('候选清单失败：' + (error && error.message ? error.message : String(error)) + '\n');
    return 1;
  }
}

const isMain = process.argv[1] && fileURLToPath(import.meta.url) === resolve(process.argv[1]);
if (isMain) process.exitCode = main();
