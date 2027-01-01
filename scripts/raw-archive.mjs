/** 原始留档独立 CLI：不自动运行、不改 frames.db、不删宿主源。 */
import { resolve } from 'node:path'
import { captureRawSource, listRawVersions, pruneRawArchive, backupRawArchive, DEFAULT_RAW_RETENTION_DAYS, resolvePaths } from '../lib/store/index.js'
export function parseArgs(argv) {
  const [cmd = 'help', ...rest] = argv; const o = { cmd, root: resolvePaths({}).root, source: '', sessionId: '', cleanVersion: 'unknown', retainDays: DEFAULT_RAW_RETENTION_DAYS, confirm: false, json: false, out: '', keyFile: '' }
  for (let i = 0; i < rest.length; i++) { const a = rest[i]; const next = () => { if (i + 1 >= rest.length) throw new Error('参数缺值：' + a); return rest[++i] }
    if (a === '--root') o.root = next(); else if (a === '--source') o.source = next(); else if (a === '--session-id') o.sessionId = next(); else if (a === '--clean-version') o.cleanVersion = next(); else if (a === '--retain-days') o.retainDays = Number(next()); else if (a === '--out') o.out = next(); else if (a === '--key-file') o.keyFile = next(); else if (a === '--confirm') o.confirm = true; else if (a === '--json') o.json = true; else if (a === '--help' || a === '-h') o.cmd = 'help'; else throw new Error('未知参数：' + a) }
  if (!['capture','list','verify','prune','backup','help'].includes(o.cmd)) throw new Error('未知命令：' + o.cmd)
  if (!Number.isFinite(o.retainDays) || o.retainDays < 0) throw new Error('--retain-days 要非负数（0 表示不到期）')
  return o
}
function textReport(o) {
  if (o.cmd === 'capture') return (o.result.deduplicated ? '已是留档版本：' : '已留档：') + o.result.record.sha256 + '（' + o.result.record.bytes + ' 字节，' + o.result.record.capturedAt + '）'
  if (o.cmd === 'backup') return '独立加密备份完成：' + o.result.count + ' 份 → ' + o.result.outDir
  if (o.cmd === 'list' || o.cmd === 'verify') return o.report.versions.map((v) => v.sha256 + ' · ' + v.bytes + 'B · ' + v.capturedAt + ' · ' + (v.intact ? '完整' : '损坏或缺失')).join('\n') || '还没有原始留档版本。'
  return '到期可清版本：' + o.report.due + ' 份 / ' + o.report.bytes + ' 字节' + (o.result && !o.result.preview ? '；已删除 ' + o.result.deleted + ' 份' : '；预览，未删除；加 --confirm 才清理')
}
export function main(argv = process.argv.slice(2), io = { stdout: process.stdout, stderr: process.stderr }) {
  try { const o = parseArgs(argv); if (o.cmd === 'help') { io.stdout.write('用法：raw-archive capture --source <文件> [--session-id ID] [--clean-version V] [--root DIR] | list [--root] [--retain-days N] | verify | prune [--retain-days N] [--confirm] | backup --out DIR --key-file FILE\n'); return 0 }
    if (o.cmd === 'capture') { if (!o.source) throw new Error('capture 需要 --source'); o.result = captureRawSource({ root: o.root, sourcePath: o.source, sessionId: o.sessionId, cleanVersion: o.cleanVersion }); if (!o.result.ok) throw new Error(o.result.error) }
    else if (o.cmd === 'backup') { if (!o.out || !o.keyFile) throw new Error('backup 需要 --out 和 --key-file'); o.result = backupRawArchive({ root: o.root, outDir: o.out, keyFile: o.keyFile }); if (!o.result.ok) throw new Error(o.result.error); o.report = listRawVersions({ root: o.root }) }
    else if (o.cmd === 'prune') { o.report = pruneRawArchive({ root: o.root, retainDays: o.retainDays, confirm: false }); if (o.confirm) o.result = pruneRawArchive({ root: o.root, retainDays: o.retainDays, confirm: true }) }
    else o.report = listRawVersions({ root: o.root, retainDays: o.retainDays })
    if (o.json) io.stdout.write(JSON.stringify(o.confirm && o.result ? o.result : (o.result || o.report), null, 2) + '\n'); else io.stdout.write(textReport(o) + '\n')
    if (o.cmd === 'verify' && o.report.versions.some((v) => !v.intact)) return 1
    return 0
  } catch (error) { io.stderr.write(String(error?.message || error) + '\n'); return 1 }
}
if (process.argv[1] && resolve(process.argv[1]) === resolve(new URL(import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, '$1'))) process.exitCode = main()
