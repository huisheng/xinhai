/**
 * db.js —— 帧库连接与初始化、schema 版本校验、清库重建入口。
 *
 * 用 Node 内置 `node:sqlite`（零外部依赖；实验性警告在宿主日志里静默即可）。
 * 连接失败 / 库缺失 / schema 版本不符由上层按 5.5 静默降级处理，不在此抛断会话。
 *
 * sqlite 模块在函数内按需 require，不在顶层静态 import：宿主内嵌 Node 版本不够、
 * 没有 node:sqlite 时，插件仍能加载，只是帧库不可用走降级，不会整包加载失败。
 */

import { mkdirSync, existsSync, unlinkSync, renameSync } from 'node:fs'
import { dirname, resolve } from 'node:path'
import { createRequire } from 'node:module'
import { initSchema, initIndexSchema, SCHEMA_VERSION } from './schema.js'
import { INDEX_ALIAS, indexPathFor, isSameFile } from '../../index-file.js'
import { isAbsoluteLike, resolveWithinRoot } from '../../path-guard.js'
// 索引元信息 / 倒排行号迁移 / 旧库拆库迁移是写数据语句，归户枢派生段（raw/db 只留 DDL / 连接 / 原子写）。
import {
  migrateTermEntryToRowid,
  migrateIndexToFile,
  ensureIndexMeta,
  stampIndexBuilt,
} from '../../hinge/derive/index-meta.js'
import { writeIndexWatermark, sourceSnapshot } from '../../hinge/derive/watermark.js'

const require = createRequire(import.meta.url)

/** 按需加载 node:sqlite；版本不够 / 模块缺失时返回 null，交上层降级。 */
function loadSqlite() {
  try {
    return require('node:sqlite')
  } catch {
    return null
  }
}

/** 读现有库的 schema 版本；新库返回 0。 */
function readUserVersion(db) {
  try {
    const row = db.prepare('PRAGMA user_version').get()
    return Number(row?.user_version ?? 0)
  } catch {
    return 0
  }
}

/** 幂等补齐 entries 增量列：列已存在则跳过，缺哪列补哪列；加列失败不阻断首启（查询侧按空处理）。 */
function ensureEntryColumns(db) {
  let cols = []
  try {
    cols = db.prepare('PRAGMA table_info(entries)').all().map((r) => String(r.name ?? ''))
  } catch {
    return
  }
  for (const col of ['mentionedUserIds', 'quotedUserIds']) {
    if (cols.includes(col)) continue
    try {
      db.exec(`ALTER TABLE entries ADD COLUMN ${col} TEXT`)
    } catch {
      /* 已存在 / 加列失败忽略，查询侧按空数组处理 */
    }
  }
}

const sqlString = (s) => `'${String(s ?? '').replace(/'/g, "''")}'`

/**
 * 把索引库 index.db ATTACH 成 `ix`（阶段 5 · T-167）。
 * 索引库缺失时 ATTACH 会新建空文件，随后由 initIndexSchema 建表；水位不写 → 读侧判 index-missing。
 * @param {import('node:sqlite').DatabaseSync} db
 * @param {string} indexPath
 */
function attachIndexDb(db, indexPath) {
  mkdirSync(dirname(indexPath), { recursive: true })
  db.exec(`ATTACH DATABASE ${sqlString(indexPath)} AS ${INDEX_ALIAS}`)
}

/**
 * T-54：显式 indexPath 的边界口径。
 * 绝对路径（含既有测试的临时外部索引覆盖）原样保留；相对路径一律相对主库所在目录解析，
 * 经 path-guard 校验后不得借 `..` / 盘符 / UNC 逃出主库目录。
 */
function resolveIndexPath(dbPath, indexPath) {
  const raw = String(indexPath)
  if (raw.trim() === '' || raw.includes('\0')) throw new Error('索引库路径无效（空或含 NUL）')
  if (isAbsoluteLike(raw)) return raw
  const safe = resolveWithinRoot(dirname(resolve(dbPath)), raw, { label: '索引库路径' })
  if (!safe) throw new Error(`索引库路径越出数据根：${raw}`)
  return safe
}

