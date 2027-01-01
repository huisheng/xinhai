/**
 * derive/writer.js —— 派生段写口：词项 / 三字组 / 实体 / 侧车（sidecar）与旧派生清理。
 *
 * 边界（§七 / §六）：倒排与派生表的写语句只在本文件；加工段（process）经 hinge/index.js
 * 拿 createWriter(db) 的写套件落派生，不自己拼派生 SQL。本文件不碰 frames / entries 正文。
 */

import { trigrams } from './normalize.js'

/**
 * 给一个帧库连接建派生写套件（同连接复用预编译语句；在调用方事务内执行）。
 * @param {import('node:sqlite').DatabaseSync} db
 */
export function createWriter(db) {
  const stmts = {
    termPurge: db.prepare('DELETE FROM terms WHERE entry = ?'),
    entityPurge: db.prepare('DELETE FROM entities WHERE entryId = ?'),
    sidecarPurge: db.prepare('DELETE FROM sidecar WHERE entryId = ?'),
    trigramPurge: db.prepare('DELETE FROM trigrams WHERE entry = ?'),
    termInsert: db.prepare('INSERT OR IGNORE INTO terms (term, entry, tf) VALUES (?,?,?)'),
    trigramInsert: db.prepare('INSERT OR IGNORE INTO trigrams (term, entry) VALUES (?,?)'),
    entityInsert: db.prepare(
      'INSERT OR IGNORE INTO entities (name, normalized, kind, entryId, frameId) VALUES (?,?,?,?,?)',
    ),
    sidecarInsert: db.prepare(
      'INSERT OR REPLACE INTO sidecar (entryId, frameId, type, verdict, refs, topic, updatedAt) VALUES (?,?,?,?,?,?,?)',
    ),
  }

  return {
    /**
     * 清条目旧索引（terms / trigrams 按行号 entries.rowid，entities 按 entryId）：只动 index.db。
     * 阶段 5 写序：原文先落 frames.db 提交，索引后落 index.db；索引清理/重写走派生段（同进程）。
     */
    purgeIndex(entryId, rowId) {
      if (Number.isInteger(rowId)) {
        stmts.termPurge.run(rowId)
        stmts.trigramPurge.run(rowId)
      }
      stmts.entityPurge.run(entryId)
    },

    /** 清条目旧侧车（sidecar 随原文落 frames.db，属随行事实）。 */
    purgeSidecar(entryId) {
      stmts.sidecarPurge.run(entryId)
    },

    /**
     * 清条目全部旧派生：terms / trigrams 按行号（entries.rowid），entities / sidecar 按 entryId。
     * 旧词项残留 / 正文被编辑重入时先清再写，口径只有这一处。旧调用兼容（同事务单库写时用）。
     */
    purge(entryId, rowId) {
      if (Number.isInteger(rowId)) {
        stmts.termPurge.run(rowId)
        stmts.trigramPurge.run(rowId)
      }
      stmts.entityPurge.run(entryId)
      stmts.sidecarPurge.run(entryId)
    },

    /**
     * 写一条正文的派生：词项（带词频）、三字组、实体（开关开时）。
     * @returns {{terms:number, entities:number}} 新增计数（INSERT OR IGNORE 的 changes 和）
     */
    writeEntry(entryId, rowId, frameId, { textNorm = '', termList = [], ents = [], entitiesEnabled = true } = {}) {
      let terms = 0
      for (const { term, tf } of termList) {
        terms += stmts.termInsert.run(term, rowId, tf).changes
      }
      // 三元组入库预存：与查询现算同一份 textNorm，查时读现成集合，不再每条候选翻正文。
      for (const tri of trigrams(textNorm)) {
        stmts.trigramInsert.run(tri, rowId)
      }
      let entityCount = 0
      if (entitiesEnabled) {
        for (const ent of ents) {
          const res = stmts.entityInsert.run(ent.name, ent.normalized, ent.kind, entryId, frameId)
          entityCount += res.changes
        }
      }
      return { terms, entities: entityCount }
    },

    /** B3 侧车：判断状态独立成行；首版 verdict=active 占位（refs 未接本体判断前保持 null）。 */
    writeSidecar(entryId, frameId, now = Date.now()) {
      stmts.sidecarInsert.run(entryId, frameId, 'entry', 'active', null, null, now)
    },
  }
}
