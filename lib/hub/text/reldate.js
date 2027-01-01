/**
 * reldate.js —— 出口期的相对日期内联注记（T-44 整套；承接 T-118 ③）。
 *
 * 旧条目里写的是「昨天」「下周三」这类相对说法，翻旧账时看不出是哪一天。
 * 这里按该条自己的日期把无歧义的说法换算成内联括号：昨天（=2026-12-17）。
 *
 * 不变量：
 * - 只在出口染色，绝不改落盘原文（调用方传入的字符串本身就是摘录副本）。
 * - 纯函数：不读 Date.now / 进程时区 / Intl / 文件 / 网络；只用整数日历。
 * - 拿不准就不注；幂等；stripRelDates 能剥掉本模块写的注记；
 *   默认最多 3 处，options.maxNotes 可传至 64。
 *
 * 12 类：day / weekDay / weekend / week / month / monthEdge / monthDay /
 *   relMonthDay / year / yearEdge / yearMonth / nDays。
 * 守卫类别见 RELDATE_SKIP_KEYS；带计数的返回见 annotateRelativeDatesDetailed。
 */

export const RELDATE_VERSION = 't44-1'

/** 图例行（可选；调用方只在结果里至少有一处注记时附在结尾）。 */
export const RELDATE_LEGEND = '（带「=」的括号是工具按那句话说出的那天算出来的日期，不是原话。）'

/** 认的 12 类。 */
export const RELDATE_CLASSES = Object.freeze([
  'day', 'weekDay', 'weekend', 'week', 'month', 'monthEdge', 'monthDay',
  'relMonthDay', 'year', 'yearEdge', 'yearMonth', 'nDays',
])

/** 跳过守卫的类别名；也用于 skipped 计数的键。 */
export const RELDATE_SKIP_KEYS = Object.freeze([
  'no-anchor', 'meta', 'quoted', 'reported', 'hypothetical', 'habit', 'idiom',
  'narrative', 'boundary', 'duplicate', 'already', 'explicit-date', 'approx',
  'invalid-date', 'too-far', 'bad-number', 'bare-late', 'bare-early', 'night',
  'cap', 'cut',
])

const CTX = 200

// ───────────────────────── 日历（纯整数，不碰 Date） ─────────────────────────

const pad2 = (n) => String(n).padStart(2, '0')
const fdiv = (a, b) => Math.floor(a / b)

/** 公历 (y, m, d) → 从 1970-01-01 起的日序号。 */
function daysFromCivil(y, m, d) {
  const yy = m <= 2 ? y - 1 : y
  const era = fdiv(yy, 400)
  const yoe = yy - era * 400
  const doy = fdiv(153 * ((m + 9) % 12) + 2, 5) + d - 1
  const doe = yoe * 365 + fdiv(yoe, 4) - fdiv(yoe, 100) + doy
  return era * 146097 + doe - 719468
}

/** 日序号 → 公历 { y, m, d }。 */
function civilFromDays(dayNo) {
  const z = dayNo + 719468
  const era = fdiv(z, 146097)
  const doe = z - era * 146097
  const yoe = fdiv(doe - fdiv(doe, 1460) + fdiv(doe, 36524) - fdiv(doe, 146096), 365)
  const doy = doe - (365 * yoe + fdiv(yoe, 4) - fdiv(yoe, 100))
  const mp = fdiv(5 * doy + 2, 153)
  const d = doy - fdiv(153 * mp + 2, 5) + 1
  const m = mp < 10 ? mp + 3 : mp - 9
  return { y: yoe + era * 400 + (m <= 2 ? 1 : 0), m, d }
}

/** 0 = 周日 … 6 = 周六。 */
const weekday0 = (dayNo) => (((dayNo + 4) % 7) + 7) % 7
/** ISO 星期：1 = 周一 … 7 = 周日。 */
const isoWeekday = (dayNo) => {
  const w = weekday0(dayNo)
  return w === 0 ? 7 : w
}
const isLeap = (y) => (y % 4 === 0 && y % 100 !== 0) || y % 400 === 0
const lastDayOf = (y, m) => (m === 2 ? (isLeap(y) ? 29 : 28) : (m === 4 || m === 6 || m === 9 || m === 11) ? 30 : 31)
const mondayOf = (dayNo) => dayNo - ((weekday0(dayNo) + 6) % 7)
const ymdOf = (dayNo) => {
  const c = civilFromDays(dayNo)
  return c.y + '-' + pad2(c.m) + '-' + pad2(c.d)
}
const ymOf = (y, m) => y + '-' + pad2(m)
const addMonths = (y, m, k) => {
  const t = y * 12 + (m - 1) + k
  const yy = fdiv(t, 12)
  return [yy, t - yy * 12 + 1]
}

/** 'YYYY-MM-DD' → { y, m, d, dayNo, wd }；不合法回 null。 */
function parseBase(baseDate) {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(String(baseDate ?? '').trim())
  if (!m) return null
  const y = Number(m[1])
  const mo = Number(m[2])
  const d = Number(m[3])
  if (mo < 1 || mo > 12 || d < 1 || d > lastDayOf(y, mo)) return null
  const dayNo = daysFromCivil(y, mo, d)
  return { y, m: mo, d, dayNo, wd: isoWeekday(dayNo) }
}

// ───────────────────────── 数字 ─────────────────────────

