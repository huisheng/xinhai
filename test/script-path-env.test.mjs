/**
 * 脚本口径统一步骤3：路径解析统一认环境变量（且不破坏旧默认）。
 * 所有子进程都隔离 USERPROFILE/HOME 与 DSH_FISH_HOME/DSH_HOME 到临时目录，不触碰真实家目录。
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, existsSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { DatabaseSync } from 'node:sqlite';
import { openDb } from '../lib/store/raw/db/db.js';
import { resolvePaths } from '../lib/store/config.js';
import { DUPLICATE_LEDGER_FILE, emptyDuplicateLedger } from '../lib/governance/duplicate-actions.js';
import { defaultDataDir, defaultDbPath } from '../scripts/memory-health.mjs';
import { parseArgs as parseRawArchiveArgs } from '../scripts/raw-archive.mjs';
import { paths as benchPaths } from '../scripts/bench-common.mjs';

const scripts = {
  memoryHealth: fileURLToPath(new URL('../scripts/memory-health.mjs', import.meta.url)),
  memoryCandidates: fileURLToPath(new URL('../scripts/memory-candidates.mjs', import.meta.url)),
  queryLog: fileURLToPath(new URL('../scripts/query-log-maintenance.mjs', import.meta.url)),
  duplicateAction: fileURLToPath(new URL('../scripts/duplicate-action.mjs', import.meta.url)),
  backupDb: fileURLToPath(new URL('../scripts/backup-db.mjs', import.meta.url)),
  blockNote: fileURLToPath(new URL('../scripts/block-note-build.mjs', import.meta.url)),
  recallBenchmark: fileURLToPath(new URL('../scripts/recall-benchmark.mjs', import.meta.url)),
  migrateTerms: fileURLToPath(new URL('../scripts/migrate-terms-rowid.mjs', import.meta.url)),
  eraseEntry: fileURLToPath(new URL('../scripts/erase-entry.mjs', import.meta.url)),
  drillRestore: fileURLToPath(new URL('../scripts/drill-restore.mjs', import.meta.url)),
  offsiteUpload: fileURLToPath(new URL('../scripts/offsite-upload.mjs', import.meta.url)),
};

function isolatedEnv(home) {
  const env = { ...process.env };
  for (const k of ['DSH_FISH_HOME', 'DSH_HOME', 'XINHAI_DB']) delete env[k];
  env.USERPROFILE = home;
  env.HOME = home;
  return env;
}
function runCli(script, args, env) {
  return spawnSync(process.execPath, ['--experimental-sqlite', '--no-warnings', script, ...args], { encoding: 'utf8', env });
}
function emptyFramesDb(file) {
  const store = openDb(file);
  store.close();
}
function makeEmptyTriIndex(file) {
  const db = new DatabaseSync(file);
  try {
    db.exec('CREATE TABLE sessions(session_id TEXT PRIMARY KEY, created_at INTEGER)');
    db.exec('CREATE TABLE messages(session_id TEXT, seq INTEGER, msg_id TEXT, role TEXT, kind TEXT, content_hash TEXT)');
    db.exec('CREATE TABLE content(hash TEXT PRIMARY KEY, bytes BLOB)');
    db.exec('CREATE TABLE blocks(session_id TEXT, block_id TEXT, ord INTEGER, tier INTEGER, payload_json TEXT, active INTEGER)');
  } finally { db.close(); }
}

test('步骤3 函数层：env trim 生效、显式参数优先、空白 env 回落旧默认', () => {
  const root = mkdtempSync(join(tmpdir(), 'xinhai-step3-fn-'));
  const fish = join(root, 'fish-env');
  const home = join(root, 'home-env');
  mkdirSync(home, { recursive: true });
  const saved = { DSH_FISH_HOME: process.env.DSH_FISH_HOME, DSH_HOME: process.env.DSH_HOME };
  try {
    process.env.DSH_FISH_HOME = '  ' + fish + '  ';
    process.env.DSH_HOME = '\t' + home + '  ';
    assert.equal(defaultDataDir(), join(fish, 'xinhai'));
    assert.equal(defaultDbPath(), join(fish, 'xinhai', 'frames.db'));
    assert.deepEqual(benchPaths(), {
      dshHome: home,
      db: join(fish, 'xinhai', 'frames.db'),
      settings: join(home, 'state', 'dsh-fish-xinhai', 'settings.json'),
    });
    assert.equal(parseRawArchiveArgs(['list']).root, join(fish, 'xinhai'));
    const explicitRoot = join(root, 'explicit-root');
    assert.equal(parseRawArchiveArgs(['list', '--root', explicitRoot]).root, explicitRoot);
    assert.equal(resolvePaths({ fishRoot: join(root, 'arg-fish'), dshHome: join(root, 'arg-home') }).root, join(root, 'arg-fish', 'xinhai'));
    process.env.DSH_FISH_HOME = '   ';
    process.env.DSH_HOME = '';
    const prevUP = process.env.USERPROFILE; const prevHome = process.env.HOME;
    process.env.USERPROFILE = home; process.env.HOME = home;
    try {
      assert.equal(resolvePaths({}).root, join(home, '.dsh-fish', 'xinhai'));
      assert.equal(resolvePaths({}).dshHome, join(home, '.dsh'));
    } finally {
      if (prevUP === undefined) delete process.env.USERPROFILE; else process.env.USERPROFILE = prevUP;
      if (prevHome === undefined) delete process.env.HOME; else process.env.HOME = prevHome;
    }
  } finally {
    for (const [k, v] of Object.entries(saved)) { if (v === undefined) delete process.env[k]; else process.env[k] = v; }
    rmSync(root, { recursive: true, force: true });
  }
});

test('步骤3 CLI：体检/候选/日志/账本/备份跟随 DSH_FISH_HOME（trim），bench/migrate/block-note 跟随 env', () => {
  const root = mkdtempSync(join(tmpdir(), 'xinhai-step3-cli-'));
  try {
    const fish = join(root, 'fish');
    const home = join(root, 'home');
    const dbDir = join(fish, 'xinhai');
    const dbFile = join(dbDir, 'frames.db');
    mkdirSync(dbDir, { recursive: true }); mkdirSync(home, { recursive: true });
    emptyFramesDb(dbFile);
    const env = isolatedEnv(home);
    env.DSH_FISH_HOME = '  ' + fish + '  ';
    env.DSH_HOME = home;

    // memory-health：JSON 的 database 来自 DSH_FISH_HOME（带首尾空白也 trim）
    const health = runCli(scripts.memoryHealth, ['--json'], env);
    assert.equal(health.status, 0, health.stderr);
    assert.equal(JSON.parse(health.stdout).database, dbFile);

    // memory-candidates：未给路径时错误信息里应是 env 指向的库
    const noneFish = join(root, 'fish-none');
    const missing = runCli(scripts.memoryCandidates, ['--json'], { ...env, DSH_FISH_HOME: noneFish });
    assert.equal(missing.status, 1);
    assert.match(missing.stderr, /候选清单失败/);
    assert.ok(missing.stderr.includes(join(noneFish, 'xinhai', 'frames.db')), '应指向 env 数据根：' + missing.stderr);

    // query-log-maintenance：preview --json 的 database
    const qlog = runCli(scripts.queryLog, ['preview', '--json'], env);
    assert.equal(qlog.status, 0, qlog.stderr);
    assert.equal(JSON.parse(qlog.stdout).database, dbFile);

    // duplicate-action list：缺省账本跟随 env 数据根
    writeFileSync(join(dbDir, DUPLICATE_LEDGER_FILE), JSON.stringify(emptyDuplicateLedger()), 'utf8');
    const ledger = runCli(scripts.duplicateAction, ['list', '--json'], env);
    assert.equal(ledger.status, 0, ledger.stderr);
    const ledgerOut = JSON.parse(ledger.stdout);
    assert.equal(ledgerOut.ledgerFile, join(dbDir, DUPLICATE_LEDGER_FILE));
    assert.equal(ledgerOut.exists, true);
    assert.deepEqual(ledgerOut.counts, { active: 0, revoked: 0, pending: 0 });

    // backup-db：无路径参数时快照落在 env 指向的 backup/ 下
    const backup = runCli(scripts.backupDb, ['--keep', '0'], env);
    assert.equal(backup.status, 0, backup.stderr + backup.stdout);
    const snaps = readdirSync(join(dbDir, 'backup')).filter((n) => n.startsWith('frames.db-'));
    assert.ok(snaps.length >= 1, '应有快照目录');
    assert.equal(existsSync(join(dbDir, 'backup', snaps[0], 'frames.db')), true);

    // block-note-build：XINHAI_DB 未设时回落 resolvePaths({}).db；给出 --tri 空库与 --json 作为探针
    const triDir = join(root, 'tri'); mkdirSync(triDir, { recursive: true });
    makeEmptyTriIndex(join(triDir, 'index.db'));
    const outJson = join(root, 'block-note.json');
    const bnEnv = { ...env, XINHAI_DB: '' };
    const bn = runCli(scripts.blockNote, ['--tri', triDir, '--json', outJson], bnEnv);
    assert.equal(bn.status, 0, bn.stderr + bn.stdout);
    assert.equal(JSON.parse(readFileSync(outJson, 'utf8')).xinhaiDb, dbFile);

    // recall-benchmark：settings 位置跟随 DSH_HOME（settings.json 存在时档位标 settings.json，而非 all-on-fallback）
    const settingsDir = join(home, 'state', 'dsh-fish-xinhai');
    mkdirSync(settingsDir, { recursive: true });
    writeFileSync(join(settingsDir, 'settings.json'), JSON.stringify({ features: {} }), 'utf8');
    const cases = join(root, 'cases.json');
    writeFileSync(cases, JSON.stringify([{ query: '星图环带', negative: true }]), 'utf8');
    const rb = runCli(scripts.recallBenchmark, ['--cases', cases], env);
    assert.equal(rb.status, 0, rb.stderr + rb.stdout);
    assert.match(rb.stdout, /基准档位：settings\.json/);

    // migrate-terms-rowid：--dry 默认库跟随 DSH_FISH_HOME（USERPROFILE=临时家目录，若仍写死则找不到库）
    const mt = runCli(scripts.migrateTerms, ['--dry'], env);
    assert.equal(mt.status, 0, mt.stderr + mt.stdout);
    assert.match(mt.stdout, /terms 列：/);
    assert.match(mt.stdout, /迁移前：/);
  } finally {
    try { rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }); } catch { /* Windows 句柄延迟 */ }
  }
});

