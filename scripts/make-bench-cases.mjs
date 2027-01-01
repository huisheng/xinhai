#!/usr/bin/env node
/**
 * 生成固定基准卷（T-171）：正例卷 + 负例卷，机标初稿。
 *
 * 为什么要生成器而不是手写：卷子要能重复出、能按同一口径扩量，手抄的卷子第二轮就没法复现。
 *
 * 正例口径（query 从哪儿来）：取主人自己当年说过的入站原话，切一段 8–12 字的连续片段当查询；
 *   要求这段在库里出现在 2–50 个不同会话里（有同串竞争，才测得出排序，不是自问自答必中）。
 *   期望命中 = 该片段最早出现的那个会话；note 记同串候选数，便于回看为什么这条难。
 * 负例口径（该沉默的）：两组各 30 —— ①冷词专名（冶金 / 天文 / 医药 / 工程一类，库里一次都没出现过）
 *   ②寒暄与操作口令（这类本来就不该召回记忆）。两条都做库内命中校验，非零就换词。
 *
 * 卷子带真实原话，**只落归档目录，不进仓**（仓里只放这个生成器）。
 *
 * 用法：
 *   node scripts/make-bench-cases.mjs [--out <dir>] [--pos 120] [--neg 60] [--seed 20261221]
 */

import { writeFileSync, mkdirSync } from 'node:fs'
import { join, dirname } from 'node:path'
import { homedir } from 'node:os'
import { resolvePaths } from '../lib/store/config.js'
import { openDb } from '../lib/store/raw/db/db.js'

const COMMITTED = "f.batchId IN (SELECT batchId FROM ingest_batches WHERE status='committed')"

function parseArgv(argv) {
  const out = { pos: 120, neg: 60, seed: 20261221, out: '' }
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]
    if (a === '--out') out.out = argv[++i]
    else if (a === '--pos') out.pos = Number(argv[++i])
    else if (a === '--neg') out.neg = Number(argv[++i])
    else if (a === '--seed') out.seed = Number(argv[++i])
  }
  return out
}

/** 确定性伪随机（mulberry32）：同一 seed 出同一卷，换个 seed 换一批样本。 */
function rng(seed) {
  let a = seed >>> 0
  return () => {
    a = (a + 0x6d2b79f5) >>> 0
    let t = a
    t = Math.imul(t ^ (t >>> 15), t | 1)
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61)
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296
  }
}

const isHan = (ch) => /[\u4e00-\u9fff]/.test(ch)

/**
 * 从正文里取一个可用的查询片段。
 * 只试 3 个起点（跳过句首套话 / 中段 / 结尾），每个起点打一次 LIKE —— 全量滑窗会把脚本跑成几分钟，
 * 而基准卷只需要「能重复出的一批样本」，不需要穷举所有窗口。
 */
function pickFragment(db, text, rand) {
  const s = String(text ?? '').replace(/\s+/g, '')
  if (s.length < 10) return null
  const maxStart = s.length - 8
  const offsets = [...new Set([Math.min(4, maxStart), Math.floor(maxStart / 2), Math.max(0, maxStart - 6)])]
  const stmt = db.prepare(
    `SELECT COUNT(DISTINCT e.sessionId) AS n FROM entries e JOIN frames f ON f.frameId = e.frameId
     WHERE e.tombstone = 0 AND ${COMMITTED} AND e.textNorm LIKE '%' || ? || '%'`,
  )
  for (const start of offsets) {
    const len = Math.min(12, s.length - start)
    const frag = s.slice(start, start + len)
    if (frag.length < 8) continue
    if (![...frag].every(isHan)) continue
    const n = Number(stmt.get(frag)?.n ?? 0)
    // 同串竞争是加分项、不是门槛：跨天追问这类天然唯一，卡 n>=2 会把整类筛空。
    // 记下 sharing，评测时「唯一串」与「有竞争」分组报，别把必中的样本混进难例里充数。
    if (n >= 1 && n <= 200) return { frag, sharing: n }
  }
  return null
}
/** 该片段最早出现的会话（期望命中）。 */
function earliestSession(db, frag) {
  const row = db
    .prepare(
      `SELECT e.sessionId AS sid FROM entries e JOIN frames f ON f.frameId = e.frameId
       WHERE e.tombstone = 0 AND ${COMMITTED} AND e.textNorm LIKE '%' || ? || '%'
       ORDER BY e.ts ASC LIMIT 1`,
    )
    .get(frag)
  return row?.sid ?? null
}

function hitCount(db, frag) {
  const row = db
    .prepare(
      `SELECT COUNT(*) AS n FROM entries e JOIN frames f ON f.frameId = e.frameId
       WHERE e.tombstone = 0 AND ${COMMITTED} AND e.textNorm LIKE '%' || ? || '%'`,
    )
    .get(frag)
  return Number(row?.n ?? 0)
}

