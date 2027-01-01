/**
 * query.js —— 查询侧归一与扩展（O-3 / A1 / A5 / A7；A6 人称翻转已于 2026-12-20 停用）。
 *
 * 入库归一在 writer；这里是查询侧归一：大小写、全半角、标点控制字折叠，
 * 再切词、拆出消权人称词、挂同义 / 语境 / 别名扩展；人称翻转（T-149）另走独立打分槽 flipExpansions，不进 expansions。纯函数，不碰库。
 */

import { isStopSingle, splitTerms, trigrams } from '../store-port.js'
import { GENERIC_TERMS, isPureSmallTalk, isGenericTaskCommand } from './generic-terms.js'
import { isPronoun, expandSynonyms, expandContext, expandAliases, ambiguousAliasTerms, flipPronouns } from './pairs.js'

// 向后兼容：trigrams 实现落在 ingest/normalize，查询层再导出供既有引用取用。
export { trigrams } from '../store-port.js'

const CJK_CHAR = /[㐀-鿿豈-﫿]/u

/** 双字 CJK 词覆盖到的字符并集：相邻双字里的每个字，视为已被该双字证明。 */
function coveredChars(terms) {
  const set = new Set()
  for (const t of terms) {
    if (t.length === 2 && CJK_CHAR.test(t[0]) && CJK_CHAR.test(t[1])) {
      set.add(t[0])
      set.add(t[1])
    }
  }
  return set
}

/** 全角 ASCII 转半角，小写化，标点 / 控制字压成空格。 */
export function normalizeQuery(raw) {
  let t = String(raw ?? '').toLowerCase()
  t = t.replace(/[！-～]/g, (ch) => String.fromCharCode(ch.charCodeAt(0) - 0xfee0))
  t = t.replace(/[^\p{L}\p{N}]+/gu, ' ')
  return t.trim()
}

/**
 * 抽连续 CJK 段（≥3 字），供整段子串命中分量。
 * 拉丁 / 数字整词已由 BM25 整词覆盖，这里不重复收；段内不停用字——字面连续才中得了，
 * 带虚词只会更严，拆开反而可能拼出假连续。段天然不含标点 / 空格，匹配时不会跨句。
 */
function extractPhrases(norm) {
  const seen = new Set()
  const out = []
  for (const frag of String(norm ?? '').split(/\s+/)) {
    for (const seg of frag.match(/[㐀-鿿豈-﫿]+/g) ?? []) {
      if (seg.length >= 3 && !seen.has(seg)) {
        seen.add(seg)
        out.push(seg)
      }
    }
  }
  return out
}

/**
 * 准备查询：归一 → 切词 → 消权人称 → 同义 / 语境 / 别名扩展；T-149 人称翻转另走独立打分槽 flipExpansions。
 * @param {string} raw
 * @param {{stopSingle?:string[], synonyms?:string[][], aliases?:string[][]}} [custom] 本机追加词表
 * @param {{dropCoveredSingle?:boolean}} [opts] dropCoveredSingle：剔被双字覆盖的冗余单字
 * @returns {{norm:string, smallTalk:boolean, genericTask:boolean, contentTerms:string[], pronouns:string[], expansions:{term:string,weight:number}[], flipExpansions:{term:string,weight:number,kind:'flip'}[], allTerms:string[], entityTerms:string[], phrases:string[], trigramSet?:Set<string>, aliasAmbiguous:string[]}}
 */
export function prepareQuery(raw, custom = {}, opts = {}) {
  const norm = normalizeQuery(raw)
  // T-174：整句纯寒暄 / 通用即时任务（口令）标记，由 score.js 在泛词停用开关开时并入 noScoreTerms，全部赋分分量归零。
  const smallTalk = isPureSmallTalk(norm)
  const genericTask = isGenericTaskCommand(norm)
  const extraStop = new Set(custom.stopSingle ?? [])
  const allTerms = splitTerms(norm, extraStop)
  const isStopped = (t) => isStopSingle(t) || extraStop.has(t)
  const baseTerms = allTerms.filter((t) => !isPronoun(t) && !isStopped(t))
  const pronouns = allTerms.filter((t) => isPronoun(t))
  // 扩展派生用去重前实词集；被覆盖单字本就弱，不另为它扩同义词。
  const aliasExpansions = expandAliases(baseTerms, custom.aliases)
  // T-81：一对多的别名词被静默跳过，出口要能看见（不互通）。
  const aliasAmbiguous = ambiguousAliasTerms(baseTerms, custom.aliases)
  // A6 人称翻转已于 2026-12-20 停用；T-149（2026-12-27）回补为独立打分槽，不并入 expansions。
  const expansions = [
    ...expandSynonyms(baseTerms, custom.synonyms),
    ...expandContext(baseTerms),
    ...aliasExpansions,
  ]
  // 开关开：被查询内双字相邻覆盖的非停用单字不再单独进召回/打分；独立单字保留。
  const covered = opts.dropCoveredSingle ? coveredChars(baseTerms) : null
  // T-168：字符级三元组也按「剔掉泛词后的句子」算，否则「那个」这类词会从字形相似度上偷偷托分。
  const scoreNorm = norm.split(/\s+/).filter((t) => t !== '' && !GENERIC_TERMS.has(t)).join(' ')
  const contentTerms = covered
    ? baseTerms.filter((t) => t.length > 1 || !covered.has(t))
    : baseTerms
  // T-149：flip 只补打分、不增候选。单独字段，不进 expansions（fast.js 的 recallTerms 只认
  // expansions 里 synonym/alias/context）；score.js 才把它并进 weightedTerms。与已有扩展 / 实词
  // 重名的翻称不再重复计一次（tagScore 按条计分子，重名会多算）。
  const flipOwned = new Set([...contentTerms, ...expansions.map((e) => e.term)])
  const flipExpansions = flipPronouns(pronouns).filter((e) => !flipOwned.has(e.term))
  // 实体命中只拿双字及以上词当匹配键，避免单字误贴到昵称 / 作品名上；别名扩展一并纳入匹配。
  const entityTerms = [...new Set([...contentTerms, ...aliasExpansions.map((e) => e.term)])]
    .filter((t) => t.length >= 2)
  const phrases = extractPhrases(norm)
  // 查询侧三元组集合一次备好，打分循环里复用，不再每条候选重算查询三元组。
  const trigramSet = trigrams(norm)
  return { norm, smallTalk, genericTask, scoreNorm, scoreTrigramSet: trigrams(scoreNorm || norm), contentTerms, pronouns, expansions, flipExpansions, allTerms, entityTerms, phrases, trigramSet, aliasAmbiguous }
}
