/**
 * process/read.js —— 加工段读入口：会话字节（副本）→ 解压 → 帧解析。
 *
 * 进料段只枚举 / 拷贝 / 留痕；解压与解析归加工段。既有引用走 intake/collect.js 的同名转发口。
 */

import { readFile } from 'node:fs/promises'
import { decompressZstdFrames } from './zstd.js'
import { parseSession } from './parse.js'

/** 读文件 → 解压 → 解析。 */
export async function ingestFile(file, options = {}) {
  const buffer = await readFile(file)
  return ingestBuffer(buffer, { file, id: options.id }, options)
}

/** 字节缓冲 → 解析；供测试与副本回捞复用。 */
export function ingestBuffer(buffer, meta = {}, options = {}) {
  const text = decompressZstdFrames(buffer)
  return parseSession(text, meta, options)
}
