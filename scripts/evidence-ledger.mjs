#!/usr/bin/env node
/**
 * scripts/evidence-ledger.mjs —— T-43 证据账 · 零原文用量对账 CLI（本地离线，零依赖）。
 *
 * 不是计费代理、不连接上游、不自动运行、不写活库。只读离线输入，写你指定的输出账本。
 *
 * 退出码：0 成功（含重复 requestId 的幂等跳过）；1 输入 / 账本 / 用法错误；
 *         2 路径拒绝（REFUSE_LIVE_PATH / REFUSE_SAME_PATH，此时不创建、不写入）。
 */

import { closeSync, fsyncSync, mkdirSync, openSync, readFileSync, statSync, writeSync } from 'node:fs'
import { homedir } from 'node:os'
import { dirname, resolve } from 'node:path'
import {
  cleanRequestRecord,
  EvidenceLedgerError,
  planAppend,
  planAppendRecords,
  redactSecrets,
  serializeLedgerRows,
  verifyLedgerText,
} from '../lib/governance/evidence-ledger.js'
import {
  assertDistinctIO,
  assertNotLivePath,
  collectLiveRoots,
  EvidencePathError,
  REFUSE_LIVE_PATH,
  REFUSE_SAME_PATH,
} from '../lib/governance/evidence-ledger-safety.js'
import { sliceDshSession } from '../lib/governance/dsh-session-slice.js'

const HELP = [
  '证据账 · 零原文用量对账 (T-43) —— 本地离线、零依赖、只写账本。',
  '',
  '用法:',
  '  node scripts/evidence-ledger.mjs append --in <manifest.json|jsonl> --out <ledger.jsonl> [选项]',
  '  node scripts/evidence-ledger.mjs slice  --in <session.v4.jsonl[.zstd]> --out <ledger.jsonl> [选项]',
  '  node scripts/evidence-ledger.mjs verify --ledger <ledger.jsonl> [--json]',
  '',
  '命令:',
  '  append   读离线 manifest（JSON 单条 / 数组 / {requests:[...]} / JSONL），追加 usage 行。',
  '  slice    读 DSH v4 会话的离线副本（.jsonl / .jsonl.zstd / .gz），只取真实用户对话与助手文本，',
  '           每条 assistant/message 生成一条请求记录并追加。',
  '  verify   只读校验整本账：JSONL、schema、seq、prevHash 链、行 hash、requestId 唯一。',
  '  （export 是 append 的别名；省略命令且给了 --in/--out 时按 append 处理。）',
  '',
  '选项:',
  '  -i, --in <path>        输入文件（离线副本；append 的 manifest 或 slice 的会话导出）',
  '  -o, --out <path>       输出账本 JSONL（不存在则新建，存在则校验后追加；绝不覆盖）',
  '      --ledger <path>    verify 的账本路径（也可用 --in）',
  '      --now <ISO时间>    记录时间（默认当前 UTC；测试可固定）',
  '      --limit <n>        append: 只取前 n 条记录；slice: 切片最多 n 条请求',
  '      --skip <n>         slice: 跳过前 n 条请求（先跳过，再 limit）',
  '      --dry-run          只规划、打印汇总；不创建文件/目录、不写账本',
  '      --json             成功或失败都以一行 JSON 输出到 stdout（错误行仍写 stderr）',
  '      --live-root <dir>  额外视作线上目录拒绝的根（可重复），只用于扩大拒绝面',
  '  -h, --help             显示本帮助',
  '',
  '输入 manifest 一条请求的字段:',
  '  requestId  必填唯一字符串（不能含空白/控制字符，不能像密钥）',
  '  messages   必填数组；role=user|assistant 的文本才会进入清洗清单（system/developer/tool 等丢弃）',
  '  model, time (ISO 或 epoch 毫秒), options（白名单）可选',
  '  usage      {inputTokens, outputTokens, totalTokens?, cacheReadTokens?, ...}（真实用量）',
  '  usageSource reported | estimated | unavailable（缺省时：有 usage 视为 reported，否则 estimated）',
  '  response   可选：助手文本（只用于 output 估算，不进 requestHash）',
  '',
  '示例:',
  '  # 纯离线 manifest → 新账本',
  '  node scripts/evidence-ledger.mjs append --in ./requests.jsonl --out ./evidence-ledger.jsonl --now 2026-12-27T00:00:00Z',
  '  # 追加并先演练（不写文件）',
  '  node scripts/evidence-ledger.mjs append --in ./requests.jsonl --out ./evidence-ledger.jsonl --dry-run --json',
  '  # DSH 离线副本切片（先复制到非线上目录；直接指线上目录会 REFUSE_LIVE_PATH 退出 2）',
  '  node scripts/evidence-ledger.mjs slice --in ./session.v4.jsonl.zstd --out ./ledger.jsonl --limit 50',
  '  # 校验账本',
  '  node scripts/evidence-ledger.mjs verify --ledger ./evidence-ledger.jsonl --json',
  '',
  '隐私: 账本只存 requestHash / 标量计数 / 用量 / 估算 / 差额 / 来源；正文在哈希前清洗但不落盘。',
  '      错误信息不回显输入内容，只含 CODE / PATH / 计数。',
].join('\n')

