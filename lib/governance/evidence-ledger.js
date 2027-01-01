/**
 * governance/evidence-ledger.js —— T-43「证据账 · 零原文用量对账」核心（纯函数，零依赖）。
 *
 * 只做三件事：
 *   1. 把离线 manifest 的每条请求按白名单重建成「清洗后请求清单」（对话文本保留、密钥先脱敏），
 *      再对清单做稳定键排序的规范 JSON 序列化并取 SHA-256（requestHash）。
 *   2. 用字符/码点启发式估算 token，与 manifest 提供的 reported usage 对账（差额）。
 *   3. 生成 append-only JSONL 账本：header + usage 行，逐行 prevHash 链式防篡改；
 *      requestId 幂等；同 id 不同 requestHash 则冲突报错。
 *
 * 账本里永远不出现：对话原文、系统提示、思考块、工具输出、日记、密钥/token、撤回墓碑。
 * 本模块不读文件、不联网、不接触活库（文件 IO / 路径安全在 CLI 与 safety 模块）。
 *
 * 关键契约见 docs/evidence-ledger.md。
 */

import { createHash } from 'node:crypto'

const LEDGER_VERSION = 1
const LEDGER_FORMAT = 'dsh-evidence-ledger'
const HASH_ALGORITHM = 'sha256'
const CANONICALIZATION = 'stable-json-v1'
const ESTIMATOR_ID = 'codepoint-heuristic/v1'
const REQUEST_MANIFEST_VERSION = 1
export const GENESIS_HASH = '0'.repeat(64)

/** 估算规则参数：写进 header，便于以后解释 / 复核（不是 tokenizer）。 */
export const ESTIMATOR_SPEC = Object.freeze({
  id: ESTIMATOR_ID,
  codePointsPerToken: 4,
  perMessageOverhead: 4,
  perRequestOverhead: 3,
  perResponseOverhead: 3,
  note: 'character/codepoint heuristic only; not a tokenizer',
})

/** 所有可控错误：message 里绝不放用户正文 / 密钥 / 原始 parse 错误。 */
export class EvidenceLedgerError extends Error {
  constructor(code, message = '', details = {}) {
    super(message || code)
    this.name = 'EvidenceLedgerError'
    this.code = code
    this.details = details
  }
}

function isPlainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

// ── 规范序列化 / SHA-256 ───────────────────────────────────────────────────

/** 稳定键排序的规范 JSON：对象键按 UTF-16 code unit 升序（.sort()），数组保序，无空白。 */
export function stableStringify(value) {
  return writeCanonical(value, 0, new Set())
}

function writeCanonical(value, depth, stack) {
  if (depth > 64) throw new EvidenceLedgerError('BAD_CANONICAL_VALUE', 'nesting too deep')
  if (value === null) return 'null'
  const kind = typeof value
  if (kind === 'string' || kind === 'boolean') return JSON.stringify(value)
  if (kind === 'number') {
    if (!Number.isFinite(value)) throw new EvidenceLedgerError('BAD_CANONICAL_VALUE', 'non-finite number')
    return JSON.stringify(value)
  }
  if (kind === 'object') {
    if (stack.has(value)) throw new EvidenceLedgerError('BAD_CANONICAL_VALUE', 'circular value')
    stack.add(value)
    let out
    try {
      if (Array.isArray(value)) {
        const items = []
        for (const item of value) items.push(writeCanonical(item, depth + 1, stack))
        out = '[' + items.join(',') + ']'
      } else {
        const keys = Object.keys(value).sort()
        const fields = []
        for (const key of keys) {
          if (value[key] === undefined) {
            throw new EvidenceLedgerError('BAD_CANONICAL_VALUE', 'undefined object property')
          }
          fields.push(JSON.stringify(key) + ':' + writeCanonical(value[key], depth + 1, stack))
        }
        out = '{' + fields.join(',') + '}'
      }
    } finally {
      stack.delete(value)
    }
    return out
  }
  throw new EvidenceLedgerError('BAD_CANONICAL_VALUE', 'unsupported value type')
}

export function sha256Hex(value) {
  const hash = createHash('sha256')
  hash.update(typeof value === 'string' ? Buffer.from(value, 'utf8') : value)
  return hash.digest('hex')
}

// ── 密钥 / 凭据脱敏（在哈希与估算之前） ─────────────────────────────────────

