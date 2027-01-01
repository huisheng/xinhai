/**
 * fish/ingest/text.js —— fish 流水口径的身份 / 场景判定与群聊桥接信封剥壳。
 *
 * 这些规则绑 fish v4 消息结构与桥接模板，独立于中立内核；换宿主时另写一份。
 */

import { collapseWhitespace } from '../whitespace.js'

/**
 * 身份档位（B2；离线不绑人、不按昵称合并，D12）。
 * 真机口径：v4 流水里桥接消息的 source.kind 统一是 `user`，发言者昵称写在正文前缀
 * （`昵称：…`），没有独立 sender 字段；群 / 私的区分只能靠会话场景（agentPreset / 目录）。
 */
export function identityOf(source = {}, scene = '') {
  const kind = String(source?.kind ?? '')
  if (kind === 'user') return scene === 'group' ? 'heard' : 'owner'
  if (kind === 'qq') return 'heard'
  if (kind === 'wechat') return 'heard'
  if (kind === 'fish-wake' || kind === 'fish' || kind === 'proactive' || kind === 'auto') return 'auto'
  if (kind === 'model') return 'model'
  if (kind.startsWith('plugin:')) return 'plugin'
  // 外部 / 转述：截图、转述、别处读到、回声被发回、压缩摘要。永不落真人名，外人侧隐藏。
  if (['external', 'quote', 'relay', 'screenshot', 'summary', 'snapshot', 'transcribe'].includes(kind)) return 'external'
  return 'unknown'
}

/** 标题兜底判群的默认关键词（可配覆盖）；channels.json 为权威，标题只是缺映射时的兜底。 */
const DEFAULT_GROUP_TITLE_KEYWORDS = ['群聊']

/**
 * 场景：private / group / channel。
 * 判定优先级：channels 会话映射（fish 落盘的权威场次记录）> source.scene > 标题关键词兜底
 * > 旧桥前缀 / channel / agentPreset 约定 > opts.defaultScene（默认 private）。
 *
 * P0-1：查询侧要的是"判不出就别说 private"——传 `defaultScene: 'unknown'`，
 * 判不出时由调用方再去库里查已落库的 frames.scene，最后按外人收紧。
 * @param {object} source 事件 source（可能缺字段）
 * @param {object} session 会话骨架 { id, agentPreset, title }
 * @param {{channelMap?:Map<string,string>, groupKeywords?:string[], defaultScene?:string}} [opts]
 */
export function sceneOf(source = {}, session = {}, opts = {}) {
  const sessionId = String(session?.id ?? '')
  const mapped = opts.channelMap?.get(sessionId)
  if (mapped) return String(mapped)
  if (source?.scene) return String(source.scene)

  const title = String(opts.title ?? session?.title ?? '')
  const keywords = opts.groupKeywords?.length ? opts.groupKeywords : DEFAULT_GROUP_TITLE_KEYWORDS
  if (keywords.some((k) => title.includes(k))) return 'group'

  if (sessionId.startsWith('qqb-g-')) return 'group'
  if (sessionId.startsWith('qqb-p-')) return 'private'
  const channel = String(source?.channel ?? '')
  if (channel.includes('群') || String(session?.agentPreset ?? '').includes('qq-chat')) return 'group'
  return String(opts.defaultScene ?? 'private')
}

/** 群聊桥接信封抬头 / 回执壳 / 结尾指令壳（真机 v4 桥接模板）。 */
const BRIDGE_HEADER = /##\s*这次|群里有人跟你说话|他在群里跟你说话|{T}在群里跟你说话|有个不是.{0,6}的人跟你说话|.{0,8}跟你说话了|刚才那间房/
const BRIDGE_SPEAKER = /([^\s|：:]{1,20})(?:在群里说|在群聊说|在群里)[：:]/
/**
 * 尾行 / 收尾指令：**按行首认**（T-94，与上游 dsh-fish 1.4.2 `archive-say-task.js` 同尺）。
 *
 * 全文任意位置命中就会误伤——真话里提到 `growth_commit` / `已完成` 这类词很常见
 * （实库 17 条入站原话都在讨论这个工具），旧口径会把它们后面的正文整段切掉。
 * 上游明确写过：整行匹配会漏（旧格式尾行与工具说明拼在同一行），所以只锚行首、不要求整行结束。
 */
