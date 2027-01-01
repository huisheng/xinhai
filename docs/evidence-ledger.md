# 证据账 · 零原文用量对账（T-43）

> 状态：新能力，默认不启用；只有手动运行 CLI 才会触发。

## 这是什么

证据账是一个**本地、离线、只读输入、显式调用**的零知识用量核对工具。

- 输入：用户指定的离线 manifest（JSON / JSONL），或一份 DSH v4 会话的**离线副本**（`.jsonl` / `.jsonl.zstd` / `.gz`）。
- 输出：一本 append-only 的 JSONL 账本。每条请求只留下「清洗后请求清单的 SHA-256」+ 标量计数、模型名、时间、真实用量 / 估算用量 / 差额 / 来源。
- 用途：在不读取（也不可能从账本还原）对话正文的前提下，核对「这条请求的清单是不是这一份」以及「报告用量与独立估算差多少」。
- 它**不是计费代理**、不连接任何上游模型、不代发请求、不新增定时器、不影响现有运行链路；不读活库、不改活库、不写归档。
- 它也不替代 provider 的账单：差额只是诊断信号，不是应付款。

新增文件：

| 文件 | 作用 |
| --- | --- |
| `lib/governance/evidence-ledger.js` | 纯函数核心：清洗、规范 JSON、SHA-256、估算、对账、账本行、hash 链、校验、append 规划 |
| `lib/governance/evidence-ledger-safety.js` | 线上目录拒绝（canonical realpath）、输入/输出同路径拒绝 |
| `lib/governance/dsh-session-slice.js` | 证据账离线切片器：读 DSH v4 会话离线副本（含 zstd/gzip），清洗后组装请求记录供 `slice` 使用；不参与运行时采集、不写归藏 |
| `scripts/evidence-ledger.mjs` | CLI：`append` / `slice` / `verify` |
| `test/t43-evidence-ledger.test.mjs` | 自动测试（纯函数 + CLI e2e + 拒绝/坏输入/泄露检查） |

零依赖，只用 Node 原生模块（`node:crypto` / `node:fs` / `node:zlib` 等）。

## 隐私保证：账本里永远没有什么

账本**只**包含下列字段（白名单）：

- schema 版本 / 行类型 / 算法标识 / 估算规则参数 / 时间；
- `requestId`（用户给的稳定 id 或 `sessionId:seq`）、`requestHash`、`model`；
- `estimate`（token 估算与码点数）、`requestStats`（消息/文本块/码点/丢弃/脱敏计数）；
- 可选的 `usage`（真实用量标量）、`usageSource`、`reconciliation`（差额）；
- 链式 `prevHash` 与行 `hash`。

账本里**绝对不写入**：

| 类别 | 处理 |
| --- | --- |
| 对话正文 / 用户文本 / 助手可见文本 | 只参与清洗后的清单哈希与码点估算，不落盘、不进错误信息 |
| 系统提示、developer 提示 | 分类即丢弃（`role` 非 user/assistant，或 source/kind/tags 被判为系统类） |
| 思考块（reasoning / thinking） | 只接受 text/input_text/output_text 文本块；其余块丢弃并只计 `droppedParts` |
| 工具调用 / 工具输出 / tool result | 工具块丢弃；占位 tool 消息、tool-jobs 类注入整条丢弃 |
| 日记、撤回墓碑 | `diary` / `isDiary` / `tombstone` / `isTombstone` / `withdrawn` / `retracted` / `recalled` / `deleted` / `deletedAt` 等标记为真的消息或块整条丢弃；tags/labels/flags 含 diary/tombstone/withdraw/... 也丢 |
| 密钥 / token / 凭据 | 在哈希与估算**之前**用启发式规则替换为 `[REDACTED:...]` 占位符，只留下 `requestStats.redactions` 标量计数 |
| 账本之外的原始输入 | 只读打开，从不改写；输入与输出不能是同一路径 |

清洗发生在规范化 / SHA-256 / 估算之前：同一个逻辑请求，不管它的 system prompt、思考块、工具块写成什么样（甚至在这几个敏感位置上放不同内容），得到的 `requestHash` 都相同；只要清洗后的对话文本（或 model / options / tools）变了，hash 就变。

