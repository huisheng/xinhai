import '../support/hub-store.mjs'
/**
 * 中枢第三步：治理账依赖注入边界。
 * 清除账检查器与已确认折叠规则加载器由启 / 调用方显式注入；
 * 缺失或异常时 fail-closed，不写库、不误折。
 */

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { zstdCompressSync } from 'node:zlib'
import { openDb } from '../lib/store/raw/db/db.js'
import { parseSession } from '../lib/store/hinge/process/parse.js'
import { ingestSession } from '../lib/store/hinge/index.js'
import { resolvePaths, ALL_FEATURES_ON, FEATURES_ALL_OFF, DEFAULTS } from '../lib/store/config.js'
import { defaultErasureRoot, erasureLedgerPath } from '../lib/governance/erasure-ledger.js'
import { isSessionErasureBlocked, readApprovedFoldRules } from '../lib/governance/index.js'
import { isSessionErasureBlocked as gateBlocked, partitionErasureBlocked, assertSessionNotErased } from '../lib/store/hinge/intake/erasure-gate.js'
import { reconcileOnStartup } from '../lib/store/hinge/reconcile.js'
import { createCollectService } from '../lib/store/collect.js'
import { createHubService } from '../lib/hub/tool.js'
import { apply } from '../lib/zhongshu/index.js'
import { previewAction, confirmAction } from '../scripts/duplicate-action.mjs'
import { duplicateActionsFile } from '../lib/governance/duplicate-actions.js'

const TS = 1766800000000
const DUP = '灯塔共有的重复句子甲'
const line = (o) => JSON.stringify(o)

function writeErasureLedger(root, actions) {
  const erasureRoot = defaultErasureRoot(root)
  mkdirSync(erasureRoot, { recursive: true })
  writeFileSync(erasureLedgerPath(erasureRoot), JSON.stringify({ v: 1, actions }))
}

function rawV4(id, text, cwd) {
  return zstdCompressSync(Buffer.from([
    line({ type: 'session', id, createdAt: TS, cwd, agentPreset: 'desktop', data: {} }),
    line({ type: 'turn/start', seq: 1, time: TS, data: { turn: 1 } }),
    line({ type: 'user/message', seq: 2, time: TS + 1000, data: { source: { kind: 'user' }, content: [{ type: 'text', text }] } }),
    line({ type: 'assistant/message', seq: 4, time: TS + 2000, data: { turn: 1, message: { content: [{ type: 'text', text: '收到' }] } } }),
  ].join('\n')))
}

function writeSource(dshHome, cwdSegment, id, text, cwd) {
  const dir = join(dshHome, 'sessions', cwdSegment, id)
  mkdirSync(dir, { recursive: true })
  writeFileSync(join(dir, 'session.v4.jsonl.zstd'), rawV4(id, text, cwd))
}

function parseDup(id, text, reply, time) {
  return parseSession([
    line({ type: 'session', id, createdAt: time, cwd: 'C:/x', agentPreset: 'desktop', data: {} }),
    line({ type: 'turn/start', seq: 1, time, data: { turn: 1 } }),
    line({ type: 'user/message', seq: 2, time: time + 1000, data: { source: { kind: 'user' }, content: [{ type: 'text', text }] } }),
    line({ type: 'assistant/message', seq: 3, time: time + 2000, data: { turn: 1, message: { content: [{ type: 'text', text: reply }] } } }),
  ].join('\n'), { id })
}

function seedDuplicates(dbFile) {
  const store = openDb(dbFile)
  try {
    ingestSession(store.db, parseDup('session_ZXCV_1111', DUP, '甲回答无关内容', TS))
    ingestSession(store.db, parseDup('session_ZXCV_2222', DUP, '乙回答也无关', TS + 9000))
  } finally { store.close() }
}

function confirmFolds(dbFile, root) {
  const ledger = duplicateActionsFile(root)
  const preview = previewAction({ db: dbFile, ledger, candidate: 'D0001', by: 'textHash' })
  const confirmed = confirmAction({ plan: preview.plan.planId, ledger })
  assert.equal(confirmed.effective, true, '测试夹具：已确认折叠应在账本生效')
  return ledger
}

