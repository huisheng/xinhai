# 安装、配置与开关

> 心海当前版本的装配、配置、功能开关与场景 / 受众口径。各项参数值与默认值均为我们自用机上的调试读数，仅供本机参考；如果你要使用，请按自己的本地数据库重新跑一遍基准校准。

## 装配与配置

- 本仓库为**公开源码库**：源码公开供自取与参考；不上 npm、不打公开 release。需要时把源码 clone 到本地，或手动覆盖旧目录升级，再以 link / junction 挂到 profile 的 `node_modules`；`cordis.patch.yml` 为装配补丁示例。真实数据与配置仍只留本机，不入库。
- **仓库只装插件本体，不装私人数据**：`.gitignore` 兜住 `*.db` / `*.db-wal` / `*.db-shm` / `*.bak*` / `settings.json` / `archive/` / `bench*/` / `*.jsonl` / 日志；提交内容只允许源码、测试、文档、默认配置模板。
- **回退基线**：仓库 `main` 的最新提交 = 可回退的插件本体基线。库与配置不在仓库内，回退时要单独留：先把现役库（`VACUUM INTO` 快照）与本机 `settings.json` 各存一份，再用仓库该提交覆盖源码目录。
- 装好后把 `xh_suliu` 加进 `~/.dsh-fish/config.json` 的 `tools.allow`，工具面才会出现；检索与主人侧归档 / 归类 / 清理 / 诊断动作都在这一个工具里。可选附属的观隙工具 `xh_seam` 要另外加进 `tools.allow`（没装 `lib/seam/` 或没配 `rooms[]` 就不注册；见 [tools.md](tools.md) 的「观隙（可选附属）」）。花园 `xh_garden` 同理（`tools.allow` 要加，且要配 `garden.path` 才注册；见 [tools.md](tools.md) 的「花园（`xh_garden`，可选附属）」）。
- 起步阈值（出口预算、回声衰减、相关度门槛）可在 patch.yml 的 `config.budget / relevance` 覆盖；自动采集开关与阈值走 `config.autoCollect`（`onCompaction` / `onTurnEnd` / `onIdleScan` 默认与本体一致＝true，`eventTriggerSeconds` 默认 180、`idleHours` 默认 1、`scanIntervalMs` 默认 30 分钟、`batchSize` 默认 5；`eventTriggerSeconds` 设 0 等于关掉轮次落定触发）；自动冷存清理走 `config.autoCollect.gc`（`autoGcEnabled` 默认 false，`gcMaxBytesMb` / `gcOlderDays` 默认 0 = 不按该维度清）；缺项或非法值回退内核默认，模板见 `cordis.patch.yml` 注释示例。
- **可调旋钮分两档**：**日常档**（`budget.resultLimit / resultLimitMax / listClip / findClip / refClip / aroundMin / aroundMax / readClip / readPerTurn / quote / quoteClip`、`relevance.minScore / relaxFactor / quoteHitGate`、`custom.stopSingle / synonyms / aliases`）面向调出口密度与召回松紧；**进阶档**（`relevance.fusion` 六分量权重、`relevance.identity` 七档身份权重（owner / heard / model / auto / plugin / external / unknown）、`bm25.k1/b`、`phraseIdfFloor`、`coverageDemoteLambda`、`relevance.recallBoostBase`）面向懂量纲的人，不知道自己在调什么就别动。**历史回声不参与排序**：`recalls`、`usage_samples`、`query_log.topIds` 只留作诊断（新写入受默认关闭的显式诊断开关控制），不参与排序、门槛或重要度；`relevance.recallBoostBase` 只是旧 `fused` 量纲的兼容常量，不构成回声加分。`coverageDemoteLambda` 仍只压排序分，不进门槛。本机词表 `custom.stopSingle`（追加停用单字）、`custom.synonyms`（追加同义组 `[基准, ...扩展]`）、`custom.aliases`（追加别名组，格式同同义组）只叠加、不动内置表；别名进召回词（同义只加权打分），群昵称、简称、记事叫法对不上时按表互通。同义组里若混进意思相反的词（如喜欢/讨厌），整组不参与扩展，避免把反义条目召回来；同一个叫法出现在两组别名里判为对不上号，互不扩展，不硬归并到某个人。追加停用字只影响之后新采集，存量需 refresh 重采。
- **调参顺序**（比推荐数值更可靠）：先看召回够不够（候选数 / 覆盖率 / 漏召位次）→ 进了池却沉底才调排序（权重 / 降权 / 身份压权）→ 最后才动候选池（门槛 / 停用表 / IDF 压制）。数值拿自己库的典型问句跑基准长出来，默认值是自用机调试读数，不冒充通用标定；使用前请按自己的本地数据库重跑基准校准；不把“宁宽勿窄”当跨权限或隐藏弱证据的理由。
- **门槛按库规模自适应（T-175）**：不另设开关。`relevance.minScore / weakBand / relaxFactor` 没被显式写定时，按当前库 `entry_count` 取档：<8000 用出厂档（0.12 / 1.2 / 0.6），≥8000 用满库标定档（0.30 / 1.4 / 1.0，且不放宽）；显式写明的项优先，没写的项仍跟档值；`find` 的门限、放宽和弱带标注与直接 `search` 同一组值。只有两档有实测证据，不在中间凭感觉补档。
- **弱命中分档出口（T-99）**：`find` 在已有命中时另出整批证据档 `hitGrade: 'none' | 'weak' | 'pass'` 与可复算理由 `hitGradeReasons`（`relaxed` / `top-in-weak-band`）。最高命中仍低于本次 `minScore × weakBand` 或走了放宽轮即 `weak`；`evidenceTagEnabled` 开时在原有命中结论前加一句「证据偏弱：…只作线索。」，`[勉强对]` 与逐条结果原样保留。`pass` 只表示未贴线，不是已证实；不新增绝对分线，不改门槛、打分、候选、顺序、`hits/total` 或 `status`（`weak` 仍 `hit`；整批低覆盖率仍走 `weakBatch` 的 `empty`「等于没有」，不叠新句；零命中原样）。
- **启动补漏对账（T-54）**：设置读入后默认等 3 秒异步跑一次（插件配置 `reconcileDelayMs` 可改，0–60000ms；`collectEnabled` 关闭或插件已停则不跑）。复用原采集流程补未入账 / 有新增的原始会话，补只有冷存副本的旧账，补已入账但冷存副本缺失的归档；索引缺失或落后时只做水位自愈，不删条目。单轮默认最多 50 个会话、失败逐项收下不阻断，重复运行幂等；自动清理开着时不为已被清掉的冷存副本对抗补回。

