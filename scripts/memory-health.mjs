#!/usr/bin/env node
/**
 * 记忆库体检（只读）：一次只读事务里出一份一致快照，不写库、不输出正文/条目 ID。
 *
 * 用法：
 *   node scripts/memory-health.mjs [--data-dir <xinhai 数据目录>] [--db <frames.db>] [--json]
 *
 * 默认库：~/.dsh-fish/xinhai/frames.db（环境变量 DSH_FISH_HOME 可改数据根；--data-dir 给 <...>/xinhai 目录，
 * --db 直接给文件；两者同时给时 --db 优先；显式参数>环境变量>家目录缺省）。
 *
 * 口径速记：
 *   - 正文非空 / 空正文：entries.text 去空白（含换行、制表、NBSP、全角空格）后是否非空。
 *   - meta.entry_count 的实表口径：entries.textNorm 去空白后非空的条数，diff = meta - 实表。
 *   - 不可检索：按墓碑 → 空 textNorm（alive）→ 缺帧 → 非 committed 批次 的优先级互斥分类；
 *     最后剩下的是可进入候选池（未叠加查询词、身份、目录、时间等过滤）的条目。
 *   - 空正文分类：sourceKind / identity / role 的 NULL 或空白记为 "(缺失)"，缺列记为 "(缺列)"。
 *   - 完全重复只统计正文非空条目（优先 textNorm 非空，否则 text 非空）；空正文另见 emptyText；
 *     includingEmptyText.textHash 另给出把空正文也算进来的参照（空正文通常同 hash 成一大组）。
 *   - 近重复没有低风险精确口径：明确未测，不估算。
 *
 * 只读保证：DatabaseSync({ readOnly: true }) + PRAGMA query_only = ON + 单事务；结束后 ROLLBACK。
 * 退出码：成功出报告 0（发现数据问题不改退出码）；参数/打开/查询失败 1。
 */
import { DatabaseSync } from 'node:sqlite';
import { existsSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { resolvePaths } from '../lib/store/config.js';
import { fileURLToPath } from 'node:url';

export const REPORT_VERSION = 'memory-health/v1';
export const DEFAULT_DB_FILE = 'frames.db';

const WS = 'char(9, 10, 13, 32, 160, 12288)';
const SENTINEL_MISSING = '(缺失)';
const SENTINEL_NO_COLUMN = '(缺列)';
const SENTINEL_EMPTY_SCENE = '(空)';
const SENTINEL_NO_FRAME = '(无帧)';

function blankSql(expr) {
  return 'trim(COALESCE(' + expr + ", ''), " + WS + ') = \'\'';
}

function notBlankSql(expr) {
  return 'trim(COALESCE(' + expr + ", ''), " + WS + ') <> \'\'';
}

export function defaultDataDir() {
  return resolvePaths({}).root;
}

export function defaultDbPath() {
  return join(defaultDataDir(), DEFAULT_DB_FILE);
}

export function parseArgs(argv) {
  const out = { json: false, help: false, db: null, dataDir: null };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '--json') {
      out.json = true;
    } else if (arg === '--help' || arg === '-h') {
      out.help = true;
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
    } else {
      throw new Error('未识别参数：' + arg);
    }
  }
  return out;
}

function formatHelp() {
  return [
    '记忆库体检（只读）',
    '',
    '用法：node scripts/memory-health.mjs [选项]',
    '  --data-dir <目录>  心海数据目录（含 frames.db），默认 ~/.dsh-fish/xinhai',
    '  --db <文件>        直接指定 frames.db；与 --data-dir 同给时以 --db 为准',
    '  --json             输出机器可读 JSON（不带普通中文文本）',
    '  -h, --help         显示本帮助',
    '',
    '默认打开 ~/.dsh-fish/xinhai/frames.db；只读事务快照，不写库。',
    '退出码：成功 0；参数错误、打不开库或查询失败 1。',
    '',
  ].join('\n');
}

