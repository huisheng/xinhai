# 心海对外契约

> 稳定的是字段、动作与语义，不是每句提示文案。当前包版本：0.7.1。
> 本文只描述当前已实现并经过测试的行为。装配与用法见 [README](../README.md) 及其文档导览，测试见 [development.md](development.md)；存储、撤回与彻底清除见 [memory-boundaries.md](memory-boundaries.md)；重复治理操作见 [duplicate-actions.md](duplicate-actions.md)；入库过滤见 [filter-rules.md](filter-rules.md)；离线证据账见 [evidence-ledger.md](evidence-ledger.md)。
> 对应实现：`lib/zhongshu/index.js` + `lib/zhongshu/engine.js`（宿主入口 / 启装配；契与门为 `lib/zhongshu/contract.js` / `gate.js`，门侧 UI 为 `lib/zhongshu/ui/panel.js` / `client.js`）、`lib/hub/actions.js`（动作入口与分发）、`lib/hub/action-find.js`（find）、`lib/hub/action-quote.js`（quote）、`lib/hub/action-list.js`（list）、`lib/hub/action-sessions.js`（sessions）、`lib/hub/action-read.js`（read / read --block）、`lib/hub/action-state.js`（state）、`lib/hub/action-admin-review.js`（主人侧管理、复核与运维）、`lib/hub/action-scope.js`（共用作用域统计）、`lib/hub/access-gate.js`（访问与可见性门）、`lib/hub/status.js`、`lib/hub/decision-trace.js`、`lib/hub/tool.js`（xh_suliu 工具定义 / 执行体 / 面板管理动作路由 / 查询日志指纹）、`lib/hub/index.js`（recall / gateSource 公共入口）、`lib/hub/store-port.js`（溯流对归藏的唯一稳定端口包装与装配）、`lib/hub/aux-ports.js`（面向观隙 / 花园的冻结辅助端口）、`lib/store/index.js`（归藏公共入口）、`lib/store/hub-port.js`（面向溯流的冻结归藏端口对象）、`lib/store/aux-ports.js`（面向观隙 / 花园 / 重明的冻结辅助端口）、`lib/store/collect.js`（采集与手写本库同步包装）、`lib/store/raw-archive.js`（原始留档）、`lib/store/hinge/auto-collect.js`、`lib/store/hinge/reconcile.js`、`lib/store/log.js`、`lib/seam/runtime-port.js` / `lib/garden/runtime-port.js` / `lib/chongming/runtime-port.js`（三个附属模块的运行时端口）、`lib/chongming/index.js`（重明统一投递 handler）、`lib/chongming/turn.js`（共享轮次纯判定）、`lib/chongming/weather.js`（天气三档渲染、独立缓存与后台刷新）、`lib/chongming/festival.js`（2025–2040 节日节气静态表）、`lib/seam/gap-source.js`（观隙断档供数）、`lib/garden/remind.js`（花园未读探针与标记）；治理公共入口为 `lib/governance/index.js`（清除检查器与折叠规则加载器）；重复治理阶段 C 另见 `scripts/duplicate-action.mjs`、`lib/governance/duplicate-actions.js`、`lib/hub/scan/approved-fold.js`（规则加载由调用方注入 `readApprovedFoldRules`）。

## 1. 谁在调用，有哪些动作

- 注册给人和模型的旧记忆工具是 `xh_suliu`。它读已有帧库，不写本体事件，不新开召回链路；普通回看不写记忆正文。`tools.allow` 需含 `xh_suliu`；`features.recallEnabled=false` 时不注册工具。注册后每次返回必有 `ok` 与 `status`。
- 本体工具允许的动作：`sessions`、`list`、`find`、`quote`、`state`、`read`（省略 `action` 默认 `list`）。`chat` 源用 `search` 别名调用 `find`，该别名不在工具枚举里。
- 采集、清理、归属、诊断、复核、导出等管理动作不走本体工具面。工具面直接传会得到 `ok:false,status:'disabled'`；它们只走面板、命令行或主人直调通道。
- `lib/hub/sources/chat.js` 的 `recall` 保留动作面返回字段，只加 `source:'chat'` 与 `action`。

## 2. 返回外壳与状态

`ok:true` 表示动作执行了，`text` 是给人看的正文，状态可能是 `hit` 或 `empty`。`ok:false` 没有可用正文，`note` 是短原因，调用方应回到本体原有回忆链路，不把故障说成“她忘了/没这段”。`runAction` 的内部返回还可带 `hits / total / relaxed / degraded / timings / cost` 等结构化字段；它们语义保持，只统一补 `status`。动作意外抛错会收成 `{ ok:false,status:'unavailable',note:'心海暂不可用，回退本体回忆。',text:'' }`。工具成功时可能追加耗时行，那只是展示，不参与状态判断。