/**
 * 隔离损坏的索引库（index.db 及其 -wal/-shm）：改名留证，不删除。
 * 命名 `index.db.corrupt-<时间>`，旁路文件共用同一时间戳后缀；文件名已被占用时续 `-2`、`-3`。
 * @param {string} indexPath
 * @param {unknown} error
 * @returns {{from:string,to:string,files:string[],error:string,at:string}}
 */
function quarantineIndexFiles(indexPath, error) {
  const now = new Date()
  const pad = (n) => String(n).padStart(2, '0')
  const base = `${now.getFullYear()}${pad(now.getMonth() + 1)}${pad(now.getDate())}-${pad(now.getHours())}${pad(now.getMinutes())}${pad(now.getSeconds())}`
  let tag = base
  for (let n = 2; n < 1000; n += 1) {
    const taken = ['', '-wal', '-shm'].some((suffix) => existsSync(`${indexPath}.corrupt-${tag}${suffix}`))
    if (!taken) break
    tag = `${base}-${n}`
  }
  const files = []
  for (const suffix of ['', '-wal', '-shm']) {
    const from = `${indexPath}${suffix}`
    if (!existsSync(from)) continue
    const to = `${indexPath}.corrupt-${tag}${suffix}`
    renameSync(from, to)
    files.push(to)
  }
  return {
    from: indexPath,
    to: `${indexPath}.corrupt-${tag}`,
    files,
    error: String(error?.message ?? error).slice(0, 200),
    at: now.toISOString(),
  }
}

/**
 * R4-10：主库（frames.db）健康探针。迁移阶段读写的是主库里的旧索引表（terms / trigrams / entities…），
 * 那里报 SQLITE_CORRUPT 不代表 index.db 坏了 —— 只有主库 quick_check 仍为 ok，才允许隔离 index.db。
 * 探针打不开 / quick_check 非 ok → false（宁可不隔离健康索引，也不把主库损坏误判成索引损坏）。
 */
function mainDbQuickCheckOk(dbPath) {
  const sqlite = loadSqlite()
  if (!sqlite?.DatabaseSync) return false
  let probe = null
  try {
    probe = new sqlite.DatabaseSync(dbPath, { readOnly: true })
    try { probe.exec('PRAGMA busy_timeout = 2000') } catch { /* 老版本不支持就算了 */ }
    const row = probe.prepare('PRAGMA quick_check(1)').get()
    const value = row ? Object.values(row)[0] : null
    return String(value ?? '').trim().toLowerCase() === 'ok'
  } catch {
    return false
  } finally {
    try { probe?.close() } catch { /* 关闭失败不影响判定 */ }
  }
}

/**
 * 只读打开帧库（不建库、不改 schema、不写盘）；库不存在 / 打不开 / 没装 sqlite 回 null。
 * 读侧（hub / 观隙经 hub）统一用这一个口子拿只读句柄。
 * 只供读原文（frames 等）用；索引库的只读分支走 hub/scan 的 gate（缺索引退慢路），不在这里挂。
 * @param {string} dbPath
 */
export function openReadOnly(dbPath) {
  if (!dbPath || !existsSync(dbPath)) return null
  const sqlite = loadSqlite()
  if (!sqlite?.DatabaseSync) return null
  try {
    const db = new sqlite.DatabaseSync(dbPath, { readOnly: true })
    try {
      db.exec('PRAGMA busy_timeout = 2000')
    } catch {
      /* 老版本 / 只读连接不支持就算了 */
    }
    return db
  } catch {
    return null
  }
}

