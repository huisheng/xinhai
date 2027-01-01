import '../support/hub-store.mjs'
/**
 * T-174：整句纯寒暄并进泛词停用。
 *
 * 口径：纯寒暄整句（负例卷 excluded 九条 + 生成器全部寒暄条目）在 normalize 后
 * 按整句精确识别（容忍尾部语气词），由 score.js 沿用 noScoreTerms 分支让全部分量
 * 与 gateScore 归零；不改召回词表、不把单字 / 双字塞进泛词表。
 * 同时锁住：带实质内容的相近句不误杀、genericTermStopEnabled=false 回旧行为。
 */

import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { DEFAULTS } from '../lib/store/config.js'
import { prepareQuery } from '../lib/hub/text/query.js'
import { scoreCandidate } from '../lib/hub/scan/score.js'
import { isGenericTerm, isPureSmallTalk, isGenericTaskCommand, GENERIC_TERMS } from '../lib/hub/text/generic-terms.js'
import { search } from '../lib/hub/scan/exact.js'
import { openDb } from '../lib/store/raw/db/db.js'
import { parseSession } from '../lib/store/hinge/process/parse.js'
import { ingestSession } from '../lib/store/hinge/index.js'

/** make-bench-cases.mjs 的 SMALLTALK 全表（26 条，含负例卷 excluded 九条）。 */
const REQUIRED_SMALLTALK = [
  '你好', '在吗', '早', '嗯', '好的', '收到', '没事', '随便',
  '今天吃什么', '下雨了吗', '你睡了吗', '打个招呼', '嗯嗯', '好呀', '早啊',
  '我去忙了', '回头聊', '晚安', '谢谢', '辛苦了', '稍等一下', '我回来了',
  '先这样吧', '你在干嘛', '今天怎么样', '有什么新鲜事',
]

/** 负例卷 excluded 的九条纯寒暄。 */
const NINE_EXCLUDED = [
  '今天吃什么', '下雨了吗', '你睡了吗', '早啊', '回头聊',
  '稍等一下', '先这样吧', '今天怎么样', '有什么新鲜事',
]

const ON = { ...DEFAULTS.features }
const OFF = { ...DEFAULTS.features, genericTermStopEnabled: false }

function termsOf(q) {
  return [...new Set([...q.allTerms, ...q.contentTerms, ...q.entityTerms, ...q.phrases])]
}

function richStats(terms) {
  return {
    N: 12,
    avgLen: 40,
    idf: new Map(terms.map((t, i) => [t, 1.2 + (i % 3) * 0.15])),
  }
}

/** 在该查询全部词项 / 字符 / 短语上都命中的候选：含 tf、首句、实体集合与旧回声字段（F-05 起忽略）。 */
function richCand(raw, q) {
  const terms = termsOf(q)
  return {
    entryId: `cand:${raw}`,
    textNorm: `${raw} ${raw}`,
    firstSentence: raw,
    identity: 'owner',
    chars: raw.length * 2,
    tfMap: new Map(terms.map((t) => [t, 4])),
    entitySet: new Set([...q.entityTerms, raw]),
    recallBoost: 0.8,
  }
}

test('T-174 整句识别：覆盖生成器全部 26 条纯寒暄（含 excluded 九条）与语气词 / 标点变体', () => {
  assert.equal(REQUIRED_SMALLTALK.length, 26)
  for (const raw of REQUIRED_SMALLTALK) {
    assert.equal(isPureSmallTalk(raw), true, `整句应识别为纯寒暄：${raw}`)
    assert.equal(prepareQuery(raw).smallTalk, true, `prepareQuery 应挂 smallTalk：${raw}`)
  }
  for (const raw of ['早啊！', '今天吃什么？', '在 吗', '好的呀', '先这样吧~', '晚安啦', '你好，在吗？', 'HELLO！', '嗯嗯嗯', '早上好', '回头聊吧']) {
    assert.equal(isPureSmallTalk(raw), true, `标点 / 全半角 / 语气词变体应识别：${raw}`)
    assert.equal(prepareQuery(raw).smallTalk, true, `变体应挂 smallTalk：${raw}`)
  }
})

test('T-174 谨慎口径：带实质内容的相近句与裸词绝不误杀', () => {
  const substantive = [
    '早啊，昨天的方案发我',
    '今天怎么样处理这个报错',
    '谢谢你的方案',
    '谢谢你的方案啊',
    '谢谢你的方案，辛苦了',
    '今天的方案发我',
    '早上的会议纪要',
    '回头把方案发我',
    '先这样处理这个报错',
    '下雨了吗 明天要带伞吗',
    '你睡了吗 明天还要上班',
    '晚安 明天见',
    '辛苦了 这次发布',
    '打个招呼 然后说方案',
    '你好，帮我查一下方案',
    '好的，方案发我',
    '收到，方案发我',
    '没事，方案发我',
    '随便，方案发我',
    '在吗，方案发我',
    '今天吃什么 方案里写了',
    '帮我看看今天吃什么比较好',
    '今天', '回头', '下雨', '方案', '早会', '晚饭', '知道', '明白',
  ]
  for (const raw of substantive) {
    assert.equal(isPureSmallTalk(raw), false, `带实质内容 / 裸词不应判纯寒暄：${raw}`)
    assert.equal(prepareQuery(raw).smallTalk, false, `prepareQuery 不应挂 smallTalk：${raw}`)
  }
})

