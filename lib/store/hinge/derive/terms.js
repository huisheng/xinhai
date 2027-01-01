/**
 * terms.js —— 切词与词频派生（A2 trigram 覆盖的字 + 双字基础；O-2 高频词入库）。
 *
 * CJK：实词单字 + 相邻双字滑窗；拉丁 / 数字串整词保留。高频功能字 / 虚字（停用单字）
 * 入库侧不进倒排，双字与实词单字保留；人称消权在检索侧处理。
 */

import { isStopSingle } from './stopwords.js'

/** 单字是否停用：内置表 ∪ 本机追加集。非单字一律 false。 */
function stoppedSingle(term, extraStop) {
  return term.length === 1 && (isStopSingle(term) || extraStop?.has(term))
}

/** 切词，返回含重复的 token 序列（供词频统计）。 */
export function splitTerms(text, extraStop) {
  const t = String(text ?? '').toLowerCase()
  const tokens = []

  const latin = t.match(/[a-z0-9][a-z0-9_.\-+#]*/g) ?? []
  tokens.push(...latin)

  const cjk = t.match(/[㐀-鿿豈-﫿]+/g) ?? []
  for (const seg of cjk) {
    for (let i = 0; i < seg.length; i++) {
      if (!stoppedSingle(seg[i], extraStop)) tokens.push(seg[i])
      if (i + 1 < seg.length) tokens.push(seg.slice(i, i + 2))
    }
  }
  return tokens.filter(Boolean)
}

/**
 * 命中词项及位置（position）：按与入库相同的切词口径逐 token 比对，返回
 * [{ term, field: 'text', pos }]。pos 为 0 基下标：拉丁整词记词首，CJK 单字记该字、
 * 双字记首字。顺序按 pos 升序（同位时双字先于单字）。供主干 rows.hitTerms 两路共用。
 */
export function termHits(text, terms, extraStop) {
  const t = String(text ?? '').toLowerCase()
  const wanted = terms instanceof Set ? terms : new Set(terms ?? [])
  if (wanted.size === 0) return []
  const out = []

  for (const m of t.matchAll(/[a-z0-9][a-z0-9_.\-+#]*/g)) {
    const term = m[0]
    if (wanted.has(term)) out.push({ term, field: 'text', pos: m.index })
  }
  for (const m of t.matchAll(/[㐀-鿿豈-﫿]+/g)) {
    const seg = m[0]
    const base = m.index
    for (let i = 0; i < seg.length; i++) {
      const ch = seg[i]
      if (!stoppedSingle(ch, extraStop) && wanted.has(ch)) out.push({ term: ch, field: 'text', pos: base + i })
      if (i + 1 < seg.length) {
        const bi = seg.slice(i, i + 2)
        if (wanted.has(bi)) out.push({ term: bi, field: 'text', pos: base + i })
      }
    }
  }
  out.sort((a, b) => a.pos - b.pos || b.term.length - a.term.length || (a.term < b.term ? -1 : a.term > b.term ? 1 : 0))
  return out
}

/** 词频统计，返回按频次降序的 [{ term, tf }]。 */
export function termFrequencies(text, extraStop) {
  const map = new Map()
  for (const term of splitTerms(text, extraStop)) {
    map.set(term, (map.get(term) ?? 0) + 1)
  }
  return [...map.entries()]
    .map(([term, tf]) => ({ term, tf }))
    .sort((a, b) => b.tf - a.tf)
}

/** 取前 n 个高频词，供 O-2 入库派生量。 */
export function topTerms(text, n = 6) {
  return termFrequencies(text).slice(0, n).map((x) => x.term)
}
