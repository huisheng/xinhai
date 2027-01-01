/**
 * governance/bench-review.js —— 基准人工校准反馈账（只写本机数据目录，不进仓库）。
 *
 * 基准原卷（bench-review/bank.json）与抽检反馈账（bench-review/reviews.json）分离：
 *   - 原卷只读，绝不由面板改写；
 *   - 反馈账记录每次「同意 / 标错 / 难例」，按 history 追加，最新一条为准；
 *   - 抽中的题按类别分层随机，只从尚未判过的题里抽；
 *   - 支持撤回当前这一轮的上一条判决；导入的历史判决（source=import）不参与撤回。
 *
 * 文件坏 / 原卷缺一律 fail-closed：不覆盖旧账，返回明确错误给面板显示。
 */

import { existsSync, mkdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'

export const BENCH_BANK_SCHEMA = 'xinhai-bench-review-bank/1'
export const BENCH_LEDGER_SCHEMA = 'xinhai-bench-review-ledger/1'
export const BENCH_VERDICTS = Object.freeze(['agree', 'wrong', 'hard'])
export const BENCH_SIZES = Object.freeze([10, 20])

const VERDICT_SET = new Set(BENCH_VERDICTS)
const SIZE_SET = new Set(BENCH_SIZES)

/** 数据目录下的基准抽检目录。 */
export function benchReviewDir(root) {
  return join(String(root ?? ''), 'bench-review')
}

function emptyLedger() {
  return { schema: BENCH_LEDGER_SCHEMA, history: [], batch: null }
}

function readJson(file) {
  return JSON.parse(readFileSync(file, 'utf8'))
}

/** 校验并规整原卷；坏条目拒整卷，不静默丢题。 */
function normalizeBank(raw) {
  if (!raw || typeof raw !== 'object' || !Array.isArray(raw.items) || raw.items.length === 0) {
    return { ok: false, error: '基准原卷格式不对：items 必须是非空数组' }
  }
  const seen = new Set()
  const items = []
  for (let i = 0; i < raw.items.length; i += 1) {
    const rawItem = raw.items[i]
    if (!rawItem || typeof rawItem !== 'object') return { ok: false, error: `基准原卷第 ${i + 1} 题不是对象` }
    const id = String(rawItem.id ?? '').trim()
    const query = String(rawItem.query ?? '').trim()
    const kind = rawItem.kind === 'negative' || rawItem.negative === true ? 'negative' : 'positive'
    if (!id) return { ok: false, error: `基准原卷第 ${i + 1} 题缺少 id` }
    if (seen.has(id)) return { ok: false, error: `基准原卷 id 重复：${id}` }
    if (!query) return { ok: false, error: `基准原卷 ${id} 缺少 query` }
    if (kind === 'positive') {
      const expect = rawItem.expect && typeof rawItem.expect === 'object' ? rawItem.expect : null
      const hasMatch = expect && (typeof expect.sessionId === 'string' && expect.sessionId.trim() !== '' ||
        typeof expect.textIncludes === 'string' && expect.textIncludes.trim() !== '')
      if (!hasMatch) return { ok: false, error: `正例 ${id} 缺少 expect.sessionId 或 expect.textIncludes` }
    }
    seen.add(id)
    items.push({
      id,
      kind,
      query,
      category: String(rawItem.category ?? '未分类').trim() || '未分类',
      note: String(rawItem.note ?? '').trim(),
      expect: kind === 'negative' ? null : {
        ...(typeof rawItem.expect?.sessionId === 'string' ? { sessionId: rawItem.expect.sessionId.trim() } : {}),
        ...(typeof rawItem.expect?.textIncludes === 'string' ? { textIncludes: rawItem.expect.textIncludes.trim() } : {}),
      },
    })
  }
  return { ok: true, items }
}

function normalizeLedger(raw) {
  if (!raw || typeof raw !== 'object' || raw.schema !== BENCH_LEDGER_SCHEMA) {
    return { ok: false, error: '基准反馈账格式不对：schema 不匹配' }
  }
  if (!Array.isArray(raw.history)) return { ok: false, error: '基准反馈账格式不对：history 不是数组' }
  const history = []
  for (let i = 0; i < raw.history.length; i += 1) {
    const entry = raw.history[i]
    if (!entry || typeof entry !== 'object') return { ok: false, error: `基准反馈账第 ${i + 1} 条不是对象` }
    const id = String(entry.id ?? '').trim()
    const verdict = String(entry.verdict ?? '')
    if (!id || !VERDICT_SET.has(verdict)) return { ok: false, error: `基准反馈账第 ${i + 1} 条 id 或 verdict 不合法` }
    history.push({
      id,
      verdict,
      at: typeof entry.at === 'string' ? entry.at : '',
      source: entry.source === 'import' ? 'import' : 'panel',
      batchId: typeof entry.batchId === 'string' ? entry.batchId : '',
    })
  }
  let batch = null
  if (raw.batch !== null && raw.batch !== undefined) {
    const b = raw.batch
    if (!b || typeof b !== 'object' || typeof b.id !== 'string' || !Array.isArray(b.itemIds)) {
      return { ok: false, error: '基准反馈账格式不对：batch 不合法' }
    }
    batch = {
      id: b.id,
      createdAt: typeof b.createdAt === 'string' ? b.createdAt : '',
      size: Number.isInteger(b.size) && b.size > 0 ? b.size : b.itemIds.length,
      itemIds: b.itemIds.map((x) => String(x ?? '')).filter(Boolean),
    }
  }
  return { ok: true, ledger: { schema: BENCH_LEDGER_SCHEMA, history, batch } }
}

function loadBank(root) {
  const file = join(benchReviewDir(root), 'bank.json')
  if (!existsSync(file)) {
    return { ok: false, code: 'no-bank', error: '尚未准备基准卷：心海数据目录下的 bench-review/bank.json 不存在' }
  }
  try {
    const parsed = normalizeBank(readJson(file))
    if (!parsed.ok) return { ok: false, code: 'bad-bank', error: `基准原卷不可用：${parsed.error}` }
    return { ok: true, items: parsed.items }
  } catch (error) {
    return { ok: false, code: 'bad-bank', error: `基准原卷解析失败：${String(error?.message ?? error).slice(0, 120)}` }
  }
}

function loadLedger(root) {
  const file = join(benchReviewDir(root), 'reviews.json')
  if (!existsSync(file)) return { ok: true, ledger: emptyLedger() }
  try {
    const parsed = normalizeLedger(readJson(file))
    if (!parsed.ok) return { ok: false, code: 'bad-ledger', error: `基准反馈账损坏：${parsed.error}；已拒绝写入，避免覆盖旧账` }
    return { ok: true, ledger: parsed.ledger }
  } catch (error) {
    return { ok: false, code: 'bad-ledger', error: `基准反馈账解析失败：${String(error?.message ?? error).slice(0, 120)}；已拒绝写入，避免覆盖旧账` }
  }
}

function writeLedger(root, ledger) {
  const dir = benchReviewDir(root)
  mkdirSync(dir, { recursive: true })
  const file = join(dir, 'reviews.json')
  const tmp = `${file}.${process.pid}.${Date.now()}.tmp`
  try {
    writeFileSync(tmp, JSON.stringify(ledger, null, 2) + '\n', 'utf8')
    renameSync(tmp, file)
  } finally {
    try { if (existsSync(tmp)) unlinkSync(tmp) } catch { /* 清理临时文件失败不盖住原错 */ }
  }
}

function verdictMap(ledger) {
  const map = new Map()
  for (const entry of ledger.history) map.set(entry.id, entry)
  return map
}

function nextBatchItemId(ledger, judged) {
  const ids = ledger.batch?.itemIds ?? []
  for (const id of ids) if (!judged.has(id)) return id
  return null
}

function summarize(bank, ledger, judged = verdictMap(ledger)) {
  const inBank = new Set(bank.items.map((item) => item.id))
  const counts = { agree: 0, wrong: 0, hard: 0 }
  let reviewed = 0
  for (const [id, entry] of judged) {
    if (!inBank.has(id)) continue
    reviewed += 1
    counts[entry.verdict] += 1
  }
  const total = bank.items.length
  const rate = (n) => (reviewed > 0 ? Math.round((n / reviewed) * 1000) / 10 : 0)
  let batch = null
  if (ledger.batch) {
    const done = ledger.batch.itemIds.filter((id) => judged.has(id)).length
    batch = {
      id: ledger.batch.id,
      size: ledger.batch.itemIds.length,
      total: ledger.batch.itemIds.length,
      done,
      remaining: ledger.batch.itemIds.length - done,
      active: done < ledger.batch.itemIds.length,
      createdAt: ledger.batch.createdAt,
    }
  }
  const undoable = ledger.batch
    ? ledger.history.some((entry) => entry.source === 'panel' && entry.batchId === ledger.batch.id)
    : false
  return {
    total,
    reviewed,
    remaining: Math.max(0, total - reviewed),
    agree: counts.agree,
    wrong: counts.wrong,
    hard: counts.hard,
    agreeRate: rate(counts.agree),
    wrongRate: rate(counts.wrong),
    hardRate: rate(counts.hard),
    batch,
    canUndo: undoable,
  }
}

function view(bank, ledger, extra = {}) {
  const judged = verdictMap(ledger)
  const nextId = nextBatchItemId(ledger, judged)
  const item = nextId ? bank.items.find((entry) => entry.id === nextId) ?? null : null
  const pos = item ? (ledger.batch?.itemIds ?? []).indexOf(item.id) + 1 : 0
  return {
    ok: true,
    ready: true,
    summary: summarize(bank, ledger, judged),
    item: item ? { ...item, position: pos, batchTotal: ledger.batch?.itemIds.length ?? 0 } : null,
    ...extra,
  }
}

function loadBoth(root) {
  const bank = loadBank(root)
  if (!bank.ok) return bank
  const ledger = loadLedger(root)
  if (!ledger.ok) return ledger
  return { ok: true, bank, ledger: ledger.ledger }
}

function fail(loaded) {
  return { ok: false, ready: false, code: loaded.code, error: loaded.error, summary: null, item: null }
}

/** 读取当前状态（只读）：摘要 + 当前待判题。 */
export function benchReviewView(root) {
  const loaded = loadBoth(root)
  if (!loaded.ok) return fail(loaded)
  return view(loaded.bank, loaded.ledger)
}

function shuffle(list, rng) {
  for (let i = list.length - 1; i > 0; i -= 1) {
    const j = Math.floor(rng() * (i + 1))
    const tmp = list[i]
    list[i] = list[j]
    list[j] = tmp
  }
  return list
}

/** 分层随机：按 category 分组，每组内打乱后轮流取，保证少类先各占一席。 */
export function sampleStratified(items, size, rng = Math.random) {
  const target = Math.min(size, items.length)
  if (target <= 0) return []
  const groups = new Map()
  for (const item of items) {
    const key = String(item.category ?? '未分类')
    if (!groups.has(key)) groups.set(key, [])
    groups.get(key).push(item)
  }
  const buckets = shuffle([...groups.values()], rng)
  for (const bucket of buckets) shuffle(bucket, rng)
  const picked = []
  while (picked.length < target) {
    let progressed = false
    for (const bucket of buckets) {
      if (picked.length >= target) break
      if (bucket.length === 0) continue
      picked.push(bucket.pop())
      progressed = true
    }
    if (!progressed) break
  }
  return shuffle(picked, rng)
}

/** 抽一轮题；当前轮还有未判题且未指定 fresh 时直接续看原轮，不换题。 */
export function drawBenchReviewBatch(root, { size = 10, fresh = false, rng = Math.random } = {}) {
  const n = Number(size)
  if (!Number.isInteger(n) || !SIZE_SET.has(n)) {
    return { ok: false, ready: false, code: 'bad-size', error: '每次只能抽 10 或 20 题', summary: null, item: null }
  }
  const loaded = loadBoth(root)
  if (!loaded.ok) return fail(loaded)
  const { bank, ledger } = loaded
  const judged = verdictMap(ledger)
  const active = ledger.batch && ledger.batch.itemIds.some((id) => !judged.has(id))
  if (active && !fresh) return view(bank, ledger)

  const unjudged = bank.items.filter((item) => !judged.has(item.id))
  if (unjudged.length === 0) {
    return { ok: false, ready: true, code: 'no-unjudged', error: '没有未判的题了：原卷已全部审完', summary: summarize(bank, ledger, judged), item: null }
  }
  const picked = sampleStratified(unjudged, n, typeof rng === 'function' ? rng : Math.random)
  ledger.batch = {
    id: `b-${Date.now().toString(36)}-${Math.floor(Math.random() * 0xffff).toString(16).padStart(4, '0')}`,
    createdAt: new Date().toISOString(),
    size: picked.length,
    itemIds: picked.map((item) => item.id),
  }
  try {
    writeLedger(root, ledger)
  } catch (error) {
    return { ok: false, ready: false, code: 'write-failed', error: `反馈账写入失败：${String(error?.message ?? error).slice(0, 120)}`, summary: null, item: null }
  }
  return view(bank, ledger)
}

/** 记一题判决：只接受当前轮里的题。 */
export function judgeBenchReview(root, { id, verdict } = {}) {
  const itemId = String(id ?? '').trim()
  const value = String(verdict ?? '')
  if (!itemId) return { ok: false, ready: false, code: 'bad-id', error: '缺少题目 id', summary: null, item: null }
  if (!VERDICT_SET.has(value)) return { ok: false, ready: false, code: 'bad-verdict', error: 'verdict 只接受 agree / wrong / hard', summary: null, item: null }
  const loaded = loadBoth(root)
  if (!loaded.ok) return fail(loaded)
  const { bank, ledger } = loaded
  if (!ledger.batch || !ledger.batch.itemIds.includes(itemId)) {
    return { ok: false, ready: true, code: 'not-in-batch', error: '这道题不在当前抽检轮次里', summary: summarize(bank, ledger), item: null }
  }
  if (verdictMap(ledger).has(itemId)) {
    return { ok: false, ready: true, code: 'already-judged', error: '这道题已经判过了；要改请先撤回上一条', summary: summarize(bank, ledger), item: null }
  }
  ledger.history.push({ id: itemId, verdict: value, at: new Date().toISOString(), source: 'panel', batchId: ledger.batch.id })
  try {
    writeLedger(root, ledger)
  } catch (error) {
    return { ok: false, ready: false, code: 'write-failed', error: `反馈账写入失败：${String(error?.message ?? error).slice(0, 120)}`, summary: null, item: null }
  }
  return view(bank, ledger)
}

/** 撤回当前轮的上一条判决；导入的历史判决不动。 */
export function undoBenchReview(root) {
  const loaded = loadBoth(root)
  if (!loaded.ok) return fail(loaded)
  const { bank, ledger } = loaded
  if (!ledger.batch) {
    return { ok: false, ready: true, code: 'nothing-to-undo', error: '没有可撤回的判决', summary: summarize(bank, ledger), item: null }
  }
  let index = -1
  for (let i = ledger.history.length - 1; i >= 0; i -= 1) {
    const entry = ledger.history[i]
    if (entry.source === 'panel' && entry.batchId === ledger.batch.id) { index = i; break }
  }
  if (index < 0) {
    return { ok: false, ready: true, code: 'nothing-to-undo', error: '当前这一轮还没有可撤回的判决', summary: summarize(bank, ledger), item: null }
  }
  const [removed] = ledger.history.splice(index, 1)
  try {
    writeLedger(root, ledger)
  } catch (error) {
    return { ok: false, ready: false, code: 'write-failed', error: `反馈账写入失败：${String(error?.message ?? error).slice(0, 120)}`, summary: null, item: null }
  }
  return view(bank, ledger, { undone: { id: removed.id, verdict: removed.verdict } })
}