| status | 含义 | 典型触发 | 调用方该做什么 |
|---|---|---|---|
| `hit` | 有可用结果 | list 有条目、find 有通过门槛的命中、quote 有匹配、read/state 找到 | 可按正文读；仍注意证据档 |
| `empty` | 查过，但没有可用结果 | 命中 0；find 整批覆盖率低于硬线（即使原始 hits 非空）；列表或原话为空 | 回退本体，不补造“她记得” |
| `unavailable` | 引擎不可用或取数失败 | 开库/建 store 失败、执行抛错、原话扫描 SQL 出错 | 回退本体；可稍后重试 |
| `disabled` | 这条通道未开放该能力 | 管理动作走工具面、工具面的写库动作；整个检索工具关闭时是不注册，没有返回 | 不重试同通道 |
| `audience_denied` | 受众或房间门拒绝 | 外人跨区、缺目录、无受众、判不出世界或房间 | 不重试，不把拒绝说成查无 |
| `partial` | 预留，目前不会发射 | 将来“只取到部分且已标注”才用 | 当作未知状态，保守回退，不算 hit |

- `invalid` 是内部参数错误码（缺必填 query/entry、类型或范围不对、未知动作等），不属于面向调用方的六码，也不能当查无。调用方看到不认识的码，一律保守回退。
- 六码可向后追加，不改已有含义。`degraded` 是动作内部降级码（如慢路 `index-missing`），不是 `status`；索引缺失时慢路仍可返回 hit/empty，不等于 `unavailable`。
- `note` 与 `text` 的措辞不是机器判据，判据是 `ok/status` 和结构化字段。既有指纹片段保留（如 `audience=no-ctx`、`r= / sc=`）。

## 3. 入参、过滤与时间

本体工具参数表（`additionalProperties:false`）：

| 参数 | 类型 | 说明 |
|---|---|---|
| `action` | string enum | `sessions/list/find/quote/state/read`，默认 `list` |
| `query` | string | find 的检索词或大意；quote 要查的原话片段（两者都必填） |
| `session` | string | 会话全串或短号前缀。访客只在实际可见条目所属会话内解析短号；隐藏前缀与不存在同句 |
| `entry` | string | 条目 id；纯序号可配 session 查 state |
| `block` | string | read 按块回放，用 find 行尾的块号 |
| `around` | number | read 翻轮：0 / 1 / -1 / 2 |
| `thinking` | boolean | 兼容参数；普通 read 都不回捞冷存思考原文 |
| `detail` | boolean | find 是否附相关度分 |
| `kind` | enum | `user`=入站消息（含他人 heard，不等于主人侧）；`model`=模型输出 |
| `since` / `until` | string | 本地日期的 `MM-DD`（按当前年）或 `YYYY-MM-DD`；until 含当天 |
| `from` / `to` | string 或 number | 细粒度时间：带偏移或本地 ISO、毫秒整数、纯日期；闭区间 |
| `order` | enum | list：`desc`（默认）或 `asc` |
| `offset` / `limit` | number | 翻页偏移与返回上限 |

- **过滤规则（`lib/hub/filters.js`）**：`kind` 只收 `user` / `model`（大小写宽松），不是按主人/他人分组。`from/to` 筛 `entries.ts`：数字按毫秒，带时区 ISO 按该时刻，无偏移本地时间按 `paths.timeZone`（默认 Asia/Shanghai）；纯日期 from 取当地 00:00:00.000、to 取当地 23:59:59.999。`since/until` 对类型与真实日历日严格校验，非法日期或类型返回 `invalid`；`MM-DD` 仍按当前年。两组条件同时给取交集，from>to 是合法空集。适用 list/find/quote/state（总览）；read 按 entry/block 定位，不把过滤参数当寻址。未给新参数时结果不变。
- **查询时间锚（`features.timeAnchorEnabled`，只对 find）**：查询带可识别的时间词时，按本地“今天”换算成额外 `entries.ts` 区间，与显式日期条件取交集，不改词项、打分或排序。引号内、转述、假设、习惯、比喻、过去叙述、约数、与明确日期并列、凌晨 0–5 点歧义等不锚；`月初/月底/年初/年底` 不锚，一个查询多个时间词取并集外框。
- 时间锚有三个兜底：交集为空则弃锚；按锚收窄后零命中则放开锚重查（出口注明“没命中，已放开收窄”）；`features.timeAnchorEnabled=false` 可一键关。生效时返回 `timeAnchor:{phrases,fromDate,toDate,fallback}`，文本末尾会说明按哪个日期只看哪一天。
- **房间范围**：工具层不暴露 `cwd` 或 `allWorkspaces`，目录来自执行上下文，跨区由 `workspace.allWorkspaces` 和房间规则决定。cwd 落在 `rooms[]` 的某间房时，主人侧也只取该房间 cwd 及子目录：`workspaceAllowlistForCwd` 是唯一判据，不叠加全局 `workspace.allowlist`，并强制收回 `allWorkspaces`；`boot` 工具面与 `chat` 源同判据。不在房间内的会话才用全局名单/跨区设置。内部 `runAction` 的 `__audience / __channel / __workspaceAllowlist / cwd / allWorkspaces` 是宿主控制字段，不是公开入参；传同名参数会被丢弃。

