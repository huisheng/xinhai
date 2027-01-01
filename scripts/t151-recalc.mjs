#!/usr/bin/env node
/**
 * t151-recalc.mjs —— 会话场景 / 渠道一次性重算（旧库修复）。
 *
 * 为什么必须重算：库内存的是剥壳后的原话，群信封抬头 / 说话人行已经丢了；要判「这一条是不是真群信封」
 * 只能回冷存原始流水（cold/<sessionId>/session.v4.jsonl.zstd）重新解析。旧库在「多人说话 → 整屋升 group」
 * 规则下被污染：frames.scene / frames.channel 与 inbound identity/tags 都按整场算错了；旧 T-152 迁移留下的
 * entries.channel NULL 也一并按新解析回填（旧行与重算后的条级来源对齐）。
 *
 * 重算口径（与新采集代码同一套函数，不另写一套）：
 *   - baseScene = 来源定场景（channels 映射 > source.scene > 标题关键词 > 旧桥前缀 > 默认 private）；
 *   - finalScene = baseScene（会话场次只由来源定；群信封再多、说话人再多也不升整场）；
 *   - session.channel = 群场次 qq-group:<主群号>；私聊场次有桥私聊证据 qq-private:<号>；桌面留空；
 *   - frames.scene / frames.channel 按 parsed 帧同步（只改对得上的旧帧，对不上保持原样）；
 *   - inbound identity / tags：真群信封条 → heard + `groupEnvelope: true`；其余 → identityOf(sourceKind, baseScene)
 *                  （书房里主人 plain 仍 owner；真群房里无信封条仍 heard）；identity 由 heard 变 owner 且此前记过
 *           未复核的 `risk:["attribution"]` 时清掉这个已失效的风险标（reviewed 记录保留不动）；
 *   - entries.channel：全部条目（inbound + outbound）按新解析回填（空串写 NULL；坏/缺条保持原样）；
 *     不动正文 / speaker / userId / textHash / 派生词项。
 *
 * 用法：
 *   node scripts/t151-recalc.mjs [--db <frames.db>] [--cold <coldDir>] [--session <id前缀>]... [--apply]
 *                                [--backup-dir <dir>] [--data-dir <dir>] [--fish-root <dir>] [--dsh-home <dir>]
 *
 * 默认 dry-run：只打印 before/after 与将改条数，不写库。--apply 时先 VACUUM INTO 备份
 * `<db目录>/frames.db.bak-scene-<YYYYMMDD-HHmmss>`，备份成功后单事务更新；无变更时不备份。
 */

import { DatabaseSync } from 'node:sqlite'
import { existsSync, readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { resolvePaths } from '../lib/store/config.js'
import { parseSession } from '../lib/store/hinge/process/parse.js'
import { decompressZstdFrames } from '../lib/store/hinge/process/zstd.js'
import { identityOf } from '../lib/store/hinge/process/text.js'
import { loadChannelMaps } from '../lib/store/hinge/intake/channels.js'

const pad2 = (n) => String(n).padStart(2, '0')
export function stampNow(d = new Date()) {
  return `${d.getFullYear()}${pad2(d.getMonth() + 1)}${pad2(d.getDate())}-${pad2(d.getHours())}${pad2(d.getMinutes())}${pad2(d.getSeconds())}`
}

export function parseArgv(argv) {
  const out = { apply: false, sessions: [] }
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]
    switch (a) {
      case '--apply': out.apply = true; break
      case '--db': out.db = argv[++i]; break
      case '--cold': out.cold = argv[++i]; break
      case '--session': out.sessions.push(String(argv[++i] ?? '')); break
      case '--backup-dir': out.backupDir = argv[++i]; break
      case '--data-dir': out.dataDir = argv[++i]; break
      case '--fish-root': out.fishRoot = argv[++i]; break
      case '--dsh-home': out.dshHome = argv[++i]; break
      case '--help':
      case '-h':
        console.log('用法：node scripts/t151-recalc.mjs [--db <frames.db>] [--cold <coldDir>] [--session <id>]... [--apply] [--backup-dir <dir>]')
        process.exit(0)
        break
      default:
        if (a && a.startsWith('--')) { console.error(`未识别参数：${a}`); process.exit(1) }
    }
  }
  return out
}

