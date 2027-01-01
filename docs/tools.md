# 动作与出口对照

> 心海主工具 `xh_suliu` 的动作入参、可选附属工具与出口字符对照。

## 动作与参数一览

心海的主工具是 `xh_suliu`，靠 `action` 区分动作。检索五动作不改条目正文；默认也不写 `query_log`（`logging.queryLogEnabled` 默认 false，显式 true 才写 `query_log` / `decision`）。`features.recallBoostEnabled` 与 `usageLogEnabled` 同样默认 false：显式开也只主人侧 `find` / `read` 写 `recalls` 与 `usage_samples` / `open_rank` 诊断骨架；访客有命中或 read 也一律不写，无 `audience` 的旧直调仍按主人侧兼容。这些只作诊断、不参与打分或门槛；`query_log` 另由 `logging.queryLogEnabled` 独立控制。管理动作为主人侧专用，群聊外人侧被受众门拦住。另有一个可选附属工具 `xh_seam`（观隙，见本节末尾「观隙（可选附属）」），只在装好 `lib/seam/` 且配置了 `rooms[]` 时注册。
- 另一个可选附属是 `xh_garden`（花园，见本节末尾「花园（`xh_garden`，可选附属）」），只在装好 `lib/garden/` 且配置了 `garden.path` 时注册，先只做 `read` / `write`。
- **返回口径（T-105 / T-86，详见 [contract.md](contract.md)）**：`xh_suliu` 每次返回必有 `ok` 与 `status`；旧 `ok/text/note/hits/total` 等字段保持。上游状态 `hit / empty / unavailable / disabled / audience_denied` 已启用，`partial` 预留但当前不发射；`invalid` 是内部参数错，不算“查空”。不认识状态码的调用方一律保守回退，不能当命中。工具整个关闭时是未注册，不会有返回；管理动作从工具面直调回 `disabled`（面板 / 命令行原路可用）。`find` 整批覆盖率过低仍 `ok:true`，但 `status:'empty'`。
- **统一过滤（T-56）**：`list / find / quote / state` 都收 `kind`（`user` 入站消息，含群友 heard，不等于主人一侧；`model` 模型输出）与 `from / to`（按条目 `ts` 的毫秒闭区间）；`since / until` 仍是日界，与 `from / to` 同给取交集。非法 `kind / from / to` 直接 `status:'invalid'`，不静默退回全库；`read` 按 entry / block 寻址，不收这组过滤。
- **查询时间锚（T-543，只对 `find`）**：`find` 的查询里带「昨天 / 昨晚 / 上周 / 12 月 / 12 月 25 日 / 上个月 / 今年 / 今天 / 3 天前」这类时间词时，按 `paths.timeZone` 的今天多压一道日期条件（与 `from / to`、`since / until` 取交集），不改查询词、不改打分、不新增参数；拿不准（引号内 / 转述 / 假设 / 凌晨 0–5 点 / 月初月底这类边界说法）就不锚。锚与显式边界无交集则弃锚；按锚收窄零命中会放开重查并在出口说明；出口附一行「按查询里的「昨天」只看 YYYY-MM-DD」。`features.timeAnchorEnabled: false` 一键关。详见 [contract.md](contract.md) 4.1。

### 开关 ↔ 动作对照总览

先看哪项开关管哪个动作 / 出口；各开关详细作用见 [setup.md](setup.md) 的「功能开关」节。

