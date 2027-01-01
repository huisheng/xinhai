/**
 * schema.js —— 帧库建表口径（D6 SQLite，D17 侧车落帧库内，一套库管正文与状态）。
 *
 * 边界（阶段 4 户枢收口）：本文件**只留 DDL / 连接期 pragma / 补列（ALTER）**；
 * 索引元信息与倒排行号迁移等**写数据语句**已收进 `store/hinge/derive/index-meta.js`（户枢派生段）。
 *
 * 表分组：
 *   frames        帧（一轮真用户消息 + 同轮 outbound）；帧级 toolRefs / injections 各存一份
 *   entries       条目（inbound 真用户 / outbound 正文；注入只记帧级 injections）
 *   sidecar       B3 判断状态独立侧车（type / verdict / refs / topic）
 *   entities      O-14 规则版命名实体（人名 / 外号 / 项目 / 地名）
 *   terms         倒排词项（字 + 双字，BM25 词频；entry 列存 entries.rowid）
 *   trigrams      字符三元组预存（同上，entry 列存 entries.rowid）
 *   recalls       B1 复现回声记录（本地持久化，不回写本体）
 *   query_log     O-10 查询日志（命中 / 未命中 / 动作面）
 *   ingest_batches 采集批次（O-16 写隔离：半成品批次不进检索候选）
 */

/** 帧库 schema 版本；结构不兼容时 +1，启动时按 user_version 校验，不一致拒绝服务。
 * v4：terms / trigrams 的条目引用从 36 字符 UUID 文本改成 `entries.rowid` 整型（T-108）。
 * v5：entries.channel（条目级渠道）/ frames.channel（会话世界渠道）（T-152）；旧行 NULL，不自动回填。 */
export const SCHEMA_VERSION = 5