### 数据目录（`~/.dsh-fish/xinhai/`）

- `frames.db`：SQLite 帧库（清洗后的规范化正文与元数据 + 墓碑 + 查询/使用旁记等；写入主库）。
- `index.db`：索引库（`terms` / `trigrams` / `entities` / `block_notes` + `index_meta`；与 `frames.db` 同目录，可整库重建 `scripts/rebuild-index.mjs`；缺 / 旧 / 版本不符时自动走表扫描慢路；损坏时自动改名 `index.db.corrupt-<YYYYMMDD-HHMMSS>`（含 `-wal`/`-shm`）后重试一次，仍按无索引慢路启动，`rebuild-index` 可重建）。
- `seam-texts.db`：手写本原文库（日记等手写本的整篇副本，`book_docs` 表；与 `frames.db` 同目录；不能从 frames 重建，备份 / 周巡 / 异地包会一并带上；没有房间配置时不存在。观隙的 `books read` 读它，库缺时回「手写本通道未就绪」）。
- `cold/<sessionId>/`：采集时最新一份原样 v4 zstd 字节副本；另有从解析结果重写的 `reasoning.jsonl` 思考冷存（不是源文件原样）。前者每次采集覆盖、无历史版本，二者都可被 GC 清掉；详见边界文档。
- `backup/`：帧库快照（`VACUUM INTO` 出的整库副本，可直接开）。周巡检写 `-weekly`、日常任务写 `-daily`，**按标签各自计数**（周 2 份、日 7 份），互不挤掉。
- `cold-rebuild.db`：`rebuild-from-cold.mjs` 的重建产物，只作对照，**不是现役库**，随时可删。
- `logs/`：采集批次日志、查询日志、周巡检 `weekly.log`、日常快照 `daily.log`。
- `seam-state.json`：观隙落笔事实（每间房 `lastWriteSeen` 与 `lastWriteSource`）。花园未读提醒标记分主人私聊的 `garden\state\<room>.remind` 与授权群独立 scope 的 `garden\state\<room>.remind.group-<sessionId>`，由花园模块在重明确认投递前写入 `{boardMax, date}`；`xh_garden read` 的已看位置另记 `garden\state\<room>`，提醒不改写它。
- `chongming-state.json`：重明投递闸状态（v2）：`dateLine` 每房间 / 无房桶记上次日期时间行的本地自然日；`diaryGap` 每房间记当前断档键 `gapKey`、上次提醒日 `lastReportDate` 与同一断档已提醒次数 `reportCount`（至多 2）。不含正文、会话号或查询。默认不生成，只有显式开启后才写。
- `chongming-weather.json`：天气缓存（`version / cityHash / fetchedAt / weather`），不含城市原文，只存城市 SHA-256 指纹与数值天气；只在重明与天气开启且 `chongming.weather.city` 非空时由后台刷新原子写入，默认不生成。


