#!/usr/bin/env node
/**
 * 从 cold 重建入口（恢复演练 / 灾后回捞）。
 *
 * 为什么要有它：`cold/` 里存的是原始会话文件的字节副本（带 size + sha256 校验），
 * 但采集链路只从宿主 `<dsh-home>/sessions` 枚举——宿主原文件被清掉后，库就再也补不回来。
 * 这个脚本补上「只从 cold 枚举 → 解析 → 入一个新库」这条路径。
 *
 * 边界：
 *   - 默认写到 `<data-dir>/cold-rebuild.db`，**绝不动**现役 frames.db；
 *   - 只读 cold，不写 cold、不碰宿主；
 *   - 幂等：重跑同一目标库不会重复入库（条目 UNIQUE 兜底）；
 *   - 不含历史人工动作：手动墓碑、标注 verdict、recall 记录、query_log 都随旧库丢，
 *     cold 里也没有——这是"内容能回来、判读要重做"的固有损失，脚本会写在结果里。
 *
 * 用法：
 *   node scripts/rebuild-from-cold.mjs [选项]
 *
 * 选项：
 *   --fish-root <dir>   心海根目录（默认 ~/.dsh-fish）
 *   --data-dir <dir>    数据目录（默认 <fish-root>/xinhai）
 *   --cold <dir>        cold 目录（默认 <data-dir>/cold）
 *   --db <path>         目标库（默认 <data-dir>/cold-rebuild.db）
 *   --compare <db>      对账基准库（默认现役 <data-dir>/frames.db），只读
 *   --session <id>      只重建指定会话
 *   --features on|off   入库管线档位：缺省走出厂默认 DEFAULTS.features；on=ALL_FEATURES_ON
 *                       （27 开 / 4 项收紧与放宽开关仍关，非字面全开）；off=FEATURES_ALL_OFF（全关）
 *   --keep              保留目标库（默认也保留，参数仅为兼容未来清理逻辑）
 *
 * 退出码：cold 缺失 / settings.json 坏或读不了 / 目标库打不开为 1；单份失败不中断，列在末尾。
 */

import { existsSync, realpathSync } from 'node:fs'
import { readdir, stat } from 'node:fs/promises'
import { join, resolve } from 'node:path'
import { createRequire } from 'node:module'
import { resolvePaths } from '../lib/store/config.js'
import { readSettingsFile, settingsPathFor } from '../lib/store/index.js'
import { resolveCliFeatures, resolveConfig } from '../lib/store/config.js'
import { openDb } from '../lib/store/raw/db/db.js'
import { importAll } from '../lib/store/hinge/index.js'
import { isSessionErasureBlocked } from '../lib/governance/index.js'
import { describeColdFile } from '../lib/store/hinge/intake/collect.js'
import { indexGate, indexStampAllowed } from '../lib/store/hinge/derive/index-gate.js'

const SESSION_FILE = 'session.v4.jsonl.zstd'

function parseArgv(argv) {
  const out = {}
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]
    switch (arg) {
      case '--fish-root': out.fishRoot = argv[++i]; break
      case '--data-dir': out.dataDir = argv[++i]; break
      case '--cold': out.cold = argv[++i]; break
      case '--db': out.db = argv[++i]; break
      case '--compare': out.compare = argv[++i]; break
      case '--session': out.onlySession = argv[++i]; break
      case '--features': out.features = argv[++i] === 'on' ? 'on' : 'off'; break
      case '--keep': out.keep = true; break
      default:
        if (arg && !arg.startsWith('--')) {
          console.error(`未识别参数：${arg}`)
          process.exit(1)
        }
    }
  }
  return out
}

/**
 * 枚举 cold：`<cold>/<sessionId>/session.v4.jsonl.zstd`。
 * 结构与 listSessionFiles 的返回对齐（id / file / size / mtimeMs），
 * 但 cwd 留空——cold 里没有场次映射，重建阶段不按范围过滤。
 */