const CN_DIGIT = { 零: 0, 一: 1, 二: 2, 两: 2, 三: 3, 四: 4, 五: 5, 六: 6, 七: 7, 八: 8, 九: 9 }
const RE_CN_TENS = /^([一二三四五六七八九])?十([一二三四五六七八九])?$/
const RE_CN_HUND = /^([一二两三四五六七八九])百(?:零([一二三四五六七八九])|([一二三四五六七八九])十([一二三四五六七八九])?)?$/
const RE_CN_APPROX = /^[一二两三四五六七八九]{2}$/

/** '120' / '十五' / '一百二十' → 数；'三四' 这类约数 → 'approx'；认不出 → null。 */
function parseNum(s) {
  if (/^\d{1,3}$/.test(s)) return Number(s)
  if (RE_CN_APPROX.test(s)) return 'approx'
  if (/^[零一二两三四五六七八九]$/.test(s)) return CN_DIGIT[s]
  let m = RE_CN_TENS.exec(s)
  if (m) return (m[1] ? CN_DIGIT[m[1]] : 1) * 10 + (m[2] ? CN_DIGIT[m[2]] : 0)
  m = RE_CN_HUND.exec(s)
  if (m) {
    return CN_DIGIT[m[1]] * 100 + (m[2] ? CN_DIGIT[m[2]] : m[3] ? CN_DIGIT[m[3]] * 10 + (m[4] ? CN_DIGIT[m[4]] : 0) : 0)
  }
  return null
}

// ───────────────────────── 认什么（词类与词边界） ─────────────────────────

const N = '(?:\\d{1,3}|[零一二两三四五六七八九十百]{1,5})'
const P_LB = '(?<![上下每以一晚早马路网身加之楼线桌跟赶爱遇碰头手台地底天乡留剩私日资基根成版课剧书账样文标脚眼副])'
const PRE = '(?:(?<!约)上上|下下|这个?|本|下个?|(?<!约)上个?)'
const PRE_WEEK = '(?:(?<!约)上上|下下|(?<!约)上一|下一|这一|这个?|本|下个?|(?<!约)上个?)'
const WEEK_UNIT = '(?:周|星期|礼拜)'
const WD_NUMQ = '\\d零一二两三四五六七八九十百千天次口顿整'
const WD = '(?:一(?![' + WD_NUMQ + '直起样些共切定般律旦生半点个]|下子)|二(?![' + WD_NUMQ + '点个])|三(?![' + WD_NUMQ + '点个])|四(?![' + WD_NUMQ + '点个])|五(?![' + WD_NUMQ + '点个])|六(?![' + WD_NUMQ + '点个])|日(?![程子常记志报历期出落语本元剧服料文系式漫产区币籍企])|天(?![气空天下冷热晴黑亮凉阴]))'

const MING_LB = '(?<![的聪光清证表透文发鲜分声黎简英高精神失照开昌申阐查注标载指写挑点摆])'
const JIN_LB = '(?<![的如至现当而迄古])'
const YEAR_WORD = '(?:' + JIN_LB + '今年|' + MING_LB + '明年|(?<![过回失除的])去年|(?<![大提之以从目眼面向往当生空事门跟的年节])前年(?![货会终前后])|(?<![大然之以最落午背前的年节])后年(?![货会终前后])|(?<![大的])大前年|(?<![大的])大后年)'
const YEAR_WORD_BARE = '(?:' + MING_LB + '明年|(?<![过回失除的])去年|(?<![大提之以从目眼面向往当生空事门跟的年节])前年(?![货会终前后])|(?<![大然之以最落午背前的年节])后年(?![货会终前后])|(?<![大的])大前年|(?<![大的])大后年)'

const EDGE = '(?:底(?![气线层片部牌细子下])|末(?![日尾期梢端])|初(?![中恋心步级次稿衷版赛见]))'
const BARE_EDGE_LB = '(?<![每个本上下这半岁年日正腊冬满次元几该当同隔某那\\d零一二两三四五六七八九十])'

const MONTH_N = '(?:\\d{1,2}|[一二三四五六七八九十]{1,3})'
const DAY_N = '(?:\\d{1,2}|[一二三四五六七八九十]{1,3})'
const MONTH_DAY_LB = '(?<![\\d零一二两三四五六七八九十百])'

const X_AFTER_LB = '(?<!(?:下班|上班|加班|值班|放学|下课|[饭雨醒酒餐婚产战年完]))'
const X_BEFORE_LB = '(?<!(?:上班|下班|加班|上课|[睡饭年婚产战]))'
const UNIT_LB = '(?<!(?:[\\d零一二两三四五六七八九十百千几半多个](?:天|周|月|年|日|星期|礼拜)|小时|钟头|分钟|秒钟|秒))'
const DAY_TIAN_LA = '天(?![气空])'

const DAY_SRC = [
  '(?<![大的])大前天',
  '(?<![大的])大后天',
  '(?<![大昨的面眼跟之以从目提向往当生空事门])' + X_BEFORE_LB + UNIT_LB + '前天(?![空色堂使]|' + DAY_TIAN_LA + ')',
  '(?<!先天)(?<![先明大今昨前的然之以最落午背])' + X_AFTER_LB + UNIT_LB + '后天(?![性生养形培努因获环条]|' + DAY_TIAN_LA + ')',
  '(?<![今的])昨(?:天|日|儿|晚|夜)',
  MING_LB + '明(?:天|日(?!方舟|香|之后)|儿|早|晨|晚)',
].join('|')