/**
 * 打开帧库并建好表。schema 版本不符（旧结构 / 降级）抛错，由上层拒绝服务并提示重建。
 * v2 → v3 增量迁移：entries 补 thinkingRef 指针列；历史条目无指针，reasoning 原文回捞走 cold zstd 副本。
 * v4 → v5 增量迁移（T-152）：entries / frames 补 channel 列，旧行留 NULL（不自动重采回填，读侧兜底）。
 * 阶段 5（T-167）：同目录 index.db 作为索引库 ATTACH 为 ix；旧库（索引表 / index.* 在 main）首次打开时
 * 自动拆库迁移（幂等，只在临时副本上验过）；索引缺失时自动新建空库但不补水位，读侧据此判 index-missing。
 * F1（0.6.1）：已存在的 index.db 损坏（attach / 建表 / 迁移抛错）时隔离为 `index.db.corrupt-<时间>`（含
 * -wal/-shm）后重试一次，走无索引慢路；frames.db 不受影响。隔离结果挂在返回 store 的 indexQuarantine 上。
 * @param {string} dbPath
 * @param {{indexPath?:string}} [options]
 */
export function openDb(dbPath, options = {}) {
  return openDbImpl(dbPath, options, false)
}

function openDbImpl(dbPath, options = {}, retriedAfterQuarantine = false) {
  if (typeof dbPath !== 'string' || dbPath.trim() === '' || dbPath.includes('\0')) {
    throw new Error('帧库路径无效（空或含 NUL）')
  }
  const sqlite = loadSqlite()
  if (!sqlite?.DatabaseSync) {
    throw new Error('node:sqlite 不可用（需 Node ≥22.5），心海帧库未挂载')
  }
  // T-54：索引路径在开主库 / 建目录之前先校验，越界直接拒绝，不留下半开的库句柄或目录。
  const indexPath = options.indexPath ? resolveIndexPath(dbPath, options.indexPath) : indexPathFor(dbPath)
  mkdirSync(dirname(dbPath), { recursive: true })
  const db = new sqlite.DatabaseSync(dbPath)
  // 写锁等待：宿主正在采集时外部脚本（导入 / 对账 / 备份）也会连同一个库，
  // 默认 0 等待会让后到的写直接 SQLITE_BUSY 失败；给 5s 退避，写库动作不因撞车整轮作废。
  try {
    db.exec('PRAGMA busy_timeout = 5000')
  } catch {
    /* 老版本不支持就按默认走 */
  }

  const existing = readUserVersion(db)
  // 可增量升级的旧版本：v2 / v3 / v4（v4→v5 只补 channel 列，旧行留 NULL，不自动重采回填）。
  if (existing !== 0 && existing !== SCHEMA_VERSION && existing !== 2 && existing !== 3 && existing !== 4) {
    db.close()
    throw new Error(`帧库 schema 版本不符：库为 v${existing}，当前代码 v${SCHEMA_VERSION}，需清库重建`)
  }

  if (existing === 2) {
    try {
      db.exec('ALTER TABLE entries ADD COLUMN thinkingRef TEXT')
    } catch (error) {
      db.close()
      throw new Error(`v2→v3 迁移失败：${String(error?.message ?? error).slice(0, 120)}`)
    }
  }

  // 向后兼容增量列：旧 v3 库表已存在，CREATE TABLE IF NOT EXISTS 不会补列，按缺啥补啥幂等加。
  ensureEntryColumns(db)

  // 先建表 / 开 WAL，再迁结构：迁移是个大事务，放在 WAL + journal_size_limit 生效之后，
  // 旁路文件不至于按整库体量再涨一遍。
  initSchema(db)

  // 阶段 5：主库就绪后挂索引库并建索引表（同目录 index.db；可显式 indexPath 覆盖）。
  const attach = Boolean(indexPath) && !isSameFile(dbPath, indexPath)
  const indexExisted = attach ? existsSync(indexPath) : false
  let indexMigration = null
  let migration = null
  try {
    if (attach) {
      attachIndexDb(db, indexPath)
      initIndexSchema(db)
    }
    // v3 → v4 倒排整型化 + 旧库索引拆到 index.db：都在派生段迁移函数内做，按表结构判定，幂等。
    indexMigration = migrateIndexToFile(db)
    migration = indexMigration?.rowid ?? { migrated: false, reason: 'no-terms-table' }
  } catch (error) {
    try {
      db.close()
    } catch {
      /* 关闭失败不遮原错 */
    }
    // F1：已存在的索引库损坏时隔离后重试一次（frames.db 不动；重试成功后走 index-missing 慢路，等 derive/rebuild）。
    // 只有 SQLite 明确报告损坏 / 非数据库才隔离；BUSY / LOCKED / CANTOPEN 等
    // 占用或暂态错误不能把健康索引改名，更不能据此重建覆盖。
    const corruptionCodes = new Set([11, 26]); // SQLITE_CORRUPT / SQLITE_NOTADB
    const corruptionText = /database disk image is malformed|file is not a database|malformed database|database corrupt/i;
    const isIndexCorruption = corruptionCodes.has(Number(error?.errcode ?? error?.errCode))
      || (error?.errcode === undefined && corruptionText.test(String(error?.message ?? error)));
    // R4-10：迁移会读写主库 frames.db 的旧索引表 —— 主库报 SQLITE_CORRUPT 时不能把健康的 index.db
    // 当损坏隔离。先对主库做只读 quick_check：主库不健康 → 抛「帧库损坏」并原样保留 index.db。
    const mainHealthy = isIndexCorruption ? mainDbQuickCheckOk(dbPath) : true
    if (isIndexCorruption && !mainHealthy) {
      throw new Error(`帧库（${dbPath}）损坏，未隔离健康索引库（${indexPath}）：${String(error?.message ?? error).slice(0, 200)}`)
    }
    if (attach && !retriedAfterQuarantine && indexExisted && existsSync(indexPath) && isIndexCorruption) {
      let quarantine = null
      try {
        quarantine = quarantineIndexFiles(indexPath, error)
      } catch (qErr) {
        throw new Error(
          `索引库损坏（${indexPath}）且隔离失败：${String(qErr?.message ?? qErr).slice(0, 160)}（原错：${String(error?.message ?? error).slice(0, 160)}）`,
        )
      }
      try {
        const store = openDbImpl(dbPath, options, true)
        store.indexQuarantine = quarantine
        return store
      } catch (retryError) {
        throw new Error(
          `索引库损坏（${indexPath}）已隔离到 ${quarantine.to}，但重建索引后仍无法打开：${String(retryError?.message ?? retryError).slice(0, 200)}（原错：${String(error?.message ?? error).slice(0, 160)}）`,
        )
      }
    }
    // 索引库初始化失败但未走隔离（新建失败 / 已重试过）：错误里指明 index.db 路径，别只留裸 SQLite 报错。
    if (attach && indexExisted) {
      throw new Error(`索引库（${indexPath}）初始化失败：${String(error?.message ?? error).slice(0, 200)}`)
    }
    throw error
  }

  // T-111：索引口径版本戳。迁移真跑过就顺带刷新"上次重建时间"，否则只在首建时补。
  try {
    ensureIndexMeta(db, { rebuild: Boolean(migration?.migrated) })
  } catch {
    /* 元数据失败不影响服务 */
  }

  // 水位（T-167）：只有两种情形写初始水位——
  //   1) 旧库拆库迁移：索引内容刚搬过来，覆盖到当前原文；
  //   2) 全新空库（无原文）：空水位等价于"覆盖空集"。
  // 其余（index.db 被删、源库已有原文）不写 → gate 判 index-missing，走慢路；等重建或下次 derive 自愈。
  try {
    if (indexMigration?.migrated) {
      writeIndexWatermark(db, { batch: 'migrate', now: Date.now() })
    } else if (!indexExisted && sourceSnapshot(db).entries === 0) {
      writeIndexWatermark(db, { batch: '', now: Date.now() })
    }
  } catch {
    /* 水位写失败不阻断开库；读侧按缺失 / 落后降级 */
  }

  return {
    db,
    indexPath,
    migration,
    indexMigration,
    /** 真做完重建后显式刷新版本戳（导入/从冷存重建等脚本调用）；默认连水位一起刷新。 */
    stampIndexBuilt(note) {
      return stampIndexBuilt(db, { note })
    },
    close() {
      try {
        db.close()
      } catch {
        /* 关闭失败不算故障 */
      }
    },
  }
}

