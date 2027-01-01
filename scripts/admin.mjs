#!/usr/bin/env node
import './hub-store-port.mjs'
/**
 * 心海管理动作命令行（主人本机直调）。
 *
 * 归属 / 清理 / 诊断 / 标定这类管理动作不从本体工具面开放，统一走本脚本或本机面板；
 * 离线直调通道（cli）不挂受众兜底。采集（collect）另见 import-all.mjs。
 *
 * 用法：
 *   node scripts/admin.mjs <action> [选项]
 *
 * 动作：
 *   orphans            列未归类（cwd 空）会话
 *   reassign           把指定会话归入目标工作区目录（需 --session --cwd）
 *   gc                 冷存清理；默认 dry-run 预览，真删需 --confirm；连带删条目需 --with-entries
 *   diag               路径 / 库规模 / 开关 / 降级原因
 *   usage-report       导出脱敏标定报文（只读聚合）
 *   delete-entry      单条打墓碑删除（需 --entry；默认预览，真删需 --confirm；不可恢复）
 *   review-queue     列高风险待复核条目（外部 / 转述、归属歧义）
 *   review-done      把条目标记为已复核（需 --entry）；归属 / 去留修正走 reassign / delete-entry
 *   collect            手动采集（整段转给 import-all.mjs：--session / --batch-size / --refresh / --scope / --features 都认）
 *
 * 选项：
 *   --session <id>          reassign 目标会话 / collect 单补会话（全串或唯一短号前缀）
 *   --batch-size <n>        collect 每批份数（默认跟 import-all 一样 10，1~50）
 *   --refresh               collect 重采已采过的会话
 *   --scope <dir>           collect 追加采集范围前缀（可重复；缺省读本机 settings 的 collect.scope）
 *   --features on|off       collect 入库档位：缺省走出厂默认；on=ALL_FEATURES_ON（4 项收紧/放宽仍关）；off=FEATURES_ALL_OFF（全关）
 *   --cwd <dir>             reassign 目标目录
 *   --entry <id>            delete-entry / review-done 条目 id
 *   --older-than <n>        gc 保留最近 N 天，0 不按日期
 *   --max-bytes-mb <n>      gc 冷存上限 MB，0 不按大小
 *   --with-entries          gc 连带删库内条目（不可恢复）
 *   --confirm               gc 确认真删（默认仅预览）
 *   --vacuum                gc 删条目后收缩库文件
 *   --fish-root / --dsh-home / --data-dir   路径覆盖（同 import-all.mjs）
 */

import { spawnSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import { resolvePaths } from '../lib/store/config.js'
import { readSettingsFile, settingsPathFor } from '../lib/store/index.js'
import { loadChannelMaps } from '../lib/store/hinge/intake/channels.js'
import { DEFAULTS, resolveConfig } from '../lib/store/config.js'
import { openDb } from '../lib/store/raw/db/db.js'
import { BudgetTracker } from '../lib/hub/budget.js'
import { runAction } from '../lib/hub/actions.js'

/**
 * 本机覆盖层（面板写入的 settings.json）。与运行时同口径读：
 * 不读的话 CLI 的 diag 显示的是出厂默认（全关），跟实际在跑的东西不一样。
 * 坏文件按出厂默认并告警——只有读不算写，宁可显示默认也不覆盖。
 */
function loadLocalOverride(dshHome) {
  const got = readSettingsFile(settingsPathFor(dshHome), { mode: 'lenient' })
  if (got.ok) return got.raw
  if (got.reason !== 'not-object') {
    console.error(`settings.json 读不了，按出厂默认：${String(got.error ?? '').slice(0, 120)}`)
  }
  return {}
}

const MANUAL_ACTIONS = ['orphans', 'reassign', 'gc', 'diag', 'usage-report', 'delete-entry', 'review-queue', 'review-done', 'collect']

function parseArgv(argv) {
  const out = { flags: {} }
  const [action, ...rest] = argv
  out.action = String(action ?? '').trim().toLowerCase()
  for (let i = 0; i < rest.length; i++) {
    const arg = rest[i]
    switch (arg) {
      case '--session': out.flags.session = rest[++i]; break
      case '--cwd': out.flags.cwd = rest[++i]; break
      case '--entry': out.flags.entry = rest[++i]; break
      case '--older-than': out.flags.olderThan = Number(rest[++i]); break
      case '--max-bytes-mb': out.flags.maxBytesMb = Number(rest[++i]); break
      case '--with-entries': out.flags.withEntries = true; break
      case '--confirm': out.flags.confirm = true; break
      case '--vacuum': out.flags.vacuum = true; break
      case '--batch-size': out.flags.batchSize = Number(rest[++i]); break
      case '--refresh': out.flags.refresh = true; break
      case '--scope': out.flags.scope = [...(out.flags.scope ?? []), rest[++i]]; break
      case '--features': out.flags.features = rest[++i]; break
      case '--fish-root': out.fishRoot = rest[++i]; break
      case '--dsh-home': out.dshHome = rest[++i]; break
      case '--data-dir': out.dataDir = rest[++i]; break
      default:
        if (arg && !arg.startsWith('--')) {
          console.error(`未识别参数：${arg}`)
          process.exit(1)
        }
    }
  }
  return out
}

async function main() {
  const args = parseArgv(process.argv.slice(2))
  if (!MANUAL_ACTIONS.includes(args.action)) {
    console.error(`动作须为：${MANUAL_ACTIONS.join(' / ')}。`)
    process.exit(1)
  }
  // collect 只有采集一条实现，这里不重复写，直接把参数转给 import-all.mjs，输出直通。
  if (args.action === 'collect') {
    const passthrough = []
    if (args.flags.session) passthrough.push('--session', String(args.flags.session))
    if (args.flags.batchSize) passthrough.push('--batch-size', String(args.flags.batchSize))
    if (args.flags.refresh) passthrough.push('--refresh')
    // 采集边界与入库档位跟 import-all 保持一致，别让 admin 与直跑两套口径。
    const scopes = Array.isArray(args.flags.scope) ? args.flags.scope : args.flags.scope ? [args.flags.scope] : []
    for (const s of scopes) passthrough.push('--scope', String(s))
    if (args.flags.features) passthrough.push('--features', String(args.flags.features))
    if (args.fishRoot) passthrough.push('--fish-root', args.fishRoot)
    if (args.dshHome) passthrough.push('--dsh-home', args.dshHome)
    if (args.dataDir) passthrough.push('--data-dir', args.dataDir)
    const target = fileURLToPath(new URL('./import-all.mjs', import.meta.url))
    const r = spawnSync(process.execPath, ['--experimental-sqlite', '--no-warnings', target, ...passthrough], { stdio: 'inherit' })
    process.exit(r.status ?? 1)
  }

  const paths = resolvePaths({
    fishRoot: args.fishRoot,
    dshHome: args.dshHome,
    dataDir: args.dataDir,
  })

  let store
  try {
    store = openDb(paths.db)
  } catch (error) {
    console.error(`帧库打开失败：${String(error?.message ?? error).slice(0, 160)}`)
    process.exit(1)
  }

  try {
    // 配置按「出厂默认 ← 本机 settings.json」合成，跟运行时看齐；paths 与 storeReason 仍在这里定。
    const cfg = resolveConfig(loadLocalOverride(paths.dshHome))
    const budget = new BudgetTracker(cfg.budget ?? DEFAULTS.budget)
    // S4-4：diag 的 channels 映射载入状态与运行时同口径（fish 只读带 key + 自持覆盖）。
    const channelLoad = args.action === 'diag'
      ? await loadChannelMaps({ fishFile: paths.channels, ownFile: paths.channelsXinhai })
      : null
    const result = runAction(
      store.db,
      args.action,
      { ...args.flags, __channel: 'cli' },
      budget,
      { ...cfg, paths, storeReason: 'cli', ...(channelLoad ? { channelLoad } : {}) },
    )
    if (!result.ok) {
      console.error(result.note || '动作未执行。')
      process.exit(1)
    }
    if (result.text) console.log(result.text)
  } finally {
    try { store?.close?.() } catch { /* 关闭失败不阻断结果 */ }
  }
}

await main()
