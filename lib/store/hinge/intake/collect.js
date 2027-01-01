/**
 * collect.js —— 采集编排（主稿 6.1 / 6.3）。
 *
 * 边界：对宿主目录只读；触发采集时才读原 zstd，先把原始副本隔离拷到心海 cold 目录，
 * 离线解析副本阶段。完整性校验不过即抛错作废，下批重试；增量幂等由落库层
 * （entries UNIQUE）兜底。本模块只负责发现、拷贝、解压、解析，不写帧库。
 */

import { readFile, readdir, stat, mkdir, copyFile } from 'node:fs/promises'
import { join } from 'node:path'
import { createHash } from 'node:crypto'
import { decompressFirstFrame } from '../process/zstd.js'
import { normalizeCwd } from '../derive/normalize.js'
import { assertWithinRoot, assertWithinRootReal } from '../../path-guard.js'
// 解压 / 解析归加工段（process/read.js）；这里转出同名口供既有脚本引用。
export { ingestFile, ingestBuffer } from '../process/read.js'

/** 从首帧 session 事件读会话头；读不到返回 null。只解第一帧，省得整份解压。 */
async function readSessionHeader(file, readFrame) {
  try {
    const text = await readFrame(file)
    for (const line of String(text ?? '').split('\n')) {
      const t = line.trim()
      if (!t) continue
      let e
      try { e = JSON.parse(t) } catch { continue }
      if (e?.type === 'session') return e
    }
  } catch {
    /* 首帧读失败交上层按白名单口径排除 */
  }
  return null
}

/** 子代理 / 旁路会话判定：与重明、观隙同口径，不从 sessionId 前缀猜。 */
function isSubagentHeader(header) {
  const origin = String(header?.origin ?? '').trim().toLowerCase()
  if (origin === 'subagent' || origin === 'side' || origin === 'rewind') return true
  if (Number(header?.delegationDepth ?? 0) > 0) return true
  if (header?.parentSession) return true
  return false
}

/** 归一前缀列表；空输入返回空数组。 */
function normalizePrefixes(prefixes) {
  return (prefixes ?? []).map((p) => normalizeCwd(p)).filter(Boolean)
}

/**
 * 枚举 `sessions/<编码cwd>/<sessionId>/session.v4.jsonl.zstd`。
 *
 * P0-2：可传 `allowedCwdPrefixes`（真实工作区 cwd 前缀白名单）；非空时逐份解首帧取
 * session.cwd，不在前缀目录树下的会话排除（其他 workspace 私聊不进冷存 / 帧库）。
 * 读不到 cwd 的会话在白名单生效时保守排除。
 *
 * 排除留痕：传 `opts.skips`（数组）时，每个被排除的会话 push 一条
 * `{ id, file, size, cwd, reason }`，reason ∈ `out-of-scope` / `cwd-missing`，
 * 由上层落 `collect_skips`，保证"没采"这件事有账可查。
 * 单会话子目录读不进去也留一条（`{ id, dir, size:0, cwd:'', reason:'read-failed', error:<错误码> }`，
 * `error` 不带 message / 路径），其他会话继续枚举。
 *
 * `readFrame` / `readdir` 可注入便于单测。
 */