const countBy = (values) => {
  const m = new Map()
  for (const v of values) m.set(v, (m.get(v) ?? 0) + 1)
  return m
}
const fmtCounts = (m) => [...m.entries()].sort((a, b) => b[1] - a[1]).map(([k, n]) => `${k}×${n}`).join(', ') || '(空)'

/** 读现有 tags（JSON 对象）；坏 JSON / 非对象：valid=false，原样不动。 */
function readTags(raw) {
  if (raw === null || raw === undefined || raw === '') return { obj: {}, valid: true, empty: true }
  try {
    const o = JSON.parse(String(raw))
    if (o && typeof o === 'object' && !Array.isArray(o)) return { obj: o, valid: true, empty: false }
    return { obj: {}, valid: false, empty: false }
  } catch {
    return { obj: {}, valid: false, empty: false }
  }
}

/** 规范化 tags 序列化顺序：writer 的 key 顺序（risk, groupEnvelope）在前，其余保持原顺序。 */
function tagsString(obj) {
  const out = {}
  for (const k of ['risk', 'groupEnvelope']) if (k in obj) out[k] = obj[k]
  for (const k of Object.keys(obj)) if (!(k in out)) out[k] = obj[k]
  return Object.keys(out).length ? JSON.stringify(out) : null
}

/** 计算一个会话的重算计划（只读，不写库）。 */
export function planSession(db, { sessionId, coldDir, channelMap }) {
  const coldFile = join(coldDir, sessionId, 'session.v4.jsonl.zstd')
  const plan = {
    sessionId,
    title: '',
    coldFile,
    coldMissing: false,
    frames: {
      total: 0, before: new Map(), after: new Map(),
      channelBefore: new Map(), channelAfter: new Map(),
      changed: [], unmatched: 0,
    },
    inbound: {
      total: 0, matched: 0, unmatched: 0,
      before: new Map(), after: new Map(),
      changed: [],         // {entryId, from, to, tagsFrom, tagsTo}
      tagAdds: 0, attributionRemoved: 0, tagsSkippedInvalid: 0,
    },
    channels: {
      total: 0, matched: 0, unmatched: 0,
      before: new Map(), after: new Map(),
      changed: [],         // {entryId, from, to, role}
    },
    groupEnvelopeSeen: 0,
    baseScene: '',
    finalScene: '',
  }
  if (!existsSync(coldFile)) { plan.coldMissing = true; return plan }
  const text = decompressZstdFrames(readFileSync(coldFile))
  const parsed = parseSession(text, { id: sessionId }, { channelMap })
  const baseScene = parsed.session.baseScene ?? parsed.session.scene
  const finalScene = parsed.session.scene
  plan.title = parsed.session.title ?? ''
  plan.baseScene = baseScene
  plan.finalScene = finalScene
  plan.groupEnvelopeSeen = parsed.session.groupEnvelopeSeen ?? 0

  // 帧：按 frameId 对 parsed 的 frame.scene / frame.channel；对不上的保持不动并计数。
  const parsedFrame = new Map(parsed.frames.map((f) => [f.frameId, { scene: f.scene, channel: String(f.channel ?? '') || null }]))
  const dbFrames = db.prepare('SELECT frameId, scene, channel FROM frames WHERE sessionId = ?').all(sessionId)
  for (const f of dbFrames) {
    plan.frames.total++
    const from = String(f.scene ?? '')
    const chFrom = f.channel == null ? null : String(f.channel)
    plan.frames.before.set(from, (plan.frames.before.get(from) ?? 0) + 1)
    plan.frames.channelBefore.set(chFrom ?? '(null)', (plan.frames.channelBefore.get(chFrom ?? '(null)') ?? 0) + 1)
    const pf = parsedFrame.get(f.frameId)
    if (!pf) {
      plan.frames.unmatched++
      plan.frames.after.set(from, (plan.frames.after.get(from) ?? 0) + 1)
      plan.frames.channelAfter.set(chFrom ?? '(null)', (plan.frames.channelAfter.get(chFrom ?? '(null)') ?? 0) + 1)
      continue
    }
    const to = pf.scene
    const chTo = pf.channel
    plan.frames.after.set(to, (plan.frames.after.get(to) ?? 0) + 1)
    plan.frames.channelAfter.set(chTo ?? '(null)', (plan.frames.channelAfter.get(chTo ?? '(null)') ?? 0) + 1)
    if (to !== from || chTo !== chFrom) {
      plan.frames.changed.push({ frameId: f.frameId, from, to, channelFrom: chFrom, channelTo: chTo })
    }
  }

  // 条目（全角色）：按 (seq, textHash) 匹配 parsed，用来回填 entries.channel。
  const allBySeq = new Map()
  for (const f of parsed.frames) {
    for (const e of f.entries) {
      if (!allBySeq.has(e.seq)) allBySeq.set(e.seq, [])
      allBySeq.get(e.seq).push(e)
    }
  }
  const matchParsed = (row) => {
    const cands = allBySeq.get(row.seq) ?? []
    return cands.find((c) => String(c.textHash ?? '') === String(row.textHash ?? '')) ?? (cands.length === 1 ? cands[0] : null)
  }
  const dbAllEntries = db.prepare(
    `SELECT entryId, seq, role, identity, sourceKind, channel, textHash, tags FROM entries
      WHERE sessionId = ? ORDER BY seq, rowid`,
  ).all(sessionId)
  for (const row of dbAllEntries) {
    plan.channels.total++
    const from = row.channel == null || row.channel === '' ? '' : String(row.channel)
    plan.channels.before.set(from || '(空)', (plan.channels.before.get(from || '(空)') ?? 0) + 1)
    const p = matchParsed(row)
    if (!p) {
      plan.channels.unmatched++
      plan.channels.after.set(from || '(空)', (plan.channels.after.get(from || '(空)') ?? 0) + 1)
      continue
    }
    plan.channels.matched++
    const to = String(p.channel ?? '')
    plan.channels.after.set(to || '(空)', (plan.channels.after.get(to || '(空)') ?? 0) + 1)
    if (to !== from) plan.channels.changed.push({ entryId: row.entryId, from: from || null, to: to || null, role: row.role })
  }

  // inbound 条目：按 (seq, textHash) 匹配 parsed 的 inbound，算 identity / tags。
  const dbInbound = dbAllEntries.filter((r) => r.role === 'inbound')
  for (const row of dbInbound) {
    plan.inbound.total++
    const from = String(row.identity ?? '')
    plan.inbound.before.set(from, (plan.inbound.before.get(from) ?? 0) + 1)
    const p = matchParsed(row)
    if (!p) {
      plan.inbound.unmatched++
      plan.inbound.after.set(from, (plan.inbound.after.get(from) ?? 0) + 1)
      continue
    }
    plan.inbound.matched++
    const isEnvelope = p.groupEnvelope === true
    const to = isEnvelope ? 'heard' : identityOf({ kind: row.sourceKind || p.sourceKind || 'user' }, baseScene)
    plan.inbound.after.set(to, (plan.inbound.after.get(to) ?? 0) + 1)

    // tags：补 groupEnvelope；清失效的未复核 attribution 风险。
    const { obj, valid, empty } = readTags(row.tags)
    let tagsTo = row.tags
    let tagTouched = false
    if (valid) {
      const before = tagsString(obj)
      if (isEnvelope && obj.groupEnvelope !== true) { obj.groupEnvelope = true; tagTouched = true }
      if (to === 'owner' && Array.isArray(obj.risk) && obj.risk.includes('attribution') && obj.reviewed !== true) {
        obj.risk = obj.risk.filter((r) => r !== 'attribution')
        if (obj.risk.length === 0) delete obj.risk
        tagTouched = true
        plan.inbound.attributionRemoved++
      }
      const after = tagsString(obj)
      if (tagTouched || after !== before) tagsTo = after
      if (isEnvelope && tagsTo !== row.tags && empty) plan.inbound.tagAdds++
    } else if (isEnvelope) {
      plan.inbound.tagsSkippedInvalid++
    }
    if ((to !== from || String(tagsTo ?? '') !== String(row.tags ?? '')) && !(to === from && !tagTouched)) {
      plan.inbound.changed.push({
        entryId: row.entryId,
        from,
        to,
        tagsFrom: row.tags,
        tagsTo,
        envelope: isEnvelope,
      })
    }
  }
  return plan
}

