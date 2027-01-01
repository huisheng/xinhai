/**
 * store/collect.js —— 归藏采集入口与手写本库同步包装。
 *
 * 启在开库后创建本服务并注入配置、路径、开库与日志适配器；本模块不接触宿主 ctx，
 * 不注册工具，也不自行读 settings。采集逻辑仍归 hinge/intake；这里只做入口编排：
 * 群聊写库门、采集结果文案、采集收尾（冷存 GC / WAL / 手写本库同步）。
 */

import { autoGcAfterCollect } from './hinge/gc.js'
import { collectRun, syncBooks } from './hinge/index.js'
import { reclaimWal } from './raw/db/db.js'

export function createCollectService({
  paths,
  getConfig,
  ensureOpen,
  logger,
  getRawConfig,
  isDisposed = () => false,
  isGuestSide = () => false,
  onChannels = null,
  isSessionErasureBlocked: erasureChecker = null,
} = {}) {
  const info = typeof logger?.info === 'function' ? logger.info : () => {}
  const warn = typeof logger?.warn === 'function' ? logger.warn : () => {}

  /**
   * 手写本库收录（记忆库侧，归 store/hinge/intake/books.js 写）：装载 / 设置变更 / 采集收尾时扫一遍白名单，
   * 比哈希只替换变了的那几篇、本地没了的只标失存。没有房间配置就静默跳过；出错只记日志。
   * 不依赖观隙目录，lib/seam 卸载后照常工作。
   */
  function syncBooksOnLoad(where = '装载') {
    if (isDisposed()) return null
    try {
      const result = syncBooks({ paths, rawConfig: getRawConfig(), timeZone: paths.timeZone })
      if (!result || result.skipped) return result
      if (!result.ok) {
        warn(`手写本库同步失败（${where}）：${String(result.error ?? '未知原因').slice(0, 120)}`)
        return result
      }
      const added = Number(result.added || 0)
      const updated = Number(result.updated || 0)
      const stale = Number(result.stale || 0)
      if (added > 0 || updated > 0 || stale > 0) {
        info(`手写本库同步（${where}）：新增 ${added} / 更新 ${updated} / 标失存 ${stale}`)
      }
      if (Array.isArray(result.errors) && result.errors.length > 0) {
        warn(`手写本库同步有 ${result.errors.length} 条未收录：${result.errors.slice(0, 3).join('；')}`)
      }
      return result
    } catch (error) {
      warn(`手写本库同步失败（${where}）：${String(error?.message ?? error).slice(0, 120)}`)
      return null
    }
  }

  /**
   * 采集一次（批首、续跑、单补都走同一入口）：scan 原始流水 → 按已归档水位只补新文件，
   * 已 committed 的会话默认跳过（重跑只补缺）；refresh=true 强制重扫，session 单补不过滤。
   */
  async function run(args = {}, audience = null) {
    // 写库门：群聊（外人侧）拒采集；自动钩子后台回调不传 audience，按主人侧放行。
    if (isGuestSide(audience)) {
      return { ok: false, note: '群聊不可写库采集。', text: '' }
    }
    const ready = ensureOpen()
    if (!ready) return { ok: false, note: '心海暂不可用，回退本体回忆。' }

    const cfg = getConfig()
    const run = await collectRun({ db: ready.db, paths, cfg, args, isSessionErasureBlocked: erasureChecker })
    if (run.channels && typeof onChannels === 'function') onChannels(run.channels)
    if (!run.ok) return { ok: false, note: run.error }

    const { skips, skipWritten, files, plan, totals, okCount, errors, onlySession } = run
    const { total, slice, done, remaining } = plan

    if (onlySession && okCount === 0 && errors.length === 0) {
      const hit = skips.find((s) => s.id === onlySession)
      if (hit) {
        return {
          ok: false,
          note: `会话 ${onlySession} 不在采集范围（cwd=${hit.cwd || '读不出'}，原因 ${hit.reason}），已记 collect_skips。`,
        }
      }
      return { ok: false, note: `没找到会话 ${onlySession} 的流水。` }
    }

    const progress = onlySession
      ? `采集进度：本批 ${slice.length} 份`
      : `采集进度：${done}/${total}（枚举 ${files.length} 份，已归档 ${run.knownIds.size} 份）`
    const summary = `帧 ${totals.frames} · 正文条目 ${totals.entries - totals.thinkingShell} · 思考空壳 ${totals.thinkingShell} · 词项 ${totals.terms} · 实体 ${totals.entities} · 跳过 ${totals.skipped} · 注入 ${totals.injections} · 坏行 ${totals.badLines}`
    const lines = [progress, summary]
    // P1-2（0.6.0 审计）：段 B 索引写失败时正文已落库、指纹已过——汇总必须露头，不能静默当成功。
    if (totals.indexFailed > 0) {
      lines.push(`索引未跟上 ${totals.indexFailed} 份（${totals.indexError ?? '索引写入失败'}）：原文已落库，倒排落后；可跑 scripts/rebuild-index.mjs 重建索引。`)
    }

    // 范围外会话留痕：有就报一行，免得"库看起来齐了但其实有一批没采"。
    if (skips.length > 0) {
      const byReason = skips.reduce((m, s) => {
        m[s.reason] = (m[s.reason] ?? 0) + 1
        return m
      }, {})
      const detail = Object.entries(byReason)
        .map(([k, v]) => `${k === 'cwd-missing' ? 'cwd 读不出' : '白名单外'} ${v}`)
        .join(' / ')
      lines.push(`范围外跳过 ${skips.length} 份（${detail}），已记 collect_skips ${skipWritten} 条。`)
    }

    if (remaining > 0) {
      lines.push(`剩余 ${remaining} 份，再调用一次 collect 继续取未归档的前 ${run.batchSize || 5} 份（不要带旧 offset）。`)
    } else {
      lines.push(`采集完成：成功 ${okCount} / 失败 ${errors.length}（共 ${total} 份）`)
    }
    if (errors.length) lines.push('失败：' + errors.slice(0, 5).join('；'))

    // 采集收尾只发信号（T-157）：清冷存由存储侧 gc.autoGcAfterCollect 自己决定清哪几份、删哪些目录；
    // 装载入口不再拿 scanCold / planGc / pruneCold 亲自删文件。结果写日志，不进会话出口。
    autoGcAfterCollect(ready.db, paths, cfg.autoCollect?.gc ?? {}, { info, warn })

    // WAL 回收：采集收尾截断旁路文件（merge 到主库）；有活跃读快照时会拒绝，失败不影响结果。
    if (!reclaimWal(ready.db)) warn('采集收尾 WAL 回收未完成（有活跃读快照），下次再收。')

    // 手写本库收录：采集收尾按白名单同步一次（记忆库侧；失败只记日志，不拖垮采集结果）。
    syncBooksOnLoad('采集')

    return { ok: true, text: lines.join('\n'), totals }
  }

  return { run, syncBooks: syncBooksOnLoad }
}