## 4. 检索与证据

### 4.1 先可见，后特征与评分

- 受众与房间可见性、清理状态先裁决，再装载特征和打分；门槛、放宽、排序、折叠、分页和候选计数只看同一份可见集。隐藏候选不能消耗评分预算、改变放宽或门槛，也不以候选数、成本、词表、标题、邻轮等侧信道出现。全隐藏时零结果、不放宽、不装特征。
- 返回的 `hits / total / totalCandidates / topScore / tailScore / cost / internals` 只按可见候选与最终折后结果计。没有可见性回调的默认直调照旧；可见候选的评分公式、阈值、顺序与返回语义不变。
- **历史反馈是只读诊断**：`recalls`、`usage_samples`、`query_log.topIds` 永不进入 `gateScore`、门槛、放宽、排序、折叠、候选池或重要度。`recallBoostEnabled` / `usageLogEnabled` 默认关，显式开启也只主人侧写诊断；`recallBoostBase` 等兼容量不产生回声加分。`usage_samples` 的 `scope_key` 为 `side|sessionId`，轨迹、round、采纳/点开回挂按作用域隔离；它仍可能关联会话，只是诊断。
- `find` 的候选顺序与打分不变，`degraded` 表示走了慢路/降级但仍返回结果。`quote` 是原话片段入口，不走弱命中留痕。

### 4.2 弱命中证据档

成功有回应时，find 附带 `hitGrade:'none'|'weak'|'pass'` 和 `hitGradeReasons:string[]`（无命中为空数组）。它说明本次证据强度，不改状态、筛选、排序或分数。`weak` 的理由是走了放宽轮（`relaxed`）或最高判定分仍低于当前 `minScore×weakBand`（`top-in-weak-band`）；`pass` 只表示高过本次贴线带，不等于证实。0 命中、整批低覆盖 `weakBatch` 或缺少可用判分时为 `none`。阈值沿用本次按库规模自适应或显式覆盖的档位，不是固定分线。`evidenceTagEnabled` 开时，`weak` 会在命中结论前加一行“证据偏弱：…只作线索。”；关只藏提示和 `[勉强对]`，结构化档照给。整批低覆盖仍优先返回 `empty`，不重复叠新句。

### 4.3 同会话同文自动折叠

`clusterId` 仍表示同会话 + 同 `textHash`，不改库不加列。自动折叠只认同为 `identity:'owner'` 或同为 `identity:'model'` 的组；同簇里身份不同、`heard`（即使同 userId）、`unknown/auto/plugin/external` 或缺身份都不自动并。先受众/可见性筛选，再折叠，再分页。保留项带 `clusterSize`（只计本次可见参与项，含代表），行尾显示 `同文共N条`；`clusterEnabled:false` 关它。`quote/read/state` 不折。它不依赖重复治理账本。

### 4.4 经主人确认的跨会话重复出口折叠

- 这是本机主人手动 `preview → confirm → revoke` 的 opt-in 行为，不新增插件工具、模型动作或 HTTP 入口。确认只针对阶段 A 选出的跨会话、alive、信息完整的完全重复组；同会话重复走 §4.3。近重复、矛盾、过时、墓碑不处理，不改原条目或分数/门槛。没有有效账本时不折。
- 运行时只从数据根 `duplicate-actions.json` 读规则；每次查询核对精确 entryId 仍存在、未墓碑、对应口径的 `textHash` 或 `textNorm` 一致、至少两个会话。任一不满足或账本坏了，该规则本次不生效（fail-closed），其他结果照常；规则不自动纳入新同文。
- 只有本次已通过受众/可见性筛选的同组至少两条才折：留最先出现的一条，行尾标 `已确认折叠同文·共N条`。find 保留项可带 `approvedFoldId / approvedFoldSize / clusterSize`；N 只计本次可见参与项，不泄露隐藏成员。list 与 find 均在分页前折，`hits/total`、续页、头尾分和诊断随折后结果。`quote/read/state` 不折；撤回后下一次查询恢复。
- 账本只存计划/动作 ID、精确 entryId、口径、会话数、核对过的本地库路径、时间与确认/撤回事件；不存原话、正文或哈希，但 entryId 自身可能带会话前缀。重复确认幂等，返回的 `effective` 按当次核验重算：成员变化后不会误报仍生效。`preview` 逐条显示 speaker / 角色 / 身份 / 来源 / 用户号（有则显示），不一致时提示“同文不等于同一人”；这些字段不写账本，也不新增确认拦截。完整命令、退出码、备份与限制以 [duplicate-actions.md](duplicate-actions.md) 为准。

## 5. 各动作返回承诺

