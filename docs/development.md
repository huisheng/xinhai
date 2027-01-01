# 开发参考

> 目录分层、存储与索引口径、规模预期、测试与运行要求。

## 模块与口径

### 分层结构

按分区落位：`zhongshu/` 是中枢（宿主唯一入口，`package.json` 的 `main` 与 `exports "."` 指向 `lib/zhongshu/index.js`），内部分契 / 门 / 启：`contract.js` 只做纯形状校验（无导入、无 IO、不判权限）；`gate.js` 是唯一直接接宿主 `ctx` 的注册适配层（`ctx.on`、`ctx.tools.register`、路由与停用）；`engine.js` 是启，只做配置、开库、装配、启停，并从各业务公共入口注入适配器、把 handler / 工具定义交门登记；`ui/panel.js` 与 `ui/client.js` 是门侧界面与路由适配，库统计与设置写入走业务公共入口，不直接碰库。`store/` 是「归藏」（zàng）模块（公共入口为 `store/index.js`；本体＝原文库 `raw/`，户枢＝`hinge/`，含启动对账与自动采集编排；原始留档 `raw-archive.js`、采集 / 手写本同步包装 `collect.js`、面向溯流的冻结端口对象 `hub-port.js` 与面向观隙 / 花园 / 重明的冻结辅助端口 `aux-ports.js` 归这里；度＝`config.js` / `state.js` / `settings.js` / `settings-read.js`（本机 settings 纯读口，严格/宽松模式与统一剥除退役键）及账本配置/状态等；唯一写数据的地方）；`governance/` 是治理账目录（`index.js` 为公共入口，显式转出 `isSessionErasureBlocked`、`readApprovedFoldRules` 与基准抽检 `benchReviewView / drawBenchReviewBatch / judgeBenchReview / undoBenchReview`；`erasure-ledger.js`、`evidence-ledger.js`、`duplicate-actions.js`、`bench-review.js` 等；`erasure-ledger.js` 不引用原始留档，失效器由调用方注入；`duplicate-actions.js` 只此一处；基准抽检反馈账只写本机数据目录、原卷只读、损坏 fail-closed；归藏 / 溯流不直接依赖治理账，清除检查器、折叠规则加载器与面板抽检路由由启或调用方注入）；`hub/` 是「溯流」主目录（入口、源适配、召回与排序、受众、出口；内部以「地基」＝`scan/base.js` 不依赖索引的原文表全扫托底，上走「泛召路」＝`find` 的索引召回与排序、「精确路」＝`quote` 原话直查，不进 `find` 排序；默认不写账，显式诊断开关开启时经 store 账本记诊断；`tool.js` 承载 `xh_suliu` 工具定义与执行体、面板管理动作路由与查询日志指纹；`store-port.js` 是溯流对归藏的唯一稳定端口（按命名空间委托 `getStorePort()`，纯规则、配置 / 度、只读有状态与写库 / 编排能力均经此，不直接 import store；端口由启在 `apply` 开头用 `HUB_STORE_PORT` 注入，未配置明确报错；同一对象幂等，完整新端口可替换（热重载重新绑定），缺分组拒绝）；`seam/` 是可选附属「观隙」（`brief` 只读手写本，不再附花园句）、`garden/` 是可选附属「花园」（只读写房间外一块明文留言板，无 SQL、不碰库；未读资格 / 标记由重明主动投递时调用）、`chongming/` 是重明统一投递（日期时间行、天气、节日节气、观隙日记断档与花园未读；不读库、不读账本、不新增工具；天气缓存独立、只在后台刷新）；三者各有一个 `runtime-port.js` 运行时端口，由启在挂载前注入 `aux-ports` 能力，未配置明确报错、不回退直接依赖。数据只往 `store/` 写；`hub/` 不直接写库（诊断记账经 `store/` 账本，默认关、显式开才写）；`seam/` 取数经 `hub/`，配置与落笔状态经 `store/` 端口。过渡白名单为 **0 条**（`test/zhongshu-dependency-allowlist.json` 的 `entries: []`、`maxEntries: 0`，只减不增）；宿主只从中枢进入、契无业务导入、业务模块只引用自身子树，跨模块能力由启注入端口（契只由门用于注册形状校验），跨模块依赖无环；`.bak-*` 旧备份与旧转发口均已清出仓库。中枢方案的依赖与验收口径见 `docs/contract.md` §10。**「归藏」指整个 `store/` 模块，不单指 `raw/`；「中枢」指 `lib/zhongshu/` 这个宿主入口与注册装配层，不是第二条检索总线、也不指 `lib/hub/`；「重明」是轻投递层，现投日期时间行与观隙日记断档提醒（默认关），花园提醒与回看提示不并入；「流痕」是心海所记之物的统称，不是模块。** 本文统一用「房间」指房间配置及其目录范围（代码键名 `rooms[]`、`workspace.*`、`allWorkspaces`、字段 `cwd` 保留不变）。

