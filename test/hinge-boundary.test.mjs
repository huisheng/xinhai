/**
 * hinge-boundary.test.mjs —— 阶段 4 户枢收口边界验收（规矩 2/3/4 + §六 越界 grep）。
 *
 * 逐条对应规范《心海-目标目录与权责表-20261221.md》§六：
 *   1) store/raw/ 只剩连接 / DDL / 原子写：搜不到任何 INSERT/UPDATE/DELETE；
 *   2) 写 frames.db / seam-texts.db / index.db 的语句只在户枢侧 store/hinge/（另 §四 指定的
 *      流水 / 设定 / 名单写口：store/ledger.js、store/log.js、store/state.js、store/config.js）；
 *   3) 进料段 / 加工段不写派生表（terms / trigrams / entities / block_notes），派生表写口只在 derive/；
 *   4) 没有任何模块 import 别人的 internal/；
 *   5) 户枢四段入口成形、index.js 按序串 intake → process → derive → serve、gc.js 旁路不占段位；
 *      段与段不横向直调（仅 index.js 做跨段编排；兼容转发口单列白名单）；
 *   6) 户枢里无判权（无 audience）、无 hub 返回包封 / 无 hub 依赖；hub 的 struct / lite 只转发
 *      户枢出货段结论（不直读 frames / 不解析日期）；
 *   7) 除 hub 与户枢之外，读原文库 / 手写本库 / 索引的 SQL 不散落在别处（§四 指定的流水 / 状态
 *      统计口单列；UI 库统计已归归藏公共函数，面板只取快照不直读库）。
 */

import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const LIB = path.join(ROOT, 'lib')
const rel = (file) => path.relative(ROOT, file).replace(/\\/g, '/')
const read = (file) => fs.readFileSync(path.join(ROOT, file), 'utf8')

function walkJs(dir, out = []) {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name)
    if (entry.isDirectory()) walkJs(full, out)
    else if (/\.js$/.test(entry.name)) out.push(full)
  }
  return out
}
const allLib = walkJs(LIB)
const under = (prefix) => allLib.filter((f) => rel(f).startsWith(prefix))
const filesIn = (...parts) => walkJs(path.join(ROOT, ...parts))

// SQL 写语句关键字（大写、词边界；列名 updatedAt 等小写驼峰不会误中）。
const WRITE_SQL = /(?<![A-Za-z_])(INSERT|UPDATE|DELETE)(?![A-Za-z_])/
// 写 SQL 的合法归属：户枢侧全部 + §四 指定的流水 / 设定写口白名单。
const SANCTIONED_WRITERS = new Set([
  'lib/store/ledger.js',
  'lib/store/log.js',
  'lib/store/state.js',
])
const isHinge = (file) => rel(file).startsWith('lib/store/hinge/')
const isHub = (file) => rel(file).startsWith('lib/hub/')

// 读原文库 / 手写本库 / 索引的 SELECT（只认核心表名）。
const READ_TABLES = new Set([
  'frames', 'entries', 'terms', 'trigrams', 'entities', 'sidecar', 'recalls',
  'usage_samples', 'query_log', 'ingest_batches', 'meta', 'block_notes', 'collect_skips', 'book_docs',
])
function readSqlTables(src) {
  const out = new Set()
  const re = /SELECT\s+[\s\S]{0,200}?FROM\s+([A-Za-z_][\w]*)/g
  let m
  while ((m = re.exec(src))) {
    if (READ_TABLES.has(m[1].toLowerCase())) out.add(m[1].toLowerCase())
  }
  return [...out]
}