function quoteIdent(name) {
  return '"' + String(name).replace(/"/g, '""') + '"';
}

function readSchema(db) {
  const tableRows = db.prepare("SELECT name FROM sqlite_master WHERE type IN ('table','view')").all();
  const tables = new Set(tableRows.map((row) => String(row.name)));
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

function sortedCountObject(map) {
  const entries = [...map.entries()].sort((a, b) => {
    const d = toNumber(b[1]) - toNumber(a[1]);
    if (d !== 0) return d;
    const ak = String(a[0]);
    const bk = String(b[0]);
    return ak < bk ? -1 : ak > bk ? 1 : 0;
  });
  const out = {};
  for (const [key, count] of entries) out[String(key)] = count;
  return out;
}

function countSql(db, sql) {
  const row = db.prepare(sql).get();
  return toNumber(row ? row.n : 0);
}

function category(value) {
  if (value === null || value === undefined) return SENTINEL_MISSING;
  const s = String(value).trim();
  return s === '' ? SENTINEL_MISSING : s;
}

function hasThinkingFlag(value) {
  if (value === null || value === undefined) return false;
  if (value === true || value === 1 || value === 1n) return true;
  if (typeof value === 'number' || typeof value === 'bigint') return value !== 0 && value !== 0n;
  const s = String(value).trim().toLowerCase();
  return s === '1' || s === 'true';
}

function refListPresent(value) {
  if (value === null || value === undefined) return false;
  if (Array.isArray(value)) return value.length > 0;
  const s = String(value).trim();
  if (s === '' || s === '[]' || s === 'null' || s === '{}') return false;
  try {
    const parsed = JSON.parse(s);
    if (Array.isArray(parsed)) return parsed.length > 0;
    if (parsed && typeof parsed === 'object') return Object.keys(parsed).length > 0;
    return Boolean(parsed);
  } catch {
    return true;
  }
}

function thinkingRefPresent(value) {
  if (value === null || value === undefined) return false;
  if (typeof value === 'object') return Object.keys(value).length > 0;
  return String(value).trim() !== '';
}

function emptyTextReport(db, present, E, counts) {
  const hasText = present.entries && E.has('text');
  if (!hasText) return { measured: false, total: null, by: null, groups: [] };
  const fields = ['sourceKind', 'identity', 'role', 'hasThinking', 'thinkingRef', 'toolRefs', 'injections'];
  const available = {};
  for (const f of fields) available[f] = E.has(f);
  const select = fields.map((f) => (available[f] ? f : 'NULL AS ' + f)).join(', ');
  const rows = db.prepare('SELECT ' + select + ' FROM entries WHERE ' + blankSql('text')).all();

  const dims = {};
  for (const f of fields) dims[f] = new Map();
  const bump = (map, key) => map.set(key, (map.get(key) || 0) + 1);
  const groups = new Map();

  for (const row of rows) {
    const sourceKind = available.sourceKind ? category(row.sourceKind) : SENTINEL_NO_COLUMN;
    const identity = available.identity ? category(row.identity) : SENTINEL_NO_COLUMN;
    const role = available.role ? category(row.role) : SENTINEL_NO_COLUMN;
    const hasThinking = available.hasThinking ? hasThinkingFlag(row.hasThinking) : null;
    const thinkingRef = available.thinkingRef ? thinkingRefPresent(row.thinkingRef) : null;
    const toolRefs = available.toolRefs ? refListPresent(row.toolRefs) : null;
    const injections = available.injections ? refListPresent(row.injections) : null;

    bump(dims.sourceKind, sourceKind);
    bump(dims.identity, identity);
    bump(dims.role, role);
    bump(dims.hasThinking, hasThinking === null ? SENTINEL_NO_COLUMN : String(hasThinking));
    bump(dims.thinkingRef, thinkingRef === null ? SENTINEL_NO_COLUMN : String(thinkingRef));
    bump(dims.toolRefs, toolRefs === null ? SENTINEL_NO_COLUMN : String(toolRefs));
    bump(dims.injections, injections === null ? SENTINEL_NO_COLUMN : String(injections));

    const tuple = [sourceKind, identity, role, hasThinking, thinkingRef, toolRefs, injections];
    const key = JSON.stringify(tuple);
    const existing = groups.get(key);
    if (existing) existing.count += 1;
    else groups.set(key, { sourceKind, identity, role, hasThinking, thinkingRef, toolRefs, injections, count: 1 });
  }

  const by = {};
  for (const f of fields) by[f] = sortedCountObject(dims[f]);
  const groupList = [...groups.values()].sort((a, b) => {
    if (b.count !== a.count) return b.count - a.count;
    const ak = JSON.stringify(a);
    const bk = JSON.stringify(b);
    return ak < bk ? -1 : ak > bk ? 1 : 0;
  });

  return { measured: true, total: counts.textEmpty, by, groups: groupList };
}

function identitySourceReport(db, present, E) {
  const out = {
    measured: Boolean(present.entries && E.has('identity') && E.has('sourceKind')),
    missingIdentity: null,
    missingSourceKind: null,
    missingEither: null,
    missingBoth: null,
    unknownIdentity: null,
    nonstandardSourceKind: null,
    byIdentity: null,
    bySourceKind: null,
  };
  if (present.entries && E.has('identity')) {
    const map = new Map();
    const rows = db.prepare(
      "SELECT CASE WHEN " + blankSql('identity') + " THEN '(缺失)' ELSE trim(identity) END AS k, COUNT(*) AS c FROM entries GROUP BY 1"
    ).all();
    for (const row of rows) map.set(String(row.k), toNumber(row.c));
    out.byIdentity = sortedCountObject(map);
    out.missingIdentity = map.get(SENTINEL_MISSING) || 0;
    let unknown = 0;
    for (const [k, v] of map.entries()) if (k.toLowerCase() === 'unknown') unknown += v;
    out.unknownIdentity = unknown;
  }
  if (present.entries && E.has('sourceKind')) {
    const map = new Map();
    const rows = db.prepare(
      "SELECT CASE WHEN " + blankSql('sourceKind') + " THEN '(缺失)' ELSE trim(sourceKind) END AS k, COUNT(*) AS c FROM entries GROUP BY 1"
    ).all();
    for (const row of rows) map.set(String(row.k), toNumber(row.c));
    out.bySourceKind = sortedCountObject(map);
    out.missingSourceKind = map.get(SENTINEL_MISSING) || 0;
    let other = 0;
    for (const [k, v] of map.entries()) {
      if (k === SENTINEL_MISSING) continue;
      if (k !== 'user' && k !== 'model') other += v;
    }
    out.nonstandardSourceKind = other;
  }
  if (present.entries && E.has('identity') && E.has('sourceKind')) {
    const row = db.prepare(
      'SELECT ' +
        'COALESCE(SUM(CASE WHEN (' + blankSql('identity') + ') OR (' + blankSql('sourceKind') + ') THEN 1 ELSE 0 END), 0) AS either, ' +
        'COALESCE(SUM(CASE WHEN (' + blankSql('identity') + ') AND (' + blankSql('sourceKind') + ') THEN 1 ELSE 0 END), 0) AS both ' +
        'FROM entries'
    ).get();
    out.missingEither = toNumber(row ? row.either : 0);
    out.missingBoth = toNumber(row ? row.both : 0);
  }
  return out;
}

function integrityReport(db, present, E, F) {
  const out = {
    frames: null,
    frameSessions: null,
    entrySessions: null,
    orphanEntries: null,
    entriesMissingFrameId: null,
    entriesMissingSessionId: null,
    framesMissingSessionId: null,
    framesWithoutEntries: null,
    entryFrameSessionMismatch: null,
    orphanEntrySessions: null,
    frameMessageCountMismatch: null,
    frameMessageCountNull: null,
  };
  if (present.frames) {
    out.frames = countSql(db, 'SELECT COUNT(*) AS n FROM frames');
    if (F.has('sessionId')) {
      out.frameSessions = countSql(
        db,
        'SELECT COUNT(DISTINCT CASE WHEN ' + notBlankSql('sessionId') + ' THEN sessionId END) AS n FROM frames'
      );
      out.framesMissingSessionId = countSql(db, 'SELECT COUNT(*) AS n FROM frames WHERE ' + blankSql('sessionId'));
    }
  }
  if (present.entries && E.has('sessionId')) {
    out.entrySessions = countSql(
      db,
      'SELECT COUNT(DISTINCT CASE WHEN ' + notBlankSql('sessionId') + ' THEN sessionId END) AS n FROM entries'
    );
    out.entriesMissingSessionId = countSql(db, 'SELECT COUNT(*) AS n FROM entries WHERE ' + blankSql('sessionId'));
  }
  if (present.entries && E.has('frameId')) {
    out.entriesMissingFrameId = countSql(db, 'SELECT COUNT(*) AS n FROM entries WHERE ' + blankSql('frameId'));
  }
  if (present.entries && present.frames && E.has('frameId') && F.has('frameId')) {
    out.orphanEntries = countSql(
      db,
      'SELECT COUNT(*) AS n FROM entries e LEFT JOIN frames f ON f.frameId = e.frameId WHERE f.frameId IS NULL'
    );
    out.framesWithoutEntries = countSql(
      db,
      'SELECT COUNT(*) AS n FROM frames f WHERE NOT EXISTS (SELECT 1 FROM entries e WHERE e.frameId = f.frameId)'
    );
    if (E.has('sessionId') && F.has('sessionId')) {
      out.entryFrameSessionMismatch = countSql(
        db,
        'SELECT COUNT(*) AS n FROM entries e JOIN frames f ON f.frameId = e.frameId WHERE e.sessionId IS NOT f.sessionId'
      );
    }
    if (E.has('sessionId')) {
      out.orphanEntrySessions = countSql(
        db,
        'SELECT COUNT(DISTINCT e.sessionId) AS n FROM entries e LEFT JOIN frames f ON f.frameId = e.frameId ' +
          'WHERE f.frameId IS NULL AND ' + notBlankSql('e.sessionId')
      );
    }
    if (F.has('messageCount')) {
      const row = db.prepare(
        'SELECT COUNT(*) AS mismatches, COALESCE(SUM(CASE WHEN messageCount IS NULL THEN 1 ELSE 0 END), 0) AS nulls ' +
          'FROM (SELECT f.messageCount AS messageCount, (SELECT COUNT(*) FROM entries e WHERE e.frameId = f.frameId) AS actual FROM frames f) ' +
          'WHERE messageCount IS NULL OR messageCount <> actual'
      ).get();
      out.frameMessageCountMismatch = toNumber(row ? row.mismatches : 0);
      out.frameMessageCountNull = toNumber(row ? row.nulls : 0);
    }
  }
  return out;
}

function sceneReport(db, present, F) {
  const out = {
    measured: false,
    framesByScene: null,
    emptySceneFrames: null,
    emptySceneSessions: null,
    mixedSceneSessions: null,
    mixedSceneCombinations: null,
  };
  if (!present.frames || !F.has('scene')) return out;
  out.measured = true;
  const hasSession = F.has('sessionId');
  const rows = db.prepare('SELECT ' + (hasSession ? 'sessionId AS sessionId' : 'NULL AS sessionId') + ', scene FROM frames').all();
  const byScene = new Map();
  const emptySessions = new Set();
  const sessionScenes = new Map();
  let emptyFrames = 0;

  for (const row of rows) {
    const rawScene = row.scene;
    const scene = rawScene === null || rawScene === undefined ? SENTINEL_EMPTY_SCENE : (String(rawScene).trim() === '' ? SENTINEL_EMPTY_SCENE : String(rawScene).trim());
    byScene.set(scene, (byScene.get(scene) || 0) + 1);
    const sid = row.sessionId === null || row.sessionId === undefined ? '' : String(row.sessionId).trim();
    if (scene === SENTINEL_EMPTY_SCENE) {
      emptyFrames += 1;
      if (hasSession && sid !== '') emptySessions.add(sid);
      continue;
    }
    if (hasSession && sid !== '') {
      let set = sessionScenes.get(sid);
      if (!set) {
        set = new Set();
        sessionScenes.set(sid, set);
      }
      set.add(scene);
    }
  }

  out.framesByScene = sortedCountObject(byScene);
  out.emptySceneFrames = emptyFrames;
  if (hasSession) {
    out.emptySceneSessions = emptySessions.size;
    let mixed = 0;
    const combos = new Map();
    for (const set of sessionScenes.values()) {
      if (set.size <= 1) continue;
      mixed += 1;
      const arr = [...set].sort();
      const key = JSON.stringify(arr);
      combos.set(key, (combos.get(key) || 0) + 1);
    }
    out.mixedSceneSessions = mixed;
    out.mixedSceneCombinations = [...combos.entries()]
      .map(([key, sessions]) => ({ scenes: JSON.parse(key), sessions }))
      .sort((a, b) => {
        if (b.sessions !== a.sessions) return b.sessions - a.sessions;
        const ak = a.scenes.join('+');
        const bk = b.scenes.join('+');
        return ak < bk ? -1 : ak > bk ? 1 : 0;
      });
  }
  return out;
}

function groupEnvelopeReport(db, present, E, F, warnings) {
  const out = {
    measured: false,
    exceptions: null,
    aliveExceptions: null,
    exceptionSessions: null,
    exceptionFrames: null,
    groupEnvelopeEntries: null,
    byScene: null,
    invalidTags: null,
  };
  if (!(present.entries && present.frames && E.has('tags') && E.has('frameId') && F.has('scene') && F.has('frameId'))) {
    return out;
  }
  out.measured = true;
  const hasTombstone = E.has('tombstone');
  const hasSession = E.has('sessionId');
  const aliveExpr = hasTombstone ? 'CASE WHEN COALESCE(e.tombstone,0) <> 0 THEN 0 ELSE 1 END' : 'NULL';
  const sessionExpr = hasSession ? 'e.sessionId' : 'NULL';
  const rows = db.prepare(
    'SELECT f.frameId AS matchedFrame, f.scene AS scene, ' + sessionExpr + ' AS sessionId, e.frameId AS frameId, ' +
      aliveExpr + ' AS alive ' +
      'FROM entries e LEFT JOIN frames f ON f.frameId = e.frameId ' +
      "WHERE json_valid(e.tags) AND json_extract(e.tags, '$.groupEnvelope') = 1"
  ).all();

  const byScene = new Map();
  const exceptionSessions = new Set();
  const exceptionFrames = new Set();
  let exceptions = 0;
  let aliveExceptions = 0;
  for (const row of rows) {
    const matched = row.matchedFrame !== null && row.matchedFrame !== undefined;
    let scene;
    if (!matched) scene = SENTINEL_NO_FRAME;
    else if (row.scene === null || row.scene === undefined || String(row.scene).trim() === '') scene = SENTINEL_EMPTY_SCENE;
    else scene = String(row.scene).trim();
    byScene.set(scene, (byScene.get(scene) || 0) + 1);
    if (scene === 'private') {
      exceptions += 1;
      if (hasTombstone && toNumber(row.alive, 0) === 1) aliveExceptions += 1;
      const sid = row.sessionId === null || row.sessionId === undefined ? '' : String(row.sessionId).trim();
      if (hasSession && sid !== '') exceptionSessions.add(sid);
      const fid = row.frameId === null || row.frameId === undefined ? '' : String(row.frameId).trim();
      if (fid !== '') exceptionFrames.add(fid);
    }
  }
  out.exceptions = exceptions;
  out.aliveExceptions = hasTombstone ? aliveExceptions : null;
  out.exceptionSessions = hasSession ? exceptionSessions.size : null;
  out.exceptionFrames = exceptionFrames.size;
  out.groupEnvelopeEntries = rows.length;
  out.byScene = sortedCountObject(byScene);
  out.invalidTags = countSql(
    db,
    "SELECT COUNT(*) AS n FROM entries WHERE tags IS NOT NULL AND trim(COALESCE(tags, '')) <> '' AND NOT json_valid(tags)"
  );
  if (out.invalidTags > 0) warnings.push('entries.tags 有 ' + out.invalidTags + ' 条不是合法 JSON，groupEnvelope 判定时忽略');
  return out;
}

function duplicateMetrics(db, keyColumn, E, contentExpr) {
  if (!E.has(keyColumn)) return null;
  const keyWhere = keyColumn + ' IS NOT NULL AND trim(' + keyColumn + ") <> ''";
  const where = contentExpr ? keyWhere + ' AND (' + contentExpr + ')' : keyWhere;

  const collect = (extraWhere) => {
    const w = extraWhere ? where + ' AND (' + extraWhere + ')' : where;
    const baseCount = countSql(db, 'SELECT COUNT(*) AS n FROM entries WHERE ' + w);
    const row = db.prepare(
      'SELECT COUNT(*) AS groups, ' +
        'COALESCE(SUM(c - 1), 0) AS redundantRows, ' +
        'COALESCE(SUM(c), 0) AS rowsInDuplicateGroups, ' +
        'COALESCE(MAX(c), 0) AS maxGroupSize ' +
        'FROM (SELECT ' + keyColumn + ', COUNT(*) AS c FROM entries WHERE ' + w + ' GROUP BY ' + keyColumn + ' HAVING COUNT(*) > 1)'
    ).get();
    return {
      eligibleRows: baseCount,
      groups: toNumber(row ? row.groups : 0),
      redundantRows: toNumber(row ? row.redundantRows : 0),
      rowsInDuplicateGroups: toNumber(row ? row.rowsInDuplicateGroups : 0),
      maxGroupSize: toNumber(row ? row.maxGroupSize : 0),
    };
  };

  const out = collect('');
  out.alive = E.has('tombstone') ? collect('COALESCE(tombstone, 0) = 0') : null;
  return out;
}

function duplicatesReport(db, present, E) {
  const contentExpr = E.has('textNorm') ? notBlankSql('textNorm') : E.has('text') ? notBlankSql('text') : null;
  const out = {
    contentScope: '完全重复只统计正文非空条目（textNorm 非空；缺 textNorm 时用 text 非空）；空正文另见 emptyText；含墓碑；alive 为其中非墓碑子集。',
    textHash: null,
    textNorm: null,
    includingEmptyText: { textHash: null },
  };
  if (!present.entries) return out;
  if (contentExpr) out.textHash = duplicateMetrics(db, 'textHash', E, contentExpr);
  if (E.has('textNorm')) out.textNorm = duplicateMetrics(db, 'textNorm', E, notBlankSql('textNorm'));
  if (E.has('textHash')) out.includingEmptyText.textHash = duplicateMetrics(db, 'textHash', E, null);
  return out;
}

function collectReport(db, databasePath) {
  const schema = readSchema(db);
  const tables = schema.tables;
  const E = schema.cols('entries');
  const F = schema.cols('frames');
  const B = schema.cols('ingest_batches');
  const M = schema.cols('meta');
  const present = {
    entries: tables.has('entries'),
    frames: tables.has('frames'),
    ingest_batches: tables.has('ingest_batches'),
    meta: tables.has('meta'),
  };

  const missingTables = [];
  const missingColumns = [];
  const warnings = [];

  const tableMessages = {
    entries: '缺少表 entries：核心计数未测',
    frames: '缺少表 frames：帧/会话完整性、scene 与批次判定未测',
    ingest_batches: '缺少表 ingest_batches：批次是否 committed 无法判定',
    meta: '缺少表 meta：meta.entry_count 未测',
  };
  for (const name of ['entries', 'frames', 'ingest_batches', 'meta']) {
    if (!present[name]) {
      missingTables.push(name);
      warnings.push(tableMessages[name]);
    }
  }

  const expectedColumns = {
    entries: ['frameId', 'sessionId', 'role', 'identity', 'sourceKind', 'text', 'textNorm', 'tags', 'hasThinking', 'thinkingRef', 'toolRefs', 'injections', 'tombstone', 'textHash'],
    frames: ['frameId', 'sessionId', 'scene', 'batchId', 'messageCount'],
    ingest_batches: ['batchId', 'status'],
    meta: ['key', 'value'],
  };
  for (const table of ['entries', 'frames', 'ingest_batches', 'meta']) {
    if (!present[table]) continue;
    const cols = table === 'entries' ? E : table === 'frames' ? F : table === 'ingest_batches' ? B : M;
    for (const col of expectedColumns[table]) {
      if (!cols.has(col)) {
        missingColumns.push(table + '.' + col);
        warnings.push('缺少列 ' + table + '.' + col + '：相关指标未测或按缺列标记');
      }
    }
  }

  let userVersion = null;
  try {
    const row = db.prepare('PRAGMA user_version').get();
    if (row && row.user_version !== undefined) userVersion = toNumber(row.user_version, null);
  } catch {
    userVersion = null;
  }

  const counts = {
    total: null,
    alive: null,
    tombstone: null,
    textNonEmpty: null,
    textEmpty: null,
    textNormNonEmpty: null,
    textNormEmpty: null,
  };
  if (present.entries) {
    counts.total = countSql(db, 'SELECT COUNT(*) AS n FROM entries');
    if (E.has('tombstone')) {
      const row = db.prepare(
        'SELECT COALESCE(SUM(CASE WHEN COALESCE(tombstone, 0) <> 0 THEN 1 ELSE 0 END), 0) AS tombstone, ' +
          'COALESCE(SUM(CASE WHEN COALESCE(tombstone, 0) = 0 THEN 1 ELSE 0 END), 0) AS alive FROM entries'
      ).get();
      counts.tombstone = toNumber(row ? row.tombstone : 0);
      counts.alive = toNumber(row ? row.alive : 0);
    }
    if (E.has('text')) {
      const row = db.prepare(
        'SELECT COALESCE(SUM(CASE WHEN ' + notBlankSql('text') + ' THEN 1 ELSE 0 END), 0) AS nonEmpty, ' +
          'COALESCE(SUM(CASE WHEN ' + blankSql('text') + ' THEN 1 ELSE 0 END), 0) AS empty FROM entries'
      ).get();
      counts.textNonEmpty = toNumber(row ? row.nonEmpty : 0);
      counts.textEmpty = toNumber(row ? row.empty : 0);
    }
    if (E.has('textNorm')) {
      const row = db.prepare(
        'SELECT COALESCE(SUM(CASE WHEN ' + notBlankSql('textNorm') + ' THEN 1 ELSE 0 END), 0) AS nonEmpty, ' +
          'COALESCE(SUM(CASE WHEN ' + blankSql('textNorm') + ' THEN 1 ELSE 0 END), 0) AS empty FROM entries'
      ).get();
      counts.textNormNonEmpty = toNumber(row ? row.nonEmpty : 0);
      counts.textNormEmpty = toNumber(row ? row.empty : 0);
    }
  }

  const meta = {
    entry_count: null,
    actual: counts.textNormNonEmpty,
    diff: null,
    matches: null,
  };
  if (present.meta && M.has('key') && M.has('value')) {
    const row = db.prepare("SELECT value FROM meta WHERE key = 'entry_count' LIMIT 1").get();
    if (row) {
      const raw = row.value === null || row.value === undefined ? '' : String(row.value).trim();
      if (/^-?\d+$/.test(raw) && Number.isSafeInteger(Number(raw))) meta.entry_count = Number(raw);
      else warnings.push('meta.entry_count 不是整数：未比较');
    } else {
      warnings.push('meta 缺少 entry_count：未比较');
    }
  }
  if (meta.entry_count !== null && meta.actual !== null) {
    meta.diff = meta.entry_count - meta.actual;
    meta.matches = meta.diff === 0;
  }

  const unsearchable = {
    measured: false,
    total: counts.total,
    retrievable: null,
    breakdown: null,
    sumCheck: null,
  };
  const canUnsearchable = Boolean(
    present.entries && present.frames && present.ingest_batches &&
      E.has('tombstone') && E.has('textNorm') && E.has('frameId') &&
      F.has('frameId') && F.has('batchId') &&
      B.has('batchId') && B.has('status')
  );
  if (canUnsearchable) {
    const rows = db.prepare(
      'SELECT CASE ' +
        'WHEN COALESCE(e.tombstone, 0) <> 0 THEN \'tombstone\' ' +
        'WHEN ' + blankSql('e.textNorm') + ' THEN \'emptyTextNorm\' ' +
        'WHEN f.frameId IS NULL THEN \'orphanNoFrame\' ' +
        'WHEN NOT EXISTS (SELECT 1 FROM ingest_batches b WHERE b.batchId = f.batchId AND b.status = \'committed\') THEN \'batchNotCommitted\' ' +
        'ELSE \'retrievable\' END AS bucket, COUNT(*) AS c ' +
        'FROM entries e LEFT JOIN frames f ON f.frameId = e.frameId GROUP BY bucket'
    ).all();
    const buckets = { tombstone: 0, emptyTextNorm: 0, orphanNoFrame: 0, batchNotCommitted: 0, retrievable: 0 };
    for (const row of rows) buckets[String(row.bucket)] = toNumber(row.c);
    unsearchable.measured = true;
    unsearchable.retrievable = buckets.retrievable;
    unsearchable.breakdown = {
      tombstone: buckets.tombstone,
      emptyTextNorm: buckets.emptyTextNorm,
      orphanNoFrame: buckets.orphanNoFrame,
      batchNotCommitted: buckets.batchNotCommitted,
    };
    unsearchable.sumCheck =
      buckets.tombstone + buckets.emptyTextNorm + buckets.orphanNoFrame + buckets.batchNotCommitted + buckets.retrievable ===
      counts.total;
  }

  const emptyText = emptyTextReport(db, present, E, counts);
  const identitySource = identitySourceReport(db, present, E);
  const integrity = integrityReport(db, present, E, F);
  const scene = sceneReport(db, present, F);
  const groupEnvelopeInPrivate = groupEnvelopeReport(db, present, E, F, warnings);
  const duplicates = duplicatesReport(db, present, E);

  return {
    reportVersion: REPORT_VERSION,
    generatedAt: new Date().toISOString(),
    database: databasePath,
    schema: { userVersion, missingTables, missingColumns },
    warnings,
    counts,
    meta,
    unsearchable,
    emptyText,
    identitySource,
    integrity,
    scene,
    groupEnvelopeInPrivate,
    duplicates,
    nearDuplicates: {
      tested: false,
      status: 'not_tested',
      reason: '未测：没有低风险且精确的近似重复口径，本脚本不做相似度估算。',
    },
  };
}

/**
 * 只读打开一个记忆库，在单一只读事务里返回一致快照报告。
 * opts.afterSnapshot: 仅供测试/诊断的钩子；在快照已固定、报告读取前同步调用。
 */
export function inspectMemoryDb(dbPath, opts = {}) {
  if (typeof dbPath !== 'string' || dbPath.trim() === '') throw new Error('数据库路径为空');
  const absolute = resolve(dbPath);
  if (!existsSync(absolute)) throw new Error('帧库不存在：' + absolute);

  const db = new DatabaseSync(absolute, { readOnly: true });
  let inTransaction = false;
  try {
    db.exec('PRAGMA query_only = ON');
    db.exec('BEGIN DEFERRED');
    inTransaction = true;
    // 首个 SELECT 固定 WAL/回滚日志读快照；之后的全部统计都在同一个读事务里。
    db.prepare('SELECT COUNT(*) AS n FROM sqlite_master').get();
    if (typeof opts.afterSnapshot === 'function') opts.afterSnapshot();
    const report = collectReport(db, absolute);
    db.exec('ROLLBACK');
    inTransaction = false;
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

function objectLine(obj) {
  if (!obj) return '未测';
  const entries = Object.entries(obj);
  if (entries.length === 0) return '无';
  return entries.map(([k, v]) => k + ' ' + v).join(' / ');
}

function dupText(obj) {
  if (!obj) return '未测';
  return obj.groups + ' 组 / 冗余 ' + obj.redundantRows + ' 行 / 组内 ' + obj.rowsInDuplicateGroups + ' 行 / 最大组 ' + obj.maxGroupSize;
}

function topGroups(groups, limit = 8) {
  if (!groups || groups.length === 0) return '无';
  const parts = [];
  for (const g of groups.slice(0, limit)) {
    const name = [g.sourceKind, g.identity, g.role, 'thinking=' + fmt(g.hasThinking), 'thinkingRef=' + fmt(g.thinkingRef), 'toolRefs=' + fmt(g.toolRefs), 'injections=' + fmt(g.injections)].join(' / ');
    parts.push(name + ' ×' + g.count);
  }
  if (groups.length > limit) parts.push('另有 ' + (groups.length - limit) + ' 组见 --json');
  return parts.join('；');
}

export function renderText(report) {
  const r = report;
  const c = r.counts || {};
  const lines = [];
  lines.push('记忆库体检（只读 · 单事务快照）');
  lines.push('库：' + r.database + '（schema v' + fmt(r.schema && r.schema.userVersion) + '）');
  lines.push('全表 ' + fmt(c.total) + ' · alive ' + fmt(c.alive) + ' · tombstone ' + fmt(c.tombstone) + ' · 正文非空 ' + fmt(c.textNonEmpty) + ' · 空正文 ' + fmt(c.textEmpty));
  lines.push('textNorm：非空 ' + fmt(c.textNormNonEmpty) + ' · 空 ' + fmt(c.textNormEmpty));
  if (r.meta && r.meta.entry_count !== null && r.meta.actual !== null) {
    lines.push('meta.entry_count：' + r.meta.entry_count + '；实表（textNorm 非空）' + r.meta.actual + '；差（meta−实表）' + (r.meta.diff > 0 ? '+' : '') + r.meta.diff + (r.meta.matches ? '（一致）' : '（不一致）'));
  } else {
    lines.push('meta.entry_count：未测（' + fmt(r.meta && r.meta.entry_count) + ' / 实表 ' + fmt(r.meta && r.meta.actual) + '）');
  }

  const u = r.unsearchable || {};
  if (u.measured) {
    const b = u.breakdown;
    lines.push('不可检索原因（互斥，合计 ' + u.total + '）：墓碑 ' + b.tombstone + ' · textNorm 空 ' + b.emptyTextNorm + ' · 缺帧 ' + b.orphanNoFrame + ' · 未提交批次 ' + b.batchNotCommitted + ' → 可入候选池 ' + u.retrievable + (u.sumCheck ? '' : '（合计校验未过）'));
  } else {
    lines.push('不可检索原因：未测（缺 entries/frames/ingest_batches 的必要表或列）');
  }

  const e = r.emptyText || {};
  if (e.measured) {
    const by = e.by || {};
    lines.push('空正文 ' + e.total + ' 条分类：');
    lines.push('  sourceKind：' + objectLine(by.sourceKind));
    lines.push('  identity：' + objectLine(by.identity));
    lines.push('  role：' + objectLine(by.role));
    lines.push('  hasThinking：' + objectLine(by.hasThinking));
    lines.push('  thinkingRef：' + objectLine(by.thinkingRef));
    lines.push('  toolRefs：' + objectLine(by.toolRefs));
    lines.push('  injections：' + objectLine(by.injections));
    lines.push('  组合：' + topGroups(e.groups));
  } else {
    lines.push('空正文分类：未测（缺 entries.text）');
  }

  const ids = r.identitySource || {};
  lines.push('身份/来源缺失：identity ' + fmt(ids.missingIdentity) + ' · sourceKind ' + fmt(ids.missingSourceKind) + ' · 任一 ' + fmt(ids.missingEither) + ' · 均缺 ' + fmt(ids.missingBoth) + '；identity=unknown ' + fmt(ids.unknownIdentity) + ' · sourceKind 其他值 ' + fmt(ids.nonstandardSourceKind));

  const it = r.integrity || {};
  lines.push('帧/会话完整性：frames ' + fmt(it.frames) + ' · 帧会话 ' + fmt(it.frameSessions) + ' · 条目会话 ' + fmt(it.entrySessions));
  lines.push('  孤儿条目 ' + fmt(it.orphanEntries) + ' · 缺 frameId ' + fmt(it.entriesMissingFrameId) + ' · 条目缺 sessionId ' + fmt(it.entriesMissingSessionId) + ' · 帧缺 sessionId ' + fmt(it.framesMissingSessionId));
  lines.push('  空帧 ' + fmt(it.framesWithoutEntries) + ' · 条目/帧 session 不一致 ' + fmt(it.entryFrameSessionMismatch) + ' · 孤儿会话 ' + fmt(it.orphanEntrySessions) + ' · 帧 messageCount 不一致 ' + fmt(it.frameMessageCountMismatch) + '（空值 ' + fmt(it.frameMessageCountNull) + '，旁证，可能含被过滤条目）');

  const sc = r.scene || {};
  if (sc.measured) {
    const mix = sc.mixedSceneCombinations && sc.mixedSceneCombinations.length
      ? sc.mixedSceneCombinations.map((x) => x.scenes.join('+') + ' ' + x.sessions + ' 会话').join('；')
      : '无';
    lines.push('scene：' + objectLine(sc.framesByScene) + '；空 scene ' + fmt(sc.emptySceneFrames) + ' 帧 / ' + fmt(sc.emptySceneSessions) + ' 会话；同会话混用 ' + fmt(sc.mixedSceneSessions) + ' 会话（' + mix + '）');
  } else {
    lines.push('scene：未测（缺 frames 表或 frames.scene）');
  }

  const ge = r.groupEnvelopeInPrivate || {};
  if (ge.measured) {
    lines.push('tags.groupEnvelope 在 private 的例外：' + fmt(ge.exceptions) + ' 条（alive ' + fmt(ge.aliveExceptions) + '；' + fmt(ge.exceptionSessions) + ' 会话 / ' + fmt(ge.exceptionFrames) + ' 帧）；全表 groupEnvelope ' + fmt(ge.groupEnvelopeEntries) + ' 条（' + objectLine(ge.byScene) + '）' + (ge.invalidTags ? '；非法 tags JSON ' + ge.invalidTags + ' 条' : ''));
  } else {
    lines.push('tags.groupEnvelope 在 private 的例外：未测（需 entries.tags 与 frames.scene）');
  }

  const d = r.duplicates || {};
  lines.push('完全重复（正文非空；全部含墓碑）textHash：' + dupText(d.textHash));
  lines.push('完全重复（正文非空；全部含墓碑）textNorm：' + dupText(d.textNorm));
  if (d.textHash && d.textHash.alive) lines.push('  alive 子集：textHash ' + dupText(d.textHash.alive) + '；textNorm ' + dupText(d.textNorm && d.textNorm.alive));
  const allHash = d.includingEmptyText && d.includingEmptyText.textHash;
  if (allHash) lines.push('  含空正文的 textHash 参照（空正文已单列，仅参照）：' + dupText(allHash));
  const nd = r.nearDuplicates || {};
  lines.push('近重复：未测（status=' + fmt(nd.status) + '）——无低风险精确口径，不估算。');

  const w = r.warnings || [];
  if (w.length) {
    lines.push('警告（' + w.length + '）：');
    for (const item of w) lines.push('  - ' + item);
  }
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
    const report = inspectMemoryDb(dbPath);
    io.stdout.write(args.json ? JSON.stringify(report, null, 2) + '\n' : renderText(report));
    return 0;
  } catch (error) {
    io.stderr.write('记忆库体检失败：' + (error && error.message ? error.message : String(error)) + '\n');
    return 1;
  }
}

const isMain = process.argv[1] && fileURLToPath(import.meta.url) === resolve(process.argv[1]);
if (isMain) {
  process.exitCode = main();
}