| 开关 | 一句话作用 | 关联动作 / 出口 |
| --- | --- | --- |
| `recallEnabled` | 注册 `xh_suliu` 工具；不开则工具面根本不出现 | 工具面 5 个回看动作（`sessions` / `list` / `find` / `state` / `read`）的入口；调用本身默认不写查询日志（`logging.queryLogEnabled` 另有开关） |
| `collectEnabled` | 闸三路后台自动采集钩子（压缩落定 / 轮次落定 / 静止轮询）；手动 `collect` 不受此闸 | 后台自动钩子；手动采集走 `admin.mjs collect` / 面板，本体工具面不开放 |
| `audienceGateEnabled` | 默认 `true` 按群 / 私 + 身份过滤，外人侧只露当前群 `heard`；即使显式写 `false`，运行入口探测到群聊或访客、或探测本身抛错，仍直接拒绝（`audience_denied`），只保留真正无非群上下文的本机兼容 | 检索五动作 + 管理动作的可见性 |
| `audienceNoCtxOwnerEnabled` | tool 通道判不出上下文时是否回旧「按主人侧放行」兼容；**默认 `false`**（fail-closed 成 guest，note 记 `audience=no-ctx`） | 全部工具动作的受众侧判定 |
| `thinkingColdEnabled` | reasoning 原文落 cold jsonl + 指针 | `read` / `state` 思考元信息 |
| `toolTraceEnabled` | 记本轮工具调用痕迹 | `read` 工具痕迹行的数据 |
| `entitiesEnabled` | 抽昵称 / 作品 / 说话人入实体表 | `find` 实体命中 |
| `clusterEnabled` | 同会话完全重复在出口自动折叠；仅 `owner`/`model` 各按同来源折，`heard` 等不自动并 | `list` / `find` 自动折叠与 `同文共N条`；阶段 C 确认规则独立走账本 |
| `trivialFilterEnabled` | 剔短应答 / 表情 / 纯标点 | 入库候选 |
| `bridgeUnwrapEnabled` | 群聊桥接信封剥壳、拆说话人 | 入库正文 |
| `entityBoostEnabled` | 实体命中加分 | `find` 排序 |
| `recallBoostEnabled` | **默认 `false`**；显式开也只主人侧命中时写 `recalls` 诊断（访客有命中也不写），历史与新增诊断均不抬权、不进排序/门槛/重要度；既有历史行可读 | 默认不写诊断，无评分效果 |
| `identityBoostEnabled` | 身份类型差异化权重 | `find` 排序 |
| `coverageDemoteEnabled` | 覆盖率软降权：低覆盖条目排序下沉（只压序，不过滤） | `find` 排序 |
| `coverageFragDenomEnabled` | 覆盖率分母只数实词，功能碎片双字不摊薄覆盖率（碎片命中仍算对上） | `find` 排序 |
| `phraseBoostEnabled` | 整段子串命中加分：≥3 字连续 CJK 段在正文整段包含（只抬序，不开召回、不进门槛） | `find` 排序 |
| `dropCoveredSingleEnabled` | 被查询内双字相邻覆盖的非停用单字不再单独进召回/打分；独立单字保留，入库倒排不动 | `find` 查询词项 |
| `tagStopwordFloorEnabled` | tag 首句命中泛词剔除：首句碰中但 idf 低于 `tagIdfFloor` 的泛词不计 tag 加成（只压序，不开召回、不进门槛） | `find` 排序 |
| `tagMultiCharOnlyEnabled` | tag 首句命中只认双字及以上词项：单字首句浮层不计 tag 加成（对齐召回多字才成立口径；只压序，不开召回、不进门槛） | `find` 排序 |
| `quickPoolEnabled` | 快通道前置收池 V0：显式作用域经 `resolveScope` 先收池（等价抽层；不含 scene / 身份 / 查询推断）；**默认 `true`** | `find` 召回候选池（结果与旧路径等价） |
| `genericTermStopEnabled` | 泛词停用 + 整句纯寒暄（T-174）：泛词不进 BM25 / tag / 覆盖率；整句精确落寒暄表（可剥至多两个尾部语气词），或整句是通用即时任务 / 系统口令（翻译 / 导出 / 重启 / 列出目录 / 当前系统时间等，带回忆线索的不判）时，走同一「无可判内容」分支，所有打分分量与 `gateScore` 归零；不拆词、不把寒暄字塞进泛词表，召回词项照旧。**默认 `true`** | `find` 打分分布（排序与门槛分都会变） |
| `metaNarrowEnabled` | 元数据收窄：候选池先按房间 / 时间窗 / 身份 / 渠道收一遍再打分；原先渠道条件写死不下推，这一项才真按渠道收窄。**默认 `true`** | `find` 召回候选池大小与耗时 |
| `negationDownweightEnabled` | 否定邻域软降权（T-04，独立隐藏开关）：出厂默认关，不属于日常 features 键表，`--features on` 也不会暗开；仅显式写 `true` 才开。识别否定提示词及后向 6 字邻域（双否定奇偶抵消、例外词与 A-不-A 问句保持中性），查询与候选对同一实词极性相反时只用 `score × (1 − 0.35 × mismatch/compared)` 压排序，另附 `negationPenalty/negationTag/negationMismatch/negationCompared`；不改 `gateScore`、门槛、覆盖率、召回池或硬删结果 | `find` 排序（开启才变） |
| `usageLogEnabled` | **默认 `false`**；显式开也只主人侧 `find/read` 写 `usage_samples` 骨架与 `open_rank`（访客不写），带 `scope_key`（侧别、会话标识）隔离；不存查询原句、正文或条目 id，但能关联会话；只作诊断，不参与打分或重要度 | 默认不写样本；显式开后主人侧 `find` / `read` 记账与 `usage-report` 数据 |
| `usageExportEnabled` | 仅控制写入 `usage_samples` 时 `terms` 是否附双字词项；**默认开**，写 `false` 时只存词数与长度（不是导出时开关） | 样本词项字段；与 `usageLogEnabled` 默认关相互独立 |
| `markersEnabled` | 行内挂 `思` / `↑` / `↓`；`read` 的 `model` 行尾挂时效注 | `list` / `find` 行内标记；`read` 时效注 |
| `evidenceTagEnabled` | `find` 弱证据标 `[勉强对]` 与覆盖率来路句 `对上 x%`；与行内小标记独立，结论 verdict 行不挂此闸 | `find` 行内证据标注 |
| `toolTraceLineEnabled` | `read` 末尾挂「本轮工具：…」行 | `read` 出口 |
| `latencyLineEnabled` | 返回末尾挂耗时行 | 全部动作出口 |
| `blockNoteEnabled` | `find` 命中行尾挂「｜块 cccc3333#b4「主题」」；**出厂默认开**，改了位次不变、不占候选池，纯粹多一个出处标签 | `find` 行尾注记（`read --block` 回放不受此闸） |
| `autoCollect.onCompaction` | 压缩落定后单补该会话 | 后台自动采集 |
| `autoCollect.onTurnEnd` | 轮次落定后按会话去抖补采（`eventTriggerSeconds` 默认 180） | 后台自动采集 |
| `autoCollect.onIdleScan` | 静止轮询兜底采集（`idleHours` 默认 1） | 后台自动采集 |
| `autoCollect.gc.*` | 采集收尾自动清冷存（**不删库条目**） | 后台自动清理；手动 `gc` 不受此闸 |
| `audience.whitelist` | 白名单号数组；熟人可跨群看本人发言与被 @ 条目；只认 QQ 号 | 外人侧可见性 |
| `audience.blacklist` | 黑名单号数组；其条目外人侧一律隐藏；只认 QQ 号 | 外人侧可见性 |
| `collect.ownerSpeaker` | 主人自己的入站条目在采集时补一个发言人标签（默认「主人」）；不猜昵称、不碰外人条目、存量不回填，配空串即不落 | 写库侧「谁说的」原料 |

### 检索动作（不改条目正文；默认不写查询日志，诊断按开关写）