const YEAR_OFF = { 今年: 0, 明年: 1, 去年: -1, 前年: -2, 后年: 2, 大前年: -3, 大后年: 3 }
const DAY_OFF = {
  大前天: -3, 前天: -2, 昨天: -1, 昨日: -1, 昨晚: -1, 昨夜: -1, 昨儿: -1,
  明天: 1, 明日: 1, 明早: 1, 明晚: 1, 明晨: 1, 明儿: 1, 后天: 2, 大后天: 3,
}
const WD_NUM = { 一: 1, 二: 2, 三: 3, 四: 4, 五: 5, 六: 6, 日: 7, 天: 7 }

const ND_RE = new RegExp('(' + N + ')(个月|个?(?:天|周|星期|礼拜|年))((?:以|之)?[前后])', 'g')
const T_MONTH_DAY = new RegExp(MONTH_DAY_LB + '(' + MONTH_N + ')月(' + DAY_N + ')[日号]', 'g')

// ───────────────────────── 认出后怎么算 ─────────────────────────

function prefixOffset(p) {
  if (p === '上上') return -2
  if (p === '下下') return 2
  if (p.startsWith('下')) return 1
  if (p.startsWith('上')) return -1
  return 0
}

const noteFor = (display) => '（=' + display + '）'
const dayResult = (dayNo, sens) => {
  const v = ymdOf(dayNo)
  return { value: v, note: noteFor(v), sens }
}
const spanResult = (a, b) => {
  const v = ymdOf(a) + '~' + ymdOf(b)
  return { value: v, note: noteFor(v), sens: 'monday' }
}
const monthResult = (y, m, sens) => {
  const v = ymOf(y, m)
  return { value: v, note: noteFor(v), sens }
}
const monthEdgeResult = (y, m, edge, sens) => {
  const v = ymOf(y, m)
  const display = v + ' ' + edge
  return { value: v, note: noteFor(display), sens, edge }
}
const yearResult = (y, sens) => ({ value: String(y), note: noteFor(String(y)), sens })
const yearEdgeResult = (y, edge, sens) => ({ value: String(y), note: noteFor(String(y) + ' ' + edge), sens, edge })

/** 认出的整词 + 锚点 → { value, note, sens, edge? } 或 { skip }。 */
function resolveCandidate(c, a) {
  const m = c.m
  switch (c.cls) {
    case 'day': {
      const off = DAY_OFF[m[0]]
      if (off === undefined) return { skip: 'bad-number' }
      return dayResult(a.dayNo + off, 'day')
    }
    case 'weekDay': {
      const wd = WD_NUM[m[3]]
      if (!wd) return { skip: 'bad-number' }
      const target = a.dayNo + prefixOffset(m[1]) * 7 + (wd - a.wd)
      return dayResult(target, 'monday')
    }
    case 'weekend': {
      const mon = mondayOf(a.dayNo) + prefixOffset(m[1]) * 7
      return spanResult(mon + 5, mon + 6)
    }
    case 'week': {
      const mon = mondayOf(a.dayNo) + prefixOffset(m[1]) * 7
      return spanResult(mon, mon + 6)
    }
    case 'month': {
      const ym = addMonths(a.y, a.m, prefixOffset(m[1]))
      return monthResult(ym[0], ym[1], 'first')
    }
    case 'monthEdge': {
      const edge = (c.bare ? m[1] : m[2]) === '初' ? '月初' : '月底'
      if (c.bare) {
        if (edge === '月底' && a.d >= lastDayOf(a.y, a.m) - 5) return { skip: 'bare-late' }
        if (edge === '月初' && a.d <= 5) return { skip: 'bare-early' }
        return monthEdgeResult(a.y, a.m, edge, 'first')
      }
      const ym = addMonths(a.y, a.m, prefixOffset(m[1]))
      return monthEdgeResult(ym[0], ym[1], edge, 'first')
    }
    case 'monthDay': {
      const mo = parseNum(m[1])
      const d = parseNum(m[2])
      if (mo === 'approx' || d === 'approx') return { skip: 'approx' }
      if (!Number.isInteger(mo) || mo < 1 || mo > 12 || !Number.isInteger(d) || d < 1) return { skip: 'invalid-date' }
      // R-18：月日没有年份时取离基准日最近的合法发生日期，而不是“未来的
      // 永远算今年、只有太远的过去才跨年”。2 月 29 日只在闰年候选里成立。
      const candidates = []
      for (let y = a.y - 1; y <= a.y + 1; y++) {
        if (d <= lastDayOf(y, mo)) candidates.push(daysFromCivil(y, mo, d))
      }
      // R4-27：世纪非闰年（如 2100）会让 2 月 29 日在前后一年内一条候选都没有。
      // 这时放宽到前后八年（闰年间隔最长就是八年）找最近合法闰日，别把还能
      // 落地的月日当非法日期静默 skip；等距仍偏过去。
      if (!candidates.length) {
        for (let y = a.y - 8; y <= a.y + 8; y++) {
          if (y >= a.y - 1 && y <= a.y + 1) continue
          if (d <= lastDayOf(y, mo)) candidates.push(daysFromCivil(y, mo, d))
        }
      }
      if (!candidates.length) return { skip: 'invalid-date' }
      let best = candidates[0]
      for (const dayNo of candidates) {
        const diff = Math.abs(dayNo - a.dayNo)
        const bestDiff = Math.abs(best - a.dayNo)
        // 等距时偏向过去（刚发生），保持一年内的稳定且对称。
        if (diff < bestDiff || (diff === bestDiff && dayNo < best)) best = dayNo
      }
      return dayResult(best, 'day')
    }
    case 'relMonthDay': {
      const d = parseNum(m[2])
      if (d === 'approx') return { skip: 'approx' }
      const ym = addMonths(a.y, a.m, prefixOffset(m[1]))
      if (!Number.isInteger(d) || d < 1 || d > lastDayOf(ym[0], ym[1])) return { skip: 'invalid-date' }
      return dayResult(daysFromCivil(ym[0], ym[1], d), 'first')
    }
    case 'year': {
      const off = YEAR_OFF[m[1]]
      if (off === undefined) return { skip: 'bad-number' }
      return yearResult(a.y + off, 'newyear')
    }
    case 'yearEdge': {
      const off = YEAR_OFF[m[1]]
      if (off === undefined) return { skip: 'bad-number' }
      const edge = m[2] === '初' ? '年初' : '年底'
      return yearEdgeResult(a.y + off, edge, 'newyear')
    }
    case 'yearMonth': {
      const off = YEAR_OFF[m[1]]
      if (off === undefined) return { skip: 'bad-number' }
      const y = a.y + off
      const mo = parseNum(m[2])
      if (mo === 'approx') return { skip: 'approx' }
      if (!Number.isInteger(mo) || mo < 1 || mo > 12) return { skip: 'invalid-date' }
      if (m[4] !== undefined) {
        const edge = m[4] === '初' ? '月初' : '月底'
        return monthEdgeResult(y, mo, edge, 'newyear')
      }
      if (m[3] !== undefined) {
        const d = parseNum(m[3])
        if (d === 'approx') return { skip: 'approx' }
        if (!Number.isInteger(d) || d < 1 || d > lastDayOf(y, mo)) return { skip: 'invalid-date' }
        return dayResult(daysFromCivil(y, mo, d), 'newyear')
      }
      return monthResult(y, mo, 'newyear')
    }
    case 'nDays': {
      const k = parseNum(m[1])
      if (k === 'approx') return { skip: 'approx' }
      if (!Number.isInteger(k) || k < 1) return { skip: 'bad-number' }
      const suffix = m[3]
      const fwd = suffix.endsWith('后')
      const unit = m[2].charAt(0) === '个' ? m[2].slice(1) : m[2]
      if (unit === '天') {
        if (k > 366) return { skip: 'too-far' }
        return dayResult(a.dayNo + (fwd ? k : -k), 'day')
      }
      if (unit === '周' || unit === '星期' || unit === '礼拜') {
        if (k > 52) return { skip: 'too-far' }
        return dayResult(a.dayNo + (fwd ? 7 * k : -7 * k), 'day')
      }
      if (unit === '月') {
        if (k > 24) return { skip: 'too-far' }
        const ym = addMonths(a.y, a.m, fwd ? k : -k)
        return monthResult(ym[0], ym[1], 'first')
      }
      if (unit === '年') {
        if (k > 10) return { skip: 'too-far' }
        return yearResult(a.y + (fwd ? k : -k), 'newyear')
      }
      return { skip: 'bad-number' }
    }
    default:
      return { skip: 'bad-number' }
  }
}