### 密钥脱敏覆盖的常见形状（启发式，不是保证穷尽）

PEM 私钥块、URL 里的 `user:pass@`、`Bearer ...`、JWT、`sk-...`、`ghp_...` / `github_pat_...`、`xox?-...`、`AKIA...`、`AIza...`、32 位以上十六进制串，以及 `token=...` / `api_key: ...` / `password=...` / `密钥：...` / `令牌：...` 等 `名字: 值` 形式。命中处写成 `[REDACTED:key]` / `[REDACTED:secret]` 等。

未命中规则的秘密**也不会以原文出现在账本里**（账本只存 hash）；脱敏只是对可猜测性 / 哈希输入的额外一层防线。不要把秘密放进 `requestId`：它会被检查，疑似凭据直接拒绝（`BAD_REQUEST_ID`）。`model` 做一个受限标量白名单（短、字母数字与 `._:@/+-` 和空格）并同样过脱敏。

**限制**：哈希不是加密。`requestHash` 是确定性指纹（没有随机盐），同一份清洗后清单一再出现会是同一个 hash，因而可被关联；低熵、可猜的对话文本可被字典枚举核对。不要把账本当作「已加密的对话存档」。

## 输入契约：manifest

`append` 接受：整段 JSON（单条请求对象 / 请求数组 / `{ "requests": [...] }`、`{ "records": [...] }`、`{ "entries": [...] }`）或 JSONL（每行一条请求对象，空行跳过）。

单条请求示例：

```json
{
  "requestId": "req-20261227-0001",
  "model": "deepseek-chat",
  "time": "2026-12-27T00:00:00Z",
  "messages": [
    { "role": "system", "content": "这里是系统提示，会被丢弃" },
    { "role": "user", "content": "问一句；sk-abcdefghijklmnop 会被脱敏" },
    { "role": "assistant", "content": [
      { "type": "reasoning", "text": "思考块，会被丢弃" },
      { "type": "text", "text": "上一轮回答" }
    ] }
  ],
  "response": "这一轮的回答文本（只用于 output 估算，不进 requestHash）",
  "options": { "temperature": 0.2, "maxTokens": 512 },
  "tools": ["run_code", { "name": "read" }],
  "usage": { "inputTokens": 1234, "outputTokens": 56, "totalTokens": 1290 },
  "usageSource": "reported"
}
```

字段说明：

- `requestId`（必填）：非空白、1–200 字符、不能含空白/控制字符；不能像凭据。同一 id 在账本里只能出现一次。
- `messages`（必填）：数组（上限 5000 条）。只保留 `role` 为 `user` / `assistant`（大小写不敏感）且通过分类检查的文本消息。`content` 可以是字符串，也可以是块数组或单个块对象；只有 type 为 `text` / `input_text` / `output_text`（或无 type 的 `{text}`）的块参与；其它块（reasoning / thinking / tool-call / image…）丢弃。`content` 可退而用 `text`。
- 消息若带「敏感标记」：`diary` / `isDiary` / `tombstone` / `isTombstone` / `withdrawn` / `withdrawnAt` / `retracted` / `recalled` / `deleted` / `deletedAt`（非 null / 非 false 即为真），整条丢弃；`tags` / `labels` / `flags` 含 diary、tombstone、withdraw、recall、retract、deleted、system、developer、thinking、reasoning、tool 之类词也丢。
- 分类字段 `kind` / `channel` / `category` / `type` / `source`：只允许对话类值（user、assistant、model、human、ai、chat、dialogue、dialog、message、conversation、prompt、completion、input、output、text，或含 message/chat/dialog 的非敏感词）。`source: "tool-result"`、`kind: "system-prompt"`、tags `["diary"]` 之类会被丢。
- `model`：可选，短标量（≤120，`\p{L}\p{N}._:@/+\- ` 和空格），会过脱敏；不合法报 `BAD_MODEL`。
- `time`：可选，ISO 字符串或 epoch 毫秒；规范化成 UTC ISO 写入 `requestTime`；不合法报 `BAD_TIME`。
- `options`：可选；只白名单 `temperature`、`topP`、`topK`、`maxTokens`、`maxOutputTokens`、`presencePenalty`、`frequencyPenalty`、`seed`、`stop`、`stopSequences`、`reasoningEffort`。字符串值也会脱敏，长字符串截断到 500；进入 requestHash。
- `tools`：可选；只取工具名（字符串、`{name}` 或 `{function:{name}}`），进入 requestHash；定义/描述等其余内容不会进入。
- `response`：可选；助手可见文本或消息对象（只取 text 块，同样清洗/脱敏）。**不进 requestHash**，只用于 output 估算；没有 response 时 `estimate.outputTokens/totalTokens = null`。
- 其它未知顶层字段：忽略，不落账本。