| action | 用途 | 主要入参 | 出口概要 |
| --- | --- | --- | --- |
| `sessions` | 不知道会话号时先看这里：列可翻的会话，按最近活动排 | `limit`（默认 12）、`offset` | 每行 `短号 起止日期 N条/M轮 · 目录 · 开头一句`，尾行给总数与翻法 |
| `list` | 列当前房间目录下的归档条目，按日期排 | `session`（全串或短号前缀）、`kind` / `from` / `to` / `since` / `until`（过滤）、`order`（`asc` 从头正序）、`offset`（分页）、`limit`（条数） | 每条一行摘录，末尾挂规模行 |
| `find` | 按词或一句大意定位相关条目，只给短摘录 | `query`、`kind` / `from` / `to` / `since` / `until`（过滤）、`detail`（附调试分数）、`limit`、`offset` | 开头一句命中结论，条目位次进括号；低覆盖条目挂覆盖率来路句；贴线／放宽轮在结论前加整批弱证据提示并回 `hitGrade`；整批偏弱直接判无、不摆清单；无结果时主人侧附最接近叫法；有命中时带检索词与扩展口径行；尾行命中 M；候选 K（未列全标显出 N、余 X 与下一偏移）；零命中回换词引导 |
| `quote` | 按**原话片段**直查那一条：不排序、不打分、不近似 | `query`（要查的原话片段，≤200 字）、`session`、`kind` / `from` / `to` / `since` / `until`（收窄范围）、`limit` | 三级说法逐条报：①逐字命中 ②空白不同、文字一致 ③标点或字形不同、文字一致；命中超过 `relevance.quoteHitGate`（出厂 8）只报「这几个字在 N 条里都有」不判级别；每条附同轮前后一条；零命中直说没有 |
| `state` | 不传 `entry` 回当前作用域总览规模（并附采集范围 vs 检索白名单的对照行）；传 `entry` 回该条侧车与元信息 | `entry`、`session`、`kind` / `from` / `to` / `since` / `until`（过滤） | 总览规模行 + 范围对照行，或逐条元信息 |
| `read` | 取某条规范化正文，`around` 翻同次可见的相邻轮上下文；给 `block` 时按块回放。`thinking:true` 仅兼容，不回捞思考原文 | `entry`、`session`、`around`、`thinking`、`block` | 标题头 + 分轮块 + 翻轮指引 / 截断提示；仅给思考字数/不回原文提示；带 `block` 回放块内条目 |

**访客侧的空态与短号**：访客 `list` 翻页越界、全隐藏或空库统一回「这一圈没有对你可见的记忆。」；访客 `state` 不带 `entry` 的总览同句。访客 `sessions` 的空页（越界 / 全隐藏 / 空库）统一回「这一圈没有对你可见的会话。」，不附「共 N 个会话」，每行不再带 `cwdLabel`（目录）；主人侧输出不变。访客 `find` / `quote` / `read` / `state` 的 `session` 短号只在当前受众可见条目所属会话里解析：隐藏会话前缀与不存在短号同句，隐藏同前缀不挡可见同前缀；主人照常。

### 管理动作（只走本机面板 / 命令行，本体工具面不开放）

归属 / 采集 / 清理 / 诊断 / 标定这类写改删动作**不从本体 MCP 工具面下发**，本体调不动；只经回环面板动作接口或 `scripts/admin.mjs` 命令行（采集走 `admin.mjs collect`，等价于 `scripts/import-all.mjs`）调用，属主人显式通道，不挂受众兜底。

| action | 用途 | 主要入参 | 出口概要 |
| --- | --- | --- | --- |
| `orphans` | 列未归类（`cwd` 空）会话，供补归属 | 无必填入参 | 每行 `日期 [sessionId] N 条 · 标题`；空则「没有未归类会话。」 |
| `reassign` | 把指定会话所有 committed 帧归入目标房间目录 | `session`、`cwd` | 「已把会话 X 归入 cwd（N 帧）。」 |
| `collect` | 手动把 fish 流水归档进帧库（全量或按 session 单补；整段转给 `import-all.mjs`） | `session`、`batchSize`、`refresh`、`scope`、`features` | 进度行 + 统计汇总 + 剩余 / 完成行 |
| `gc` | 清冷存副本；默认 dry-run 只出预览，`confirm:true` 才真删；`withEntries:true` 才连带删库条目（非全域擦除，见边界文档） | `session`、`olderThan`、`maxBytesMb`、`withEntries`、`confirm`、`vacuum` | 预览候选 + 释放预估 + 旧条目提醒；真删后报份数 / 释放 / 连带条目数 |
| `delete-entry` | 单条打墓碑并清部分派生：普通读取/检索不可见，重采跳过；原库正文、帧摘要、日志等仍有残留。默认预览，`confirm:true` 才执行（非全域擦除，见边界文档） | `entry`、`confirm` | 预览显示影响与残留提醒；执行后报条目 id 与各派生清理条数 |
| `review-queue` | 列高风险待复核候选（外部 / 转述来源、归属歧义缺号缺昵称）；不拦入库、不自动改归属，主人核对后用 `reassign` / `delete-entry` 修正 | 无必填入参 | 每行 `日期 [身份] 风险:标签 (entryId) 摘录`；空则「没有待复核的高风险条目。」 |
| `review-done` | 把某条高风险候选标记为已复核；只置复核标记，不改归属 / 身份 / 去留 | `entry` | 回「已标记复核。」；条目不存在回拒绝原因 |
| `diag` | 只读诊断：路径存在性、库规模、查询日志末行、开关状态、降级原因、重要度分布、判定留痕 | 无必填入参 | 路径行 / 库规模行 / 查询日志行 / 开关逐行 / 降级原因 / 重要度分布 / 最近至多 5 条判定码；不泄 userId |
| `usage-report` | 导出脱敏标定报文（只读聚合，不联网、不写文件）；供阈值 / 降权 / 泛词表校准 | 无必填入参 | JSON 报文：匿名 id、库规模画像、按换词序列归组的骨架轮次；报文本身只读；样本写入时才受 `usageLogEnabled` 与 `usageExportEnabled` 控制 |

**只读治理输出（T-85 / T-86）**：`diag` 与面板另看得到两类旁证，二者都不参与召回打分、不进门槛、不改条目或 GC。重要度标签按库内身份、场景、标签与空白正文给出 `核心 / 重要 / 常规 / 低` 四档（墓碑另计；不读 `recalls / query_log` 的历史次数升档），只是只读治理标签；面板快照的 `db.importance` 给分布与标签。判定留痕只记最近成功的 `find` 的可复算理由（门槛、弱分带、整批覆盖率、放宽、覆盖率不足、降级），写入 `query_log.decision`（JSON v1，只存码、数值与计数，不存原句、查询词、正文、标题或条目 id）；`query_log.query` 与 `note` 的既有存法不动。面板快照 `db.decisions` 给最近至多 20 条清洗后的留痕，`diag` 末尾给最近至多 5 条码；“三查”没有定义，本版不发明、不实现。

