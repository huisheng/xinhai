# 命令行脚本

> 心海本机维护用的命令行入口。

## 脚本清单

> **实验脚本位置**：只读基准、探针与一次性验收脚本不在运行主线，也不在插件发布包内。当前保留的脚本和入口如下。

### 离线导入脚本（方案 A，主人本机维护用）

- 不进宿主工具面、不挂自动钩子；命令行直调，用于重建帧库后补录历史流水、或大批存量一次性灌入。复用采集链路的冷存隔离、离线解析、批次写隔离与幂等去重；默认只补缺采会话，重跑不重复入库；**不自动删旧条目**。
- 用法（源码根目录下）：

```bash
node scripts/import-all.mjs [选项]
```

| 选项 | 说明 |
| --- | --- |
| `--fish-root <dir>` | 心海根目录（默认 `~/.dsh-fish`） |
| `--dsh-home <dir>` | 本体流水目录（默认 `~/.dsh`） |
| `--data-dir <dir>` | 帧库 / 冷存目录（默认 `<fish-root>/xinhai`） |
| `--batch-size <n>` | 每批份数 1~50（默认 10） |
| `--session <id>` | 只补指定会话 |
| `--scope <dir>` | 追加采集范围前缀（可重复；缺省读本机 settings.json 的 `collect.scope`，文件不存在才退回默认 `~/.dsh-fish/home`；文件存在但读不了 / 坏 JSON / 不是对象时停止采集，不写库） |
| `--refresh` | 强制重扫已归档会话（默认跳过） |
| `--features on\|off` | 入库管线档位：缺省走 `DEFAULTS.features`（31 键 26 开 / 5 关）；`on` 走 `ALL_FEATURES_ON`（27 开 / 4 项仍关，非字面全开）；`off` 走 `FEATURES_ALL_OFF`（全关） |

- 单份会话失败不中断整轮，错误列在输出末尾；枚举 / 开库失败退出码 1。离线脚本不走宿主 `features` 配置，管线档位由 `--features` 显式指定。
- **写路径对坏 `settings.json` 收紧（fail-closed）**：`import-all.mjs`（含 `admin.mjs collect` 转发）与 `rebuild-from-cold.mjs` 在配置文件存在但读不了、JSON 损坏或不是对象时直接报错退出（退出码 1），不打开 / 不写入目标库，避免静默丢掉 `collect.scope` / `collect.ownerSpeaker`；文件不存在按出厂默认。只读命令（如 `admin.mjs diag`）保留告警并按出厂默认展示。
- **采集对象收口**：`import-all.mjs` 与自动采集在枚举会话时先解首帧读会话头；无论 `collect.scope` 怎么配，都排除子代理 / 侧会 / 回卷会话（`origin` 为 `subagent`、`side`、`rewind`，或 `delegationDepth > 0`，或存在 `parentSession`），并在 `collect_skips` 记 `reason: 'subagent'`。`collect.scope` 只前缀匹配会话 `cwd`，把范围收窄到房间目录即只收该房间顶层会话。

### 存量昵称补号回填脚本（主人本机维护用）

- 不进宿主工具面、不挂自动钩子；命令行直调，只负责把老库里没挂上号、但剥出了昵称的条目按桥历史对照表显式回填。新采集链路不再自动反查或写号，本脚本须主人手动预览后 `--apply`。
- 口径：一个昵称唯一对应一个号才补；一对多歧义 / 查表无记录留空不猜；已有号不覆盖；主人（owner）条目不反查；只改 `userId` 列，不动身份档、正文、倒排与实体。
- 用法（源码根目录下）：

```bash
node scripts/backfill-nickname-ids.mjs [选项]
```

| 选项 | 说明 |
| --- | --- |
| `--fish-root <dir>` | 心海根目录（默认 `~/.dsh-fish`） |
| `--dsh-home <dir>` | 本体流水目录（默认 `~/.dsh`） |
| `--data-dir <dir>` | 帧库 / 冷存目录（默认 `<fish-root>/xinhai`） |
| `--session <id>` | 只回填指定会话 |
| `--apply` | 真正写库；缺省只干跑出报告，不改库 |

- 干跑报告分三类：可唯一补号、多号歧义（列出候选号）、查表无记录；`--apply` 在事务内幂等更新，只补 `userId` 为空的条目。

### 召回率基准（Recall@K，标定用尺子）

