/**
 * seam-ledger.test.mjs —— 观隙读账本三层：daily-files / single-file / mtime 兜底，以及读盘边界。
 * 全程临时目录；不碰 live。
 */

import { test, before, after } from 'node:test'
import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, utimesSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import * as seam from '../lib/store/hinge/serve/books.js'

const skip = false

let root
before(() => {
  root = mkdtempSync(join(tmpdir(), 'xinhai-seam-ledger-'))
})
after(() => {
  rmSync(root, { recursive: true, force: true })
})

function dir(name) {
  const path = join(root, name)
  mkdirSync(path, { recursive: true })
  return path
}
function write(dirPath, name, text) {
  const file = join(dirPath, name)
  writeFileSync(file, text, 'utf8')
  return file
}
function setMtime(file, y, m, d) {
  const when = new Date(y, m - 1, d, 12, 0, 0)
  utimesSync(file, when, when)
}

test('daily-files：取文件名最大日，附记同一天也算，非 md / 非法日期 / 未来日期不算', { skip }, () => {
  const { lastWrite } = seam
  const d = dir('daily-main')
  write(d, '2026-12-18.md', '# 18\n')
  write(d, '2026-12-19.md', '# 19\n')
  write(d, '2026-12-19-附记.md', '# 19 附记\n')
  write(d, 'notes.md', '# 没日期\n')
  write(d, '2026-12-20.txt', '不是 md\n')
  write(d, '2026-13-40.md', '# 非法日期\n')
  write(d, '2099-01-01.md', '# 未来\n')
  const room = { name: '屋', ledger: d, form: 'daily-files' }

  const a = lastWrite(room, { today: '2026-12-20' })
  assert.equal(a.ok, true)
  assert.equal(a.date, '2026-12-19')
  assert.equal(a.source, 'daily-files')
  assert.equal(a.reliable, true)

  const b = lastWrite(room, { today: '2026-12-19' })
  assert.equal(b.date, '2026-12-19', '同一天有附记也算')

  const c = lastWrite(room, { today: '2026-12-18' })
  assert.equal(c.date, '2026-12-18', '晚于今天的文件名不认')
})

test('daily-files：有 md 但没日期 → mtime 兜底并标不可靠', { skip }, () => {
  const { lastWrite } = seam
  const d = dir('daily-mtime')
  const f = write(d, '随便记.md', '# 没日期\n')
  setMtime(f, 2026, 12, 18)
  const r = lastWrite({ ledger: d, form: 'daily-files' }, { today: '2026-12-20' })
  assert.equal(r.ok, true)
  assert.equal(r.date, '2026-12-18')
  assert.equal(r.source, 'mtime')
  assert.equal(r.reliable, false)
  assert.ok(r.note)
})

test('daily-files：空目录 / 不存在 / 未配置 分别回 empty / unreadable / unconfigured', { skip }, () => {
  const { lastWrite } = seam
  const emptyDir = dir('daily-empty')
  assert.deepEqual(lastWrite({ ledger: emptyDir, form: 'daily-files' }, { today: '2026-12-20' }), { ok: false, error: 'empty' })
  assert.deepEqual(lastWrite({ ledger: join(root, 'no-such-dir'), form: 'daily-files' }, { today: '2026-12-20' }), { ok: false, error: 'unreadable' })
  assert.deepEqual(lastWrite({ ledger: '', form: 'daily-files' }, { today: '2026-12-20' }), { ok: false, error: 'unconfigured' })
})

test('daily-files：不跟符号链接文件', { skip }, (t) => {
  const { lastWrite } = seam
  const realDir = dir('daily-real')
  const realFile = write(realDir, '2026-12-25.md', '# 未来\n')
  const d = dir('daily-link')
  write(d, '2026-12-17.md', '# 17\n')
  try {
    symlinkSync(realFile, join(d, '2026-12-19.md'), 'file')
  } catch {
    t.diagnostic('当前环境不能建文件符号链接，跳过链接忽略验证')
    assert.equal(lastWrite({ ledger: d, form: 'daily-files' }, { today: '2026-12-20' }).date, '2026-12-17')
    return
  }
  const r = lastWrite({ ledger: d, form: 'daily-files' }, { today: '2026-12-20' })
  assert.equal(r.date, '2026-12-17', '符号链接指向的 12-19 不算')
})

test('daily-files：账本目录本身是目录联接时整体不读', { skip }, (t) => {
  const { lastWrite } = seam
  const target = dir('daily-junction-target')
  write(target, '2026-12-19.md', '# 19\n')
  const link = join(root, 'daily-junction-link')
  try {
    symlinkSync(target, link, 'junction')
  } catch {
    t.diagnostic('当前环境不能建目录联接，跳过')
    return
  }
  const r = lastWrite({ ledger: link, form: 'daily-files' }, { today: '2026-12-20' })
  assert.deepEqual(r, { ok: false, error: 'unreadable' })
})