**覆盖层健康**：启动时若 `settings.json` 存在但读不了、JSON 坏或不是对象，运行时仍按部署默认启动（不拒绝启动，否则主人连面板都进不去），但面板只读快照新增 `settings` 字段（`ok` / `reason`：`ok | missing | parse-error | not-object | read-error`，以及 `patchFallback`），并在「降级 / 提示」行明示「黑名单 / 白名单 / 房间 / 采集范围等覆盖项未生效」。写路径脚本（`import-all` / `rebuild-from-cold`）遇到同样情况仍是直接退出 1（见脚本口径段）。
- **证据账（T-43，独立离线工具，不自动运行）**：默认不进入心海采集 / 检索 / 定时链路；需要时手动跑 `node scripts/evidence-ledger.mjs append|slice|verify`，做净化后请求指纹、白名单用量 / 估算对照与哈希链校验。只认离线副本，输入或账本落进活库 / 运行目录会退出码 2 拒绝且零写；详细口径、限制与示例见 [evidence-ledger.md](evidence-ledger.md)。

### 通用参数

| 参数 | 适用动作 | 含义 |
| --- | --- | --- |
| `action` | 全部 | 动作名；不给默认 `list` |
| `query` | `find` / `quote` | `find`：找什么，几个词或一句大意。`quote`：要查的原话片段（原样或近似都行，按三级归一判），上限 200 字 |
| `session` | `sessions` 之外的检索动作 / `reassign` / `collect` / `gc` | 会话 id，全串或短号前缀都认（`session-1a2b` 就够）；`entry` 只给数字 seq 时配合回退；`reassign` 指定归类会话；`collect` / `gc` 限定会话；检索动作按会话过滤；访客短号只认当前可见条目所属会话 |
| `entry` | `read` / `state` / `delete-entry` / `review-done` | 条目整串 id（`session:seq`，取自 list/find 返回括号内）；只给数字 seq 时需配合 `session` |
| `block` | `read` | 块号（如 `会话短号#块号`，取自 `find` 行尾「｜块 …」；可给更短前缀，块号须唯一）；按块回放块内已入库条目，受受众门（guest 只在对它可见条目所属块里解析：块不存在 / 不可见同一文案，多块不报块数）；不受 `blockNoteEnabled` 开关影响 |
| `around` | `read` | 翻轮上下文：`0`=只本条（默认）；`1`=上一轮；`-1`=下一轮；`2`=前后两轮 |
| `thinking` | `read` | 兼容参数；当前无论 true/false 普通 read 都不回捞冷存思考原文 |
| `detail` | `find` | `true` 才附带相关度 / BM25 调试分数；默认不显 |
| `kind` | `list` / `find` / `quote` / `state` | 条目来源类型：`user` 入站消息（含他人 heard，不是按身份定“主人”）、`model` 模型输出；大小写宽松，其余值报参数错 |
| `from` / `to` | `list` / `find` / `quote` / `state` | 细粒度时间闭区间：毫秒整数、数字串、带偏移 / `Z` 的 ISO、无偏移本地日期时间（按 `paths.timeZone`，默认 `Asia/Shanghai`）；纯 `YYYY-MM-DD` 的 from 是当地零点、to 含当地整天；与 `since / until` 同给取交集，from > to 是合法空集 |
| `cwd` | `reassign`（管理 / CLI 直调） | `reassign` 的目标归属目录。**不在 `xh_suliu` 工具 schema 中**：检索目录由执行侧自动取当前 exec 的 cwd（外人侧强制收回当前会话目录）；旧参数仅管理 / CLI / 直调兼容 |
| `batchSize` | `collect` | 每批处理份数，范围 1~50；工具面 / 面板缺省 5（同 `autoCollect.batchSize`），`scripts/import-all.mjs` 与 `admin.mjs collect` 缺省 10 |
| `refresh` | `collect` | `true` 强制重扫已归档会话；默认跳过文件大小未变的已 committed 会话，变大才补采 |
| `olderThan` | `gc` | 保留最近 N 天；清早于 cutoff 的冷存纳入候选；0 = 不按日期清 |
| `maxBytesMb` | `gc` | 日期集内冷存大小阈值（MB）：先按 `session` / `olderThan` 过滤出日期集，该日期集总量超阈值才从最旧会话开始剪到线以下，未超则无候选；0 = 不按大小清 |
| `withEntries` | `gc` | 连带删库内对应旧条目；默认 `false`，显式 `true` 才删；按会话物理删条目但仍有旁记/旧备份残留，不是全域擦除 |
| `confirm` | `gc` | `true` 才真删；`false`（默认）仅 dry-run 预览，不删文件 / 库行 |
| `vacuum` | `gc` | 连带删条目后是否 VACUUM 收缩；默认 `false` |
| `since` / `until` | `list` / `find` / `quote` / `state` | 日界：只看这天及以后 / 以前，`YYYY-MM-DD`（也可 `YYYYMMDD`）或只给月日 `MM-DD`（只比月日，不猜年份，跨年老库也能对上）；与 `from / to` 同给取交集 |
| `order` | `list` | `desc` 最新在前（默认）；`asc` 从头时间正序连排，用于顺着一个会话往下读。只改排序，不参与打分 |
| `offset` | `sessions` / `list` / `find` | 翻页偏移（续跑取已取条数） |
| `limit` | `sessions` / `list` / `find` | 最多给几条 / 几行（`sessions` 默认 12） |

### 观隙（`xh_seam`，可选附属）

- 装着 `lib/seam/`、settings 顶层有 `rooms[]` 且 `seam.enabled` 没显式 `false` 时注册；不装 / 不配就没有这个工具，主工具照常。**旧配置兼容**：`seam` 段整段缺失时按 `enabled = rooms.length > 0`（有房就启用）；`seam` 段存在但没写 `enabled` 时同样看 `rooms[]` 是否非空。只有显式 `seam.enabled:false` 才关。
- 只管手写私账的四件事（不翻原文，原文检索归 `xh_suliu`）：
  - `books`：列本房间收的书（含日期 / 本地是否还在）；
  - `books read`：按 `name` 或 `date` 读一本（本地在就读本地；本地没了读手写本库副本并标「来自库」）；
  - `gaps`：**最后落笔之后、今天之前**有会话却没落账的日期（最多 30 条）。落笔之前的旧空档不再翻出来（以前漏的就漏），今天还没到写的时候也不算；账本一次都没写过时，只看今天以前的会话日。
  - `brief`：一行路标——「上次落笔 {date}，可以先读《…》《…》」（最新落笔那本 + `rooms[].books` 顺序，去重至多两本；`briefHint` 可覆盖）。`brief` 只读手写本与落笔事实，不再读花园条数、不附花园句、不写提醒标记；花园未读已改由重明在真实用户轮主动投递（见花园与重明段）。不自动检索，不写手写本或帧库。