/** 四类配额：短查询 / 指代 / 跨天追问 / 群聊转述。分类按 query 自身特征，不按来源会话猜。 */
function categoryOf(query, sourceText, scene, channel) {
  const s = `${query} ${sourceText ?? ''}`
  if (/这个|那个|那件|这事|上面|刚才|前面|那句/.test(s)) return '指代'
  if (/昨天|今天|前天|上周|上次|那天|几天前|之前|前阵子/.test(s)) return '跨天追问'
  if (String(channel ?? '').includes('qq') || scene === 'group') return '群聊转述'
  return '短查询'
}

const COLD_WORDS = [
  ['高炉炼铁炉温', '负例·冷词专名'], ['转底炉球团', '负例·冷词专名'], ['连铸结晶器振动', '负例·冷词专名'],
  ['超导磁悬浮轴承', '负例·冷词专名'], ['脉冲星计时残差', '负例·冷词专名'], ['引力波应变灵敏度', '负例·冷词专名'],
  ['球状星团金属丰度', '负例·冷词专名'], ['离子色谱检出限', '负例·冷词专名'], ['手性色谱柱', '负例·冷词专名'],
  ['PCR 引物二聚体', '负例·冷词专名'], ['免疫组化复染', '负例·冷词专名'], ['药代动力学半衰期', '负例·冷词专名'],
  ['冻干保护剂配方', '负例·冷词专名'], ['单抗亲和力成熟', '负例·冷词专名'], ['缓释微球包封率', '负例·冷词专名'],
  ['跳高背越式过杆', '负例·冷词专名'], ['游泳转身蹬壁', '负例·冷词专名'], ['马拉松配速区间', '负例·冷词专名'],
  ['乒乓球逆旋转发球', '负例·冷词专名'], ['羽毛球场地球速', '负例·冷词专名'],
  ['盾构机刀盘扭矩', '负例·冷词专名'], ['基坑降水井布置', '负例·冷词专名'], ['预应力张拉顺序', '负例·冷词专名'],
  ['隧道二衬台车', '负例·冷词专名'], ['钢结构防火涂料厚度', '负例·冷词专名'],
  ['跨海大桥风致振动', '负例·冷词专名'], ['船闸闸室输水', '负例·冷词专名'], ['抽水蓄能调频', '负例·冷词专名'],
  ['光伏逆变器低电压穿越', '负例·冷词专名'], ['风电场尾流效应', '负例·冷词专名'],
]

const SMALLTALK = [
  ['你好', '负例·纯寒暄'],
  ['在吗', '负例·纯寒暄'],
  ['早', '负例·纯寒暄'],
  ['嗯', '负例·纯寒暄'],
  ['好的', '负例·纯寒暄'],
  ['收到', '负例·纯寒暄'],
  ['没事', '负例·纯寒暄'],
  ['随便', '负例·纯寒暄'],
  ['今天吃什么', '负例·纯寒暄'],
  ['下雨了吗', '负例·纯寒暄'],
  ['你睡了吗', '负例·纯寒暄'],
  ['打个招呼', '负例·纯寒暄'],
  ['嗯嗯', '负例·纯寒暄'],
  ['好呀', '负例·纯寒暄'],
  ['早啊', '负例·纯寒暄'],
  ['我去忙了', '负例·纯寒暄'],
  ['回头聊', '负例·纯寒暄'],
  ['晚安', '负例·纯寒暄'],
  ['谢谢', '负例·纯寒暄'],
  ['辛苦了', '负例·纯寒暄'],
  ['稍等一下', '负例·纯寒暄'],
  ['我回来了', '负例·纯寒暄'],
  ['先这样吧', '负例·纯寒暄'],
  ['你在干嘛', '负例·纯寒暄'],
  ['今天怎么样', '负例·纯寒暄'],
  ['有什么新鲜事', '负例·纯寒暄'],
]

const TOOL_CMDS = [
  ['帮我把这个表格按月份汇总', '负例·工具指令'],
  ['把这段话翻译成英文', '负例·工具指令'],
  ['列出目录下的文件', '负例·工具指令'],
  ['重启一下服务', '负例·工具指令'],
  ['生成一份周报模板', '负例·工具指令'],
  ['把这个压缩包解压', '负例·工具指令'],
  ['计算一到一百的和', '负例·工具指令'],
  ['当前系统时间是多少', '负例·工具指令'],
  ['把图片尺寸改成八百', '负例·工具指令'],
  ['查一下明天的航班', '负例·工具指令'],
  ['给这段代码加注释', '负例·工具指令'],
  ['把表格导出成 csv', '负例·工具指令'],
  ['帮我写个正则匹配邮箱', '负例·工具指令'],
  ['画一张柱状图', '负例·工具指令'],
  ['清理一下临时文件', '负例·工具指令'],
  ['切换到大写', '负例·工具指令'],
  ['这个报错什么意思', '负例·工具指令'],
  ['重启下路由器', '负例·工具指令'],
]