export async function listSessionFiles(dshHome, opts = {}) {
  const root = join(dshHome, 'sessions')
  const out = []
  const skips = Array.isArray(opts.skips) ? opts.skips : null
  const readDir = typeof opts.readdir === 'function' ? opts.readdir : readdir
  const prefixes = normalizePrefixes(opts.allowedCwdPrefixes)
  const readFrame = opts.readFrame ?? (async (file) => decompressFirstFrame(await readFile(file)))
  let cwds = []
  try {
    cwds = await readDir(root, { withFileTypes: true })
  } catch (err) {
    // 宿主还没建 sessions 目录＝真空，可以返回空；其它读失败（权限 / 占用）必须上抛：
    // 原来一律当空数组，报告里就成了「枚举 0 份 / 采到 0 条」，看着太平。
    if (err?.code === 'ENOENT') return out
    throw new Error(`枚举会话目录失败（${root}）：${err?.message ?? err}`)
  }
  for (const cwd of cwds) {
    if (!cwd.isDirectory()) continue
    let ids = []
    try {
      ids = await readDir(join(root, cwd.name), { withFileTypes: true })
    } catch {
      // 某个工作区目录读不进去：记一条留痕，别静默跳过（否则整片工作区的会话凭空消失）。
      skips?.push({ id: `${cwd.name}/*`, dir: join(root, cwd.name), size: 0, cwd: '', reason: 'read-failed' })
      continue
    }
    for (const id of ids) {
      if (!id.isDirectory()) continue
      let entries = []
      try {
        entries = await readDir(join(root, cwd.name, id.name), { withFileTypes: true })
      } catch (err) {
        // F-06：单个会话目录读不进去不能静默 continue 当成功；其他会话照常枚举，
        // 按 skips 的统一结构留痕。错误只留码（如 EACCES），不把可能带本机路径的 message 写出去。
        skips?.push({
          id: id.name,
          dir: join(root, cwd.name, id.name),
          size: 0,
          cwd: '',
          reason: 'read-failed',
          error: String(err?.code ?? '').trim().slice(0, 40) || 'read-failed',
        })
        continue
      }
      const z = entries.find((e) => e.isFile() && /\.zstd$/i.test(e.name))
      if (!z) continue
      const file = join(root, cwd.name, id.name, z.name)
      let info
      try {
        info = await stat(file)
      } catch {
        continue
      }
      const header = await readSessionHeader(file, readFrame)
      const sessionCwd = normalizeCwd(header?.cwd ?? '')
      if (prefixes.length) {
        const inside = prefixes.some((p) => sessionCwd === p || sessionCwd.startsWith(p + '/'))
        if (!inside) {
          // 排除留痕：白名单外 / cwd 读不出都记一条，避免静默不采。
          skips?.push({
            id: id.name,
            file,
            size: info.size,
            cwd: sessionCwd,
            reason: sessionCwd ? 'out-of-scope' : 'cwd-missing',
          })
          continue
        }
      }
      if (isSubagentHeader(header)) {
        skips?.push({
          id: id.name,
          file,
          size: info.size,
          cwd: sessionCwd,
          reason: 'subagent',
        })
        continue
      }
      out.push({
        id: id.name,
        dir: join(root, cwd.name, id.name),
        file,
        cwd: sessionCwd,
        size: info.size,
        mtimeMs: info.mtimeMs,
      })
    }
  }
  return out
}

/** 把原 zstd 只读拷进 `cold/<sessionId>/`，留存大小与 sha256 供校验 / 回捞。 */
export async function copyToCold(srcFile, coldDir, sessionId) {
  if (typeof sessionId !== 'string' || sessionId.trim() === '') {
    throw new Error('冷存目标会话 id 无效')
  }
  // T-54：sessionId 来自目录枚举 / 调用方，拼到 cold 根前先过集中边界守卫。
  const destDir = assertWithinRoot(coldDir, sessionId, { label: 'copyToCold' })
  const dest = assertWithinRoot(destDir, 'session.v4.jsonl.zstd', { label: 'copyToCold' })
  await assertWithinRootReal(coldDir, dest, { label: 'copyToCold' })
  await mkdir(destDir, { recursive: true })
  await assertWithinRootReal(coldDir, dest, { label: 'copyToCold' })
  const srcInfo = await stat(srcFile)
  await copyFile(srcFile, dest)
  const destInfo = await stat(dest)
  if (destInfo.size !== srcInfo.size) {
    throw new Error(`副本大小不一致（${sessionId}：源 ${srcInfo.size} / 副本 ${destInfo.size}）`)
  }
  const copied = await readFile(dest)
  const sha256 = createHash('sha256').update(copied).digest('hex')
  return { copy: dest, size: destInfo.size, mtimeMs: destInfo.mtimeMs, sha256 }
}

/**
 * R4-09：对已有文件现读字节算真实 sha256，产出与 copyToCold 同形的描述符。
 * 给对账（coldGaps 原地补录）/ rebuild-from-cold（cold 即输入）这类「不重新拷、直接解析该文件」
 * 的注入用 —— 不能再用 sha256:'' 或源路径冒充已校验；importAll 现在一律按真实哈希对齐留档。
 */
export async function describeColdFile(filePath) {
  const info = await stat(filePath)
  const bytes = await readFile(filePath)
  return {
    copy: filePath,
    size: info.size,
    mtimeMs: info.mtimeMs,
    sha256: createHash('sha256').update(bytes).digest('hex'),
  }
}