const COMMANDS = new Set(['append', 'slice', 'verify'])
const VALUE_FLAGS = new Map([
  ['--in', 'input'], ['--input', 'input'], ['-i', 'input'],
  ['--out', 'output'], ['--output', 'output'], ['-o', 'output'],
  ['--ledger', 'ledger'], ['--now', 'now'], ['--limit', 'limit'], ['--skip', 'skip'],
])

function usageError(message) {
  return new EvidenceLedgerError('USAGE', message)
}

function parseCliArgs(argv) {
  let command = null
  let index = 0
  if (argv.length > 0 && !argv[0].startsWith('-')) {
    const first = argv[0]
    if (first === 'help') { index = 1; return { help: true } }
    if (COMMANDS.has(first)) { command = first; index = 1 }
    else if (first === 'export') { command = 'append'; index = 1 }
    else throw usageError('unknown command')
  }
  const values = {}
  const liveRoots = []
  let dryRun = false
  let json = false
  let help = false
  for (; index < argv.length; index++) {
    const arg = argv[index]
    if (arg === '--help' || arg === '-h') { help = true; continue }
    if (arg === '--dry-run') { dryRun = true; continue }
    if (arg === '--json') { json = true; continue }
    let name = arg
    let inlineValue
    const eq = arg.startsWith('--') ? arg.indexOf('=') : -1
    if (eq > 0) { name = arg.slice(0, eq); inlineValue = arg.slice(eq + 1) }
    if (name === '--live-root') {
      let value = inlineValue
      if (value === undefined) { value = argv[++index] }
      if (typeof value !== 'string' || value === '') throw usageError('--live-root requires a directory')
      liveRoots.push(value)
      continue
    }
    const canonical = VALUE_FLAGS.get(name)
    if (!canonical) throw usageError('unknown option: ' + name)
    let value = inlineValue
    if (value === undefined) value = argv[++index]
    if (typeof value !== 'string') throw usageError(name + ' requires a value')
    values[canonical] = value
  }
  if (help) return { help: true }
  if (command === null) command = 'append'
  return { command, values, liveRoots, dryRun, json }
}

function parseNonNegativeInt(value, name, { allowZero = true } = {}) {
  if (value === undefined) return null
  if (!/^\d+$/.test(value)) throw usageError(name + ' must be an integer')
  const number = Number(value)
  if (!Number.isSafeInteger(number) || (!allowZero && number < 1)) throw usageError(name + ' is out of range')
  return number
}

function guardPath(path, roots, role) {
  try {
    assertNotLivePath(path, roots, role)
  } catch (error) {
    if (error instanceof EvidencePathError) {
      error.details = { ...(error.details || {}), role, path }
    }
    throw error
  }
}

function sanitizeMessage(message) {
  let text = String(message ?? '').replace(/[\u0000-\u001f\u007f]+/g, ' ').trim()
  text = redactSecrets(text).text
  if (text.length > 300) text = text.slice(0, 300) + '…'
  return text
}

function errorInfo(error) {
  if (error instanceof EvidencePathError) {
    return {
      code: error.code,
      message: sanitizeMessage(error.message),
      role: error.role || null,
      path: error.details?.path ?? null,
    }
  }
  if (error instanceof EvidenceLedgerError) {
    const details = error.details && typeof error.details === 'object' ? { ...error.details } : {}
    return { code: error.code, message: sanitizeMessage(error.message), ...details }
  }
  return {
    code: 'INTERNAL_ERROR',
    message: 'unexpected ' + (error && error.name ? error.name : 'error') + (error && error.code ? ': ' + String(error.code) : ''),
  }
}