test('T-174 不污染泛词表：单字 / 双字寒暄词不进 GENERIC_TERMS', () => {
  for (const w of ['早', '啊', '谢谢', '回头', '今天', '下雨', '睡', '晚安', '回头聊', '今天吃什么', '辛苦了']) {
    assert.equal(GENERIC_TERMS.has(w), false, `GENERIC_TERMS 不应新增：${w}`)
    assert.equal(isGenericTerm(w), false, `isGenericTerm 应仍为 false：${w}`)
  }
})

test('T-174 九条 excluded：候选 tf / 首句 / 实体全命中时所有打分分量与 gateScore 归零（历史回声无效）', () => {
  for (const raw of NINE_EXCLUDED) {
    const q = prepareQuery(raw)
    assert.equal(q.smallTalk, true, raw)
    assert.ok(q.contentTerms.length > 0, `仍有内容词、不靠空内容词早退：${raw}`)
    const cand = richCand(raw, q)
    const s = scoreCandidate(cand, q, richStats(termsOf(q)), { features: ON })
    assert.equal(s.gateScore, 0, `gateScore 应归零：${raw}`)
    assert.equal(s.score, 0, `排序分也应归零：${raw}`)
    assert.equal(s.bm25, 0, `bm25：${raw}`)
    assert.equal(s.relevance, 0, `relevance：${raw}`)
    assert.equal(s.trigram, 0, `trigram：${raw}`)
    assert.equal(s.tag, 0, `tag：${raw}`)
    assert.equal(s.tagN, 0, `tagN：${raw}`)
    assert.equal(s.entityBoost, 0, `entityBoost：${raw}`)
    assert.equal(s.entityN, 0, `entityN：${raw}`)
    assert.equal(s.phraseRaw, 0, `phraseRaw：${raw}`)
    assert.equal(s.phraseN, 0, `phraseN：${raw}`)
    assert.equal(s.baseHits, 0, `baseHits：${raw}`)
    assert.equal(s.synHits, 0, `synHits：${raw}`)
    assert.equal(s.queryTermN, 0, `queryTermN：${raw}`)
    assert.equal(s.recallBoost, 0, `F-05：历史回声字段恒 0：${raw}`)
    assert.equal(s.cover, 1, `覆盖率分母剔空记 1：${raw}`)
    // F-05：旧宿主若仍传 recallBoostBase，整个结果也不得有任何变化。
    const withBase = scoreCandidate(cand, q, richStats(termsOf(q)), { features: ON, recallBoostBase: 0.5 })
    assert.deepEqual(withBase, s, `旧 recallBoostBase 不再改任何字段：${raw}`)
  }
})

test('T-174 扩展：通用即时任务 / 系统口令整句识别，带回忆线索不误杀', () => {
  const commands = [
    '帮我把这个表格按月份汇总', '把这段话翻译成英文', '列出目录下的文件', '重启一下服务',
    '生成一份周报模板', '把这个压缩包解压', '计算一到一百的和', '当前系统时间是多少',
    '把图片尺寸改成八百', '查一下明天的航班', '把表格导出成 csv', '帮我写个正则匹配邮箱',
    '画一张柱状图', '清理一下临时文件', '切换到大写', '重启下路由器', '现在几点了？',
  ]
  for (const raw of commands) {
    assert.equal(isGenericTaskCommand(raw), true, `应识别为通用即时任务 / 系统口令：${raw}`)
    assert.equal(prepareQuery(raw).genericTask, true, `prepareQuery 应挂 genericTask：${raw}`)
  }
  const memoryQueries = [
    '你的那个路径里面的文件', '下有个托儿所文件', '不能直接列出你所有的私聊',
    '把上一轮的对话又发了一边', '写进去你说的这个你不记得', '帮我翻译一下她昨天说的话',
    '把我们的方案汇总一下', '系统提示你过去多长时间你', '已经能看出人在看时间的意',
    '帮我查一下之前的会议记录', '现在几点开始讨论的方案',
  ]
  for (const raw of memoryQueries) {
    assert.equal(isGenericTaskCommand(raw), false, `带回忆线索不应判通用口令：${raw}`)
    assert.equal(prepareQuery(raw).genericTask, false, `prepareQuery 不应挂 genericTask：${raw}`)
  }
})

