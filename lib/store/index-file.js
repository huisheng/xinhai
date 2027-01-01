/**
 * index-file.js —— 索引库文件名 / 挂载别名 / 路径推导（阶段 5 · T-167）。
 *
 * 索引（terms / trigrams / entities / block_notes / index_meta）从 frames.db 拆到同目录的
 * 独立文件 index.db；主库保留原文 + 随行事实 + 墓碑。两条库共用一个连接，打开主库时把
 * index.db ATTACH 为 `ix`，旧入口里未限定的表名（terms / entities / …）会自动解析到 ix，
 * 兼容面尽量小。
 */

import { basename, dirname, join, resolve } from 'node:path'

/** 索引库文件名（与 frames.db 同目录）。 */
export const INDEX_FILE = 'index.db'

/** 索引库在连接里的别名（ATTACH DATABASE ... AS ix）。 */
export const INDEX_ALIAS = 'ix'

/**
 * 由主库路径推出索引库路径。
 * - 生产 / 约定的主库名 `frames.db` → 同目录 `index.db`（规范路径 `~/.dsh-fish/xinhai/index.db`）；
 * - 测试 / 临时库用其他文件名（如 `writer.db`、`a.db`）时 → 同名配对 `<name>.index.db`，
 *   避免同一临时目录里多个互不相关的库共用一份 index.db（旧测试大量在同一个 tmp 目录开多个库）；
 * - 传入的本身就是 index.db（直接打开索引库的运维场景）时原样返回，避免拼成 index.db/index.db。
 * 显式 `openDb(dbPath, { indexPath })` 永远优先于本函数。
 * @param {string} dbPath
 * @returns {string}
 */
export function indexPathFor(dbPath) {
  const p = String(dbPath ?? '').trim()
  if (!p) return ''
  const base = basename(p)
  if (base === INDEX_FILE) return p
  if (base === 'frames.db') return join(dirname(p), INDEX_FILE)
  const stem = base.replace(/\.db$/i, '')
  return join(dirname(p), `${stem}.index.db`)
}

/** 主库与索引库是否被指到同一个文件（调用方需避免自 ATTACH）。 */
export function isSameFile(a, b) {
  try {
    return resolve(String(a ?? '')) === resolve(String(b ?? ''))
  } catch {
    return false
  }
}