export const DDL = [
  `CREATE TABLE IF NOT EXISTS frames (
    frameId      TEXT PRIMARY KEY,
    sessionId    TEXT,
    seq          INTEGER,
    ts           INTEGER,
    date         TEXT,
    time         TEXT,
    cwd          TEXT,
    scene        TEXT,
    -- T-152 会话世界渠道（qq-group:<号> / qq-private:<号> / NULL=判不出）；与 frames.scene 分开存
    channel      TEXT,
    title        TEXT,
    firstSentence TEXT,
    topic        TEXT,
    messageCount INTEGER DEFAULT 0,
    clusterId    TEXT,
    lengthBucket TEXT,
    partial      INTEGER DEFAULT 0,
    hash         TEXT,
    toolRefs     TEXT,
    injections   TEXT,
    batchId      TEXT,
    createdAt    INTEGER
  )`,

  `CREATE TABLE IF NOT EXISTS entries (
    entryId      TEXT PRIMARY KEY,
    frameId      TEXT,
    sessionId    TEXT,
    seq          INTEGER,
    role         TEXT,
    speaker      TEXT,
    userId       TEXT,
    identity     TEXT,
    sourceKind   TEXT,
    -- T-152 条目级渠道（这一条从哪个房间来）：qq-group:<号> / qq-private:<号> / NULL（判不出，读侧兜底）
    channel      TEXT,
    text         TEXT,
    textNorm     TEXT,
    tags         TEXT,
    topic        TEXT,
    date         TEXT,
    ts           INTEGER,
    chars        INTEGER DEFAULT 0,
    clusterId    TEXT,
    hasThinking  INTEGER DEFAULT 0,
    thinkingChars INTEGER DEFAULT 0,
    thinkingTs   INTEGER,
    -- reasoning 原文冷存指针：<sessionId>/reasoning.jsonl（相对 cold 目录）；原文不进正文列与倒排
    thinkingRef   TEXT,
    toolRefs     TEXT,
    injections   TEXT,
    -- 互动关系：本条 @ 到的稳定号数组（JSON）；quotedUserIds 预留引用对象号，桥历史当前不落被引用者号，先留空框架
    mentionedUserIds TEXT,
    quotedUserIds TEXT,
    -- 宿主消息 id（fish 事件里的 data.id / data.message.id，形如 uuid）；老行为 NULL，不猜、不回填。
    msgId        TEXT,
    tombstone    INTEGER DEFAULT 0,
    textHash     TEXT,
    createdAt    INTEGER,
    UNIQUE(sessionId, seq, textHash)
  )`,

  `CREATE TABLE IF NOT EXISTS sidecar (
    entryId    TEXT PRIMARY KEY,
    frameId    TEXT,
    type       TEXT,
    verdict    TEXT,
    refs       TEXT,
    topic      TEXT,
    updatedAt  INTEGER
  )`,

  `CREATE TABLE IF NOT EXISTS recalls (
    id       INTEGER PRIMARY KEY AUTOINCREMENT,
    refType  TEXT,
    refId    TEXT,
    at       INTEGER,
    UNIQUE(refType, refId, at)
  )`,

  `CREATE TABLE IF NOT EXISTS query_log (
    id        INTEGER PRIMARY KEY AUTOINCREMENT,
    at        INTEGER,
    query     TEXT,
    action    TEXT,
    hitCount  INTEGER,
    latencyMs INTEGER,
    note      TEXT,
    sessionId TEXT,
    side      TEXT,
    topIds    TEXT,
    decision  TEXT
  )`,

  `CREATE TABLE IF NOT EXISTS ingest_batches (
    batchId      TEXT PRIMARY KEY,
    sessionId    TEXT,
    compactionId TEXT,
    seqRange     TEXT,
    status       TEXT,
    reason       TEXT,
    size         INTEGER,
    lineCount    INTEGER,
    createdAt    INTEGER,
    updatedAt    INTEGER
  )`,

  // X4 库统计缓存：key/value 存 N（entry_count）与 avgLen（avg_chars）；缺 / 失效回退全表聚合。
  `CREATE TABLE IF NOT EXISTS meta (
    key   TEXT PRIMARY KEY,
    value TEXT
  )`,

  // 使用样本（标定用，脱敏骨架）：只记数字与结构，不存查询原句 / 正文 / entryId / 身份。
  // visitor_id 为首启随机匿名 id；trace_id 串同一次换词序列；open_rank 为 read 回挂最近 find 的位次。
  // adopted（T-172 弱信号）：1 = 这一轮之后模型真去点开了召回（read 回挂），0 = 同一序列里又换词重查，
  // NULL = 之后没有任何可观测动作。只作趋势，不进评测卷、不参与打分。
  // scope_key：调用作用域隔离键（side|sessionId；绝不含正文/目录），同一作用域的轨迹、点开与重查归属互不串。
  // 旧行无此值（NULL）只留在导出趋势，不参与运行期回挂或新轨迹续轮。
  `CREATE TABLE IF NOT EXISTS usage_samples (
    id          INTEGER PRIMARY KEY AUTOINCREMENT,
    at          INTEGER,
    visitor_id  TEXT,
    trace_id    TEXT,
    round       INTEGER,
    action      TEXT,
    term_count  INTEGER,
    unique_len  INTEGER,
    hit_count   INTEGER,
    candidate_k INTEGER,
    top3        TEXT,
    open_rank   INTEGER,
    latency_ms  INTEGER,
    terms       TEXT,
    scope_key   TEXT,
    adopted     INTEGER
  )`,

  // 采集范围留痕：白名单排除 / cwd 读不出的会话按会话记一行，避免"静默不采"看不见。
  // 只记 id / 原因 / cwd / 文件大小与首末时间，不存正文；hits 为累计命中轮次。
  `CREATE TABLE IF NOT EXISTS collect_skips (
    sessionId TEXT PRIMARY KEY,
    reason    TEXT,
    cwd       TEXT,
    size      INTEGER,
    firstAt   INTEGER,
    lastAt    INTEGER,
    hits      INTEGER DEFAULT 0
  )`,

  `CREATE INDEX IF NOT EXISTS idx_entries_session_date ON entries(sessionId, date)`,
  `CREATE INDEX IF NOT EXISTS idx_entries_date ON entries(date)`,
  `CREATE INDEX IF NOT EXISTS idx_entries_topic ON entries(topic)`,
  `CREATE INDEX IF NOT EXISTS idx_entries_source ON entries(sourceKind)`,
  `CREATE INDEX IF NOT EXISTS idx_entries_frame ON entries(frameId)`,
  // 注意：idx_entries_msgid 不放进 DDL——msgId 是 0.5.x 才补的列，老库还没有它，
  // 放这儿会在 ALTER TABLE 之前执行、直接抛 "no such column: msgId"，老库/旧备份打不开。
  // 索引统一由 ensureEntryMsgId 建（新库、老库都走那一处）。
  // 同理 idx_entries_channel / idx_frames_channel 由 ensureChannelCols 建（v5 新列，老库打开时补）。
  `CREATE INDEX IF NOT EXISTS idx_frames_session ON frames(sessionId)`,
  `CREATE INDEX IF NOT EXISTS idx_recalls_ref ON recalls(refType, refId)`,
]

