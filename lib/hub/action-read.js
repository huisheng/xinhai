/**
 * action-read.js —— read（含 read --block 回放）动作，由 actions.js 按动作面拆出。
 *
 * 规则、输出、预算扣费与访问门均未改：只读；可见性判据统一由 access-gate / audience 提供。
 * 本模块不写库，日常回看永不回捞冷存思考原文；actions.js 保留分发与被截断提示的共享常量。
 */
import { clip, sanitize } from './scan/excerpt.js'
import { blockMeta, blockMetaCandidates, blockEntryRows, blockReplayLine } from './scan/blocknote.js'
import { getStorePort } from './store-port.js'
import { SIDE } from './audience.js'
import { attachReadRank, usageScopeKeyFor } from './usage.js'
import { committedOnly, GUEST_GROUP_EVIDENCE_SQL, visibilityGate, audienceOfArgs, diagnosticWriter, gateBlock, resolveSessionId } from './access-gate.js'
import { scopeClause } from './action-params.js'
import { TRUNCATED_HINT, toolTraceLine } from './evidence-format.js'

/** model 旧回复时效标注：当时的回复不代表仍成立，结论以当前为准；只挂 model 身份，不断定已改口。 */
const MODEL_STAMP = '（当时的回复，不代表仍成立；结论以当前为准。）'

/**
 * read --block：按块回放（T-126）。
 *
 * 边界（写死在这里，别再放开）：
 * - 只读**心海已入库的条目**，不读 trillion、不复制块原文；块里没入库的部分回放不出来，如实说「块内已入库 N 条」。
 * - 受众门照旧：逐条过 `entryVisible`，外人侧看不到的条目要么不出现、要么整块当不存在（不泄露条数）。
 * - 块不当召回通道：这里不参与打分、不产生候选池，只是「这段出自哪一块」的展开。
 */
function readBlock(db, args, budget, cfg, audience) {
  const blockArg = String(args.block ?? '').trim()
  const guest = audience?.side === SIDE.GUEST
  const isVisible = visibilityGate(db, audience)
  let meta
  if (guest) {
    // S4-1：外人侧只在「含可见条目」的块里解析块号。看不到的块等同不存在；
    // 0 个可见→统一中性句；>1 个→不报个数。可见性一律走统一 guestVisible。
    // 存在性检查不套回放 200 条上限（limit -1），免得最晚的可见条目漏判成不可见。
    const visibleBlocks = blockMetaCandidates(db, blockArg).filter((blockId) =>
      blockEntryRows(db, blockId, { limit: -1 }).some((row) => isVisible(row)),
    )
    if (visibleBlocks.length === 0) {
      return { ok: false, note: '这块不在心海里（或已撤回）。', text: '', hits: 0, total: 0 }
    }
    if (visibleBlocks.length > 1) {
      return { ok: false, note: '块号不够具体，请给更长的编号。', text: '', hits: 0, total: 0 }
    }
    meta = blockMeta(db, visibleBlocks[0])
    if (!meta) return { ok: false, note: '这块不在心海里（或已撤回）。', text: '', hits: 0, total: 0 }
  } else {
    meta = blockMeta(db, blockArg)
    if (!meta) {
      return { ok: false, note: `没有这个块（${blockArg}）：块号不唯一、或者映射还没建（scripts/block-note-build.mjs）。`, text: '', hits: 0, total: 0 }
    }
    if (meta.ambiguous) {
      return { ok: false, note: `块号 ${blockArg} 匹配到 ${meta.ambiguous} 个块，请给更长的编号。`, text: '', hits: 0, total: 0 }
    }
  }
  const readClipChars = Number(cfg?.budget?.readClip) || 160
  const rows = blockEntryRows(db, meta.blockId, { limit: 200 })
  const visibleRows = rows.filter((r) => isVisible(r))
  if (guest && visibleRows.length === 0) {
    // 外人侧不透露块内有多少条、有多少条被挡。
    return { ok: false, note: '这块不在心海里（或已撤回）。', text: '', hits: 0, total: 0 }
  }
  const remaining = budget.remaining('read')
  // P0-2：块头对外人不报条数（可见 15 条、表里 32 条，报 32 就等于报"这里还藏了 17 条"）。
  // F-04：块主题是整块摘要，可能涉未授权条目；guest 不展示 topic。
  const topicLabel = guest ? '' : (meta.topic ? `「${meta.topic.slice(0, 40)}」` : '')
  const head = guest
    ? `块 ${meta.blockId}${topicLabel}${meta.date ? ` · ${meta.date}` : ''}`
    : `块 ${meta.blockId}${topicLabel}${meta.date ? ` · ${meta.date}` : ''} · 块内已入库 ${rows.length} 条（映射 ${meta.entries} 条）`
  const lines = [head]
  let spent = head.length
  let truncated = false
  for (const r of visibleRows) {
    const line = blockReplayLine(r, readClipChars)
    if (spent + line.length > remaining) { truncated = true; break }
    lines.push(line)
    spent += line.length
    budget.charge('read', line)
  }
  const hidden = rows.length - visibleRows.length
  const tail = [
    guest && hidden > 0 ? '' : hidden > 0 ? `（其中 ${hidden} 条当前身份看不到）` : '',
    truncated ? '（已按预算截断：换更短的块或分两次看）' : '',
    '（块内只含心海已入库的条目；没入库的不在这一屏。）',
  ].filter(Boolean).join('')
  return { ok: true, text: `${lines.join('\n')}${tail ? `\n${tail}` : ''}`, hits: visibleRows.length, total: guest ? visibleRows.length : rows.length }
}