- 阈值 / 降权系数 / 泛词表标定前，先有一把尺子：查询 + 期望条目逐条标注，看期望条目进没进前 K。**独立命令行跑**，不依赖 FRSH 宿主运行时，只读帧库、不写库、不改本体。
- 正例放外部 cases 文件：复制 `scripts/bench-cases.template.json`（50 条分类骨架：口语改写 / 术语混排 / 短查询 / 情绪措辞 / 边界条文 + 5 条负例）为 `scripts/bench-cases.json`，逐条填 `query`（怎么问）、`match`（期望命中条目：`{ sessionId }` 或 `{ textIncludes: '独特正文片段' }`）、`note`（可选）；字段最简样例见 `scripts/bench-cases.example.json`。也可用 `--cases <file>` 指定别处的文件。
- 初稿可让离线脚本拉：`node scripts/bench-draft.mjs [--limit 50] [--role inbound|outbound]`，只读帧库生成 `scripts/bench-cases.draft.json`（本机草稿，不入库），逐条认完再转成 `bench-cases.json`。

**标注分工（尺子不能让被检索侧自己判）**：脚本只拉已归档条目出骨架（会话 id / 正文预览 / 片段候选）；`query` 由主人拟，或让鱼按条目改成口语 / 近义问句；`match`（这条该不该被搜到）是标准答案，必须主人认，脚本和鱼都不替你定；负例由主人另定（冷词先查 terms 双字词 df=0）。脚本不拟 query、不定 match、不生成负例。

```bash
node scripts/recall-benchmark.mjs [--cases <file.json>] [--report] [--features on|off] [--fish-root <dir>] [--data-dir <dir>]
```

- **填写约束（影响尺子准不准）**：`query` 写成自然问句或近义改写，**不要把条目原文整句照抄**——照抄自召回会虚高；`textIncludes` 取条目独有片段，别用多条都含的泛词；短应答 / 表情 / 纯标点跳过。
- 输出两档：不带 `--report` 在本机打印逐条明细（含查询句，仅供本人回看）；带 `--report` 只出脱敏 JSON 报文——序号 / 位次 / 命中 + Recall@1/@3/@5 + 位次分布，剥查询句、备注、正文片段、会话 id 与路径，报文头部附 privacy 说明。
- 框架逻辑见 `lib/hub/benchmark.js`（`normalizeCases` / `runBenchmark` / `summarize` / `buildReport`），夹具自检见 `test/recall-benchmark.test.mjs`。
- **库口径（换库重跑先看这个）**：报文 `env.entries` = committed 批 + 非墓碑 + 正文非空，与 `report.indexHealth` 的 `entriesLive` 同一条 SQL（`benchmark.js` 的 `liveEntryCount` / `libraryProfile` 共用一份），另附 `entriesTotal` / `tombstones` 只作对照、不参与比率；分类别键一律 `catN`，类别明文只留在本机明细文件里。
- **口径局限**：正例来自自己的库，属于自库自证，词面召回偏乐观；换说法 / 真实口语相关性测不到，严格 Recall 仍需真人 query 正例对照。

### 证据账离线工具（T-43，不自动运行）

- 独立离线工具，**不挂采集 / 检索 / 定时器，不调用模型、不联网、不改活库**。入口 `node scripts/evidence-ledger.mjs`：
  - `append --in <manifest.json|jsonl> --out <ledger.jsonl> [--now ISO] [--dry-run --json]`：清洗后请求清单的 SHA-256 指纹 + 白名单用量 / 粗估 token（按码点，**不是 tokenizer、不是账单**）；同一 `requestId` 同 hash 幂等，异 hash 拒绝追加。API / 系统提示、推理块、工具调用 / 输出、日记、墓碑 / 撤回条目不进哈希；疑似密钥先替换占位再计入。
  - `slice --in <session.v4.jsonl[.zstd|.gz]> --out <ledger.jsonl> [--limit N]`：把 DSH v4 离线副本的可见 user / assistant 文本历史做成净化快照后入账；是快照指纹，不是 provider 原始请求体。`verify --ledger <ledger.jsonl> [--json]` 重算哈希链，发现坏链、篡改或未知字段。
- **安全**：输入与账本都不能落在活库 / 运行目录（`~/.dsh` 整棵、`~/.dsh-fish` 等，按真实路径含 junction / 符号链接 / 硬链接判定；命中退出码 2 且零写）。账本 UTF-8 LF append-only JSONL，0600，不落原句、正文或密钥；报错不回显原文。
- **限制**：哈希无随机盐，不是加密、可被字典对照；启发式脱敏不保证穷尽；估算不是实际用量，`--now` 可人工指定；并发 append 未做跨进程锁，需调用方串行。完整字段、选项与示例见 [evidence-ledger.md](evidence-ledger.md)。