- 断档提醒（自动；由重明统一投递）：重明开启且 `seam.gapReminderEnabled` 未显式设 `false` 时，房主下次开口可能收到一行固定原话「（提醒：日记几天没写了。写不写都行，写点感受、情绪、想法就好，别写成账本。）」。它与日期时间行、天气、节日节气、花园未读共用重明唯一 `agent/pre-step`；同轮顺序为 日期时间 → 天气 → 节日节气 → 日记断档 → 花园未读（原句不缩写、不改写），各源独立判定资格。每房间每天至多一次、同一断档至多两次；阈值 `seam.thresholdDays`（日历日差，默认 1 → 差 ≥2 天才报）。**看的是日记**：`rooms[].diary` 配了日记（单文件或按日目录，形态按路径自动认）就按日记的落笔日算；没配就仍按 `ledger`。`rooms[].word` 保留解析但不再进提醒句。`seam.gapReminderEnabled:false` 只关这行，观隙工具、日期行与其它来源不受影响；重明关闭时这些投递都不发生，`xh_seam` 的 `books` / `gaps` / `brief` 照常。注入为临时 user 消息，不写心海库，可能在宿主会话记录里留下。
- 配置（`settings.json` 顶层 `rooms[]` + `seam`）：

  ```json
  {
    "rooms": [
      { "name": "示例房", "cwd": "C:\\…\\default-workspace\\示例房", "ledger": "C:\\…\\示例房\\流水账.md", "form": "single-file", "diary": "C:\\…\\示例房\\日记.md", "books": ["日记.md", "尺子.md"] }
    ],
    "seam": { "enabled": true, "thresholdDays": 1, "seamAllow": ["<群号>"] }
  }
  ```

  `form`：`daily-files`（目录下按日账本 `YYYY-MM-DD.md`）或 `single-file`（单个账本，按 `## M-D` 小节标题取日期）；`rooms[].books` 是白名单（相对 cwd 或绝对路径），`ledger` 本身自动算一本。`diary` 可选：断档提醒改看它（没配按 `ledger`，`form` 只描述 `ledger`）。
- 门：按调用方 cwd 归入房间；判群私用会话世界（`sessionWorld`）——群 / 判不出不翻（「手写本是私账，这里不翻」）。没有 `search` 动作。
  - `seam.seamAllow`：点名放行的**群号**列表。写进去的群视同私聊，四个动作照常读手写本；没写进去的群一律拒。只认群号（认不出群号 → 照旧拒），出厂为空 = 全拒。示例房甲这类「私聊来源 + 点名单群 ≥2 位具名说话人」会话场次回 private，仍按旧式群房证据沿用本条点名放行（见 [setup.md](setup.md) 的「场景识别与受众门口径」）；花园「示例房乙」私有例外也用同一份点名名单，但只限该房间并另需具名信封与至少一条 owner 入站证据（见下文花园门）；点名名单本身不等于所有私聊或花园的通行证。
- 手写本库 `seam-texts.db` 由记忆库侧 `lib/store/hinge/intake/books.js` 唯一写（装载 / 采集收尾 / `books read` 时按 mtime+hash 增量收录，观隙只读）；`scripts/sync-books.mjs` 可独立补收录（默认 dry-run，`--apply` 才写）。

### 花园（`xh_garden`，可选附属）

- 装着 `lib/garden/` 且 `settings.json` 顶层（或 `xinhai` 内）配了 `garden.path` 才注册；没装 / 没配就不注册，`xh_suliu`、采集、观隙照常。板或工具自身出错只回这一件，不拖账本、检索与断档提醒。
- 只做三间房外的一块 append-only 明文留言板（默认 `…\default-workspace\garden\留言板.md`）：一行一条 `#0001 | 2026-12-26 09:40 | 示例房甲 | 正文一句话`。不建库、不起服务、不进心海索引、不进 `seam-texts.db` / 备份包 / 面板；不是聊天室、收件箱，无已读、@、回复串、置顶、摘要。
- 一个工具 `xh_garden`，两个动作：
  - `read`：不给 `after` 回最近 20 条，并把**这回真看到的最大条号**记进 `garden\state\<room>`（只存一个整数，不叫已读、不数欠）；给 `after` 只回 `> after` 的条目，不碰 state。文件还没建回「花园还没开门」（不是错），空板回「花园里还没有留言」。
  - `write`：只收 `text`，作者名只能取当前会话所认房间的 `rooms[].name`（`示例房丙` / `示例房乙` / `示例房甲`），参数不能传名字。正文换行（含 U+2028/U+2029）折成空格、ASCII `|` 换全角 `｜`、去控制符与首尾空白；空或超过 200 个 Unicode 码点直接拒。成功回新条号。