> 目标是 `启 → 门 → 业务模块 → 契`：中枢负责契约与装配，业务模块只引用自身子树与契，跨模块能力经启注入端口。以下目录与状态即当前代码。

```
lib/
  zhongshu/                      中枢：契 / 门 / 启（宿主只从这里进入）
    index.js                     公共入口：只转发 engine.js
    contract.js                  契：纯形状校验（无导入、无 IO、不判权限）
    gate.js                      门：唯一直接接宿主 ctx 的注册适配层（钩子、工具、路由、停用；转出面板辅助）
    engine.js                    启：只做配置、开库、装配、启停；注入适配器并交门登记 handler / 工具定义
    ui/                          门侧界面与路由适配（不直读库、不注册宿主）
      panel.js client.js         面板后端（统计 / 设置走业务公共入口）与前端 bundle；client.js 内以标记块整段引入 fish 共享控制台外壳（DSH 客户端每包只登记单入口，同包 chunk 需构建链登记，心海无构建链不拆文件；块内不写业务，随 fish 整段同步）
  store/                         归藏模块（唯一写数据的地方）
    index.js                     归藏公共入口：窄范围显式转出配置 / 开库 / 索引 / 采集服务 / 原始留档 / 对账与自动采集调度 / 归藏端口
    hub-port.js                  面向溯流的冻结归藏端口（rules / config / state / watermark / index / diagnostics / serve / books / db / ledger / gc / hinge / intakeBooks / bookDates / pathGuard）
    aux-ports.js                 面向观隙 / 花园 / 重明的冻结辅助归藏端口（SEAM / GARDEN / CHONGMING_STORE_PORT）
    collect.js                   采集与手写本库同步包装（群聊写库门、结果文案与收尾；宿主注册不在这里）
    raw-archive.js               原始留档：独立、不可变、按整份源字节内容寻址（不并入 frames.db）
    config.js                    DEFAULTS、resolveConfig、路径推导、认房 roomOfCwd
    state.js                     库状态、面板库计数与 seam-state.json 落笔事实/旧计数迁移读写
    ledger.js                    recalls / usage_samples / open_rank 账
    log.js                       query_log 查询日志
    index-file.js                index.db 路径与 attach
    raw/                         原文库（归藏本体）
      db/db.js db/schema.js db/atomic.js   帧库连接、schema（user_version=5）、原子写（批次落库在 hinge/process/ingest.js）
      books.js provider.js       手写本库读写、档案来源门面
    hinge/                       户枢：intake → process → derive → serve
      index.js                   按序串四段；gc.js 旁路
      auto-collect.js            三路自动采集调度（由启调用、经门注册 session/event）
      reconcile.js               启动补漏对账（由启调用）
      intake/                    会话发现、冷存、渠道、批次计划、桥历史、手写本收录、清除闸（import-all 已并入 lib/store/hinge/index.js）
      process/                   v4 解析、身份/场景、组壳、改写、昵称反查、冷存思考、zstd、ingest
      derive/                    归一/切词/实体/三元组、entry 与 writer、索引 meta/水位/重建、块笔记、落笔日期
      serve/                     lite / books / struct 只读事实口
  governance/                    治理账（档案锁 / 清除账 / 证据账 / 重复确认账）
    index.js                     治理公共入口：isSessionErasureBlocked / readApprovedFoldRules
    duplicate-actions.js         重复治理阶段 C 操作账（只此一处）
    erasure-ledger.js evidence-ledger.js evidence-ledger-safety.js dsh-session-slice.js
  hub/                           溯流主目录（默认不写；诊断记账经 store 代写）
    index.js                    recall() 唯一入口 + gateSource 入口真值表 + configureHubStorePort 公共装配
    store-port.js               溯流对归藏的唯一稳定端口包装（不直接 import store；未配置明确报错）
    aux-ports.js                 面向观隙 / 花园的冻结辅助溯流端口（SEAM / GARDEN_HUB_PORT）
    tool.js                     xh_suliu 工具定义与执行体、面板管理动作路由、查询日志指纹
    sources/                    chat / books / struct / lite 四源适配
    scan/                       base.js 地基（表扫，索引作加速器）+ fast.js 候选召回 + exact.js 打分 / 门槛 / 排序 / 折叠 / 摘录等
    text/                       query / pairs / reldate / generic-terms / negation / quote / time-anchor
    audience.js session-world.js  受众门与公开世界入口；session-world.js 是纯计数规则（多数/渠道优先/场次兜底/冲突取严）
    actions.js action-find.js action-quote.js action-params.js action-admin-review.js action-read.js action-list.js action-sessions.js action-scope.js action-state.js access-gate.js evidence-format.js report.js  动作入口与分发、find 检索与证据摘录、quote 原话入口、共用参数与范围辅助、主人侧管理/复核与运维动作、read/read --block 回看、list 目录视图、sessions 会话目录、共用作用域统计与同步台账、state 状态与总览、访问/可见性门、证据判定/文案与展示辅助、体检三账
    usage.js budget.js benchmark.js
  seam/                          观隙（可选附属；无 SQL；写 seam-state.json 落笔事实；提醒钩子由重明统一挂）
    index.js adapt.js gap-source.js actions.js recall-hint.js runtime-port.js   入口 / 适配 / 断档供数 / 四动作 / 回看提示 / 运行时端口
  garden/                        花园（可选附属；无 SQL、只读写 garden.path 明文板；未读提醒由重明主动投递）
    index.js                     工具 xh_garden 定义 / 模块句柄（注册由启交门）/ 输出渲染；probeReminder / commitReminder 供重明调用
    runtime-port.js              运行时端口（经启注入取归藏配置与受众能力，不直接 import hub/store）
    config.js                    只认 garden.path 与 garden.unreadReminderEnabled 的配置解析 + rooms 归一
    actions.js                   房间 + 主人侧私聊门；read / write 分发
    board.js                     正文规范化、行解析、state / .seq / .lock 读写
    remind.js                    主动未读提醒：N 计算、日限 / 同批去重、只读探针与标记提交（重明投递前）
  chongming/                     重明统一投递（无 SQL、不读库；只在显式开启时由门挂唯一 pre-step）
    turn.js                      共享轮次纯判定（顶层会话、非子体 / 侧会、访客、真实用户轮）
    clock-source.js              只读时钟事实（系统时钟 + paths.timeZone）
    runtime-port.js              运行时端口（经启注入取归藏路径校验）
    date-line.js                 日期时间行文案、资格与触发纯判定
    festival.js                  2025–2040 节日 / 节气静态表与当日成句（无依赖、无 IO）
    weather.js                   天气 WMO 表、缓存校验与三档成句、Open-Meteo 后台刷新器（不存城市原文）
    state.js                     独立 chongming-state.json v2 投递闸（日期桶 + 日记断档计数）
    index.js                     五源统一 handler 编排（日期→天气→节日→日记→花园）、状态写入（宿主注册由门完成）
scripts/                         命令行脚本（导入、备份、重建索引、迁移、基准等）
test/                            纯函数单测与回归测试（现行口径见本文「测试」节）
```