/**
 * 清库重建：删除帧库及其 WAL/SHM 旁路文件（连同索引库 index.db*）后重新建表。
 * 用于 schema 不兼容、或既有数据被旧 bug 弄脏后重来（P0-0 重建入口）。
 * @param {string} dbPath
 * @param {{indexPath?:string}} [options]
 */
export function resetDatabase(dbPath, options = {}) {
  const files = [dbPath]
  const indexPath = options.indexPath ? resolveIndexPath(dbPath, options.indexPath) : indexPathFor(dbPath)
  if (indexPath && !isSameFile(dbPath, indexPath)) files.push(indexPath)
  for (const base of files) {
    for (const suffix of ['', '-wal', '-shm']) {
      const file = `${base}${suffix}`
      if (existsSync(file)) {
        try {
          unlinkSync(file)
        } catch {
          /* 删不掉不阻断，交 openDb 报错暴露 */
        }
      }
    }
  }
  return openDb(dbPath, options)
}

export { SCHEMA_VERSION }

/**
 * 连接轻探：读一次 user_version 验证句柄仍可用（未被关闭 / 失效）。
 * 给适配层的「句柄自愈」兜底用；只用连接层读 pragma，不写任何数据。
 * @param {import('node:sqlite').DatabaseSync} db
 * @returns {boolean}
 */
