/**
 * cluster.js —— 同簇折叠（O-7；2026-12-27 外部审阅后收紧）
 * clusterId 只说明「同会话、正文指纹完全相同」，不足以证明是同一个说话人。
 * 出口只在来源可确认时自动折：owner 与 model 各按同身份成组；其余身份
 * （尤其群里的 heard、身份缺失 / unknown / auto / plugin / external）一律不自动折，
 * 不拿昵称、缺失 userId 或角色猜人。拿不准就各条都保留。
 * 调用方保证输入已按优劣 / 时间排序；顺序沿用输入。折叠只改结果行，不写库。
 */
export function clusterFoldScope(item) {
  const identity = String(item?.identity ?? '').trim()
  if (identity === 'owner' || identity === 'model') return identity
  return null
}

/**
 * collapseClusters(items, attributionOf?)
 * attributionOf(item) 可取回该结果行的 identity；同簇但来源不同 / 无法确认时
 * 各占一组。组内多于一条时只在代表上记本次实际并入的 clusterSize。
 */
export function collapseClusters(items, attributionOf = (it) => it) {
  const groups = new Map()
  for (let i = 0; i < items.length; i++) {
    const it = items[i]
    const source = typeof attributionOf === 'function' ? attributionOf(it) : it
    const speaker = clusterFoldScope(source)
    const key = it?.clusterId && speaker ? `${it.clusterId}\u0000${speaker}` : `__${it?.entryId ?? i}`
    const g = groups.get(key)
    if (g) g.push(it)
    else groups.set(key, [it])
  }
  const reps = []
  for (const g of groups.values()) {
    if (g.length > 1) g[0].clusterSize = g.length
    reps.push(g[0])
  }
  return reps
}

/** 自动归并的人读计数（不含已经过主人确认的阶段 C 折叠）。 */
export function autoFoldSuffix(item) {
  const n = Number(item?.clusterSize)
  return Number.isFinite(n) && n >= 2 ? `同文共${Math.floor(n)}条` : ''
}