function emitJson(value) {
  process.stdout.write(JSON.stringify(value) + '\n')
}

function readIfExists(path, role) {
  let stat
  try { stat = statSync(path) } catch (error) {
    if (error && error.code === 'ENOENT') return null
    throw new EvidenceLedgerError('INPUT_UNREADABLE', 'cannot stat ' + role + ' file', { role })
  }
  if (!stat.isFile()) {
    if (role === 'input') throw new EvidenceLedgerError('INPUT_NOT_FILE', 'input path is not a regular file')
    throw new EvidenceLedgerError('OUTPUT_NOT_FILE', 'output path exists and is not a regular file')
  }
  try { return readFileSync(path) } catch { throw new EvidenceLedgerError('INPUT_UNREADABLE', 'cannot read ' + role + ' file', { role }) }
}

function writeNewLedger(path, text) {
  mkdirSync(dirname(path), { recursive: true })
  const fd = openSync(path, 'wx', 0o600)
  try {
    writeSync(fd, text, null, 'utf8')
    fsyncSync(fd)
  } finally {
    closeSync(fd)
  }
}

function appendLedger(path, prefix, text) {
  const fd = openSync(path, 'a', 0o600)
  try {
    if (prefix) writeSync(fd, prefix, null, 'utf8')
    writeSync(fd, text, null, 'utf8')
    fsyncSync(fd)
  } finally {
    closeSync(fd)
  }
}

function requireValue(values, key, flag) {
  const value = values[key]
  if (value === undefined || value === '') throw usageError('missing ' + flag)
  return value
}

function runWriteCommand(parsed) {
  const { command, values, dryRun, json } = parsed
  const inputArg = requireValue(values, 'input', '--in')
  const outputArg = requireValue(values, 'output', '--out')
  const cwd = process.cwd()
  const inputPath = resolve(cwd, inputArg)
  const outputPath = resolve(cwd, outputArg)
  const roots = collectLiveRoots({ env: process.env, home: homedir(), extra: parsed.liveRoots })
  guardPath(inputPath, roots, 'input')
  guardPath(outputPath, roots, 'output')
  assertDistinctIO(inputPath, outputPath)

  let limit = null
  let skip = 0
  if (command === 'append') {
    limit = parseNonNegativeInt(values.limit, '--limit', { allowZero: false })
    if (values.skip !== undefined) throw usageError('--skip is only valid for slice')
  } else {
    limit = parseNonNegativeInt(values.limit, '--limit', { allowZero: false })
    const parsedSkip = parseNonNegativeInt(values.skip, '--skip')
    skip = parsedSkip === null ? 0 : parsedSkip
  }

  const inputBuffer = readIfExists(inputPath, 'input')
  if (inputBuffer === null) throw new EvidenceLedgerError('INPUT_NOT_FOUND', 'input file does not exist')
  const existingBuffer = readIfExists(outputPath, 'output')
  const ledgerText = existingBuffer === null ? null : existingBuffer.toString('utf8')

  let plan
  let sliceSummary = null
  if (command === 'append') {
    plan = planAppend({ manifestText: inputBuffer.toString('utf8'), ledgerText, nowIso: values.now ?? null, limit })
  } else {
    const slice = sliceDshSession(inputBuffer, { skip, limit })
    sliceSummary = {
      sessionId: slice.sessionId,
      sessionVersion: slice.sessionVersion,
      totalRecords: slice.totalRecords,
      selectedRecords: slice.selectedRecords,
      skip: slice.skip,
      limit: slice.limit,
      stats: slice.stats,
    }
    if (slice.totalRecords === 0) throw new EvidenceLedgerError('EMPTY_INPUT', 'session has no assistant messages to record')
    if (slice.selectedRecords === 0) throw new EvidenceLedgerError('EMPTY_INPUT', 'slice selected no request records')
    plan = planAppendRecords(slice.records, { ledgerText, nowIso: values.now ?? null })
  }

  const willWrite = plan.createHeader ? plan.rows.length > 0 : plan.rows.length > 0
  let written = false
  if (!dryRun && willWrite) {
    if (plan.createHeader) {
      writeNewLedger(outputPath, serializeLedgerRows([plan.header, ...plan.rows]))
    } else {
      const needsNewline = ledgerText !== null && ledgerText.length > 0 && !ledgerText.endsWith('\n')
      appendLedger(outputPath, needsNewline ? '\n' : '', serializeLedgerRows(plan.rows))
    }
    written = true
  }

  const summary = {
    ok: true,
    command,
    dryRun: Boolean(dryRun),
    written,
    input: inputPath,
    output: outputPath,
    added: plan.rows.length,
    duplicates: plan.duplicates,
    totalRecords: plan.totalRecords,
    selectedRecords: plan.selectedRecords,
    existingEntries: plan.existingCount,
    entryCount: plan.entryCount,
    createdLedger: plan.createHeader,
    recordedAt: plan.nowIso,
    lastHash: plan.rows.length ? plan.rows[plan.rows.length - 1].hash : null,
    ...(sliceSummary || {}),
  }
  if (json) {
    emitJson(summary)
  } else {
    const mode = dryRun ? ' dry-run' : ''
    let line = 'evidence-ledger: ' + command + mode + ' ok added=' + plan.rows.length + ' duplicates=' + plan.duplicates + ' entries=' + plan.entryCount + ' output=' + outputPath
    if (sliceSummary) line += ' session=' + sliceSummary.sessionId + ' selected=' + sliceSummary.selectedRecords + '/' + sliceSummary.totalRecords
    process.stdout.write(line + '\n')
  }
  return 0
}