// 每一条都只影响清理后的对话文本；命中多少次只进 redactions 标量计数。
const SECRET_RULES = [
  {
    re: /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z0-9 ]*PRIVATE KEY-----/g,
    replace: () => '[REDACTED:private-key]',
  },
  {
    re: /([a-z][a-z0-9+.-]*:\/\/)[^/\s:@]+:[^/\s@]+@/gi,
    replace: (m, scheme) => scheme + '[REDACTED:url-credentials]@',
  },
  {
    re: /\bBearer\s+[A-Za-z0-9._~+/=-]{8,}/gi,
    replace: () => 'Bearer [REDACTED:bearer]',
  },
  {
    re: /\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{4,}\b/g,
    replace: () => '[REDACTED:jwt]',
  },
  {
    re: /\bsk-[A-Za-z0-9_-]{8,}\b/g,
    replace: () => '[REDACTED:key]',
  },
  {
    re: /\b(?:ghp|gho|ghu|ghs|ghr)_[A-Za-z0-9]{16,}\b/g,
    replace: () => '[REDACTED:github-token]',
  },
  {
    re: /\bgithub_pat_[A-Za-z0-9_]{20,}\b/g,
    replace: () => '[REDACTED:github-token]',
  },
  {
    re: /\bxox[baprs]-[A-Za-z0-9-]{10,}\b/g,
    replace: () => '[REDACTED:slack-token]',
  },
  {
    re: /\bAKIA[0-9A-Z]{16}\b/g,
    replace: () => '[REDACTED:aws-key]',
  },
  {
    re: /\bAIza[0-9A-Za-z_-]{20,}\b/g,
    replace: () => '[REDACTED:google-key]',
  },
  {
    re: /\b[a-fA-F0-9]{32,}\b/g,
    replace: () => '[REDACTED:hex-secret]',
  },
  {
    re: /(\b(?:api[_-]?key|apikey|access[_-]?token|refresh[_-]?token|auth[_-]?token|id[_-]?token|client[_-]?secret|secret[_-]?key|private[_-]?key|password|passwd|passphrase|credential|credentials|authorization|cookie|session[_-]?token|token|secret)\b\s*[:=：]\s*)(?:"[^"\n]{4,}"|[^\s,;，；]{4,})/gi,
    replace: (m, prefix) => prefix + '[REDACTED:secret]',
  },
  {
    re: /((?:密钥|私钥|令牌|密码|口令|凭证|授权码)\s*[:=：]\s*)[^\s,;，；]{2,}/g,
    replace: (m, prefix) => prefix + '[REDACTED:secret]',
  },
]

/**
 * 对一段文本做启发式凭据脱敏。返回 { text, count }。
 * 只承诺拦常见形状（详见 docs/evidence-ledger.md 的「限制」）；不保证穷尽。
 */
export function redactSecrets(input) {
  let text = String(input ?? '')
  let count = 0
  for (const rule of SECRET_RULES) {
    text = text.replace(rule.re, (...args) => {
      count += 1
      return rule.replace(...args)
    })
  }
  return { text, count }
}

// ── 分类 / 清洗 ─────────────────────────────────────────────────────────────

const DIALOG_ROLES = new Set(['user', 'assistant'])
const DIALOG_CLASS_VALUES = new Set([
  'user', 'assistant', 'model', 'human', 'ai', 'chat', 'dialogue', 'dialog',
  'message', 'conversation', 'prompt', 'completion', 'input', 'output', 'text',
])
const TEXT_PART_TYPES = new Set(['text', 'input_text', 'output_text'])
const SENSITIVE_FLAG_KEYS = [
  'diary', 'isDiary', 'tombstone', 'isTombstone', 'withdrawn', 'withdrawnAt',
  'retracted', 'recalled', 'deleted', 'deletedAt',
]
// 任何分类标签里出现这些词就按敏感内容丢弃（system / thinking / diary / tombstone...）。
const SENSITIVE_LABEL_RE = /(diary|tombstone|withdraw|recall|retract|deleted|system|developer|thinking|reasoning|tool)/i

function isSensitiveFlagged(value) {
  if (!isPlainObject(value)) return false
  for (const key of SENSITIVE_FLAG_KEYS) {
    if (value[key] !== undefined && value[key] !== null && value[key] !== false) return true
  }
  for (const key of ['tags', 'labels', 'flags']) {
    const list = value[key]
    if (typeof list === 'string' && SENSITIVE_LABEL_RE.test(list)) return true
    if (Array.isArray(list) && list.some((item) => typeof item === 'string' && SENSITIVE_LABEL_RE.test(item))) return true
  }
  return false
}

function isDialogClassification(value) {
  if (value === undefined || value === null) return true
  if (typeof value === 'string') {
    const lower = value.toLowerCase()
    if (!lower) return false
    if (DIALOG_CLASS_VALUES.has(lower)) return true
    return !SENSITIVE_LABEL_RE.test(lower) && /(message|chat|dialog)/.test(lower)
  }
  if (isPlainObject(value)) {
    for (const key of ['kind', 'type', 'channel', 'category']) {
      if (value[key] !== undefined && !isDialogClassification(value[key])) return false
    }
    return true
  }
  return false
}

function isDialogMessage(message) {
  const role = typeof message.role === 'string' ? message.role.trim().toLowerCase() : ''
  if (!DIALOG_ROLES.has(role)) return false
  if (isSensitiveFlagged(message)) return false
  for (const key of ['kind', 'channel', 'category', 'type', 'source']) {
    if (message[key] !== undefined && !isDialogClassification(message[key])) return false
  }
  return true
}

function isSensitivePart(part) {
  if (isSensitiveFlagged(part)) return true
  for (const key of ['kind', 'channel', 'category', 'source']) {
    if (part[key] !== undefined && !isDialogClassification(part[key])) return true
  }
  return false
}

