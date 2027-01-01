/**
 * T-126 块注记映射构建（离线、可重复跑）：心海条目 → trillion 压缩块。
 *
 * 干什么：把「这条原话出自哪个压缩块」写成心海库里的派生索引 `block_notes`，
 * 出口只拿它做行尾注记（`｜块 3f2a1b「主题」`）和 `read --block` 回放。
 *
 * 怎么对上的（不猜 id）：两边编号不同源，只走正文锚点 ——
 *   心海 entries.text == trillion messages 正文（同文唯一）
 *   trillion messages.msg_id ∈ 块 payload.directMessageIds
 *   ⇒ 条目 → 块
 * 同文对上多条的、正文被改写的，一律不映射（宁可少注、不注错）。
 *
 * 边界：只读 trillion（先把 index.db 连 -wal/-shm 复制到临时目录），只写心海 `block_notes`
 * 一张表，不复制块原文、不动任何条目。
 *
 * 用法：
 *   node --experimental-sqlite --no-warnings scripts/block-note-build.mjs            # 干跑，只报数
 *   node --experimental-sqlite --no-warnings scripts/block-note-build.mjs --write    # 真写 block_notes
 *   ... --db <frames.db> --tri <sessions 目录> --json <out.json>
 */
import { DatabaseSync } from 'node:sqlite'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { openDb } from '../lib/store/raw/db/db.js'
import { resolvePaths } from '../lib/store/config.js'

const argOf = (name) => {
  const i = process.argv.indexOf(name)
  return i > 0 ? process.argv[i + 1] : ''
}
const TRI_DIR = argOf('--tri') || process.env.TRILLION_DATA_DIR
  || path.join(os.homedir(), '.local', 'share', 'trillion-context', 'sessions')
const XH_DB = argOf('--db') || process.env.XINHAI_DB || resolvePaths({}).db
const jsonOut = argOf('--json')
const doWrite = process.argv.includes('--write')

function copyForRead(srcDir) {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'block-build-'))
  const src = path.join(srcDir, 'index.db')
  if (!fs.existsSync(src)) throw new Error(`trillion index 不在：${src}`)
  fs.copyFileSync(src, path.join(tmpDir, 'index.db'))
  for (const suffix of ['-wal', '-shm']) {
    const p = src + suffix
    if (fs.existsSync(p)) fs.copyFileSync(p, path.join(tmpDir, 'index.db' + suffix))
  }
  return { tmpDir, dbPath: path.join(tmpDir, 'index.db') }
}

const norm = (s) => String(s || '').replace(/\r\n/g, '\n').trim()

function textOf(bytes) {
  try {
    const obj = JSON.parse(Buffer.from(bytes).toString('utf8'))
    if (typeof obj.text === 'string') return obj.text
    if (Array.isArray(obj.content)) {
      return obj.content.filter((c) => c && typeof c.text === 'string').map((c) => c.text).join('\n')
    }
    return ''
  } catch {
    return ''
  }
}