/**
 * 索引库（index.db，ATTACH 别名 ix）建表口径（阶段 5 · T-167）。
 * 表：entities / terms / trigrams / block_notes / index_meta。
 * 索引名都带 ix. 前缀；表名不带前缀时，SQLite 先在 main 找不到同名表，再解析到已 ATTACH 的 ix（六索引实测都建在 index.db）。
 * 注意：这里只放 DDL；旧库搬迁 / 版本戳 / 水位等数据语句在 derive/index-meta.js 与 watermark.js。
 */
const INDEX_DDL = [
  // 倒排词项（字 + 双字，BM25 词频）。
  // entry 存 `entries.rowid` 整型而不是 36 字符 UUID：一条词项从 36 字节压到 2–6 字节，
  // 主键与两个索引都跟着缩，是体积大头（T-108）。rowid 只是库内引用，条目身份仍认 entries.entryId。
  `CREATE TABLE IF NOT EXISTS ix.terms (
    term    TEXT,
    entry   INTEGER,
    tf      INTEGER DEFAULT 1,
    PRIMARY KEY (term, entry)
  )`,

  // 字符三元组预存（A2 trigram 覆盖度）：入库时按 textNorm 算好，查询读现成集合，不再每条候选现翻正文。
  `CREATE TABLE IF NOT EXISTS ix.trigrams (
    term    TEXT,
    entry   INTEGER,
    PRIMARY KEY (term, entry)
  )`,

  // O-14 规则版命名实体（人名 / 外号 / 项目 / 地名）。
  `CREATE TABLE IF NOT EXISTS ix.entities (
    entityId   INTEGER PRIMARY KEY AUTOINCREMENT,
    name       TEXT,
    normalized TEXT,
    kind       TEXT,
    entryId    TEXT,
    frameId    TEXT,
    UNIQUE(normalized, entryId)
  )`,

  // T-126 块层降级：只做「这段出自哪一块」的注记 / 回放，块不当召回通道（T-135 已否决）。
  // 这是**派生索引**：entryId → 块号 / 块主题 / 块日期 / 块大小，由 scripts/block-note-build.mjs
  // 用正文锚点离线建，可整表重建；不复制块原文、不读 trillion 内部库。空表 = 没有注记，不影响检索。
  `CREATE TABLE IF NOT EXISTS ix.block_notes (
    entryId      TEXT PRIMARY KEY,
    blockId      TEXT NOT NULL,
    blockSession TEXT,
    blockTopic   TEXT,
    blockDate    TEXT,
    blockSize    INTEGER,
    updatedAt    INTEGER
  )`,

  // 索引元信息（原 frames.db `meta` 里的 index.* 键 + 水位 indexedThrough）。
  `CREATE TABLE IF NOT EXISTS ix.index_meta (
    key   TEXT PRIMARY KEY,
    value TEXT
  )`,

  `CREATE INDEX IF NOT EXISTS ix.idx_entities_norm ON entities(normalized)`,
  `CREATE INDEX IF NOT EXISTS ix.idx_entities_entry ON entities(entryId)`,
  `CREATE INDEX IF NOT EXISTS ix.idx_terms_term ON terms(term)`,
  `CREATE INDEX IF NOT EXISTS ix.idx_terms_entry ON terms(entry)`,
  `CREATE INDEX IF NOT EXISTS ix.idx_trigrams_entry ON trigrams(entry)`,
  `CREATE INDEX IF NOT EXISTS ix.idx_block_notes_block ON block_notes(blockId)`,
]