| 动作 | `ok:true` 的关键字段 | 空 / 失败 |
|---|---|---|
| `sessions` | `text,hits,total`；列会话 | 空页/全隐藏/空库 `empty` 且访客无总数与 cwdLabel；拒绝为 `audience_denied` |
| `list` | `text,hits,total`；hits 是过滤后符合目录口径的条数，不是本页数；含 §4.3/§4.4 折叠后的结果 | 无条目 `ok:true,hits:0,total:0,status:'empty'` |
| `find` | `text,hits,total,relaxed,totalCandidates,topScore,tailScore,timings,hitGrade,hitGradeReasons`；可有 `degraded/cost/exitDropped`，时间锚生效带 `timeAnchor`，确认折叠保留项带 `approvedFoldId/approvedFoldSize/clusterSize` | 真无命中或整批弱为 `empty`；缺 query 是 `invalid`；慢路有结果仍可 hit 并带 degraded |
| `quote` | `text,hits,total,matched,gated,cost`；命中按匹配级别 | 无匹配 `ok:true,total:0,status:'empty'`；缺片段/超长 `invalid`；扫描 SQL 失败 `unavailable` |
| `state` | 不传 entry 是总览，传 entry 是单条状态；总览即使 0 条也返回信息并标 `hit` | 找不到该条 `ok:false,status:'empty'`；参数不合法/不唯一 `invalid` |
| `read` | 按 entry 或 block；`ok:true,text,hits,total` 及原有字段 | 条目/块不在或已撤回 `ok:false,status:'empty'`；缺 entry 或歧义 `invalid` |
| 管理动作（非工具） | gc / orphans / reassign / delete-entry / diag / review / usage-report 等保留原字段 | 工具通道 `disabled`；其余按 invalid / empty / unavailable |

- 过滤参数非法统一在分发处拦成 `ok:false,note:<原因>,text:'',hits:0,total:0,status:'invalid'`。
- find 的“整批弱”指第一页有命中且最高覆盖率低于 `coverageHardLine`，仍 `ok:true` 但 `status:'empty'`。单条贴线的 `[勉强对]` 只是展示，不自动把单条命中降成 empty。预算截断用 `TRUNCATED_HINT` 或原有 `truncated` 字段提示；不发明 `partial`。
- 访客的 `list` 翻页越界/全隐藏/空库及无 entry 的 state 总览，统一“这一圈没有对你可见的记忆。”；访客 sessions 空页统一“这一圈没有对你可见的会话。”，不附总数、不带 cwdLabel。主人照常。找不到条目时的文案不暗示库里有没有被隐藏的条目；访客 quote 零匹配只说当前可见范围内没找到。
- `read/state/readBlock` 只取 committed 帧。guest 的 list/find/read/readBlock 不给标题、块主题/来源注记；访客 find 不查全库词表；上下文、邻轮、引用、短号解析、scope 统计先过同一可见门，全隐藏与真正无数据同答，不显示不可见的上一轮/下一轮。

## 6. 身份、权限与授权边界

- **私聊认主从严**：`world=private` 不因“没有身份”就默认主人。调用可显式给 `identity:'owner'` 或可信白名单号；没给显式身份而只持库路径时，仅从 committed、未墓碑的入站条目取证据：非空身份唯一时采用；或在该 private 世界里存在 `owner`、其余入站条目只能是带 `tags.groupEnvelope=1` 的 `heard`（旧群回放的残留）时认 owner。无信封 heard、空身份、`external/unknown/auto/plugin/model` 任意混合都不认主。`audienceOf` 的 private 分支读这份证据，`xh_suliu` 实时路径和 `audienceOfSession` 同一口径；显式非 owner 身份不被库内证据覆盖。解析失败或证据不全按 guest；`world=group` 始终 guest。
- **受众门开关不是绕过权限的开关**：即使 `features.audienceGateEnabled=false`，工具入口仍先探测上下文；只要判为 guest（群聊、访客、未知世界）就在读库前 `audience_denied`。探测本身抛错也拒绝（note：“受众判定失败，已拒绝；受众门关闭时也不回退主人侧。”）。只有确实探测不到群/访客、没有非群上下文的本机调用保留兼容；管理动作仍只走主人通道。
- **观隙（xh_seam）与日记断档供数**：观隙只注册 `xh_seam` 工具并用 `seam.enabled` 控制启停，提醒钩子由重明统一挂。`gap-source` 在读取会话 / 账本或写 `seam-state.json` 前要求 `adapt.ownerPrivate(sessionId)===true`，并检查 `seam.enabled`、`seam.gapReminderEnabled`、房间归属、今日新会话闸与日记 / 账本落笔日；缺方法、false、异常、群聊、访客或判不明都只返回不可投，不写状态。供数只给资格、固定原句与落笔事实，不插消息、不做每日 / 同断档次数。`seamAllow` 只放行观隙正文。观隙的 `brief` 只读手写本与落笔事实，不再读花园条数、不附花园句、不写提醒标记；它不自动检索，不写手写本或帧库。`seam-state.json` 只留 `lastWriteSeen` / `lastWriteSource`。
- **花园与主动提醒的授权例外**：目前只有两项。① `示例房甲`：群世界且群号在 `seam.seamAllow` 里，或 private 混合场仍有点名群 ≥2 位具名说话人的旧式群房证据。② `示例房乙`：仅 private 会话、点名群有至少 1 位具名说话人的群信封证据、且该会话至少有 1 条 owner 入站条目。其他房间（含示例房丙）、群世界的示例房乙、未点名群、空名单、认不出群号或缺主人证据都拒绝；例外只经花园门，不等于其他出口或受众门放宽。花园工具（读 / 写）与重明的花园未读主动提醒走同一道花园门；`brief` 不再参与花园提醒。主人私聊的未读提醒标记用 `garden\state\<room>.remind`；走上述花园例外的用独立 `garden\state\<room>.remind.group-<sessionId>`（一天一次、不占主人当日标记，group 用于原有示例房甲群，其他走 groupException 的授权同样用独立 scope）。未授权、判不明、非真实用户轮或缺可写标记都不投，也不写标记。
- **其他入口**：`seam` 段整段缺失时 `enabled = rooms.length > 0`，段存在但没写 enabled 也看 rooms 是否非空，显式 false 才关。面板写路由要求 Host 为回环且同源（Origin / Referer / sec-fetch-site）；`wiring.adminAction` 强制 `__channel:'panel'`，不能借参数冒充 cli 或 tool；`scripts/admin.mjs` 默认 dry-run，`--confirm` 才真删。