// ───────────────────────── 规则表（长的排前面，同起点不重叠） ─────────────────────────

const RULES = [
  { cls: 'yearMonth', re: new RegExp('(' + YEAR_WORD + ')(?:的?年)?(' + N + ')月(?:份)?(?:(' + N + ')[日号])?(' + EDGE + ')?', 'g') },
  { cls: 'yearEdge', re: new RegExp('(' + YEAR_WORD + ')(?:的?年)?(' + EDGE + ')', 'g') },
  { cls: 'relMonthDay', re: new RegExp(P_LB + '(' + PRE + ')月(' + N + ')[日号]', 'g') },
  { cls: 'monthEdge', re: new RegExp(P_LB + '(' + PRE + ')月(' + EDGE + ')', 'g') },
  { cls: 'monthEdge', bare: true, re: new RegExp(BARE_EDGE_LB + '月(' + EDGE + ')', 'g') },
  { cls: 'monthDay', re: T_MONTH_DAY },
  { cls: 'month', re: new RegExp(P_LB + '(' + PRE + ')月(?![份初底末中旬\\d零一二两三四五六七八九十亮光饼球票色季嫂薪经子牙台刊])', 'g') },
  { cls: 'year', re: new RegExp('(' + YEAR_WORD_BARE + ')(?![度级龄纪轻代初底末])', 'g') },
  { cls: 'weekend', re: new RegExp(P_LB + '(' + PRE + ')(' + WEEK_UNIT + ')末', 'g') },
  { cls: 'weekDay', re: new RegExp(P_LB + '(' + PRE + ')(' + WEEK_UNIT + ')(' + WD + ')', 'g') },
  { cls: 'week', re: new RegExp(P_LB + '(' + PRE_WEEK + ')(' + WEEK_UNIT + ')(?![一二三四五六七日天末期年边围到转折刊报全密岁长目])', 'g') },
  { cls: 'nDays', re: ND_RE },
  { cls: 'day', re: new RegExp(DAY_SRC, 'g') },
]

/** 找所有候选；同起点取更长，已被前一个候选盖住的内层候选（如「三天后」里的「后天」）丢掉。 */
function collectCandidates(base) {
  const list = []
  for (let r = 0; r < RULES.length; r++) {
    const rule = RULES[r]
    const re = rule.re
    re.lastIndex = 0
    let m
    while ((m = re.exec(base)) !== null) {
      if (!m[0].length) { re.lastIndex++; continue }
      list.push({ cls: rule.cls, bare: rule.bare === true, start: m.index, end: m.index + m[0].length, m, order: r })
    }
  }
  list.sort((x, y) => (x.start - y.start) || ((y.end - y.start) - (x.end - x.start)) || (x.order - y.order))
  const out = []
  let lastEnd = -1
  for (const c of list) {
    if (c.start < lastEnd) continue
    out.push(c)
    lastEnd = c.end
  }
  return out
}