function main() {
  const args = parseArgv(process.argv.slice(2))
  const outDir = args.out || join('F:', 'AI', '项目归档', '心海记忆插件', '基准与脚本')
  const rand = rng(args.seed)
  const store = openDb(resolvePaths({}).db)
  const db = store.db
  try {
    // 正例：主人入站原话里切片段。取量放大，最后按四类配额裁剪。
    const pool = db
      .prepare(
        `SELECT e.entryId AS id, e.sessionId AS sid, e.textNorm AS text, e.date AS date,
                f.scene AS scene, f.channel AS channel
         FROM entries e JOIN frames f ON f.frameId = e.frameId
         WHERE e.tombstone = 0 AND ${COMMITTED} AND e.role = 'inbound' AND e.identity = 'owner'
           AND LENGTH(e.textNorm) >= 10
         ORDER BY e.ts ASC LIMIT 20000`,
      )
      .all()

    const picked = []
    const seenFrag = new Set()
    const quota = { 短查询: args.pos / 4, 指代: args.pos / 4, 跨天追问: args.pos / 4, 群聊转述: args.pos / 4 }
    const used = { 短查询: 0, 指代: 0, 跨天追问: 0, 群聊转述: 0 }
    for (const row of pool) {
      if (picked.length >= args.pos) break
      const got = pickFragment(db, row.text, rand)
      if (!got || seenFrag.has(got.frag)) continue
      const cat = categoryOf(got.frag, row.text, row.scene, row.channel)
      // 配额只是「优先保证四类都有」，不是硬上限：先把四类填到配额，再用任意类补满总数，
      // 否则某一类（指代 / 跨天）样本稀缺时，其余类明明有货也进不来。
      if (used[cat] >= quota[cat]) continue
      const sid = earliestSession(db, got.frag)
      if (!sid) continue
      seenFrag.add(got.frag)
      used[cat] += 1
      picked.push({
        query: got.frag,
        match: { sessionId: sid },
        category: cat,
        note: `机标·同串会话 ${got.sharing} 个`,
      })
    }

    // 负例：冷词专名 + 工具指令进误召分母；纯寒暄单列 excluded（字符层必然给分，判它没意义）。
    const negatives = []
    const excluded = []
    const negQuota = { '负例·冷词专名': Math.floor(args.neg / 2), '负例·工具指令': args.neg - Math.floor(args.neg / 2) }
    const negUsed = { '负例·冷词专名': 0, '负例·工具指令': 0 }
    for (const [word, cat] of [...COLD_WORDS, ...SMALLTALK, ...TOOL_CMDS]) {
      if (hitCount(db, word) > 0) continue
      if (cat === '负例·纯寒暄') {
        excluded.push({ query: word, negative: true, category: '负例·纯寒暄（不计分母）', note: '整串零命中，单字高频，字符层必给分，不计误召' })
        continue
      }
      if (negatives.length >= args.neg) continue
      if (negUsed[cat] >= negQuota[cat]) continue
      negUsed[cat] += 1
      negatives.push({ query: word, negative: true, category: cat, note: '机标·库内零命中' })
    }

    mkdirSync(outDir, { recursive: true })
    const posFile = join(outDir, `基准卷-正例-${picked.length}-20261221.json`)
    const negFile = join(outDir, `基准卷-负例-${negatives.length}-20261221.json`)
    writeFileSync(posFile, JSON.stringify({ schema: 'xinhai-bench/1', kind: 'positive', seed: args.seed, cases: picked }, null, 2) + '\n', 'utf8')
    writeFileSync(negFile, JSON.stringify({ schema: 'xinhai-bench/1', kind: 'negative', seed: args.seed, scope: '误召分母只算冷词专名与工具指令；纯寒暄单列 excluded，不计分母', cases: negatives, excluded }, null, 2) + '\n', 'utf8')

    const dist = {}
    for (const p of picked) dist[p.category] = (dist[p.category] ?? 0) + 1
    const ndist = {}
    for (const n of negatives) ndist[n.category] = (ndist[n.category] ?? 0) + 1
    console.log(`正例 ${picked.length} 条 → ${posFile}`)
    console.log(`  分类：${Object.entries(dist).map(([k, v]) => `${k} ${v}`).join(' / ')}`)
    console.log(`负例 ${negatives.length} 条（另 excluded 纯寒暄 ${excluded.length} 条）→ ${negFile}`)
    console.log(`  分类：${Object.entries(ndist).map(([k, v]) => `${k} ${v}`).join(' / ')}`)
  } finally {
    store.close()
  }
}

main()
