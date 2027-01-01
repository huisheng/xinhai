/**
 * quote.js —— 原话精确入口的三级归一（查询侧，2026-12-24 定）。
 *
 * 与入库归一（store/hinge/derive/normalize.js 的 normalizeText）是两套，互不影响：
 *   - 入库那套写 textNorm，倒排 / trigram / 实体都挂在它上面，一个字不能动；
 *   - 这套只在查原话时用，两侧（库侧每行、查询片段）跑同一套，再逐字比。
 *
 * 三级口径（见《缺口二-原话精确入口-讨论备案》§三.4）：
 *   一 = 原值，什么都不做；
 *   二 = 压空白：去 \r，空格 / 制表 / 全角空格 / **换行**一并压成一个空格，去首尾；
 *   三 = 二级 + 全角字母数字转半角 + Unicode NFC + 去全角断句符（，。、；！？…）。
 *
 * 三级**不动**：冒号（：:）、引号、括号、破折号——这几类标结构不标断句，去掉会改语法；
 * 半角标点一个都不动——半角 `.` 与小数点是同一个字符，只去句末的点做不到，
 * 守不住就等于 `3.5` 命中 `35`。代价是 `hello, world` 与 `hello world` 判成不同，认这个。
 */

/** 二级：空白折叠。比入库那套多压换行（单个 \n 也压成空格）——那条洞就是二级要补的。 */
export function foldSpace(text) {
  return String(text ?? '')
    .replace(/\r/g, '')
    .replace(/[ \t　\n]+/g, ' ')
    .trim()
}

/** 全角字母数字：Ａ-Ｚ ａ-ｚ ０-９。转半角只减 0xFEE0，不动其他全角字符。 */
const FULLWIDTH_ALNUM = /[\uFF21-\uFF3A\uFF41-\uFF5A\uFF10-\uFF19]/g

/** 三级去的那一组：只有全角断句符。 */
const BREAK_PUNCT = /[，。、；！？…]/g

/** 三级在二级结果上继续做的那两步（拆出来，免得逐行时把空白折两遍）。 */
function looseFrom(spaced) {
  return String(spaced ?? '')
    .replace(FULLWIDTH_ALNUM, (c) => String.fromCharCode(c.charCodeAt(0) - 0xFEE0))
    .normalize('NFC')
    .replace(BREAK_PUNCT, '')
}

/** 三级完整归一（外部要用时走这个）。 */
export function foldLoose(text) {
  return looseFrom(foldSpace(text))
}

/** 三级的一句话说法：命中哪级就按哪级说，不许混成「命中」。 */
export const QUOTE_LEVEL_SAY = Object.freeze({
  1: '逐字命中',
  2: '空白不同，文字一致',
  3: '标点或字形不同，文字一致',
})

/**
 * 查询片段预折叠：三级一次算好，逐行比时不再重复算。
 * @param {string} raw
 * @returns {{raw:string, spaced:string, loose:string}}
 */
export function prepareFragment(raw) {
  const text = String(raw ?? '')
  const spaced = foldSpace(text)
  return { raw: text, spaced, loose: looseFrom(spaced) }
}

/**
 * 单行比对：返回命中的**最窄**一级（1 / 2 / 3），未命中 0。
 *
 * 顺序从窄到宽，先中先返回——所以"逐字命中"永远是 1，不会被更宽的级盖掉。
 * 空白归一后的片段可能变空（片段只有空白），归一后的片段也可能是空串（片段只有全角断句符）：
 * 空串一律不参与比，否则 "" 会命中任何一行。
 *
 * @param {string} text 库侧原文（entries.text，不是 textNorm）
 * @param {{raw:string, spaced:string, loose:string}} frag prepareFragment 的结果
 * @returns {0|1|2|3}
 */
export function matchLevel(text, frag) {
  if (!frag) return 0
  const raw = String(text ?? '')
  if (frag.raw && raw.includes(frag.raw)) return 1
  const spaced = foldSpace(raw)
  if (frag.spaced && spaced.includes(frag.spaced)) return 2
  if (frag.loose && looseFrom(spaced).includes(frag.loose)) return 3
  return 0
}
