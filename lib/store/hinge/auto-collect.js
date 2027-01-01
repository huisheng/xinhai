/**
 * store/hinge/auto-collect.js —— 归藏的自动采集调度（二期；由启调用、门注册）。
 *
 * 宿主事件只经门注册（host.registerSessionEvent）；本文件不直接碰宿主 ctx。
 * 三条触发源，各自独立开关，出厂默认值与本体运行配置一致（三条全开）：
 *   - onCompaction：监听 `session/event` 的 `compaction/end`，无 error 落定后单补该会话；
 *   - onTurnEnd：监听 `session/event` 的 `turn/end`，按会话去抖（eventTriggerSeconds，0 = 关）后单补该会话；
 *     trillion 接管压缩层后 `compaction/end` 不再发，这条是主链路（T-124）；
 *   - onIdleScan：定时器轮询，挑未 committed、文件静止超 idleHours 的会话分批兜底采集。
 *
 * 边界：
 *   - 开关关闭时零后台活动：不挂事件监听、不起定时器；
 *   - 触发后复用老采集链路（只读宿主流水 → cold 隔离副本 → 解析落库），不绕隔离、不接宿主中途推送；
 *   - 会话级 busy 闸防重入；去抖窗口内多次事件只采一次，采集中再来的事件直接并掉（下一轮还会来）；
 *   - 单份失败不中断；自动批走分批编排；
 *   - dispose 关停监听、清去抖定时器与轮询定时器，停用插件不留后台活动。
 */

import { listSessionFiles } from './intake/collect.js'
import { defaultKnownIds, TERMINAL_FAIL_REASON } from './intake/known.js'
import { staleSessions } from './meter.js'

// 已采指纹口径收进户枢进料段（intake/known.js）；这里转出旧名供既有脚本 / 测试引用。
export { defaultKnownIds, TERMINAL_FAIL_REASON }

/** 从事件会话对象取 sessionId（对齐宿主样板 turns.js / compactionlog.js）。 */
function sessionIdOf(session) {
  return String(session?.header?.id ?? session?.id ?? '').trim()
}

/**
 * @param {{registerSessionEvent?:(handler:Function)=>{ok:boolean,off?:Function|null}|any}} host 门适配器（测试可用同形桩）
 * @param {object} deps
 * @param {object} deps.paths resolvePaths 结果
 * @param {object} deps.cfg resolveConfig().autoCollect
 * @param {object} [deps.store] { db, close }；不可用时不挂任何钩子
 * @param {(args:object)=>Promise<object>} deps.collect 复用 runCollect
 * @param {(db:object)=>Map<string,number>} [deps.knownIds] 已采过（committed/failed）会话指纹表（sessionId→size，可注入便于单测）
 * @param {(...a:any[])=>void} [deps.log] 日志转发
 */