test('归藏清除闸：未注入检查器 fail-closed；注入真实清除账后仅拦在案会话', () => {
  const tmp = mkdtempSync(join(tmpdir(), 'xinhai-zs3-gate-'))
  try {
    const root = join(tmp, 'fish')
    mkdirSync(root, { recursive: true })
    // 没有可判对象时放行；有 root 与 sessionId 但未注入检查器时一律拦。
    assert.equal(gateBlocked('', 's1'), false)
    assert.equal(gateBlocked(root, ''), false)
    assert.equal(gateBlocked(root, 's1'), true)
    assert.equal(gateBlocked(root, 's1', 'not-a-function'), true)
    assert.equal(gateBlocked(root, 's1', () => { throw new Error('检查器坏') }), true)
    const blocked0 = partitionErasureBlocked(root, [{ id: 's1' }, { id: 's2' }])
    assert.deepEqual(blocked0.allowed, [])
    assert.deepEqual(blocked0.blocked.map((f) => f.id), ['s1', 's2'])
    assert.throws(() => assertSessionNotErased(root, 's1'), (e) => e.code === 'SESSION_ERASED')

    writeErasureLedger(root, [{ id: 'e1', status: 'erased', sessionId: 's-erased' }])
    assert.equal(isSessionErasureBlocked(root, 's-erased'), true)
    assert.equal(isSessionErasureBlocked(root, 's-ok'), false)
    const split = partitionErasureBlocked(root, [{ id: 's-ok' }, { id: 's-erased' }], isSessionErasureBlocked)
    assert.deepEqual(split.allowed.map((f) => f.id), ['s-ok'])
    assert.deepEqual(split.blocked.map((f) => f.id), ['s-erased'])
    assert.doesNotThrow(() => assertSessionNotErased(root, 's-ok', isSessionErasureBlocked))
    assert.throws(() => assertSessionNotErased(root, 's-erased', isSessionErasureBlocked), (e) => e.code === 'SESSION_ERASED')
  } finally { rmSync(tmp, { recursive: true, force: true }) }
})

test('reconcileOnStartup 把注入检查器透传给补采与补录；未注入时整轮零动作', async () => {
  const tmp = mkdtempSync(join(tmpdir(), 'xinhai-zs3-rec-'))
  try {
    const paths = { root: join(tmp, 'fish'), fishRoot: join(tmp, 'fish'), dshHome: join(tmp, 'home'), cold: join(tmp, 'cold') }
    mkdirSync(paths.root, { recursive: true })
    mkdirSync(paths.cold, { recursive: true })
    writeErasureLedger(paths.root, [{ id: 'e1', status: 'erased', sessionId: 's-erased' }])
    const raw = [{ id: 's-ok', file: join(tmp, 'ok.zst'), size: 10 }, { id: 's-erased', file: join(tmp, 'erased.zst'), size: 10 }]
    const coldFiles = [{ id: 's-cold', dir: join(tmp, 'cold-src'), file: join(tmp, 'cold.zst'), cwd: '', size: 5, mtimeMs: 0 }]
    const store = openDb(join(tmp, 'frames.db'))
    try {
      const seen = []
      const deps = {
        db: store.db, paths,
        cfg: { features: ALL_FEATURES_ON, collect: {}, custom: {}, autoCollect: { gc: { autoGcEnabled: false } } },
        knownIds: new Map(),
        listFiles: async () => raw,
        listColdFiles: async () => coldFiles,
        yieldFn: async () => {},
        collectRun: async (o) => { seen.push(['collect', o.isSessionErasureBlocked]); return { ok: true, okCount: 1, errors: [], plan: { slice: [] } } },
        importAll: async (o) => { seen.push(['import', o.isSessionErasureBlocked]); return { ok: true, imported: 1, failed: 0, errors: [] } },
      }
      const out = await reconcileOnStartup({ ...deps, isSessionErasureBlocked })
      assert.equal(out.erasureSkipped, 1)
      assert.equal(out.rawFiles, 1)
      assert.equal(out.coldFiles, 1)
      assert.equal(out.rawGaps, 1)
      assert.equal(out.coldGaps, 1)
      assert.equal(out.collected, 1)
      assert.equal(out.coldImported, 1)
      assert.equal(seen.length, 2)
      assert.equal(seen[0][1], isSessionErasureBlocked)
      assert.equal(seen[1][1], isSessionErasureBlocked)

      seen.length = 0
      const closed = await reconcileOnStartup(deps)
      assert.equal(closed.erasureSkipped, 3)
      assert.equal(closed.rawFiles, 0)
      assert.equal(closed.coldFiles, 0)
      assert.equal(closed.collected + closed.coldImported, 0)
      assert.deepEqual(seen, [])
    } finally { store.close() }
  } finally { rmSync(tmp, { recursive: true, force: true }) }
})