### usage（真实用量）与 usageSource

`usage` 的白名单字段（非负安全整数，数字字符串也接受）：`inputTokens`、`outputTokens`、`totalTokens`、`cacheReadTokens`、`cacheWriteTokens`、`reasoningTokens`。`inputTokens`、`outputTokens` 必填；`totalTokens` 缺省时按 `inputTokens + outputTokens`。

`usageSource`：

- `reported`：必须带 `usage`，否则 `MISSING_USAGE`。账本写 `usageSource="reported"` 并保存 `usage` 与 `reconciliation`。
- 省略：有 `usage` 对象 → 按 reported；没有 → 按 estimated。
- `estimated` / `unavailable`：一律按**估算**记账（manifest 里的 `usage` 被忽略），账本写 `usageSource="estimated"`，不写 `usage` / `reconciliation`。

## 规范化与 requestHash

进入 hash 的「清洗后请求清单」是：

```json
{ "v": 1, "model": "...", "messages": [ {"role":"user","text":"..."}, ... ], "options": {...}, "tools": ["..."] }
```

可选字段（options/tools）为空时不出现在清单里。序列化用 `stable-json-v1`：对象键按 UTF-16 code unit 升序递归排序、数组保序、紧凑（无空白）、非有限数 / undefined / 循环引用拒绝。`requestHash = sha256(stableStringify(manifest))`（UTF-8 十六进制小写）。

`requestId`、`time`、`usage`、`response`、`requestStats` 都**不在**清单里，所以改它们不改变 requestHash。清洗后的 messages 文本、model、options、tools 变化会改变 hash。

注意：DSH `slice` 的清单只包含「真实 user 对话 + 助手可见文本历史 + 当时 model」，**不是** provider 实际请求体的原字节哈希——system prompt、tools 定义、思考、工具输出都被有意排除。它是「同一份净化后对话快照」的指纹，用来做稳定核对，不是重放请求的凭据。

## 估算与对账

估算器 `codepoint-heuristic/v1`（写在每个账本 header 的 `estimator` 里）：

- `inputCodePoints` = 清洗后 messages 每条 text 的 Unicode 码点数（`Array.from(text).length`，不是 JS 的 UTF-16 length）之和；
- `inputTokens = ceil(inputCodePoints / 4) + messages.length * 4 + 3`；
- 有 response 文本时：`outputCodePoints` 同理，`outputTokens = ceil(outputCodePoints / 4) + 3`；`totalTokens = inputTokens + outputTokens`；
- 没有 response：`outputCodePoints = outputTokens = totalTokens = null`。

这是**字符 / 码点启发式，不是 tokenizer**，不保证任何 provider 的真实 token 数；中文、代码、图片、缓存等都可能有很大偏差。`estimate` 只描述被清洗后留下的对话文本，不含 system prompt / 工具定义 / 工具结果 / 思考 / 缓存。

有 reported 时写 `reconciliation`：

```json
{ "basis": "reported-minus-estimated",
  "inputDelta": "usage.inputTokens − estimate.inputTokens",
  "outputDelta": "usage.outputTokens − estimate.outputTokens",
  "totalDelta": "usage.totalTokens − estimate.totalTokens" }
```