test('store/raw/ 只剩连接 / DDL / 原子写：搜不到 INSERT/UPDATE/DELETE', () => {
  const raw = under('lib/store/raw/')
  assert.ok(raw.length >= 4, 'store/raw 应有连接 / schema / 原子写等文件')
  for (const file of raw) {
    const src = fs.readFileSync(file, 'utf8')
    assert.doesNotMatch(src, WRITE_SQL, `${rel(file)} 不应再含 SQL 写语句`)
  }
  // 迁移 DML / 索引元信息已挪进户枢派生段；schema.js 只留 DDL / ALTER / pragma。
  const schema = read('lib/store/raw/db/schema.js')
  assert.match(schema, /CREATE TABLE IF NOT EXISTS frames/)
  assert.doesNotMatch(schema, /export function (migrateTermEntryToRowid|ensureIndexMeta|stampIndexBuilt)/)
  assert.match(read('lib/store/raw/db/db.js'), /store\/hinge\/derive\/index-meta\.js|\.\.\/\.\.\/hinge\/derive\/index-meta\.js/)
  // raw/db/writer.js 兼容转发口已清理，写库器只在户枢。
  assert.equal(fs.existsSync(path.join(ROOT, 'lib/store/raw/db/writer.js')), false, 'raw/db/writer.js 兼容转发口应已删除')
})

test('写原文库 / 手写本库 / 索引的语句只出现在户枢（及 §四 指定流水 / 设定写口）', () => {
  const offenders = []
  for (const file of allLib) {
    const src = fs.readFileSync(file, 'utf8')
    if (!WRITE_SQL.test(src)) continue
    if (isHinge(file) || SANCTIONED_WRITERS.has(rel(file)) || ['lib/governance/erasure-ledger.js', 'lib/store/query-log-policy.js'].includes(rel(file))) continue
    offenders.push(rel(file))
  }
  assert.deepEqual(offenders, [], '户枢之外不应有 SQL 写语句')
  // hub / seam 的只读/零落盘约束（与 recall-entry / seam-actions 既有断言同口径）。
  for (const file of under('lib/hub/').concat(under('lib/seam/'))) {
    assert.doesNotMatch(fs.readFileSync(file, 'utf8'), WRITE_SQL, `${rel(file)} 不应含写语句`)
  }
  // §四 指定写口各自只管自己的表：流水 / 状态口不碰原文正文表与派生表。
  for (const name of SANCTIONED_WRITERS) {
    const src = read(name)
    const body = src.replace(/\/\*[\s\S]*?\*\/|\/\/.*$/gm, '')
    for (const table of ['frames', 'entries', 'terms', 'trigrams', 'entities', 'sidecar', 'block_notes', 'collect_skips']) {
      assert.doesNotMatch(
        body,
        new RegExp(`(?:INSERT[\\s\\S]{0,60}?INTO|UPDATE|DELETE\\s+FROM)\\s+${table}\\b`),
        `${name} 不应写 ${table}`,
      )
    }
  }
})

test('进料 / 加工段不写派生表：terms / trigrams / entities / block_notes 写口只在 derive/', () => {
  const derivedWrite = /INSERT\s+(?:OR\s+\w+\s+)?INTO\s+(terms|trigrams|entities|block_notes)\b/i
  for (const dir of ['lib/store/hinge/intake/', 'lib/store/hinge/process/']) {
    for (const file of under(dir)) {
      assert.doesNotMatch(fs.readFileSync(file, 'utf8'), derivedWrite, `${rel(file)} 不应写派生表`)
    }
  }
  for (const file of allLib) {
    const src = fs.readFileSync(file, 'utf8')
    if (!WRITE_SQL.test(src)) continue
    if (!/INTO\s+(terms|trigrams|entities|block_notes)\b/.test(src)) continue
    assert.ok(
      rel(file).startsWith('lib/store/hinge/derive/'),
      `派生表写语句应只在 derive/，发现于 ${rel(file)}`,
    )
  }
})