// 从 content 里只挑 text 块；其他类型（reasoning/thinking/tool-call/tool-result/image...）一律丢。
function collectTextParts(content) {
  if (typeof content === 'string') return { ok: true, texts: [content], textParts: 1, droppedParts: 0 }
  const parts = Array.isArray(content) ? content : isPlainObject(content) ? [content] : null
  if (!parts) return { ok: false, texts: [], textParts: 0, droppedParts: 0 }
  const texts = []
  let textParts = 0
  let droppedParts = 0
  for (const part of parts) {
    if (typeof part === 'string') { texts.push(part); textParts += 1; continue }
    if (!isPlainObject(part) || isSensitivePart(part)) { droppedParts += 1; continue }
    if (part.type !== undefined) {
      if (typeof part.type !== 'string' || !TEXT_PART_TYPES.has(part.type.trim().toLowerCase())) {
        droppedParts += 1
        continue
      }
    }
    if (typeof part.text !== 'string') { droppedParts += 1; continue }
    texts.push(part.text)
    textParts += 1
  }
  return { ok: true, texts, textParts, droppedParts }
}

/** 清洗 messages 数组：白名单 role=user|assistant + text 块；敏感分类整条/整块丢。 */
export function cleanMessages(rawMessages) {
  if (!Array.isArray(rawMessages)) throw new EvidenceLedgerError('BAD_MESSAGES', 'messages must be an array')
  if (rawMessages.length > 5000) throw new EvidenceLedgerError('BAD_MESSAGES', 'too many messages')
  const messages = []
  let droppedMessages = 0
  let droppedParts = 0
  let textParts = 0
  let redactions = 0
  for (const message of rawMessages) {
    if (!isPlainObject(message) || !isDialogMessage(message)) { droppedMessages += 1; continue }
    const role = message.role.trim().toLowerCase()
    const content = message.content !== undefined ? message.content : message.text
    const collected = collectTextParts(content)
    if (!collected.ok) { droppedMessages += 1; continue }
    droppedParts += collected.droppedParts
    textParts += collected.textParts
    if (collected.texts.length === 0) { droppedMessages += 1; continue }
    const redacted = redactSecrets(collected.texts.join('\n'))
    redactions += redacted.count
    if (!redacted.text) { droppedMessages += 1; continue }
    messages.push({ role, text: redacted.text })
  }
  return { messages, droppedMessages, droppedParts, textParts, redactions }
}

function cleanResponse(raw) {
  if (raw === undefined || raw === null) return { text: null, textParts: 0, droppedParts: 0, redactions: 0 }
  let content = raw
  if (isPlainObject(raw)) {
    if (isSensitiveFlagged(raw)) return { text: null, textParts: 0, droppedParts: 0, redactions: 0 }
    for (const key of ['kind', 'channel', 'category', 'type', 'source']) {
      if (raw[key] !== undefined && !isDialogClassification(raw[key])) {
        return { text: null, textParts: 0, droppedParts: 0, redactions: 0 }
      }
    }
    if (raw.role !== undefined && !['assistant', 'model', 'ai'].includes(String(raw.role).toLowerCase())) {
      return { text: null, textParts: 0, droppedParts: 0, redactions: 0 }
    }
    if ('content' in raw) content = raw.content
    else if (typeof raw.text === 'string') content = raw.text
    else return { text: null, textParts: 0, droppedParts: 0, redactions: 0 }
  }
  const collected = collectTextParts(content)
  if (!collected.ok || collected.texts.length === 0) {
    return { text: null, textParts: 0, droppedParts: collected.droppedParts, redactions: 0 }
  }
  const redacted = redactSecrets(collected.texts.join('\n'))
  return {
    text: redacted.text || null,
    textParts: collected.textParts,
    droppedParts: collected.droppedParts,
    redactions: redacted.count,
  }
}

function codePointCount(text) {
  return Array.from(text).length
}

function normalizeRequestId(value) {
  if (typeof value !== 'string') throw new EvidenceLedgerError('BAD_REQUEST_ID', 'requestId must be a string')
  const id = value.trim()
  if (!id || id.length > 200) throw new EvidenceLedgerError('BAD_REQUEST_ID', 'requestId must be 1..200 characters')
  if (/[\s\u0000-\u001f\u007f]/u.test(id)) throw new EvidenceLedgerError('BAD_REQUEST_ID', 'requestId must not contain whitespace or control characters')
  if (redactSecrets(id).count > 0) throw new EvidenceLedgerError('BAD_REQUEST_ID', 'requestId looks like a credential; refusing to write it')
  return id
}

function normalizeModel(value) {
  if (value === undefined || value === null) return null
  if (typeof value !== 'string') throw new EvidenceLedgerError('BAD_MODEL', 'model must be a string')
  const model = value.trim()
  if (!model) return null
  if (model.length > 120 || !/^[\p{L}\p{N}._:@/+\- ]+$/u.test(model)) {
    throw new EvidenceLedgerError('BAD_MODEL', 'model must be a short model-name scalar')
  }
  return redactSecrets(model).text
}