function runVerify(parsed) {
  const { values, json } = parsed
  const ledgerArg = values.ledger !== undefined ? values.ledger : values.input
  if (ledgerArg === undefined || ledgerArg === '') throw usageError('verify requires --ledger <path>')
  const ledgerPath = resolve(process.cwd(), ledgerArg)
  const roots = collectLiveRoots({ env: process.env, home: homedir(), extra: parsed.liveRoots })
  guardPath(ledgerPath, roots, 'ledger')
  const buffer = readIfExists(ledgerPath, 'input')
  if (buffer === null) throw new EvidenceLedgerError('LEDGER_NOT_FOUND', 'ledger file does not exist')
  const verified = verifyLedgerText(buffer)
  if (!verified.ok) {
    const details = { reason: verified.reason }
    if (verified.line) details.line = verified.line
    throw new EvidenceLedgerError('LEDGER_INVALID', 'ledger verification failed', details)
  }
  const summary = {
    ok: true,
    command: 'verify',
    ledger: ledgerPath,
    entries: verified.count,
    lastHash: verified.lastHash,
    createdAt: verified.header.createdAt,
    hashAlgorithm: verified.header.hashAlgorithm,
    canonicalization: verified.header.canonicalization,
  }
  if (json) emitJson(summary)
  else process.stdout.write('evidence-ledger: verify ok entries=' + verified.count + ' lastHash=' + verified.lastHash + '\n')
  return 0
}

function main(argv) {
  const wantsHelp = argv.includes('--help') || argv.includes('-h') || argv[0] === 'help'
  if (wantsHelp || argv.length === 0) {
    process.stdout.write(HELP + '\n')
    return 0
  }
  let parsed
  try {
    parsed = parseCliArgs(argv)
  } catch (error) {
    emitFailure(error, argv.includes('--json'))
    return (error instanceof EvidencePathError) ? 2 : 1
  }
  if (parsed.help) {
    process.stdout.write(HELP + '\n')
    return 0
  }
  try {
    const code = parsed.command === 'verify' ? runVerify(parsed) : runWriteCommand(parsed)
    return code
  } catch (error) {
    emitFailure(error, parsed.json)
    return (error instanceof EvidencePathError) ? 2 : 1
  }
}

function emitFailure(error, json) {
  const info = errorInfo(error)
  let line = 'evidence-ledger: ' + info.code
  if (info.role) line += ' role=' + info.role
  if (info.path) line += ' path=' + info.path
  if (info.reason) line += ' reason=' + info.reason
  if (info.line) line += ' line=' + info.line
  if (info.message && info.message !== info.code) line += ' message=' + info.message
  process.stderr.write(line + '\n')
  if (json) emitJson({ ok: false, ...info })
}

process.exitCode = main(process.argv.slice(2))