/**
 * read：取指定条目原文。
 * - around=0（默认）只出本条；around=1 带上一轮；around=-1 带下一轮；around=2 前后两轮都带。
 * - 每轮先给 readPerTurn 条，超出标「还有 N 条」，可用 entry 二次展开。
 * - entry 用返回里的整串 id；只给数字 seq 时可配 session 回退。
 * - block 给了就按块回放（T-126），不需要 entry。
 */
function read(db, args, budget, cfg = {}) {
  const f = cfg?.features ?? getStorePort().config.ALL_FEATURES_ON
  const entryArg = String(args.entry ?? '').trim()
  const block = gateBlock(args)
  if (block) return { ok: false, note: block, text: '' }
  const audience = audienceOfArgs(args)
  const diagOwner = diagnosticWriter(audience)
  const isVisible = visibilityGate(db, audience)
  if (String(args.block ?? '').trim()) return readBlock(db, args, budget, cfg, audience)
  if (!entryArg) return { ok: false, note: 'read 需要 entry（或 block 回放）。', text: '' }

  // 工作区墙：与 list/find 同口径，当前目录 + 白名单前缀；跨区（allWorkspaces）才放开。
  const readScope = scopeClause(args)
  const cwdWhere = readScope.clause ? ` AND ${readScope.clause}` : ''
  const cwdParam = [...readScope.params]
  // 外人侧群体裁（T-35）：按目标条目的群证据给，私聊旧稿对群不可见（等同不存在）。
  const sceneWhere = audience?.side === SIDE.GUEST ? ` AND ${GUEST_GROUP_EVIDENCE_SQL}` : ''
  const selectTarget = `SELECT e.*, CASE WHEN json_valid(e.tags) THEN json_extract(e.tags, '$.groupEnvelope') END AS groupEnvelope,
         f.title, f.scene, f.cwd, f.seq AS turnSeq, f.toolRefs AS frameToolRefs
         FROM entries e JOIN frames f ON f.frameId = e.frameId
        WHERE e.tombstone = 0 AND ${committedOnly}${cwdWhere}${sceneWhere}`
  // 回退查询（显式 session + 数字 seq）：主人侧定向到该会话，放开工作区等值墙，未归类条目也能回读；外人侧仍受 cwd / scene 墙约束。
  const relaxCwd = audience?.side !== SIDE.GUEST
  const fbSelect = relaxCwd ? selectTarget.replace(cwdWhere, '') : selectTarget
  const fbParam = relaxCwd ? [] : cwdParam
  let target = db.prepare(`${selectTarget} AND e.entryId = ?`).get(...cwdParam, entryArg)
  if (!target && /^\d+$/.test(entryArg) && args.session) {
    const sid = resolveSessionId(db, args.session, [], { audience, isVisible })
    if (!sid) return { ok: false, note: '会话号对不上（或有多份同前缀），用 sessions 列出的短号 / 全串再试。', text: '' }
    target = db.prepare(`${fbSelect} AND e.sessionId = ? AND e.seq = ?`).get(...fbParam, sid, Number(entryArg))
  }
  // 受众门：不可见条目等同于不存在，不泄露存在性；未归类（cwd 空）只拦外人侧，主人侧显式会话可回读。
  if (!target || !isVisible(target) || (audience?.side === SIDE.GUEST && !target.cwd)) {
    return { ok: false, note: '这条不在心海里（或已撤回）。', text: '' }
  }
  if (diagOwner && f.usageLogEnabled) attachReadRank(db, target.entryId, usageScopeKeyFor(audience))

  // 同会话帧按 turn 排序，取物理相邻帧（turn 缺号也能找上一 / 下一真实轮次）
  const frames = db
    .prepare(`SELECT frameId, seq, toolRefs FROM frames f WHERE f.sessionId = ? AND ${committedOnly} ORDER BY f.seq ASC`)
    .all(target.sessionId)
  const fidx = frames.findIndex((f) => f.frameId === target.frameId)
  let prevFrame = fidx > 0 ? frames[fidx - 1] : null
  let nextFrame = fidx >= 0 && fidx < frames.length - 1 ? frames[fidx + 1] : null

  // 相邻轮条目一次取回：上一轮 / 本轮 / 下一轮三帧合并一条 IN 查询，避免逐帧各查一次。
  const relatedFrameIds = [
    ...new Set([prevFrame?.frameId, target.frameId, nextFrame?.frameId].filter(Boolean)),
  ]
  const entriesByFrame = new Map()
  if (relatedFrameIds.length > 0) {
    const rows = db
      .prepare(
        `SELECT e.entryId, e.seq, e.role, e.identity, e.text, e.date, e.ts, e.frameId, e.sessionId,
                e.userId, e.mentionedUserIds, e.tombstone,
                CASE WHEN json_valid(e.tags) THEN json_extract(e.tags, '$.groupEnvelope') END AS groupEnvelope, f.scene
           FROM entries e JOIN frames f ON f.frameId = e.frameId
          WHERE e.frameId IN (${relatedFrameIds.map(() => '?').join(',')})
            AND e.tombstone = 0 AND e.textNorm != '' AND ${committedOnly}
          ORDER BY e.seq ASC`,
      )
      .all(...relatedFrameIds)
    for (const r of rows) {
      const list = entriesByFrame.get(r.frameId) ?? []
      list.push(r)
      entriesByFrame.set(r.frameId, list)
    }
  }
  const entriesOf = (frameId) => entriesByFrame.get(frameId) ?? []
  const visibleInFrame = (frameId) => entriesOf(frameId).filter(isVisible)
  // R-16：物理相邻帧若在当前受众下全不可见，就不把它当作可回看的上一轮 / 下一轮，
  // 免得标签或「再调 around」提示暗示隐藏轮次的存在。
  if (prevFrame && visibleInFrame(prevFrame.frameId).length === 0) prevFrame = null
  if (nextFrame && visibleInFrame(nextFrame.frameId).length === 0) nextFrame = null

  const b = cfg?.budget ?? {}
  const aroundMin = b.aroundMin ?? getStorePort().config.DEFAULTS.budget.aroundMin
  const aroundMax = b.aroundMax ?? getStorePort().config.DEFAULTS.budget.aroundMax
  const around = Math.max(aroundMin, Math.min(aroundMax, Math.trunc(Number(args.around) || 0)))
  const readClip = Number(cfg?.budget?.readClip) || 160
  const perTurn = Math.max(1, Math.trunc(Number(cfg?.budget?.readPerTurn) || 2))

  const blockOf = (label, frameId, targetId, toolRefs) => {
    const entries = visibleInFrame(frameId)
    const shown = entries.slice(0, perTurn)
    return { label, entries: shown, rest: entries.length - shown.length, targetId, toolRefs }
  }

  const blocks = []
  if (around === 1) {
    if (prevFrame) blocks.push(blockOf('【上一轮】', prevFrame.frameId, null, prevFrame.toolRefs))
    blocks.push(blockOf('【本轮】', target.frameId, target.entryId, target.frameToolRefs))
  } else if (around === -1) {
    blocks.push(blockOf('【本轮】', target.frameId, target.entryId, target.frameToolRefs))
    if (nextFrame) blocks.push(blockOf('【下一轮】', nextFrame.frameId, null, nextFrame.toolRefs))
  } else if (around === 2) {
    if (prevFrame) blocks.push(blockOf('【上一轮】', prevFrame.frameId, null, prevFrame.toolRefs))
    blocks.push(blockOf('【本轮】', target.frameId, target.entryId, target.frameToolRefs))
    if (nextFrame) blocks.push(blockOf('【下一轮】', nextFrame.frameId, null, nextFrame.toolRefs))
  } else {
    blocks.push({ label: '', entries: [target], rest: 0, targetId: target.entryId, toolRefs: target.frameToolRefs })
  }

  const remaining = budget.remaining('read')
  const lines = []
  let spent = 0
  let hits = 0
  let truncated = false
  const pushLine = (p, mark, stampGuard) => {
    const id = p.identity ?? p.role ?? '?'
    // model 旧回复挂时效注：只提示「当时 / 不代表仍成立 / 以当前为准」，不判已改口；走 markersEnabled，混 read 正文池。
    // 同一段（block）内只挂第一条 model，后续 model 行不重复拼注，避免同屏多条同句注占正文池。
    const wantStamp = f.markersEnabled && id === 'model'
    const stamp = wantStamp && !stampGuard?.stamped ? MODEL_STAMP : ''
    const line = `${mark} ${p.date} [${id}] ${clip(p.text, readClip)}${stamp} (${p.entryId})`
    if (spent + line.length > remaining) return false
    if (wantStamp && stamp) stampGuard.stamped = true
    lines.push(line)
    spent += line.length
    budget.charge('read', line)
    hits++
    return true
  }

  for (const block of blocks) {
    if (block.label) {
      if (spent + block.label.length > remaining) { truncated = true; break }
      lines.push(block.label)
      spent += block.label.length
      budget.charge('read', block.label)
    }
    const stampGuard = { stamped: false }
    for (const p of block.entries) {
      const mark = p.entryId === block.targetId ? '▶' : ' '
      if (!pushLine(p, mark, stampGuard)) { truncated = true; break }
    }
    if (block.rest > 0) {
      const restLine = `（本轮还有 ${block.rest} 条）`
      if (spent + restLine.length <= remaining) {
        lines.push(restLine)
        spent += restLine.length
        budget.charge('read', restLine)
      }
    }
    // 工具痕迹是主人侧账本（用了什么工具、结果多少字），外人侧一律不出这一行。
    if (f.toolTraceLineEnabled && audience?.side !== SIDE.GUEST) {
      const tline = toolTraceLine(block.toolRefs)
      if (tline && spent + tline.length <= remaining) {
        lines.push(tline)
        spent += tline.length
        budget.charge('read', tline)
      }
    }
  }

  // 第三轮政策：日常回看不再从冷存回捞思考原文；冷存原件只供明确授权的审计/恢复流程使用。
    // 普通 read 即使带 thinking:true 也只返回字数提示，永不回捞冷存思考原文。
  const thinkingLines = []
  if (target.hasThinking && audience?.side !== SIDE.GUEST) {
    thinkingLines.push(`思考块：${target.thinkingChars} 字；日常回看不再展示冷存思考原文。`)
  }

  // 回指引：默认只出本条时，若库里还有相邻轮，提示方向化展开参数
  const hint = around === 0 && (prevFrame || nextFrame)
    ? '如需上下文，再调 read 带 around。'
    : ''

  // F-04：会话级 title 可能从不可见内容派生；guest 的条头只留本条的日期。
  const head = audience?.side === SIDE.GUEST
    ? `${target.date}`
    : `${target.date} · ${sanitize(target.title ?? target.scene ?? '')}`
  const body = [...lines, ...thinkingLines].join('\n')
  const tail = [
    hint,
    truncated ? TRUNCATED_HINT : '',
  ].filter(Boolean).join('\n')
  const text = tail ? `${head}\n${body}\n${tail}` : `${head}\n${body}`
  return { ok: true, text, hits, total: hits }
}

export { read }