/** 把计划落到库（单事务）。返回 { frames, entries, channels } 更新行数（entries=identity/tags 行，channels=entries.channel 行）。 */
export function applyPlan(db, plans) {
  let frames = 0
  let entries = 0
  let channels = 0
  db.exec('BEGIN IMMEDIATE')
  try {
    const upFrame = db.prepare('UPDATE frames SET scene = ?, channel = ? WHERE frameId = ?')
    const upEntry = db.prepare('UPDATE entries SET identity = ?, tags = ? WHERE entryId = ?')
    const upEntryChannel = db.prepare('UPDATE entries SET channel = ? WHERE entryId = ?')
    for (const plan of plans) {
      for (const f of plan.frames.changed) frames += upFrame.run(f.to, f.channelTo ?? null, f.frameId).changes
      for (const e of plan.inbound.changed) entries += upEntry.run(e.to, e.tagsTo ?? null, e.entryId).changes
      for (const c of plan.channels.changed) channels += upEntryChannel.run(c.to ?? null, c.entryId).changes
    }
    db.exec('COMMIT')
  } catch (error) {
    try { db.exec('ROLLBACK') } catch { /* 回滚失败交上层报错 */ }
    throw error
  }
  return { frames, entries, channels }
}

/**
 * 重算入口（CLI 与测试共用）。
 * @param {{db?:string, cold?:string, sessions?:string[], apply?:boolean, backupDir?:string, channelMap?:Map<string,string>, dataDir?:string, fishRoot?:string, dshHome?:string, log?:(s:string)=>void}} opts
 */
