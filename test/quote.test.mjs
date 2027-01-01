import '../support/hub-store.mjs'
/**
 * quote 单测：原话精确入口（缺口二 V1）。
 *
 * 覆盖《缺口二-原话精确入口-讨论备案》§六 验收判据 1–10：
 *   分级命中（一 / 二 / 三）、冒号不被吞、3.5≠35 与 -5≠5、字形归三级、扫 text 不扫 textNorm、
 *   跨行按二级、零命中、闸门按条数、闸门不误伤长句、受众门。
 */
import { test, before, after } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { openDb } from '../lib/store/raw/db/db.js'
import { parseSession } from '../lib/store/hinge/process/parse.js'
import { ingestSession } from '../lib/store/hinge/index.js'
import { runAction } from '../lib/hub/actions.js'
import { BudgetTracker } from '../lib/hub/budget.js'
import { buildAudience } from '../lib/hub/audience.js'
import { DEFAULTS } from '../lib/store/config.js'
import { foldSpace, foldLoose, matchLevel, prepareFragment } from '../lib/hub/text/quote.js'

let tmp
let db
let close

const TS = 1733452800000
const line = (obj) => JSON.stringify(obj)

/** 一个会话里塞多条用户消息，每条自成一轮。 */
function seedSession(id, texts, { cwd = 'c:/x' } = {}) {
  const parts = [line({ type: 'session', id, createdAt: TS, cwd, agentPreset: 'desktop', data: {} })]
  let t = TS
  texts.forEach((txt, i) => {
    parts.push(line({ type: 'turn/start', seq: i * 2 + 1, time: t, data: { turn: i + 1 } }))
    parts.push(
      line({
        type: 'user/message',
        seq: i * 2 + 2,
        time: t + 1000,
        data: { source: { kind: 'user' }, content: [{ type: 'text', text: txt }] },
      }),
    )
    t += 60000
  })
  return parseSession(parts.join('\n'), { id })
}

/** 跑一次 quote，给一份独立预算，免得多次调用互相吃额度。 */
function q(query, args = {}, cfg = {}) {
  const budget = new BudgetTracker(DEFAULTS.budget)
  return runAction(db, 'quote', { query, ...args }, budget, cfg)
}

before(() => {
  tmp = mkdtempSync(join(tmpdir(), 'xinhai-quote-'))
  const opened = openDb(join(tmp, 'q.db'))
  db = opened.db
  close = opened.close
  ingestSession(
    db,
    seedSession('quote-main', [
      '她说过那句，然后走了',
      '他说：我不去',
      '他说我不去',
      '这件事 3.5 就够了',
      '这件事 35 就够了',
      '偏移 -5 米',
      '偏移 5 米',
      '变量名 ＡＢＣ 先这样',
      '看 C:\\proj\\app.js 这个文件',
      '第一句在这里\n第二句在这里',
      '行了',
      '行了 就这样吧',
      '行了 我知道了',
      '行了 不用说了',
      '这台机器行了 收工',
    ]),
  )
})

after(() => {
  close?.()
  rmSync(tmp, { recursive: true, force: true })
})

// ── 归一单元本身 ────────────────────────────────────────────────

test('二级归一：单个换行也压成空格（入库那套不压，所以不能复用）', () => {
  assert.equal(foldSpace('第一句\n第二句'), '第一句 第二句')
  assert.equal(foldSpace('  多   空白  '), '多 空白')
  assert.equal(foldSpace('a\r\nb'), 'a b')
})

test('三级归一：去全角断句符、全角字母数字转半角，但冒号引号半角符号一律不动', () => {
  assert.equal(foldLoose('她说过那句，然后走了'), '她说过那句然后走了')
  assert.equal(foldLoose('ＡＢＣ'), 'ABC')
  // 冒号不能去：去掉就把引语变转述
  assert.equal(foldLoose('他说：我不去'), '他说：我不去')
  // 半角符号不能去：`3.5` 里的小数点去掉就成了 `35`
  assert.equal(foldLoose('3.5'), '3.5')
  assert.equal(foldLoose('-5'), '-5')
})

test('matchLevel：从窄到宽取最窄一级，空片段不参与比', () => {
  const frag = prepareFragment('她说过那句然后走了')
  assert.equal(matchLevel('她说过那句，然后走了', frag), 3)
  assert.equal(matchLevel('她说过那句然后走了', frag), 1)
  const onlyPunct = prepareFragment('，。')
  assert.equal(matchLevel('她说过那句，然后走了', onlyPunct), 0, '片段只有标点时归一后为空，不许命中任何一行')
})

// ── 验收 1：分级命中 ──────────────────────────────────────────

test('验收1a 原样片段：一级「逐字命中」', () => {
  const r = q('她说过那句，然后走了')
  assert.equal(r.ok, true)
  assert.equal(r.matched, 1)
  assert.equal(r.levels[1], 1)
  assert.match(r.text, /逐字命中/)
})

test('验收1b 去掉逗号：三级「标点或字形不同，文字一致」，且不许冒充逐字', () => {
  const r = q('她说过那句然后走了')
  assert.equal(r.matched, 1)
  assert.equal(r.levels[3], 1)
  assert.doesNotMatch(r.text, /逐字命中/)
  assert.match(r.text, /标点或字形不同/)
})

// ── 验收 5：冒号是结构标点，不许被三级吞掉 ──────────────────────

