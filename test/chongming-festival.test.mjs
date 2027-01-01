import '../support/hub-store.mjs'
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createChongmingHandler } from '../lib/chongming/index.js'
import { festivalLineForDateKey } from '../lib/chongming/festival.js'
import { resolveConfig } from '../lib/store/config.js'

const USER = { role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: '在吗' }] }
function payloadFor(sid = 's-festival', cwd = '/room') {
  return { step: 1, messages: [USER], agent: { session: { header: { id: sid, cwd } } } }
}
function decisionFor() {
  return { kind: 'enter', messages: [{ role: 'assistant', source: { kind: 'model' }, content: [{ type: 'text', text: '上一句' }] }, USER] }
}
function makeHandler({ root, now, cfg, target = { ok: true, sessionId: 's-festival', roomName: '书房' }, logger = null }) {
  return createChongmingHandler({
    getConfig: () => cfg,
    logger: logger || { warn() {} },
    now: () => now,
    getPaths: () => ({ root, timeZone: 'Asia/Shanghai' }),
    resolveTarget: () => target,
  })
}

test('节日节气表：2025–2040 纯本地静态表；清明只报节日；同日节日在前节气在后；多节日按清单顺序', () => {
  const expected = {
    '2025-01-01': '节日：元旦', '2025-01-05': '节气：小寒', '2025-01-28': '节日：除夕', '2025-01-29': '节日：春节',
    '2025-02-12': '节日：元宵', '2025-04-04': '节日：清明', '2025-05-31': '节日：端午', '2025-08-29': '节日：七夕',
    '2025-10-01': '节日：国庆', '2025-10-06': '节日：中秋', '2025-10-29': '节日：重阳',
    '2026-02-17': '节日：春节', '2026-09-25': '节日：中秋', '2026-04-05': '节日：清明',
    '2027-08-08': '节日：七夕；节气：立秋', '2027-10-08': '节日：重阳；节气：寒露',
    '2030-06-05': '节日：端午；节气：芒种', '2031-10-01': '节日：中秋、国庆', '2033-10-01': '节日：重阳、国庆',
    '2034-02-19': '节日：春节', '2038-02-04': '节日：春节；节气：立春', '2040-01-01': '节日：元旦', '2040-12-21': '节气：冬至',
    '2024-12-31': null, '2041-01-01': null, '2025-02-30': null, '2025-02-29': null, '2025-01-02': null, '2040-12-31': null,
    '': null, 'bad': null, null: null, '2025-1-1': null,
  }
  for (const [key, want] of Object.entries(expected)) assert.equal(festivalLineForDateKey(key), want, `date ${key}`)
  assert.equal(festivalLineForDateKey('2025-04-04').includes('节气：清明'), false, '清明当天不重复报节气')
  const cfgDefault = resolveConfig({})
  assert.equal(cfgDefault.chongming.festivalEnabled, true)
  assert.equal(resolveConfig({ chongming: { festivalEnabled: false } }).chongming.festivalEnabled, false)
  assert.equal(resolveConfig({ xinhai: { chongming: { festivalEnabled: 'false' } } }).chongming.festivalEnabled, false)
  assert.equal(resolveConfig({ chongming: { festivalEnabled: 'yes' } }).chongming.festivalEnabled, true)
})