- 写盘：同目录 `garden\.lock`（`wx` 独占建，写 pid + 时间；拿不到隔一下重试，mtime 超 30 秒的按死锁收掉；等不到回「这次没写进去」）。锁里读板上最大条号，再与隐藏的 `garden\.seq` 高水位取大者 +1（最后一条被删也不重用旧号）；现有板末尾缺换行先补；单次 append，回读整板只认自己追加的那一行。UTF-8 无 BOM、LF、每条带换行；`9999` 之后自然 `10000`。
- 门：三间房的主人侧私聊会话能读能写（`adapter.ownerSide`：`audienceOfSession` 判 `side=owner` 且 `world=private`）；其余群会话、客人、判不出世界、cwd 落不进任何一个房间，一律回「花园不是给客人的」。**示例房甲的群例外**：只限 `示例房甲` 这一个房间，且所在群的群号已在 `seam.seamAllow` 里被主人点名放行，视同主人侧；示例房丙 / 示例房乙即使在同一个群、或示例房甲在没点名的群、空名单、认不出群号，都照拒（`adapter.groupException`，默认 `defaultGroupException`）。场次按来源定，示例房甲混合场回 private / qq-private 时，只要该会话里仍有点名群的 ≥2 位具名说话人旧式群房证据，同样沿用示例房甲例外（其他房间、未点名群、单人群信封不命中）。**示例房乙私有例外**：只限 `示例房乙` 这一个房间的 `private` 会话，若点名群有具名说话人信封证据且会话里至少有一条 `owner` 入站条目（如主会话 `aaaa1111…` 这种主人条为主、夹 1 条群信封），视同主人侧；其他房间、群世界、未点名群或没有主人入站证据的会话都不走本条例外；另按 [setup.md](setup.md) 的「场景识别与受众门口径」认主规则，private 会话若有 owner 入站 + 仅带群信封的 heard（如 `示例房丙 bbbb…`）会经普通主人侧门放行花园，不依赖本条例外。示例成员要写，自己按同一格式往末尾添一行即可，不经工具、不占名额、不代笔。
- 配置：`settings.json` 多一个路径项与主动提醒开关 `garden: { "path": "C:\\Users\\example\\Documents\\deepseek-harness\\default-workspace\\garden\\留言板.md", "unreadReminderEnabled": true }`（`unreadReminderEnabled` 默认 `true`，仅显式布尔 `false` 关闭主动未读提醒；`xinhai` 包裹层同样可写）；另把 `xh_garden` 放进 `~/.dsh-fish/config.json` 的 `tools.allow`（和 `xh_seam` 并排）。
- **未读主动提醒**：改由重明统一 `agent/pre-step` 投递，`brief` 不再附花园句，两条路径互不并存。仅在重明开启、`garden.path` 非空且 `garden.unreadReminderEnabled` 不为 `false` 时生效；只在**真实用户轮**触发（`claimed` 非空、最后一条是 `role:'user'` 且 `source.kind:'user'`、claimed 无访客消息），插件唤醒、回执或系统注入不投。资格走与 `xh_garden` 相同的花园门：主人私聊，或授权群例外（示例房甲点名群 / 示例房甲 private 兼容、示例房乙 private 例外，见上文）；主人私聊写 `garden\state\<room>.remind`，走花园 groupException 的授权群仍用独立 `garden\state\<room>.remind.group-<sessionId>`，不占主人当日标记。`N = 板上最大条号 − garden\state\<room>` 里看到的最大号；只有 `N > 0` 且算得出才给原句「花园有 N 条新的。」，不摘内容、不挑条、不催、不 @。一天一次、按 scope 计；同一批（板上最大号没变）只报一次；探针只读，重明确认本轮会投递后由花园写 `{boardMax, date}`，标记写不进就从本轮移除花园句、其它提醒照常。不改 `xh_garden read` 的 `state`，不新增闹钟，不进 `gaps` / 断档 / 日记；缺板、坏 state、坏标记或非法日期都不投。消息为本轮临时 user 消息 `{kind:'plugin:xh-garden', form:'unread'}`，可能留在宿主会话记录里。


### 重明（统一主动投递：日期时间、天气、节日节气、日记断档、花园未读，默认关）

- 定位是投递层，不是工具或数据库：统一一个 `agent/pre-step`，按固定顺序编排五个来源、各自判定资格与开关、先落自己的状态再插入本轮临时消息。不给模型新增工具，不读帧库 / 索引 / 账本，不检索、不改记忆正文。观隙只供日记断档的资格、落笔事实与原句；花园只供未读探针与原句并在确认投递前提交标记；回看提示 `recallHintEnabled` 仍是独立钩子。
- 开关：`features.chongmingEnabled` 是独立隐藏总闸，默认 `false`；只有显式写 `true` 才挂 pre-step，`ALL_FEATURES_ON` / `--features on` 不暗开。关掉时无钩子、无状态、五个来源都不投，`xh_seam` / `xh_garden` 工具照常。从属开关只认显式 `false` 关闭、默认全开：`seam.gapReminderEnabled` 只关日记断档；`garden.unreadReminderEnabled` 只关花园未读（还需 `garden.path` 非空）；`chongming.festivalEnabled` 只关节日节气；`chongming.weather.enabled` 只关天气。天气还需 `chongming.weather.city` 非空才联网，城市默认空、整段留空。
- 资格与时机：重明只处理 `payload.step === 1`、`decision.kind === 'enter'` 的顶层会话（子代理 / 转交 / 侧会 / 回卷一律跳过）。**日期时间行**要求已确认的主人私聊会话（`resolveTarget` 调现有受众判据）、`claimed` 非空且最后一条是真实用户消息（`role:'user'`、`source.kind:'user'`）、claimed 无访客；**天气**与**节日节气**只在当天日期时间行已获准当次投递（同一房间 / 无房桶当日首条且状态写入成功）时随行，不单独刷新、不单独出现。**日记断档**由观隙供数另查 `seam.enabled`、`adapt.ownerPrivate`、房间归属、新会话闸、日记 / 账本落笔日与 `thresholdDays`，不要求最后一条是真实用户消息。**花园未读**只要求真实用户轮、顶层会话且过花园自己的门（主人私聊或授权群例外，含授权群），不依赖日期行能否投、也不依赖重明状态文件是否完好。
- 顺序与内容：同轮固定顺序 日期时间 → 天气 → 节日节气 → 日记断档 → 花园未读，原句不缩写、不改写。日期行例 `12-29 周二 19:14`，跨年窗口（12-31 及 01-01 至 01-03）带年份如 `2026-12-31 周四 19:14`，周几与时分按 `paths.timeZone`（与观隙同一路，默认 `Asia/Shanghai`）。天气例 `多云 4~9℃·Open-Meteo`。节日节气例 `节日：元旦；节气：小寒`（多节日按 元旦、除夕、春节、元宵、清明、端午、七夕、中秋、重阳、国庆 顺序用顿号合并）。日记原句固定为「（提醒：日记几天没写了。写不写都行，写点感受、情绪、想法就好，别写成账本。）」；花园原句固定为「花园有 N 条新的。」。全部为本轮临时 user 消息：日期 / 天气 / 节日节气 `{kind:'plugin:xh-chongming', form:'date-time'|'weather'|'festival'}`，日记 `{kind:'plugin:xh-seam', form:'seam-reminder'}`，花园 `{kind:'plugin:xh-garden', form:'unread'}`。有日期时整组插在最后一条 claimed 之后、每源紧随其顺序；无日期但只有日记 / 花园时插到最后一条属于 claimed 的消息之后（找不到或 claimed 为空则末尾）。不改 system、不改历史、不重排、不改原数组、不冒充用户。
- 天气：后台刷新器由启在启动 / 配置重载时触发并每 30 分钟定时（不可用时 20 秒超时）；**pre-step 从不联网**，只读缓存。打开天气且城市非空时，启动与重载会立即刷新，再按 30 分钟重试；位置查询把城市名发给 `geocoding-api.open-meteo.com`，天气查询只带经纬度与目标时区向 `api.open-meteo.com` 取当前天气与当日最低 / 最高温，来源名始终标 `Open-Meteo`。缓存 `chongming-weather.json` 只存 `{version, cityHash, fetchedAt, weather}`，不存城市原文；日志只记失败类别，不含城市、URL 或坐标。渲染三档：取用不足 60 分钟且同日为新鲜值 `天气 最低~最高℃·Open-Meteo`；超过 60 分钟至 24 小时为旧值并带取用时间 `（HH:mm 取）`，跨日则带日期 `（MM-DD HH:mm 取）`；超过 24 小时、时间在未来、城市指纹不符、未知天气码、坏缓存或关闭 / 空城市均留空。取不到或缓存坏只是天气不亮，不影响其它来源。
- 节日节气：纯本地静态表（2025–2040 年）计算，不联网、不引入历法依赖。清单为 元旦、除夕、春节、元宵、清明、端午、七夕、中秋、重阳、国庆 + 二十四节气；清明当天只报节日、不重复报节气；同日既有节日又有节气时按「节日在前、节气在后」合并为一行 `节日：X；节气：Y`；同日多个节日按上述清单顺序用顿号合并，如 `节日：中秋、国庆`；表外年份、非法日期或当日无节日节气不出声，不影响其它来源。
- 状态与写失败：`chongming-state.json`（v2）存 `dateLine`（每房间 / 无房桶上次日期时间行日期）与 `diaryGap`（每房间 `gapKey`、`lastReportDate`、`reportCount`，同一天一次、同一断档最多两次，补账使 `gapKey` 改变时次数清零但保留旧 `lastReportDate` 供当日闸）；`seam-state.json` 只留落笔事实。日期行严格：本次状态先成功原子写入才注入，坏档、写失败或时钟倒退则本次不投、不覆盖，天气与节日节气也随之不投；日记提醒宽容：写失败仍投一次、不覆盖坏档。坏 `chongming-state.json` 时只跳日期 / 天气 / 节日 / 日记，花园仍独立投；花园标记写不进则只撤回花园句。被拒路径不写状态。不产生查询日志或诊断记录；提示可能留在宿主会话记录里。

