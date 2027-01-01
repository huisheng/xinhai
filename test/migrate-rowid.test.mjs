/**
 * T-108 倒排整型化迁移：v3 的 `entryId` 文本列 → v4 的 `entry` 整型行号。
 * 验的是「迁移跑得对、跑过不再跑、孤儿词项不挡路」三件事，不重复测检索。
 */

import { test, before, after } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createRequire } from 'node:module'
import { openDb } from '../lib/store/raw/db/db.js'
import { parseSession } from '../lib/store/hinge/process/parse.js'
import { ingestSession } from '../lib/store/hinge/index.js'

const require = createRequire(import.meta.url)

let tmp
before(() => {
  tmp = mkdtempSync(join(tmpdir(), 'xinhai-rowid-'))
})
after(() => {
  rmSync(tmp, { recursive: true, force: true })
})

const TS = 1733452800000
const line = (obj) => JSON.stringify(obj)

function buildSession(id, turns) {
  const lines = [line({ type: 'session', id, createdAt: TS, cwd: 'C:/x/迁移区', data: {} })]
  let seq = 1
  turns.forEach((t, i) => {
    lines.push(line({ type: 'turn/start', seq: seq++, time: TS + i * 3000, data: { turn: i + 1 } }))
    lines.push(line({
      type: 'user/message', seq: seq++, time: TS + i * 3000 + 1000,
      data: { source: { kind: 'user' }, content: [{ type: 'text', text: t.user }] },
    }))
    lines.push(line({
      type: 'assistant/message', seq: seq++, time: TS + i * 3000 + 2000,
      data: { turn: i + 1, message: { content: [{ type: 'text', text: t.assistant }] } },
    }))
  })
  return parseSession(lines.join('\n'), { id })
}

/** 把已建好的 v4 库退回 v3 形态：terms / trigrams 换回 entryId 文本列，并塞一条孤儿词项。 */
function downgradeToV3(dbPath) {
  const store = openDb(dbPath)
  const { db } = store
  try {
    ingestSession(db, buildSession('session-mig', [
      { user: '灯带的接线顺序先说清楚', assistant: '先电源后信号。' },
      { user: '回路的保险丝换成几安', assistant: '五安。' },
    ]))
    const terms = db.prepare('SELECT t.term, e.entryId, t.tf FROM terms t JOIN entries e ON e.rowid = t.entry').all()
    const tris = db.prepare('SELECT t.term, e.entryId FROM trigrams t JOIN entries e ON e.rowid = t.entry').all()
    db.exec('PRAGMA user_version = 3')
    db.exec('DROP TABLE terms')
    db.exec('DROP TABLE trigrams')
    db.exec('CREATE TABLE terms (term TEXT, entryId TEXT, tf INTEGER DEFAULT 1, PRIMARY KEY (term, entryId))')
    db.exec('CREATE TABLE trigrams (term TEXT, entryId TEXT, PRIMARY KEY (term, entryId))')
    db.exec('CREATE INDEX idx_terms_term ON terms(term)')
    db.exec('CREATE INDEX idx_terms_entry ON terms(entryId)')
    db.exec('CREATE INDEX idx_trigrams_entry ON trigrams(entryId)')
    const insT = db.prepare('INSERT OR IGNORE INTO terms (term, entryId, tf) VALUES (?,?,?)')
    for (const r of terms) insT.run(r.term, r.entryId, r.tf)
    const insG = db.prepare('INSERT OR IGNORE INTO trigrams (term, entryId) VALUES (?,?)')
    for (const r of tris) insG.run(r.term, r.entryId)
    // 指向已删条目的孤儿：迁移后应自然落不进来
    insT.run('孤儿词', 'session-ghost:999', 1)
    insG.run('孤儿三', 'session-ghost:999')
    return { termsBefore: terms.length, trisBefore: tris.length }
  } finally {
    store.close()
  }
}

