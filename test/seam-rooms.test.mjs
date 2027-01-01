/**
 * seam-rooms.test.mjs —— 观隙房间表（已迁入 store/config.js）：配置解析、cwd 归一化、
 * 分段前缀匹配、日期工具。阶段 3 删 lib/seam/rooms.js 后改测 store/config.js 的唯一实现。
 */

import { test } from 'node:test'
import assert from 'node:assert/strict'
import * as seam from '../lib/store/config.js'

const skip = false

test('parseSeamConfig：缺省 / 未启用 / 顶层与 xinhai 包裹 / 直接段', { skip }, () => {
  const { parseSeamConfig } = seam
  const empty = parseSeamConfig()
  assert.equal(empty.enabled, false)
  assert.equal(empty.thresholdDays, 1)
  assert.deepEqual(empty.rooms, [])

  assert.equal(parseSeamConfig({}).enabled, false)
  assert.equal(parseSeamConfig({ seam: { enabled: true } }).enabled, true)
  assert.equal(parseSeamConfig({ xinhai: { seam: { enabled: true } } }).enabled, true)
  assert.equal(parseSeamConfig({ enabled: true, rooms: [] }).enabled, true)
  assert.equal(parseSeamConfig({ enabled: 'true' }).enabled, false, '必须严格 === true')
  assert.equal(parseSeamConfig(null).enabled, false)
})

test('parseSeamConfig：thresholdDays 默认 1，0 合法，非法回退，封顶', { skip }, () => {
  const { parseSeamConfig } = seam
  assert.equal(parseSeamConfig({ seam: { thresholdDays: 0 } }).thresholdDays, 0)
  assert.equal(parseSeamConfig({ seam: { thresholdDays: 2 } }).thresholdDays, 2)
  assert.equal(parseSeamConfig({ seam: { thresholdDays: '3' } }).thresholdDays, 3)
  assert.equal(parseSeamConfig({ seam: { thresholdDays: -5 } }).thresholdDays, 0)
  assert.equal(parseSeamConfig({ seam: { thresholdDays: 'abc' } }).thresholdDays, 1)
  assert.equal(parseSeamConfig({ seam: { thresholdDays: 99999 } }).thresholdDays, 3650)
})

test('parseSeamConfig：房间必填 name+cwd；word/briefHint/books/form 归一', { skip }, () => {
  const { parseSeamConfig, DEFAULT_WORD } = seam
  const cfg = parseSeamConfig({
    seam: {
      enabled: true,
      rooms: [
        { name: '示例房甲', cwd: 'C:\\Users\\X\\.dsh-fish\\home', ledger: 'C:\\Users\\X\\.dsh-fish\\diary', form: 'daily-files' },
        { name: '', cwd: 'C:/x' },
        { name: '无cwd' },
        { name: '路过', cwd: 'C:/ws/示例工作区', ledger: 'C:/ws/示例工作区/流水账.md', form: 'single-file', word: ' 小账 ', briefHint: ' 先读旧篇 ', books: ['一', ' 二 ', ''] },
        { name: '空簿', cwd: 'C:/ws/空', ledger: 'C:/ws/空/账.md', form: 'single-file', books: [] },
      ],
    },
  })
  assert.equal(cfg.rooms.length, 3)
  const echo = cfg.rooms.find((r) => r.name === '示例房甲')
  assert.equal(echo.cwdKey, 'c:/users/x/.dsh-fish/home')
  assert.equal(echo.form, 'daily-files')
  assert.equal(echo.word, DEFAULT_WORD)
  assert.equal(echo.briefHint, '')
  assert.equal(echo.books, null, '未配置 books = 不设白名单（null）')
  const lu = cfg.rooms.find((r) => r.name === '路过')
  assert.equal(lu.cwdKey, 'c:/ws/示例工作区')
  assert.equal(lu.form, 'single-file')
  assert.equal(lu.word, '小账')
  assert.equal(lu.briefHint, '先读旧篇')
  assert.deepEqual(lu.books, ['一', '二'])
  const empty = cfg.rooms.find((r) => r.name === '空簿')
  assert.deepEqual(empty.books, [], '显式空数组保留（白名单为空）')
})

test('normalizeCwd：大小写 / 反斜杠 / 重复斜杠 / 尾斜杠 / 空值', { skip }, () => {
  const { normalizeCwd } = seam
  assert.equal(normalizeCwd('C:\\Users\\X\\隔壁\\'), 'c:/users/x/隔壁')
  assert.equal(normalizeCwd('  c:/users/X/隔壁///  '), 'c:/users/x/隔壁')
  assert.equal(normalizeCwd('c:/'), 'c:')
  assert.equal(normalizeCwd('C:\\'), 'c:')
  assert.equal(normalizeCwd('/'), '/')
  assert.equal(normalizeCwd(''), '')
  assert.equal(normalizeCwd(null), '')
  assert.equal(normalizeCwd(undefined), '')
})

