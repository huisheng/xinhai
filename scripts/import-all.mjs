#!/usr/bin/env node
/**
 * 离线存量一次性导入（方案 A）：不进宿主工具面、不挂自动钩子，主人本机命令行直调。
 *
 * 用途：重建帧库后补录历史流水，或大批存量一次性灌入。复用采集链路的冷存隔离、
 * 离线解析、批次写隔离与幂等去重；默认只补缺采会话，重跑不重复入库；不自动删旧条目。
 *
 * 用法：
 *   node scripts/import-all.mjs [选项]
 *
 * 选项：
 *   --fish-root <dir>    心海根目录（默认 ~/.dsh-fish）
 *   --dsh-home <dir>     本体流水目录（默认 ~/.dsh）
 *   --data-dir <dir>     帧库 / 冷存目录（默认 <fish-root>/xinhai）
 *   --batch-size <n>     每批份数 1~50（默认 10）
 *   --session <id>       只补指定会话
 *   --scope <dir>        追加采集范围前缀（可重复；缺省读本机 settings.json 的 collect.scope，文件不存在才退回 fish-root 目录树；文件存在但坏掉/读不了会停止采集）
 *   --refresh            强制重扫已归档会话（默认跳过；增量按文件字节数比对，活跃会话长大即重采）
 *   --features on|off   入库管线档位：缺省走出厂默认 DEFAULTS.features；on=ALL_FEATURES_ON
 *                       （27 开 / 4 项收紧与放宽开关仍关，非字面全开）；off=FEATURES_ALL_OFF（全关）
 *
 * 退出码：settings.json 坏/读不了、枚举 / 开库失败为 1；单份会话失败不中断整轮，错误列在输出末尾，退出码仍为 0。
 */

import { resolvePaths, resolveConfig, openDb, readSettingsFile, settingsPathFor } from '../lib/store/index.js'
import { resolveCliFeatures } from '../lib/store/config.js'
import { importAll } from '../lib/store/hinge/index.js'
import { isSessionErasureBlocked } from '../lib/governance/index.js'
import { indexGate, indexStampAllowed } from '../lib/store/hinge/derive/index-gate.js'

function parseArgv(argv) {
  const out = {}
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]
    switch (arg) {
      case '--refresh':
        out.refresh = true
        break
      case '--fish-root':
        out.fishRoot = argv[++i]
        break
      case '--dsh-home':
        out.dshHome = argv[++i]
        break
      case '--data-dir':
        out.dataDir = argv[++i]
        break
      case '--batch-size':
        out.batchSize = Number(argv[++i])
        break
      case '--session':
        out.onlySession = argv[++i]
        break
      case '--scope':
        out.scope = [...(out.scope ?? []), argv[++i]]
        break
      case '--features':
        out.features = argv[++i] === 'on' ? 'on' : 'off'
        break
      default:
        if (arg && !arg.startsWith('--')) {
          console.error(`未识别参数：${arg}`)
          process.exit(1)
        }
    }
  }
  return out
}

function formatTotals(t) {
  // entries 已只算正文条目（思考空壳单独走 thinkingShell），不再相减，否会出现负数。
  return [
    `帧 ${t.frames}`,
    `正文条目 ${t.entries}`,
    `思考空壳 ${t.thinkingShell}`,
    `词项 ${t.terms}`,
    `实体 ${t.entities}`,
    `跳过 ${t.skipped}`,
    `注入 ${t.injections}`,
    `坏行 ${t.badLines}`,
    `索引未跟上 ${t.indexFailed ?? 0}${t.indexError ? `（${t.indexError}）` : ''}`,
  ].join(' · ')
}

function loadWriteSettings(paths) {
  const settingsPath = settingsPathFor(paths.dshHome)
  let got
  try {
    got = readSettingsFile(settingsPath, { mode: 'strict' })
  } catch (error) {
    if (error?.settingsReason === 'not-object') {
      console.error(`settings.json 不是对象，已停止采集（不写库）：${settingsPath}`)
    } else {
      console.error(`settings.json 读不了，已停止采集（不写库）：${String(error?.message ?? error).slice(0, 160)}`)
    }
    process.exit(1)
  }
  if (!got.exists) return {}
  try {
    return resolveConfig(got.raw)
  } catch (error) {
    console.error(`settings.json 解析失败，已停止采集（不写库）：${String(error?.message ?? error).slice(0, 160)}`)
    process.exit(1)
  }
}