test('验收5 冒号差异必须判成不同：「他说我不去」不许命中「他说：我不去」', () => {
  const r = q('他说我不去')
  assert.equal(r.matched, 1, '只该命中库里那句本来就无冒号的')
  assert.equal(r.levels[1], 1)
  assert.doesNotMatch(r.text, /他说：我不去/, '带冒号那一条不许被三级捞出来')
})

// ── 验收 4：小数 / 负号 ────────────────────────────────────────

test('验收4 `3.5` 不得命中 `35`，`-5` 不得命中 `5`', () => {
  const a = q('3.5')
  assert.equal(a.matched, 1)
  assert.equal(a.levels[1], 1)
  assert.doesNotMatch(a.text, /这件事 35 就够了/)

  const b = q('-5')
  assert.equal(b.matched, 1)
  assert.equal(b.levels[1], 1)
  assert.doesNotMatch(b.text, /偏移 5 米/)
})

// ── 验收 6：字形归三级 ────────────────────────────────────────

test('验收6 全角原话用半角查：三级命中', () => {
  const r = q('变量名 ABC 先这样')
  assert.equal(r.matched, 1)
  assert.equal(r.levels[3], 1)
  assert.match(r.text, /标点或字形不同/)
})

// ── 验收 7：扫的是 text 不是 textNorm ─────────────────────────

test('验收7 含真实路径的原话召得回；用占位符查零命中（证明扫的是 text）', () => {
  const real = q('看 C:\\proj\\app.js 这个文件')
  assert.equal(real.matched, 1, '真实路径必须召得回')

  const masked = q('看 〈路径〉 这个文件')
  assert.equal(masked.matched, 0, 'textNorm 里的占位符不许被当原话查到')
})

// ── 验收 8：跨行按二级 ────────────────────────────────────────

test('验收8 库里跨行的原话，用打成一行的片段查：二级命中', () => {
  const r = q('第一句在这里 第二句在这里')
  assert.equal(r.matched, 1)
  assert.equal(r.levels[2], 1)
  assert.match(r.text, /空白不同，文字一致/)
})

// ── 验收 2：零命中 ────────────────────────────────────────────

test('验收2 库里没有的句子：零命中，不硬凑', () => {
  const r = q('这句库里绝对没有出现过')
  assert.equal(r.matched, 0)
  assert.match(r.text, /没有/)
  assert.doesNotMatch(r.text, /逐字命中/)
})

// ── 短片段不按字数排除 ─────────────────────────────────────────

test('短片段不被字数排除：「行了」能查到（它可能是决策或情绪转折）', () => {
  const r = q('行了', {}, { relevance: { quoteHitGate: 100 } })
  assert.ok(r.matched >= 5, `「行了」应命中多条，实际 ${r.matched}`)
})

// ── 验收 9/10：闸门 ───────────────────────────────────────────

test('验收9 命中条数超过闸门：不报级别，只报「都在」', () => {
  const r = q('行了', {}, { relevance: { quoteHitGate: 2 } })
  assert.equal(r.gated, true)
  assert.match(r.text, /都有/)
  assert.match(r.text, /不判是不是原话/)
  assert.doesNotMatch(r.text, /逐字命中|标点或字形不同/, '过闸时不许给级别')
})

test('验收10 长句命中唯一一条：正常报级别，不被闸门压成包含关系', () => {
  const r = q('她说过那句，然后走了', {}, { relevance: { quoteHitGate: 2 } })
  assert.equal(r.gated, false)
  assert.match(r.text, /逐字命中/)
})

// ── 验收 3：受众门 ────────────────────────────────────────────

test('验收3 同一句原话：主人侧查得到，外人侧在别的会话里查不到', () => {
  const owner = q('她说过那句，然后走了')
  assert.equal(owner.matched, 1)

  const guestAud = buildAudience({ side: 'guest', sessionId: 'qqb-g-999', scene: 'group', cwd: 'c:/x' })
  const guest = q('她说过那句，然后走了', { __audience: guestAud, cwd: 'c:/x' })
  assert.equal(guest.ok, true, `外人侧不该被目录门拒：${guest.note}`)
  assert.equal(guest.matched, 0, '外人侧在不相干会话里不该看到这条')
})

// ── 范围条件仍生效 ────────────────────────────────────────────

test('session 短号定位存在时范围收窄，不存在时明确报错', () => {
  const bad = q('她说过那句，然后走了', { session: '不存在的会话号' })
  assert.equal(bad.ok, false)
  assert.match(bad.note, /没有唯一匹配/)
})

// ── 取列收缩（T-取列）：只取判定与出口要用的列，结果不许变 ─────────────

test('取列收缩：hits 每条仍带判定与展示要用的字段，出口照旧', () => {
  const r = q('她说过那句，然后走了')
  assert.equal(r.matched, 1)
  const h = r.hits[0]
  for (const k of ['entryId', 'frameId', 'text', 'ts', 'date']) {
    assert.ok(h[k] !== undefined && h[k] !== null, `hits 缺字段 ${k}`)
  }
  assert.ok(h.identity || h.role, 'hits 缺身份标签（identity / role）')
  assert.match(r.text, /她说过那句/)
})

test('取列收缩后外人侧仍能判可见性：userId / mentionedUserIds 没被裁掉', () => {
  const guestAud = buildAudience({ side: 'guest', sessionId: 'qqb-g-999', scene: 'group', cwd: 'c:/x' })
  const r = q('她说过那句，然后走了', { __audience: guestAud, cwd: 'c:/x' })
  assert.equal(r.ok, true, `外人侧不该抛错：${r.note}`)
  assert.equal(r.matched, 0, '外人侧仍看不到别的会话的条目')
})