const { tmpDir, dbPath } = copyForRead(TRI_DIR)
let tri
let xh
let xhStore = null
const mapping = [] // { entryId, blockId, topic, date, size }
const perSession = []
let ambiguousText = 0
let dupEntry = 0
let byIdHit = 0 // 走 upstream 消息号（T-122 那列）对上的
let byTextHit = 0 // 只能靠正文同文对上的
let byHeadHit = 0 // 前 30 字相同、全长相差 ≤20% 兜上的
let ambiguousHead = 0
try {
  tri = new DatabaseSync(dbPath)
  // 阶段 5（T-167）：block_notes 是派生索引，住同目录 index.db；openDb 自动挂载并建好 ix.block_notes。
  xhStore = openDb(XH_DB)
  xh = xhStore.db
  // 块号在 trillion 里是「每会话 b1/b2」，跨会话会撞；对外一律用「会话短号#块号」，如 0a1b2c3d#b4。

  const triSessions = tri.prepare('SELECT session_id FROM sessions ORDER BY created_at').all().map((r) => r.session_id)
  const seen = new Set()
  for (const sessionId of triSessions) {
    const msgs = tri.prepare(`
      SELECT m.seq, m.msg_id, m.role, m.kind, c.bytes
      FROM messages m JOIN content c ON c.hash = m.content_hash
      WHERE m.session_id = ? ORDER BY m.seq
    `).all(sessionId).map((m) => ({
      msgId: m.msg_id, role: m.role, kind: m.kind, text: norm(textOf(m.bytes)),
    })).filter((m) => m.text)

    const byId = new Map(msgs.map((m) => [m.msgId, m]))
    const idByText = new Map()
    for (const m of msgs) {
      const list = idByText.get(m.text) ?? []
      list.push(m.msgId)
      idByText.set(m.text, list)
    }

    const entries = xh.prepare('SELECT entryId, seq, role, text, msgId FROM entries WHERE sessionId = ? AND tombstone = 0 ORDER BY seq').all(sessionId)
    // 二轮兜底（T-127）：上游落档与心海收录可能只差开头几十字以外的细节（编辑、尾字、被截），
    // 严格同文对不上的按「前 30 字相同 + 全长相差 ≤20%」再认一次；必须唯一候选，多候选一律不认。
    const idByHead = new Map()
    for (const m of msgs) {
      const head = m.text.slice(0, 30)
      const list = idByHead.get(head) ?? []
      list.push(m)
      idByHead.set(head, list)
    }
    const entryToMsg = new Map()
    for (const e of entries) {
      if (seen.has(e.entryId)) { dupEntry += 1; continue }
      // ① 有 upstream 消息号就用它：不用猜正文，也不会被改写/清洗后的差字带偏。
      if (e.msgId && byId.has(String(e.msgId))) {
        entryToMsg.set(e.entryId, String(e.msgId))
        byIdHit += 1
        continue
      }
      const t = norm(e.text)
      const ids = idByText.get(t)
      if (ids && ids.length === 1) { entryToMsg.set(e.entryId, ids[0]); byTextHit += 1; continue }
      if (ids && ids.length > 1) { ambiguousText += 1; continue }
      const near = (idByHead.get(t.slice(0, 30)) ?? []).filter((m) => {
        const a = t.length
        const b = m.text.length
        return Math.min(a, b) / Math.max(a, b) >= 0.8
      })
      if (near.length === 1) { entryToMsg.set(e.entryId, near[0].msgId); byHeadHit += 1 }
      else if (near.length > 1) ambiguousHead += 1
    }

    const blockRows = tri.prepare(`
      SELECT block_id, ord, tier, payload_json FROM blocks
      WHERE session_id = ? AND active = 1 ORDER BY ord
    `).all(sessionId)
    const msgToBlock = new Map()
    const blockInfo = new Map()
    for (const b of blockRows) {
      let payload = {}
      try { payload = JSON.parse(b.payload_json || '{}') } catch { payload = {} }
      const ids = Array.isArray(payload.directMessageIds) ? payload.directMessageIds : []
      const date = String(payload.date || payload.day || '').slice(0, 10)
      const topic = String(payload.topic || payload.summary || '').replace(/\s+/g, ' ').slice(0, 40)
      blockInfo.set(b.block_id, { topic, date, size: ids.length })
      // 一条消息落进多个块时取最早那个块（ord 小）：块会重压，重压前那版更接近原话位置。
      for (const id of ids) if (!msgToBlock.has(id)) msgToBlock.set(id, b.block_id)
    }

    let added = 0
    for (const [entryId, msgId] of entryToMsg) {
      const rawBlock = msgToBlock.get(msgId)
      if (!rawBlock) continue
      const blockId = `${sessionId.slice(8, 16)}#${rawBlock}`
      const info = blockInfo.get(rawBlock) ?? { topic: '', date: '', size: 0 }
      mapping.push({ entryId, blockId, session: sessionId, topic: info.topic, date: info.date, size: info.size })
      seen.add(entryId)
      added += 1
    }
    perSession.push({ sessionId, blocks: blockRows.length, entries: entries.length, mapped: added })
  }

  if (doWrite) {
    const now = Date.now()
    const st = xh.prepare(`INSERT INTO block_notes (entryId, blockId, blockSession, blockTopic, blockDate, blockSize, updatedAt)
      VALUES (?,?,?,?,?,?,?)
      ON CONFLICT(entryId) DO UPDATE SET blockId=excluded.blockId, blockSession=excluded.blockSession,
        blockTopic=excluded.blockTopic, blockDate=excluded.blockDate, blockSize=excluded.blockSize,
        updatedAt=excluded.updatedAt`)
    xh.exec('BEGIN')
    xh.exec('DELETE FROM block_notes') // 整表重建：映射是派生的，清空重填才对得上这一版口径
    try {
      for (const m of mapping) st.run(m.entryId, m.blockId, m.session, m.topic, m.date, m.size, now)
      xh.exec('COMMIT')
    } catch (e) {
      try { xh.exec('ROLLBACK') } catch { /* ignore */ }
      throw e
    }
  }

  const totEntries = xh.prepare('SELECT count(*) n FROM entries WHERE tombstone = 0').get().n
  const noted = doWrite ? xh.prepare('SELECT count(*) n FROM block_notes').get().n : mapping.length
  const out = {
    at: new Date().toISOString(),
    wrote: doWrite,
    xinhaiDb: XH_DB,
    trillionDir: TRI_DIR,
    totals: {
      entries: totEntries,
      mapped: mapping.length,
      mappedRate: totEntries ? +(mapping.length / totEntries).toFixed(4) : 0,
      tableRows: noted,
      byMsgId: byIdHit,
      byText: byTextHit,
      byHead: byHeadHit,
      ambiguousHead,
      ambiguousText,
      dupEntry,
      sessions: perSession.length,
    },
    sessions: perSession,
  }
  if (jsonOut) fs.writeFileSync(jsonOut, JSON.stringify(out, null, 2), 'utf8')
  console.log(`心海条目 ${totEntries} · 本次可映射 ${mapping.length}（${(out.totals.mappedRate * 100).toFixed(1)}%）· 表内 ${noted} 行 · 同文对上多条跳过 ${ambiguousText}`)
  for (const s of perSession.filter((x) => x.mapped > 0).slice(0, 12)) {
    console.log(`  ${s.sessionId.slice(0, 20)} 块 ${String(s.blocks).padStart(2)} · 条目 ${String(s.entries).padStart(4)} → 映射 ${String(s.mapped).padStart(4)}`)
  }
  console.log(doWrite ? '已写入 block_notes。' : '干跑：没写库（加 --write 才落）。')
} finally {
  try { xhStore?.close?.() } catch { /* ignore */ }
  try { xh?.close() } catch { /* ignore */ }
  try { tri?.close() } catch { /* ignore */ }
  try { fs.rmSync(tmpDir, { recursive: true, force: true }) } catch { /* ignore */ }
}
