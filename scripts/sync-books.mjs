#!/usr/bin/env node
/**
 * sync-books.mjs —— 手写本库（记忆库侧）收录 / 旧配置迁移脚本：不启会话也能跑。
 *
 * 做什么：
 *   - 迁移旧配置：settings.json 里只有 `seam.rooms` 而没有顶层 `rooms[]` 时，先备份
 *     settings.json.bak，再把房间原样搬到顶层、删旧段、留一行日志（新旧并存只报冲突、以顶层为准）；
 *   - 收录手写本：按顶层 rooms[] 的白名单（ledger 自动算一本 + books[]）扫文件，比内容哈希，
 *     变了整篇复制进 seam-texts.db 的 book_docs 表，没变跳过；本地删了只标 stale、不删行。
 *
 * 用法：
 *   node scripts/sync-books.mjs [--dry-run] [--apply] [--db <seam-texts.db>]
 *                               [--settings <settings.json>] [--data-dir <dir>]
 *                               [--fish-root <dir>] [--dsh-home <dir>]
 *                               [--today <YYYY-MM-DD>] [--help]
 *
 * 默认 dry-run：只预览会迁移什么、各屋新增/更新/未变/标失存多少，不写 settings、不建库。
 * --apply：真正迁移 + 写库。本脚本不 import lib/seam（观隙卸载后照常工作）。
 */

import { pathToFileURL } from 'node:url'
import { resolvePaths, migrateLegacyRooms, roomsFromConfig } from '../lib/store/config.js'
import { readSettingsFile, settingsPathFor } from '../lib/store/index.js'
import { booksDbPath } from '../lib/store/raw/books.js'
import { syncBooks } from '../lib/store/hinge/intake/books.js'

const USAGE = [
  '用法：node scripts/sync-books.mjs [--dry-run] [--apply] [--db <seam-texts.db>]',
  '                              [--settings <settings.json>] [--data-dir <dir>]',
  '                              [--fish-root <dir>] [--dsh-home <dir>] [--today <YYYY-MM-DD>] [--help]',
  '',
  '默认 dry-run：只预览迁移与收录变化，不写 settings、不建库；--apply 才真正写入。',
  '手写本库默认在 <dataDir>/seam-texts.db（dataDir 缺省为 <fishRoot>/xinhai）；',
  'settings.json 默认在 <dshHome>/state/dsh-fish-xinhai/settings.json。',
].join('\n')

export function parseArgv(argv = []) {
  const out = {
    apply: false,
    help: false,
    db: '',
    settings: '',
    dataDir: '',
    fishRoot: '',
    dshHome: '',
    today: '',
  }
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]
    switch (a) {
      case '--apply':
        out.apply = true
        break
      case '--dry-run':
        out.apply = false
        break
      case '--db':
        out.db = argv[++i]
        break
      case '--settings':
        out.settings = argv[++i]
        break
      case '--data-dir':
        out.dataDir = argv[++i]
        break
      case '--fish-root':
        out.fishRoot = argv[++i]
        break
      case '--dsh-home':
        out.dshHome = argv[++i]
        break
      case '--today':
        out.today = argv[++i]
        break
      case '--help':
      case '-h':
        out.help = true
        break
      default:
        if (a && a.startsWith('--')) {
          console.error(`未识别参数：${a}`)
          process.exit(1)
        }
    }
  }
  return out
}

export function runCli(argv = [], { log = (line) => console.log(line), error = (line) => console.error(line) } = {}) {
  const args = parseArgv(argv)
  if (args.help) {
    log(USAGE)
    return { ok: true, help: true }
  }
  const paths = resolvePaths({
    fishRoot: args.fishRoot || undefined,
    dshHome: args.dshHome || undefined,
    dataDir: args.dataDir || undefined,
  })
  const settingsPath = args.settings || settingsPathFor(paths.dshHome)
  const apply = args.apply === true
  const dryRun = !apply
  const logger = {
    info: (message) => log(String(message)),
    warn: (message) => error(String(message)),
  }

  let raw = {}
  try {
    raw = readSettingsFile(settingsPath, { mode: 'strict' }).raw
  } catch (readError) {
    if (readError?.settingsReason === 'not-object') error(`settings 不是对象：${settingsPath}`)
    else error(`settings 读不出或不是 JSON：${settingsPath}`)
    return { ok: false, error: 'bad-settings' }
  }

  const migration = migrateLegacyRooms({ settingsPath, logger, dryRun })
  if (migration && migration.ok === false && migration.reason !== 'no-settings') {
    error(`旧配置迁移失败：${String(migration.error || migration.reason)}`)
    return { ok: false, error: 'migration-failed', migration }
  }
  if (migration?.wouldMigrate) {
    log(`将迁移：旧 seam.rooms → 顶层 rooms（会先备份 ${migration.backupPath}；${migration.rooms} 间屋）`)
  }
  if (migration?.migrated) {
    log(`已迁移：旧 seam.rooms → 顶层 rooms（备份 ${migration.backupPath}；${migration.rooms} 间屋）`)
    const again = readSettingsFile(settingsPath, { mode: 'lenient' })
    raw = again.ok ? again.raw : {}
  }

  const rooms = roomsFromConfig(raw)
  if (rooms.length === 0) {
    log('没有房间配置（顶层 rooms[] 为空 / 未配置），手写本库不同步。')
    return { ok: true, skipped: true, dryRun, migration }
  }

  const dbPath = args.db || booksDbPath(paths)
  const result = syncBooks({
    paths,
    rawConfig: raw,
    dbPath,
    create: apply,
    dryRun,
    today: args.today || '',
    timeZone: paths.timeZone,
    logger,
  })
  if (!result?.ok) {
    error(`手写本库同步失败：${String(result?.error || '未知原因')}`)
    return { ok: false, error: result?.error || 'sync-failed', migration, result }
  }
  log(`${dryRun ? '手写本库预览（dry-run，不写库）' : '手写本库已同步'}：${result.dbPath || dbPath}`)
  for (const room of result.roomStats || []) {
    log(
      `- ${room.name}：共 ${room.total} 篇，新增 ${room.added} / 更新 ${room.updated} / 未变 ${room.unchanged} / 标失存 ${room.stale}`,
    )
  }
  if (Array.isArray(result.errors) && result.errors.length > 0) {
    log(`未收录 ${result.errors.length} 条：${result.errors.slice(0, 5).join('；')}`)
  }
  return { ok: true, dryRun, migration, result }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    const out = runCli(process.argv.slice(2))
    if (!out.ok) process.exitCode = 1
  } catch (error) {
    console.error(`同步失败：${String(error?.message ?? error).slice(0, 300)}`)
    process.exitCode = 1
  }
}