test('single-file：只认二级标题 M-D（可带夜/凌晨），批注 / 正文 / 同目录别的文件不算', { skip }, () => {
  const { lastWrite } = seam
  const d = dir('single-main')
  const f = write(d, '流水账.md', [
    '# 流水账',
    '## 批注（置顶，不参与日期）',
    '12-25 正文里写个日期不算',
    '### 12-25 三级标题不算',
    '## 12-06 夜 · 第十六笔',
    '## 12-17 凌晨 · 第十七笔',
    '## 12-18 · 第十八笔 · 门牌',
    '```',
    '## 12-30 围栏代码块里的不算',
    '```',
    '## 12-18 补充一句同一天',
    '',
  ].join('\n'))
  // 同目录另一篇更晚的 日记.md 不扫（single-file 只认配置那一本）
  write(d, '日记.md', '## 12-19 · 不该被读到\n')
  const room = { ledger: f, form: 'single-file' }

  const a = lastWrite(room, { today: '2026-12-20' })
  assert.equal(a.ok, true)
  assert.equal(a.date, '2026-12-18')
  assert.equal(a.source, 'single-file')
  assert.equal(a.reliable, true)

  // 12-10 看：12-06 → 2026-12-06；12-17/12-18 不晚于今天的最近日期是 2025 年，最大仍是 12-06
  assert.equal(lastWrite(room, { today: '2026-12-10' }).date, '2026-12-06')

  // 跨年：今天 2026-01-03，## 12-18 归 2025-12-18
  const g = write(d, '跨年.md', '## 12-18 · 去年\n')
  assert.equal(lastWrite({ ledger: g, form: 'single-file' }, { today: '2026-01-03' }).date, '2025-12-18')
  void f
})

test('single-file：只有批注 / 围栏里的日期 → mtime 兜底并标不可靠', { skip }, () => {
  const { lastWrite } = seam
  const d = dir('single-mtime')
  const f = write(d, '账.md', '## 批注（置顶）\n```\n## 12-18\n```\n')
  setMtime(f, 2026, 12, 18)
  const r = lastWrite({ ledger: f, form: 'single-file' }, { today: '2026-12-20' })
  assert.equal(r.ok, true)
  assert.equal(r.date, '2026-12-18')
  assert.equal(r.source, 'mtime')
  assert.equal(r.reliable, false)
})

test('single-file：空文件 / 不存在 / 非 md / 符号链接 都不猜', { skip }, (t) => {
  const { lastWrite } = seam
  const d = dir('single-empty')
  const empty = write(d, '空.md', '   \n')
  assert.deepEqual(lastWrite({ ledger: empty, form: 'single-file' }, { today: '2026-12-20' }), { ok: false, error: 'empty' })
  assert.deepEqual(lastWrite({ ledger: join(d, '没有.md'), form: 'single-file' }, { today: '2026-12-20' }), { ok: false, error: 'unreadable' })
  const txt = write(d, '账.txt', '## 12-18\n')
  assert.deepEqual(lastWrite({ ledger: txt, form: 'single-file' }, { today: '2026-12-20' }), { ok: false, error: 'unreadable' })

  const real = write(d, '真账.md', '## 12-18\n')
  const link = join(d, '链账.md')
  try {
    symlinkSync(real, link, 'file')
  } catch {
    t.diagnostic('当前环境不能建文件符号链接，跳过')
    return
  }
  assert.deepEqual(lastWrite({ ledger: link, form: 'single-file' }, { today: '2026-12-20' }), { ok: false, error: 'unreadable' })
})

test('scan：daily-files 认文件名日期、single-file 认二级标题日期（去重排序）', { skip }, () => {
  const { scan } = seam
  const d = dir('scan-daily')
  write(d, '2026-12-18.md', '# 18\n')
  write(d, '2026-12-19.md', '# 19\n')
  write(d, '2026-12-19-附记.md', '# 19 附记\n')
  write(d, '无日期.md', 'x\n')
  const result = scan({ ledger: d, form: 'daily-files' }, { today: '2026-12-20' })
  assert.equal(result.ok, true)
  assert.deepEqual(result.dates, ['2026-12-18', '2026-12-19'])
  assert.equal(result.source, 'daily-files')

  const f = write(dir('scan-single'), '流水账.md', '## 12-18 · 甲\n## 12-06 夜\n## 批注\n')
  const single = scan({ ledger: f, form: 'single-file' }, { today: '2026-12-20' })
  assert.equal(single.ok, true)
  assert.deepEqual(single.dates, ['2026-12-06', '2026-12-18'])
  assert.equal(single.source, 'single-file')

  const missing = scan({ ledger: join(root, 'none'), form: 'daily-files' })
  assert.equal(missing.ok, false)
  assert.equal(missing.error, 'unreadable')
})
