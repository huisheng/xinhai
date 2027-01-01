import { test } from 'node:test'
import assert from 'node:assert/strict'
import { existsSync, mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  benchReviewView, drawBenchReviewBatch, judgeBenchReview, undoBenchReview, sampleStratified,
  BENCH_BANK_SCHEMA, BENCH_LEDGER_SCHEMA,
} from '../lib/governance/index.js'

function makeRoot() {
  const root = mkdtempSync(join(tmpdir(), 'xinhai-bench-review-'))
  mkdirSync(join(root, 'bench-review'), { recursive: true })
  return root
}

function writeBank(root, items) {
  writeFileSync(join(root, 'bench-review', 'bank.json'), JSON.stringify({
    schema: BENCH_BANK_SCHEMA,
    items,
  }), 'utf8')
}

function makeItems() {
  const cats = ['短查询', '指代', '跨天追问', '群聊转述']
  const items = []
  for (const cat of cats) {
    for (let i = 0; i < 5; i += 1) {
      items.push({
        id: `${cat}-${i + 1}`,
        kind: 'positive',
        query: `查询-${cat}-${i + 1}`,
        category: cat,
        note: '机标·测试',
        expect: { sessionId: `session-${cat}-${i + 1}` },
      })
    }
  }
  items.push({ id: 'N-1', kind: 'negative', query: '寒暄测试', category: '负例·寒暄口令', note: '机标·零命中', expect: null })
  return items
}

test('基准抽检：分层随机每类先占席，10 题覆盖全部题型', () => {
  const items = makeItems()
  let seed = 7
  const rng = () => {
    seed = (seed * 1664525 + 1013904223) % 4294967296
    return seed / 4294967296
  }
  const picked = sampleStratified(items, 10, rng)
  assert.equal(picked.length, 10)
  assert.equal(new Set(picked.map((x) => x.id)).size, 10)
  const counts = {}
  for (const item of picked) counts[item.category] = (counts[item.category] ?? 0) + 1
  for (const cat of ['短查询', '指代', '跨天追问', '群聊转述', '负例·寒暄口令']) {
    assert.ok((counts[cat] ?? 0) >= 1, `${cat} 应至少抽到 1 题`)
  }
})

