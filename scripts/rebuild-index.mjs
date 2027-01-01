#!/usr/bin/env node
/**
 * 阶段 5（T-167）索引整库重建：只从 frames.db 原文派生 index.db。
 *
 * 场景：
 *   - index.db 被删 / 损坏 / 水位落后 / 版本不符需要重算；
 *   - 或换分词器 / 词典 / 索引规则后重建（index 版本号见 index_meta）。
 *
 * 边界：
 *   - 只读 frames.db 的 entries / frames；只写 index.db（terms / trigrams / entities / index_meta）；
 *   - 原地重建：清空 index.db 的 terms / trigrams / entities 后按当前规则逐条重算；
 *   - 幂等：可反复跑；不删原文、不动 frames.db 的其他表；
 *   - 删 index.db 后：openDb 会新建空 index.db，本脚本按原文补齐并落水位。
 *
 * 用法（仓根）：
 *   node --experimental-sqlite --no-warnings scripts/rebuild-index.mjs
 *   node --experimental-sqlite --no-warnings scripts/rebuild-index.mjs --db <frames.db> [--index <index.db>]
 *   node --experimental-sqlite --no-warnings scripts/rebuild-index.mjs --dry
 *
 * 默认取 resolvePaths(resolveConfig()) 的心海路径；特征开关与自定义停用词读本机 settings.json
 *（文件不存在按出厂默认；存在但读不了 / 坏 JSON / 不是对象时在打开目标库之前停止）。
 * --db / --index 可显式指到临时副本，不碰现役库。
 */

import { existsSync, statSync } from 'node:fs'
import { resolvePaths, resolveConfig, openDb, readSettingsFile, settingsPathFor } from '../lib/store/index.js'
import { indexPathFor } from '../lib/store/index-file.js'
import { rebuildIndex } from '../lib/store/hinge/derive/index-sync.js'
import { readIndexedThrough, readIndexMetaMap } from '../lib/store/hinge/derive/watermark.js'

const argv = process.argv.slice(2)
const flag = (name) => argv.includes(name)
const value = (name, fallback) => {
  const i = argv.indexOf(name)
  return i >= 0 && argv[i + 1] ? argv[i + 1] : fallback
}

if (flag('--help') || flag('-h')) {
  console.log('用法：node --experimental-sqlite --no-warnings scripts/rebuild-index.mjs [--db <frames.db>] [--index <index.db>] [--dry]')
  process.exit(0)
}

function loadWriteConfig(dshHome) {
  const settingsPath = settingsPathFor(dshHome)
  let got
  try {
    got = readSettingsFile(settingsPath, { mode: 'strict' })
  } catch (error) {
    if (error?.settingsReason === 'not-object') {
      console.error(`settings.json 不是对象，已停止索引重建（未打开目标库）：${settingsPath}`)
    } else {
      console.error(`settings.json 读不了，已停止索引重建（未打开目标库）：${String(error?.message ?? error).slice(0, 160)}`)
    }
    process.exit(1)
  }
  if (!got.exists) return resolveConfig()
  try {
    return resolveConfig(got.raw)
  } catch (error) {
    console.error(`settings.json 解析失败，已停止索引重建（未打开目标库）：${String(error?.message ?? error).slice(0, 160)}`)
    process.exit(1)
  }
}

const paths = resolvePaths(resolveConfig())
// 写路径 fail-closed：与运行时同口径读取本机 settings.json（文件不存在按出厂默认），
// 坏档在打开目标库之前停止，避免按默认规则重建出与平时检索不一致的索引。
const cfg = loadWriteConfig(paths.dshHome)
const dbPath = value('--db', paths.db)
const indexPath = value('--index', dbPath === paths.db ? paths.index : indexPathFor(dbPath))
const dry = flag('--dry')
const MB = (bytes) => `${(bytes / 1024 / 1024).toFixed(1)} MB`

function count(db, table) {
  try { return Number(db.prepare(`SELECT COUNT(*) AS c FROM ${table}`).get()?.c ?? 0) } catch { return -1 }
}

if (!existsSync(dbPath)) {
  console.error(`frames.db 不存在：${dbPath}`)
  process.exit(1)
}

let store
try {
  store = openDb(dbPath, { indexPath })
} catch (error) {
  // F1：openDb 隔离/重试仍失败时把 index.db 路径带出来，避免只看到裸 SQLite 英文报错。
  console.error(`打开库失败（索引库：${indexPath}；帧库：${dbPath}）：${String(error?.message ?? error)}`)
  process.exit(1)
}
if (store.indexQuarantine) {
  const q = store.indexQuarantine
  console.log(`索引库损坏已隔离：${q.from} → ${q.to}（原错：${q.error}）`)
}
try {
  const before = {
    entries: count(store.db, 'entries'),
    terms: count(store.db, 'terms'),
    trigrams: count(store.db, 'trigrams'),
    entities: count(store.db, 'entities'),
    indexedThrough: readIndexedThrough(store.db),
  }
  if (dry) {
    console.log(`[dry] 库 ${dbPath}`)
    console.log(`[dry] 索引 ${indexPath}`)
    console.log(`[dry] entries ${before.entries} · terms ${before.terms} · trigrams ${before.trigrams} · entities ${before.entities}`)
    console.log(`[dry] indexedThrough ${before.indexedThrough ? JSON.stringify(before.indexedThrough) : '（无）'}`)
    process.exit(0)
  }
  const result = rebuildIndex(store.db, {
    note: 'scripts/rebuild-index',
    reason: 'rebuild',
    features: cfg.features,
    custom: cfg.custom,
  })
  const meta = readIndexMetaMap(store.db)
  const wm = readIndexedThrough(store.db, meta)
  const after = {
    terms: count(store.db, 'terms'),
    trigrams: count(store.db, 'trigrams'),
    entities: count(store.db, 'entities'),
  }
  const idxBytes = existsSync(indexPath) ? statSync(indexPath).size : 0
  console.log(`重建完成：${result.entries} 条正文 → terms ${after.terms} / trigrams ${after.trigrams} / entities ${after.entities}（${result.ms} ms）`)
  console.log(`index.db：${MB(idxBytes)}（${indexPath}）`)
  console.log(`index.version：${meta.get('index.version') ?? '?'}；builtAt：${meta.get('index.builtAt') ?? '?'}`)
  console.log(`indexedThrough：${wm ? JSON.stringify(wm) : '（无）'}`)
  console.log(`变更：terms ${before.terms} → ${after.terms}；entities ${before.entities} → ${after.entities}`)
} catch (error) {
  console.error(`索引重建失败：${String(error?.message ?? error)}`)
  process.exitCode = 1
} finally {
  try { store.close() } catch { /* ignore */ }
}