### 存储与索引口径

- **冷热分层**：SQLite 帧库；身份字段、侧车占位行、规则版实体、结构化日期落库；冷存不进首轮索引。
- **索引库**：词项 / 三元组 / 实体 / 块笔记与索引元信息在独立 `index.db`（与 frames.db 同目录）；写序「先原文、后索引」，水位 `indexedThrough`；索引缺 / 旧 / 版本不符 / 忙时走表扫描慢路并标 `degraded`，`scripts/rebuild-index.mjs` 可整库重建后回快路。
- **检索口径**：BM25 + CJK 切词；停用功能字（虚词 / 代词 / 高频泛动词）入库侧不进倒排、查询侧不进候选；实体 person 剔角色泛称 / 编号 / 残片。外人侧受众先按会话世界判群，查询 SQL 与后滤共用群证据门（显式 GE 或从未出现 GE 的纯 `frames.scene=group` 老会话），主命中、上下文与邻接一律用同一 `guestVisible` / `entryVisible` 判据，不把单条 `f.scene=group` 当作所有出口的唯一门槛。
- **房间目录墙**：目录经 `normalizeCwd` 归一（反斜杠转斜杠、去尾斜杠、Windows 小写）；默认按**精确等值**匹配当前目录（`f.cwd = ?`，非 LIKE 包含）。主人侧配置 `workspace.allowlist` 后，名单前缀按树下匹配（等值或 `prefix/%`）一并纳入；**例外：会话 cwd 落在配置房间内时按房间收紧**，只取本房间 cwd 前缀树下，不叠加全局 allowlist，且不认 `allWorkspaces` 跨区（见 [setup.md](setup.md)）；采集侧另有独立前缀白名单 `collect.scope`，两者各管各的。
- **索引口径**：`toolRefs`、`thinking` 只落帧级 / 条目元信息，不切词进 `terms` 倒排；reasoning 原文按会话落 `cold/<sessionId>/reasoning.jsonl` 冷存，`entries.thinkingRef` 存相对指针，原文不进正文列与倒排。
- **撤回标记**：`tombstone` 列读时自过滤；解析层预留撤回识别口（`deleted/recalled/withdrawn/removed/revoked` 字段或撤回类事件 type 命中即写碑、不进倒排）。当前 v4 流水不带撤回信号、宿主不推撤回源，识别分支空转，不自行产生墓碑条目；不用桥侧信号补落碑（自用接受，见边界文档）。
- **改稿覆盖**：`surfaceOp.replace`（`startSeq`/`endSeq` 闭区间）标记新稿覆盖旧 seq 区间；落库时同 seq 改稿归并一行并清旧词项 / 实体 / 侧车，区间内在库旧条目打墓碑清派生，找不到旧条目的 seq 跳过；append 消息不受影响。