## 功能开关（默认开启项，按需关）

心海把入口、入库管线、召回打分拆成独立布尔开关。**出厂口径（自用）**：`DEFAULTS.features` 共 31 键，`26 true / 5 false`——`false` 的五项是未做基线验证的收紧开关 `tagStopwordFloorEnabled` / `tagMultiCharOnlyEnabled`、默认关的 fail-closed 放宽开关 `audienceNoCtxOwnerEnabled`，以及默认仅作显式诊断的 `recallBoostEnabled` / `usageLogEnabled`；自动采集三条触发源（`onCompaction` / `onTurnEnd` / `onIdleScan`）出厂开，`eventTriggerSeconds` 180、`idleHours` 1、`batchSize` 5 与本体装配同值。本插件自用，出厂就按本体当前装配走；不想开某项就显式写 `false`（认 `true` / `'true'`，其余值回退默认）。开关缺省值定义在内核 `lib/store/config.js`（`DEFAULTS.features` / `DEFAULTS.autoCollect`）。

**配置来源**：`features` 与 `custom`（停用单字 / 同义组 / 别名组）只认本机 `settings.json`，`cordis.patch.yml` 里写这两段不再生效。启动时若 patch 有、settings 缺这个键，会先搬进 settings（已有键以 settings 为准，搬家前留 `settings.json.patch-migrate.bak`），之后每次启动提示 patch 中这些键已被忽略；settings 读失败或搬家失败时不覆盖原文件、保留 patch 旧口径兜底并告警。其余配置（路径、`collect` / `workspace` / `audience` / `budget` / `relevance` / `autoCollect` 等）仍是 patch 部署默认 + settings 覆盖。

```json
// $DSH_HOME/state/dsh-fish-xinhai/settings.json（面板会写这里；也可直接编辑）
{
  "features": {
    "recallEnabled": true,
    "collectEnabled": false,
    "audienceGateEnabled": false,
    "entitiesEnabled": true,
    "usageLogEnabled": false,
    "usageExportEnabled": true
  },
  "custom": {
    "stopSingle": ["喔", "欸"],
    "synonyms": [["冰箱", "冰柜"]],
    "aliases": [["张三", "小张"]]
  }
}
```

`collect` / `workspace` / `autoCollect` 等非 features/custom 配置仍可写在 `cordis.patch.yml`（也能被 settings 同键覆盖）；模板见 `cordis.patch.yml`。

### A · 入口开关

| 开关 | 对应功能 | 关闭后 |
| --- | --- | --- |
| `recallEnabled` | 检索工具 `xh_suliu`（sessions / list / find / state / read） | 不注册检索工具，她手上没有翻记忆入口；帧库仍可被采集写入 |
| `collectEnabled` | 自动采集钩子（压缩落定 / 轮次落定 / 静止兜底） | 不挂后台采集；手动采集仍可走面板或 `admin.mjs collect`，本体工具面本来就不开放 `collect`（传了直接拒绝） |
| `audienceGateEnabled` | 默认 `true`：场景二分类（群聊＝外人侧，私聊＝主人侧，未知按外人侧收紧）+ 身份可见矩阵 + 群证据门；独立开关，不随 `recallEnabled` 绑死 | 写 `false` 仍不放行运行入口探测到的群聊/访客，探测抛错也直接 `audience_denied`、不回退主人侧（且不写该次查询日志）；只有无群/访客上下文的本机兼容路径可回主人侧 |
| `audienceNoCtxOwnerEnabled` | tool 通道判不出执行上下文（无会话 / 无场景）时回旧「按主人侧兼容放行」；**默认 `false`**：fail-closed 成 guest（`query_log` note 前缀 `audience=no-ctx`、side=guest、`diag` 计数） | 写 `true` 回旧口径（兼容）；不写即 fail-closed |

### B · 入库管线开关（只影响之后新采集；存量已落库不变，要回退需 refresh 重采）