function normalizeTimeValue(value) {
  if (value === undefined || value === null) return null
  let ms
  if (typeof value === 'number') ms = value
  else if (typeof value === 'string') {
    const text = value.trim()
    if (!text || text.length > 64) throw new EvidenceLedgerError('BAD_TIME', 'time must be an ISO string or epoch milliseconds')
    ms = Date.parse(text)
  } else {
    throw new EvidenceLedgerError('BAD_TIME', 'time must be an ISO string or epoch milliseconds')
  }
  if (!Number.isFinite(ms) || ms < 0 || ms > 8.64e15) throw new EvidenceLedgerError('BAD_TIME', 'time is out of range')
  const date = new Date(ms)
  if (Number.isNaN(date.getTime())) throw new EvidenceLedgerError('BAD_TIME', 'time is invalid')
  return date.toISOString()
}

/** --now 或内部默认时钟：返回规范 ISO（UTC，毫秒）。 */
export function normalizeNow(value) {
  if (value === undefined || value === null || value === '') return new Date().toISOString()
  if (typeof value !== 'string' || value.length > 64) throw new EvidenceLedgerError('BAD_NOW', '--now must be an ISO date-time string')
  const ms = Date.parse(value)
  if (Number.isNaN(ms) || ms < 0 || ms > 8.64e15) throw new EvidenceLedgerError('BAD_NOW', '--now is invalid')
  return new Date(ms).toISOString()
}

const OPTION_KEYS = [
  'temperature', 'topP', 'topK', 'maxTokens', 'maxOutputTokens', 'presencePenalty',
  'frequencyPenalty', 'seed', 'stop', 'stopSequences', 'reasoningEffort',
]

function cleanOptionScalar(value) {
  if (typeof value === 'number') {
    if (!Number.isFinite(value)) throw new EvidenceLedgerError('BAD_OPTIONS', 'option number is not finite')
    return value
  }
  if (typeof value === 'string') {
    const text = redactSecrets(value).text
    return text.length > 500 ? text.slice(0, 500) : text
  }
  if (typeof value === 'boolean' || value === null) return value
  throw new EvidenceLedgerError('BAD_OPTIONS', 'unsupported option value')
}

function cleanOptions(raw) {
  if (raw === undefined || raw === null) return null
  if (!isPlainObject(raw)) throw new EvidenceLedgerError('BAD_OPTIONS', 'options must be an object')
  const options = {}
  for (const key of OPTION_KEYS) {
    const value = raw[key]
    if (value === undefined) continue
    if (Array.isArray(value)) {
      if (value.length > 128) throw new EvidenceLedgerError('BAD_OPTIONS', 'option list is too long')
      options[key] = value.map(cleanOptionScalar)
    } else {
      options[key] = cleanOptionScalar(value)
    }
  }
  return Object.keys(options).length ? options : null
}

function cleanTools(raw) {
  if (raw === undefined || raw === null) return null
  if (!Array.isArray(raw)) throw new EvidenceLedgerError('BAD_TOOLS', 'tools must be an array')
  const names = []
  for (const item of raw) {
    let name
    if (typeof item === 'string') name = item
    else if (isPlainObject(item)) {
      if (typeof item.name === 'string') name = item.name
      else if (isPlainObject(item.function) && typeof item.function.name === 'string') name = item.function.name
    }
    if (typeof name !== 'string') continue
    const trimmed = name.trim()
    if (!trimmed || trimmed.length > 200) continue
    names.push(redactSecrets(trimmed).text)
  }
  return names.length ? names : null
}

const USAGE_TOKEN_KEYS = [
  'inputTokens', 'outputTokens', 'totalTokens', 'cacheReadTokens', 'cacheWriteTokens', 'reasoningTokens',
]

/** 真实（reported）usage：只接受非负安全整数；totalTokens 缺省 = input + output。 */
function normalizeReportedUsage(raw) {
  if (!isPlainObject(raw)) throw new EvidenceLedgerError('BAD_USAGE', 'usage must be an object')
  const usage = {}
  for (const key of USAGE_TOKEN_KEYS) {
    if (raw[key] === undefined) continue
    let value = raw[key]
    if (typeof value === 'string' && /^\d+$/.test(value)) value = Number(value)
    if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 0) {
      throw new EvidenceLedgerError('BAD_USAGE', 'usage.' + key + ' must be a non-negative integer')
    }
    usage[key] = value
  }
  if (usage.inputTokens === undefined || usage.outputTokens === undefined) {
    throw new EvidenceLedgerError('BAD_USAGE', 'usage requires inputTokens and outputTokens')
  }
  if (usage.totalTokens === undefined) usage.totalTokens = usage.inputTokens + usage.outputTokens
  return usage
}

/** 估算：纯码点启发式（不是 tokenizer）。只吃清洗后的 messages/response 文本。 */
export function buildEstimate({ messages, responseText }) {
  const inputCodePoints = messages.reduce((sum, message) => sum + codePointCount(message.text), 0)
  const inputTokens = Math.ceil(inputCodePoints / ESTIMATOR_SPEC.codePointsPerToken)
    + messages.length * ESTIMATOR_SPEC.perMessageOverhead
    + ESTIMATOR_SPEC.perRequestOverhead
  let responseCodePoints = null
  let outputTokens = null
  if (typeof responseText === 'string' && responseText.length > 0) {
    responseCodePoints = codePointCount(responseText)
    outputTokens = Math.ceil(responseCodePoints / ESTIMATOR_SPEC.codePointsPerToken) + ESTIMATOR_SPEC.perResponseOverhead
  }
  return {
    method: ESTIMATOR_ID,
    inputTokens,
    outputTokens,
    totalTokens: outputTokens === null ? null : inputTokens + outputTokens,
    inputCodePoints,
    outputCodePoints: responseCodePoints,
  }
}