test('v3 → v4：entryId 文本换成整型行号，词项一条不少、孤儿被清掉', () => {
  const dbPath = join(tmp, 'mig1.db')
  const before = downgradeToV3(dbPath)

  const store = openDb(dbPath)
  const { db, migration } = store
  try {
    assert.equal(migration?.migrated, true, '本次应真跑了迁移')
    assert.equal(migration.terms, before.termsBefore, '词项一条不少（孤儿不算）')
    assert.equal(migration.trigrams, before.trisBefore, '三元组一条不少')

    const cols = db.prepare('PRAGMA table_info(terms)').all().map((r) => r.name)
    assert.ok(cols.includes('entry'), 'terms 已有 entry 列')
    assert.ok(!cols.includes('entryId'), 'terms 不再有 entryId 列')

    // 类型是整型而不是文本：typeof 断言最直接
    const kinds = db.prepare('SELECT DISTINCT typeof(entry) t FROM terms').all().map((r) => r.t)
    assert.deepEqual(kinds, ['integer'])

    // 每个词项都能 JOIN 回条目（无悬空引用）
    const orphan = db.prepare(
      'SELECT COUNT(*) c FROM terms t WHERE NOT EXISTS (SELECT 1 FROM entries e WHERE e.rowid = t.entry)',
    ).get()
    assert.equal(orphan.c, 0, '没有指向不存在条目的词项')
    assert.equal(db.prepare("SELECT COUNT(*) c FROM terms WHERE term = '孤儿词'").get().c, 0)

    // 迁移后检索照常：句子里的词还能召回
    const hit = db.prepare(
      `SELECT COUNT(*) c FROM entries e JOIN terms t ON t.entry = e.rowid WHERE t.term = '灯带'`,
    ).get()
    assert.ok(hit.c > 0, '按词项能连回条目')

    // DROP TABLE 会把旧索引一起带走，迁移必须在同一进程里补回来：
    // 否则升级后首个进程的检索 / 删除退化成百万行全表扫（不丢数据，但慢到不可用）。
    // 阶段 5（T-167）：terms / trigrams 已住 index.db（别名 ix），索引也在 ix 里。
    const idx = db.prepare("SELECT name FROM ix.sqlite_master WHERE type = 'index' AND tbl_name IN ('terms','trigrams')").all().map((r) => r.name)
    for (const name of ['idx_terms_term', 'idx_terms_entry', 'idx_trigrams_entry']) {
      assert.ok(idx.includes(name), `迁移后索引 ${name} 应在同一进程内重建`)
    }
    const plan = db.prepare("EXPLAIN QUERY PLAN SELECT 1 FROM trigrams WHERE entry = 1").all()
      .map((r) => String(r.detail ?? ''))
      .join(' ')
    assert.ok(!/SCAN trigrams/.test(plan), `按 entry 查三元组不该全表扫：${plan}`)
  } finally {
    store.close()
  }

  // 再开一次：结构已是新形态，迁移不该重跑
  const again = openDb(dbPath)
  try {
    assert.equal(again.migration?.migrated, false)
    assert.equal(again.migration?.reason, 'already-rowid')
  } finally {
    again.close()
  }
})

test('v4 新库：建库即新结构，迁移直接跳过', () => {
  const store = openDb(join(tmp, 'mig2.db'))
  try {
    assert.equal(store.migration?.migrated, false)
    const cols = store.db.prepare('PRAGMA table_info(trigrams)').all().map((r) => r.name)
    assert.deepEqual(cols, ['term', 'entry'])
  } finally {
    store.close()
  }
})

test('迁移后新采集的条目照旧可检索：写侧挂得上行号', () => {
  const dbPath = join(tmp, 'mig3.db')
  downgradeToV3(dbPath)
  const store = openDb(dbPath)
  const { db } = store
  try {
    ingestSession(db, buildSession('session-new', [
      { user: '迁移之后再写一条：保险丝规格是五安', assistant: '记下了。' },
    ]))
    const row = db.prepare("SELECT rowid AS rid FROM entries WHERE textNorm LIKE '%保险丝规格%'").get()
    assert.ok(row?.rid, '新条目有行号')
    const terms = db.prepare('SELECT term FROM terms WHERE entry = ?').all(Number(row.rid)).map((r) => r.term)
    assert.ok(terms.length > 0, '新条目词项挂在行号上')
    const tris = db.prepare('SELECT COUNT(*) c FROM trigrams WHERE entry = ?').get(Number(row.rid))
    assert.ok(tris.c > 0, '新条目三元组挂在行号上')
  } finally {
    store.close()
  }
})