| 开关 | 对应功能 | 关闭后 |
| --- | --- | --- |
| `thinkingColdEnabled` | reasoning 原文落 cold 独立 jsonl，库内存回查指针 | 思考元信息（有无 / 字数）仍记，但原文不落冷存、无指针 |
| `toolTraceEnabled` | 工具调用痕迹配对，落帧级 `toolRefs`（工具名 / 是否出错 / 结果字数） | 不记这轮调过什么工具；出口工具痕迹行自然无数据 |
| `entitiesEnabled` | 规则版实体抽取：@提及昵称、书名号作品、桥接说话人，入 `entities` 表 | 不抽实体；召回侧实体命中分量也无候选 |
| `clusterEnabled` | 同会话完全重复的出口自动折叠：只在同来源的 `owner` / `model` 内折；`heard` 与未知身份不自动并 | 不自动折叠、不显示自动份数；已有阶段 C 确认规则仍按账本独立生效 |
| `trivialFilterEnabled` | 短无意义条剔除：嗯 / 哦 / 啊、表情、纯标点等极短应答 | 这类短应答也会落库进候选 |
| `bridgeUnwrapEnabled` | 群聊桥接信封剥壳，拆出说话人昵称、取正文 | 桥接包裹原样保留进正文，不拆说话人 |

### C · 召回打分开关（只影响查询当下重排，不动库）

| 开关 | 对应功能 | 关闭后 |
| --- | --- | --- |
| `entityBoostEnabled` | 实体命中加分分量 | 打分不含实体分量，纯靠词面 |
| `recallBoostEnabled` | 兼容键，不生效：历史 `recalls/usage_samples/query_log` 只作诊断，不再影响打分、门槛、排序或重要度 | 打开或关闭都不产生召回回声 |
| `identityBoostEnabled` | 身份类型差异化权重（owner / heard / model / auto / plugin 等） | 各身份平权起步 |
| `coverageDemoteEnabled` | 覆盖率软降权：融合分乘 `1−λ·(1−cover)`，低覆盖条目下沉；cover=1 不打折，纯单字不打折 | 不按覆盖率压序，候选原样排序；只降序不踢池、不进门槛 |
| `coverageFragDenomEnabled` | 覆盖率分母只数实词：两字都是停用字的功能碎片双字不摊薄覆盖率；碎片若真对上了仍计入命中，不误删 | 全部双字都进覆盖率分母（旧行为）；只动 cover 口径，不踢池 |
| `phraseBoostEnabled` | 整段子串命中分量：≥3 字连续 CJK 段在正文整段包含；段不含标点，不跨句假连续；泛段可按 `phraseIdfFloor` 压 | 不算整段命中，连续搭配只靠词面 / trigram |
| `dropCoveredSingleEnabled` | 查询内双字拆字符并集，落在并集里的非停用单字不再单独进召回/打分；独立单字仍保留，只动查询侧、入库倒排不动 | 被覆盖单字与独立单字照常进召回/打分（回退行为）；短文本召回分不靠单字重复计兜底 |
| `tagStopwordFloorEnabled` | 首句碰中的泛词（idf 低于 `tagIdfFloor`）不计 tag 位置加成，有区分度的首句命中仍保留 | 首句碰中即计 tag（旧行为）；只压序不踢池、不进门槛 |
| `tagMultiCharOnlyEnabled` | 首句命中只认双字及以上词项，单字首句浮层不计 tag 加成，对齐召回多字才成立口径 | 单字 / 双字首句碰中都计 tag（旧行为）；只压序不踢池、不进门槛 |
| `quickPoolEnabled` | 快通道前置收池 V0：显式作用域经 `resolveScope` 先收池（`session/cwd/cwdPrefixes/since/until/requireCwd`；不含 scene / 身份 / visibleSession / 查询推断）；**默认 `true`** | 不调 `resolveScope`，直接走旧 `filters` 路径（等价对照，结果不变） |
| `genericTermStopEnabled` | 泛词停用 + 整句纯寒暄（T-174）：泛词不进 BM25 / tag / 覆盖率；整句精确落寒暄表（可剥至多两个尾部语气词），或整句是通用即时任务 / 系统口令（翻译 / 导出 / 重启 / 列出目录 / 当前系统时间等，带回忆线索的不判）时，走同一「无可判内容」分支，所有打分分量与 `gateScore` 归零；不拆词、不把寒暄字塞进泛词表，召回词项照旧。**默认 `true`** | `find` 打分分布（排序与门槛分都会变） |
| `metaNarrowEnabled` | 元数据收窄：候选池先按房间 / 时间窗 / 身份 / 渠道收一遍再打分；原先渠道条件写死不下推，这一项才真按渠道收窄。**默认 `true`** | `find` 召回候选池大小与耗时 |
| `negationDownweightEnabled` | 否定邻域软降权（T-04，独立隐藏开关）：仅显式写 `true` 才开（出厂默认关，`--features on` 不暗开）；否定提示词及后向 6 字邻域、双否定奇偶抵消、例外词与 A-不-A 问句保持中性；查询与候选对同一实词极性相反时以 `score × (1 − 0.35 × mismatch/compared)` 只压排序，附 `negationPenalty/negationTag/negationMismatch/negationCompared`；不改 `gateScore`、门槛、覆盖率、召回池或硬删 | 出厂默认关；不计算、不附字段，逐字段等价旧行为 |