const tableCols = (db, name) => {
  try {
    return db.prepare(`PRAGMA table_info(${name})`).all().map((r) => String(r.name ?? ''))
  } catch {
    return []
  }
}

const countRows = (db, name) => {
  try {
    return Number(db.prepare(`SELECT COUNT(*) AS c FROM ${name}`).get()?.c ?? 0)
  } catch {
    return 0
  }
}
/**
 * T-124 增量迁移：entries 补 `msgId`（宿主消息 id）+ 索引。幂等。
 *
 * - 判据只看 `PRAGMA table_info(entries)` 有没有这一列：有就什么都不做（老库迁过一次、新库建表即带）。
 * - 只加列 + 建索引，**不动任何一行数据**：老行留 NULL，不回填、不猜（回溯猜 id 会把存档写脏）。
 * - 索引是 (sessionId, msgId)：去重按「会话内消息 id」查，跨会话同 id 不相撞。
 * - 列名带引号包一层，防将来列名与 SQL 关键字撞车。
 * @returns {{migrated:boolean, reason?:string, ms?:number, rows?:number}}
 */
export function ensureEntryMsgId(db) {
  const cols = tableCols(db, 'entries')
  if (cols.length === 0) return { migrated: false, reason: 'no-entries-table' }
  if (cols.includes('msgId')) {
    // 列在、索引可能缺（手工改过库）：补建索引也是一次幂等动作。
    try {
      db.exec('CREATE INDEX IF NOT EXISTS idx_entries_msgid ON entries(sessionId, msgId)')
    } catch { /* 建索引失败不阻断开库 */ }
    return { migrated: false, reason: 'already-has-msgid' }
  }
  const t0 = Date.now()
  db.exec('ALTER TABLE entries ADD COLUMN msgId TEXT')
  db.exec('CREATE INDEX IF NOT EXISTS idx_entries_msgid ON entries(sessionId, msgId)')
  return { migrated: true, ms: Date.now() - t0, rows: countRows(db, 'entries') }
}

/**
 * T-152 增量迁移：entries / frames 补 `channel` 列 + 会话/渠道索引。幂等。
 *
 * - 判据只看 `PRAGMA table_info`：缺列才 ALTER；老行一律留 NULL（不回填、不自动重采；
 *   重新采集或将来显式回填才补；读侧对空值有兜底）。
 * - indexes 由这里建而不是 DDL：v4 老库在 ALTER 之前还没 channel 列，DDL 里建会直接抛错。
 * - 列名带引号包一层，防将来列名与 SQL 关键字撞车。
 * @returns {{migrated:boolean, ms?:number, added?:string[], reason?:string}}
 */
function ensureChannelCols(db) {
  const added = []
  const t0 = Date.now()
  for (const [table, indexName] of [['entries', 'idx_entries_channel'], ['frames', 'idx_frames_channel']]) {
    const cols = tableCols(db, table)
    if (cols.length === 0) continue
    if (!cols.includes('channel')) {
      db.exec(`ALTER TABLE ${table} ADD COLUMN "channel" TEXT`)
      added.push(table)
    }
    try {
      db.exec(`CREATE INDEX IF NOT EXISTS ${indexName} ON ${table}(sessionId, channel)`)
    } catch { /* 建索引失败不阻断开库（补列成功，查库仍可回退全表） */ }
  }
  if (added.length === 0) return { migrated: false, reason: 'already-has-channel' }
  return { migrated: true, ms: Date.now() - t0, added }
}