async function main() {
  const args = parseArgv(process.argv.slice(2))
  const paths = resolvePaths({
    fishRoot: args.fishRoot,
    dshHome: args.dshHome,
    dataDir: args.dataDir,
  })
  const features = resolveCliFeatures(args.features)

  // 写路径对 settings.json 实行 fail-closed：文件不存在才走默认；存在但读不了/坏 JSON/不是对象时
  // 直接停止，避免静默丢掉 collect.scope 或 ownerSpeaker 而误采、误写。只读脚本保留宽松告警。
  const settings = loadWriteSettings(paths)

  // 采集边界与运行时同口径：没显式给 --scope 时，按本机 settings.json 的 collect.scope 走，
  // 而不是退回 fishRoot 单目录。否则手工补采会把「Documents 下的工作区」整片判成范围外，
  // 既漏采又往 collect_skips 里记一堆假的范围外留痕（2026-12-18 实测 5 份被误判）。
  let scopePrefixes = args.scope?.length ? args.scope : undefined
  if (!scopePrefixes && settings?.collect?.scope?.length) scopePrefixes = settings.collect.scope

  // 主人侧标签（T-144/P1-3）：跟自动采集同源从配置取，别在重导路径上把它写空。
  const ownerSpeaker = String(settings?.collect?.ownerSpeaker ?? '')

  let store
  try {
    store = openDb(paths.db)
  } catch (error) {
    console.error(`帧库打开失败：${String(error?.message ?? error).slice(0, 160)}`)
    process.exit(1)
  }

  try {
    const result = await importAll({
      paths,
      db: store.db,
      features,
      ownerSpeaker,
      batchSize: args.batchSize,
      refresh: args.refresh,
      onlySession: args.onlySession,
      scopePrefixes,
      isSessionErasureBlocked,
      log: (level, msg) => console.log(`[${level}] ${msg}`),
    })

    if (!result.ok) {
      console.error(result.note)
      process.exit(1)
    }

    console.log(`枚举 ${result.enumerated} 份 · 待采 ${result.total} · 本次导入 ${result.imported} · 失败 ${result.failed} · 分 ${result.batches} 批`)
    console.log(formatTotals(result.totals))
    // T-111 / F2：真导过且索引没有写失败、闸门 ok 才刷新索引版本戳与水位；
    // 索引失败时绝不能 stamp（会把 index-stale 洗成 ok，快路命中旧索引漏新条目）。
    if (result.imported > 0) {
      if (indexStampAllowed(store.db, result.totals)) {
        try {
          store.stampIndexBuilt?.(`import-all +${result.imported}`)
        } catch {
          /* 元数据失败不阻断 */
        }
      } else {
        const t = result.totals ?? {}
        const gate = indexGate(store.db)
        console.log(
          `索引未就绪（indexFailed=${Number(t.indexFailed ?? 0)}${t.indexError ? `，${t.indexError}` : ''}；闸门 ${gate.code || 'ok'}），跳过索引版本戳刷新；稍后跑 scripts/rebuild-index.mjs 补齐。`,
        )
      }
    }
    if (result.skippedScope?.length) {
      const rows = result.skippedScope.map((s) => `${s.id.slice(0, 12)}(${s.reason})`)
      console.log(`范围外跳过 ${result.skippedScope.length} 份：${rows.slice(0, 10).join(' ')}${rows.length > 10 ? ' …' : ''}`)
    }
    if (result.errors.length > 0) {
      console.log('失败：' + result.errors.slice(0, 10).join('；'))
    }
  } finally {
    try {
      store?.close?.()
    } catch {
      /* 关闭失败不阻断结果 */
    }
  }
}

main().catch((error) => {
  console.error(`导入中断：${String(error?.message ?? error).slice(0, 160)}`)
  process.exit(1)
})