### D · 展示出口开关（只影响返回文本，即时生效，不动库）

| 开关 | 对应功能 | 关闭后 |
| --- | --- | --- |
| `markersEnabled` | 行内小标记：思（带思考块）、↑（有上一轮）、↓（有下一轮）；另在 `read` 的 `model` 行尾挂「当时的回复…」时效注 | 列表 / 定位结果不带这些提示标记，`read` 不显时效注；正文不变 |
| `evidenceTagEnabled` | `find` 行内证据标注：`[勉强对]` 弱证据标 + `对上 x%` 覆盖率来路句；与 `markersEnabled` 解耦，命中结论 verdict 行始终独立显示 | 不显弱证据 / 来路句；结论行与正文不变 |
| `toolTraceLineEnabled` | read 每轮正文末尾「本轮工具：…」痕迹行 | 出口不显工具行；与 B 档 `toolTraceEnabled` 区分：那是入库记不记，这是出口显不显 |
| `latencyLineEnabled` | 返回末尾一行本次耗时 | 不显耗时行（耗时仍记进查询日志） |
| `relativeDateNoteEnabled` | `list` / `find` 摘录里的相对日期按该条自身日期（T-44）补内联括号：12 类说法（日、周几、周末、周、月、月初 / 月末、月日、相对月日、年、年初 / 年末、年月、N 天），`昨天（=2026-12-17）`、`下周三（=2026-12-23）`。21 类守卫（引号 / 转述 / 假设 / 习惯 / 过去叙述 / 已有公历日期 / 太远 / 坏数字等）跳过不注，说准了才写；凌晨 0–5 点仅在条目带小时时触发守卫，线上从条目时间取小时。只染色出口，不动落盘原文、不动打分；每行默认最多 3 处（上限可调至 64）、同说法只注第一次，`stripRelDates` 可还原；纯函数不读当前时钟 | 摘录原样返回，相对说法不换算 |

### E · 标定样本开关（只落脱敏骨架，不存原句 / 正文 / 身份）

| 开关 | 对应功能 | 关闭后 |
| --- | --- | --- |
| `usageLogEnabled` | 默认关；显式开也只主人侧把 `find` / `read` 骨架数字写入 `usage_samples`（访客有命中或 read 也不写）：词数、去重词长、命中 / 候选数、前 3 分数与覆盖率、点开位次、耗时、`scope_key`（侧别与同会话标识隔离归组）、**沿用标记**；历史行和新增行都只是诊断，不参与评分或重要度 | 默认不记新动作样本；已有样本保留；`usage-report` 不再有新增数据 |
| `usageExportEnabled` | 写样本时 `terms` 附双字词项（默认开）；只影响采样落库字段，不是导出阶段才生效 | 样本保留词数与词表长度，不存具体词项（保守档） |

### F · 重明与花园主动提醒开关（总闸 `features.chongmingEnabled` 默认关）

| 开关 | 对应功能 | 关闭后 |
| --- | --- | --- |
| `features.chongmingEnabled` | 重明总闸，独立隐藏开关，默认 `false`；仅显式写 `true` 才挂唯一 `agent/pre-step`，`ALL_FEATURES_ON` / `--features on` 不暗开 | 无钩子、无日期时间 / 天气 / 节日节气 / 日记断档 / 花园未读主动提醒；`xh_seam` 与 `xh_garden` 工具照常 |
| `seam.gapReminderEnabled` | 观隙日记断档提醒（默认 `true`，仅显式布尔 `false` 关；可写顶层或本屋 `seam` 段） | 只少日记提醒；观隙工具、日期时间行及其它来源不受影响 |
| `garden.unreadReminderEnabled` | 花园未读主动提醒（默认 `true`，仅显式布尔 `false` 关；还需配了 `garden.path`） | 只少「花园有 N 条新的。」；`xh_garden` 工具照常 |
| `chongming.festivalEnabled` | 节日节气行（默认 `true`，显式 `false` 关）；清单为元旦、除夕、春节、元宵、清明、端午、七夕、中秋、重阳、国庆 + 二十四节气，表覆盖 2025–2040，清明当天只报节日，同日合并为 `节日：…；节气：…`，表外留空 | 只少节日节气行；日期与其它来源不受影响 |
| `chongming.weather.enabled` / `chongming.weather.city` | 当前天气（默认 `true`；城市默认空）。**城市为空不联网、整段留空**；填了城市才在启动 / 配置重载 / 定时（30 分钟）后台请求 Open-Meteo，单次超时 20 秒，不在提醒路径等网；城市只放本机 settings，不进提醒文本、缓存、上下文或日志 | 关闭只少天气；城市为空或缓存过期同样只留空，不拖累其它来源 |