// ───────────────────────── 不认什么（语境、结构、边界） ─────────────────────────

// 本模块写的注记（只认这几种写法；stripRelDates 只删它们）
const OWN_NOTE_SRC = '（=\\d{4}(?:-\\d{2}(?:-\\d{2})?)?(?:~\\d{4}-\\d{2}-\\d{2})?(?: (?:月初|月底|年初|年底))?）'

const HYPOTHETICAL_SRC = '如果|要是|假如|假使|倘若|若是|万一|假设|假定|假想|做梦|梦见|梦到|想象|的话'
const REPORTED_SRC = '(?<![我再])说(?!实话|真的|起来|不定|的|得|过|完|着|了)|讲(?!话|究|解|义|座|师|听|述|明|得|过|完|着|了|的)|听说|据说|告诉|问我|问他|问她|写着|提到|传说|以为'
const HABIT_SRC = '每|通常|一般|总是|老是|经常|往往|平时'
const IDIOM_SRC = '明天会更好|没有明天|美好的明天|为了明天'
const NARR_BEFORE_SRC = '果然|结果|后来|当时|那次|那回|那会|那天|没想到|谁知|不料|上次|上回|去年|前年|以前|之前|起初|一开始'
const NARR_AFTER_SRC = '已经|算是|过去了|过来了|果然|居然|竟然|才知道|才发现|后悔|后怕'
const PAST_TELL_AFTER = ['后悔', '后怕', '才知道', '才发现', '回想', '想想那']

const HYPOTHETICAL_RE = new RegExp(HYPOTHETICAL_SRC, 'g')
const REPORTED_RE = new RegExp(REPORTED_SRC, 'g')
const HABIT_RE = new RegExp(HABIT_SRC, 'g')
const IDIOM_RE = new RegExp(IDIOM_SRC, 'g')
const NARR_BEFORE_RE = new RegExp(NARR_BEFORE_SRC, 'g')
const NARR_AFTER_RE = new RegExp(NARR_AFTER_SRC, 'g')