test('空白 env 回落家目录：erase-entry / drill-restore / offsite-upload 默认路径同口径', () => {
  const root = mkdtempSync(join(tmpdir(), 'xinhai-step5-cli-'));
  try {
    const home = join(root, 'home');
    mkdirSync(home, { recursive: true });
    const expectedRoot = join(home, '.dsh-fish', 'xinhai');
    const expectedPass = join(home, '.dsh', 'state', 'dsh-fish-xinhai', 'offsite.pass');
    for (const blank of ['', '   ']) {
      const env = isolatedEnv(home);
      env.DSH_FISH_HOME = blank;
      env.DSH_HOME = blank;
      env.XINHAI_OFFSITE_PASS = '';

      // erase-entry status --json：默认 erasureRoot 由 dataRoot 推出，可反查 dataRoot 是否回落家目录。
      const er = runCli(scripts.eraseEntry, ['status', '--json'], env);
      assert.equal(er.status, 0, er.stderr + er.stdout);
      const erOut = JSON.parse(er.stdout);
      assert.equal(erOut.erasureRoot, join(home, '.dsh-fish', 'xinhai-erasure'), `空白 env (${JSON.stringify(blank)}) 应回落家目录`);

      // drill-restore / offsite-upload：无口令时错误信息带出默认 passFile（dshHome 推导）。
      const drill = runCli(scripts.drillRestore, [], env);
      assert.equal(drill.status, 1, drill.stderr + drill.stdout);
      assert.ok(drill.stderr.includes(expectedPass), `drill-restore 应回落到 ${expectedPass}：${drill.stderr}`);

      const offsite = runCli(scripts.offsiteUpload, [], env);
      assert.equal(offsite.status, 2, offsite.stderr + offsite.stdout);
      assert.ok(offsite.stderr.includes(expectedPass), `offsite-upload 应回落到 ${expectedPass}：${offsite.stderr}`);
    }
  } finally {
    try { rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }); } catch { /* Windows 句柄延迟 */ }
  }
});