### 规模预期与倒排边界（观察项）

- 当前切词口径：CJK 实词单字 + 相邻双字滑窗全量入倒排（高频功能字 / 虚词 / 代词已由停用集剔出），拉丁 / 数字整词保留。词项行随条目近似线性增长——千条级库已达十万量级词项行；条目到万条级时倒排行与检索耗时会同步抬升。
- 字符三元组预存：正文三元组入库时算好存 `trigrams` 表；索引健康时直接对已水合候选正文内联算覆盖率，不再查三元组大表、不建逐候选集合，也不占检索预算。含代理对码元或替换符 U+FFFD 的查询走预存表路径，保证口径一致；索引缺失仍按原慢路降级。每条多存一份三元组行，数量随正文长度线性涨（长文约为字符数−2 个三元组），与 `terms` 词项倒排分开存，不重复计词频。
- **条目引用整型化**：`terms.entry` / `trigrams.entry` 存 `entries.rowid`；存量库首次打开自动迁移（`migrateTermEntryToRowid`），体积要显式 `--vacuum` 才回落。
- 这一项**列为观察，不提前压召回**：万条级库先按实测跑检索性能基线（候选数 / 命中数 / 单查耗时，沿用 Recall 基准框架复测），不在候选池、门槛或切词口径上先行收紧。
- 后续评估方向（库量上来、实测确有压力再动，改动前先看基线）：单字另走一路（不进主倒排、或作低权重旁路）、低频词按 df 截断；当前取向仍是信得过、可回规范化记录、边界明示优先于单纯命中与速度，不为速度或命中牺牲权限、来源或弱证据说明。