test('roomOfCwd：精确 / 子目录算本屋 / 大小写与斜杠归一 / 隔壁旧不命中 / 多屋取最长', { skip }, () => {
  const { parseSeamConfig, roomOfCwd } = seam
  const cfg = parseSeamConfig({
    seam: {
      enabled: true,
      rooms: [
        { name: '示例房甲', cwd: 'C:\\Users\\example\\.dsh-fish\\home', ledger: 'C:\\d', form: 'daily-files' },
        { name: '隔壁', cwd: 'C:\\Users\\example\\Documents\\deepseek-harness\\default-workspace\\隔壁', ledger: 'C:\\g', form: 'daily-files' },
        { name: '示例工作区', cwd: 'C:\\Users\\example\\Documents\\deepseek-harness\\default-workspace\\示例工作区', ledger: 'C:\\l\\流水账.md', form: 'single-file' },
        { name: '深屋', cwd: 'C:/Users/example/Documents/deepseek-harness/default-workspace/隔壁/里间', ledger: 'C:/s', form: 'daily-files' },
      ],
    },
  })
  assert.equal(roomOfCwd('C:\\Users\\example\\.dsh-fish\\home', cfg)?.name, '示例房甲')
  assert.equal(roomOfCwd('c:/users/example/.dsh-fish/HOME/', cfg)?.name, '示例房甲')
  assert.equal(roomOfCwd('c:/users/example/.dsh-fish/home/sub/dir', cfg)?.name, '示例房甲', '子目录算本屋')
  assert.equal(roomOfCwd('C:\\Users\\example\\Documents\\deepseek-harness\\default-workspace\\隔壁', cfg)?.name, '隔壁')
  assert.equal(roomOfCwd('c:/users/example/documents/deepseek-harness/default-workspace/隔壁/notes', cfg)?.name, '隔壁')
  assert.equal(roomOfCwd('c:/users/example/documents/deepseek-harness/default-workspace/隔壁旧', cfg), null, '隔壁旧不能命中隔壁')
  assert.equal(roomOfCwd('C:\\Users\\example\\Documents\\deepseek-harness\\default-workspace\\隔壁\\里间\\a', cfg)?.name, '深屋', '嵌套房间取最长前缀')
  assert.equal(roomOfCwd('C:/Users/example/Documents/deepseek-harness/default-workspace', cfg), null, '父目录不是任何一间屋')
  assert.equal(roomOfCwd('C:/elsewhere', cfg), null)
  assert.equal(roomOfCwd('', cfg), null)
  assert.equal(roomOfCwd(null, cfg), null)
  assert.equal(roomOfCwd('C:/x', [{ name: '数组屋', cwd: 'C:/x' }])?.name, '数组屋', '支持直接传 rooms 数组')
})

test('配置分两段：顶层 rooms 权威；没有顶层时只读回退旧 seam.rooms；并存以顶层为准并报冲突', { skip }, () => {
  const { parseSeamConfig } = seam
  const topRoom = { name: '顶层屋', cwd: 'C:/ws/顶层', ledger: 'C:/ws/顶层', form: 'daily-files' }
  const legacyRoom = { name: '旧屋', cwd: 'C:/ws/旧', ledger: 'C:/ws/旧', form: 'daily-files' }

  // 新部署：顶层 rooms + seam 段（只有开关等）
  const top = parseSeamConfig({ rooms: [topRoom], seam: { enabled: true, thresholdDays: 2 } })
  assert.equal(top.enabled, true)
  assert.equal(top.thresholdDays, 2)
  assert.equal(top.configSource, 'top')
  assert.equal(top.conflict, false)
  assert.deepEqual(top.rooms.map((r) => r.name), ['顶层屋'])

  // 旧配置：只有 seam.rooms → 只读回退（不迁移、不写盘）
  const legacy = parseSeamConfig({ seam: { enabled: true, rooms: [legacyRoom] } })
  assert.equal(legacy.enabled, true)
  assert.equal(legacy.configSource, 'legacy')
  assert.equal(legacy.conflict, false)
  assert.deepEqual(legacy.rooms.map((r) => r.name), ['旧屋'])

  // 并存：以顶层为准，忽略旧段，记 conflict（不合并、不删）
  const both = parseSeamConfig({ rooms: [topRoom], seam: { enabled: true, rooms: [legacyRoom] } })
  assert.equal(both.configSource, 'top')
  assert.equal(both.conflict, true)
  assert.deepEqual(both.rooms.map((r) => r.name), ['顶层屋'], '并存时顶层为准')

  // xinhai 包裹也认顶层 rooms；删掉 seam 段（房间还在）→ 按配置单源默认启用（books 仍能列）
  const wrapped = parseSeamConfig({ xinhai: { rooms: [topRoom], seam: { enabled: true } } })
  assert.equal(wrapped.configSource, 'top')
  assert.deepEqual(wrapped.rooms.map((r) => r.name), ['顶层屋'])
  const noSeam = parseSeamConfig({ rooms: [topRoom] })
  assert.equal(noSeam.enabled, true, 'seam 段删掉、顶层 rooms 留着 → 默认启用')
  assert.equal(noSeam.configSource, 'top')
  assert.deepEqual(noSeam.rooms.map((r) => r.name), ['顶层屋'])
  assert.equal(parseSeamConfig({ rooms: [topRoom], seam: { enabled: false } }).enabled, false, '显式 enabled:false 仍关闭')

  // 顶层空数组：视为顶层已配置（空名单），不回退旧段；与旧段并存仍记冲突
  const emptyTop = parseSeamConfig({ rooms: [], seam: { enabled: true, rooms: [legacyRoom] } })
  assert.equal(emptyTop.configSource, 'top')
  assert.equal(emptyTop.conflict, true)
  assert.deepEqual(emptyTop.rooms, [])
})

