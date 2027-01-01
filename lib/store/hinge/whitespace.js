/**
 * whitespace.js —— 户枢共享的空白折叠纯函数（不属四段，供加工与派生两段共用）。
 *
 * 只做入库归一里的空白折叠：CR 去掉、行内多空白压一、连续空行压成两个换行。
 */

/** 折叠空白：CR 去掉、行内多空白压一、连续空行压成两个换行。 */
export function collapseWhitespace(text) {
  return String(text ?? '')
    .replace(/\r/g, '')
    .replace(/[ \t　]+/g, ' ')
    .replace(/\n{3,}/g, '\n\n')
    .trim()
}