const BRIDGE_TAIL = /^[ \t]*(?:回一句给群里|回一句给这个人|回不回你自己判断|先把话回给|只写你自己说的话|用\s*growth_commit|（你想回就回。可以用\s*growth_commit|你有一个工具\s*growth_commit|它只能新增|不回也不记|不想回也可以|哪件小事|心里咯噔一下|说完就停|不替对方写台词|已完成|用量\s*\d|##\s*这次|这句话会被记住|不算[""]?他来找过你[""]?)/m
/**
 * 信封只认开头这一段里的抬头（T-94 双锚点简版）：正文中段引述「xx在群里说：」不算这一轮的信封。
 * 窗口留 600 字，容得下 1.0.x 那种抬头前面还拼着身份提示的消息。
 */
const BRIDGE_HEAD_WINDOW = 600
/** 场景说明 / 图注 / 回复预算等非原话括号整段。 */
const BRIDGE_NOTE = /（[^（）]*(?:外部群聊|外面的人|外部群里跟你说|私下跟你说话|私下找你|来找过你|转来的|只发了图|发了张图|read_image|贴进回复|图里如果|字以内|回复字数|不想回也可以|群里最近|这条是|这\s*\d+\s*条是从)[^（）]*）/g
/** 图片行（图注括号由 BRIDGE_NOTE 一并剥）。 */
const BRIDGE_IMG = /(?:有人|{T})发了张图[^\n|]*/g
const GROUP_NOTICE = /【群聊提醒】[^\n|]*|会话:(?:group|private):[^\n|]*/g

/** 会话凭证行：key/token/括注整行剥除，凭据不落正文、不倒排。 */
const SECRET_LINE = /【会话凭证】[^\n]*/g
/** 回群协议标题行 + 紧随的编号条款块（`1. …` / `2. …`）。 */
const PROTOCOL_BLOCK = /【回群协议】[^\n]*(?:\n\s*\d+\s*[\.、][^\n]*)*\n?/g
/** 桥接注入的「【当前】」抬头行。 */
const CURRENT_HEADER = /【当前】[^\n]*/g

/** 工具回显强特征：命中才启用回显壳行过滤，避免误伤原话里的“完成 / 输入”。 */
const ECHO_SIGNAL = /已完成，用时|已调用工具|工具调用/
/** JSON 片段行：短行按回显壳剔；超过上限的长 JSON 视为原话保留，防整段误伤。 */
const ECHO_JSON_LINE = /^\s*"(type|text)":/
const ECHO_JSON_MAX_LEN = 80
/** 回显壳行（整行匹配）：耗时回执、工具名·动作、输入/输出/查看、JSON 片段、结果回执、用量、孤立时间戳。 */
const ECHO_LINE = new RegExp([
  /^已完成[，,][^\n]*用时[^\n]*$/.source,
  /^已完成$/.source,
  /^已调用工具$/.source,
  /^工具调用$/.source,
  /^[A-Za-z_][\w/]*\s*·\s*[^\n]+$/.source,
  /^(输入|输出|查看)$/.source,
  /^[\{\}\[\]\s,:"'#]+$/.source,
  /^\[已记下[^\]]*\]$/.source,
  /^用量\s*[\d.]+\s*K?\s*tok/.source,
  /^\s*\d{1,2}:\d{2}\s*$/.source,
].join('|'))

/** 仅在命中回显强特征时，逐行剔工具回显壳，保留其余原话。 */
function stripEchoLines(body) {
  if (!ECHO_SIGNAL.test(body)) return body
  const kept = []
  for (const line of body.split('\n')) {
    const t = line.trim()
    if (!t) { kept.push(line); continue }
    // JSON 行：短片段按回显壳剔，长 JSON 原话保留。
    if (ECHO_JSON_LINE.test(t)) {
      if (t.length <= ECHO_JSON_MAX_LEN) continue
      kept.push(line)
      continue
    }
    if (ECHO_LINE.test(t)) continue
    kept.push(line)
  }
  return kept.join('\n')
}

/** 凭证 / 协议壳 / 工具回显壳：剥非原话壳段，保留真人原话。 */
function stripFishShell(body) {
  let b = body
  b = b.replace(CURRENT_HEADER, '')
  b = b.replace(SECRET_LINE, '')
  b = b.replace(PROTOCOL_BLOCK, '')
  b = stripEchoLines(b)
  return collapseWhitespace(b)
}

/** 纯回执壳：「刚才那间房…你回过了…」整段是宿主转述信封，无新原话，整条判注入。 */
export function isReceiptShell(text) {
  const t = String(text ?? '')
  return /刚才那间房/.test(t) && /你回过了/.test(t)
}

/** 场景抬头词（每轮入站信封的抬头），用于计数与多轮切块。 */
const HEADER_RE = /群里有人跟你说话|他在群里跟你说话|他跟你说话了|在群里跟你说话|有个不是.{0,6}的人跟你说话|刚才那间房/g
const headerCount = (t) => (t.match(HEADER_RE) || []).length

/** 对象化占位：投递层把消息对象字符串化成 `[object Object]`，原话没进来，剥出即丢。 */
const OBJECT_PLACEHOLDER = /\[object Object\]/g

/** 剥对象化占位后仍空 → 整块无原话；否则只剔占位。 */
function cleanPlaceholder(body) {
  const cleaned = String(body ?? '').replace(OBJECT_PLACEHOLDER, '').trim()
  return cleaned ? cleaned : ''
}

/**
 * 多轮缝合坨判定：一条入站消息里拼了 ≥2 轮桥接信封（宿主把上下文回放副本塞进同一事件）。
 * 单轮信封走老路；只有识别成回放副本才按轮切块，避免把普通长文误拆。
 */
function isStitchBlob(t) {
  return headerCount(t) >= 2 && BRIDGE_HEADER.test(t.slice(0, BRIDGE_HEAD_WINDOW))
}

/** 按场景抬头把缝合坨切成一轮一块；抬头之前的上一轮残片丢弃。 */
function splitByHeader(t) {
  const heads = []
  for (const m of t.matchAll(HEADER_RE)) heads.push(m.index)
  if (heads.length === 0) return [t]
  const blocks = []
  for (let i = 0; i < heads.length; i++) {
    blocks.push(t.slice(heads[i], i + 1 < heads.length ? heads[i + 1] : t.length))
  }
  return blocks
}

/** 剥非原话壳：场景括号说明、图注、群号提醒；折叠残留空行。 */
function stripBridgeNotes(body) {
  let b = body
  b = b.replace(BRIDGE_IMG, ' ')
  b = b.replace(BRIDGE_NOTE, ' ')
  b = b.replace(GROUP_NOTICE, ' ')
  return collapseWhitespace(b)
}

/**
 * 从一块（单轮信封）里提取说话人与原话。
 * `已完成，用时…` 之后是模型本轮回复，入站条目不收，截断丢弃；剥不出原话返回空 body。
 */
function extractBlock(block) {
  let b = block
  const done = b.search(/已完成/)
  if (done >= 0) b = b.slice(0, done)

  // 块首抬头行（切块后可能丢了 `##` 前缀）：轮次标记与场景抬头整行剔掉。
  b = b.replace(/^\s*#*\s*(?:这次|群里有人跟你说话|他在群里跟你说话|他跟你说话了|在群里跟你说话|有个不是.{0,6}的人跟你说话|.{0,12}跟你说话了)[^\n]*$/gm, ' ')

  const m = BRIDGE_SPEAKER.exec(b)
  let speaker = ''
  let body
  if (m) {
    speaker = m[1]
    body = b.slice(m.index + m[0].length)
    const cut = BRIDGE_TAIL.exec(body)
    if (cut) body = body.slice(0, cut.index)
  } else {
    body = b.replace(/##\s*(?:这次|群里有人跟你说话|.{0,12}在群里跟你说话|有个不是.{0,6}的人跟你说话|.{0,12}跟你说话了)[^\n|]*/g, ' ')
    const cut = BRIDGE_TAIL.exec(body)
    if (cut) body = body.slice(0, cut.index)
  }
  body = stripFishShell(stripBridgeNotes(body))
  body = cleanPlaceholder(body)
  return body ? { speaker, body } : { speaker: '', body: '' }
}

/** 缝合坨：逐轮切块提取原话，多句合并成一条；说话人取首块切出的昵称。 */
function unwrapStitch(t) {
  const speakers = []
  const bodies = []
  for (const block of splitByHeader(t)) {
    const { speaker, body } = extractBlock(block)
    if (!body) continue
    if (speaker && !speakers.includes(speaker)) speakers.push(speaker)
    bodies.push(body)
  }
  return { speaker: speakers[0] ?? '', body: bodies.join('\n') }
}

/** 单轮信封剥壳：留对方原话与说话人，剔抬头、括号说明、结尾指令壳、群号提醒。 */
function unwrapSingle(t) {
  // 抬头只在开头窗口里认（T-94）：正文中段引述「xx在群里说：」不当信封，免得半条真话被剥掉。
  if (!BRIDGE_HEADER.test(t.slice(0, BRIDGE_HEAD_WINDOW))) return { speaker: '', body: cleanPlaceholder(stripFishShell(t)) }

  const m = BRIDGE_SPEAKER.exec(t)
  if (m) {
    let body = t.slice(m.index + m[0].length)
    const cut = BRIDGE_TAIL.exec(body)
    if (cut) body = body.slice(0, cut.index)
    return { speaker: m[1], body: cleanPlaceholder(stripFishShell(stripBridgeNotes(body))) }
  }

  // 有信封但无说话人标记：剥抬头、场景说明与指令壳，留中间残片。
  let body = t
  body = body.replace(/##\s*(?:这次|群里有人跟你说话|.{0,12}在群里跟你说话|有个不是.{0,6}的人跟你说话|.{0,12}跟你说话了)[^\n|]*/g, ' ')
  const cut = BRIDGE_TAIL.exec(body)
  if (cut) body = body.slice(0, cut.index)
  return { speaker: '', body: cleanPlaceholder(stripFishShell(stripBridgeNotes(body))) }
}

/**
 * 剥群聊桥接信封。
 * 纯回执壳（「刚才那间房…你回过了」）无新原话，body 返回空交上层跳过。
 * 多轮缝合坨先按轮切块再逐块剥；单轮信封走常规剥壳。
 * @returns {{speaker:string, body:string}}
 */
export function unwrapBridge(raw) {
  const t = collapseWhitespace(raw)
  if (isReceiptShell(t)) return { speaker: '', body: '' }
  return isStitchBlob(t) ? unwrapStitch(t) : unwrapSingle(t)
}

/**
 * 只剔凭据行，不动其它壳。
 *
 * 【会话凭证】行里是 token / key，属于"落库即不该存在"的东西：一旦进正文列或倒排，
 * 展示开关怎么设都晚了一步。所以这条与 `bridgeUnwrapEnabled` 解绑——剥壳关着也照剔。
 */
export function stripSecretShell(raw) {
  return String(raw ?? '').replace(SECRET_LINE, '')
}

/**
 * 群聊信封特征（T-151 收紧）：只认**消息开头**的桥自带抬头，不再认「在群里说」这类散句，
 * 也不认正文中段引述 / 贴回的回放块（那些是转述，不是这一轮的群消息）。
 *   - `## 群里有人跟你说话` / `## 他在群里跟你说话`（可带前置 `## 这次`）
 *   - `【群聊提醒】群号:`（行首）
 *   - `_ XX在群里说：`（行首，桥模板的下划线说话人行）
 * @type {RegExp}
 */
const GROUP_ENVELOPE = /^\s*(?:##\s*这次\s*\n+\s*)?(?:##\s*(?:群里有人跟你说话|(?:他|[^\s#]{1,12})在群里跟你说话)\s*(?:\n|$)|【群聊提醒】群号[:：]|_\s*[^\s：:]{1,20}在群里说[:：])/

/**
 * 私聊桥信封特征（T-152 / channel 推导用）：同样只认消息开头的桥自带抬头。
 *   - `## 他跟你说话了`（可带前置 `## 这次`）
 *   - `会话:private:<号>`（行首）
 * @type {RegExp}
 */
const PRIVATE_ENVELOPE = /^\s*(?:##\s*这次\s*\n+\s*)?(?:##\s*(?:他|[^\s#]{1,12})跟你说话了\s*(?:\n|$)|会话:private:\d+)/

/** 这段正文是不是从群聊信封里剥出来的（T-151 收紧：只认桥自带抬头，不含泛泛的"群"字）。 */
export function looksLikeGroupEnvelope(text) {
  return GROUP_ENVELOPE.test(String(text ?? ''))
}

/**
 * 桥信封判定（T-151/T-152）：返回这一条 `user/message` 原始正文的信封类型与号。
 * 群信封优先于私聊信封（混合回放块以群为准）。取不到号回空串，由调用方按会话兜底或写 unknown。
 * @param {string} text 原始正文（未剥壳）
 * @returns {{group:boolean, private:boolean, groupId:string, privateId:string}}
 */
export function bridgeEnvelopeOf(text) {
  const t = String(text ?? '')
  const group = GROUP_ENVELOPE.test(t)
  const priv = !group && PRIVATE_ENVELOPE.test(t)
  const gid = (t.match(/【群聊提醒】群号[:：]\s*(\d+)/) || t.match(/会话:group:(\d+)/) || [])[1] || ''
  const pid = (t.match(/会话:private:(\d+)/) || [])[1] || ''
  return { group, private: priv, groupId: gid, privateId: pid }
}

/** 取群信封里的说话人昵称（与 unwrapBridge 同尺，取不到回空串）；仅作昵称提取助手，不参与会话场次判定。 */
export function bridgeSpeakerOf(text) {
  const m = BRIDGE_SPEAKER.exec(String(text ?? ''))
  return m ? String(m[1] ?? '') : ''
}

/** 渠道 id 归一：空 / 非数字群号留着，空写成 `unknown`（判不出具体是哪个群，但仍知道是群）。 */
function channelId(raw) {
  const s = String(raw ?? '').trim()
  return s || 'unknown'
}

/**
 * 渠道规范形态（T-152）：与 qq-bridge 的 channel 命名一致——`qq-group:<群号>` / `qq-private:<号>`。
 * 兼容旧预期形态 `qqb-g-<号>` / `qqb-p-<号>` 与 guess 前缀 `group:` / `private:`；认不出的原样返回。
 * @param {string} raw
 * @returns {string} 规范化 channel；空串表示没有渠道证据
 */
export function normalizeChannel(raw) {
  const s = String(raw ?? '').trim()
  if (!s) return ''
  let m = s.match(/^qq-group[:\-]\s*(.*)$/i) || s.match(/^group[:\-]\s*(.*)$/i) || s.match(/^qqb-g-(.*)$/i)
  if (m) return `qq-group:${channelId(m[1])}`
  m = s.match(/^qq-private[:\-]\s*(.*)$/i) || s.match(/^private[:\-]\s*(.*)$/i) || s.match(/^qqb-p-(.*)$/i)
  if (m) return `qq-private:${channelId(m[1])}`
  return s
}

/**
 * 从会话身份里取桥的群号 / 私聊号（T-152）：
 *   - 旧桥会话 id 前缀 `qqb-g-<号>` / `qqb-p-<号>`；
 *   - 桥给群房起的标题「跟示例主人说话·群聊（qq-group:<号>）」；
 *   - 会话 id / 标题里的 `qq-group:<号>` / `qq-private:<号>`。
 * 取不到回空串（不猜）。
 * @param {{id?:string, title?:string}} session
 * @returns {{groupId:string, privateId:string}}
 */
export function channelIdFromSession(session = {}) {
  const sid = String(session?.id ?? '')
  const title = String(session?.title ?? '')
  const g = (sid.match(/^qqb-g-(.+)$/) || title.match(/qq-group[:\-]\s*(\d+)/) || sid.match(/^qq-group[:\-]\s*(.+)$/) || [])[1] || ''
  const p = (sid.match(/^qqb-p-(.+)$/) || title.match(/qq-private[:\-]\s*(\d+)/) || sid.match(/^qq-private[:\-]\s*(.+)$/) || [])[1] || ''
  return { groupId: g ? channelId(g) : '', privateId: p ? channelId(p) : '' }
}



/**
 * 这句「他/她的话」其实是宿主 / 系统塞进上下文的文本吗（0.6.0 审计 P1-1，与上游 dsh-fish 1.4.2 同尺）。
 *
 * 宿主会把整块系统材料做成带属性的标签（如 `<memory-context source="…" file="…">`）或固定前缀提示，
 * 作为 user/message 正文塞进上下文。命中即按注入算：不进 entries、不进倒排与实体。
 * 宁可少引一句，也不能把系统提示当对方说过的话念出来（同上游 schema.js:396-414）。
 */
const SYSTEM_HEARD = [
  /^\s*\[model changed/i,
  /^\s*\[retrieved memory reference/i,
  /^\s*browser time zone for this (?:request|call)/i,
  /^\s*time sampled while preparing/i,
  /^\s*user set model/i,
  /^\s*the following workspace instructions/i,
  /^\s*<user_message\b/i,
  /assistant turns above this point/i,
  /^<[a-z][\w.:-]*\b[^>]*\b(?:source|file)\s*=\s*(?:"[^"]+"|'[^']+'|[^\s>"']+)/i,
]

/**
 * T-542 引语前缀：系统材料被套进「你（主人）说的：…」这层引语壳时，
 * 只认「你（主人）说的：」这一种固定前缀（冒号兼容半角，前缀后允许空白）再判 SYSTEM_HEARD。
 * 不泛化成「你说：」，也不动普通消息的正文。
 */
const QUOTE_PREFIX = /^\s*你（主人）说的\s*[：:]\s*/

export function looksLikeSystemHeard(text) {
  const t = String(text ?? '').trim().replace(QUOTE_PREFIX, '').trim()
  if (!t) return false
  return SYSTEM_HEARD.some((re) => re.test(t))
}

/**
 * 剥掉「（她主动说）」旁注（上游 1.4.1 / issue #268 之前写进正文的系统旁注）。
 *
 * 上游从 1.4.1 起把这句话改成独立标记、不再塞正文，读旧账时也统一去掉（`clip.js:44`）。
 * 升级前落盘的事件里仍有这个前缀，心海入库前同样剥掉，免得检索出去的话带着系统旁注。
 */
const PROACTIVE_NOTE = /^(?:（她主动说）\s*)+/

export function stripProactiveNote(text) {
  const s = String(text ?? '')
  return s ? s.replace(PROACTIVE_NOTE, '') : s
}