（上面是字段名说明，不是合法 JSON 字面值。）`inputDelta` 在有 usage 时总有；没有 response 时 `outputDelta` / `totalDelta` 为 `null`（分母不存在，不硬造 0）。差额正负都保留，不是扣费。DSH `slice` 原样保留 DSH 的 `usage`（含 `cacheReadTokens` 等），例如 DSH 的 `inputTokens` 与 `cacheReadTokens` 分列时，这里的 inputDelta 只是「reported.inputTokens − 估算的清洗对话 inputTokens」，不是账单差额。

## 账本格式（append-only JSONL，UTF-8 LF）

第 1 行 header：

```json
{"v":1,"type":"header","format":"dsh-evidence-ledger","createdAt":"2026-12-27T01:02:03.000Z","hashAlgorithm":"sha256","canonicalization":"stable-json-v1","estimator":{"id":"codepoint-heuristic/v1","codePointsPerToken":4,"perMessageOverhead":4,"perRequestOverhead":3,"perResponseOverhead":3,"note":"character/codepoint heuristic only; not a tokenizer"},"prevHash":"0000…0000","hash":"…"}
```

之后每行一条 usage 行（示例字段）：

```json
{"v":1,"type":"usage","seq":1,"recordedAt":"...","requestId":"smoke-1","requestHash":"<64 hex>","model":"deepseek-chat","usageSource":"reported","usage":{"inputTokens":100,"outputTokens":50,"totalTokens":150},"estimate":{"method":"codepoint-heuristic/v1","inputTokens":19,"outputTokens":4,"totalTokens":23,"inputCodePoints":30,"outputCodePoints":4},"reconciliation":{"basis":"reported-minus-estimated","inputDelta":81,"outputDelta":46,"totalDelta":127},"requestStats":{"messages":2,"textParts":3,"codePoints":30,"responseCodePoints":4,"droppedMessages":1,"droppedParts":1,"redactions":1},"requestTime":"2026-12-27T00:00:00.000Z","prevHash":"<header or previous row hash>","hash":"<64 hex>"}
```

可选字段：`requestTime`（有 time 时）、`usage` 与 `reconciliation`（仅 reported）。`hash = sha256(stableStringify(去掉 hash 字段的整行))`；`prevHash` 指向上一行的 hash（第 1 条 usage 行指向 header.hash；header 的 prevHash 是 64 个 `0`）。`seq` 从 1 连续递增。

`verify` 会拒绝：空、空行、坏 JSON、非对象、缺/重 header、版本/格式/算法/规范化不符、genesis 不符、hash 不匹配、未知行类型、seq 不连续、prevHash 断链、requestId 重复、`requestHash` 不合法，以及**白名单外的行字段**（`unexpected-field`：读者侧拒绝把未知载荷塞进来的账本行）。

### 幂等 / append-only

- 同一个 `requestId`（且 `requestHash` 相同）再次 append：跳过，不写新行，不改文件（字节不变）。
- 同一个 `requestId` 但 `requestHash` 不同：`REQUEST_ID_CONFLICT`，退出 1，账本不写。
- 已有输出文件必须先通过整本 verify 才能追加；新账本先写 header。
- 新账本用 `wx` 独占创建（模式 0600，Windows 上尽力而为），写后 fsync；追加用 `a` 打开后 fsync，绝不 truncate / 覆盖。旧行逐字节保留。若旧文件没有结尾 LF，会补一个 LF 再追加。
- 全部记录都是重复时不会有任何写操作（输出文件 mtime 也不变）。
- 注意：这不是 WORM 或签名账本；有文件写权限的人可以截断 / 重写整本。存在外部留存的 `lastHash` 时才能对比发现整本被重算替换。

## CLI

```text
node scripts/evidence-ledger.mjs append --in <manifest.json|jsonl> --out <ledger.jsonl> [选项]
node scripts/evidence-ledger.mjs slice  --in <session.v4.jsonl[.zstd]> --out <ledger.jsonl> [选项]
node scripts/evidence-ledger.mjs verify --ledger <ledger.jsonl> [--json]
```

选项：`-i/--in`、`-o/--out`、`--ledger`（verify 的账本，也接受 `--in`）、`--now <ISO>`、`--limit <n>`、`--skip <n>`（只 slice）、`--dry-run`、`--json`、`--live-root <dir>`（可重复）、`-h/--help`。`export` 是 `append` 的别名；省略命令、只给 `--in/--out` 时按 append。

