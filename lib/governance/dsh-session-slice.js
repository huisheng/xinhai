/**
 * governance/dsh-session-slice.js —— T-43 DSH v4 会话离线只读切片（零依赖）。
 *
 * 输入：DSH session.v4.jsonl(.zstd) 的「离线副本」文本或 Buffer。不写文件、不联网。
 * 输出：可直接交给 evidence-ledger 的 manifest records：
 *   { requestId, model, time, messages, response, usage? }
 *
 * 只纳入：
 *   - user/message 且 data.source.kind === 'user'（真正的用户对话）
 *   - assistant/message 的文本块（思考块 / tool-call 不入清单）
 * 一律跳过：system/message、runtime-context、skill-catalog、time-context、tool-jobs、
 * agent-message、schedule、fish-wake 等注水上下文；tool/result 等事件也不入。
 * 每条 assistant/message（一次模型回复）对应一条请求记录，
 * requestId = `${sessionId}:${event.seq}`，messages 是「截至该回复之前」的清洗后对话快照。
 *
 * 注意：这里不是重建完整的 provider 请求体（不含 system prompt / tools / 思考 / 工具结果），
 * requestHash 是「清洗后对话清单」的稳定指纹，不是线上请求原字节的哈希。
 */

import { gunzipSync, zstdDecompressSync } from 'node:zlib'
import {
  cleanMessages,
  EvidenceLedgerError,
  isPlainObject,
} from './evidence-ledger.js'

const DSH_SESSION_SLICE_VERSION = 1
const DSH_SESSION_SUPPORTED_VERSION = 4

const ZSTD_MAGIC = [0x28, 0xb5, 0x2f, 0xfd]
const GZIP_MAGIC = [0x1f, 0x8b]

function startsWithBytes(buffer, magic) {
  if (buffer.length < magic.length) return false
  for (let i = 0; i < magic.length; i++) if (buffer[i] !== magic[i]) return false
  return true
}

/** 自动识别 zstd / gzip / 纯文本 JSONL；失败时不回显任何原始字节。 */
function decodeDshSession(input) {
  const buffer = Buffer.isBuffer(input) ? input : Buffer.from(String(input ?? ''), 'utf8')
  try {
    if (startsWithBytes(buffer, ZSTD_MAGIC)) return zstdDecompressSync(buffer).toString('utf8')
    if (startsWithBytes(buffer, GZIP_MAGIC)) return gunzipSync(buffer).toString('utf8')
  } catch {
    throw new EvidenceLedgerError('DSH_SESSION_DECODE_FAILED', 'cannot decode compressed session (zstd/gzip)')
  }
  return buffer.toString('utf8')
}

function invalid(line, reason) {
  const error = new EvidenceLedgerError('DSH_SESSION_INVALID', 'reason=' + reason + (line ? ' line=' + line : ''))
  error.details = { reason, line: line || null }
  return error
}

function normalizeSliceNumber(value, code, { allowNull = false, min = 0 } = {}) {
  if (value === null || value === undefined) {
    if (allowNull) return null
    return 0
  }
  if (!Number.isSafeInteger(value) || value < min) {
    throw new EvidenceLedgerError(code, code === 'BAD_LIMIT' ? 'limit must be a positive integer' : 'skip must be a non-negative integer')
  }
  return value
}


/**
 * 读取并切片 DSH v4 会话文本。不读盘（调用方已把离线副本读入）。
 * @param {string|Buffer} input
 * @param {{skip?: number, limit?: number|null}} [options]
 */