`chongming` 与 `garden` 段也可写在 `xinhai` 包裹层内。示例：

```json
{
  "chongming": { "festivalEnabled": true, "weather": { "enabled": true, "city": "" } },
  "garden": { "path": "C:\\…\\garden\\留言板.md", "unreadReminderEnabled": true }
}
```

天气刷新只向 Open-Meteo 的位置查询发送城市名、向天气查询发送经纬度与目标时区；缓存、提醒文本、投递上下文与日志不含城市原文或 URL。取不到或缓存过期只是天气留空，不影响日期、节日、日记、花园或工具。

## 场景识别与受众门口径

## 本机面板与基准抽检（人工校准）

- **入口不是独立网页**：心海面板是 DSH 前端客户端 bundle，同时挂在「设置 → 心海」独立入口、「设置 → 插件 → 心海」配置卡，以及 fish 1.4.7+ 的共享侧栏控制台「大肥鱼」里（只往 `globalThis[Symbol.for('mochi-fish.console')]` 册子登记「心海」一节，不额外注册侧栏槽位；用户打开过 fish 的侧栏控制台时出现，不影响原有两个入口）；改 `client.js` 后需要重启 DSH 让新前端生效，后端路由热生效。
- **基准抽检**：本机主人面板里的「基准抽检（人工校准）」小节每次从没判过的题里按分类分层随机抽 10 或 20 题，一题一屏显示查询原句、题型、分类、机标说明与期望会话条目上下文，点「同意 / 标错 / 难例」记录，支持撤回当前轮上一条。已判过的题不再抽；T-171 已有判决可导入反馈账跳过。
- **落盘口径**：基准原卷放 `<心海数据根>/bench-review/bank.json`（只读，面板不改）；反馈账写同目录 `reviews.json`（本机数据，不进仓库）；不改记忆库、不自动调参。接口 `GET /api/dsh-fish-xinhai/bench` 只回摘要，`POST` 接 `{action:'draw'|'judge'|'undo', ...}`；回环且同源才放行，查询原句与条目片段不进 `/api/dsh-fish-xinhai/state`。反馈账损坏时拒绝写入并保留旧文件。

### 场景识别约定

场景（`group` / `private`）决定受众门把会话归到主人侧还是外人侧。**会话场次只由来源定**：入库时按 channels 映射 > `source.scene` > 标题 / 旧桥前缀 / `agentPreset` 约定 > 默认 `private` 定 `session.scene`，**不按群信封条数或说话人数把整间房升 group**。群信封只标那一条：该条 `identity=heard` + `tags.groupEnvelope` + 条级 `channel=qq-group:<群号>`；同场其余条目按各自来源定身份与渠道。**库内会话世界存帧级 `frames.scene` / `frames.channel`，条目级来源存 `entries.channel`（无 `entries.scene` 列，不按条复制场景）**。当前查询侧（`audienceOf` / `sessionWorld`）按下面这条链逐级判定：