export function registerAutoCollect(host, deps) {
  const {
    paths, cfg, store, collect,
    log = () => {},
    listFiles = listSessionFiles,
    knownIds = defaultKnownIds,
    scope = [],
    staleWarnEveryMs = 3600 * 1000,
    setTimer = setInterval,
    clearTimer = clearInterval,
    setTimeoutFn = setTimeout,
    clearTimeoutFn = clearTimeout,
  } = deps

  const busy = new Set()
  // 进行中的采集与轮询：dispose 需要等它们落定，不能只清内存标志把在途任务丢在后台。
  const active = new Set()
  const pending = new Map() // sessionId → 去抖定时器
  let disposed = false
  let off = null
  let timer = null

  async function collectSession(sid, args = {}) {
    if (disposed || !store || !sid || busy.has(sid)) return
    busy.add(sid)
    const started = (async () => {
    try {
      const result = await collect({ session: sid, ...args })
      // N3（0.6.1）：自动采集不再把 runCollect 的汇总静默吞掉——成功打摘要，索引未跟上/失败要显眼。
      if (result && typeof result === 'object') {
        if (result.ok === false) {
          log('warn', `自动采集 ${sid} 未完成：${String(result.note ?? result.text ?? '未知原因').slice(0, 200)}`)
        } else if (result.text) {
          const oneLine = String(result.text).replace(/\s*\r?\n\s*/g, ' · ').slice(0, 800)
          const indexFailed = Number(result.totals?.indexFailed ?? 0)
          log(indexFailed > 0 ? 'warn' : 'info', `自动采集 ${sid}：${oneLine}`)
        }
      }
    } catch (error) {
      log('warn', `自动采集 ${sid} 失败：${String(error?.message ?? error).slice(0, 120)}`)
    } finally {
      busy.delete(sid)
    }
    })()
    track(started)
    return started
  }

  function track(task) {
    active.add(task)
    task.then(() => active.delete(task), () => active.delete(task))
    return task
  }

  // ---- 触发源 1 / 2：共用一条 session/event 监听 ----
  // 一路监听分派两种事件，而不是挂两个监听：宿主总线允许多监听，但单测 / 旧宿主里
  // 常见「一类只留一个回调」的实现，挂两个会互相覆盖，静默丢触发源。
  const debounceMs = Math.max(0, Number(cfg.eventTriggerSeconds) || 0) * 1000
  const wantTurnEnd = Boolean(cfg.onTurnEnd) && debounceMs > 0

  // turn/end 去抖：trillion 接管压缩层后 compaction/end 不再发，turn/end 是宿主每轮结束都会发的那个。
  // 一次 turn/end 不代表文件已写完（同一轮里可能还有收尾事件），所以按会话去抖：
  // 窗口内只留最后一次，到点采一次；采集中再来的事件直接并掉（busy 闸），不排队重跑。
  const scheduleTurnEnd = (sid) => {
    if (disposed || !sid || debounceMs <= 0) return
    const prev = pending.get(sid)
    if (prev) clearTimeoutFn(prev)
    const t = setTimeoutFn(() => {
      pending.delete(sid)
      if (disposed) return
      void collectSession(sid)
    }, debounceMs)
    if (typeof t?.unref === 'function') t.unref()
    pending.set(sid, t)
  }

  if ((cfg.onCompaction || wantTurnEnd) && typeof host?.registerSessionEvent === 'function') {
    const registration = host.registerSessionEvent((session, event) => {
      if (disposed) return
      const type = String(event?.type ?? '')
      if (type === 'compaction/end') {
        if (!cfg.onCompaction) return
        // 带 error 的那次压缩没落定，不触发。
        if (event?.data?.error) return
        const sid = sessionIdOf(session)
        if (!sid) return
        void collectSession(sid)
        return
      }
      if (type === 'turn/end') {
        if (!wantTurnEnd) return
        const sid = sessionIdOf(session)
        if (!sid) return
        scheduleTurnEnd(sid)
      }
    })
    if (registration?.ok === true) off = typeof registration.off === 'function' ? registration.off : null
  }

  // ---- 未采报警（T-136 的 2a 独立件）----
  // 只比"宿主流水末次写入"与"库里该会话最后一条"，不解压、不读正文，所以能挂在静止轮询上每轮跑。
  // 门：当日活跃 2 h / 非活跃 24 h；同一会话一小时内只吼一次，防扫描间隔短时刷屏。
  const staleSeen = new Map()
  function checkStale(files) {
    if (disposed || !store) return null
    try {
      const r = staleSessions({ db: store.db, files, scope })
      const now = Date.now()
      for (const w of r.warns) {
        const last = staleSeen.get(w.id) ?? 0
        if (now - last < staleWarnEveryMs) continue
        staleSeen.set(w.id, now)
        // 两种口径分开说：有帧的说"库落后多少"，整份没采的说"这份流水静了多久"——
        // 后者拿 lastTs = 0 去减会得出几十万小时，等于没报警。
        const detail = w.level === 'never'
          ? `整份没采：宿主流水已静 ${(w.gapMs / 3600000).toFixed(1)} h（库内 0 条）`
          : `宿主流水比库新 ${(w.gapMs / 3600000).toFixed(1)} h（库内 ${w.entries} 条）`
        log('warn', `未采告警 ${String(w.id).slice(0, 12)}：${detail} · ${w.level}`)
      }
      for (const id of [...staleSeen.keys()]) {
        if (!r.warns.some((w) => w.id === id)) staleSeen.delete(id)
      }
      return r
    } catch (error) {
      log('warn', `未采检查失败：${String(error?.message ?? error).slice(0, 120)}`)
      return null
    }
  }

  // ---- 触发源 3：静止轮询兜底 ----
  let running = false
  let tick = async () => {}
  if (cfg.onIdleScan) {
    const idleMs = cfg.idleHours * 3600 * 1000

    tick = async () => {
      if (disposed || running || !store) return
      running = true
      try {
        let files
        try {
          // 把 collect.scope 传给枚举：files 才会带归一后的 cwd，供 checkStale 按目录前缀匹配。
          files = await listFiles(paths.dshHome, { allowedCwdPrefixes: scope })
        } catch (error) {
          // 枚举失败（权限 / 目录被占）不再是静默 return：留一条 warn，别让"没新会话"和"读不到"看起来一样。
          log('warn', `静止兜底枚举失败：${String(error?.message ?? error).slice(0, 120)}`)
          return
        }
        const known = knownIds(store.db)
        const knownIsMap = known instanceof Map
        const now = Date.now()
        const idle = files.filter((f) => {
          // Map：按文件字节指纹增量（未采 / size 变化）；Set：旧口径按已归档 id 跳过。
          const changed = knownIsMap
            ? (known.get(f.id) === undefined || known.get(f.id) !== f.size)
            : !known.has(f.id)
          return changed && (now - f.mtimeMs) >= idleMs
        })
        const slice = idle.slice(0, cfg.batchSize)
        for (const f of slice) {
          if (disposed) break
          await collectSession(f.id)
        }
        // 采完再查一遍：这一轮没采动的会话，才是真的"漏在外面"。
        checkStale(files)
      } catch (error) {
        log('warn', `静止兜底扫描失败：${String(error?.message ?? error).slice(0, 120)}`)
      } finally {
        running = false
      }
    }

    timer = setTimer(() => { if (!disposed) track(tick()) }, cfg.scanIntervalMs)
    if (typeof timer.unref === 'function') timer.unref()
  }

  function dispose() {
    disposed = true
    try { off?.() } catch { /* 监听关闭失败不算故障 */ }
    for (const t of pending.values()) {
      try { clearTimeoutFn(t) } catch { /* 定时器已触发 */ }
    }
    pending.clear()
    if (timer) {
      clearTimer(timer)
      timer = null
    }
    // 等已启动的采集/轮询真正落定；不取消已经拿到写锁的工作，避免留下半写入。
    return Promise.allSettled([...active]).then(() => undefined)
  }

  return { dispose, tick, pending, checkStale }
}