### 测试

`npm test`（`node --test test/`）。当前测试运行与全量计数以本节为准。会话布局见 [setup.md](setup.md)，入库前拦哪些 / 不拦哪些见 [filter-rules.md](filter-rules.md)，对外动作 / 状态码 / 过滤 / 判定留痕与存储边界见 [contract.md](contract.md)、[memory-boundaries.md](memory-boundaries.md)；其中：

- **`test/upstream-contract.test.mjs`（契约试纸）**：上游四类事件解析、守卫拒放、工具面不缩水、channel 路由四条。**每次 DSH 或 `@ssamurias/dsh-fish` 升级后先跑它**——版本号钉不住上游改口径，这只试纸能。
- `test/panel.test.mjs`：面板后端——白名单放行 / 焊死项拒收、两层深拼、回环主机与写操作同源校验、覆盖层删键回落、只读快照计数与脱敏、按配置默认键推导的可写路径白名单校验、`/bench` 抽检路由与同源门、未 inject 时经 `ctx.get` 取 webServer（不走 Cordis 代理报错路径）并显式要求认证。
- `test/client.test.mjs`：面板前端契约——IIFE 注册、factory 产物注入与组件、端点路径、zh/en 字典键一致、`plugins.bundle.config` 与 `settings.section` 双入口注册、fish 共享控制台册子只登记不抢槽位。
- `test/bench-review.test.mjs`：基准抽检治理账——分层随机、抽题 / 判题 / 撤回 / 重抽、导入判决不参与撤回、坏账 fail-closed、全部审完不空转、坏卷与非法参数拒绝。
- `test/garden-remind.test.mjs`（5 条）、`test/chongming-festival.test.mjs`（2 条）、`test/chongming-weather.test.mjs`（5 条）：花园主动未读探针 / 标记提交、授权群独立 scope、真实用户轮与坏状态隔离；重明五源顺序（日期→天气→节日→日记→花园）、各源开关与状态写失败严格 / 宽容；节日节气表 2025–2040 与清明只报节日、多节日排序；天气 WMO 映射、缓存三档（60 分钟 / 24 小时 / 跨日）、城市指纹、后台刷新 / 重载 / 停时与不泄露位置。
- `test/chongming-date-line.test.mjs`（7 条）、`test/chongming-boot.test.mjs`（1 条）、`test/seam-gap-source.test.mjs`（7 条）与 `test/chongming-diary-gap.test.mjs`（7 条）：重明日期时间行的时钟 / 跨年 / 资格负例 / 状态闸 / pre-step 注入；观隙断档供数的资格、落笔事实与固定原句；重明统一投递的顺序 / 每日一次 / 同断档上限 / 旧状态迁移 / 写失败宽容与严格 / 独立开关。
- `test/zhongshu-adapter.test.mjs`（5 条）与 `test/zhongshu-architecture.test.mjs`（3 条）：契纯形状校验、门注册与失败原因、webServer 晚就绪时由门内 `ctx.inject` 补挂路由与拆除、启/门/业务模块适配器边界、入口收拢；依赖守卫（永久边界 + 过渡白名单 `test/zhongshu-dependency-allowlist.json` 精确匹配、只减不增）。
- `test/zhongshu2-erasure-injection.test.mjs`（2 条）：彻底清除的原始留档失效器未注入 / 抛错时 fail-closed（记录停 `erasing`、重试后收口），以及 CLI 显式注入后确实使原始留档失效。
- `test/zhongshu3-governance-injection.test.mjs`（4 条）：归藏清除闸未注入检查器 fail-closed、注入真实清除账后只拦在案会话；`reconcileOnStartup` 透传检查器；`createCollectService` 注入行为；折叠规则加载器在面板通道与 `apply/adminAction` 的注入生效，坏加载器不折。
- `test/zhongshu4-hub-store-port.test.mjs`（6 条）：归藏端口未配置明确报错、非法端口拒绝；同一对象幂等、完整新端口可替换（热重载重绑）、缺分组拒绝、端口对象冻结；纯规则包装委托归藏唯一实现且顶层导入不提前读端口；配置与度包装同源、按库规模计算；只读有状态能力走原实现；写库与编排能力经端口且 `blocknote` 不再转出写口。
- `test/zhongshu5-aux-ports.test.mjs`（4 条）与 `test/zhongshu5-aux-ports-unconfigured.test.mjs`（1 条）：观隙 / 花园 / 重明运行时端口对象冻结、与 canonical 函数同源、完整新端口可替换（热重载重绑）与缺函数拒绝；未配置明确报错；三类包装委托各自端口；架构守卫确认旧 `hub/world.js`、`hub/audience-ctx.js` 转发口已删除。
- `test/script-path-env.test.mjs`（2 条）、`test/script-cli-settings.test.mjs`（3 条）与 `test/script-settings-read.test.mjs`（3 条）：本机脚本统一认 `DSH_FISH_HOME` / `DSH_HOME`（trim、显式参数优先、无 env 回落旧默认）；写路径坏 settings fail-closed 不建库、只读命令告警回退；settings 纯读 helper 的严格/宽松读法、退役键剥除、缺档语义、`FileStore` 读/写剥键与报告/基准脚本共用。
- 当前全量 **1186 条，1186 过 / 0 失败 / 0 todo**。运行 `npm test`（`node --import ./test/isolate-dsh-home.mjs --test`；测试进程无条件使用一次性临时 `DSH_HOME` / `DSH_FISH_HOME`，不读写本机现役 settings）；涉及「今天 / 昨天」的用例一律锚到当天正午，跨零点跑也不会翻车。历次改动和计数沿革见 [CHANGELOG.md](../CHANGELOG.md)，当前数字只在本节维护。
- **环境条件跳过**：当前本机全量 0 skip。换环境后，未装 `lib/seam` 的附属用例、缺 `7zr/7z` 的异地演练用例、文件系统不支持 junction/hardlink 的相应用例可能条件 `skip`——它们不算通过，跳过数随环境而异。