test('基准抽检：缺卷给出未就绪而不是崩溃', () => {
  const root = mkdtempSync(join(tmpdir(), 'xinhai-bench-empty-'))
  try {
    const res = benchReviewView(root)
    assert.equal(res.ok, false)
    assert.equal(res.code, 'no-bank')
    assert.match(res.error, /bank\.json/)
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('基准抽检：抽题 → 判题 → 撤回 → 重抽，进度落盘且不改原卷', () => {
  const root = makeRoot()
  try {
    const items = makeItems()
    writeBank(root, items)
    const bankBefore = readFileSync(join(root, 'bench-review', 'bank.json'), 'utf8')
    const initial = benchReviewView(root)
    assert.equal(initial.ok, true)
    assert.equal(initial.summary.total, 21)
    assert.equal(initial.summary.reviewed, 0)
    assert.equal(initial.item, null)

    const drawn = drawBenchReviewBatch(root, { size: 10, rng: () => 0.42 })
    assert.equal(drawn.ok, true)
    assert.equal(drawn.summary.batch.size, 10)
    assert.equal(drawn.summary.batch.active, true)
    assert.equal(drawn.item.position, 1)
    const firstId = drawn.item.id

    // 当前轮未判完时再次 draw 不换轮。
    const again = drawBenchReviewBatch(root, { size: 20 })
    assert.equal(again.ok, true)
    assert.equal(again.summary.batch.id, drawn.summary.batch.id)
    assert.equal(again.item.id, firstId)

    const judged = judgeBenchReview(root, { id: firstId, verdict: 'agree' })
    assert.equal(judged.ok, true)
    assert.equal(judged.summary.reviewed, 1)
    assert.equal(judged.summary.agree, 1)
    assert.equal(judged.summary.batch.done, 1)
    assert.notEqual(judged.item.id, firstId)
    assert.equal(judged.item.position, 2)
    assert.equal(judged.summary.canUndo, true)

    const undone = undoBenchReview(root)
    assert.equal(undone.ok, true)
    assert.equal(undone.summary.reviewed, 0)
    assert.equal(undone.item.id, firstId)
    assert.equal(undone.undone.id, firstId)

    const fresh = drawBenchReviewBatch(root, { size: 10, fresh: true, rng: () => 0.17 })
    assert.equal(fresh.ok, true)
    assert.notEqual(fresh.summary.batch.id, drawn.summary.batch.id)
    assert.equal(fresh.summary.batch.size, 10)
    assert.equal(fresh.summary.reviewed, 0)

    // 原卷一个字节都不动；反馈账存在本机数据目录。
    assert.equal(readFileSync(join(root, 'bench-review', 'bank.json'), 'utf8'), bankBefore)
    const ledger = JSON.parse(readFileSync(join(root, 'bench-review', 'reviews.json'), 'utf8'))
    assert.equal(ledger.schema, BENCH_LEDGER_SCHEMA)
    assert.equal(ledger.history.length, 0)
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('基准抽检：导入的历史判决保留但不参与撤回', () => {
  const root = makeRoot()
  try {
    writeBank(root, makeItems())
    writeFileSync(join(root, 'bench-review', 'reviews.json'), JSON.stringify({
      schema: BENCH_LEDGER_SCHEMA,
      batch: null,
      history: [
        { id: '短查询-1', verdict: 'agree', at: '2026-12-26T00:00:00.000Z', source: 'import', batchId: '' },
        { id: '短查询-2', verdict: 'wrong', at: '2026-12-26T00:00:00.000Z', source: 'import', batchId: '' },
      ],
    }), 'utf8')
    const view = benchReviewView(root)
    assert.equal(view.summary.reviewed, 2)
    assert.equal(view.summary.agree, 1)
    assert.equal(view.summary.wrong, 1)
    const undo = undoBenchReview(root)
    assert.equal(undo.ok, false)
    assert.equal(undo.code, 'nothing-to-undo')
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('基准抽检：反馈账损坏时拒绝写入且不覆盖旧账', () => {
  const root = makeRoot()
  try {
    writeBank(root, makeItems())
    const broken = '{ not json'
    writeFileSync(join(root, 'bench-review', 'reviews.json'), broken, 'utf8')
    const view = benchReviewView(root)
    assert.equal(view.ok, false)
    assert.equal(view.code, 'bad-ledger')
    const res = judgeBenchReview(root, { id: '短查询-1', verdict: 'agree' })
    assert.equal(res.ok, false)
    assert.equal(res.code, 'bad-ledger')
    assert.equal(readFileSync(join(root, 'bench-review', 'reviews.json'), 'utf8'), broken)
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('基准抽检：全部审完后返回 no-unjudged，不无限空转', () => {
  const root = makeRoot()
  try {
    writeBank(root, [{ id: 'P-1', kind: 'positive', query: '唯一题', category: '短查询', note: '', expect: { sessionId: 's1' } }])
    const drawn = drawBenchReviewBatch(root, { size: 10 })
    assert.equal(drawn.ok, true)
    assert.equal(drawn.summary.batch.size, 1)
    const judged = judgeBenchReview(root, { id: 'P-1', verdict: 'hard' })
    assert.equal(judged.ok, true)
    assert.equal(judged.summary.remaining, 0)
    assert.equal(judged.item, null)
    assert.equal(judged.summary.batch.active, false)
    const again = drawBenchReviewBatch(root, { size: 10 })
    assert.equal(again.ok, false)
    assert.equal(again.code, 'no-unjudged')
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('基准抽检：坏卷 / 尺寸不合法明确拒绝', () => {
  const root = makeRoot()
  try {
    writeFileSync(join(root, 'bench-review', 'bank.json'), JSON.stringify({ items: [{ id: 'x', kind: 'positive', query: 'q', expect: {} }] }), 'utf8')
    assert.equal(benchReviewView(root).code, 'bad-bank')
    writeBank(root, makeItems())
    assert.equal(drawBenchReviewBatch(root, { size: 15 }).code, 'bad-size')
    assert.equal(drawBenchReviewBatch(root, { size: 10, rng: () => 0.1 }).ok, true)
    const id = benchReviewView(root).item.id
    assert.equal(judgeBenchReview(root, { id, verdict: 'maybe' }).code, 'bad-verdict')
    assert.equal(judgeBenchReview(root, { id: '不存在的题', verdict: 'agree' }).code, 'not-in-batch')
    assert.ok(existsSync(join(root, 'bench-review', 'reviews.json')))
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})