export function probeDb(db) {
  db.prepare('PRAGMA user_version').get()
  return true
}

/**
 * 收缩帧库空间：墓碑 / 增量删除后回收空闲页（P1-1 空间回收入口）。
 * 不自动跑——VACUUM 会整库重写、瞬时占额外磁盘与 CPU，仅在归档清理后手动调用。
 * 传 openDb 返回的 store（{db, close}）或裸 DatabaseSync 均可；失败返回 false 不抛。
 * @param {{db?:import('node:sqlite').DatabaseSync}|import('node:sqlite').DatabaseSync} store
 */
export function vacuum(store) {
  const db = store?.db ?? store
  if (!db) return false
  try {
    db.exec('VACUUM')
    try {
      db.exec(`VACUUM ${INDEX_ALIAS}`)
    } catch {
      /* 索引库没挂 / 环境不允许单独 VACUUM：主库收缩成功即可 */
    }
    return true
  } catch {
    return false
  }
}

/**
 * WAL 回收：把 `-wal` 内容落回主库并截断到近 0（P1-1 配套）。
 *
 * 为什么需要显式调：全仓没有 autocheckpoint / journal_size_limit 设置时，靠 SQLite 默认
 * 自动 checkpoint 压不住——一次大采集下来 `-wal` 能涨到几百 MB，且不会自己缩回去。
 * 调用点：采集收尾、插件 dispose。`journal_size_limit` 在 initSchema 里封顶，防止再涨回原形。
 *
 * 有活跃读快照时 SQLite 会拒绝 TRUNCATE（checkpoint 仍可能部分完成），返回 false 不代表故障。
 * @param {{db?:import('node:sqlite').DatabaseSync}|import('node:sqlite').DatabaseSync} store
 */
export function reclaimWal(store) {
  const db = store?.db ?? store
  if (!db) return false
  try {
    // TRUNCATE 在有活跃读快照时只做部分 checkpoint 并返回 busy≠0，但不抛错；
    // 原来一律 return true，调用点的「WAL 未完成」告警永远触发不到。
    let ok = true
    try {
      const row = db.prepare('PRAGMA wal_checkpoint(TRUNCATE)').get()
      ok = Number(row?.busy ?? 0) === 0
    } catch {
      ok = false
    }
    // 索引库也有自己的 WAL：一并落回（没挂 / 失败不影响主库结果）。
    try {
      const rowIx = db.prepare(`PRAGMA ${INDEX_ALIAS}.wal_checkpoint(TRUNCATE)`).get()
      if (Number(rowIx?.busy ?? 0) !== 0) ok = false
    } catch {
      /* 索引库未挂或不可 checkpoint：忽略 */
    }
    return ok
  } catch {
    return false
  }
}