async function listColdSessions(coldDir) {
  const out = []
  let dirs = []
  try {
    dirs = await readdir(coldDir, { withFileTypes: true })
  } catch {
    return out
  }
  for (const d of dirs) {
    if (!d.isDirectory()) continue
    const file = join(coldDir, d.name, SESSION_FILE)
    try {
      const info = await stat(file)
      out.push({ id: d.name, dir: join(coldDir, d.name), file, cwd: '', size: info.size, mtimeMs: info.mtimeMs })
    } catch {
      /* 目录在但副本缺失：跳过（thinking 目录可能没有 session 副本） */
    }
  }
  return out
}

/**
 * cold 里已经是副本：不再拷一份，直接返回原路径（保持 importAll 期望的返回形状）。
 * R4-09：不再用 sha256:'' 冒充已校验 —— 现读 cold 文件算真实 sha256 交给 importAll 与留档对齐。
 */
async function useColdInPlace(srcFile) {
  return describeColdFile(srcFile)
}

function countsBy(db) {
  const map = new Map()
  for (const r of db.prepare('SELECT sessionId, count(*) c FROM frames GROUP BY sessionId').all()) map.set(r.sessionId, r.c)
  return map
}

/**
 * 同一个文件的不同写法要能认出来（`FRAMES.DB`、`a/../frames.db`、正斜杠、相对路径都是同一个库）。
 * 先 resolve 成绝对路径，能 realpath 就取真实路径（解开 junction / 短名），Windows 再统一小写。
 */
function canonPath(p) {
  if (!p) return ''
  let abs = resolve(p)
  try {
    abs = realpathSync.native(abs)
  } catch {
    try {
      abs = realpathSync(abs)
    } catch {
      /* 文件还不存在就只按绝对路径比 */
    }
  }
  return process.platform === 'win32' ? abs.toLowerCase() : abs
}

function loadOwnerSpeaker(paths) {
  const settingsPath = settingsPathFor(paths.dshHome)
  let got
  try {
    got = readSettingsFile(settingsPath, { mode: 'strict' })
  } catch (error) {
    if (error?.settingsReason === 'not-object') {
      console.error(`settings.json 不是对象，已停止重建（未打开目标库）：${settingsPath}`)
    } else {
      console.error(`settings.json 读不了，已停止重建（未打开目标库）：${String(error?.message ?? error).slice(0, 160)}`)
    }
    process.exit(1)
  }
  if (!got.exists) return ''
  try {
    return String(resolveConfig(got.raw)?.collect?.ownerSpeaker ?? '')
  } catch (error) {
    console.error(`settings.json 解析失败，已停止重建（未打开目标库）：${String(error?.message ?? error).slice(0, 160)}`)
    process.exit(1)
  }
}