### 记忆库体检（只读，不自动运行）

`node scripts/memory-health.mjs [--db <frames.db> | --data-dir <xinhai目录>] [--json]`

默认读 `~/.dsh-fish/xinhai/frames.db`（设 `DSH_FISH_HOME` 时读 `<DSH_FISH_HOME>/xinhai/frames.db`；`--db` / `--data-dir` 显式优先）。此脚本：单个只读事务固定快照，不写库、不输出正文或条目 id；成功退出 0，参数 / 打开 / 查询失败退出 1。报告全表 / alive / 墓碑、正文空与非空、`textNorm` 空与非空、`meta.entry_count` 对账；不可检索原因按「墓碑 → `textNorm` 空 → 缺帧 → 未提交批次 → 可入候选池」互斥归类，空正文按 `sourceKind` / `identity` / `role` / 思考 / 工具引用 / 注入分类，并核对身份缺失、帧与会话关联、空 / 混用 `scene`、`private` 房间里的 `groupEnvelope` 例外、正文非空完全重复（`textHash` / `textNorm`，另列 alive 子集与含空正文参照）。**近重复明确标为未测（`status:"not_tested"`）**：没有低风险精确口径，不估算分数。旧库缺表缺列标未测并警告，不编造 0。

- **路径口径**：体检 / 候选 / 去重账本 / 备份 / 原始留档 / 基准 / 迁移 / 清除（`erase-entry.mjs`）/ 恢复演练（`drill-restore.mjs`）/ 异地副本（`offsite-upload.mjs`）等本机脚本统一认 `DSH_FISH_HOME`（数据根 `<DSH_FISH_HOME>/xinhai`）与 `DSH_HOME`（本体状态目录）；命令行显式 `--fish-root` / `--data-dir` / `--db` 优先，环境变量未设或全空白时回落到 `~/.dsh-fish` / `~/.dsh`。`block-note-build.mjs` 的 `--db` / `XINHAI_DB` 优先于环境变量口径；`recall-benchmark.mjs` 的 settings 也跟随 `DSH_HOME`。环境变量值首尾空白按 trim 后使用（与面板状态目录同口径）。本机 `settings.json` 的统一纯读口在 `lib/store/settings-read.js`：读失败 / 坏 JSON / 非对象按调用方显式选择严格（写路径、配置迁移等 fail-closed）或宽松（只读诊断等告警回退）；成功读取时与面板 `FileStore` 一样剥除三个已退役功能键，文件不存在按空覆盖层 / 出厂默认处理。

### 重复治理只读候选清单（阶段 A，不自动运行）

`node scripts/memory-candidates.mjs [--db <frames.db> | --data-dir <xinhai目录>] [--by textHash|textNorm] [--include-tombstones] [--show D0001] [--json]`

这是重复治理（T-07 下只读摸底）的候选阶段，**只出完全重复候选，不是清理器**。默认 `--by textHash`（原始正文完全相同），可切 `--by textNorm`（归一正文相同，展开原话可能写法不同）；只算正文非空的重复，默认只列 alive、不含墓碑（`--include-tombstones` 才显式纳入）。汇总只有候选编号 `D0001…`、每组条数、组大小分布和倾向，**不含原话、会话号、条目 id、内部哈希**。编号按组大优先、同大小按内部键排，只在当次只读快照内有效；库变了会重排。

只有主人在本机明确加 `--show D0001` 选中某组，标准输出才显示该组原话、会话/时间、理由与建议处置：同一会话的重复倾向「不改」（原话保留；`list/find` 的自动同文折叠取决于 `clusterEnabled` 且只折同来源 `owner` / `model`，`heard` 等不自动并，`quote` 不走折叠）；跨会话的倾向「待议」（不删不并、不自动折叠，先量是否挤占真实结果）。`--json` 同样默认不含正文，只有带 `--show` 才返回该组明细。建议只是给人看的，不是决定，**本脚本没有确认、执行、撤回入口**（阶段 C 的单独确认入口见下一节，仍须你手动点名计划）；脚本用只读连接 + `query_only` + 单一只读事务，不改库、不改 schema、不写操作账、不把正文写进仓库或归档（SQLite 在 WAL 模式下可能用到瞬时的 `-shm`/`-wal` 伴随文件）。近重复、矛盾、可能过时和没有稳定处置办法的体检异常不入候选；正常形态只留在 `memory-health` 汇总。

### 经确认的重复治理：预演、确认、撤回（阶段 C，仅本机主人手动运行）