## 7. 判定留痕（query_log.decision）

- 只对成功的 `find` 调用追加一条 JSON（列类型 TEXT，`v:1`）；其他动作该列 NULL。它不改变 `query_log.query` 的存法（开启日志时会存原句，旧记录仍可能敏感），也不动 `note`。理由只写结构化码、枚举、阈值/分数/计数：零原句、零查询词、零正文/摘录/标题、零条目或会话 id。旧列 `topIds` 独立存在，仍只作诊断，不参与本文的任何决策。
- 结构字段：`v / action / status / gate / flags / counts / reasons / hits`，`hits` 最多前 10 条且只留名次与数值/理由码。不是新指标，不改分、门槛或动作。阈值是本次按库规模生效后的值。
- 理由码（追加式）：`hit:accepted`；`empty:no-usable-hit`；`relaxed:accepted-below-min-score`；`weak-batch:coverage-below-hard-line`；`weak:gate-score-in-weak-band`；`weak:gate-score-below-min-score`；`weak:query-coverage-below-tag-floor`；`gate-score:missing`；`degraded:<code>`。
- 读法：`SELECT id, at, action, decision FROM query_log WHERE decision IS NOT NULL` 后解析 JSON。代码只用 `recentDecisionTraces(db,{limit})` 做只读筛选；面板 `buildState(...).db.decisions` 最多 20 条，diag 末尾最多 5 条码。旧行 NULL 不回填、不猜；新库建表带列，旧库通过一次性幂等 ALTER 补列。日志写入缺列时丢留痕仍记旧列，更老库退回六列写法。
- “三查”没有可定位的定义，本文不发明专属理由；上表只覆盖检索侧弱命中、放宽、覆盖率与降级的可复算理由。若日后给出定义，只可追加字段或码，不改已有语义。

## 8. 存储与治理承诺

