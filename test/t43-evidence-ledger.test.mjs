/**
 * T-43 证据账（零原文用量对账）：纯函数 + CLI e2e + 路径拒绝 + DSH 切片。
 * 只使用临时目录；绝不写真实活库 / 真实活目录。
 */
import { test, before, after } from 'node:test'
import assert from 'node:assert/strict'
import {
  existsSync, linkSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, symlinkSync, writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { delimiter, dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { spawnSync } from 'node:child_process'
import { zstdCompressSync } from 'node:zlib'
import {
  ESTIMATOR_SPEC,
  EvidenceLedgerError,
  GENESIS_HASH,
  buildEstimate,
  cleanRequestRecord,
  computeRowHash,
  parseManifestInput,
  planAppendRecords,
  redactSecrets,
  serializeLedgerRows,
  sha256Hex,
  stableStringify,
  verifyLedgerText,
} from '../lib/governance/evidence-ledger.js'
import {
  collectLiveRoots,
  isPathInside,
  nearestRealPath,
} from '../lib/governance/evidence-ledger-safety.js'
import { sliceDshSession } from '../lib/governance/dsh-session-slice.js'

const HERE = dirname(fileURLToPath(import.meta.url))
const REPO = resolve(HERE, '..')
const CLI = join(REPO, 'scripts', 'evidence-ledger.mjs')
const NOW = '2026-12-27T00:00:00.000Z'

let tmp
before(() => { tmp = mkdtempSync(join(tmpdir(), 'xinhai-t43-')) })
after(() => { rmSync(tmp, { recursive: true, force: true }) })

function freshDir(name) {
  const dir = join(tmp, name)
  mkdirSync(dir, { recursive: true })
  return dir
}

function runCli(args, { cwd = tmp, env = {} } = {}) {
  const merged = { ...process.env }
  delete merged.EVIDENCE_LEDGER_LIVE_ROOTS
  Object.assign(merged, env)
  return spawnSync(process.execPath, [CLI, ...args], { cwd, encoding: 'utf8', env: merged, maxBuffer: 16 * 1024 * 1024 })
}

const SENSITIVE = Object.freeze({
  system: 'SYS_PROMPT_MARKER_9a8b7c',
  developer: 'DEV_PROMPT_MARKER_6d5e4f',
  thinking: 'THINKING_BLOCK_MARKER_3c2b1a',
  toolArg: 'TOOL_CALL_ARGUMENT_MARKER_0f9e8d',
  toolOutput: 'TOOL_OUTPUT_MARKER_7c6b5a',
  diary: 'DIARY_BODY_MARKER_4e3d2c',
  tombstone: 'TOMBSTONE_BODY_MARKER_1b0a9f',
  responseThinking: 'RESPONSE_THINKING_MARKER_8a7b6c',
  secretSk: 'sk-T43SECRETLEAKTEST0123456789',
  secretZh: 'T43ChineseSecretValue',
})

const FORBIDDEN_RAW = [
  ...Object.values(SENSITIVE),
  'withdrawn-body-marker',
  'tagged-diary-body-marker',
  'tool-result-body-marker',
  'thinking-part-body-marker',
  'please answer the first question',
  'first visible answer',
  'first response text',
  'second question only',
  'third question',
  'third prior answer',
  'third answer text',
]

function manifestRequests() {
  return [
    {
      requestId: 'e2e-1',
      model: 'deepseek-chat',
      time: '2026-12-26T23:00:00Z',
      messages: [
        { role: 'system', content: SENSITIVE.system },
        { role: 'developer', content: SENSITIVE.developer },
        { role: 'user', content: 'please answer the first question ' + SENSITIVE.secretSk + ' 密钥：' + SENSITIVE.secretZh },
        {
          role: 'assistant',
          content: [
            { type: 'reasoning', text: SENSITIVE.thinking },
            { type: 'tool-call', name: 'run_code', arguments: SENSITIVE.toolArg },
            { type: 'text', text: 'first visible answer' },
          ],
        },
        { role: 'tool', content: SENSITIVE.toolOutput },
        { role: 'user', content: SENSITIVE.diary, diary: true },
        { role: 'user', content: SENSITIVE.tombstone, tombstone: true },
        { role: 'user', content: 'withdrawn-body-marker', withdrawnAt: '2026-12-01T00:00:00Z' },
        { role: 'user', content: 'tagged-diary-body-marker', tags: ['diary'] },
        { role: 'user', content: 'tool-result-body-marker', source: 'tool-result' },
        { role: 'user', content: [{ type: 'text', text: 'thinking-part-body-marker', kind: 'thinking' }] },
      ],
      response: {
        role: 'assistant',
        content: [
          { type: 'reasoning', text: SENSITIVE.responseThinking },
          { type: 'text', text: 'first response text' },
        ],
      },
      usage: { inputTokens: 100, outputTokens: 50, totalTokens: 150, cacheReadTokens: 10 },
    },
    {
      requestId: 'e2e-2',
      model: 'deepseek-chat',
      messages: [{ role: 'user', content: 'second question only' }],
      usageSource: 'estimated',
    },
    {
      requestId: 'e2e-3',
      model: 'deepseek-chat',
      messages: [
        { role: 'user', content: 'third question' },
        { role: 'assistant', content: 'third prior answer' },
      ],
      response: 'third answer text',
      usageSource: 'reported',
      usage: { inputTokens: 20, outputTokens: 8 },
    },
  ]
}

function ledgerRows(path) {
  return readFileSync(path, 'utf8').trimEnd().split('\n').map((line) => JSON.parse(line))
}

// ── 纯函数：规范化 / 清洗 / 估算 / 对账 ──────────────────────────────────────

test('stableStringify：对象键递归排序，数组保序，非法值拒绝', () => {
  assert.equal(stableStringify({ b: 1, a: { d: 2, c: [3, { z: 1, y: 2 }] } }), '{"a":{"c":[3,{"y":2,"z":1}],"d":2},"b":1}')
  assert.equal(stableStringify({ a: { c: [3, { y: 2, z: 1 }], d: 2 }, b: 1 }), stableStringify({ b: 1, a: { d: 2, c: [3, { z: 1, y: 2 }] } }))
  assert.equal(stableStringify([2, 1]), '[2,1]')
  assert.throws(() => stableStringify({ a: undefined }), (error) => error.code === 'BAD_CANONICAL_VALUE')
  assert.throws(() => stableStringify({ a: Number.NaN }), (error) => error.code === 'BAD_CANONICAL_VALUE')
  const loop = {}; loop.self = loop
  assert.throws(() => stableStringify(loop), (error) => error.code === 'BAD_CANONICAL_VALUE')
})

test('cleanRequestRecord：稳定 SHA-256；只对清洗后清单敏感；等价写法得到同 hash', () => {
  const base = { requestId: 'r-1', model: 'deepseek-chat', messages: [{ role: 'user', content: '你好' }] }
  const expected = sha256Hex(stableStringify({ v: 1, model: 'deepseek-chat', messages: [{ role: 'user', text: '你好' }] }))
  const a = cleanRequestRecord(base)
  assert.equal(a.requestHash, expected)
  // requestId / time / usage / response 不进 hash
  const b = cleanRequestRecord({
    ...base,
    requestId: 'r-2',
    time: '2026-01-01T00:00:00Z',
    usage: { inputTokens: 7, outputTokens: 3 },
    response: '完全不同的一段回复',
  })
  assert.equal(b.requestHash, a.requestHash)
  // 对象键顺序、等价的 content 形态、被丢弃的 system / reasoning 不影响 hash
  const c = cleanRequestRecord({
    messages: [
      { content: '系统提示甲', role: 'system' },
      { content: [{ type: 'text', text: '你好' }], role: 'user' },
      { content: [{ type: 'reasoning', text: '思考乙' }, { type: 'text', text: '答' }], role: 'assistant' },
    ],
    model: 'deepseek-chat',
    requestId: 'r-3',
  })
  // 多了 assistant 文本，hash 当然不同；把 assistant 去掉应回到原 hash
  assert.notEqual(c.requestHash, a.requestHash)
  const d = cleanRequestRecord({
    messages: [
      { content: '系统提示甲', role: 'system' },
      { content: [{ type: 'text', text: '你好' }], role: 'user' },
    ],
    model: 'deepseek-chat',
    requestId: 'r-4',
  })
  assert.equal(d.requestHash, a.requestHash)
  assert.equal(cleanRequestRecord({ ...d, requestId: 'r-5', messages: [{ role: 'user', content: '你好！' }] }).requestHash === a.requestHash, false)
})

test('清洗：system/developer/思考/工具/日记/墓碑/凭据全部剔除，只留净化对话', () => {
  const cleaned = cleanRequestRecord(manifestRequests()[0])
  assert.equal(cleaned.manifest.messages.length, 2)
  assert.deepEqual(cleaned.manifest.messages.map((m) => m.role), ['user', 'assistant'])
  assert.equal(cleaned.manifest.messages[0].text, 'please answer the first question [REDACTED:key] 密钥：[REDACTED:secret]')
  assert.equal(cleaned.manifest.messages[1].text, 'first visible answer')
  const manifestText = JSON.stringify(cleaned.manifest)
  for (const marker of [SENSITIVE.system, SENSITIVE.developer, SENSITIVE.thinking, SENSITIVE.toolArg, SENSITIVE.toolOutput, SENSITIVE.diary, SENSITIVE.tombstone, SENSITIVE.responseThinking, SENSITIVE.secretSk, SENSITIVE.secretZh, 'withdrawn-body-marker', 'tagged-diary-body-marker', 'tool-result-body-marker', 'thinking-part-body-marker', 'first response text']) {
    assert.ok(!manifestText.includes(marker), 'manifest must not include ' + marker)
  }
  assert.ok(cleaned.requestStats.droppedMessages >= 9)
  assert.ok(cleaned.requestStats.droppedParts >= 4)
  assert.ok(cleaned.requestStats.redactions >= 2)
  assert.ok(cleaned.estimate.outputCodePoints > 0)
  assert.equal(cleaned.reconciliation.basis, 'reported-minus-estimated')
  assert.ok(Number.isInteger(cleaned.reconciliation.inputDelta))
  assert.ok(cleaned.reconciliation.outputDelta !== null)
  assert.equal(cleaned.usage.inputTokens, 100)
  assert.equal(cleaned.usageSource, 'reported')
})

test('redactSecrets：常见凭据形状替换为占位符，只返回计数', () => {
  const sample = [
    'sk-ABCDEFGHIJKLMNOPQRSTUVWX',
    'Bearer abcdefgh12345678',
    'token=my-secret-value',
    '密钥：我的秘密',
    'https://alice:hunter2@example.com/x',
    'AKIAABCDEFGHIJKLMNOP',
    '0123456789abcdef0123456789abcdef',
  ].join(' | ')
  const out = redactSecrets(sample)
  for (const secret of ['sk-ABCDEFGHIJKLMNOPQRSTUVWX', 'abcdefgh12345678', 'my-secret-value', '我的秘密', 'hunter2', 'AKIAABCDEFGHIJKLMNOP', '0123456789abcdef0123456789abcdef']) {
    assert.ok(!out.text.includes(secret), 'secret leaked: ' + secret)
  }
  assert.ok(out.count >= 7)
  assert.ok(out.text.includes('[REDACTED:key]'))
  assert.ok(out.text.includes('[REDACTED:bearer]'))
  assert.ok(out.text.includes('[REDACTED:secret]'))
  assert.ok(out.text.includes('[REDACTED:url-credentials]'))
})

test('估算：码点公式（不是 UTF-16 length），并显式标 not a tokenizer', () => {
  const e = buildEstimate({ messages: [{ role: 'user', text: 'abcd' }], responseText: 'abcde' })
  assert.deepEqual(e, { method: 'codepoint-heuristic/v1', inputTokens: 8, outputTokens: 5, totalTokens: 13, inputCodePoints: 4, outputCodePoints: 5 })
  const emoji = buildEstimate({ messages: [{ role: 'user', text: '😀😀😀😀' }], responseText: null })
  assert.equal(emoji.inputCodePoints, 4)
  assert.equal(emoji.inputTokens, 8)
  assert.equal(emoji.outputTokens, null)
  assert.equal(emoji.totalTokens, null)
  assert.equal(ESTIMATOR_SPEC.codePointsPerToken, 4)
  assert.match(ESTIMATOR_SPEC.note, /not a tokenizer/)
})

test('用量对账：reported 算差额；estimated 无 usage；reported 缺 usage 报错', () => {
  const base = { requestId: 'usage-1', model: 'deepseek-chat', messages: [{ role: 'user', content: '12345678' }] }
  const reported = cleanRequestRecord({ ...base, response: 'abcdefgh', usage: { inputTokens: 20, outputTokens: 10, totalTokens: 30, cacheReadTokens: 4 } })
  assert.equal(reported.usageSource, 'reported')
  assert.deepEqual(reported.usage, { inputTokens: 20, outputTokens: 10, totalTokens: 30, cacheReadTokens: 4 })
  assert.deepEqual(reported.estimate, { method: 'codepoint-heuristic/v1', inputTokens: 9, outputTokens: 5, totalTokens: 14, inputCodePoints: 8, outputCodePoints: 8 })
  assert.deepEqual(reported.reconciliation, { basis: 'reported-minus-estimated', inputDelta: 11, outputDelta: 5, totalDelta: 16 })
  const estimated = cleanRequestRecord({ ...base, requestId: 'usage-2' })
  assert.equal(estimated.usageSource, 'estimated')
  assert.equal(estimated.usage, null)
  assert.equal(estimated.reconciliation, null)
  const ignored = cleanRequestRecord({ ...base, requestId: 'usage-3', usageSource: 'estimated', usage: { inputTokens: 999, outputTokens: 999 } })
  assert.equal(ignored.usageSource, 'estimated')
  assert.equal(ignored.usage, null)
  assert.throws(() => cleanRequestRecord({ ...base, requestId: 'usage-4', usageSource: 'reported' }), (error) => error.code === 'MISSING_USAGE')
  assert.throws(() => cleanRequestRecord({ ...base, requestId: 'usage-5', usage: { inputTokens: -1, outputTokens: 2 } }), (error) => error.code === 'BAD_USAGE')
  const noTotal = cleanRequestRecord({ ...base, requestId: 'usage-6', usage: { inputTokens: 4, outputTokens: 9 } })
  assert.equal(noTotal.usage.totalTokens, 13)
  const noResponse = cleanRequestRecord({ ...base, requestId: 'usage-7', usage: { inputTokens: 4, outputTokens: 9 } })
  assert.equal(noResponse.reconciliation.outputDelta, null)
  assert.equal(noResponse.reconciliation.totalDelta, null)
})

test('parseManifestInput：JSON 单条 / 数组 / requests 包装 / JSONL；错误带行号不回显内容', () => {
  const one = { requestId: 'p-1', messages: [] }
  assert.deepEqual(parseManifestInput(JSON.stringify(one)), [one])
  assert.deepEqual(parseManifestInput(JSON.stringify([one])), [one])
  assert.deepEqual(parseManifestInput(JSON.stringify({ requests: [one] })), [one])
  assert.deepEqual(parseManifestInput(JSON.stringify(one) + '\n\n' + JSON.stringify({ ...one, requestId: 'p-2' }) + '\n'), [one, { ...one, requestId: 'p-2' }])
  assert.throws(() => parseManifestInput(''), (error) => error.code === 'EMPTY_INPUT')
  assert.throws(() => parseManifestInput('{oops SECRET_PARSE_MARKER'), (error) => error.code === 'BAD_INPUT_JSON' && !error.message.includes('SECRET_PARSE_MARKER'))
})

// ── 纯函数：账本链 / 读者防御 ────────────────────────────────────────────────

test('账本规划：header→首行链、seq、verify 通过；重复 requestId 幂等', () => {
  const requests = manifestRequests()
  const plan = planAppendRecords(requests, { nowIso: NOW })
  assert.equal(plan.createHeader, true)
  assert.equal(plan.rows.length, 3)
  assert.equal(plan.rows[0].seq, 1)
  assert.equal(plan.rows[0].prevHash, plan.header.hash)
  assert.equal(plan.rows[1].prevHash, plan.rows[0].hash)
  assert.notEqual(plan.header.hash, GENESIS_HASH)
  const text = serializeLedgerRows([plan.header, ...plan.rows])
  assert.ok(text.endsWith('\n'))
  assert.ok(!text.includes('\r'))
  const verified = verifyLedgerText(text)
  assert.equal(verified.ok, true)
  assert.equal(verified.count, 3)
  assert.equal(verified.lastHash, plan.rows[2].hash)
  assert.equal(verified.entries[0].requestId, 'e2e-1')
  const again = planAppendRecords(requests, { nowIso: NOW, ledgerText: text })
  assert.equal(again.createHeader, false)
  assert.equal(again.rows.length, 0)
  assert.equal(again.duplicates, 3)
  assert.equal(again.entryCount, 3)
})

test('verifyLedgerText：reader 防御——坏 JSON / 断链 / 篡改 / 重复 / 未知载荷都返回结构化拒绝', () => {
  const plan = planAppendRecords(manifestRequests(), { nowIso: NOW })
  const text = serializeLedgerRows([plan.header, ...plan.rows])
  const lines = text.trimEnd().split('\n')
  for (const bad of [null, undefined, 123, '{}', 'not json', '\n\n']) {
    const result = verifyLedgerText(bad)
    assert.equal(result.ok, false)
    assert.equal(result.code, 'LEDGER_INVALID')
  }
  assert.equal(verifyLedgerText('').reason, 'empty')
  assert.equal(verifyLedgerText('{nope').reason, 'bad-json')
  assert.equal(verifyLedgerText('[]').reason, 'not-object')
  assert.equal(verifyLedgerText(JSON.stringify({ type: 'usage' })).reason, 'missing-header')
  assert.equal(verifyLedgerText(lines[0] + '\n' + lines[0] + '\n').reason, 'duplicate-header')

  // 改内容但不改 hash → hash-mismatch（行号 2）
  const hit = lines.map((line) => JSON.parse(line))
  hit[1].estimate.inputTokens += 1
  const tampered = hit.map((row) => JSON.stringify(row))
  const r1 = verifyLedgerText(tampered.join('\n') + '\n')
  assert.equal(r1.ok, false)
  assert.equal(r1.reason, 'hash-mismatch')
  assert.equal(r1.line, 2)

  // 重算被改行自己的 hash：下一行 prevHash 仍断 → prev-mismatch
  hit[1].hash = computeRowHash(hit[1])
  const r2 = verifyLedgerText(hit.map((row) => JSON.stringify(row)).join('\n') + '\n')
  assert.equal(r2.ok, false)
  assert.equal(r2.reason, 'prev-mismatch')
  assert.equal(r2.line, 3)

  // 重算末行 hash 并塞入正文载荷：读者用字段白名单拒绝
  const last = lines.length - 1
  const payload = lines.map((line) => JSON.parse(line))
  payload[last].text = 'LEAK_PAYLOAD_MARKER'
  payload[last].hash = computeRowHash(payload[last])
  const r3 = verifyLedgerText(payload.map((row) => JSON.stringify(row)).join('\n') + '\n')
  assert.equal(r3.ok, false)
  assert.equal(r3.reason, 'unexpected-field')
  assert.equal(r3.line, last + 1)

  // seq 跳跃
  const seqBad = lines.map((line) => JSON.parse(line))
  seqBad[2].seq = 9
  seqBad[2].hash = computeRowHash(seqBad[2])
  assert.equal(verifyLedgerText(seqBad.map((row) => JSON.stringify(row)).join('\n') + '\n').reason, 'seq-mismatch')

  // 重复 requestId（重算该行 hash）
  const dupId = lines.map((line) => JSON.parse(line))
  dupId[2].requestId = dupId[1].requestId
  dupId[2].hash = computeRowHash(dupId[2])
  assert.equal(verifyLedgerText(dupId.map((row) => JSON.stringify(row)).join('\n') + '\n').reason, 'duplicate-request-id')
})

// ── CLI e2e：append / 幂等 / 泄密检查 ─────────────────────────────────────────

test('CLI e2e：append 生成账本，零原文 / 零密钥泄露，usageSource 与 verify 正确', () => {
  const dir = freshDir('e2e-append')
  const input = join(dir, 'requests.jsonl')
  const ledger = join(dir, 'ledger.jsonl')
  const requests = manifestRequests()
  const inputText = requests.map((item) => JSON.stringify(item)).join('\n') + '\n'
  writeFileSync(input, inputText)
  const result = runCli(['append', '--in', input, '--out', ledger, '--now', NOW, '--json'])
  assert.equal(result.status, 0, result.stderr)
  assert.equal(result.stderr, '')
  assert.equal(result.stdout.trim().split('\n').length, 1)
  const summary = JSON.parse(result.stdout)
  assert.equal(summary.ok, true)
  assert.equal(summary.added, 3)
  assert.equal(summary.duplicates, 0)
  assert.equal(summary.entryCount, 3)
  assert.equal(summary.createdLedger, true)
  assert.equal(summary.written, true)
  assert.equal(readFileSync(input, 'utf8'), inputText, 'input must not be modified')
  assert.equal(readFileSync(input, 'utf8'), inputText, 'input must stay readable')

  const raw = readFileSync(ledger)
  const text = raw.toString('utf8')
  assert.ok(text.endsWith('\n'))
  assert.ok(!text.includes('\r'))
  for (const marker of FORBIDDEN_RAW) assert.ok(!text.includes(marker), 'ledger must not include raw: ' + marker)
  const lines = text.trimEnd().split('\n')
  assert.equal(lines.length, 4)
  for (const line of lines) assert.equal(line, stableStringify(JSON.parse(line)), 'each ledger line is stable-json canonical')
  const rows = ledgerRows(ledger)
  assert.equal(rows[0].type, 'header')
  assert.equal(rows[0].createdAt, NOW)
  assert.equal(rows[0].v, 1)
  assert.equal(rows[0].format, 'dsh-evidence-ledger')
  assert.equal(rows[0].estimator.id, 'codepoint-heuristic/v1')
  assert.equal(rows[1].requestId, 'e2e-1')
  assert.equal(rows[1].seq, 1)
  assert.equal(rows[1].requestHash, cleanRequestRecord(requests[0]).requestHash)
  assert.equal(rows[1].usageSource, 'reported')
  assert.deepEqual(rows[1].usage, { inputTokens: 100, outputTokens: 50, totalTokens: 150, cacheReadTokens: 10 })
  assert.equal(rows[1].reconciliation.inputDelta, 100 - rows[1].estimate.inputTokens)
  assert.equal(rows[1].reconciliation.outputDelta, 50 - rows[1].estimate.outputTokens)
  assert.equal(rows[1].reconciliation.totalDelta, 150 - rows[1].estimate.totalTokens)
  assert.equal(rows[1].requestStats.messages, 2)
  assert.equal(rows[1].requestTime, '2026-12-26T23:00:00.000Z')
  assert.equal(rows[2].usageSource, 'estimated')
  assert.ok(!('usage' in rows[2]))
  assert.ok(!('reconciliation' in rows[2]))
  assert.equal(rows[3].usageSource, 'reported')
  assert.equal(rows[3].usage.totalTokens, 28)

  const verify = runCli(['verify', '--ledger', ledger, '--json'])
  assert.equal(verify.status, 0, verify.stderr)
  const verified = JSON.parse(verify.stdout)
  assert.equal(verified.ok, true)
  assert.equal(verified.entries, 3)
  assert.equal(verified.lastHash, rows[3].hash)
})

test('CLI e2e：重复 requestId 幂等跳过；追加保留旧字节；冲突拒绝', () => {
  const dir = freshDir('e2e-idem')
  const input = join(dir, 'requests.jsonl')
  const ledger = join(dir, 'ledger.jsonl')
  const requests = manifestRequests()
  writeFileSync(input, requests.map((item) => JSON.stringify(item)).join('\n') + '\n')
  assert.equal(runCli(['append', '--in', input, '--out', ledger, '--now', NOW, '--json']).status, 0)
  const before = readFileSync(ledger)
  const beforeHash = sha256Hex(before)

  const extra = [
    requests[0],
    { requestId: 'e2e-4', model: 'deepseek-chat', messages: [{ role: 'user', content: 'fourth question' }], response: 'fourth answer', usage: { inputTokens: 5, outputTokens: 2, totalTokens: 7 } },
  ]
  const input2 = join(dir, 'more.jsonl')
  writeFileSync(input2, extra.map((item) => JSON.stringify(item)).join('\n') + '\n')
  const r2 = runCli(['append', '--in', input2, '--out', ledger, '--now', NOW, '--json'])
  assert.equal(r2.status, 0, r2.stderr)
  const j2 = JSON.parse(r2.stdout)
  assert.equal(j2.added, 1)
  assert.equal(j2.duplicates, 1)
  assert.equal(j2.existingEntries, 3)
  assert.equal(j2.entryCount, 4)
  const after = readFileSync(ledger)
  assert.ok(after.toString('utf8').startsWith(before.toString('utf8')), 'old bytes must be preserved')
  assert.equal(ledgerRows(ledger).length, 5)
  assert.equal(ledgerRows(ledger)[4].requestId, 'e2e-4')
  assert.equal(ledgerRows(ledger)[4].seq, 4)
  assert.equal(verifyLedgerText(after).ok, true)

  // 整批重复：不改文件一个字节
  const r3 = runCli(['append', '--in', input2, '--out', ledger, '--now', NOW, '--json'])
  assert.equal(r3.status, 0, r3.stderr)
  const j3 = JSON.parse(r3.stdout)
  assert.equal(j3.added, 0)
  assert.equal(j3.duplicates, 2)
  assert.equal(j3.written, false)
  assert.equal(sha256Hex(readFileSync(ledger)), sha256Hex(after))
  assert.equal(sha256Hex(after) === beforeHash, false)

  // 同 id 不同内容 → REQUEST_ID_CONFLICT，账本不变
  const conflict = { ...requests[0], messages: [...requests[0].messages, { role: 'user', content: '后来追加的一轮，清单哈希变了' }] }
  const conflictInput = join(dir, 'conflict.json')
  writeFileSync(conflictInput, JSON.stringify(conflict))
  const r4 = runCli(['append', '--in', conflictInput, '--out', ledger, '--now', NOW, '--json'])
  assert.equal(r4.status, 1)
  assert.match(r4.stderr, /REQUEST_ID_CONFLICT/)
  assert.equal(r4.stderr.includes('后来追加的一轮'), false, 'error must not echo content')
  assert.equal(sha256Hex(readFileSync(ledger)), sha256Hex(after))
})

test('CLI e2e：--dry-run 只规划，不创建任何目录或文件', () => {
  const dir = freshDir('e2e-dry')
  const input = join(dir, 'requests.jsonl')
  const nested = join(dir, 'new-parent', 'deeper')
  const ledger = join(nested, 'ledger.jsonl')
  writeFileSync(input, JSON.stringify(manifestRequests()[0]) + '\n')
  const result = runCli(['append', '--in', input, '--out', ledger, '--dry-run', '--json', '--now', NOW])
  assert.equal(result.status, 0, result.stderr)
  const summary = JSON.parse(result.stdout)
  assert.equal(summary.dryRun, true)
  assert.equal(summary.written, false)
  assert.equal(summary.added, 1)
  assert.equal(summary.createdLedger, true)
  assert.equal(existsSync(nested), false)
  assert.equal(existsSync(ledger), false)
  const real = runCli(['append', '--in', input, '--out', ledger, '--now', NOW, '--json'])
  assert.equal(real.status, 0, real.stderr)
  assert.equal(existsSync(ledger), true)
  assert.equal(ledgerRows(ledger).length, 2)
})

test('CLI e2e：坏输入退出 1，不回显正文/密钥，不写输出', () => {
  const dir = freshDir('e2e-bad')
  const out = join(dir, 'ledger.jsonl')

  const badJson = join(dir, 'bad-json.jsonl')
  writeFileSync(badJson, '{"requestId":"bad-1","messages":[{"role":"user","content":"SECRET_BAD_JSON_MARKER"}]}\n{ not json SECRET_BAD_JSON_MARKER\n')
  const r1 = runCli(['append', '--in', badJson, '--out', out, '--json'])
  assert.equal(r1.status, 1)
  assert.match(r1.stderr, /BAD_INPUT_JSON/)
  assert.equal(r1.stderr.includes('SECRET_BAD_JSON_MARKER'), false)
  assert.equal(r1.stdout.includes('SECRET_BAD_JSON_MARKER'), false)
  assert.equal(existsSync(out), false)

  const missing = join(dir, 'missing-messages.json')
  writeFileSync(missing, JSON.stringify({ requestId: 'bad-2', messages: 'SECRET_BAD_SHAPE_MARKER' }))
  const r2 = runCli(['append', '--in', missing, '--out', out, '--json'])
  assert.equal(r2.status, 1)
  assert.match(r2.stderr, /MISSING_MESSAGES/)
  assert.equal(r2.stderr.includes('SECRET_BAD_SHAPE_MARKER'), false)
  assert.equal(existsSync(out), false)

  const secretId = join(dir, 'secret-request-id.json')
  writeFileSync(secretId, JSON.stringify({ requestId: SENSITIVE.secretSk, messages: [{ role: 'user', content: 'hello' }] }))
  const r3 = runCli(['append', '--in', secretId, '--out', out, '--json'])
  assert.equal(r3.status, 1)
  assert.match(r3.stderr, /BAD_REQUEST_ID/)
  assert.equal(r3.stderr.includes(SENSITIVE.secretSk), false)
  assert.equal(r3.stdout.includes(SENSITIVE.secretSk), false)
  assert.equal(existsSync(out), false)

  const empty = join(dir, 'empty.jsonl')
  writeFileSync(empty, '   \n\n')
  const r4 = runCli(['append', '--in', empty, '--out', out, '--json'])
  assert.equal(r4.status, 1)
  assert.match(r4.stderr, /EMPTY_INPUT/)
  assert.equal(existsSync(out), false)

  const badLimit = join(dir, 'ok.json')
  writeFileSync(badLimit, JSON.stringify({ requestId: 'bad-5', messages: [{ role: 'user', content: 'hi' }] }))
  const r5 = runCli(['append', '--in', badLimit, '--out', out, '--limit', '0', '--json'])
  assert.equal(r5.status, 1)
  assert.ok(r5.stderr.includes('USAGE') || r5.stderr.includes('BAD_LIMIT'))
  assert.equal(existsSync(out), false)
})

// ── CLI e2e：REFUSE_LIVE_PATH / REFUSE_SAME_PATH ────────────────────────────

function validManifestText(id = 'refuse-1') {
  return JSON.stringify({
    requestId: id,
    model: 'deepseek-chat',
    messages: [{ role: 'user', content: 'refusal test input' }],
    usage: { inputTokens: 3, outputTokens: 2 },
  }) + '\n'
}

test('REFUSE_LIVE_PATH：输入命中 DSH_HOME → exit 2 且零写入（--json 也含 code）', () => {
  const root = freshDir('refuse-in-home')
  const live = join(root, 'live-dsh')
  mkdirSync(join(live, 'sessions'), { recursive: true })
  const input = join(live, 'sessions', 'manifest.jsonl')
  writeFileSync(input, validManifestText('refuse-in-1'))
  const before = readFileSync(input, 'utf8')
  const listing = readdirSync(live)
  const out = join(root, 'out', 'ledger.jsonl')
  const result = runCli(['append', '--in', input, '--out', out, '--json'], {
    env: { DSH_HOME: live, DSH_FISH_HOME: join(root, 'not-fish'), DSH_PROFILE_DIR: join(root, 'not-profile') },
  })
  assert.equal(result.status, 2)
  assert.match(result.stderr, /REFUSE_LIVE_PATH/)
  assert.ok(result.stderr.includes('role=input'))
  const failure = JSON.parse(result.stdout)
  assert.equal(failure.ok, false)
  assert.equal(failure.code, 'REFUSE_LIVE_PATH')
  assert.equal(failure.role, 'input')
  assert.equal(existsSync(out), false)
  assert.equal(existsSync(dirname(out)), false)
  assert.equal(readFileSync(input, 'utf8'), before)
  assert.deepEqual(readdirSync(live), listing)
})

test('REFUSE_LIVE_PATH：输出命中 DSH_FISH_HOME / xinhai 数据区 → exit 2 且零写入', () => {
  const root = freshDir('refuse-out-fish')
  const fish = join(root, 'live-fish')
  mkdirSync(join(fish, 'xinhai'), { recursive: true })
  const input = join(root, 'manifest.jsonl')
  writeFileSync(input, validManifestText('refuse-out-1'))
  const out = join(fish, 'nested', 'ledger.jsonl')
  const result = runCli(['append', '--in', input, '--out', out, '--json'], {
    env: { DSH_FISH_HOME: fish, DSH_HOME: join(root, 'not-dsh'), DSH_PROFILE_DIR: join(root, 'not-profile') },
  })
  assert.equal(result.status, 2)
  assert.match(result.stderr, /REFUSE_LIVE_PATH/)
  assert.ok(result.stderr.includes('role=output'))
  const failure = JSON.parse(result.stdout)
  assert.equal(failure.code, 'REFUSE_LIVE_PATH')
  assert.equal(failure.role, 'output')
  assert.equal(existsSync(out), false)
  assert.equal(existsSync(join(fish, 'nested')), false)
  assert.deepEqual(readdirSync(fish), ['xinhai'])
})

test('REFUSE_LIVE_PATH：junction / 符号链接别名解析到线上目录同样拒绝（输入与输出）', (t) => {
  const root = freshDir('refuse-junction')
  const liveIn = join(root, 'live-in')
  mkdirSync(liveIn)
  const input = join(liveIn, 'manifest.jsonl')
  writeFileSync(input, validManifestText('refuse-junction-1'))
  const aliasIn = join(root, 'alias-in')
  try { symlinkSync(liveIn, aliasIn, 'junction') } catch (error) { t.skip('junction unavailable: ' + error.code); return }
  const out = join(root, 'out.jsonl')
  const r1 = runCli(['append', '--in', join(aliasIn, 'manifest.jsonl'), '--out', out, '--json'], {
    env: { DSH_HOME: liveIn, DSH_FISH_HOME: join(root, 'not-fish'), DSH_PROFILE_DIR: join(root, 'not-profile') },
  })
  assert.equal(r1.status, 2)
  assert.match(r1.stderr, /REFUSE_LIVE_PATH/)
  assert.equal(existsSync(out), false)

  const liveOut = join(root, 'live-out')
  mkdirSync(liveOut)
  const aliasOut = join(root, 'alias-out')
  symlinkSync(liveOut, aliasOut, 'junction')
  const inputOutside = join(root, 'plain.jsonl')
  writeFileSync(inputOutside, validManifestText('refuse-junction-2'))
  const r2 = runCli(['append', '--in', inputOutside, '--out', join(aliasOut, 'ledger.jsonl'), '--json'], {
    env: { DSH_FISH_HOME: liveOut, DSH_HOME: join(root, 'not-dsh'), DSH_PROFILE_DIR: join(root, 'not-profile') },
  })
  assert.equal(r2.status, 2)
  assert.match(r2.stderr, /REFUSE_LIVE_PATH/)
  assert.equal(existsSync(join(liveOut, 'ledger.jsonl')), false)
  assert.deepEqual(readdirSync(liveOut), [])
})

test('REFUSE_LIVE_PATH：--live-root 与 EVIDENCE_LEDGER_LIVE_ROOTS 扩大拒绝面', () => {
  const root = freshDir('refuse-extra')
  const extra = join(root, 'extra-live')
  mkdirSync(extra)
  const input = join(extra, 'manifest.jsonl')
  writeFileSync(input, validManifestText('refuse-extra-1'))
  const out = join(root, 'out.jsonl')
  const r1 = runCli(['append', '--in', input, '--out', out, '--live-root', extra, '--json'])
  assert.equal(r1.status, 2)
  assert.match(r1.stderr, /REFUSE_LIVE_PATH/)
  assert.equal(existsSync(out), false)

  const extra2 = join(root, 'extra-env')
  mkdirSync(extra2)
  const inputOutside = join(root, 'plain.jsonl')
  writeFileSync(inputOutside, validManifestText('refuse-extra-2'))
  const outInside = join(extra2, 'ledger.jsonl')
  const r2 = runCli(['append', '--in', inputOutside, '--out', outInside, '--json'], {
    env: { EVIDENCE_LEDGER_LIVE_ROOTS: extra2 },
  })
  assert.equal(r2.status, 2)
  assert.match(r2.stderr, /REFUSE_LIVE_PATH/)
  assert.equal(existsSync(outInside), false)
  assert.deepEqual(readdirSync(extra2), [])
})

test('REFUSE_SAME_PATH：硬链接同一 inode 也拒绝（不写账本）', (t) => {
  const dir = freshDir('refuse-hardlink')
  const input = join(dir, 'input.jsonl')
  const alias = join(dir, 'same-inode-alias.jsonl')
  const text = validManifestText('refuse-hardlink-1')
  writeFileSync(input, text)
  try { linkSync(input, alias) } catch (error) { t.skip('hard link unavailable: ' + error.code); return }
  const before = readFileSync(input, 'utf8')
  const result = runCli(['append', '--in', input, '--out', alias, '--json'])
  assert.equal(result.status, 2)
  assert.match(result.stderr, /REFUSE_SAME_PATH/)
  assert.equal(readFileSync(input, 'utf8'), before)
  assert.equal(readFileSync(alias, 'utf8'), before)
})

test('REFUSE_SAME_PATH：输入=输出 → exit 2，原文件一个字节不变', () => {
  const dir = freshDir('refuse-same')
  const file = join(dir, 'same.jsonl')
  const text = validManifestText('refuse-same-1')
  writeFileSync(file, text)
  const result = runCli(['append', '--in', file, '--out', file, '--json'])
  assert.equal(result.status, 2)
  assert.match(result.stderr, /REFUSE_SAME_PATH/)
  const failure = JSON.parse(result.stdout)
  assert.equal(failure.code, 'REFUSE_SAME_PATH')
  assert.equal(readFileSync(file, 'utf8'), text)
})

// ── DSH v4 会话离线只读切片 ────────────────────────────────────────────────

const DSH_BASE = Date.parse('2026-12-27T03:00:00.000Z')
const DSH_MARKERS = Object.freeze({
  system: SENSITIVE.system,
  runtime: 'RUNTIME_CONTEXT_MARKER_2a3b4c',
  secondReasoning: 'SECOND_REASONING_MARKER_5d6e7f',
  toolJobs: 'TOOL_JOBS_MARKER_8a9b0c',
})

function dshSessionEvents() {
  return [
    { type: 'session', version: 4, id: 'sess-t43-e2e', createdAt: DSH_BASE, cwd: 'C:/offline-fixture' },
    { type: 'model/selection', seq: 1, time: DSH_BASE + 1, data: { provider: 'test', model: 'deepseek-chat' } },
    { type: 'system/message', seq: 2, time: DSH_BASE + 2, data: { message: { role: 'system', content: [{ type: 'text', text: SENSITIVE.system }] } } },
    { type: 'user/message', seq: 3, time: DSH_BASE + 3, data: { source: { kind: 'runtime-context' }, content: [{ type: 'text', text: DSH_MARKERS.runtime }] } },
    { type: 'user/message', seq: 4, time: DSH_BASE + 4, data: { source: { kind: 'user' }, content: [{ type: 'text', text: 'first DSH question ' + SENSITIVE.secretSk }] } },
    { type: 'request/context', seq: 5, time: DSH_BASE + 5, data: { provider: 'test', model: 'deepseek-chat' } },
    {
      type: 'assistant/message', seq: 6, time: DSH_BASE + 6,
      data: {
        message: { role: 'assistant', content: [{ type: 'reasoning', text: SENSITIVE.thinking }, { type: 'tool-call', name: 'run_code', arguments: SENSITIVE.toolArg }] },
        usage: { inputTokens: 100, outputTokens: 20, totalTokens: 120 },
      },
    },
    { type: 'tool/result', seq: 7, time: DSH_BASE + 7, data: { message: { role: 'tool', content: [{ type: 'text', text: SENSITIVE.toolOutput }] } } },
    { type: 'user/message', seq: 8, time: DSH_BASE + 8, data: { source: { kind: 'tool-jobs' }, content: [{ type: 'text', text: DSH_MARKERS.toolJobs }] } },
    { type: 'user/message', seq: 9, time: DSH_BASE + 9, data: { source: { kind: 'user' }, content: [{ type: 'text', text: 'second DSH question' }] } },
    {
      type: 'assistant/message', seq: 10, time: DSH_BASE + 10,
      data: {
        message: { role: 'assistant', content: [{ type: 'reasoning', text: DSH_MARKERS.secondReasoning }, { type: 'text', text: 'first DSH answer' }] },
        usage: { inputTokens: 50, outputTokens: 10, totalTokens: 60, cacheReadTokens: 40 },
      },
    },
    {
      type: 'assistant/message', seq: 11, time: DSH_BASE + 11,
      data: { message: { role: 'assistant', content: [{ type: 'text', text: 'second DSH answer' }] }, usage: { inputTokens: 30, outputTokens: 5, totalTokens: 35 } },
    },
  ]
}

function dshSessionText() {
  return dshSessionEvents().map((event) => JSON.stringify(event)).join('\n') + '\n'
}

test('DSH slice：只取 source.kind=user 对话与助手文本；跳过 system/思考/工具/注入', () => {
  const slice = sliceDshSession(dshSessionText())
  assert.equal(slice.sessionId, 'sess-t43-e2e')
  assert.equal(slice.sessionVersion, 4)
  assert.equal(slice.totalRecords, 3)
  assert.equal(slice.selectedRecords, 3)
  assert.deepEqual(slice.records.map((record) => record.messages.length), [1, 2, 3])
  assert.deepEqual(slice.records.map((record) => record.requestId), ['sess-t43-e2e:6', 'sess-t43-e2e:10', 'sess-t43-e2e:11'])
  assert.equal(slice.records[0].model, 'deepseek-chat')
  assert.equal(slice.records[0].messages[0].text, 'first DSH question [REDACTED:key]')
  assert.equal(slice.records[0].response, undefined)
  assert.equal(slice.records[1].response, 'first DSH answer')
  assert.equal(slice.records[2].messages[2].text, 'first DSH answer')
  assert.equal(slice.records[1].usage.cacheReadTokens, 40)
  const serialized = JSON.stringify(slice)
  for (const marker of [DSH_MARKERS.system, DSH_MARKERS.runtime, DSH_MARKERS.secondReasoning, DSH_MARKERS.toolJobs, SENSITIVE.thinking, SENSITIVE.toolArg, SENSITIVE.toolOutput, SENSITIVE.secretSk]) {
    assert.ok(!serialized.includes(marker), 'slice output must not include ' + marker)
  }
  assert.equal(slice.stats.userMessages, 2)
  assert.equal(slice.stats.injectedUserMessages, 2)
  assert.equal(slice.stats.assistantMessages, 3)
  assert.equal(slice.stats.assistantTextMessages, 2)
  assert.equal(slice.stats.redactions, 1)
  const skipped = sliceDshSession(dshSessionText(), { skip: 1, limit: 1 })
  assert.equal(skipped.totalRecords, 3)
  assert.equal(skipped.selectedRecords, 1)
  assert.equal(skipped.records[0].requestId, 'sess-t43-e2e:10')
  assert.equal(skipped.records[0].messages.length, 2)
  assert.deepEqual(sliceDshSession(zstdCompressSync(Buffer.from(dshSessionText()))).records, slice.records)
})

test('CLI slice e2e：zstd 会话 → 账本；--skip/--limit；零原文；verify 通过', () => {
  const dir = freshDir('dsh-cli')
  const plain = join(dir, 'session.v4.jsonl')
  const zst = join(dir, 'session.v4.jsonl.zstd')
  const ledger = join(dir, 'ledger.jsonl')
  const text = dshSessionText()
  writeFileSync(plain, text)
  writeFileSync(zst, zstdCompressSync(Buffer.from(text)))
  const result = runCli(['slice', '--in', zst, '--out', ledger, '--now', NOW, '--json'])
  assert.equal(result.status, 0, result.stderr)
  const summary = JSON.parse(result.stdout)
  assert.equal(summary.command, 'slice')
  assert.equal(summary.added, 3)
  assert.equal(summary.sessionId, 'sess-t43-e2e')
  assert.equal(summary.selectedRecords, 3)
  assert.equal(summary.totalRecords, 3)
  assert.equal(summary.stats.userMessages, 2)
  const ledgerText = readFileSync(ledger, 'utf8')
  assert.ok(!ledgerText.includes('\r'))
  for (const marker of [...Object.values(SENSITIVE), ...Object.values(DSH_MARKERS), 'first DSH question', 'first DSH answer', 'second DSH question', 'second DSH answer']) {
    assert.ok(!ledgerText.includes(marker), 'ledger must not include raw: ' + marker)
  }
  const rows = ledgerRows(ledger)
  assert.equal(rows.length, 4)
  assert.equal(rows[1].requestId, 'sess-t43-e2e:6')
  assert.equal(rows[1].requestTime, new Date(DSH_BASE + 6).toISOString())
  assert.equal(rows[1].usageSource, 'reported')
  assert.deepEqual(rows[1].usage, { inputTokens: 100, outputTokens: 20, totalTokens: 120 })
  assert.equal(rows[1].estimate.outputTokens, null)
  assert.equal(rows[1].requestStats.messages, 1)
  assert.equal(rows[2].requestStats.messages, 2)
  assert.equal(rows[3].requestStats.messages, 3)
  assert.equal(rows[2].usage.cacheReadTokens, 40)
  const expectedHash = sha256Hex(stableStringify({
    v: 1,
    model: 'deepseek-chat',
    messages: [{ role: 'user', text: 'first DSH question [REDACTED:key]' }],
  }))
  assert.equal(rows[1].requestHash, expectedHash)
  assert.equal(verifyLedgerText(ledgerText).ok, true)

  const limited = join(dir, 'limited.jsonl')
  const r2 = runCli(['slice', '--in', plain, '--out', limited, '--skip', '1', '--limit', '1', '--now', NOW, '--json'])
  assert.equal(r2.status, 0, r2.stderr)
  const j2 = JSON.parse(r2.stdout)
  assert.equal(j2.added, 1)
  assert.equal(j2.selectedRecords, 1)
  assert.equal(j2.totalRecords, 3)
  assert.equal(j2.skip, 1)
  assert.equal(j2.limit, 1)
  const rows2 = ledgerRows(limited)
  assert.equal(rows2.length, 2)
  assert.equal(rows2[1].requestId, 'sess-t43-e2e:10')
  assert.equal(rows2[1].requestHash, rows[2].requestHash)
  assert.equal(verifyLedgerText(readFileSync(limited, 'utf8')).ok, true)
})

test('DSH slice 坏输入：结构化报错且不回显原内容，CLI 不写输出', () => {
  assert.throws(() => sliceDshSession(''), (error) => error.code === 'DSH_SESSION_INVALID')
  const malware = 'SECRET_DSH_BAD_MARKER\n'
  try {
    sliceDshSession(malware)
    assert.fail('should throw')
  } catch (error) {
    assert.equal(error.code, 'DSH_SESSION_INVALID')
    assert.equal(error.message.includes('SECRET_DSH_BAD_MARKER'), false)
  }
  assert.throws(() => sliceDshSession(JSON.stringify({ type: 'session', version: 3, id: 'x' }) + '\n'), (error) => error.code === 'DSH_SESSION_INVALID' && /unsupported-session-version/.test(error.message))
  assert.throws(() => sliceDshSession(JSON.stringify({ type: 'session', version: 4, id: 'x' }) + '\n{"type":"assistant/message","data":{}}\n'), (error) => error.code === 'DSH_SESSION_INVALID')
  assert.throws(() => sliceDshSession(JSON.stringify({ type: 'session', version: 4, id: 'x' }) + '\nnot-json SECRET_DSH_BAD_MARKER\n'), (error) => error.code === 'DSH_SESSION_INVALID' && !error.message.includes('SECRET_DSH_BAD_MARKER'))

  const dir = freshDir('dsh-bad')
  const bad = join(dir, 'bad-session.jsonl')
  const out = join(dir, 'ledger.jsonl')
  writeFileSync(bad, 'not-json SECRET_DSH_BAD_MARKER\n')
  const r = runCli(['slice', '--in', bad, '--out', out, '--json'])
  assert.equal(r.status, 1)
  assert.match(r.stderr, /DSH_SESSION_INVALID/)
  assert.equal(r.stderr.includes('SECRET_DSH_BAD_MARKER'), false)
  assert.equal(r.stdout.includes('SECRET_DSH_BAD_MARKER'), false)
  assert.equal(existsSync(out), false)
})

test('CLI --help 含示例 / 关键选项，退出 0；无参数也显示帮助', () => {
  const help = runCli(['--help'])
  assert.equal(help.status, 0)
  assert.equal(help.stderr, '')
  assert.match(help.stdout, /append/)
  assert.match(help.stdout, /slice/)
  assert.match(help.stdout, /verify/)
  assert.match(help.stdout, /--dry-run/)
  assert.match(help.stdout, /REFUSE_LIVE_PATH/)
  assert.equal(runCli([]).status, 0)
})