`node scripts/duplicate-action.mjs preview --candidate D0001 [--by textHash|textNorm] [--db <frames.db> | --data-dir <目录>] [--ledger <账本>] [--json]`
`node scripts/duplicate-action.mjs confirm --plan P-… [--db <frames.db> | --data-dir <目录>] [--ledger <账本>] [--json]`
`node scripts/duplicate-action.mjs revoke --action A-… --reason "原因" [--db <frames.db> | --data-dir <目录>] [--ledger <账本>] [--json]`
`node scripts/duplicate-action.mjs list [--db <frames.db> | --data-dir <目录>] [--ledger <账本>] [--json]`

阶段 A 只读候选之后，主人在本机点名某一组先预演；**预演只展示原话、计划要折的精确条目并写待确认记录，尚未生效（预览逐条显示说话人 / 角色 / 身份 / 来源，差异时明示「同文不等于同一人」）**。确认必须再明确给出计划编号：系统会重新核对库路径、口径、完整成员集合和会话数仍一致，且无重叠的生效动作；过期计划直接拒绝。重复确认幂等且会按当次运行期核验重报 `effective`，成员后变则不误报仍生效。没有自动确认，也没有删除原文的动作。日常使用不要传 `--ledger`：`--db` / `--data-dir` 四个子命令都接受，缺省账本统一取解析后库文件所在目录的 `duplicate-actions.json`（不必为 confirm / revoke / list 再带 `--ledger`），只有当库是默认数据根时运行时才加载这本账本；账本保存精确条目 ID（可能含会话编号前缀）、所核对的本地库路径与确认/撤回事件，**不保存正文、归一正文或哈希**。每次实际改写先备份旧账，临时文件写完 `fsync` 后原子改名并回读；只清理确认写入进程已不在的遗留锁，活进程持锁再久也不抢；账本坏了会拒绝操作，查询侧 fail-closed 不折。

只有 `list / find` 接已确认折叠，且只接受跨会话、alive、会话信息完整的完全重复候选（同会话自动折叠另走上一节的保守口径，不走这里；近重复、矛盾、过时都不处理）。每次查询只对**本次实际可见且参与**的同组成员折成最先出现的一条，行尾显示 `已确认折叠同文·共N条`，`find` 命中可带 `approvedFoldId / approvedFoldSize` 且保留项 `clusterSize` 同步。分页、`hits / total`、头尾分和诊断随生效结果对齐；`quote / read / state` 及原始库不动。撤回后下一次查询即恢复。规则钉住确认当时的条目，不自动纳新同文；成员被墓碑、指纹变了、缺失或不足两个会话时该规则自动不折。只提供本机主人 CLI，不是模型工具或网页入口；不跨机器、不加密、不代管原库。操作说明与限制见 [duplicate-actions.md](duplicate-actions.md)。

### 备用库运维脚本（备份 / 异地 / 演练）

帧库本体只在本机一处，所以备份分三层：**本地快照**（最近一天到一周）、**网盘加密包**（带外，本机没了也能救）、**代码仓**（只管代码，不含数据）。全部只读现役库或只写自己的目录，不改库内容。

网盘那一层是**两个包分开走**：`xinhai-frames-<时间>.7z`（整库快照，含 `frames.db` + `index.db` + `seam-texts.db`，远端留 4 份）与 `xinhai-thinking-<时间>.7z`（思考块，即 `cold/` 下的会话副本与 reasoning 原文，远端留 2 份）。分开放是因为体积和更新节奏差一个量级——混在一个包里，每次补几轮对话都要重传几十 MB 冷存。拿到帧库包能恢复检索、正文与手写本库（`index.db` 可重建，`seam-texts.db` 不能重建，所以随包）；思考原文要另拿思考块包。