/**
 * T-140 增量迁移：query_log 补 `sessionId` / `side` / `topIds` 三列。幂等。
 *
 * - 判据只看 `PRAGMA table_info(query_log)`：缺哪列补哪列，三列都在就什么都不做（新库建表即带）。
 * - 只加列、不动行：老行留 NULL——老记录从没记过会话与 Top K，回填只能靠猜，猜就是把日志写脏。
 * - 三列用途：`sessionId` 哪次会话问的（会话级采集准入要用）；`side` 主人 / 外人；
 *   `topIds` Top K 的条目 id（反例集判"前 K 有没有"用它，也是"漏升"度量的原料）。
 * @returns {{migrated:boolean, reason?:string, ms?:number, added?:string[]}}
 */
export function ensureQueryLogCols(db) {
  const cols = tableCols(db, 'query_log')
  if (cols.length === 0) return { migrated: false, reason: 'no-query-log-table' }
  const want = ['sessionId', 'side', 'topIds']
  const missing = want.filter((c) => !cols.includes(c))
  if (missing.length === 0) return { migrated: false, reason: 'already-has-columns' }
  const t0 = Date.now()
  for (const col of missing) {
    try {
      db.exec(`ALTER TABLE query_log ADD COLUMN ${col} TEXT`)
    } catch { /* 单列失败不阻断开库；写入侧有降级路径 */ }
  }
  return { migrated: true, ms: Date.now() - t0, added: missing }
}

/**
 * T-86 增量迁移：query_log 补 `decision` 列（find 的判定理由 JSON，零原句 / 零正文）。幂等。
 * 只加列、不碰旧行（当时没记过理由，不编造），也不改 note 既有格式。
 * @returns {{migrated:boolean, reason?:string, ms?:number}}
 */
export function ensureQueryLogDecisionCol(db) {
  const cols = tableCols(db, 'query_log')
  if (cols.length === 0) return { migrated: false, reason: 'no-query-log-table' }
  if (cols.includes('decision')) return { migrated: false, reason: 'already-has-decision' }
  const t0 = Date.now()
  try {
    db.exec('ALTER TABLE query_log ADD COLUMN decision TEXT')
  } catch {
    return { migrated: false, reason: 'failed' }
  }
  return { migrated: true, ms: Date.now() - t0 }
}

/**
 * T-172 增量迁移：usage_samples 补 `adopted` 列（弱信号沿用标记）。幂等。
 *
 * - 判据只看 `PRAGMA table_info(usage_samples)`：缺列才 ALTER；老行一律留 NULL（当时没记，回填只能靠猜）。
 * - 只加列、不动行、不建索引：样本量小，报表全表扫即可。
 * - 表还不存在（从没开过记账）直接跳过，建表语句里已带这一列。
 * @returns {{migrated:boolean, reason?:string, ms?:number}}
 */
function ensureUsageCols(db) {
  const cols = tableCols(db, 'usage_samples')
  if (cols.length === 0) return { migrated: false, reason: 'no-usage-table' }
  const t0 = Date.now()
  const added = []
  try {
    // 两个增量列分别判缺：只有 adopted 的半新库也必须补 scope_key。
    if (!cols.includes('adopted')) {
      db.exec('ALTER TABLE usage_samples ADD COLUMN adopted INTEGER')
      added.push('adopted')
    }
    if (!cols.includes('scope_key')) {
      db.exec('ALTER TABLE usage_samples ADD COLUMN scope_key TEXT')
      added.push('scope_key')
    }
  } catch {
    return { migrated: false, reason: 'failed' }
  }
  if (added.length === 0) return { migrated: false, reason: 'already-current' }
  return { migrated: true, added, ms: Date.now() - t0 }
}

/**
 * T-126 增量迁移：建 `block_notes` 映射表 + 块号索引。幂等。阶段 5 起表在索引库（ix）。
 *
 * - 只建空表 / 空索引，**不写任何一行**：映射由离线脚本按正文锚点建，建不出来就空着（注记缺席，检索不受影响）。
 * - 老库没有这张表也能跑：读侧全部 try/catch 兜底，表缺 = 没有注记。
 * @returns {{migrated:boolean, reason?:string}}
 */