test('日期→节日→日记顺序与开关：默认开、单独关只影响节日；同一房间每日一次；写状态失败日期和节日都不投', async () => {
  const root = mkdtempSync(join(tmpdir(), 'xinhai-festival-'))
  const chmodPaths = []
  try {
    const now = new Date('2027-08-08T01:00:00.000Z') // 上海 2027-08-08 09:00 周日
    const cfgOn = { features: { chongmingEnabled: true }, chongming: { festivalEnabled: true } }
    const rootOn = join(root, 'on'); mkdirSync(rootOn, { recursive: true })
    const h1 = makeHandler({ root: rootOn, now, cfg: cfgOn })
    const dec1 = decisionFor()
    const out1 = await h1.handler(payloadFor(), async () => dec1)
    assert.equal(dec1.messages.length, 2, '原 decision 不改')
    assert.deepEqual(out1.messages.map((m) => m.source.kind), ['model', 'user', 'plugin:xh-chongming', 'plugin:xh-chongming'])
    assert.deepEqual(out1.messages[2].source, { kind: 'plugin:xh-chongming', form: 'date-time' })
    assert.equal(out1.messages[2].content[0].text, '08-08 周日 09:00')
    assert.deepEqual(out1.messages[3].source, { kind: 'plugin:xh-chongming', form: 'festival' })
    assert.equal(out1.messages[3].content[0].text, '节日：七夕；节气：立秋')
    const st1 = JSON.parse(readFileSync(join(rootOn, 'chongming-state.json'), 'utf8'))
    assert.equal(st1.version, 2); assert.equal(st1.dateLine['room:书房'], '2027-08-08')
    const decAgain = decisionFor()
    assert.equal(await h1.handler(payloadFor(), async () => decAgain), decAgain, '同日第二次不重复日期与节日')

    // 仅关节日：日期仍投并照常占用当日机会；不再出现 festival。
    const rootOff = join(root, 'off'); mkdirSync(rootOff, { recursive: true }); const nowSpring = new Date('2026-02-17T01:00:00.000Z')
    const h2 = makeHandler({ root: rootOff, now: nowSpring, cfg: { features: { chongmingEnabled: true }, chongming: { festivalEnabled: false } } })
    const out2 = await h2.handler(payloadFor(), async () => decisionFor())
    assert.equal(out2.messages.length, 3)
    assert.equal(out2.messages[2].content[0].text, '02-17 周二 09:00')
    assert.equal(out2.messages.some((m) => m.source?.form === 'festival'), false)
    assert.equal(JSON.parse(readFileSync(join(rootOff, 'chongming-state.json'), 'utf8')).dateLine['room:书房'], '2026-02-17')

    // 直接配置不带 chongming 字段时按默认开启处理。
    const rootDefault = join(root, 'default'); mkdirSync(rootDefault, { recursive: true })
    const h3 = makeHandler({ root: rootDefault, now: nowSpring, cfg: { features: { chongmingEnabled: true } } })
    const out3 = await h3.handler(payloadFor(), async () => decisionFor())
    assert.equal(out3.messages.length, 4)
    assert.equal(out3.messages[3].source.form, 'festival'); assert.equal(out3.messages[3].content[0].text, '节日：春节')

    // 表外年份只出日期行，不编造节日节气。
    const rootOut = join(root, 'out-of-range'); mkdirSync(rootOut, { recursive: true })
    const h4 = makeHandler({ root: rootOut, now: new Date('2041-01-01T01:00:00.000Z'), cfg: { features: { chongmingEnabled: true } } })
    const out4 = await h4.handler(payloadFor(), async () => decisionFor())
    assert.equal(out4.messages.length, 3)
    assert.match(out4.messages[2].content[0].text, /^2041-01-01 周[一二三四五六日] 09:00$/)
    assert.equal(out4.messages.some((m) => m.source?.form === 'festival'), false)

    // 状态写不进去：日期严格不投，随行的节日也不投；只 warn 不向轮次抛错。
    const rootLock = join(root, 'locked'); mkdirSync(rootLock, { recursive: true }); const fLock = join(rootLock, 'chongming-state.json')
    const hLock = makeHandler({ root: rootLock, now: nowSpring, cfg: { features: { chongmingEnabled: true } }, logger: { warn() {} } })
    const decA = decisionFor(); const outA = await hLock.handler(payloadFor(), async () => decA)
    assert.equal(outA.messages.length, 4, '新 root 先成功写入状态并发日期+春节')
    const saved = readFileSync(fLock, 'utf8')
    // 换到另一间房（没有当日标记），但把状态文件改成只读：写失败时日期与节日都不应投。
    chmodSync(fLock, 0o444); chmodPaths.push(fLock)
    const target2 = { ok: true, sessionId: 's-festival', roomName: '另一屋' }
    const hLocked = createChongmingHandler({ getConfig: () => ({ features: { chongmingEnabled: true } }), logger: { warn() {} }, now: () => nowSpring, getPaths: () => ({ root: rootLock, timeZone: 'Asia/Shanghai' }), resolveTarget: () => target2 })
    const decLocked = decisionFor(); const outLocked = await hLocked.handler(payloadFor(), async () => decLocked)
    assert.equal(outLocked, decLocked, '写状态失败：日期与节日都不投、原 decision 返回')
    assert.equal(readFileSync(fLock, 'utf8'), saved, '失败不覆盖原状态')
  } finally {
    for (const p of chmodPaths) { try { chmodSync(p, 0o666) } catch {} }
    rmSync(root, { recursive: true, force: true })
  }
})