/**
 * 核心：清洗一条 manifest 请求，产出可入账的标量 + 洗净 manifest + requestHash。
 * 输入对象在这里之后不再被读取；返回对象不含任何原始字符串（除受约束的标量外）。
 */
export function cleanRequestRecord(record) {
  if (!isPlainObject(record)) throw new EvidenceLedgerError('INVALID_RECORD', 'record must be an object')
  const requestId = normalizeRequestId(record.requestId)
  if (!Array.isArray(record.messages)) throw new EvidenceLedgerError('MISSING_MESSAGES', 'record.messages must be an array')
  const cleaned = cleanMessages(record.messages)
  const response = cleanResponse(record.response)
  const model = normalizeModel(record.model)
  const requestTime = normalizeTimeValue(record.time !== undefined ? record.time : record.timestamp)
  const options = cleanOptions(record.options !== undefined ? record.options : record.parameters)
  const tools = cleanTools(record.tools)

  const manifest = { v: REQUEST_MANIFEST_VERSION, model, messages: cleaned.messages }
  if (options) manifest.options = options
  if (tools) manifest.tools = tools
  const requestHash = sha256Hex(stableStringify(manifest))

  const rawSource = record.usageSource
  if (rawSource !== undefined && rawSource !== null) {
    if (typeof rawSource !== 'string' || !['reported', 'estimated', 'unavailable'].includes(rawSource)) {
      throw new EvidenceLedgerError('BAD_USAGE_SOURCE', 'usageSource must be reported, estimated, or unavailable')
    }
  }
  let usageSource
  let usage = null
  if (rawSource === 'reported') {
    if (!isPlainObject(record.usage)) throw new EvidenceLedgerError('MISSING_USAGE', 'usageSource=reported requires usage')
    usage = normalizeReportedUsage(record.usage)
    usageSource = 'reported'
  } else if (rawSource === undefined || rawSource === null) {
    if (isPlainObject(record.usage)) {
      usage = normalizeReportedUsage(record.usage)
      usageSource = 'reported'
    } else if (record.usage !== undefined && record.usage !== null) {
      throw new EvidenceLedgerError('BAD_USAGE', 'usage must be an object')
    } else {
      usageSource = 'estimated'
    }
  } else {
    usageSource = 'estimated'
  }

  const estimate = buildEstimate({ messages: cleaned.messages, responseText: response.text })
  let reconciliation = null
  if (usage) {
    reconciliation = {
      basis: 'reported-minus-estimated',
      inputDelta: usage.inputTokens - estimate.inputTokens,
      outputDelta: estimate.outputTokens === null ? null : usage.outputTokens - estimate.outputTokens,
      totalDelta: estimate.totalTokens === null ? null : usage.totalTokens - estimate.totalTokens,
    }
  }

  const requestStats = {
    messages: cleaned.messages.length,
    textParts: cleaned.textParts + response.textParts,
    codePoints: estimate.inputCodePoints,
    responseCodePoints: estimate.outputCodePoints,
    droppedMessages: cleaned.droppedMessages,
    droppedParts: cleaned.droppedParts + response.droppedParts,
    redactions: cleaned.redactions + response.redactions,
  }

  return {
    requestId,
    model,
    requestTime,
    manifest,
    requestHash,
    usageSource,
    usage,
    estimate,
    reconciliation,
    requestStats,
  }
}

// ── 账本行 / 链 / 校验 ────────────────────────────────────────────────────────

function buildHeaderRow(nowIso) {
  const header = {
    v: LEDGER_VERSION,
    type: 'header',
    format: LEDGER_FORMAT,
    createdAt: nowIso,
    hashAlgorithm: HASH_ALGORITHM,
    canonicalization: CANONICALIZATION,
    estimator: { ...ESTIMATOR_SPEC },
    prevHash: GENESIS_HASH,
  }
  header.hash = sha256Hex(stableStringify(header))
  return header
}

function buildUsageRow(clean, { seq, prevHash, nowIso }) {
  const row = {
    v: LEDGER_VERSION,
    type: 'usage',
    seq,
    recordedAt: nowIso,
    requestId: clean.requestId,
    requestHash: clean.requestHash,
    model: clean.model,
    usageSource: clean.usageSource,
    estimate: clean.estimate,
    requestStats: clean.requestStats,
    prevHash,
  }
  if (clean.requestTime) row.requestTime = clean.requestTime
  if (clean.usage) row.usage = clean.usage
  if (clean.reconciliation) row.reconciliation = clean.reconciliation
  row.hash = sha256Hex(stableStringify(row))
  return row
}