function ensureBlockNotes(db) {
  try {
    const has = db.prepare("SELECT name FROM ix.sqlite_master WHERE type='table' AND name='block_notes'").get()
    if (has) {
      // 早一版没有 blockSession（块号在 trillion 里是「每会话 b1/b2」会撞），补列；老行留 NULL 由下次重建覆盖。
      const cols = db.prepare('PRAGMA ix.table_info(block_notes)').all().map((r) => String(r.name ?? ''))
      if (!cols.includes('blockSession')) {
        try { db.exec('ALTER TABLE ix.block_notes ADD COLUMN blockSession TEXT') } catch { /* 失败不阻断开库 */ }
      }
      db.exec('CREATE INDEX IF NOT EXISTS ix.idx_block_notes_block ON block_notes(blockId)')
      return { migrated: false, reason: 'already-has-table' }
    }
    db.exec(`CREATE TABLE IF NOT EXISTS ix.block_notes (
      entryId      TEXT PRIMARY KEY,
      blockId      TEXT NOT NULL,
      blockSession TEXT,
      blockTopic   TEXT,
      blockDate    TEXT,
      blockSize    INTEGER,
      updatedAt    INTEGER
    )`)
    db.exec('CREATE INDEX IF NOT EXISTS ix.idx_block_notes_block ON block_notes(blockId)')
    return { migrated: true }
  } catch {
    return { migrated: false, reason: 'failed' }
  }
}

/**
 * 初始化帧库（main）：开 WAL，执行主库建表语句（原文 / 随行事实 / 墓碑），写 schema 版本。
 * 索引库（index.db，ATTACH 别名 ix）由 initIndexSchema 单独初始化。
 */
export function initSchema(db) {
  db.exec('PRAGMA journal_mode = WAL')
  // WAL 体积封顶：checkpoint 之后旁路文件不再无节制保留（实测一次大采集能涨到 216MB）。
  db.exec('PRAGMA journal_size_limit = 33554432')
  db.exec('PRAGMA foreign_keys = ON')
  // 采集写库与查询读库撞上锁时，最多等 3s 再报 SQLITE_BUSY，避免直接崩断检索。
  db.exec('PRAGMA busy_timeout = 3000')
  for (const stmt of DDL) db.exec(stmt)
  // 存量库补列（幂等）：建表语句里的 msgId 只对新库生效，老库靠这一步加列。
  ensureEntryMsgId(db)
  // T-152：entries / frames 的 channel 只对新库建表生效，老库靠这一步补列（旧行留 NULL）。
  ensureChannelCols(db)
  // 同上：query_log 的 sessionId / side / topIds 只对新库建表生效，老库靠这一步补列。
  ensureQueryLogCols(db)
  // T-86：query_log.decision 只对新库建表生效，老库靠这一步补列（旧行留 NULL）。
  ensureQueryLogDecisionCol(db)
  // T-172：usage_samples 的 adopted 只对新库建表生效，老库靠这一步补列（旧行留 NULL）。
  ensureUsageCols(db)
  db.exec(`PRAGMA user_version = ${SCHEMA_VERSION}`)
}

/**
 * 初始化索引库（index.db）：开 WAL，执行 ix.* 建表语句（terms / trigrams / entities /
 * block_notes / index_meta），补 block_notes 增量列。幂等。
 * 调用前必须先 ATTACH index.db AS ix（openDb 负责）。
 */
export function initIndexSchema(db) {
  try {
    db.exec(`PRAGMA ${IX_SCHEMA}.journal_mode = WAL`)
  } catch {
    /* 索引库个别环境不支持 WAL 时按默认日志模式，不阻断 */
  }
  try {
    db.exec(`PRAGMA ${IX_SCHEMA}.journal_size_limit = 33554432`)
  } catch {
    /* 老版本没有该 pragma 就算了 */
  }
  for (const stmt of INDEX_DDL) db.exec(stmt)
  ensureBlockNotes(db)
}

/** 索引库在连接里的 schema 名（与 index-file.js 的 INDEX_ALIAS 一致）。 */
const IX_SCHEMA = 'ix'