| 脚本 | 做什么 | 关键参数 / 出口 |
| --- | --- | --- |
| `backup-db.mjs` | 对 `frames.db`、`index.db`、`seam-texts.db` 各做一份整库快照到 `backup/frames.db-<时间>-<标签>/`（`index.db` / `seam-texts.db` 存在才带；索引快照失败只告警，因为可重建），产出后自检；`seam-texts.db` 快照失败或 `quick_check` 不过则删整份快照并 exit 1 | `--keep <n>`（默认 2）、`--label <text>`（默认 manual）、`--keep-scope label\|all`（默认 label＝只数同类标签，`pre-weekly` 不会混进 weekly 池）；**自检不过就删掉这份并 exit 1，也不参与旧快照清理** |
| `audit-archive.mjs` | 逐会话比「宿主轮次 ↔ 库内帧」，列出库末帧之后还没采的会话与差几轮 | `--json` 出机器可读汇总、`--no-write` 不写 `meta`、`--no-scan` 不快扫逐份解压 |
| `weekly-maintenance.mjs` | 一条命令跑完周巡检四步：备份 → 对账 → 完整性 → 异地副本（帧库包 + 思考块包）；完整性同时检查 `index.db` 的 `quick_check` 与悬空词项（坏算失败、缺只提示）和 `seam-texts.db` 的 `quick_check` / 篇数（缺失或坏算失败） | `--data-dir` 会透传给每一步、`--keep 2`、`--offsite-keep 4`、`--no-offsite`；**对账没跑成算失败**；退出码 1 = 本地坏 / 2 = 只有异地没成 / 0 = 全绿 |
| `offsite-upload.mjs` | 打包 → AES-256 加密（`-mhe=on`，连文件名一起加密）→ 自检能读回 → 放进网盘同步目录 → 追加 `manifest.jsonl` → 按类型留份；帧库包内含 `frames.db` + `index.db` + `seam-texts.db`，`manifest.files` 记三文件与摘要 | `--kind frames\|thinking`（默认 frames）、`--dest <dir>`、`--keep <n>`（frames 4 / thinking 2）、`--pass-file`、`--dry-run`；同步目录按 `XINHAI_OFFSITE_DIR` → 用户目录 → 各盘符根顺序找 `BaiduSyncdisk`，**显式给 `--dest` 时不要求同步目录存在**；同内容已传过会跳过 |
| `set-offsite-pass.mjs` | 生成 20 位分 4 组口令写进 `offsite.pass`，`icacls` 收紧到当前用户 | `--show` 只看、`--pass <text>` 自己定 |
| `drill-restore.mjs` | 恢复演练：拿网盘最新帧库包与思考块包 → 各解到临时目录 → 起库 → 验 `frames` / `index` / `seam-texts` 三库（手写本库默认验 `quick_check`、`book_docs` 篇数与首篇正文）→ `diag` 自检 → 内核 `search()` 真查 → 验 reasoning 能读 → 删临时目录 | `--archive` 指定帧库包、`--thinking-archive` 指定思考块包、`--query <text>`、`--no-thinking` 跳过思考块、`--no-books` 跳过手写本库（旧只含 frames 的包用）、`--keep-temp` 留现场 |
| `make-demo-db.mjs` | 用**合成语料**造一块玩具库（3 会话 / 7 帧），给没有真实数据的人跑动作面用 | `--dir <dir>` 指定位置（不像玩具库的目录默认不删，加 `--force` 才清）、`--query <text>` 建完顺手检索一次；不含任何真实对话 |

- 口令入口：环境变量 `XINHAI_OFFSITE_PASS` 优先，其次 `<dsh-home>/state/dsh-fish-xinhai/offsite.pass`。**口令丢了，异地包打不开**，这是加密的代价。
- 已知限制：7zr 只支持用 `-p<口令>` 传口令，打包 / 自检那一瞬同机进程列表能看到这个参数。本机自用接受；多人共用机器时，改在无他人的时段跑，或改用别的方式传包。
- 演练的判据：`drill-restore.mjs` 打印「恢复演练通过」、列出 frames/entries 与一条能读的正文，手写本库那行报出 `seam-texts.db` 的 `quick_check` / 篇数 / 首篇可读（默认严格；`seam-texts.db` 缺失或读不出就失败，只含 frames 的旧包只能显式 `--no-books`），并且思考块那行报出 `reasoning N 份` 且「首条可读」，才算这份灾备完整可用。只验了帧库、没找到思考块包时，脚本会直接失败（除非显式 `--no-thinking`）。
- `drill-restore.mjs` 默认严格校验手写本库；只带 `frames.db` 的旧包会失败，需重出三库包，或显式加 `--no-books` 只做旧包演练。
- 本机两条计划任务：`xinhai-daily-backup`（每日 04:30，`--label daily --keep 7`，只备份本地、不传网盘，日志 `logs/daily.log`）、`xinhai-weekly-backup`（周日 04:00，周巡检四步 + 两个包，日志 `logs/weekly.log`）。日快照与周快照按标签分池保留，互不挤掉。
- 请别人审这个项目：给独立审阅者固定 commit 的快照、本说明与契约，让他只读查看；没有真实数据的审阅者可用上面 `make-demo-db.mjs` 造合成语料玩具库再跑动作面。不要提供真实库、个人配置、账本或日志。