/** 除 hash 字段外全部内容的规范 JSON 的 SHA-256（校验时重算）。 */
export function computeRowHash(row) {
  const body = {}
  for (const key of Object.keys(row)) if (key !== 'hash') body[key] = row[key]
  return sha256Hex(stableStringify(body))
}

function invalidLedger(reason, line = null) {
  const result = { ok: false, code: 'LEDGER_INVALID', reason }
  if (line !== null) result.line = line
  return result
}

function isHex64(value) {
  return typeof value === 'string' && /^[0-9a-f]{64}$/.test(value)
}

// 读者侧的字段白名单：即使有人重算整条 hash 链，也拒绝把正文/未知载荷塞进账本行。
const HEADER_KEYS = new Set([
  'v', 'type', 'format', 'createdAt', 'hashAlgorithm', 'canonicalization', 'estimator', 'prevHash', 'hash',
])
const ESTIMATOR_KEYS = new Set([
  'id', 'codePointsPerToken', 'perMessageOverhead', 'perRequestOverhead', 'perResponseOverhead', 'note',
])
const USAGE_ROW_KEYS = new Set([
  'v', 'type', 'seq', 'recordedAt', 'requestId', 'requestHash', 'model', 'usageSource',
  'estimate', 'requestStats', 'prevHash', 'hash', 'requestTime', 'usage', 'reconciliation',
])
const USAGE_KEYS = new Set([
  'inputTokens', 'outputTokens', 'totalTokens', 'cacheReadTokens', 'cacheWriteTokens', 'reasoningTokens',
])
const ESTIMATE_KEYS = new Set([
  'method', 'inputTokens', 'outputTokens', 'totalTokens', 'inputCodePoints', 'outputCodePoints',
])
const REQUEST_STATS_KEYS = new Set([
  'messages', 'textParts', 'codePoints', 'responseCodePoints', 'droppedMessages', 'droppedParts', 'redactions',
])
const RECONCILIATION_KEYS = new Set(['basis', 'inputDelta', 'outputDelta', 'totalDelta'])

function hasOnlyKeys(value, allowed) {
  if (!isPlainObject(value)) return false
  return Object.keys(value).every((key) => allowed.has(key))
}
function isNonNegInt(value) {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0
}
function isNullableInt(value) {
  return value === null || isNonNegInt(value)
}
function validHeaderTypes(h) {
  const e = h.estimator
  return typeof h.createdAt === 'string' && h.createdAt.length > 0 && h.createdAt.length <= 80 &&
    isPlainObject(e) && e.id === ESTIMATOR_ID && typeof e.note === 'string' && e.note.length <= 300 &&
    [e.codePointsPerToken, e.perMessageOverhead, e.perRequestOverhead, e.perResponseOverhead].every((n) => isNonNegInt(n) && n > 0)
}
function validEstimate(e) {
  return isPlainObject(e) && e.method === ESTIMATOR_ID &&
    isNonNegInt(e.inputTokens) && isNullableInt(e.outputTokens) && isNullableInt(e.totalTokens) &&
    isNonNegInt(e.inputCodePoints) && isNullableInt(e.outputCodePoints)
}
function validRequestStats(s) {
  if (!isPlainObject(s)) return false
  return ['messages', 'textParts', 'codePoints', 'droppedMessages', 'droppedParts', 'redactions'].every((key) => isNonNegInt(s[key])) &&
    isNullableInt(s.responseCodePoints)
}
function validUsage(u) {
  if (!isPlainObject(u) || !isNonNegInt(u.inputTokens) || !isNonNegInt(u.outputTokens) || !isNonNegInt(u.totalTokens)) return false
  return Object.keys(u).every((key) => USAGE_KEYS.has(key) && isNonNegInt(u[key]))
}
function isSignedOrNull(v) { return v === null || (typeof v === 'number' && Number.isSafeInteger(v)) }
function validReconciliation(r) {
  return isPlainObject(r) && r.basis === 'reported-minus-estimated' && isSignedOrNull(r.inputDelta) && isSignedOrNull(r.outputDelta) && isSignedOrNull(r.totalDelta)
}
function validUsageRowTypes(row) {
  if (typeof row.recordedAt !== 'string' || !row.recordedAt || row.recordedAt.length > 80) return false
  if (!(row.model === null || typeof row.model === 'string')) return false
  if (!['reported', 'estimated', 'unavailable'].includes(row.usageSource)) return false
  if (row.requestTime !== undefined && (typeof row.requestTime !== 'string' || row.requestTime.length > 80)) return false
  if (!validEstimate(row.estimate) || !validRequestStats(row.requestStats)) return false
  if (row.usage !== undefined && !validUsage(row.usage)) return false
  if (row.reconciliation !== undefined && !validReconciliation(row.reconciliation)) return false
  return true
}
/**
 * 只读校验整本账：JSON 行、header、seq 连续、prevHash 链接、hash 重算、requestId 唯一。
 * 任何畸形输入都返回 {ok:false, code:'LEDGER_INVALID', reason, line?}，不抛、不回显内容。
 */