async function main() {
  const args = parseArgv(process.argv.slice(2))
  const paths = resolvePaths({ fishRoot: args.fishRoot, dshHome: args.dshHome, dataDir: args.dataDir })
  const coldDir = args.cold ?? paths.cold
  const targetDb = args.db ?? join(paths.root, 'cold-rebuild.db')
  const compareDb = args.compare ?? paths.db
  const features = resolveCliFeatures(args.features)

  if (!existsSync(coldDir)) {
    console.error(`cold 目录不存在：${coldDir}`)
    process.exit(1)
  }
  // 守卫要按「同一个文件」判，不能按字符串判：换个大小写 / 加个 .. / 用正斜杠都能绕过去。
  if (compareDb && canonPath(targetDb) === canonPath(compareDb)) {
    console.error(`目标库不能是现役帧库（${targetDb} 与 ${compareDb} 是同一个文件）；换 --db。`)
    process.exit(1)
  }
  // 现役库本身也再挡一道：即使 --compare 被指到别处，目标等于 paths.db 也不许写。
  if (canonPath(targetDb) === canonPath(paths.db)) {
    console.error(`目标库就是现役帧库 ${paths.db}；换 --db。`)
    process.exit(1)
  }

  // 写路径 fail-closed：settings.json 存在但坏掉/读不了时，在打开（或新建）目标库之前就停止，
  // 不产出缺主人标签的新库；文件不存在时 ownerSpeaker 留空（旧口径）。
  const ownerSpeaker = loadOwnerSpeaker(paths)

  const files = await listColdSessions(coldDir)
  console.log(`cold 会话副本 ${files.length} 份 → 目标库 ${targetDb}`)

  const store = openDb(targetDb)
  try {
    const result = await importAll({
      paths: { ...paths, cold: coldDir },
      db: store.db,
      features,
      ownerSpeaker,
      onlySession: args.onlySession,
      refresh: true,
      isSessionErasureBlocked,
      // 注入：枚举只认 cold，拷贝原地复用
      listFiles: async () => files,
      copyFile: async (src) => useColdInPlace(src),
      log: (level, msg) => console.log(`[${level}] ${msg}`),
    })
    if (!result.ok) {
      console.error(result.note)
      process.exit(1)
    }
    const rebuilt = countsBy(store.db)
    const rebuiltFrames = [...rebuilt.values()].reduce((a, b) => a + b, 0)

    let base = null
    if (compareDb && existsSync(compareDb) && compareDb !== targetDb) {
      const sqlite = createRequire(import.meta.url)('node:sqlite')
      const raw = new sqlite.DatabaseSync(compareDb, { readOnly: true })
      base = countsBy(raw)
      raw.close()
    }

    const t = result.totals ?? {}
    console.log('')
    console.log(`重建结果：会话 ${rebuilt.size} · 帧 ${rebuiltFrames} · 导入 ${result.imported} 份 · 失败 ${result.failed}`)
    console.log(`索引：已跟上 ${Number(t.indexed ?? 0)} 份 · 未跟上 ${Number(t.indexFailed ?? 0)}${t.indexError ? `（${t.indexError}）` : ''}`)
    // T-111 / F2：同 import-all，只有本批无索引失败且闸门 ok 才刷新版本戳 + 水位，别把 index-stale 洗白。
    if (result.imported > 0) {
      if (indexStampAllowed(store.db, t)) {
        try {
          store.stampIndexBuilt?.('rebuild-from-cold')
        } catch {
          /* 元数据失败不阻断 */
        }
      } else {
        const gate = indexGate(store.db)
        console.log(`索引未就绪（indexFailed=${Number(t.indexFailed ?? 0)}${t.indexError ? `，${t.indexError}` : ''}；闸门 ${gate.code || 'ok'}），跳过索引版本戳刷新；稍后跑 scripts/rebuild-index.mjs 补齐。`)
      }
    }
    if (base) {
      const ids = new Set([...rebuilt.keys(), ...base.keys()])
      const diff = [...ids].filter((id) => (rebuilt.get(id) ?? 0) !== (base.get(id) ?? 0))
      console.log(`对账基准 ${compareDb}`)
      console.log(`基准：会话 ${base.size} · 帧 ${[...base.values()].reduce((a, b) => a + b, 0)}`)
      if (diff.length === 0) {
        console.log('逐会话帧数：完全一致')
      } else {
        console.log(`逐会话帧数不一致 ${diff.length} 个：`)
        for (const id of diff.slice(0, 20)) {
          console.log(`  ${String(id).slice(0, 12)} 重建=${rebuilt.get(id) ?? 0} 基准=${base.get(id) ?? 0}`)
        }
      }
    }
    if (result.errors.length) console.log('失败：' + result.errors.slice(0, 10).join('；'))
    console.log('')
    console.log('冷存重建不含：手动墓碑、标注 verdict、recall 记录、query_log——内容能回来，判读要重做。')
  } finally {
    try { store?.close?.() } catch { /* 关闭失败不阻断 */ }
  }
}

main().catch((error) => {
  console.error(`重建中断：${String(error?.message ?? error).slice(0, 160)}`)
  process.exit(1)
})
