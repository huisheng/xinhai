/**
 * derive/entry.js —— 派生段·条目派生纯量预算（词项频次 + 命名实体）。
 *
 * 只花 CPU、不碰库；加工段落库时用它先算好派生量（增量跳过判定与派生写口共用同一份）。
 */

import { termFrequencies } from './terms.js'
import { extractEntities } from './entities.js'

/**
 * 预算一条正文的派生量。
 * @param {string} textNorm 归一后的正文
 * @param {string} speaker 发言人昵称（实体抽取上下文）
 * @param {{entitiesEnabled?:boolean, extraStop?:Set<string>}} [options]
 * @returns {{termList:Array<{term:string, tf:number}>, ents:Array}}
 */
export function entryFacts(textNorm, speaker, { entitiesEnabled = true, extraStop = new Set() } = {}) {
  const termList = termFrequencies(textNorm, extraStop)
  const ents = entitiesEnabled ? extractEntities(textNorm, speaker) : []
  return { termList, ents }
}
