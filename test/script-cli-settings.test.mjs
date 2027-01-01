/**
 * 脚本口径统一步骤2：写路径遇到坏 settings.json 必须 fail-closed。
 * import-all / admin collect / rebuild-from-cold 在打开或写入目标库之前退出 1；
 * 只读命令（admin diag）保持告警并按出厂默认展示；文件不存在仍按旧默认。
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { zstdCompressSync } from 'node:zlib';
import { openDb } from '../lib/store/raw/db/db.js';

const importScript = fileURLToPath(new URL('../scripts/import-all.mjs', import.meta.url));
const adminScript = fileURLToPath(new URL('../scripts/admin.mjs', import.meta.url));
const rebuildScript = fileURLToPath(new URL('../scripts/rebuild-from-cold.mjs', import.meta.url));

function sessionText(id) {
  const ts = 1733452800000;
  return [
    JSON.stringify({ type: 'session', id, createdAt: ts, cwd: 'C:/work', agentPreset: 'desktop', data: {} }),
    JSON.stringify({ type: 'turn/start', seq: 1, time: ts, data: { turn: 1 } }),
    JSON.stringify({ type: 'user/message', seq: 2, time: ts + 1000, data: { source: { kind: 'user' }, content: [{ type: 'text', text: '嗯' }] } }),
    JSON.stringify({ type: 'assistant/message', seq: 4, time: ts + 2000, data: { turn: 1, message: { content: [{ type: 'text', text: '内环偏冷色，外环偏暖色，中间有尘埃带。' }] } } }),
  ].join('\n');
}
function writeSession(dshHome, id) {
  const dir = join(dshHome, 'sessions', 'ws', id);
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, 'session.v4.jsonl.zstd'), zstdCompressSync(Buffer.from(sessionText(id))));
}
function writeSettings(dshHome, raw) {
  const dir = join(dshHome, 'state', 'dsh-fish-xinhai');
  mkdirSync(dir, { recursive: true });
  const file = join(dir, 'settings.json');
  writeFileSync(file, raw, 'utf8');
  return file;
}
function runCli(script, args, root, extraEnv = {}) {
  return spawnSync(process.execPath, ['--experimental-sqlite', '--no-warnings', script, ...args], {
    encoding: 'utf8',
    env: { ...process.env, DSH_FISH_HOME: join(root, 'iso-fish'), DSH_HOME: join(root, 'iso-home'), ...extraEnv },
  });
}

test('步骤2 import-all：坏 settings 不存在/坏 JSON/非对象均停写，合法配置照常读 scope 并导入', () => {
  const root = mkdtempSync(join(tmpdir(), 'xinhai-step2-import-'));
  try {
    const dshHome = join(root, 'dsh'); const fishRoot = join(root, 'fish');
    mkdirSync(fishRoot, { recursive: true });
    writeSession(dshHome, 'session-step2');
    const bad = [
      ['{broken', /settings\.json 读不了，已停止采集（不写库）/],
      ['[]', /settings\.json 不是对象，已停止采集（不写库）/],
      ['null', /settings\.json 不是对象，已停止采集（不写库）/],
    ];
    for (let i = 0; i < bad.length; i++) {
      const [raw, pattern] = bad[i];
      writeSettings(dshHome, raw);
      const dataDir = join(root, 'data-bad-' + i);
      // 给了 --scope 时旧代码会跳过 scope 读取；ownerSpeaker 仍读 settings，必须仍被拦住。
      const r = runCli(importScript, ['--fish-root', fishRoot, '--dsh-home', dshHome, '--data-dir', dataDir, '--scope', 'C:/work', '--features', 'off'], root);
      assert.equal(r.status, 1, '坏 settings 应退出 1：' + r.stderr + r.stdout);
      assert.match(r.stderr, pattern);
      assert.equal(existsSync(join(dataDir, 'frames.db')), false, '停止前不得打开或写入帧库');
    }
    // 合法 settings：不给 --scope 时从 collect.scope 取范围，正常导入。
    writeSettings(dshHome, JSON.stringify({ collect: { scope: ['C:/work'], ownerSpeaker: '主人' } }));
    const dataDir = join(root, 'data-ok');
    const ok = runCli(importScript, ['--fish-root', fishRoot, '--dsh-home', dshHome, '--data-dir', dataDir, '--features', 'off'], root);
    assert.equal(ok.status, 0, ok.stderr || ok.stdout);
    assert.match(ok.stdout, /枚举 1 份 · 待采 1 · 本次导入 1/);
    assert.equal(existsSync(join(dataDir, 'frames.db')), true);
  } finally {
    rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
});

test('步骤2 admin：collect 坏 settings 也停写；只读 diag 仍告警并按出厂默认继续', () => {
  const root = mkdtempSync(join(tmpdir(), 'xinhai-step2-admin-'));
  try {
    const dshHome = join(root, 'dsh'); const fishRoot = join(root, 'fish');
    mkdirSync(fishRoot, { recursive: true });
    writeSession(dshHome, 'session-step2-admin');
    writeSettings(dshHome, '{broken');
    const dataDir = join(root, 'data-collect');
    const r = runCli(adminScript, ['collect', '--fish-root', fishRoot, '--dsh-home', dshHome, '--data-dir', dataDir, '--scope', 'C:/work'], root);
    assert.equal(r.status, 1, 'admin collect 坏 settings 应退出 1：' + r.stderr + r.stdout);
    assert.match(r.stderr, /settings\.json 读不了，已停止采集（不写库）/);
    assert.equal(existsSync(join(dataDir, 'frames.db')), false, '停止前不得打开或写入帧库');
    // 只读 diag：先备一个空库，坏 settings 仍只告警并继续。
    const diagDir = join(root, 'data-diag'); mkdirSync(diagDir, { recursive: true });
    const seeded = openDb(join(diagDir, 'frames.db')); seeded.close();
    const d = runCli(adminScript, ['diag', '--fish-root', fishRoot, '--dsh-home', dshHome, '--data-dir', diagDir], root);
    assert.equal(d.status, 0, d.stderr || d.stdout);
    assert.match(d.stderr, /settings\.json 读不了，按出厂默认/);
    assert.match(d.stdout, /路径：/);
  } finally {
    rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
});

test('步骤2 rebuild-from-cold：坏 settings 在读/建目标库前退出，目标库不产生', () => {
  const root = mkdtempSync(join(tmpdir(), 'xinhai-step2-rebuild-'));
  try {
    const dshHome = join(root, 'dsh'); const coldDir = join(root, 'cold'); const fishRoot = join(root, 'fish');
    mkdirSync(coldDir, { recursive: true }); mkdirSync(fishRoot, { recursive: true });
    const bad = [
      ['{broken', /settings\.json 读不了，已停止重建（未打开目标库）/],
      ['[1,2]', /settings\.json 不是对象，已停止重建（未打开目标库）/],
    ];
    for (let i = 0; i < bad.length; i++) {
      const [raw, pattern] = bad[i];
      writeSettings(dshHome, raw);
      const targetDb = join(root, 'rebuild-' + i + '.db');
      const r = runCli(rebuildScript, ['--fish-root', fishRoot, '--data-dir', join(root, 'data-' + i), '--cold', coldDir, '--db', targetDb], root, { DSH_HOME: dshHome });
      assert.equal(r.status, 1, '坏 settings 应退出 1：' + r.stderr + r.stdout);
      assert.match(r.stderr, pattern);
      assert.equal(existsSync(targetDb), false, '停止前不得打开或创建目标库');
    }
  } finally {
    rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
});