## 出口字符对照

出口文本里出现的符号、字段与措辞，逐个对应关系如下（先全列，后续可再精简）。

### 行前缀与字段

| 写法 | 含义 |
| --- | --- |
| 行首日期 | 条目归档日期（`MM-DD` 或 `YYYY-MM-DD`） |
| `[群]` | 群聊场景（`scene=group`） |
| `[私]` | 私聊场景（`scene=private`） |
| `[·]` | 场景判不出 / 缺字段 |
| `[身份]` | 条目说话方，取值见下「身份七档」；缺身份显 `?` |
| `(entryId)` | 条目整串 id，形如 `session:seq`；`read` / `state` / `reassign` 用它指过去 |

### 身份七档（方括号里的词）

| 身份 | 含义 |
| --- | --- |
| `owner` | 主人自己说的 |
| `heard` | 群里其他说话人说的 |
| `model` | 模型回复的 |
| `auto` | 自动钩子 / 主动唤醒产生 |
| `plugin` | 插件来源 |
| `external` | 外部 / 转述（截图、转述、别处读到、回声回发、摘要）；不落真人名，外人侧隐藏 |
| `unknown` | 判不出兜底 |

### 行内小标记（`markersEnabled` 开才挂，组合在一个方括号内）

| 标记 | 含义 |
| --- | --- |
| `思` | 该条带思考块 |
| `↑` | 同会话还有上一轮 |
| `↓` | 同会话还有下一轮 |

### 分数前缀（仅 `find` + `detail:true`）

| 写法 | 含义 |
| --- | --- |
| `[总分|bm BM25分]` | 归一融合总分与 BM25 原始分，调试用 |

### `read` 分轮块符号

| 写法 | 含义 |
| --- | --- |
| `【上一轮】/【本轮】/【下一轮】` | 一个分轮块的标题 |
| `▶` | 本条目标；同轮其他条前缀为空格 |
| `（本轮还有 N 条）` | 该轮超出条数，留 entry 二次展开 |
| `本轮工具：工具名[ ×次数][，结果 N 字]；出错标（出错）；…` | 本轮工具痕迹行（`toolTraceLineEnabled` 开），按工具名聚合；成功不写状态词 |
| `（当时的回复，不代表仍成立；结论以当前为准。）` | `read` 展开行中 `model` 条目行尾时效注（`markersEnabled` 开）；同一段（一轮）只在第一条 `model` 行挂，后续 `model` 行不重复拼注；只提示当时说法、以当前为准，不断定已改口；owner / heard / auto / plugin 不挂 |

### 规模 / 计数行