- **原始留档**：正式 `collectRun/collectOne` 写入规范化底账前，自动把整份源字节按 SHA-256 内容寻址存入 `raw-archive/`；离线 `importAll` 同样留档。留档失败或它与冷存副本哈希不一致，该份不入库。元数据记 `RAW_CLEAN_RULE_VERSION`（规则变了须手动递增）；它只是规则标签，不是逐字节证明同源。默认保留 365 天，到期由人工预览并确认的 `prune` 处理，不静默删；同内容其他未到期会话仍引用时只失效到期版本，不删共享 blob。外部加密备份为 AES-256-GCM。日常回看与 state 永不回捞冷存思考原文；只有审计/恢复 reader 可读。
- **墓碑与彻底清除**：默认删除/撤回只立墓碑：读出口不再使用，但不是“不可恢复/彻底删除”。`erase-entry` 是另一条仅主人点名、先预览、再 `--confirm` 的彻底清除入口：清除账放在数据根外，`erasing/erased` 或账本损坏时恢复/演练入口拒绝；它清本地帧库相关字段、索引派生、侧车/recalls/块注、冷存思考、原始留档版本及重复治理相关账，并整表清 `query_log/usage_samples`（无可靠逐条归属，预览须说明）。不删宿主源，不保证擦掉手工/异地备份；旧备份不回溯改写，正式恢复/演练须先核清除账。
- **采集闸门与索引**：清除账命中的会话自动停采（`collectRun/importAll/reconcileOnStartup/rebuild-from-cold` 在写原始档、cold、thinking、帧库前均检查，命中零写，坏账 fail-closed；之后的新发言也不复活）。`onlySession` 不绕失败冷却，写库前失败也留冷却，failed 批按会话有界；索引仅对 SQLite 明确损坏且主库自身不健康时隔离，BUSY/LOCKED 不隔离健康库；索引重建只取 committed 且在同一写事务写水位。对账补录先留档并按真实 sha 校验；复制失败不覆盖旧 cold、不留假档。
- **查询日志**：`logging.queryLogEnabled` 默认 false（不写 query_log/decision），显式 true 才写；保留 `queryLogRetentionDays` 默认 30。开启后每次写新日志前只自动清“策略激活之后产生且已到期”的行；激活前旧行永不自动清，只可手动按预览确认清。清理 CLI 只动 `query_log`；`usage_samples` 独立且无自动保留期。关闭日志不删历史正文。
- **极短回看提示**：`features.recallHintEnabled` 默认 false；只有确认主人私聊、真实用户第一条进入轮最多一条，内容固定为（提示：想回看旧记录可调用 xh_suliu；不会自动查询。）。它不查库、不写心海库、不附原文/候选/分数/数量，关闭即卸载；该提示可能留在宿主会话记录里。
- **重明统一投递（日期时间、天气、节日节气、日记断档、花园未读）**：独立隐藏开关 `features.chongmingEnabled` 默认 `false`；只有显式设 `true` 才在启动时挂唯一 `agent/pre-step`，`ALL_FEATURES_ON` / `--features on` 不暗开。重明只处理 `payload.step === 1`、`decision.kind === 'enter'`、顶层且非子体 / 转交 / 侧会的轮次，统一编排五个来源并各自判定资格，重明自身不读库、不判受众、不新增工具。**日期时间行**要求已确认的主人私聊会话（`resolveTarget` 调现有受众判据），且 `claimed` 非空、最后一条是真实用户消息（`role: 'user'`、`source.kind: 'user'`）、claimed 中无任一 guest 消息；资格缺失或失败不投。行文本按 `paths.timeZone` 取本地日期时间（跨年窗口带年份），作为本轮临时 user 消息插在最后一条 claimed 之后，`source` 为 `{kind: 'plugin:xh-chongming', form: 'date-time'}`。每房间 / 无房桶每本地自然日最多一次；本次状态先成功原子写入 `chongming-state.json` 才注入；坏档、写失败或时钟倒退不投且不覆盖。**天气**与**节日节气**只随当天日期时间行获准投递（`dateAllowed`）出现，`source` 分别为 `{kind:'plugin:xh-chongming', form:'weather'|'festival'}`，日期被拦或状态写失败时二者也不投；天气另需 `chongming.weather.enabled` 不为 `false`、`chongming.weather.city` 非空且缓存可用，节日节气另需 `chongming.festivalEnabled` 不为 `false`。节日节气由本地静态表（2025–2040 年）按 `dateKey` 计算，清单为元旦、除夕、春节、元宵、清明、端午、七夕、中秋、重阳、国庆 + 二十四节气；清明当天只报节日，同日合并为 `节日：X；节气：Y`，同日多节日按清单顺序顿号合并，表外 / 非法日期 / 无事件留空，不联网。**观隙日记断档提醒**由 `lib/seam/gap-source.js` 供数：要求 `seam.enabled`、`seam.gapReminderEnabled` 未显式设 `false`（默认 `true`，只认布尔 `false` 关闭；只关这一源，不影响 `xh_seam` 工具或其它来源）、`adapt.ownerPrivate(sessionId)===true`、房间归属、新会话闸、日记 / 账本落笔日与 `thresholdDays`；原句固定为「（提醒：日记几天没写了。写不写都行，写点感受、情绪、想法就好，别写成账本。）」，`source` 仍为 `{kind: 'plugin:xh-seam', form: 'seam-reminder'}`。同一房间每天至多一次、同一断档最多两次；这些计数由重明管，不由观隙自己插消息。**花园未读**由 `lib/garden/remind.js` 只读探针与本屋标记供数：需 `garden.path` 非空、`garden.unreadReminderEnabled` 不为 `false`、真实用户轮（`claimed` 非空、最后一条为真实用户、无访客）、花园门放行（主人私聊或授权群例外，含授权群）；原句为「花园有 N 条新的。」（N=板上最大号 − 本屋 read state 最大号），`source` 为 `{kind:'plugin:xh-garden', form:'unread'}`。仅在本轮确认会投递时由花园写 `{boardMax,date}` 标记（主人 `garden\state\<room>.remind`；授权群独立 `.remind.group-<sessionId>`），写标记失败只移除花园句；一天一次按 scope、同一批只报一次，不动 read 的 state、不改 `query_log`。`brief` 不再附花园提醒。**顺序与状态**：同一轮固定 日期时间 → 天气 → 节日节气 → 日记断档 → 花园未读；有日期时整组插在最后一条 claimed 之后，无日期时日记 / 花园插在最后一条属于 claimed 的消息之后（找不到或 claimed 为空则末尾）；不改 system、不改历史、不重排、不改原数组。`chongming-state.json` 为 v2，含 `dateLine`（房间 / 无房桶到日期）与 `diaryGap`（`gapKey / lastReportDate / reportCount`，最多 2），不含正文、会话号或查询；日记源写状态失败仍可投一次（不覆盖坏档），日期源严格，坏档时日期 / 天气 / 节日 / 日记不投且不覆盖，但花园未读仍可独立投。重明关掉则五个来源都不投，`xh_seam` 的 `books / gaps / brief` 与 `xh_garden` 工具照常。不查帧库 / 索引 / 账本、不写 query_log / 诊断记录；回看提示仍由独立 `recallHintEnabled` 控制；提示可能留在宿主会话记录中。
- **确认折叠**：`duplicate-actions.json` 是主人逐组确认的阶段 C 账本；没有确认规则不生效，确认可撤回，不删除原文。完全重复以外的近重复、矛盾、过时尚未处理。