export function verifyLedgerText(input) {
  let text
  try {
    text = Buffer.isBuffer(input) ? input.toString('utf8') : String(input ?? '')
  } catch {
    return invalidLedger('unreadable')
  }
  if (text.charCodeAt(0) === 0xfeff) text = text.slice(1)
  if (text === '') return invalidLedger('empty')
  const rawLines = text.split('\n')
  if (rawLines.length && rawLines[rawLines.length - 1] === '') rawLines.pop()
  if (rawLines.length === 0) return invalidLedger('empty')
  const rows = []
  for (let i = 0; i < rawLines.length; i++) {
    let line = rawLines[i]
    if (line.endsWith('\r')) line = line.slice(0, -1)
    if (line.trim() === '') return invalidLedger('blank-line', i + 1)
    let value
    try { value = JSON.parse(line) } catch { return invalidLedger('bad-json', i + 1) }
    if (!isPlainObject(value)) return invalidLedger('not-object', i + 1)
    rows.push(value)
  }
  const header = rows[0]
  if (header.type !== 'header') return invalidLedger('missing-header', 1)
  if (header.v !== LEDGER_VERSION) return invalidLedger('unsupported-version', 1)
  if (header.format !== LEDGER_FORMAT) return invalidLedger('bad-format', 1)
  if (header.hashAlgorithm !== HASH_ALGORITHM) return invalidLedger('bad-hash-algorithm', 1)
  if (header.canonicalization !== CANONICALIZATION) return invalidLedger('bad-canonicalization', 1)
  if (header.prevHash !== GENESIS_HASH) return invalidLedger('bad-genesis', 1)
  if (!isHex64(header.hash)) return invalidLedger('bad-hash', 1)
  if (!validHeaderTypes(header)) return invalidLedger('bad-field-type', 1)
  try {
    if (computeRowHash(header) !== header.hash) return invalidLedger('hash-mismatch', 1)
  } catch {
    return invalidLedger('unhashable', 1)
  }
  if (Object.keys(header).some((key) => !HEADER_KEYS.has(key))) return invalidLedger('unexpected-field', 1)
  if (!hasOnlyKeys(header.estimator, ESTIMATOR_KEYS)) return invalidLedger('unexpected-field', 1)

  let prevHash = header.hash
  let expectedSeq = 1
  const seen = new Map()
  const entries = []
  for (let i = 1; i < rows.length; i++) {
    const row = rows[i]
    const line = i + 1
    if (row.type !== 'usage') return invalidLedger(row.type === 'header' ? 'duplicate-header' : 'unknown-type', line)
    if (row.v !== LEDGER_VERSION) return invalidLedger('unsupported-version', line)
    if (!Number.isSafeInteger(row.seq) || row.seq !== expectedSeq) return invalidLedger('seq-mismatch', line)
    if (row.prevHash !== prevHash) return invalidLedger('prev-mismatch', line)
    if (!isHex64(row.hash)) return invalidLedger('bad-hash', line)
    try {
      if (computeRowHash(row) !== row.hash) return invalidLedger('hash-mismatch', line)
    } catch {
      return invalidLedger('unhashable', line)
    }
    if (typeof row.requestId !== 'string' || !row.requestId || !isHex64(row.requestHash)) {
      return invalidLedger('bad-request-fields', line)
    }
    if (seen.has(row.requestId)) return invalidLedger('duplicate-request-id', line)
    if (Object.keys(row).some((key) => !USAGE_ROW_KEYS.has(key))) return invalidLedger('unexpected-field', line)
    if (row.usage !== undefined && !hasOnlyKeys(row.usage, USAGE_KEYS)) return invalidLedger('unexpected-field', line)
    if (!hasOnlyKeys(row.estimate, ESTIMATE_KEYS)) return invalidLedger('unexpected-field', line)
    if (!hasOnlyKeys(row.requestStats, REQUEST_STATS_KEYS)) return invalidLedger('unexpected-field', line)
    if (row.reconciliation !== undefined && !hasOnlyKeys(row.reconciliation, RECONCILIATION_KEYS)) return invalidLedger('unexpected-field', line)
    if (!validUsageRowTypes(row)) return invalidLedger('bad-field-type', line)
    seen.set(row.requestId, row.requestHash)
    entries.push({ seq: row.seq, requestId: row.requestId, requestHash: row.requestHash })
    prevHash = row.hash
    expectedSeq += 1
  }
  return { ok: true, header, rows, entries, count: entries.length, lastHash: prevHash }
}

// ── manifest 读取 / 规划（纯函数，CLI 负责文件 IO） ───────────────────────────

function checkRecordsArray(value, where) {
  if (value.length === 0) throw new EvidenceLedgerError('EMPTY_INPUT', 'input has no request records')
  for (let i = 0; i < value.length; i++) {
    if (!isPlainObject(value[i])) throw new EvidenceLedgerError('BAD_INPUT_SHAPE', 'record ' + (i + 1) + ' in ' + where + ' must be an object')
  }
  return value
}

function recordsFromJsonValue(value) {
  if (Array.isArray(value)) return checkRecordsArray(value, 'top-level array')
  if (!isPlainObject(value)) throw new EvidenceLedgerError('BAD_INPUT_SHAPE', 'input JSON must be an object or array')
  for (const key of ['requests', 'records', 'entries']) {
    if (Array.isArray(value[key])) return checkRecordsArray(value[key], key)
  }
  if ('messages' in value || 'requestId' in value) return [value]
  throw new EvidenceLedgerError('BAD_INPUT_SHAPE', 'expected a request object, an array, or {requests:[...]}')
}