1. **库内会话世界优先**：已采进库的会话先取 `frames.channel` 多数档（能解析出有效 group / private 时优先）；再取 `frames.scene` 多数档。两者冲突**只紧不松**：`scene=group` 优先于已判出的 private，不会因渠道或映射把旧群场次放松成主人侧。
2. **调用方渠道 / 场景上下文**：可另带 `channel` / `scene`（`source.scene` 进入这一层）；只补仍未知的世界或往 group 收紧，不放松已判 group。
3. **会话 id 上的桥前缀**：仍未知时认桥写进会话名的 `qqb-g-` / `qqb-p-` / `qq-group:` / `qq-private:`。标题关键词与 `agentPreset` **不参与查询侧判定**（T-155）。
4. **channels.json 会话映射兜底**：fish 落盘的场次表心海只读（心海永不写它），**只认带 `key` 的行**（与 dsh-fish `readChannels` 同尺）；心海另有自持映射 `~/.dsh-fish/xinhai/channels.json`（无 key 要求，同一会话 own 覆盖 fish；写侧自 P2-I 起只写自持文件）。兼容 `{ version, list: [{ key, scene, sessionId }] }` 与顶层数组；条目取 `sessionId ?? id`，`scene` 缺失时用 `key` 前缀兜底。映射最后才补齐：`group` 可把仍为 private 的世界向严收紧，`private` 只能补 unknown，不能把已判 group 翻回。缺文件不算错；JSON 损坏 / 结构不符 / 读失败不阻断挂载，收进 `diag`「渠道映射（channels）」行的「载入错误」里。
5. **兜底**：**查询侧判不出按外人侧收紧**（fail-safe）——未知会话一条旧记忆都不放出去，等它被采进库（有 `frames.channel / frames.scene`）或 `channels.json` 补上映射后自然恢复。入库侧身份回填见下；入库过哪些字段以帧为准。

**自持映射写入口（P2-I）**：本机面板配置卡新增「会话场景归属」，选群聊 / 私聊（`group / private`）后只改心海自持的 `~/.dsh-fish/xinhai/channels.json`，不写 fish 的 `channels.json`。写操作走同目录临时文件 → `fsync` → 重命名 → 重读校验，原文件损坏不覆盖、校验失败尽量恢复原字节并如实报失败；只保留未知字段与其他条目，面板只显示数量不显示会话号。后端路由 `GET /api/dsh-fish-xinhai/channels` 只读安全摘要，`POST` 接 `{action:'set'|'clear', sessionId, scene?}`；回环、同源、方法 / 类型校验不通过即拒绝。写后内存映射即时刷新；**前端配置卡新组件需要重新加载 / 重启 DSH 让客户端包生效**，后端写入口热重载即可用。进程内同路径串行，未加跨进程锁。

> **按条群证据门（T-35）**：外人侧还要逐条看 `entries.tags.groupEnvelope`（GE）。带 GE 的 `heard` 条目可给；会话从未出现过任何 GE 时，旧纯群房才按帧级 `f.scene=group` 整间兜底；会话一旦出现过 GE（**含已 tombstone 条目的 GE**），整间受 GE 管住，不会因唯一 GE 条目撤回就退回去整间放行。无 GE 的 `heard` 在有 GE 的会话里对外人隐藏，`list` / `find` / `read`（含 around 上下文）/ `quote` 邻接 / `state` / `readBlock` 全走同一条 `guestVisible`；外人连墓碑行也不可查，集合装载失败停用 legacy 兜底（fail-closed）。主人侧与无 audience 直调保持原判。

身份按条回填：真群信封条一律 `heard`；其余条按来源场景（`baseScene`）定——私聊场记 `owner`（主人自己说的），真群场记 `heard`（群里其他说话人）；`qq` / `wechat` 记 `heard`，`model` 记 `model`，自动唤醒记 `auto`，插件来源记 `plugin`，判不出记 `unknown`。正文信封里出现的「群聊」字样不参与场景判定。

### 受众门口径（默认开启；关闭时也拒绝检测到的群聊或访客）

门分两层判定，内核中立不绑宿主：