const ALREADY_AFTER_RE = /^\s*[（(]=/
const APPROX_BEFORE_RE = /(?:大概|大约|差不多|将近|大致)$/
const APPROX_AFTER_RE = /^[\s，,]*(?:大概|大约|左右|前后)/

const EXPLICIT_AFTER_RES = [
  /^[\s，,]*[（(]?\s*(?:\d{4}[-/.年])?\d{1,2}[-/.月]\d{1,2}[日号]?/,
  /^[\s，,（(]*(?:也就是|即|就是)?\s*(?:\d{1,2}|[一二三四五六七八九十]{1,3})[号日]/,
  /^\s*[（(]\s*(?:周|星期|礼拜)[一二三四五六日天]\s*[)）]/,
]
const EXPLICIT_BEFORE_RES = [
  /(?:\d{4}[-/.年])?\d{1,2}[-/.月]\d{1,2}[日号]?[\s，,、]*[（(]?[\s]*$/,
]

const isClauseEnd = (c) => c === '，' || c === '。' || c === '！' || c === '？' || c === '；' ||
  c === ',' || c === '.' || c === '!' || c === '?' || c === ';' || c === '\n' || c === '…'

function spansOf(re, s) {
  const starts = []
  const ends = []
  re.lastIndex = 0
  for (const m of s.matchAll(re)) {
    if (!m[0].length) continue
    starts.push(m.index)
    ends.push(m.index + m[0].length)
  }
  return { starts, ends }
}

/** 有序区间表上「有一段完全落在 [lo, hi) 里」。 */
function anyWithin(sp, lo, hi) {
  if (!sp.starts.length || hi <= lo) return false
  let l = 0
  let r = sp.starts.length
  while (l < r) {
    const mid = (l + r) >> 1
    if (sp.starts[mid] < lo) l = mid + 1
    else r = mid
  }
  return l < sp.starts.length && sp.ends[l] <= hi
}

function buildClauses(s) {
  const n = s.length
  const start = new Int32Array(n + 1)
  const end = new Int32Array(n + 1)
  let st = 0
  for (let i = 0; i <= n; i++) {
    start[i] = st
    if (i < n && isClauseEnd(s[i])) st = i + 1
  }
  let en = n
  for (let i = n; i >= 0; i--) {
    if (i < n && isClauseEnd(s[i])) en = i
    end[i] = en
  }
  return { start, end }
}

const QUOTE_PAIRS = { '“': '”', '「': '」', '『': '』', '‘': '’', '《': '》', '〈': '〉', '"': '"', '﹁': '﹂', '﹃': '﹄' }

/** 引号内：单层配对，ASCII 双引号遇换行自合，其余遇空行自合；屏蔽区里的引号不开引号。 */
function buildQuoted(s, mask) {
  const n = s.length
  const q = new Uint8Array(n)
  let close = ''
  for (let i = 0; i < n; i++) {
    const ch = s[i]
    if (close) {
      if (ch === close) { close = ''; continue }
      if (ch === '\n') {
        if (close === '"') { close = ''; continue }
        if (i + 1 < n && s[i + 1] === '\n') { close = ''; continue }
      }
      q[i] = 1
    } else if (QUOTE_PAIRS[ch] && !mask[i]) {
      close = QUOTE_PAIRS[ch]
    }
  }
  return q
}

// ───────────────────────── 屏蔽区（元信息、标签、引用、合并转发） ─────────────────────────

const FENCE = String.fromCharCode(96).repeat(3)

const SHIELD_RES = [
  /<acp\s[^<>]*>[^<]*<\/acp>/g,
  /<\/?[A-Za-z_][\w:-]*(?:\s[^<>]*)?\/?>/g,
  /https?:\/\/[^\s<>"'，。；！？、\]）)」』”]+/g,
  /(?<![A-Za-z0-9])[A-Za-z]:[\\/][^\s<>"'|，。；！？、\]）)」』”]*/g,
  /(?<![\w~])(?:~|\.\.?)[\\/][^\s<>"'|，。；！？、\]）)」』”]*/g,
  /(?<![\w/])\/[A-Za-z]\/[^\s<>"'|，。；！？、\]）)」』”]*/g,
  /\[\d{1,2}:\d{2}(?:[ \t][^\]\n]{0,80})?\](?:\[@我\])?/g,
  /\[受限用户:仅问答\]/g,
]

const TAG_OPEN_RE = /\[\[reply:|\[CQ:|\[(?:图片|表情包|表情|语音|视频|文件|卡片|分享|联系人|位置|戳一戳|引用里的图片|动画表情|小程序|合并转发|转发|红包|转账|音乐|链接|回复|骰子|猜拳)(?=[:：\]])/g

function markRe(s, re, mask) {
  re.lastIndex = 0
  for (const m of s.matchAll(re)) {
    if (m[0].length) mask.fill(1, m.index, m.index + m[0].length)
  }
}

/** 媒体标签 / [CQ:…] / [[reply:…]]：定长找头，最多往后看 1200 字，整体线性。 */
function markBracketTags(s, mask) {
  TAG_OPEN_RE.lastIndex = 0
  let m
  while ((m = TAG_OPEN_RE.exec(s)) !== null) {
    const i = m.index
    const p = i + m[0].length
    const winEnd = Math.min(s.length, p + 1200)
    const seg = s.slice(p, winEnd)
    const nl = seg.indexOf('\n')
    const lim = nl < 0 ? seg.length : nl
    let closeAt = -1
    if (m[0] === '[[reply:') {
      const q = seg.indexOf(']]')
      if (q >= 0 && q < lim) closeAt = q + 2
    } else if (m[0] === '[CQ:') {
      const q = seg.indexOf(']')
      if (q >= 0 && q < lim) closeAt = q + 1
    } else if (s[p] === ']') {
      closeAt = 0
    } else {
      const q = seg.indexOf(']')
      if (q >= 0 && q < lim) closeAt = q + 1
    }
    if (closeAt >= 0) mask.fill(1, i, p + closeAt)
    else mask.fill(1, i, Math.min(s.length, p + lim))
  }
}

function markCodeFences(s, mask) {
  let p = 0
  while (p < s.length) {
    const a = s.indexOf(FENCE, p)
    if (a < 0) break
    const b = s.indexOf(FENCE, a + 3)
    const e = b < 0 ? s.length : b + 3
    mask.fill(1, a, e)
    p = e
  }
}

/** 群里近况块、[引用]、合并转发、旧桥习惯句：整段或引用行屏蔽。 */
function markStructure(s, mask) {
  const n = s.length
  let p = 0
  while (p < n) {
    const a = s.indexOf('<group_recent>', p)
    if (a < 0) break
    const b = s.indexOf('</group_recent>', a)
    const e = b < 0 ? n : b + '</group_recent>'.length
    mask.fill(1, a, e)
    p = e
  }
  const lines = []
  let st = 0
  while (st <= n) {
    let e = s.indexOf('\n', st)
    if (e < 0) e = n
    lines.push([st, e])
    if (e >= n) break
    st = e + 1
  }
  const texts = lines.map(([a, b]) => s.slice(a, b).trim())
  const nonEmpty = []
  for (let i = 0; i < lines.length; i++) if (texts[i].length) nonEmpty.push(i)
  const q = []
  for (let k = 0; k < nonEmpty.length; k++) {
    if (texts[nonEmpty[k]].startsWith('[引用]')) q.push(k)
  }
  if (q.length >= 2) {
    mask.fill(1, lines[nonEmpty[q[0]]][0], lines[nonEmpty[q[q.length - 1]]][0])
  } else if (q.length === 1 && q[0] < nonEmpty.length - 1) {
    const i = nonEmpty[q[0]]
    mask.fill(1, lines[i][0], lines[i][1])
  }
  for (let k = 0; k < nonEmpty.length; k++) {
    if (texts[nonEmpty[k]].startsWith('[合并转发')) {
      mask.fill(1, lines[nonEmpty[k]][0], n)
      break
    }
  }
  let inLegacy = false
  for (let i = 0; i < lines.length; i++) {
    const t = texts[i]
    if (inLegacy) {
      if (t.startsWith('- ')) { mask.fill(1, lines[i][0], lines[i][1]); continue }
      inLegacy = false
    }
    if (t.startsWith('这个群里大家常这么说')) {
      inLegacy = true
      mask.fill(1, lines[i][0], lines[i][1])
    }
  }
}

function buildMask(s) {
  const n = s.length
  const mask = new Uint8Array(n)
  for (const re of SHIELD_RES) markRe(s, re, mask)
  markBracketTags(s, mask)
  markStructure(s, mask)
  markCodeFences(s, mask)
  return mask
}

/** nDays 的右/左词边界（「三天后悔了」「三天后天下雨」「过了三天后」这类不是从说话那天数）。 */
function ndBoundaryBlocked(base, start, end, word) {
  const pre = start > 0 ? base[start - 1] : ''
  if (pre && '0123456789零一二两三四五六七八九十百千万几多来半数第前头每这那最了个过'.includes(pre)) return true
  const ch = base[end]
  if (ch === undefined) return false
  const next = base[end + 1]
  if (ch === '天' && next !== '气' && next !== '空') return true
  if (ch === '面' && next !== '试') return true
  if (ch === '期' && next !== '末' && next !== '中') return true
  if (word.endsWith('后')) {
    if (word.endsWith('以后') || word.endsWith('之后')) {
      return '后前果者续段半'.includes(ch)
    }
    if ('后前悔台果勤者续遗来劲辈排路门半段院宫代世盾患步尘'.includes(ch)) return true
    if (ch === '生' && next !== '日') return true
    if (ch === '手' && next !== '术') return true
    return false
  }
  if (word.endsWith('前')) {
    return '后前途提辈往半段列沿线景夕端'.includes(ch)
  }
  return false
}

function hasExplicitDate(base, start, end, c0, c1) {
  const after = base.slice(end, Math.min(c1, end + 24))
  if (EXPLICIT_AFTER_RES.some((re) => re.test(after))) return true
  const before = base.slice(Math.max(c0, start - 24), start)
  return EXPLICIT_BEFORE_RES.some((re) => re.test(before))
}

function isNightAmbiguous(sens, a) {
  if (sens === 'day') return true
  if (sens === 'monday' && a.wd === 1) return true
  if (sens === 'first' && a.d === 1) return true
  if (sens === 'newyear' && a.m === 1 && a.d === 1) return true
  return false
}

// ───────────────────────── 注记剥离 / 下标回映射 ─────────────────────────

/** 剥掉本模块的注记：base 是剥后的正文；map[j] = base 第 j 个字在原文里的下标；noteAt 是原注记的位置。 */
function toBase(text) {
  if (!text.includes('（=')) return { base: text, map: null, noteAt: null }
  const re = new RegExp(OWN_NOTE_SRC, 'g')
  const parts = []
  const offs = []
  const noteAt = new Set()
  let last = 0
  let bl = 0
  for (const m of text.matchAll(re)) {
    const seg = text.slice(last, m.index)
    parts.push(seg)
    offs.push([bl, last])
    bl += seg.length
    noteAt.add(bl)
    last = m.index + m[0].length
  }
  if (!noteAt.size) return { base: text, map: null, noteAt: null }
  const tail = text.slice(last)
  parts.push(tail)
  offs.push([bl, last])
  bl += tail.length
  const base = parts.join('')
  const map = new Int32Array(bl + 1)
  for (let k = 0; k < offs.length; k++) {
    const b0 = offs[k][0]
    const o0 = offs[k][1]
    const b1 = k + 1 < offs.length ? offs[k + 1][0] : bl
    for (let j = b0; j < b1; j++) map[j] = o0 + (j - b0)
  }
  map[bl] = text.length
  return { base, map, noteAt }
}

/** 去掉本模块加的注记（只认本模块的写法）。 */
export function stripRelDates(text) {
  const s = String(text ?? '')
  if (!s.includes('（=')) return s
  return s.replace(new RegExp(OWN_NOTE_SRC, 'g'), '')
}

// ───────────────────────── 主扫描 ─────────────────────────

function normalizeMaxNotes(v) {
  if (v === undefined) return 3
  const num = Number(v)
  if (!Number.isFinite(num) || num < 0) return 0
  return Math.min(64, Math.floor(num))
}

function parseHour(options) {
  if (Number.isInteger(options.hour) && options.hour >= 0 && options.hour <= 23) return options.hour
  if (typeof options.time === 'string') {
    const m = /^(\d{1,2}):\d{2}$/.exec(options.time.trim())
    if (m && Number(m[1]) >= 0 && Number(m[1]) <= 23) return Number(m[1])
  }
  return null
}

/**
 * win = null（整段）或 [winStart, winEnd)（原文下标）：只标完全落在窗口里的候选。
 */
function scan(src, anchor, options, win) {
  const opts = options || {}
  const hits = []
  const skipped = {}
  const skip = (k) => { skipped[k] = (skipped[k] || 0) + 1 }
  if (!src) return { hits, skipped }
  const tb = toBase(src)
  const base = tb.base
  const cands = collectCandidates(base)
  if (!cands.length) return { hits, skipped }
  if (!anchor) {
    for (let k = 0; k < cands.length; k++) skip('no-anchor')
    return { hits, skipped }
  }
  const n = base.length
  const mask = buildMask(base)
  const quoted = buildQuoted(base, mask)
  const clauses = buildClauses(base)
  const hyp = spansOf(HYPOTHETICAL_RE, base)
  const rep = spansOf(REPORTED_RE, base)
  const hab = spansOf(HABIT_RE, base)
  const idi = spansOf(IDIOM_RE, base)
  const narB = spansOf(NARR_BEFORE_RE, base)
  const narA = spansOf(NARR_AFTER_RE, base)
  const maxNotes = normalizeMaxNotes(opts.maxNotes)
  const hour = parseHour(opts)
  const nightEndHour = Number.isInteger(opts.nightEndHour) && opts.nightEndHour >= 0 && opts.nightEndHour <= 12 ? opts.nightEndHour : 5
  let used = 0
  const seen = new Set()

  for (const c of cands) {
    const i = c.start
    const end = c.end
    const os = tb.map ? tb.map[i] : i
    const oe = tb.map ? tb.map[end - 1] + 1 : end
    if (win) {
      if (oe <= win[0] || os >= win[1]) continue
      if (os < win[0] || oe > win[1]) { skip('cut'); continue }
    }
    const word = base.slice(i, end)
    if (seen.has(word)) { skip('duplicate'); continue }
    seen.add(word)
    if (mask[i]) { skip('meta'); continue }
    if (quoted[i]) { skip('quoted'); continue }
    const c0 = Math.max(clauses.start[i], i - CTX)
    const c1 = Math.min(clauses.end[end], end + CTX)
    if (anyWithin(rep, c0, i) || anyWithin(rep, end, c1)) { skip('reported'); continue }
    if (anyWithin(hyp, c0, i) || anyWithin(hyp, end, c1)) { skip('hypothetical'); continue }
    if (anyWithin(hab, c0, i)) { skip('habit'); continue }
    if (anyWithin(idi, c0, c1)) { skip('idiom'); continue }
    const shortAfter = base.slice(end, end + 3)
    if (PAST_TELL_AFTER.some((w) => shortAfter.includes(w))) { skip('narrative'); continue }
    if (c.cls === 'nDays' && word.endsWith('后')) {
      if (anyWithin(narB, c0, i) || anyWithin(narA, end, c1)) { skip('narrative'); continue }
    }
    if (c.cls === 'nDays' && ndBoundaryBlocked(base, i, end, word)) { skip('boundary'); continue }
    if (tb.noteAt && tb.noteAt.has(end)) { skip('already'); used++; continue }
    if (ALREADY_AFTER_RE.test(base.slice(end, end + 12))) { skip('already'); used++; continue }
    if (c.cls !== 'monthDay' && hasExplicitDate(base, i, end, c0, c1)) { skip('explicit-date'); continue }
    if (c.cls === 'monthDay') {
      const pre = base.slice(Math.max(c0, i - 10), i)
      if (/(?:^|[^\d])\d{4}年\s*$/.test(pre)) { skip('explicit-date'); continue }
    }
    if (APPROX_BEFORE_RE.test(base.slice(Math.max(c0, i - 4), i)) || APPROX_AFTER_RE.test(base.slice(end, Math.min(c1, end + 12)))) { skip('approx'); continue }
    const r = resolveCandidate(c, anchor)
    if (r.skip) { skip(r.skip); continue }
    if (hour !== null && hour < nightEndHour && isNightAmbiguous(r.sens, anchor)) { skip('night'); continue }
    if (used >= maxNotes) { skip('cap'); continue }
    used++
    const hit = { start: os, end: oe, cls: c.cls, value: r.value, note: r.note }
    if (r.edge) hit.edge = r.edge
    hits.push(hit)
  }
  return { hits, skipped }
}

function insertNotes(s, hits, from, to) {
  if (!hits.length) return s.slice(from, to)
  let out = ''
  let last = from
  for (const h of hits) {
    out += s.slice(last, h.end) + h.note
    last = h.end
  }
  return out + s.slice(last, to)
}

// ───────────────────────── 对外 API ─────────────────────────

/**
 * 带诊断的注记：返回 { text, hits, skipped }。
 * hits: [{ start, end, cls, value, note, edge? }]（start/end 是原文的 UTF-16 下标；注记插在 end）
 * skipped: { 守卫类别: 次数 }，键见 RELDATE_SKIP_KEYS。
 *
 * options:
 *   maxNotes?: number      默认 3，上限 64
 *   hour?: number          基准时刻的本地钟点 0-23；给了才做凌晨（0–5 点）歧义守卫
 *   time?: string          'HH:MM'，hour 的替代写法
 *   nightEndHour?: number  默认 5
 */
export function annotateRelativeDatesDetailed(text, baseDate, options = {}) {
  const src = String(text ?? '')
  if (!src) return { text: src, hits: [], skipped: {} }
  const anchor = parseBase(baseDate)
  const { hits, skipped } = scan(src, anchor, options, null)
  return { text: insertNotes(src, hits, 0, src.length), hits, skipped }
}

/**
 * 把一段摘录里的相对日期注上括号（向后兼容的原导出）。
 * @param {string} text 摘录文本（已 sanitize）
 * @param {string} baseDate 该条自身的日期 YYYY-MM-DD
 * @param {{ maxNotes?: number, hour?: number, time?: string, nightEndHour?: number }} [options]
 * @returns {string}
 */
export function annotateRelativeDates(text, baseDate, options = {}) {
  return annotateRelativeDatesDetailed(text, baseDate, options).text
}

/**
 * 只给原文 [winStart, winEnd) 这一段加注记：引号、分句、转述在整段上判，只插完全落在窗口里的；
 * maxNotes 只数窗口里的。回的 text 是窗口那一段（带注记），hits 的下标是整段原文的。
 * 候选跨了窗口边（一端在内一端在外）记 skipped.cut，不注。
 */
export function annotateRelativeDatesWindow(text, winStart, winEnd, baseDate, options = {}) {
  const src = String(text ?? '')
  const ws = Math.max(0, Math.min(src.length, Number.isInteger(winStart) ? winStart : 0))
  const we = Math.max(ws, Math.min(src.length, Number.isInteger(winEnd) ? winEnd : src.length))
  const anchor = parseBase(baseDate)
  const { hits, skipped } = scan(src, anchor, options, [ws, we])
  return { text: insertNotes(src, hits, ws, we), hits, skipped }
}