### 常用示例（PowerShell）

```powershell
# 1) 纯离线 manifest → 新账本（记录时间可固定，便于复现）
node scripts/evidence-ledger.mjs append --in .\requests.jsonl --out .\evidence-ledger.jsonl --now 2026-12-27T00:00:00Z

# 2) 先演练，不创建任何文件或目录
node scripts/evidence-ledger.mjs append --in .\requests.jsonl --out .\out\ledger.jsonl --dry-run --json

# 3) 把 DSH 会话副本切片（不要把 --in 直接指向线上 ~/.dsh/sessions！）
New-Item -ItemType Directory -Force .\offline | Out-Null
Copy-Item "$env:USERPROFILE\.dsh\sessions\<房间>\<会话>\session.v4.jsonl.zstd" .\offline\session.v4.jsonl.zstd
node scripts/evidence-ledger.mjs slice --in .\offline\session.v4.jsonl.zstd --out .\ledger.jsonl --limit 50 --json

# 4) 校验
node scripts/evidence-ledger.mjs verify --ledger .\ledger.jsonl --json
```

退出码：`0` 成功（含重复请求的幂等跳过）；`1` 输入 / 账本 / 用法错误；`2` 路径拒绝（`REFUSE_LIVE_PATH` 或 `REFUSE_SAME_PATH`；**不创建、不写**）。

`--json` 在成功时向 stdout 输出一行汇总（含 added / duplicates / entryCount / written 等），失败时 stdout 输出 `{"ok":false,"code":...}`，stderr 始终有一行 `evidence-ledger: <CODE> ...`。错误信息只含 CODE、PATH、行号 / 计数，不回显输入内容；内部意外只报错误类型而不报原文。

### DSH `slice` 的输入选择

- 只接受 DSH v4 会话导出：首行 `{"type":"session","version":4,"id":"..."}`；自动识别 zstd / gzip / 纯 JSONL（也可传 `.zstd` 文件）。不是 v4、缺 session 头、坏 JSON 行会报 `DSH_SESSION_INVALID` 等，不会回显内容。
- 只有 `user/message` 且 `data.source.kind === 'user'` 才进入对话历史；`runtime-context`、`skill-catalog`、`time-context`、`tool-jobs`、`agent-message`、`schedule`、`fish-wake` 等注入消息全部忽略（只计 `injectedUserMessages`）。
- `assistant/message` 是每条记录；`requestId = <sessionId>:<event.seq>`。`messages` 是**该助手回复之前**的历史快照（只含已清洗的用户文本 + 之前助手文本）；`response` 是该次回复的 text 块。`data.message.content` 里的 reasoning / tool-call 等被丢弃（只计 stats）。
- `model` 来自最近的 `request/context`（或 `model/selection`）的 `data.model`；`time` 是事件 `time`（epoch ms）；`usage` 是 `data.usage` 按白名单保留（带 `reported`）；没有 usage 时 estimate。
- 被丢弃的会是 `system/message`（system prompt）、工具结果、思考、工具参数、注入上下文等——它们既不进 manifest，也不进 hash，也不进账本。
- `--skip` 先跳过前 n 条 assistant 记录，再 `--limit` 截取；`stats` 里能看到 user/injected/assistant 条数、丢弃块数、脱敏数。
- DSH slice 会在生成记录前就先做一次清洗（文本已脱敏、块已丢），因此行的 `requestStats.redactions` 通常是 0，脱敏/丢弃计数在 slice 汇总 stats 里。

## REFUSE_LIVE_PATH：线上目录硬拒绝

对**输入和输出**两条路径都在任何读写之前做检查：

1. 词法规范化（`path.resolve`）后与每个线上根比较（Windows 大小写不敏感）；
2. 对最近存在祖先做 `realpath`（解析符号链接 / junction），再比较。

任一路径落在线上运行目录 → 抛 `EvidencePathError`（`code=REFUSE_LIVE_PATH`），CLI 退出 **2**，stderr 含 `evidence-ledger: REFUSE_LIVE_PATH role=input|output path=...`，**不 mkdir、不创建账本、不写任何字节**。输入等于输出 → `REFUSE_SAME_PATH` 同样退出 2。