### 运行要求与测试钩子

- 依赖 Node 内置 `node:sqlite`，需 **Node ≥ 22.5**；模块在函数内按需加载，版本不够或缺模块时插件走静默降级，不会顶层加载失败。
- `package.json` 的 `engines` 只在包安装环节被读取，**Electron 宿主不会读它**；装到内嵌 Node < 22.5 的宿主时，`node:sqlite` 加载失败、帧库不可用，插件仍能加载但检索 / 采集口降级，日志 warn 会提示版本原因。
- 帧库带 schema 版本（`PRAGMA user_version`，当前 **v5**）；打开旧库时 v2/v3/v4 自动增量迁移到 v5（补通道列、倒排行号化，旧行 `channel` 留 NULL），更高或无法识别的版本拒绝打开并提示重建。`resetDatabase(path)` 提供清库重建入口（删 db 及 `-wal`/`-shm` 后重建表）；迁移结果挂在返回 store 的 `migration` 字段上。
- `vacuum(store)` 手动收缩帧库（回收墓碑 / 删除后的空闲页）；VACUUM 整库重写，不自动跑，`gc` 连带删条目后按需调用。`gc` 动作可清冷存副本、并在主人显式 `withEntries:true` 时连带删库内旧条目；**按保留期自动淘汰库条目**的策略未定，自动档只清冷存、不删库条目，其余冷热淘汰入口待策略落地后再接。
- 装配时可经 `config.openStore` 注入自定义建库函数，便于测试模拟「库不可用 / 临时库」；不传则用内核默认 `openDb`。