## 9. 版本对齐与已知边界

1. `status` 六码与 `ok/text/note/hits/total` 等既有字段向后兼容；新状态只追加，旧调用方可以忽略未知码。`partial` 在实现前不会出现，`invalid` 不计入面向用户的状态统计。
2. 判定留痕 `v:1`；新码/新数值字段只追加，不改旧码含义。改已有动作默认结果（无新参数的召回、排序、分页、过滤语义）、删字段或改状态码含义时需 bump 版本；只加可选字段或码不 bump。
3. 回归入口为仓根 `npm test` / `node --test`；运行环境和当前计数只在 [development.md](development.md) 的「测试」节维护。未装 `lib/seam`、缺 7zr/7z、文件系统不支持 junction/hardlink 时对应用例条件跳过，跳过不算通过；符号链接等不宣称在本环境已覆盖。
4. 检索公式与 BM25 口径不变，身份权重等可调旋钮见 [setup.md](setup.md)；不新增向量检索或 embedding（元数据键只是预留，不生成、不检索）。`partial` 尚未实现；不自动确定真实重复组，不自动确认真实折叠、回标注入或物理清除。
5. 已知边界：无痕、全域物理擦除、防直接手工覆盖旧库、自动定位任意异地备份、全自动到期删除都不承诺。`find` 慢路/降级仍能出结果；`degraded` 不是 `unavailable`。受众、可见性门与房间控制只防误用和常规越界，不是多用户平台级安全边界。
6. **文档只写当前口径**：`README.md` 与 `docs/*.md` 只描述当前最新行为、配置与默认值；历史批次、旧版本对比、旧迁移过程、日期进展和已无实现的功能说明一律不写回这些文档，改动与更新历史统一只记入 `CHANGELOG.md`。配置模板须对齐当前 `DEFAULTS`；新契约变更同时更新本文对应现行章节与 CHANGELOG。使用说明与配置看 README 的文档导览（装配、动作、开关与命令分别在 `docs/setup.md`、`docs/tools.md`、`docs/cli.md`），存储生命周期看 [memory-boundaries.md](memory-boundaries.md)。

## 10. 中枢架构与依赖边界（当前）

- **入口**：`package.json` 的 `main` 与 `exports "."` 指向 `lib/zhongshu/index.js`，只保留 `./client`（`lib/zhongshu/ui/client.js`）与 `./package.json` 两个额外出口。宿主、工具、钩子、日志与启停时序都只从中枢进入。
- **契 / 门 / 启**：`lib/zhongshu/contract.js` 只做纯形状校验与错误问题码，不导入模块、不做 IO、不判权限；`lib/zhongshu/gate.js` 是唯一直接接宿主 `ctx` 的注册适配层，负责 `agent/pre-step`、`session/event`、`ctx.tools.register`、面板路由与停用（`ctx.effect` / `ctx.on('dispose')`），注册失败返回 `{ok:false, reason}` 不抛；`lib/zhongshu/engine.js` 是启，`apply(ctx, config)` 经 `createGate(ctx)` 装配各业务模块的 handler / 工具定义并注入适配器。模块自身不直接接宿主。
- **业务模块分工**：
  - `lib/zhongshu/`：宿主唯一入口、契约与装配；`ui/panel.js` / `ui/client.js` 只做门侧界面与路由适配，库统计与设置写入走业务公共入口，不直接碰库。
  - `lib/store/`：归藏（zàng），唯一写数据的地方。公共入口 `store/index.js` 窄口显式转出；本体 `raw/`（原文库与手写本库），户枢 `hinge/`（intake → process → derive → serve，含对账与自动采集编排），另有原始留档 `raw-archive.js`、采集 / 手写本同步包装 `collect.js`、供外部模块使用的冻结端口 `hub-port.js` / `aux-ports.js`，以及配置 / 状态 / 设置读取等。
  - `lib/hub/`：溯流主目录。入口 `hub/index.js` 的 `recall()`、源适配、地基 `scan/base.js`（不依赖索引的原文表全扫）、泛召路 `find`、精确路 `quote`、受众与出口；`tool.js` 承载 `xh_suliu` 工具定义与执行体、面板管理动作路由与查询日志指纹；诊断记账经端口交归藏，默认不写。
  - `lib/governance/`：治理账目录。公共入口 `governance/index.js` 显式转出 `isSessionErasureBlocked` 与 `readApprovedFoldRules`；含清除账、证据账、`duplicate-actions.js`、`dsh-session-slice.js`，以及仅测试或脚本用的治理实现。`erasure-ledger.js` 不引用原始留档；`duplicate-actions.js` 只在此处。
  - `lib/seam/`（观隙）、`lib/garden/`（花园）、`lib/chongming/`（重明）是可选附属 / 轻投递模块，各自有 `runtime-port.js`，不直接依赖 hub / store；观隙无 SQL，花园只读写明文留言板，重明不读库、不读账本、不新增工具。
