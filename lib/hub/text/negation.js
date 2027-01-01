/**
 * negation.js —— T-04 否定邻域软降权（纯函数，不碰库、不改召回、不硬滤）。
 *
 * 只在开关 negationDownweightEnabled 打开时由 score.js 调用：
 *   1) 在查询与候选正文里找否定提示词（不 / 没 / 无 / 非 / 别 / 未 / 莫 / 勿 / 甭 / 毋 / 否 及常见复合词）；
 *   2) 提示词向后最多 NEGATION_WINDOW 个字母/数字/汉字为邻域（标点空白即断句），
 *      词项每次出现落在几个否定提示词的邻域内 -> 奇数次为否定、偶数次为肯定（双否定抵消）；
 *   3) 同一条查询词在查询与候选中的极性相反时记一次 mismatch；
 *      降权 = lambda × mismatch / compared，只压排序分，不碰 gateScore / 召回 / 硬删。
 *
 * 保守边界：
 *   - 例外词（不断 / 特别 / 非常 / 无论 …）与 A-不-A 反复问句（喜不喜欢）先掩码，不算否定；
 *   - 提示词本身（没有 / 别 …）不作为普通词项比较极性，避免把否定词本身错杀；
 *   - A-不-A 中的词项记中性跳过；同一词项在同一侧既肯定又否定时记歧义跳过；
 *   - 反讽 / 反问语气一版不碰。
 */

export const NEGATION_DEMOTE_LAMBDA = 0.35
const NEGATION_WINDOW = 6
const NEGATION_TAG_MISMATCH = '否定相左'

// 复合提示词写在单字之前（正则左侧优先），避免「没有」被拆成「没」+「有」两个提示。
const CUE_RE = /没有|没能|无法|无从|无须|无需|毫无|并无|全无|并非|绝非|而非|尚未|还未|并未|仍未|休想|休要|休得|否定|否认|否决|[不没无非别未莫勿甭毋否]/gu
const CUE_CHAR_RE = /[不没无非别未莫勿甭毋否休]/u
const ALLOWED_RE = /[\p{L}\p{N}_]/u

// 先掩码：这些词里的提示字不表否定（或虽含提示字但不否定后邻域），免得误伤正例。
const EXCEPTIONS = [
  // 「不」开头 / 含「不」但后邻域不随之取反
  '不断', '不停', '不时', '不禁', '不由得', '忍不住', '情不自禁', '不由得',
  '了不起', '对不起', '巴不得', '恨不得', '怪不得', '由不得', '了不得', '差不多', '不如', '不妨', '不免', '未免',
  '不过', '不然', '要不', '不少', '不错', '不赖', '不久',
  '不但', '不仅', '不只', '不止', '不光', '不单', '不惟', '不唯', '不胜', '不乏', '不约而同', '不由自主', '不啻',
  // 「无」在非否定用法里
  '无比', '无限', '无奈', '无疑', '无妨', '无论', '不论', '不管', '无意中', '无意', '无数', '无线',
  // 「非」在非常 / 除非 / 非但等词里
  '非常', '非凡', '除非', '非但', '是非', '莫非', '莫过于', '莫如', '莫若', '非洲', '非要', '莫大', '莫名',
  // 「未」在「未来」里
  '未来',
  // 「没」在淹没 / 没准等词里
  '淹没', '埋没', '沉没', '出没', '没收', '没落', '没准', '没准儿',
  // 「别」在特别 / 别人 / 区别等词里
  '特别', '别人', '别的', '别处', '别样', '别致', '别称', '告别', '分别', '区别', '个别',
  '类别', '性别', '级别', '识别', '鉴别', '辨别', '离别', '送别', '道别', '惜别', '别墅',
  '别名', '别号', '别字', '别针', '别册', '别开生面', '别具一格', '别具匠心', '别出心裁', '别无二致', '别来无恙', '别有一番',
  // 其他常见非否定字面
  '没问题', '没关系', '没错', '没事',
  // 疑问 / 选择问与转折类：不是对后接命题的否定（否则「是否喜欢」会把喜欢误标否定）
  '是否', '能否', '可否', '与否', '否则',
]

function escapeRegExp(s) {
  return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
}

const EXCEPTION_RE = new RegExp(
  [...new Set(EXCEPTIONS)].sort((a, b) => b.length - a.length).map(escapeRegExp).join('|'),
  'gu',
)
const ANOTA_PAIR_RE = /([\p{Script=Han}]{2})[不没]\1/gu
const ANOTA_SINGLE_RE = /([\p{Script=Han}])[不没]\1/gu

function parseWindow(value) {
  const n = Number(value)
  if (!Number.isFinite(n)) return NEGATION_WINDOW
  return Math.max(0, Math.min(32, Math.trunc(n)))
}

function parseLambda(value) {
  const n = Number(value)
  if (!Number.isFinite(n)) return NEGATION_DEMOTE_LAMBDA
  return Math.max(0, Math.min(1, n))
}

/** 把例外词与 A-不-A 区间掩成 NUL（不改变长度）；返回掩码全文与中性的 A-不-A 区间。 */
function maskNonNegation(text) {
  const masked = text.split('')
  const neutral = []
  for (const re of [ANOTA_PAIR_RE, ANOTA_SINGLE_RE]) {
    re.lastIndex = 0
    let m
    while ((m = re.exec(text))) {
      const start = m.index
      const end = start + m[0].length
      neutral.push([start, end])
      for (let i = start; i < end; i++) masked[i] = '\0'
    }
  }
  EXCEPTION_RE.lastIndex = 0
  let m
  while ((m = EXCEPTION_RE.exec(text))) {
    const start = m.index
    const end = start + m[0].length
    for (let i = start; i < end; i++) masked[i] = '\0'
  }
  return { masked: masked.join(''), neutral }
}