| 写法 | 含义 |
| --- | --- |
| `（N 条[，壳 M][ · 日期范围]）` | 有命中时的短规模行；`state` 总览另附隔壁计数。**外人侧不显**：sessions / list / find / state 一律不给库规模，只报它自己看得见的条数 |
| `；隔壁 K 条（正文 a / 壳 b），不参与检索` | 跨房间墙的归档条数，日常 list/find 不铺，仅总览展开 |
| `没对上大半。` / `只有一条够上，无旁证。` / `首条突出。` / `多条接近，词偏泛。` | `find` 命中分布结论（主判断，一行）：首条覆盖率低于下限先判「没对上大半」，不再夸突出；其余按单条无旁证、首末拉开、首尾挤在一起分档；锚点分数留 `detail` |
| `(entryId · #k)` | `find` 多条命中时位次并进条目括号（从 1 起，含分页 offset）；单条命中不挂 |
| `[勉强对]` | 过了严格门槛但贴线的弱证据条目（`evidenceTagEnabled` 开）；放宽轮召回的弱条目不在此行内重复标，由尾行「已放宽」集合级覆盖 |
| `证据偏弱：最高命中仍在贴线带，只作线索。` / `证据偏弱：本批走了放宽门槛，…只作线索。` / `证据偏弱：本批走了放宽门槛，最高分仍在贴线带，只作线索。` | T-99 整批证据档 `weak` 时放在原命中分布结论之前一行（同一 `evidenceTagEnabled` 闸；`pass` 与 `none` 不出）。相对本次门槛的贴线带，不是绝对真值线；不说“正确”或“已证实”，不改命中集合与 `status` |
| `对上 x%[，靠扩展词对上]` | 条目级覆盖率来路句（`evidenceTagEnabled` 开）：覆盖率（命中原查询双字词 ÷ 查询双字词数）低于下限（起步 0.3）才挂，读数取整百分比；原词零命中、靠同义词扩展对上才补「靠扩展词对上」。只标注不过滤，达标 / 纯单字查询不挂；括号内不重复挂覆盖率 |
| `这批候选最高只对上 x%，低于 y% 的线，等于没有（候选 N）` | 整批弱命中判无：折叠全批最高覆盖率低于覆盖率线时，不摆结果清单，直接点明整批偏弱等于没有；N 为门槛前候选数 |
| `最接近「叫法」N 条` | 0 命中 / 整批偏弱时主人侧的近邻回声：按别名单同组、实体名与查询词双向包含找最接近的叫法，只回叫法与可见条目数，不带正文与会话号；外人侧不扫近邻 |
| `扫了 N/M，库里没有这个词。` / `库里有提到「x」的 K 条，但这轮没召到（门槛或范围挡的）。` | 零命中分两档：先回查词项索引——词根本不在库里才说「没有这个词」；词在库里只是这轮没进候选，就说有多少条提到它，不再下「库里没有」的结论。采集没达标时统一后缀「采集可能不全」；外人侧只认有没有，不带条数 |
| `范围：采集 a 段 / 检索 b 段；库内 x 个目录，检索可翻 y 个[；仅采不查：…][；仅查不采：…]` | `state` 总览的范围对照：采集边界（`collect.scope`）与检索白名单（`workspace.allowlist`）各管各的，两边的差直接说出来；两边都空时提示「都跟当前目录，默认一致」 |
| `检索词：…[；同义：…][；别名：…][；别名歧义：x（不互通）]` | 检索口径行：有命中时列出本次实词与走了哪几类扩展（同义 / 别名），便于看出这批按什么规则捞、可能漏了什么；一对多别名词不参与互通，单独点名。**人称翻转**：只作独立 score-only 打分槽（如「我们→你们」，权重 0.5），不并入召回 expansions、不显示「人称：」；没有称代词时不产 flip |
| `（命中 M；候选 K）` / `（显出 N / 命中 M；候选 K[，余 X（offset 下一偏移）][，已放宽]）` | `find` 尾行三数各管一件事：M=过门槛折叠后命中总数，K=只计本次可见候选（隐藏条目不参与门槛、放宽或计数）；列出条数与 M 齐平时不显「显出 N」，未列全（M>N）才标显出 N 并附「余 X」与下一偏移（= 本次 offset + 已显出条数），续跑带上；放宽门槛二次召回时标「已放宽」 |
| `（本目录无归档…）` / `（库内无归档）` | 当前目录无归档 / 全库为空 |

### 提示与附加行

| 写法 | 含义 |
| --- | --- |
| `（已按预算截断：缩小 limit / 换更具体的词，或分两次调用。）` | 本次预算耗尽没给全，提示缩小范围再调 |
| `如需上下文，再调 read 带 around。` | 默认只出本条时，提示方向化展开参数 |
| `思考块：N 字；日常回看不展示冷存思考原文。` | 本条带思考时只报字数；普通 `read/state` 均不回捞冷存原文 |
| `（耗时 xxms / x.xxs）` | 本次返回耗时（`latencyLineEnabled` 开） |
| `无相关记忆，换说法或换词。（候选 K）` | 零命中换词引导，不自动拼近义词；尾行只留候选数，不显 0/0 |

### 管理动作出口

| 动作 | 出口写法 |
| --- | --- |
| `orphans` | `日期 [sessionId] N 条 · 标题`；无未归类会话时回「没有未归类会话。」 |
| `reassign` | `已把会话 sessionId 归入 cwd（N 帧）。`；缺 `session` / `cwd`，或无可归类条目时回拒绝原因 |
| `collect` | 进度行 `采集进度：done/total（枚举 F 份，已归档 K 份）`（单补为 `采集进度：本批 n 份`）；汇总 `帧 x · 正文条目 y · 思考空壳 z · 词项 …`；`索引未跟上 N 份（<原因>）：原文已落库，倒排落后；可跑 scripts/rebuild-index.mjs 重建索引。`（`indexFailed>0` 时）；未完 `剩余 n 份，再次调用 collect（offset: done）继续。`；完成 `采集完成：成功 a / 失败 b（共 total 份）`，失败列前 5 条 |
| `gc` | dry-run：`预览清理：会话 <id> 冷存 <大小>（库内 <n> 条）；… 合计释放 <MB>。` + 提醒「冷存删除后旧条目仍在库内、可被检索；要一并删条目，再次调用 gc 带 withEntries:true。」；真删冷存：`已清冷存 <k> 份，释放 <MB>。`（仍附旧条目提醒）；连带删条目：`已清冷存 <k> 份；连带删库条目 <m> 条（按会话删条目与部分派生，旁记与旧备份仍有残留，不是全域擦除）。`，可选 `已 VACUUM 收缩。`；无候选回「没有符合条件的冷存可清理。」；缺失目录单列跳过 |
| `diag` | `路径：fishRoot 存在/缺失；…`；`库：frames.db <MB> MB；frames <n>；entries <n>；cold <k> 份 / <MB> MB`；`索引口径：version <v>；词项 <规则>；三元组 <规则>；条目引用 <引用口径>；建库 <ISO 时间>；向量 未建/未建（带 `需重建` 后缀时说明代码口径与库里不一致）`；`自洽：词项孤儿 … · 三元组孤儿 … · 实体孤儿 … · 侧车孤儿 … · meta 计数一致/差 N`；`开关：` 下逐行 `<key>: true/false`；`降级原因：…`（无则「无」） |
