/**
 * approved-fold.js — 阶段 C 的纯出口折叠器。
 *
 * 只接受已确认、仍有效的规则：候选规则由启注入的只读 loader 从治理账本读取，
 * 本模块只核对当前库成员并做纯折叠。不读盘、不写库、不改输入对象：在已裁可见、
 * 已排序的条目序列里，把同一动作命中的条目只留最先出现的那条，并只对本组可见的条目计数，不泄露隐藏条目。
 */

function allEntriesAliveAndEqual(db, rule) {
  try {
    const marks = rule.entryIds.map(() => '?').join(',')
    const rows = db.prepare(
      'SELECT entryId, textHash, textNorm, tombstone, sessionId FROM entries WHERE entryId IN (' + marks + ')'
    ).all(...rule.entryIds)
    if (!Array.isArray(rows) || rows.length !== rule.entryIds.length) return false
    const sessions = new Set()
    let fingerprint = null
    for (const row of rows) {
      if (Number(row.tombstone ?? 0) !== 0) return false
      const sid = typeof row.sessionId === 'string' ? row.sessionId.trim() : ''
      if (!sid) return false
      sessions.add(sid)
      const value = rule.by === 'textHash' ? row.textHash : row.textNorm
      if (typeof value !== 'string' || value === '') return false
      if (fingerprint === null) fingerprint = value
      else if (fingerprint !== value) return false
    }
    return sessions.size >= 2
  } catch {
    return false
  }
}

/** 供本机 CLI 的重复确认核对：单条规则是否仍被当前库的条目满足。 */
export function ruleStillHolds(db, rule) {
  return allEntriesAliveAndEqual(db, rule)
}

/**
 * 运行期入口：从数据根读账本，并逐条核对当前库中成员仍在、未墓碑、
 * 跨至少两个会话、所确认口径的指纹仍相同。任何异常返回空集，不影响检索。
 */
export function loadApprovedFoldRules(db, root, readApprovedFoldRules) {
  if (typeof readApprovedFoldRules !== 'function') return []
  let candidates
  try {
    candidates = readApprovedFoldRules(root)
  } catch {
    return []
  }
  if (!Array.isArray(candidates) || candidates.length === 0) return []
  try {
    return candidates.filter((rule) => allEntriesAliveAndEqual(db, rule))
      .map((rule) => ({ actionId: rule.actionId, by: rule.by, entryIds: rule.entryIds.slice() }))
  } catch {
    return []
  }
}

function ruleMapOf(rules) {
  if (!Array.isArray(rules) || rules.length === 0) return null
  const byEntry = new Map()
  for (const rule of rules) {
    if (!rule || typeof rule.actionId !== 'string' || rule.actionId === '' || !Array.isArray(rule.entryIds) || rule.entryIds.length < 2) return null
    const seenLocal = new Set()
    for (const entryId of rule.entryIds) {
      if (typeof entryId !== 'string' || entryId === '' || seenLocal.has(entryId) || byEntry.has(entryId)) return null
      seenLocal.add(entryId)
      byEntry.set(entryId, rule.actionId)
    }
  }
  return byEntry
}

function baseCount(item) {
  const n = Number(item && item.clusterSize)
  return Number.isFinite(n) && n >= 1 ? Math.floor(n) : 1
}

/**
 * applyApprovedFolds(items, rules) → 新数组；无规则/规则无效时原样返回 items。
 * 仅在合并了 >=2 个当前条目时给保留项挂 approvedFoldId/approvedFoldSize，
 * 并把 clusterSize 设为参与合并条目的原始条数之和。只调整最终命中/列表顺序，
 * 不改变任何条目的分数、可见性或原始数据。
 */
export function applyApprovedFolds(items, rules) {
  if (!Array.isArray(items) || items.length === 0) return items
  const byEntry = ruleMapOf(rules)
  if (!byEntry) return items
  const groups = new Map()
  const result = []
  for (const item of items) {
    const actionId = item && typeof item.entryId === 'string' ? byEntry.get(item.entryId) : undefined
    if (!actionId) { result.push(item); continue }
    const existing = groups.get(actionId)
    if (!existing) {
      const kept = { ...item }
      // 上游不会带这两个字段；若调用方重放旧结果，先清掉再由本次全部可见成员决定。
      delete kept.approvedFoldId
      delete kept.approvedFoldSize
      const group = { kept, count: 1, clusterTotal: baseCount(item), merged: false }
      groups.set(actionId, group)
      result.push(kept)
    } else {
      existing.count += 1
      existing.clusterTotal += baseCount(item)
      existing.merged = true
    }
  }
  for (const [actionId, group] of groups.entries()) {
    if (group.merged) {
      group.kept.approvedFoldId = actionId
      group.kept.approvedFoldSize = group.count
      group.kept.clusterSize = group.clusterTotal
    }
  }
  return result
}

/** 行内显示用；没有经确认折叠的条目返回空串。 */
export function approvedFoldSuffix(item) {
  const n = Number(item && item.clusterSize)
  if (!item || !item.approvedFoldId || !Number.isFinite(n) || n < 2) return ''
  return '已确认折叠同文·共' + n + '条'
}