test('没有任何模块 import 别人的 internal/', () => {
  for (const file of allLib) {
    const src = fs.readFileSync(file, 'utf8')
    const imports = [...src.matchAll(/(?:from|import)\s*\(?\s*['"]([^'"]+)['"]/g)].map((m) => m[1])
    for (const spec of imports) {
      assert.ok(!spec.includes('internal/'), `${rel(file)} import 了 internal/: ${spec}`)
    }
  }
})

test('户枢四段入口成形：index.js 按序串 intake → process → derive → serve，gc 旁路不占段位', () => {
  for (const f of [
    'lib/store/hinge/index.js',
    'lib/store/hinge/gc.js',
    'lib/store/hinge/intake/index.js',
    'lib/store/hinge/process/index.js',
    'lib/store/hinge/derive/index.js',
    'lib/store/hinge/serve/index.js',
  ]) {
    assert.ok(fs.existsSync(path.join(ROOT, f)), `缺少 ${f}`)
  }
  const index = read('lib/store/hinge/index.js')
  const at = (name) => index.indexOf(`./${name}/index.js`)
  const order = ['intake', 'process', 'derive', 'serve'].map(at)
  assert.ok(order.every((n) => n >= 0), 'index.js 应按四段入口 import')
  assert.deepEqual([...order].sort((a, b) => a - b), order, 'index.js 应按 进料→加工→派生→出货 排序')
  assert.doesNotMatch(index, /from '\.\/gc\.js'/, 'gc 是旁路，不进主链 index.js')
  // gc 旁路自身仍在（墓碑 / 冷存回收）。
  const gc = read('lib/store/hinge/gc.js')
  assert.match(gc, /DELETE FROM/)
  assert.match(gc, /tombstone\s*=\s*1/)
  // 四段命名空间导出齐全。
  assert.match(index, /export \{ intake, process, derive, serve \}/)
})

test('段与段不横向直调：仅 hinge/index.js 编排跨段，其余只允许白名单兼容转发 / 上游纯函数', () => {
  const stageOf = (file) => {
    const n = rel(file)
    if (n.startsWith('lib/store/hinge/intake/')) return 'intake'
    if (n.startsWith('lib/store/hinge/process/')) return 'process'
    if (n.startsWith('lib/store/hinge/derive/')) return 'derive'
    if (n.startsWith('lib/store/hinge/serve/')) return 'serve'
    if (n === 'lib/store/hinge/index.js') return 'index'
    return ''
  }
  // 允许的跨段边（上游纯函数复用 + 兼容转发 shim）；其余一律禁止。
  const ALLOWED = new Set([
    'intake/books.js -> derive',
    'intake/collect.js -> derive',
    'process/ingest.js -> derive',
    'process/parse.js -> derive',
    'serve/books.js -> derive',
    'meter.js -> derive',
    // 既有 exports 路径的兼容转发 shim（scripts / tests 仍引用旧路径）
    'intake/collect.js -> process',
  ])
  for (const file of under('lib/store/hinge/')) {
    const st = stageOf(file)
    const n = rel(file)
    if (!st) continue
    const src = fs.readFileSync(file, 'utf8')
    const imports = [...src.matchAll(/(?:from|import)\s*\(?\s*['"]([^'"]+)['"]/g)].map((m) => m[1])
    for (const spec of imports) {
      if (!spec.startsWith('.')) continue
      const target = path.resolve(path.dirname(file), spec)
      const tst = stageOf(target)
      if (!tst || tst === st) continue
      if (st === 'index') continue
      const edge = `${n.slice('lib/store/hinge/'.length)} -> ${tst}`
      assert.ok(ALLOWED.has(edge), `禁止的段间依赖：${edge}（${spec}）`)
    }
  }
  // 出货段不写库、不 import 进料 / 加工（派生日期解析内核可复用）；派生段不上行 import 任何段。
  for (const file of under('lib/store/hinge/serve/')) {
    const src = fs.readFileSync(file, 'utf8')
    const imports = [...src.matchAll(/(?:from|import)\s*\(?\s*['"]([^'"]+)['"]/g)].map((m) => m[1])
    assert.ok(!imports.some((s) => /(\.\.\/(intake|process)\/)/.test(s)), `${rel(file)} 不应横向 import 进料 / 加工段`)
  }
})

test('户枢无判权（无 audience）、无 hub 返回包封、不依赖 hub', () => {
  for (const file of under('lib/store/hinge/')) {
    const src = fs.readFileSync(file, 'utf8')
    const n = rel(file)
    assert.doesNotMatch(src, /audience/i, `${n} 不应出现 audience（判权归 hub）`)
    assert.doesNotMatch(src, /source:\s*['"](lite|struct|books|chat)['"]/, `${n} 不应拼 hub source 包封`)
    assert.doesNotMatch(src, /hits:\s*\[/, `${n} 不应拼 hub hits 包封`)
    const imports = [...src.matchAll(/(?:from|import)\s*\(?\s*['"]([^'"]+)['"]/g)].map((m) => m[1])
    for (const spec of imports) {
      assert.ok(!/(^|\/)hub\//.test(spec), `${n} 不应 import hub（${spec}）`)
    }
  }
})

test('规矩 4：hub 的 struct / lite 只转发户枢出货段结论（不直读原文库、不解析日期）', () => {
  for (const name of ['lite.js', 'struct.js']) {
    const src = read(`lib/hub/sources/${name}`)
    assert.match(src, /from ['"]\.\.\/store-port\.js['"]/, '应经归藏端口取户枢出货段')
    assert.doesNotMatch(src, /SELECT\s/i, `${name} 不应自己发 SQL`)
    assert.doesNotMatch(src, /FROM\s+(frames|entries|book_docs|book_notes)\b/i, `${name} 不应直读原文库 / 手写本库`)
    assert.doesNotMatch(src, /raw\/db|openReadOnly|openDb|DatabaseSync/, `${name} 不应自己开库`)
  }
  const port = read('lib/hub/store-port.js')
  for (const fn of ['days', 'sessionInfo', 'lastWrite', 'scan', 'knownHerSessions', 'structConclusion']) {
    assert.match(port, new RegExp('getStorePort\\(\\)\\.serve\\.' + fn), '端口包装委托户枢出货段 ' + fn)
  }
  assert.match(read('lib/store/hub-port.js'), /from ['"]\.\/hinge\/serve\/(lite|books|struct)\.js['"]/, '归藏端口取户枢出货段唯一实现')
  const lite = read('lib/hub/sources/lite.js')
  assert.match(lite, /from ['"]\.\.\/store-port\.js['"]/, 'lite 经端口取户枢出货段')
  assert.doesNotMatch(lite, /from ['"][^'"]*(store\/config\.js|store\/hinge\/serve)[^'"]*['"]/, 'lite 不直引归藏内部')
  const struct = read('lib/hub/sources/struct.js')
  assert.match(struct, /from ['"]\.\.\/store-port\.js['"]/, 'struct 经端口取户枢出货段')
  assert.doesNotMatch(struct, /from ['"][^'"]*(store\/config\.js|store\/hinge\/serve)[^'"]*['"]/, 'struct 不直引归藏内部')
  // hub books 源是「直读手写本原文库」的指定读方：拿 raw/books 只读句柄，不写库、不自己 openDb。
  const books = read('lib/hub/sources/books.js')
  assert.match(books, /openBooksReadOnly/)
  assert.match(books, /from ['"]\.\.\/store-port\.js['"]/, 'books 经端口取手写本只读口')
  assert.doesNotMatch(books, /from ['"][^'"]*store\/raw\/books\.js[^'"]*['"]/, 'books 不直引归藏内部')
  assert.match(port, /getStorePort\(\)\.books\.openBooksReadOnly/, '端口包装只委托归藏只读口')
  assert.match(books, /book_docs/)
  assert.doesNotMatch(books, WRITE_SQL)
})

test('读原文库 / 手写本库 / 索引的 SQL 只在 hub 与户枢（及 §四 指定流水 / 状态口）', () => {
  const allowed = new Set(['lib/store/ledger.js', 'lib/store/state.js', 'lib/store/query-log-policy.js', 'lib/governance/erasure-ledger.js'])
  const offenders = []
  for (const file of allLib) {
    const src = fs.readFileSync(file, 'utf8')
    const tables = readSqlTables(src)
    if (tables.length === 0) continue
    if (isHinge(file) || isHub(file) || allowed.has(rel(file))) continue
    offenders.push(`${rel(file)}:${tables.join(',')}`)
  }
  assert.deepEqual(offenders, [], '原文库 / 手写本库 / 索引的读 SQL 不应散落在 hub / 户枢之外')
  // 中枢 / 观隙不直接读原文库 / 手写本库 / 索引。
  for (const file of under('lib/zhongshu/').concat(under('lib/seam/'))) {
    assert.deepEqual(readSqlTables(fs.readFileSync(file, 'utf8')), [], `${rel(file)} 不应读库表`)
  }
})

test('旧兼容转发口已清理：归属模块直接导出，旧路径不再存在', async () => {
  assert.equal(fs.existsSync(path.join(ROOT, 'lib/store/raw/db/writer.js')), false, 'raw/db/writer.js 兼容转发口应已删除')
  assert.equal(fs.existsSync(path.join(ROOT, 'lib/store/hinge/intake/import-all.js')), false, 'intake/import-all.js 兼容转发口应已删除')
  assert.equal(fs.existsSync(path.join(ROOT, 'lib/store/hinge/intake/zstd.js')), false, 'intake/zstd.js 兼容转发口应已删除')
  assert.equal(fs.existsSync(path.join(ROOT, 'lib/store/hinge/process/store.js')), false, 'process/store.js 兼容转发口应已删除')
  const hingeIndex = await import('../lib/store/hinge/index.js')
  for (const name of ['ingestSession', 'recluster', 'clusterKey', 'backfillTrigrams', 'createBatchId', 'writeSession', 'importAll']) {
    assert.equal(typeof hingeIndex[name], 'function', `hinge/index.js 应导出 ${name}`)
  }
  assert.equal(fs.existsSync(path.join(ROOT, 'lib/store/books.js')), false, 'store/books.js 兼容门面应已删除')
  const bookOwners = {
    '../lib/store/raw/books.js': ['booksDbPath', 'filePresent'],
    '../lib/store/config.js': ['migrateLegacyRooms', 'roomsFromConfig', 'formatYmd', 'isYmd', 'normalizeCwd', 'parseYmd', 'ymdOf'],
    '../lib/store/hinge/intake/books.js': ['syncBooks', 'openBooksDb'],
    '../lib/store/hinge/serve/books.js': ['lastWrite', 'scan'],
    '../lib/store/hinge/derive/books.js': ['parseHeadingDates', 'latestMonthDay'],
  }
  for (const [spec, names] of Object.entries(bookOwners)) {
    const mod = await import(spec)
    for (const name of names) assert.equal(typeof mod[name], 'function', `${spec} 应导出 ${name}`)
  }
  const schema = await import('../lib/store/raw/db/schema.js')
  assert.equal(typeof schema.initSchema, 'function')
  assert.equal(schema.migrateTermEntryToRowid, undefined)
  const meta = await import('../lib/store/hinge/derive/index-meta.js')
  for (const name of ['INDEX_VERSION', 'ensureIndexMeta', 'stampIndexBuilt', 'migrateTermEntryToRowid']) {
    assert.ok(name in meta, `derive/index-meta.js 应导出 ${name}`)
  }
})

test('出货段接口成形：结论数据结构（不带 hub 包封）+ 中文原因', async () => {
  const hinge = await import('../lib/store/hinge/index.js')
  assert.equal(typeof hinge.intake.listSessionFiles, 'function')
  assert.equal(typeof hinge.process.ingestSession, 'function')
  assert.equal(typeof hinge.derive.createWriter, 'function')
  for (const name of ['days', 'sessionInfo', 'knownHerSessions', 'lastWrite', 'scan', 'structConclusion']) {
    assert.equal(typeof hinge.serve[name], 'function', `serve 应导出 ${name}`)
  }
  assert.equal('gc' in hinge, false, 'gc 是旁路，不作为主链段导出')
  assert.throws(() => hinge.serve.days({ cwd: '' }), /取不到当前目录/)
  assert.throws(() => hinge.serve.days({ cwd: 'C:/rooms/study', db: null }), /日期取不到/)
  assert.equal(hinge.serve.sessionInfo({ sessionId: 'session-00000000-0000-0000-0000-000000000000' }), null)
  assert.deepEqual([...hinge.serve.knownHerSessions({})], [])
  const conclusion = hinge.serve.structConclusion()
  assert.equal(conclusion.ready, false)
  assert.match(conclusion.reason, /阶段 4/)
})