test('配置分两段：seam.word / seam.briefHint 作全局默认，rooms 内覆盖优先', { skip }, () => {
  const { parseSeamConfig } = seam
  const cfg = parseSeamConfig({
    rooms: [
      { name: '甲', cwd: 'C:/ws/a', ledger: 'C:/ws/a', form: 'daily-files' },
      { name: '乙', cwd: 'C:/ws/b', ledger: 'C:/ws/b', form: 'daily-files', word: '小账', briefHint: '本屋句式 {date} {books}' },
    ],
    seam: { enabled: true, word: '笔记', briefHint: '全局句式 {date} {books}' },
  })
  const jia = cfg.rooms.find((r) => r.name === '甲')
  const yi = cfg.rooms.find((r) => r.name === '乙')
  assert.equal(jia.word, '笔记')
  assert.equal(jia.briefHint, '全局句式 {date} {books}')
  assert.equal(yi.word, '小账')
  assert.equal(yi.briefHint, '本屋句式 {date} {books}')
  // 旧段里的全局覆盖同样生效
  const legacy = parseSeamConfig({ seam: { enabled: true, word: '旧词', rooms: [{ name: '丙', cwd: 'C:/ws/c' }] } })
  assert.equal(legacy.rooms[0].word, '旧词')
})

test('wordOf：缺省「账本」，可覆盖', { skip }, () => {
  const { wordOf } = seam
  assert.equal(wordOf(null), '账本')
  assert.equal(wordOf({}), '账本')
  assert.equal(wordOf({ word: '  ' }), '账本')
  assert.equal(wordOf({ word: '小账' }), '小账')
})

test('日期工具：isYmd / daysBetween / ymdOf / formatYmd', { skip }, () => {
  const { isYmd, daysBetween, ymdOf, formatYmd } = seam
  assert.equal(isYmd('2026-12-20'), true)
  assert.equal(isYmd('2024-02-29'), true)
  assert.equal(isYmd('2026-02-29'), false)
  assert.equal(isYmd('2026-13-01'), false)
  assert.equal(isYmd('2026-00-10'), false)
  assert.equal(isYmd('2026-12-32'), false)
  assert.equal(isYmd('2026-1-2'), false)
  assert.equal(isYmd(''), false)
  assert.equal(daysBetween('2026-12-18', '2026-12-20'), 2)
  assert.equal(daysBetween('2026-12-20', '2026-12-20'), 0)
  assert.equal(daysBetween('2026-12-20', '2026-12-18'), -2)
  assert.equal(daysBetween('2026-12-18', '2026-13-01'), null)
  assert.equal(daysBetween('bad', '2026-12-20'), null)
  assert.equal(formatYmd(2026, 1, 2), '2026-01-02')
  // 时区换算：UTC 16:30 在 Asia/Shanghai 已是次日
  assert.equal(ymdOf(Date.UTC(2026, 11, 19, 16, 30), 'Asia/Shanghai'), '2026-12-20')
  assert.equal(ymdOf(Date.UTC(2026, 11, 19, 15, 30), 'Asia/Shanghai'), '2026-12-19')
  assert.equal(ymdOf(Date.UTC(2026, 11, 20, 12, 0), 'UTC'), '2026-12-20')
  assert.equal(ymdOf('2026-12-20'), '2026-12-20')
  assert.equal(ymdOf('not-a-date'), '')
  // 非法时区退回本地，不抛
  assert.equal(ymdOf(Date.now(), 'Not/AZone').length, 10)
})