- **场景归类**：会话场次只由来源定（见上节），群信封再多、说话人再多也不把整间房升 group；群聊（`scene=group`）= 外人侧；私聊（`scene=private`）按身份证据定侧。**private 认主规则**：调用方没给显式身份时，`audienceOf` 在 `private` 世界查库内 committed、未墓碑入站证据——唯一非空身份直接采用；或存在 `owner` 且其余入站只能是带 `tags.groupEnvelope=1` 的 `heard`（群回放残留）时补认 `owner`。无信封的 `heard`、空身份、`external / unknown / auto / plugin / model` 等其他身份混合、群世界、显式非 owner 身份仍按 guest；`xh_suliu` 实时路径与 `audienceOfSession` 共用这条判据。`channel` 单独不保证主人侧，判不出或不能确认时按外人侧收紧。查询侧先取库内 `frames.channel`（有效 group/private 优先）与 `frames.scene` 多数档，冲突只紧不松（`group` 优先）；仍未知或需收紧时看调用方上下文的 `channel` / `scene`、会话 id 桥前缀，最后才由 channels.json 映射补 unknown（`group` 可向严收紧、`private` 不翻已判 group）。标题关键词与 `agentPreset` 不参与查询侧判定。
- **身份可见矩阵**：主人侧七档（owner / heard / model / auto / plugin / external / unknown）全可见；外人侧仅 `heard`（群里其他说话人）可见，owner / model / auto / plugin / external / unknown 一律隐藏；外人侧 `model` 保守不放开。
- **按人分档（只认稳定 QQ 号，昵称仅显示不参与匹配）**：问话人分主人 / 白名单 / 普通群友 / 黑名单四档。黑名单成员的条目在外人侧一律隐藏；普通群友仅当前群 heard 可见；白名单熟人除当前群 heard 外，可跨群看到 ① 本人发言（条目号＝问话人号）、② 本条 @ 到问话人的条目；取不到问话人号时保守按普通群友，不放开白名单跨群。
- **互动关系落库**：采集时从桥历史回挂本条 @ 到的号数组（`mentionedUserIds`）；引用对象号桥历史当前不落（只标是否引用主人），`quotedUserIds` 列先留空框架，等桥补被引用者号字段后再接。存量条目多未挂号，分档要等回挂号后才对得上，新采集挂上号的条目先生效。
- **跨房间**：工具面不暴露 `cwd` / `allWorkspaces`，目录由执行侧取当前 exec cwd（外人侧强制收回当前会话目录）；外人侧直接拒跨区。**房间会话按房间收紧**：exec cwd 落在配置的某个房间内时，检索范围只允许该房间自己的目录（房间 cwd 及其子目录），不再叠加全局 `workspace.allowlist`，并强制收回 `workspace.allWorkspaces` 跨区；也就是说示例房甲、示例房丙、示例房乙互相看不到对方房里的会话。不在任何房间内的主人侧会话才沿用全局 `workspace.allowlist`，要跨房间得显式开 `workspace.allWorkspaces: true`（`cordis.patch.yml` 或本机 `settings.json` 覆盖层，出厂 `false`）——**工具参数里传同名键不生效**，跑了也不扩大范围。
- **未归类条目**（`frames.cwd` 空）：入库不阻断；日常 list / find 不可见，不混进目录结果；仅主人通道通过管理动作查看。管理动作 `orphans`（列未归类会话）、`reassign`（把某会话帧批量归入指定目录）、`collect`（手动归档）、`gc`（清冷存 / 连带删条目）、`diag`（只读诊断）、`usage-report`（脱敏标定报文）只挂面板动作接口与 `scripts/admin.mjs` 命令行，本体 MCP 工具面不注册、调不动。
- **兜底**：工具通道（`audienceGateEnabled`）判不出执行上下文（无会话 / 无场景）默认 **fail-closed 成 guest**（`guestAudience(execCwd)`；`query_log` 记 `audience=no-ctx`、side=guest，`diag` 计数）；显式写 `audienceNoCtxOwnerEnabled:true` 才走主人侧兼容口径。内核直调 / 测试无任何执行上下文仍返回 null（按主人侧兼容）；运行时有上下文但解析不出会话 id，保守按外人侧收紧（无 sessionId 全隐藏）；宿主侧受众上下文取不到目录时保守拒绝并回具体原因，不退化成全库；主人看未归类走单独管理动作。**关闭受众门的边界**：`audienceGateEnabled:false` 只供真正无群、无访客的本机兼容；`execute` 仍探测当前调用上下文，识别到 `guest`（群聊、外来侧或未知世界）就在读库/写日志前直接 `audience_denied`，绝不退回主人侧放行。无执行上下文的内核直调保持兼容。若受众探测本身抛错，也同样直接 `audience_denied`，不回退主人侧（note：「受众判定失败，已拒绝；受众门关闭时也不回退主人侧。」）。
- **现行边界**：发送者号只认流水里已显式的 `userId`。当前采集不自动回挂桥历史或按昵称反查写号，旧配置遗留的旧开关键会被忽略、不报错也不生效，面板下一次正常保存设置时会顺带剥除这三个旧键，其他设置保持不动；老库显式号保持，昵称只作显示线索。需要显式回填时仍由主人单独运行存量脚本并预览，不属自动采集。

> 底层清洗细则（渠道标签、旧桥包裹拆解、路径占位、引用块占位、think 标签去痕、空白折叠）不外露成开关；要调优先改规则本身。阈值 / 权重按上面两档走 `budget / relevance / custom` 覆盖链：日常档可调出口密度与召回松紧，进阶档权重类不懂别动；参数值仅作自用机参考，使用前请按自己的本地数据库重跑基准校准。