/** 读 manifest：整段 JSON（单条 / 数组 / {requests:[...]}）或 JSONL 自动识别。 */
export function parseManifestInput(input) {
  let text = Buffer.isBuffer(input) ? input.toString('utf8') : String(input ?? '')
  if (text.charCodeAt(0) === 0xfeff) text = text.slice(1)
  if (text.trim() === '') throw new EvidenceLedgerError('EMPTY_INPUT', 'input is empty')
  let whole
  let wholeOk = false
  try { whole = JSON.parse(text); wholeOk = true } catch { wholeOk = false }
  if (wholeOk) return recordsFromJsonValue(whole)
  const lines = text.split('\n')
  const records = []
  for (let i = 0; i < lines.length; i++) {
    let line = lines[i]
    if (line.endsWith('\r')) line = line.slice(0, -1)
    if (line.trim() === '') continue
    let value
    try { value = JSON.parse(line) } catch { throw new EvidenceLedgerError('BAD_INPUT_JSON', 'line ' + (i + 1)) }
    if (!isPlainObject(value)) throw new EvidenceLedgerError('BAD_INPUT_SHAPE', 'line ' + (i + 1) + ' must be a JSON object')
    records.push(value)
  }
  if (records.length === 0) throw new EvidenceLedgerError('EMPTY_INPUT', 'input is empty')
  return records
}

/**
 * 规划一次 append：给定已有账本文本（无则 null）、manifest 文本、时间与 limit。
 * 不改文件；返回 header（仅新账本）、待追加 rows、重复跳过数等。
 */
export function planAppend({ manifestText, ledgerText = null, nowIso = null, limit = null }) {
  const records = parseManifestInput(manifestText)
  return planAppendRecords(records, { ledgerText, nowIso, limit })
}

export function planAppendRecords(records, { ledgerText = null, nowIso = null, limit = null } = {}) {
  const now = normalizeNow(nowIso)
  if (limit !== null && limit !== undefined && (!Number.isSafeInteger(limit) || limit < 1)) {
    throw new EvidenceLedgerError('BAD_LIMIT', 'limit must be a positive integer')
  }
  if (!Array.isArray(records)) throw new EvidenceLedgerError('BAD_INPUT_SHAPE', 'records must be an array')
  const selected = limit === null || limit === undefined ? records : records.slice(0, limit)

  let existing = null
  if (ledgerText !== null && ledgerText !== undefined) {
    const verified = verifyLedgerText(ledgerText)
    if (!verified.ok) {
      const error = new EvidenceLedgerError('LEDGER_INVALID', 'reason=' + verified.reason + (verified.line ? ' line=' + verified.line : ''))
      error.details = { reason: verified.reason, line: verified.line ?? null }
      throw error
    }
    existing = verified
  }
  const known = new Map()
  let nextSeq = 1
  let prevHash = GENESIS_HASH
  let header = null
  if (existing) {
    for (const entry of existing.entries) known.set(entry.requestId, entry.requestHash)
    nextSeq = existing.count + 1
    prevHash = existing.lastHash
  } else {
    // 新账本：第一条 usage 行必须链接到 header.hash（不是创世零）。
    header = buildHeaderRow(now)
    prevHash = header.hash
  }

  const rows = []
  let duplicates = 0
  for (let i = 0; i < selected.length; i++) {
    let clean
    try {
      clean = cleanRequestRecord(selected[i])
    } catch (error) {
      if (error instanceof EvidenceLedgerError) {
        error.message = error.message + ' [record ' + (i + 1) + ']'
        error.details = { ...(error.details || {}), record: i + 1 }
      }
      throw error
    }
    const previousHash = known.get(clean.requestId)
    if (previousHash !== undefined) {
      if (previousHash === clean.requestHash) { duplicates += 1; continue }
      const error = new EvidenceLedgerError('REQUEST_ID_CONFLICT', 'record ' + (i + 1) + ': requestId already recorded with a different requestHash')
      error.details = { record: i + 1 }
      throw error
    }
    known.set(clean.requestId, clean.requestHash)
    const row = buildUsageRow(clean, { seq: nextSeq, prevHash, nowIso: now })
    rows.push(row)
    prevHash = row.hash
    nextSeq += 1
  }
  const existingCount = existing ? existing.count : 0
  return {
    nowIso: now,
    createHeader: existing === null,
    header,
    rows,
    duplicates,
    totalRecords: records.length,
    selectedRecords: selected.length,
    existingCount,
    entryCount: existingCount + rows.length,
  }
}

/** 账本行（header + usage 行）→ UTF-8 LF 文本。 */
export function serializeLedgerRows(rows) {
  if (!Array.isArray(rows)) throw new EvidenceLedgerError('BAD_LEDGER_ROWS', 'rows must be an array')
  if (rows.length === 0) return ''
  return rows.map((row) => stableStringify(row)).join('\n') + '\n'
}

export { isPlainObject }