/**
 * 分析一段文本的否定提示词及各自邻域（纯函数、同输入同输出）。
 * @param {string} text
 * @param {{window?:number}} [opts]
 * @returns {{text:string, cues:{cue:string,index:number,end:number,scopeEnd:number}[], neutral:[number,number][]}}
 */
export function analyzeNegation(text, opts = {}) {
  const raw = String(text ?? '').toLowerCase()
  const window = parseWindow(opts.window)
  if (!CUE_CHAR_RE.test(raw)) return { text: raw, cues: [], neutral: [] }
  const { masked, neutral } = maskNonNegation(raw)
  const cues = []
  CUE_RE.lastIndex = 0
  let m
  while ((m = CUE_RE.exec(masked))) {
    const index = m.index
    const end = index + m[0].length
    let scopeEnd = end
    let taken = 0
    while (scopeEnd < raw.length && taken < window && ALLOWED_RE.test(raw[scopeEnd])) {
      scopeEnd += 1
      taken += 1
    }
    cues.push({ cue: raw.slice(index, end), index, end, scopeEnd })
    if (m[0].length === 0) CUE_RE.lastIndex += 1 // 防御：空匹配不可前进
  }
  return { text: raw, cues, neutral }
}

function overlapsNeutral(start, end, neutral) {
  for (const [s, e] of neutral) {
    if (start < e && end > s) return true
  }
  return false
}

/**
 * 一个词项在某一侧文本里的极性：
 *   none（没出现 / 只出现在提示词内部/A-不-A 中性区）、content（普通出现）、ambiguous（同侧多处极性相左）。
 * @returns {{kind:'none'|'content'|'ambiguous', negated:boolean, occurrences:number}}
 */
export function termPolarity(analysis, term) {
  const t = String(term ?? '').toLowerCase()
  if (!t || !analysis || typeof analysis.text !== 'string') {
    return { kind: 'none', negated: false, occurrences: 0 }
  }
  const { text, cues, neutral } = analysis
  const states = new Set()
  let occurrences = 0
  let from = 0
  while (from <= text.length - t.length) {
    const start = text.indexOf(t, from)
    if (start < 0) break
    from = start + 1
    const end = start + t.length
    if (overlapsNeutral(start, end, neutral)) continue
    let insideCue = false
    for (const c of cues) {
      if (start >= c.index && end <= c.end) { insideCue = true; break }
    }
    if (insideCue) continue
    let negCount = 0
    for (const c of cues) {
      if (start >= c.index && start < c.scopeEnd) negCount += 1
    }
    states.add((negCount % 2) === 1)
    occurrences += 1
  }
  if (occurrences === 0) return { kind: 'none', negated: false, occurrences: 0 }
  if (states.size > 1) return { kind: 'ambiguous', negated: false, occurrences }
  return { kind: 'content', negated: states.has(true), occurrences }
}

function zeroAlignment() {
  return { penalty: 0, mismatch: 0, compared: 0, tag: '', queryNegCandPos: 0, queryPosCandNeg: 0 }
}

/**
 * 查询 ↔ 候选同词极性对照：仅对查询侧打分实词中、两侧都以普通内容出现的词计 compared；
 * 极性相反（含双否定后的净极性）计 mismatch；任一侧歧义则跳过该词。
 * @param {string} queryText 归一后的查询文本（query.norm）
 * @param {string[]} queryTerms 参与打分的查询实词（scoreTerms）
 * @param {string} candText 候选归一正文（cand.textNorm）
 * @param {{window?:number, lambda?:number}} [opts]
 */
export function negationAlignment(queryText, queryTerms, candText, opts = {}) {
  const window = parseWindow(opts.window)
  const lambda = parseLambda(opts.lambda)
  const q = analyzeNegation(queryText, { window })
  const c = analyzeNegation(candText, { window })
  if (q.cues.length === 0 && c.cues.length === 0) return zeroAlignment()
  let compared = 0
  let mismatch = 0
  let queryNegCandPos = 0
  let queryPosCandNeg = 0
  const seen = new Set()
  for (const term of queryTerms ?? []) {
    const key = String(term ?? '')
    if (!key || seen.has(key)) continue
    seen.add(key)
    const qp = termPolarity(q, key)
    if (qp.kind !== 'content') continue
    const cp = termPolarity(c, key)
    if (cp.kind !== 'content') continue
    compared += 1
    if (qp.negated === cp.negated) continue
    mismatch += 1
    if (qp.negated) queryNegCandPos += 1
    else queryPosCandNeg += 1
  }
  if (compared === 0 || mismatch === 0 || lambda <= 0) {
    return { ...zeroAlignment(), compared }
  }
  const penalty = Math.max(0, Math.min(1, lambda * (mismatch / compared)))
  const dirs = []
  if (queryNegCandPos > 0) dirs.push('查询否定·候选肯定')
  if (queryPosCandNeg > 0) dirs.push('查询肯定·候选否定')
  return {
    penalty,
    mismatch,
    compared,
    tag: penalty > 0 ? `${NEGATION_TAG_MISMATCH}：${dirs.join('，')}` : '',
    queryNegCandPos,
    queryPosCandNeg,
  }
}