export function sliceDshSession(input, { skip = 0, limit = null } = {}) {
  const skipCount = normalizeSliceNumber(skip, 'BAD_SKIP')
  const limitCount = limit === null || limit === undefined ? null : normalizeSliceNumber(limit, 'BAD_LIMIT', { allowNull: true, min: 1 })

  let text = decodeDshSession(input)
  if (text.charCodeAt(0) === 0xfeff) text = text.slice(1)
  if (text.trim() === '') throw invalid(null, 'empty')
  const lines = text.split('\n')
  const parsed = []
  for (let index = 0; index < lines.length; index++) {
    let line = lines[index]
    if (line.endsWith('\r')) line = line.slice(0, -1)
    if (line.trim() === '') continue
    let value
    try { value = JSON.parse(line) } catch { throw invalid(index + 1, 'bad-json') }
    if (!isPlainObject(value)) throw invalid(index + 1, 'not-object')
    parsed.push({ value, line: index + 1 })
  }
  if (parsed.length === 0) throw invalid(null, 'empty')

  const header = parsed[0].value
  if (header.type !== 'session') throw invalid(parsed[0].line, 'missing-session-header')
  if (header.version !== DSH_SESSION_SUPPORTED_VERSION) throw invalid(parsed[0].line, 'unsupported-session-version')
  const sessionId = typeof header.id === 'string' && header.id.trim() ? header.id.trim() : typeof header.sessionId === 'string' ? header.sessionId.trim() : ''
  if (!sessionId || sessionId.length > 120) throw invalid(parsed[0].line, 'missing-session-id')

  const history = []
  const records = []
  const usedRequestIds = new Set()
  const stats = {
    eventLines: parsed.length - 1,
    userMessages: 0,
    injectedUserMessages: 0,
    assistantMessages: 0,
    assistantTextMessages: 0,
    droppedUserParts: 0,
    droppedAssistantParts: 0,
    redactions: 0,
  }
  let model = null

  for (let i = 1; i < parsed.length; i++) {
    const { value: event, line } = parsed[i]
    const type = typeof event.type === 'string' ? event.type : ''
    if (type === 'user/message') {
      const sourceKind = isPlainObject(event.data?.source) ? event.data.source.kind : undefined
      if (sourceKind !== 'user') { stats.injectedUserMessages += 1; continue }
      stats.userMessages += 1
      const cleaned = cleanMessages([{ role: 'user', content: event.data?.content }])
      stats.droppedUserParts += cleaned.droppedParts
      stats.redactions += cleaned.redactions
      if (cleaned.messages.length) history.push(cleaned.messages[0])
      continue
    }
    if (type === 'request/context' || type === 'model/selection') {
      if (typeof event.data?.model === 'string' && event.data.model.trim()) model = event.data.model
      continue
    }
    if (type !== 'assistant/message') continue

    stats.assistantMessages += 1
    const responseContent = event.data?.message?.content
    const seq = Number.isSafeInteger(event.seq) ? event.seq : null
    if (seq === null) throw invalid(line, 'assistant-message-missing-seq')
    const requestId = sessionId + ':' + seq
    if (usedRequestIds.has(requestId)) throw invalid(line, 'duplicate-request-id')
    usedRequestIds.add(requestId)

    const cleanedResponse = cleanMessages([{ role: 'assistant', content: responseContent }])
    const responseText = cleanedResponse.messages.length ? cleanedResponse.messages[0].text : null
    stats.droppedAssistantParts += cleanedResponse.droppedParts
    stats.redactions += cleanedResponse.redactions

    const record = {
      requestId,
      model,
      messages: history.map((message) => ({ role: message.role, text: message.text })),
    }
    if (responseText) record.response = responseText
    if (Number.isFinite(event.time)) record.time = event.time
    if (isPlainObject(event.data?.usage)) record.usage = event.data.usage
    records.push(record)

    if (responseText) {
      stats.assistantTextMessages += 1
      history.push({ role: 'assistant', text: responseText })
    }
  }

  const selected = limitCount === null ? records.slice(skipCount) : records.slice(skipCount, skipCount + limitCount)
  return {
    format: 'dsh-session-slice',
    sliceVersion: DSH_SESSION_SLICE_VERSION,
    sessionVersion: header.version,
    sessionId,
    totalRecords: records.length,
    skip: skipCount,
    limit: limitCount,
    selectedRecords: selected.length,
    records: selected,
    stats,
  }
}