test('T-174 扩展：通用口令整句打分归零，关开关恢复旧路径', () => {
  for (const raw of ['列出目录下的文件', '当前系统时间是多少']) {
    const q = prepareQuery(raw)
    assert.equal(q.genericTask, true, raw)
    const cand = richCand(raw, q)
    const s = scoreCandidate(cand, q, richStats(termsOf(q)), { features: ON })
    assert.equal(s.gateScore, 0, `gateScore 应归零：${raw}`)
    assert.equal(s.score, 0, `排序分也应归零：${raw}`)
    const old = scoreCandidate(cand, q, richStats(termsOf(q)), { features: OFF })
    assert.ok(old.gateScore > 0, `关开关后旧路径应给判定分：${raw}`)
  }
})

test('T-174 genericTermStopEnabled=false 回旧行为：纯寒暄照旧有分、可过门', () => {
  for (const raw of NINE_EXCLUDED) {
    const q = prepareQuery(raw)
    assert.equal(q.smallTalk, true, '识别标记仍挂着，是否生效由开关决定')
    const cand = richCand(raw, q)
    const s = scoreCandidate(cand, q, richStats(termsOf(q)), { features: OFF })
    assert.ok(s.gateScore > 0, `关开关后旧路径应给判定分：${raw}`)
    assert.ok(s.bm25 > 0, `关开关后 BM25 词集照旧：${raw}`)
    assert.ok(s.tagN > 0, `关开关后 tag 照旧：${raw}`)
  }
  // 够长的句子在旧路径下三元组 / 整段短语 / 实体分量也应照旧给分。
  const q = prepareQuery('今天吃什么')
  const s = scoreCandidate(richCand('今天吃什么', q), q, richStats(termsOf(q)), { features: OFF })
  assert.ok(s.trigram > 0, '关开关后三元组照旧')
  assert.ok(s.phraseRaw > 0, '关开关后 phraseRaw 照旧')
  assert.ok(s.phraseN > 0, '关开关后 phraseN 照旧')
  assert.ok(s.entityBoost > 0, '关开关后实体命中照旧')
})

test('T-174 合成库端到端：九条纯寒暄默认 search 最终 0 命中，关开关旧路径能命中', () => {
  const tmp = mkdtempSync(join(tmpdir(), 'xinhai-t174-'))
  const opened = openDb(join(tmp, 'frames.db'))
  try {
    const db = opened.db
    const TS = 1733452800000
    const line = (obj) => JSON.stringify(obj)
    const seedOne = (id, userText, assistantText, ts = TS) => {
      const text = [
        line({ type: 'session', id, createdAt: ts, cwd: 'C:/x', agentPreset: 'desktop', data: {} }),
        line({ type: 'turn/start', seq: 1, time: ts, data: { turn: 1 } }),
        line({ type: 'user/message', seq: 2, time: ts + 1000, data: { source: { kind: 'user' }, content: [{ type: 'text', text: userText }] } }),
        line({ type: 'assistant/message', seq: 4, time: ts + 2000, data: { turn: 1, message: { content: [{ type: 'text', text: assistantText }] } } }),
      ].join('\n')
      ingestSession(db, parseSession(text, { id }))
    }
    // 每条纯寒暄原话都进库，候选池里确实有含这些高频字的条目。
    NINE_EXCLUDED.forEach((raw, i) => seedOne(`s-smalltalk-${i}`, raw, '好的'))
    seedOne('s-plan', '早啊，昨天的方案发我', '方案在附件里，今天怎么样处理这个报错也写进去了。谢谢你的方案。', TS + 100000)

    for (const raw of NINE_EXCLUDED) {
      const res = search(db, raw, { features: ON })
      assert.equal(res.hits.length, 0, `纯寒暄默认应 0 命中：${raw}`)
      assert.equal(res.total, 0, `纯寒暄 total 应为 0：${raw}`)
      assert.equal(res.relaxed, false, `纯寒暄不应走放宽轮：${raw}`)
      if (res.internals) {
        for (const s of res.internals.scoredAll) assert.equal(s.gateScore, 0, `候选判定分应全 0：${raw}`)
      }
    }

    // 同一合成库里带实质内容的相近句仍然照常命中，排除「库空所以零命中」。
    const plan = search(db, '方案', { features: ON })
    assert.ok(plan.hits.length > 0, '实质查询「方案」应能命中')

    // 关开关回旧行为：同样的库、同样的纯寒暄查询，按旧路径可召回。
    const old = search(db, '今天吃什么', { features: OFF })
    assert.ok(old.hits.length > 0, '关开关后「今天吃什么」应按旧路径命中')
  } finally {
    opened.db?.close?.()
    rmSync(tmp, { recursive: true, force: true })
  }
})