线上根（只读元数据综合，不打开数据库、不扫描）包括：

- `DSH_FISH_HOME` 或 `~/.dsh-fish`，以及其下 `xinhai`（默认 `frames.db` / `index.db` 所在）；
- `DSH_HOME` 或 `~/.dsh`（覆盖 sessions / state / plugins / credentials），以及其下 `state/dsh-fish-xinhai`、`sessions`；
- `DSH_PROFILE_DIR`（若设置）；
- fish `config.json` 里的绝对 `fishRoot` / `dshHome` / `dataDir` / `indexPath`（及其目录）、`instance.json` 的 `dataDir`；
- `~/.dsh-fish-homes.json` 登记的多 home roots（`lastRoot` / `homes`）；
- 环境变量 `EVIDENCE_LEDGER_LIVE_ROOTS`（`path.delimiter` 分隔）；
- CLI `--live-root <dir>`（可重复）。

所以**不要**把 `--in` 指向 `~/.dsh/sessions/...` 或把 `--out` 指向 `~/.dsh-fish/...`：会被直接拒绝。正确做法是先把会话导出 / 副本复制到普通离线目录（例如 `%TEMP%` 或你的工作稿目录），再喂给 `slice`；账本也写在普通目录。被拒绝时不会留下任何新文件 / 新目录。

注意：`DSH_HOME` 整棵树都算线上根。如果源码 / 开发仓位于 `~/.dsh` 下（本项目常见布局），在仓内直接 `--out ./ledger.jsonl` 也会被拒；请把 manifest、会话副本与账本放在 `%TEMP%` 或普通工作稿目录再调用。

## 限制与未承诺的事

- 不连接上游、不做网络请求、不是计费、代发、鉴权或配额系统；没有自动调度；没有新的后台定时器。
- 不读/不改活库、归档、配置；只读用户在命令行指定的离线输入与线上目录判定所需的元数据。
- 「只读」指不修改输入；输出必须另给路径且不能是同一文件（路径相同、符号链接 / junction、硬链接同一 inode 都会按 `REFUSE_SAME_PATH` 拒绝）。
- 估算不是 tokenizer；估算/差额只是粗略信号。`null` 表示没有可估算的对象（无 response），不是 0。
- 脱敏是启发式，不保证覆盖所有凭据格式；但未命中的文本仍不会明文入账（只留 hash），不要依赖它来安全分享可被字典猜测的对话。
- 哈希链防的是偶发改动 / 局部篡改（没有外部锚点时，能重写全链的人也能造出新链）；不是签名或不可抵赖证明。`createdAt` / `recordedAt` / `--now` 都是记录方写的，不是可信时间戳。
- `requestHash` 没有随机盐：相同净化清单可关联，低熵文本可被确认；不要用账本去 hash 未知秘密候选。
- 账本文本没有加密；路径、模型名、requestId 可见。
- DSH slice 仅支持 v4 会话；它是「净化后可见对话快照」的指纹，不重建 provider 原始请求；没有 assistant/message 的失败请求不会出现在账本（没有记录对象）；图片等非文本内容不入清单；model 可能为 null；同一会话重复 slice 是幂等的，但会话变化后若旧 requestId 的哈希变了会按冲突拒绝（提示旧账不是同一快照）。
- `append` 的 manifest 由用户提供；本工具不校验其 usage 是否真实来自 provider，只做字段白名单与类型检查。
- 写盘是单进程顺序 fsync 的普通文件操作，不是事务性 WAL；崩溃可能留下半行，verify 会判为坏账（这是有意的可检测失败）。并发两个进程同时 append 同一账本未做文件锁，需调用方自行串行。

## 自动测试

```powershell
node --test test/t43-evidence-ledger.test.mjs
node --test
```

测试只使用临时目录（`mkdtempSync`），不创建真实活库账本；拒绝用例用临时目录 + `DSH_HOME` / `DSH_FISH_HOME` / `--live-root` 模拟线上环境并断言 exit 2 且零写入。