export async function recalc(opts = {}) {
  const log = opts.log ?? ((s) => console.log(s))
  const paths = resolvePaths({ dataDir: opts.dataDir, fishRoot: opts.fishRoot, dshHome: opts.dshHome })
  const dbPath = opts.db ?? paths.db
  const coldDir = opts.cold ?? paths.cold
  const apply = Boolean(opts.apply)
  if (!existsSync(dbPath)) throw new Error(`帧库不存在：${dbPath}`)
  const channelMap = opts.channelMap ?? (await loadChannelMaps({ fishFile: paths.channels, ownFile: paths.channelsXinhai })).map

  const db = new DatabaseSync(dbPath, { readOnly: !apply })
  try {
    const version = Number(db.prepare('PRAGMA user_version').get()?.user_version ?? 0)
    log(`# T-151 重算（${apply ? 'APPLY' : 'dry-run'}）`)
    log(`库：${dbPath}（user_version=v${version}）；冷存：${coldDir}`)

    const allSessions = db.prepare('SELECT DISTINCT sessionId FROM frames ORDER BY sessionId').all().map((r) => String(r.sessionId))
    const filters = (opts.sessions ?? []).filter(Boolean)
    const target = filters.length
      ? allSessions.filter((id) => filters.some((f) => id === f || id.startsWith(f) || id.includes(f)))
      : allSessions
    if (filters.length) log(`会话过滤：${filters.join(', ')} → 命中 ${target.length} 个`)
    if (target.length === 0) { log('没有可重算的会话'); return { plans: [], frames: 0, entries: 0, channels: 0, changed: 0 } }

    const plans = []
    for (const sessionId of target) {
      const plan = planSession(db, { sessionId, coldDir, channelMap })
      plans.push(plan)
      if (plan.coldMissing) { log(`[缺 cold] ${sessionId} —— 跳过（无法判信封，保持原样）`); continue }
      const fChanged = plan.frames.changed.length
      const iChanged = plan.inbound.changed.length
      const cChanged = plan.channels.changed.length
      const summary = [
        `帧 ${plan.frames.total}：${fmtCounts(plan.frames.before)} → ${fmtCounts(plan.frames.after)}；帧渠道 ${fmtCounts(plan.frames.channelBefore)} → ${fmtCounts(plan.frames.channelAfter)}`,
        `inbound ${plan.inbound.total}（匹配 ${plan.inbound.matched}/未匹配 ${plan.inbound.unmatched}）：${fmtCounts(plan.inbound.before)} → ${fmtCounts(plan.inbound.after)}`,
        `条目渠道 ${plan.channels.total}（匹配 ${plan.channels.matched}/未匹配 ${plan.channels.unmatched}）：${fmtCounts(plan.channels.before)} → ${fmtCounts(plan.channels.after)}`,
        `改帧 ${fChanged}，改身份/tag ${iChanged}（tag 补 groupEnvelope ${plan.inbound.changed.filter((e) => e.envelope).length}；清失效 attribution ${plan.inbound.attributionRemoved}；坏 tags 未动 ${plan.inbound.tagsSkippedInvalid}），改条渠道 ${cChanged}`,
      ].join('；')
      log(`[会话场景 base=${plan.baseScene} → final=${plan.finalScene}] ${sessionId}（信封 ${plan.groupEnvelopeSeen} 条）`)
      log(`  ${summary}`)
      if (plan.frames.unmatched) log(`  ！parsed 对不上的帧 ${plan.frames.unmatched} 个（保持原样）`)
      if (plan.channels.unmatched) log(`  ！parsed 匹配不上的条目 ${plan.channels.unmatched} 条（渠道保持原样）`)
      if (plan.inbound.unmatched) log(`  ！parsed 匹配不上的 inbound ${plan.inbound.unmatched} 条（身份/tag 保持原样）`)
    }

    const totalFrames = plans.reduce((s, p) => s + p.frames.changed.length, 0)
    const totalEntries = plans.reduce((s, p) => s + p.inbound.changed.length, 0)
    const totalChannels = plans.reduce((s, p) => s + p.channels.changed.length, 0)
    const totalUnmatched = plans.reduce((s, p) => s + p.inbound.unmatched + p.frames.unmatched + p.channels.unmatched, 0)
    const totalMissing = plans.filter((p) => p.coldMissing).length
    log(`\n合计：会话 ${plans.length}（缺 cold ${totalMissing}）；待改帧 ${totalFrames}、待改身份/tag ${totalEntries}、待改条渠道 ${totalChannels}；对不上 ${totalUnmatched}`)

    if (!apply) {
      log('dry-run 结束（未写库）。确认无误后加 --apply 生效；--apply 会先备份 frames.db.bak-scene-<时间戳>。')
      return { plans, frames: 0, entries: 0, channels: 0, changed: totalFrames + totalEntries + totalChannels, dryRun: true }
    }
    if (totalFrames + totalEntries + totalChannels === 0) {
      log('无变更：不备份、不写库。')
      return { plans, frames: 0, entries: 0, channels: 0, changed: 0 }
    }
    // 先备份（VACUUM INTO 走同一连接，包含 WAL 已提交页；备份成功才动库）。
    const backupDir = opts.backupDir ?? dirname(dbPath)
    const base = join(backupDir, `frames.db.bak-scene-${stampNow()}`)
    let backupPath = base
    for (let i = 1; existsSync(backupPath); i++) backupPath = `${base}-${i}`
    db.prepare('VACUUM INTO ?').run(backupPath)
    log(`备份完成：${backupPath}`)
    const res = applyPlan(db, plans)
    log(`已应用：frames 改 ${res.frames} 行，entries 身份/tag 改 ${res.entries} 行，entries 渠道改 ${res.channels} 行。`)
    return { plans, frames: res.frames, entries: res.entries, channels: res.channels, changed: res.frames + res.entries + res.channels, backupPath }
  } finally {
    db.close()
  }
}

async function main() {
  const args = parseArgv(process.argv.slice(2))
  try {
    await recalc({
      db: args.db,
      cold: args.cold,
      sessions: args.sessions,
      apply: args.apply,
      backupDir: args.backupDir,
      dataDir: args.dataDir,
      fishRoot: args.fishRoot,
      dshHome: args.dshHome,
    })
  } catch (error) {
    console.error(`重算失败：${String(error?.message ?? error).slice(0, 300)}`)
    process.exit(1)
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main()
}