test('createCollectService 显式注入检查器：健康会话可采，在案会话零写', async () => {
  const tmp = mkdtempSync(join(tmpdir(), 'xinhai-zs3-cs-'))
  try {
    const fishRoot = join(tmp, 'fish')
    const dshHome = join(tmp, 'home')
    mkdirSync(fishRoot, { recursive: true })
    mkdirSync(dshHome, { recursive: true })
    writeSource(dshHome, 'cwd-a', 's-ok', '健康会话的原始正文', fishRoot)
    writeSource(dshHome, 'cwd-a', 's-erased', '已清除会话的原始正文', fishRoot)
    const paths = resolvePaths({ fishRoot, dshHome, dataDir: join(tmp, 'data') })
    writeErasureLedger(paths.root, [{ id: 'e1', status: 'erased', sessionId: 's-erased' }])
    const store = openDb(paths.db)
    try {
      const cfg = { features: ALL_FEATURES_ON, collect: { scope: [] }, custom: {}, autoCollect: { gc: { autoGcEnabled: false } } }
      const svc = createCollectService({
        paths,
        getConfig: () => cfg,
        ensureOpen: () => ({ ok: true, db: store.db }),
        logger: { info() {}, warn() {} },
        getRawConfig: () => ({}),
        isGuestSide: () => false,
        isSessionErasureBlocked,
      })
      const blocked = await svc.run({ session: 's-erased', batchSize: 5 })
      assert.equal(blocked.totals?.entries ?? 0, 0, '已清除会话无采集产出')
      assert.equal(store.db.prepare("SELECT COUNT(*) AS c FROM entries WHERE sessionId = 's-erased'").get().c, 0)
      const okRun = await svc.run({ session: 's-ok', batchSize: 5 })
      assert.equal(okRun.ok, true)
      assert.equal(store.db.prepare("SELECT COUNT(*) AS c FROM entries WHERE sessionId = 's-ok'").get().c, 2)
      assert.equal(store.db.prepare("SELECT COUNT(*) AS c FROM entries WHERE sessionId = 's-erased'").get().c, 0)
    } finally { store.close() }
  } finally { rmSync(tmp, { recursive: true, force: true }) }
})

test('折叠规则 loader 注入面板通道，并经启装配在 apply/adminAction 生效', async () => {
  const tmp = mkdtempSync(join(tmpdir(), 'xinhai-zs3-fold-'))
  try {
    // 1) createHubService 的 panel 通道显式传 loader 才折叠，省略/坏 loader 不折。
    const dbFile = join(tmp, 'service-frames.db')
    seedDuplicates(dbFile)
    const serviceRoot = join(tmp, 'service-root')
    mkdirSync(serviceRoot, { recursive: true })
    const ledger = confirmFolds(dbFile, serviceRoot)
    const store = openDb(dbFile)
    const baseCfg = { features: Object.assign({}, ALL_FEATURES_ON, { recallBoostEnabled: false, usageLogEnabled: false }), budget: DEFAULTS.budget }
    const makeService = (loader) => createHubService({
      getConfig: () => baseCfg,
      paths: { root: serviceRoot, timeZone: 'Asia/Shanghai' },
      getRawConfig: () => ({}),
      ensureOpen: () => ({ ok: true, db: store.db }),
      getStoreReason: () => null,
      getChannelState: () => ({ map: new Map(), load: {} }),
      recall: () => ({}),
      collect: () => ({}),
      approvedFoldLoader: loader,
      storeApi: { DEFAULTS },
    })
    try {
      const folded = await makeService(readApprovedFoldRules).runPanelAction('list', {})
      assert.equal(folded.ok, true)
      assert.equal(folded.total, 3, '两条跨会话同文在 panel list 折掉一条')
      assert.match(folded.text, /已确认折叠同文/)
      const raw = await makeService(null).runPanelAction('list', {})
      assert.equal(raw.ok, true)
      assert.equal(raw.total, 4, '未注入 loader 时按未折显示')
      assert.doesNotMatch(raw.text, /已确认折叠同文/)
      const broken = await makeService(() => { throw new Error('loader 坏') }).runPanelAction('list', {})
      assert.equal(broken.total, 4, 'loader 抛错 fail-closed 不折')
    } finally { store.close() }

    // 2) apply 装配后 adminAction('list') 走同一 loader：证明 engine 实际注入了 readApprovedFoldRules。
    const applyRoot = join(tmp, 'apply-root')
    const fishRoot = join(applyRoot, 'fish')
    const dataDir = join(applyRoot, 'data')
    const dshHome = join(applyRoot, 'home')
    mkdirSync(fishRoot, { recursive: true })
    mkdirSync(dataDir, { recursive: true })
    mkdirSync(dshHome, { recursive: true })
    const paths = resolvePaths({ fishRoot, dataDir, dshHome })
    seedDuplicates(paths.db)
    confirmFolds(paths.db, paths.root)
    const ctx = { logger: { info() {}, warn() {}, error() {} }, tools: { register() {} } }
    const app = apply(ctx, { fishRoot, dataDir, dshHome, features: { ...FEATURES_ALL_OFF, clusterEnabled: true } })
    try {
      const res = await app.adminAction('list', {})
      assert.equal(res.ok, true)
      assert.equal(res.total, 3, '启装配的面板 list 使用 readApprovedFoldRules 折叠')
      assert.match(res.text, /已确认折叠同文/)
    } finally { app.close() }
    assert.equal(ledger, duplicateActionsFile(serviceRoot))
  } finally { rmSync(tmp, { recursive: true, force: true }) }
})