- **依赖与端口**：业务模块只引用自身子树与契，跨模块能力由启在挂载时注入端口；`hub` 经 `hub/store-port.js` 的稳定包装调用归藏，`seam` / `garden` / `chongming` 经 `store/aux-ports.js`、`hub/aux-ports.js` 与各自 `runtime-port.js` 取能力。端口对象校验必需分组 / 函数，同一对象幂等，完整新对象可替换（热重载重新绑定），缺分组 / 缺函数拒绝，未配置明确报错、不静默回退。过渡白名单 `test/zhongshu-dependency-allowlist.json` 为 `entries: []`、`maxEntries: 0`，只减不增；`test/zhongshu-architecture.test.mjs` 覆盖静态 `import`、动态 `import()`、`export ... from` 与 `new URL(..., import.meta.url)` 入口，确认无跨模块深层引用、无跨模块环。
- **显式注入的治理能力**：清除检查器 `isSessionErasureBlocked` 与折叠规则加载器 `readApprovedFoldRules` 由启或调用方注入，归藏 / 溯流不直接依赖治理账。有 root 与 sessionId 但检查器未注入 / 非函数 / 抛错时一律拦截（fail-closed）；loader 缺失 / 抛错 / 返回非数组时不折叠、不抛；账本缺失、损坏、成员变化仍 fail-closed、不缓存规则。
- **settings 与覆盖层分源**：`features` / `custom` 只认 `$DSH_HOME/state/dsh-fish-xinhai/settings.json`；`cordis.patch.yml` 里同段被忽略，启动时把缺失键迁入 settings（已有键优先，迁移前留备份）并提示。其余配置是 patch 部署默认 + settings 覆盖。统一纯读口 `lib/store/settings-read.js` 纯同步、不写盘不缓存，按调用方选择 `strict` / `lenient`；缺档视为空覆盖层，成功读取统一剥除已退役键。运行时遇到已存在但读不了 / 坏 JSON / 非对象的 settings：按部署默认启动，在面板 `settings` 快照与「降级 / 提示」行明示原因和未生效的覆盖项；写路径脚本直接退出 1，不打开 / 不写目标库。
- **脚本路径口径**：默认路径按 显式参数 → `DSH_FISH_HOME` / `DSH_HOME`（trim，全空白视为未设）→ `~/.dsh-fish` / `~/.dsh`。`duplicate-action` 的缺省账本随解析后的库目录；`block-note-build` 的 `--db` / `XINHAI_DB` 优先；`recall-benchmark` 的 settings 跟随 `DSH_HOME`。只读命令宽松告警，写命令严格 fail-closed。
- **热重载与提示口径**：观隙 / 花园 / 重明的公开端口和各类 `configure*Port` 支持完整新端口替换；清除 / 墓碑 / 索引重建 / 留档失效等路径保持 fail-closed 与可重试语义。重明日期行严格（状态先写成功才投），天气 / 节日节气候随日期行成功当次投递，日记断档提醒写失败仍投一次但不覆盖坏档，花园未读须标记写成功才保留；坏 `chongming-state.json` 时不投日期 / 天气 / 节日 / 日记但花园可独立投。天气刷新只在后台启动 / 重载 / 30 分钟定时执行（20 秒超时），pre-step 不联网只读缓存；缓存、提醒、上下文与日志不含城市原文、URL 或坐标。
- **测试隔离**：`npm test` 无条件使用一次性临时 `DSH_HOME` / `DSH_FISH_HOME`，不读写本机现役 settings 与数据根；`test/smoke.test.mjs` 自己固定临时状态目录，并在清理 `settings.json*` 前校验目标位于本次临时目录内；`test/test-isolation.test.mjs` 覆盖父环境带 sentinel 变量时的隔离回归。当前全量计数只在 [development.md](development.md) 的「测试」节维护。
