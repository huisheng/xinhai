# 更新清单（CHANGELOG）

0.x 阶段小步迭代；改动按「新增 / 修复 / 健壮性 / 测试」归类。阈值与权重随本机自用库实测更新，并在条目里注明单机口径，不是通用标定。

## [未发布] — 2027-01-01

### 文档：README 补入名字的立意与职责与卷尾语（2027-01-01）

- **改动**：`README.md` 顶部按《心海理念总纲》补入精简版「名字的立意与职责」段（心海、归藏、本体、户枢、度、溯流、地基、观隙、花园、重明、中枢、流痕）与「合起来看」，文末补总纲卷尾语；不改代码、配置、测试与行为。

### 开源公开：仓库公开前脱敏（2027-01-01）

- **公开口径**：`README.md`、`docs/setup.md` 的「私有备份库」改为「公开源码仓库 / 公开源码库」；仍不上 npm、不打公开 release，真实数据与配置不入库。
- **当前树脱敏**：示例房名替换为「示例房甲 / 示例房乙 / 示例房丙」，成员称呼、群号、会话号片段、本机用户名改为占位示例；同步更新 `docs/contract.md`、`docs/tools.md`、`docs/setup.md`、`CHANGELOG.md`、花园源码注释、`lib/seam/adapt.js` 注释与相关测试夹具；不改业务规则。

### 新增：重明三期——花园未读主动投递、节日节气与当前天气（2027-01-01）

- **3a 花园未读并入统一主动投递**：`lib/garden/remind.js` 把旧 `buildGardenNotice` 拆为只读探针 `probeGardenNotice` 与提交 `commitGardenNotice`，由 `lib/garden/index.js` 的 `probeReminder / commitReminder` 供重明调用；花园未读不再仅在 `xh_seam` 的 `brief` 成功结果后追加，`lib/seam/actions.js` / `seam/index.js` 的 `gardenNotice` 接线与 `appendGardenNotice` 移除，两条路径不并存。重明唯一 `agent/pre-step` 在真实用户轮（claimed 最后一条为真实用户、无访客）投递主人私聊或授权群（示例房甲点名群 / 示例房甲 private 兼容、示例房乙 private 例外）的未读句「花园有 N 条新的。」，授权群仍用独立 `garden\state\<room>.remind.group-<sessionId>` 标记，不占主人当日标记；未授权、坏标记、非真实用户轮不投。新增独立开关 `garden.unreadReminderEnabled`（默认 `true`，仅显式布尔 `false` 关，不影响 `xh_garden` 工具）；重明确认投递前才提交 `{boardMax,date}`，提交失败只撤回花园句，不影响其它来源；不改 `read` 的 state、不新增闹钟。新增共享轮次纯判定 `lib/chongming/turn.js`（顶层会话、非子体 / 侧会、访客、真实用户轮）。`test/garden-remind.test.mjs` 重写为 5 条，`test/round5-access.test.mjs` 改走探针 / 提交并断言 `brief` 不再带花园句。
- **3b 节日节气并入统一投递**：新增 `lib/chongming/festival.js`，无依赖、无 IO、纯本地静态表覆盖 2025–2040 年，含元旦、除夕、春节、元宵、清明、端午、七夕、中秋、重阳、国庆 + 二十四节气；清明当天只报节日，同日按「节日在前、节气在后」合并为 `节日：X；节气：Y`，同日多节日按清单顺序用顿号合并，表外 / 非法日期留空。`resolveConfig` 新增 `chongming.festivalEnabled`（默认 `true`，显式 `false` 关），当天日期行获准投递时以 `{kind:'plugin:xh-chongming', form:'festival'}` 随行，顺序为 日期→节日→日记→花园。新增 `test/chongming-festival.test.mjs`（2 条，含 2027-08-08 七夕+立秋等交界日与开关 / 越界 / 写失败）。
- **3c 天气经 Open-Meteo 后台刷新、独立缓存三档投递**：新增 `lib/chongming/weather.js`（约 260 行）：WMO 天气码中文化、响应校验、城市 SHA-256 指纹、缓存读写与三档渲染（≤60 分钟且同日新鲜不带后缀；>60 分钟 ≤24 小时旧值带 `（HH:mm 取）`、跨日带 `（MM-DD HH:mm 取）`；>24 小时 / 未来时间 / 城市不符 / 坏缓存 / 未知码留空）；`createWeatherRefresher` 只在后台启动 / 配置重载 / 30 分钟定时刷新（超时 20 秒），城市为空、天气关闭或重明关闭时不联网，pre-step 只读缓存绝不等网。请求位置查询向 Open-Meteo 发送城市名、天气查询只发经纬度与目标时区，来源名固定 `Open-Meteo`；缓存 `chongming-weather.json` 只存 `{version, cityHash, fetchedAt, weather}`，不含城市原文，日志只记类别不含城市 / URL / 坐标，失败不覆盖旧缓存。`resolveConfig` 新增 `chongming.weather.enabled`（默认 `true`）与 `chongming.weather.city`（默认空，trim 后最多 120 字符）；`lib/chongming/index.js` 仅在日期行获准当次投递时读取天气缓存并插入 `{kind:'plugin:xh-chongming', form:'weather'}`，固定顺序为 日期→天气→节日→日记→花园；`engine.js` 启动 / 重载触发刷新、停机停表，日志更新为五源已挂载。新增 `test/chongming-weather.test.mjs`（5 条，注入假 fetch，不访问真实网络）。
- **同一钩子的严格与宽容边界**：`lib/chongming/state.js` 仍为 v2（`dateLine` / `diaryGap`），天气不写投递状态；坏 `chongming-state.json` 时不投日期 / 天气 / 节日 / 日记，但花园未读独立照投；日期行状态写失败时天气 / 节日随之不投，日记仍按旧宽容投一次；花园标记提交失败只少花园句。重明仍不读帧库 / 索引 / 账本、不新增工具、不写 `query_log` / 诊断记录。默认值不变：`features.chongmingEnabled` 仍是隐藏默认关的总闸，三个从属开关默认开；现役 settings 未为本批改动，`chongming.weather.city` 为空即不联网。
- **验证与同步**：隔离 worktree 全量 `npm test` **1186/1186、0 fail / 0 skipped / 0 todo**（3a 后 1179、3b 后 1181、3c 后 1186）；`test/chongming-date-line.test.mjs` 静态边界补 `turn.js` / `festival.js` / `weather.js`，相关 apply 测试显式关闭节日开关以固定 1 月 1 日场景。三小步分别提交：`48dcd26`（3a）、`d387a14`（3b）、`1ba3fbe`（3c）；`README.md`、`docs/setup.md`、`docs/tools.md`、`docs/development.md`、`docs/contract.md`、`docs/memory-boundaries.md` 与 `lib/store/README.md` 同步现行口径。

### 新增：本机面板基准抽检（人工校准）与 DSH「心海」设置入口

- **面板抽检**：心海面板新增「基准抽检（人工校准）」小节，每次从没判过的题里按分类分层随机抽 10 或 20 题，一题一屏显示查询原句、题型、分类、机标说明与期望会话条目上下文，点「同意 / 标错 / 难例」记录，支持撤回当前轮上一条；进度写本机 `bench-review/reviews.json`，断点续看，原卷只读、不改记忆库、不自动调参。T-171 已有 42 条判决可导入账里跳过。
- **入口**：在保留 `plugins.bundle.config` 插件配置卡的同时，向 DSH `settings.section` 注册独立「心海」设置分区（`order: 8`）；另把「心海」一节登记进 fish 1.4.7+ 的共享侧栏控制台册子（`globalThis[Symbol.for('mochi-fish.console')]`，`order: 50`，单页宽版，图标为自定义「双弧点瞳」单路径 SVG：上弧偏右、下弧偏左的两段标准圆弧不接合，中间一个实心小点），只挂册子不抢共享侧栏槽位，保留原有两个入口；改 `client.js` 后仍要重启 DSH 让新前端生效。新增 `GET/POST /api/dsh-fish-xinhai/bench`，回环且同源，查询原句与条目片段不进 `/state`；反馈账损坏时拒绝写入并保留旧账。
- **修复**：心海 `inject` 只声明 `tools`，而 DSH 的 Cordis 上下文直接读未 inject 的 `ctx.webServer` 会抛错，原代码被 try/catch 吞掉后当成「宿主没有 webServer」，导致面板 `/api/dsh-fish-xinhai/*` 五条路由一条都没挂上、界面报 HTTP 404。改为先走不要求 inject 的 `ctx.get('webServer')`，取不到再兼容普通对象；应用时 webServer 尚未就绪则由**门内** `ctx.inject(['webServer'])` 上线后补挂并统一拆除，`engine.js` 不直接碰 `ctx.inject`；路由显式声明 `auth: 'required'`。
- **收口说明**：fish 共享控制台外壳保留为 `client.js` 内整段标记块，未拆成独立文件——DSH 客户端模块每包只登记单个 `lib/client.js` 入口，同包 `client.*.js` chunk 必须由构建链预先登记，心海没有前端构建链，硬拆只会引入打包工程；该块按外部引入代码管理，不往块内写心海业务。
- **验证**：新增 `test/bench-review.test.mjs`（7 条）、`test/panel.test.mjs` 的 `/bench` 路由与 Cordis 代理取 webServer 用例、`test/client.test.mjs` 的设置入口与共享控制台册子登记用例、`test/zhongshu-adapter.test.mjs` 的门内延迟补挂用例；全量 `npm test` **1177/1177、0 fail / 0 skipped / 0 todo**。`docs/setup.md`、`docs/development.md` 同步当前口径。

### 调整：采集范围收口为指定房间顶层会话，排除子代理（2027-01-01）

- **改动**：① 会话枚举先解首帧读会话头，按 `origin`（`subagent` / `side` / `rewind`）、`delegationDepth > 0` 或 `parentSession` 识别子代理 / 侧会 / 回卷，无论 `collect.scope` 如何配置都跳过并写 `collect_skips`（`reason: 'subagent'`）；② 本机 `settings.json` 的 `collect.scope` 与 `workspace.allowlist` 从上级目录 `C:\Users\example\Documents\deepseek-harness` 收窄为三间房目录（`.dsh-fish\home`、`default-workspace\隔壁`、`default-workspace\示例房乙`），默认工作区根目录不再纳入。`docs/cli.md` 同步口径。
- **存量清理（本机）**：先停 DSH 并快照备份至 `~/.dsh-fish/xinhai/backup/frames.db-20270101-061203-before-room-toplevel-clean`（含 `index.db`、`seam-texts.db`），再删除 98 个目标会话（默认工作区 71 个 + 房间内子代理 27 个）的 `entries` / `sidecar` / `frames` 行，并重建 `index.db`；可检索条目 **9,633 → 9,080**（清掉 553 条可检索），剩余 26 个顶层会话（home 22、隔壁 2、示例房乙 2）。
- **验证**：`test/collect-scope.test.mjs` 新增子代理过滤回归，覆盖 `subagent` / `side` / `rewind`、`delegationDepth: 2`、仅 `parentSession` 及未传白名单场景；全量 `npm test` **1178/1178、0 fail / 0 skipped / 0 todo**。真实会话目录枚举结果：收集 28 个顶层会话文件（含 2 个待自动采集的新会话），跳过 `out-of-scope` 71、`subagent` 27；现役库 `quick_check ok`。清理并重建索引后现役库重跑 168 题：正例 R@1 **118/120（98.3%）**、R@3 / R@5 **120/120**，负例沉默 **48/48**、误召 0，与清理前一致。

## [0.7.1] — 2027-01-01

### 总览：默认条数收紧、检索误召修复与本机实测更新

- **本版主线**：默认返回条数 20 → 10；修掉指代类排序短板与通用即时任务口令的负例误召；README 本机实测更新为调优后的最终数据，配置模板与测试同步。

### 检索：指代类排序与通用即时口令误召修复（2027-01-01）

- **问题**：自用库基准里指代类 R@1 只有 80.0%（24/30），6 条未排第一；负例 2 条误召，均为「列出目录下的文件」「当前系统时间是多少」这类让助手现场执行的通用任务口令，原纯寒暄整句表只认问候 / 应答句，挡不住它们。
- **改动**：① `relevance.identity.model` 默认 0.85 → 1.0（模型回复与主人发言同权），`relevance.tieEps` 默认 0.01 → 0.005（缩小同档 tie-break 带宽，减少原始 BM25 对融合分近邻次序的反转）；两项均为自用库上的单机读数，不是通用标定。② 沿用 T-174 的 `noScoreTerms` 归零分支新增 `isGenericTaskCommand`：整句识别常见任务句首动词 / 「把」字处置句 / 当前系统时间问法，并先排除回忆线索（我们 / 对话 / 记录 / 之前 / 她说等）；`prepareQuery` 挂 `genericTask`，`genericTermStopEnabled` 关时照旧回退。
- **隔离库实测（现役库只读快照副本 9,615 条，未改现役库）**：正例 120 条 R@1 **95.0% → 98.3%（118/120）**、R@3 **98.3% → 100%**、R@5 100%；指代类 30 条 R@1 **80.0% → 93.3%（28/30）**、R@3 **93.3% → 100%**、R@5 100%（剩余 2 条均排第 2，第 1 是另一会话的近重复模型回复）；负例 48 条沉默 **46/48 → 48/48**、误召 **2/48 → 0/48**。短查询 / 跨天追问 / 群聊转述三组 R@1 仍 30/30。
- **验证与同步**：`test/t174-smalltalk.test.mjs` 新增 2 条（通用口令识别与回忆线索不误杀、归零及关开关回退）；全量 `npm test` **1165/1165、0 fail / 0 skipped / 0 todo**。`README.md` 本机实测与配置表、`cordis.patch.yml` 权重示例同步；随 0.7.1 打包。

### 调整：默认返回条数 20 → 10（2027-01-01）

- **改动**：`budget.resultLimit` 出厂默认由 20 下调为 10；`list / find / quote` 未显式传 `limit` 时默认各回 10 条，显式 `limit` 仍可指定，硬顶维持 50。`sessions` 默认 12 不变。
- **影响**：不改检索打分、门槛、排序、权限或数据；`find` 原本就受 2000 字出口预算约束通常落在 10 条左右，本次把默认条数固定为 10，超出时尾部提示 `offset 10` 可继续翻页。`cordis.patch.yml` 示例同步，`test/config.test.mjs` 锁定默认值。
- **验证**：全量 `npm test` **1163/1163、0 fail / 0 skipped / 0 todo**（检索修复合并后为 1165/1165）。

### 文档：README 更新本机调优后的召回实测数据（2027-01-01）

- **改动**：`README.md` 引言补入并更新自用库调优后的单机实测：9,615 条可检索条目、`settings.json` 装配、满库档门槛 0.30；正例 120 条 R@1 98.3%（118/120）/ R@3 100%（120/120）/ R@5 100%（120/120），指代类 30 条 R@1 93.3%（28/30）/ R@3、R@5 100%；负例 48 条沉默 48/48、误召 0/48。
- **口径**：只列自用库调优后的数据，标注非通用调参、不对外排名；使用者用随包基准在自己的库上自测。此前 README 只有基准脚本说明，没有这些实测数字。

## [0.7.0] — 2027-01-01

### 总览：代码清洗拆分与树形结构全面整理

- **本版主线**：全仓代码清洗、拆分与树形结构整理。完成中枢架构收口（契 / 门 / 启分层与业务模块归位），清理死代码、零引用导出、旧转发口与重复规则，拆分大文件并统一按业务归属组织目录；行为、默认开关、数据格式保持等价。以下为各次过程明细。

### 文档：说明文档清理历史叙事与过期配置，更新历史统一归 CHANGELOG（2027-01-01）

- **README / docs**：移除说明文档里的日期批次记录、阶段进展与旧版本对比，只保留当前架构、配置与行为口径；`docs/contract.md` 原 §10–§19 的中枢分批/审核/测试记录压成当前“中枢架构与依赖边界”一节；清理 `README.md` 里已无对应实现的思考原文出口说明和 `docs/evidence-ledger.md` 的日期头。
- **配置模板**：`cordis.patch.yml` 删除已不存在的 `budget.thinking`，补上 `findMs / quote / quoteClip / quoteHitGate`（按当前 `DEFAULTS`），`relevance.satK` 与默认档说明对齐；自动采集说明改“三条触发源”。
- **边界**：不改任何运行时代码、默认开关、数据格式或测试断言。
- **规则固化**：在 `docs/contract.md` 第九节写入“说明文档只写当前口径、改动历史统一记 CHANGELOG”的维护规则，并在 `README.md` 注意事项加口径提示与指引。

### 修复：测试进程强制隔离 DSH_HOME / DSH_FISH_HOME，避免 npm test 删写现役 settings（2027-01-01）

- **问题**：`test/isolate-dsh-home.mjs` 在父进程已有 `DSH_HOME` 时跳过了隔离（DSH 宿主内即如此）；`test/smoke.test.mjs` 的 `beforeEach` 又直接删除 `stateDirectory()` 下的 `settings.json` / `.bak` / `.patch-migrate.bak`，随后用例里的 `apply(ctx, { features: FEATURES_ALL_OFF })` 触发 settings 迁移，把全关 features 写进被清空的现役 settings，导致工具不挂载、日期行停投。
- **改动**：预加载改为无条件把 `DSH_HOME` / `DSH_FISH_HOME` 指到一次性临时目录（`.dsh` / `.dsh-fish` 结尾，兼容默认路径断言）；`smoke.test.mjs` 自行固定临时状态目录，并在清理前校验目标确实位于本次临时目录内；新增 `test/test-isolation.test.mjs` 2 条回归（父环境带现役路径时预加载与 smoke 裸跑均不删写 sentinel settings / 备份）；顺带按 `briefDateText` 口径修正观隙跨年测试断言。
- **验证**：父进程带 `DSH_HOME` / `DSH_FISH_HOME` 全量 `npm test` **1163/1163、0 fail / 0 skipped / 0 todo**，sentinel `settings.json` / `.bak` 原样未动。

### 修复：2026-12-31 只读审核回收——工具参数越权、gc 自愈口径、坏 settings 可见性、守卫盲区与脚本路径（2026-12-31）

- **问题（审核确认项）**：① 本体工具 `execute` 对主人侧非 room-scoped 请求只在 `args.cwd` 缺失时才补入口目录，入参自带 `cwd` / `__audience` / `__workspaceAllowlist` / `__channel` 即可越过工具面范围（凭据清洗与权限门本身没错，是参数入口没收口）；② `gc.js` 的 `deleteEntries` / `tombstoneEntry` 触发索引自愈重建时不传调用方 `features` / `custom.stopSingle`，重建后单字停用词回到 `terms` 表，与增量索引口径不一致；③ 运行时读到坏 `settings.json` 被 `catch {}` 静默吞掉，黑名单 / 白名单 / 房间 / 采集范围按默认运行而面板毫无提示（脚本侧步骤 2 已 fail-closed，运行时却静默）；④ 架构守卫只认字面量 `import('…')`，`engine.js` 经 `new URL(…, import.meta.url)` + `import(x.href)` 的两条动态入口不在扫描内；⑤ `erase-entry.mjs` / `drill-restore.mjs` / `offsite-upload.mjs` 仍手写 `homedir()` 默认路径，不认 `DSH_FISH_HOME` / `DSH_HOME`；⑥ 留档失效器 `invalidateRawForSession` 在 `unlinkSync` 失败时吞错并报 `ok:true`；⑦ `README.md` 目录树仍列已删除的 `raw/db/writer.js`、`store/books.js`、`intake/import-all`，`seam-texts.db` 在数据目录段重复列两次。
- **改动**：① `lib/hub/tool.js` 组好 `base` 后统一剥除 `allWorkspaces` / `cwd` / `__audience` / `__workspaceAllowlist` / `__channel` / `sessionId`，外人侧 cwd 只认入口 cwd（`chat.js` 反向条件一并修正），`query_log.sessionId` 改从执行上下文取；② `gc.js` 两处自愈重建透传 `options.features / options.custom`，`action-admin-review.js` 的 `delete-entry` / `gc` 把当前 `cfg` 传下去；③ 启动时把覆盖层读取结果收进 `wiring.settingsHealth`（原因码 `ok / missing / parse-error / not-object / read-error` + `patchFallback`），面板只读快照新增 `settings` 字段并把坏档提示混进「降级 / 提示」行（只给原因码，不带文件内容 / 路径 / 配置值）；④ `test/zhongshu-architecture.test.mjs` 把 `new URL('….js', import.meta.url)` 纳入依赖边（`url-entry`），断言恰为启 → 观隙 / 花园公共入口两条且不得指向业务模块内部；⑤ 三脚本默认路径改走 `resolvePaths({})`；⑥ 失效器返回 `ok:false` + `blobsPending`，并在下一次调用补删「意图已落盘、无有效引用、文件仍在」的孤儿 blob；`erase-entry preview` 的 `impact` 增加 `sessionScopedLedgerRows` 明说会话级账本行按会话整体冻结；`erasure-ledger.js` 清除账本路径改用 `duplicateActionsFile()`。顺手去掉 6 个无外部引用的 `export`（实现不动）。
- **测试**：新增 `test/glm-audit-20261231.test.mjs` 3 条（gc 自愈沿用 `custom.stopSingle` 且对照组证明两种口径确实不同；blob 删不掉 → `ok:false` / 续清补删孤儿；erase-entry preview 带会话级冻结说明）；`test/smoke.test.mjs` 补「工具参数误传 cwd / 内部键不扩大范围」；`test/script-path-env.test.mjs` 补 1 条（空串 / 空白 env 下三脚本默认路径回落家目录）。全量 **1161/1161、0 fail / 0 skipped / 0 todo**。不改检索算法、权限判定、数据格式或开关默认值。

### 修复：features / custom 收口到 settings.json，patch 不再承担索引配置（2026-12-31）

- **问题**：运行时按 `cordis.patch.yml + settings.json` 合并生效，但 `rebuild-index` / `import-all` / `rebuild-from-cold` / `sync-books` / `migrate-terms-rowid` 等脚本只读 `settings.json`；若索引相关配置（`features.*`、`custom.*`）只写在 patch、settings 没写，运行时的增量索引与脚本重建会按两套规则跑。
- **改动**：`features` 与 `custom` 两组只认 `settings.json`。启动时若 patch 有、settings 缺对应键，自动补进 settings（已有键以 settings 为准，不改写；原文件存在时先留 `settings.json.patch-migrate.bak`；只读失败/坏档不搬家、不覆盖，搬运失败时保留 patch 旧口径兜底并告警），随后忽略 patch 中的这两组并每次启动告警，面板只读快照增加 `patchIgnored`。`settings.json` 缺失时按其空覆盖层迁移，不生成空备份。启动同步先读一次 settings，避免异步装载完成前配置回落默认；既有测试与部署不受异步时序影响。
- **复审补齐**：迁移三函数兼容 `{ xinhai: {...} }` 包装层（保留包装形状、路径带 `xinhai.` 前缀）；`seamRawConfig()` 改与 `reload()` 共用剥壳 base（`patchSettingsFallback ? patchRaw : patchBase`）；settings 中 `features` / `custom` 非对象时单独报告 `invalidGroups` 并告警，不覆盖原值；迁移前先剥退役键，patch 只含退役键时不再产生假迁移日志与无谓备份。
- **边界**：不改检索算法、权限、清除、留档、数据格式或开关默认值；`audience` / `workspace` / `collect` / `budget` / `relevance` / `autoCollect` 等仍按 patch 部署默认 + settings 覆盖。`cordis.patch.yml` 示例与 README 配置说明同步。
- **测试**：新增 `test/patch-settings-migration.test.mjs` 11 条（纯函数剥键/补缺、启动搬家备份、二次启动不覆盖、settings 缺失创建、settings 优先不写盘、坏档不覆盖、`xinhai` 包装层迁移、非对象组告警、退役键不写盘不备份）；`test/panel.test.mjs` 补 `patchIgnored` 断言；新增 `test/isolate-dsh-home.mjs` 并由 `npm test` 预加载，全量测试默认用临时 `DSH_HOME`，不读写本机现役 settings。全量 **1156/1156、0 fail / 0 skipped / 0 todo**。

### 修复：脚本口径统一步骤4——共享 settings 纯读 helper，统一剥旧键与严格/宽松读法（2026-12-31）

- **问题**：脚本、诊断报告与旧配置迁移各自手写 settings.json 读取（有的直接 JSON.parse、有的宽松回退、有的剥旧键，坏档与缺档的口径不一）；面板写链的旧键剥除也只在下一次保存时发生，读到的覆盖层仍带退役键。
- **改动**：新增归藏纯同步读口 `lib/store/settings-read.js`（无写入、无缓存、无日志）：`readSettingsFile(file, { mode: 'strict' | 'lenient' })` 显式选择严格或宽松——缺文件两模式均返回 `ok:true, exists:false, raw:{}`；坏 JSON / 非对象 / 读失败时 strict 抛出带 `settingsReason`（`parse-error` / `not-object` / `read-error`）与 `settingsFile` 的错误，lenient 返回 `{ok:false, reason, error, raw:null}`；成功读取与 `stripRetiredSettings` 统一剥除三个已退役功能键，保留其余字段。`stateDirectory` / `settingsPathFor` 同源。`lib/store/settings.js` 的 `FileStore` 复用该剥键与目录函数（`readRaw` 读出即剥，`mutate` 写入仍剥），保留原有异步缓存、原子写、坏文件拒绝覆盖与报错文案。`migrateLegacyRooms`、`hub/report.js`（经 `HUB_STORE_PORT.settings`，`store-port.js` 必需分组增至 17）以及 `admin` / `audit-archive` / `meter` / `import-all` / `rebuild-from-cold` / `sync-books` / `bench-common` / `recall-benchmark` / `migrate-terms-rowid` 都改用同一读口；步骤2的写路径 fail-closed 文案、只读路径宽松回退、缺文件时不合成默认配置（`ownerSpeaker` 等）的语义保持不变。
- **测试与边界**：新增 `test/script-settings-read.test.mjs` 3 条（缺档 / 严格 / 宽松 / 读失败 / 非对象 / 剥旧键 / 目录 trim / 路径布局；`FileStore` 读与写都剥旧键且坏文件不覆盖；报告与基准脚本经端口共用读法）；隔离 worktree 全量 **1142/1142、0 fail / 0 skipped / 0 todo**（约 21.4s）。不改数据文件格式、检索、权限、写入、真实数据或任何开关默认值。

### 修复：脚本口径统一步骤3——路径解析认环境变量统一（2026-12-31）

- **问题**：`memory-health` 一系（`memory-health / memory-candidates / duplicate-action / query-log-maintenance`）、`backup-db`、`raw-archive` 写死 `homedir/.dsh-fish/xinhai`；`block-note-build` 只认 `XINHAI_DB`；`bench-common` 写死 `homedir/.dsh` 与 `homedir/.dsh-fish`；`recall-benchmark` 的 settings 路径写死 `homedir/.dsh/...`；`migrate-terms-rowid` 用 `USERPROFILE` 拼默认路径。设了 `DSH_FISH_HOME` / `DSH_HOME` 仍指向旧位置。
- **改动**：统一走 `resolvePaths`（命令行参数 → `DSH_FISH_HOME` / `DSH_HOME` → 家目录缺省；未设 env 时默认逐字不变）：`memory-health.mjs` 的 `defaultDataDir()` 改 `resolvePaths({}).root`，其余三者自动跟随；`backup-db`、`raw-archive` 缺省改用 `resolvePaths`；`block-note-build` 保留 `--db` / `XINHAI_DB` 优先、其后补 `resolvePaths({}).db`；`bench-common` 的 `paths()` 与 `recall-benchmark` 的 settings 路径改认 `DSH_HOME`；`migrate-terms-rowid` 默认库与 `DSH_HOME` 改走 `resolvePaths`。`resolvePaths` 对 `DSH_FISH_HOME` / `DSH_HOME` 先 trim（全空白视同未设），与 `stateDirectory()` 对齐。`README.md` 补充脚本路径口径说明。
- **测试**：新增 `test/script-path-env.test.mjs`（env 生效、trim、无 env 默认不变、显式参数优先、各脚本行为）。不改库、配置、数据与任何默认开关；未设环境变量时行为保持。

### 修复：脚本口径统一步骤2——写路径坏 settings 失败关闭（2026-12-31）

- **问题**：`import-all.mjs`、`rebuild-from-cold.mjs`（以及转发给前者的 `admin.mjs collect`）过去遇到读不了 / 坏 JSON / 非对象的 `settings.json` 会静默吞错：`collect.scope` 回退默认、`collect.ownerSpeaker` 留空，写路径可能因此误采或产出缺主人标签的新库；`rebuild-from-cold` 还可能在读配置前就已经打开或新建了目标库。
- **改动**：三处写路径统一 fail-closed——settings 文件不存在仍按旧默认；文件存在但读不了、`JSON.parse` 失败、解析结果不是普通对象，或 `resolveConfig` 失败时，直接报错退出 1，不打开 / 不写入目标库。`import-all` 一次严格读取后同时用于 `collect.scope` 与 `collect.ownerSpeaker`；`rebuild-from-cold` 把读取与校验移到 `openDb(targetDb)` 之前；`admin collect` 经子进程 `import-all` 同样停止。只读命令保持原宽松行为（如 `admin diag` 仍告警并按出厂默认展示）。
- **测试与边界**：新增 `test/script-cli-settings.test.mjs`（坏 JSON / 非对象 / 正常配置、import-all、admin collect、admin diag、rebuild-from-cold 未创建目标库）；不改库格式、采集算法、权限/清除/留档规则或开关默认。

### 修复：脚本口径统一步骤1——重复治理账本默认路径四子命令一致（2026-12-31）

- **问题**：`duplicate-action.mjs` 的 `preview` 默认把账本放在解析后库文件旁，而 `confirm / revoke / list` 缺省仍固定 `~/.dsh-fish/xinhai/duplicate-actions.json`；用 `--db` / `--data-dir` 指向副本库时，后续命令必须显式重复带同一个 `--ledger`，容易看错账本。
- **改动**：`resolveDbPath(args)` / `resolveLedgerFile(args)` 统一解析——`--ledger` 显式优先，否则取解析后库文件所在目录的 `duplicate-actions.json`；`confirm / revoke / list` 也接受 `--db` / `--data-dir`，`preview` 与其余三个子命令口径一致。`--db` 与 `--data-dir` 解析到同一库时缺省账本相同；默认库（`~/.dsh-fish/xinhai/frames.db`）下缺省账本与旧默认逐字相同；运行时仍只从默认数据根加载账本。帮助、脚本头注释、`README.md`、`docs/duplicate-actions.md` 同步。顺手修复 `CHANGELOG` 中批3b标题误并入热重载段末行的问题（只改文档标题，不改内容）。
- **测试与边界**：`test/duplicate-actions.test.mjs` 新增一条独立回归（四子命令参数解析、函数口与 CLI 交叉 `--db` / `--data-dir` 读写同一副本账本、默认路径未落到临时根、帮助文案）；不改账本格式、锁/原子写、确认生效规则或查询加载规则。

### 修复：热重载时完整新端口可重新绑定（2026-12-31）

- **现象与原因**：清理批提交后重载现役插件失败，诊断 `hub 归藏端口已配置为另一份对象，拒绝重复覆盖`，`xh_suliu` 不可用。DSH 热重载只清理部分模块缓存时，旧端口模块的单例仍持有上一代端口对象，新中枢启却传入新一代 `HUB_STORE_PORT`，旧约束将同一套能力的完整新对象误当作冲突。
- **修正**：`lib/hub/store-port.js` 的 `configureHubStorePort` 校验 16 个必需分组，缺分组拒绝；同对象幂等；完整新端口替换当前端口。`lib/seam/runtime-port.js`、`lib/garden/runtime-port.js`、`lib/chongming/runtime-port.js` 同样在校验必需函数后允许完整新端口替换。`lib/hub/index.js` 及三个附属入口的装配转出注释同步说明。未配置仍明确报错，坏对象/缺函数仍拒绝；不改权限、检索、写入、数据与开关默认值。
- **测试**：更新 `test/zhongshu4-hub-store-port.test.mjs` 与 `test/zhongshu5-aux-ports.test.mjs`，新增“替换后包装函数走新端口、缺分组/缺函数拒绝、同对象幂等/可恢复”的断言；全量仍 **1133/1133、0 fail / 0 skipped / 0 todo**。
### 清理：批3b——零引用导出收口与公共入口瘦身（2026-12-31）

- **删除无外部引用的 export（保留实现）**：全仓复查 import / 动态 import / namespace 成员 / `Object.keys` / 文档与测试后，收口 60 个无外部调用的导出：hub 的 `ENTRY_SOURCE_KINDS`、`parseDateCond`、`IDENTITIES`、`METER_MAX_AGE_MS`/`ACTIVE_WINDOW_MS`/`BACKLOG_GATE_RATIO`、`pairs.js` 五张内部表与翻转表、`NEGATION_WINDOW`/`NEGATION_TAG_MISMATCH`、`SMALLTALK_SENTENCES`、`normalizeChatAction`、`parseTime`/`formatAge`、`extractPhrases`；governance 账本的内部版本/格式常量与内部清洗/构造 helper、duplicate ledger 常量与 `sleepSync`、`ERASURE_LEDGER_FILE`、`normalizeForCompare`/`findLiveConflict`；seam 的内部错误文案/默认提示/限额/`pickBriefBooks`、`RECALL_HINT_FORM`；chongming 的 `CHONGMING_DIARY_GAP_SOURCE_KIND`/`CHONGMING_DIARY_GAP_FORM`、`CHONGMING_STATE_LEGACY_VERSION`/`isDateKey`；store 的 `zstdFrames`、`isWithinRootReal`（保留 `existingRealPathSync` / `isWithinRootRealSync` 等守卫出口）、raw-archive 的 `RAW_ARCHIVE_VERSION`/`readRawArchiveIndex`/`parseBackupKey`。
- **公共入口与跨模块转出**：`lib/store/index.js` 不再转出 `RAW_ARCHIVE_VERSION`/`readRawArchiveIndex`/`parseBackupKey`（仅在 raw-archive.js 内部使用）；`lib/hub/text/pairs.js` 不再转出 `isStopSingle`，`scan/fast.js` 与 `text/query.js` 改从 `../store-port.js` 直取（不新增跨顶层依赖，架构过渡白名单仍为 0 条，公共入口窄口未放宽）。
- **边界与验证**：纯导出面收口，不改任何运行时行为、检索/权限/清除/留档/治理规则、数据格式或开关默认；安全守卫与 fail-closed 校验原样保留。隔离 worktree 全量 **1133/1133、0 fail / 0 skipped / 0 todo**（约 24.5s）；无新增/修改测试。
### 清理：批3a——五个旧转发口逐个清理（2026-12-31）

- **逐个删除并先迁调用方**：删除 `store/hinge/intake/import-all.js`、`store/hinge/intake/zstd.js`、`store/hinge/process/store.js`、`store/raw/db/writer.js`、`store/books.js` 五个兼容转发口；scripts / tests 全部改从归属模块引用：`importAll` / `writeSession` / `ingestSession` / `recluster` / `clusterKey` / `backfillTrigrams` / `createBatchId` 从 `lib/store/hinge/index.js`，zstd 解压从 `lib/store/hinge/process/zstd.js`（`lib/store/hinge/intake/collect.js` 同步改直引 `../process/zstd.js`），手写本能力按 `store/config.js` / `store/raw/books.js` / `store/hinge/intake/books.js` / `store/hinge/serve/books.js` 拆分引用；`scripts/sync-books.mjs` 同步迁移。不扩宽 `store/index.js` 窄口。
- **守卫与验证**：`test/hinge-boundary.test.mjs` 改为断言五个旧文件不存在、归属模块直接导出对应函数，并移除段间依赖白名单中已不存在的 `intake/zstd.js -> process`、`intake/import-all.js -> index`、`process/store.js -> index`（`intake/collect.js -> process` 因直引 zstd 保留）；架构过渡白名单仍为 **0 条**。按 import-all → zstd → process/store → writer → books 分五个小提交逐个删除，每步隔离 worktree 全量 **1133/1133、0 fail / 0 skipped / 0 todo**。不改检索、权限、写入、数据或开关默认值。
### 清理：批2——低风险单源与脚本公共入口（2026-12-31）

- **体检与运维复用现有实现**：`hub/report.js` 的 `booksDbPathFor` 改经 `store-port.js` 的 `booksDbPath`（输入路径先做同样的 `bookClean` 归一，保持空白与缺省回退行为不变），本地 `clean` 统一改用端口包装 `bookClean`；`hub/action-admin-review.js` 的 `last_meter` 元数据读取复用 `hub/scan/trust.js` 的 `readMeterMeta`，三处毫秒时间格式化抽成本文件 `fmtTs`（仍为 `sv-SE` 截 16 位）。
- **会话解析与空白归一单源**：`zhongshu/engine.js` 把回看提示 `authorize` 与重明 `resolveTarget` 中重复的主人私聊会话解析抽成文件内 `resolveOwnerPrivateSession`，cwd 取法与失败返回值仍分别保持原口径（`authorize` 仅读 `header.cwd` 不 trim、失败 `false`；`resolveTarget` 回退 `session.cwd` 并 trim、失败 `null`、成功返回 `{ok,sessionId,roomName}`）；`collapseWhitespace` 从 `store/hinge/derive/normalize.js` 与 `store/hinge/process/text.js` 的重复定义移入户枢共享叶子 `lib/store/hinge/whitespace.js`（不属四段，避免新增段间横向依赖；`normalize.js` 仍转出同名函数）。
- **脚本走归藏公共入口**：`scripts/backfill-nickname-ids.mjs`、`scripts/import-all.mjs`、`scripts/rebuild-index.mjs` 中 `store/index.js` 已显式导出的 `resolvePaths` / `resolveConfig` / `openDb` 改从公共入口取用；未扩大 `store/index.js` 窄口，其他符号仍按原归属引用。
- **边界与验证**：不改检索、权限、写入、数据、开关默认值；定向 18 个测试文件 **122/122**；隔离 worktree 全量 **1133/1133、0 fail / 0 skipped / 0 todo**；架构白名单仍 **0 条**，无新增跨模块边。
### 清理：批1——零行为清死角（2026-12-31）

- **删除零引用导出与死代码（行为不变）**：`hub/audience.js` 的 `isGroupWorld` / `isOwnerWorld`；`hub/scan/excerpt.js` 的 `lineChars`；`hub/text/quote.js` 的 `QUOTE_MAX_LEVEL`；`hub/action-read.js` 的 `thinkingTruncated` 常量与恒 `false` 三元分支；`store/config.js` 私有零调用 `mergeSection`；`store/ledger.js` 零引用 `recallBoostMap`；`store/raw-archive.js` 空 `for` 循环；`seam/actions.js` 旧壳导出 `NOT_READY_GAPS`（`seam/index.js` 同步去掉导入/再导出）；`garden/index.js` 不再转出 `gardenSectionOf` / `audienceConfigOf`（内部仍用）。去掉约二十处只在定义文件内部使用的 `export` 关键字（`config` / `hinge/index` / `meter` / `ingest` / `ledger` / `log` / `query-log-policy` / `raw/books` / `schema` / `settings` / `state`），不改变公共端口或 `path-guard.js`。
- **注释与文档纠偏**：`store/state.js` 头注释改为观隙落笔事实（旧提醒计数仅迁移兼容）；`store/hinge/index.js` 采集入口注释与 `EMPTY_TOTALS()` 复用；`zhongshu/engine.js` 删除两段孤立注释；`seam/index.js` 文件清单改“五个文件”；修正 `scripts/hub-store-port.mjs`、`support/hub-store.mjs`、`hub/report.js`、`hub/action-find.js`、`hub/action-admin-review.js`、`hub/scan/blocknote.js`、`store/hinge/process/thinking.js`、`store/raw/provider.js`、`store/collect.js` 与测试文件中的过时说明；README 纠正“业务模块只引用自己与契”、`seam` 只经 `hub` 取数、`.remind` 归属与 `panel.test` 白名单校验的表述。
- **边界与验证**：`existingRealPathSync` 保留；`raw/provider.js`、`serve/struct.js`、`createChongmingDateLineHandler` 别名、旧回退与 `panel/gate` 转发导出均未动；`raw/provider` 等占位与旧兼容壳保留待单独拍板。定向 20 个测试文件 **209/209**；隔离 worktree 全量 **1133/1133、0 fail / 0 skipped / 0 todo**；架构守卫过渡白名单仍为 0、无新增依赖、不改检索/权限/写入/数据/开关默认值。
### 重构：中枢第五批——辅助模块经运行时端口注入，过渡白名单清零与残留清理（2026-12-31）

- **辅助模块运行时端口**：新增 `lib/store/aux-ports.js`（冻结 `SEAM_STORE_PORT` / `GARDEN_STORE_PORT` / `CHONGMING_STORE_PORT`）与 `lib/hub/aux-ports.js`（冻结 `SEAM_HUB_PORT_BASE` / `GARDEN_HUB_PORT`；`lib/hub/index.js` 转出含 `recall` 的 `SEAM_HUB_PORT`），经 `store/index.js` / `hub/index.js` 显式转出。新增 `lib/seam/runtime-port.js`、`lib/garden/runtime-port.js`、`lib/chongming/runtime-port.js`：自身不 import 模块，`configureXxxRuntimePort` 校验形状、同组件幂等、异组件拒覆盖，未配置时 getter 与包装明确报错、不回退直接依赖。观隙、花园、重明的业务文件全部只引用本模块与 `runtime-port.js`；启在挂载前注入三个端口对象；`support/hub-store.mjs` 扩为统一测试装配 helper。
- **旧世界转发口清理**：删除 `lib/hub/world.js` 与 `lib/hub/audience-ctx.js`（原标阶段 3 删除的兼容 wrapper），相关测试与 `scripts/t152-channel-stats.mjs` 改为直接引用 `lib/hub/audience.js`；对外函数与语义不变。
- **依赖守卫与验收**：过渡白名单 `16 → 0`（`entries: []`、`maxEntries: 0`），架构测试 `BASELINE_TRANSITION_LIMIT=0`，新增断言覆盖三处 runtime-port 无 import、附属模块无跨顶层深层引用、启注入、公共入口转出与旧转发口删除；架构实测通过（宿主只从中枢进入、契无 IO / 无业务导入、业务模块只引用自己子树与契、跨模块无环）。新增 `test/zhongshu5-aux-ports.test.mjs` 4 条与 `test/zhongshu5-aux-ports-unconfigured.test.mjs` 1 条；隔离全量 **1133/1133、0 fail / 0 skipped / 0 todo**。不改检索、权限、写入、数据与开关默认值。
- **仓库残留**：清理两仓内历史 `.bak-*` 源码备份共 677 件（开发 201、发布 476），先归档并核对 SHA-256 至 `F:/AI/项目归档/心海记忆插件/归档/_历史版本/_源码旧备份-20261231-中枢第五批前/{dev,release}/`，再自仓库移出；`.gitignore` 的 `.bak*` 规则保留。

### 重构：中枢第四批——hub→store 过渡依赖经归藏端口收口（B1–B4，2026-12-31）

- **归藏端口与溯流包装**：新增 `lib/store/hub-port.js` 构建冻结的 `HUB_STORE_PORT`（rules / config / state / watermark / index / diagnostics / serve / books / db / ledger / gc / hinge / intakeBooks / bookDates / pathGuard / queryLog），经 `lib/store/index.js` 显式转出；新增 `lib/hub/store-port.js`（不 import 归藏）：`configureHubStorePort` 同一对象幂等、不同对象拒绝覆盖，`getStorePort()` 未配置明确报错；`lib/zhongshu/engine.js` 在 `apply` 最前注入 `HUB_STORE_PORT`，`lib/hub/index.js` 转出装配函数。测试与脚本分别经 `support/hub-store.mjs`、`scripts/hub-store-port.mjs` 显式装配。
- **B1–B4 分四批收口**：B1 纯规则 20 条（归一 / 切词 / 停用集 / `derive/text` / `entryFacts` / `normalizeChannel`）经稳定包装；B2 配置与度 16 条经端口，`DEFAULTS` / `ALL_FEATURES_ON` 与 `scan/score.js` 三处顶层常量改惰性读取，`report.js` 不再转出 config 辅助；B3 只读有状态 15 条（state / watermark / indexGate / diagnostics / serve / books / pathGuard）经端口，安全防线原样保留；B4 写库 / 编排与重导出 9 条（ledger / db / gc / hinge / intakeBooks / bookDates）经端口，`blocknote.js` 删除仅供测试的 `putBlockNotes` 转发，4 个测试改直引归藏写口。`lib/hub/**` 不再直接 import `lib/store/**`。
- **依赖守卫与验证**：过渡白名单按四批实测 `76 → 56 → 40 → 25 → 16`，`maxEntries` 与架构测试上限同步降至 **16**；新增架构断言覆盖端口对象、溯流包装无 store import、启装配与公共入口转出。剩 16 条为 11 条观隙（seam→hub/store）、4 条花园（garden→hub/store）、1 条重明（chongming/state→store/path-guard），本批不动。新增 `test/zhongshu4-hub-store-port.test.mjs` 6 条，覆盖未配置 / 非法端口报错、装配幂等与冻结、纯规则、配置 / 度、只读有状态、写库 / 编排包装与块注记重导出清除；隔离 worktree 全量 **1128/1128、0 fail / 0 skipped / 0 todo**。不改检索权重、权限、写入、真实数据或开关默认值；不宣称“业务模块只引用契”长期目标已达标。

### 重构：中枢第三步——清 boot shim、UI 归门、治理账注入（2026-12-31）

- **入口 shim 清理**：删除 `lib/boot/index.js` 与 `lib/boot/` 目录；原先经 shim 引用入口的 18 个测试改为直接引用 `lib/zhongshu/index.js`，不保留兼容转发。入口导出、工具、钩子、日志与启停时序不变。
- **UI 归门**：`lib/ui/panel.js` / `client.js` 迁至 `lib/zhongshu/ui/`，旧 `lib/ui/` 删除；`package.json` 的 `./client` 指向新位置，`gate.js` 转出面板辅助并注册路由。面板后端只保留界面与路由适配：库计数 `libraryCounts` 移入 `lib/store/state.js`，经 `lib/store/index.js` 提供；设置辅助与决策留痕也经业务公共入口；`test/hinge-boundary.test.mjs` 不再保留 UI 例外，并断言 UI 无 SQL、无宿主注册、无深层引用。
- **治理账注入（fail-closed）**：新增 `lib/governance/index.js` 公共入口，只显式转出 `isSessionErasureBlocked` 与 `readApprovedFoldRules`。`lib/store/hinge/intake/erasure-gate.js` 删除对治理账的直接 import，清除检查器由 `collectOne` / `collectRun` / `importAll` / `reconcileOnStartup` / `createCollectService` 逐层显式传入；有 root 与 sessionId 而未注入检查器、非函数或抛错一律按拦截。`reconcileOnStartup` 继续把检查器传给下游真实采集/导入；启与 `scripts/import-all.mjs`、`scripts/rebuild-from-cold.mjs` 显式注入。折叠规则加载器从 `lib/hub/scan/approved-fold.js` 直接依赖治理账改为调用方注入；启在创建 hub 服务时注入 `readApprovedFoldRules`，面板与 list/find 通道透传，缺失或抛错不折。
- **依赖守卫与验证**：`lib/hub/**` 与 `lib/store/**` 不再直接引用 `lib/governance/`；架构测试新增对应断言。过渡白名单由 85 条降至 **76 条（76 静态 + 0 动态）**（减少 UI 7 条与 `hub→governance` / `store→governance` 各 1 条，只减不增）；剩余 76 条为 60 条 `hub→store` 与 16 条其它业务模块过渡引用，`hub→store` 留待单独立案，不宣称“业务模块只引用契”已达标。新增 `test/zhongshu3-governance-injection.test.mjs` 4 条，覆盖清除闸未注入拦截、对账透传、采集服务真实拦截与折叠加载器在面板/装配通道生效。隔离 worktree 全量 **1122/1122（0 fail / 0 skipped / 0 todo）**；不改检索、权限、写入、真实数据或开关默认值。

### 重构：中枢第二步 2B——工具面归溯流、采集包装归归藏、启只装配（2026-12-31）

- **xh_suliu 工具面归位**：工具定义、执行体、面板管理动作路由与三枚查询日志指纹从 `zhongshu/engine.js` 迁入 `lib/hub/tool.js`（`createHubService` 返回 `{toolDef, runPanelAction, reloadBudget}`；`createFingerprints` 单独导出）；`engine.js` 只把 `hubService.toolDef` 交门注册。参数枚举、受众门、目录墙、日志、返回字段与提示文案不变；`hub/index.js` 作为公共入口转出 `createHubService` / `createFingerprints` 与 `SIDE` / `audienceOf`。
- **采集与书库同步归位**：`runCollect` 与 `syncBooksOnLoad` 的包装从 `engine.js` 迁入 `lib/store/collect.js`（`createCollectService` 返回 `{run, syncBooks}`）；原群聊写库门、回退文案、采集汇总 / 收尾（冷存 GC、WAL 回收、手写本库同步）行为不变。`store/index.js` 扩为归藏窄范围显式公共入口（配置 / 开库 / 索引 / 采集服务 / 对账 / 自动采集 / 频道 / 库元信息等），不使用 `export *`；`seam/index.js` 另转出 `createRecallHintHandler`。
- **启与依赖守卫**：`engine.js` 只保留配置 / 开库 / 装配 / 挂载 / 停靠与适配送入；不再直接 import 归藏或溯流内部文件，`export { planBatch }` 改由 `store/index.js` 转出。架构测试仍只允许启 / 门引用业务公共入口；过渡白名单由 100 条再降至 **85 条（85 静态 + 0 动态）**，`maxEntries` 与测试上限同步下调；两处字面动态 import（重明、回看提示）走公共入口、由架构测试单独断言，不占白名单。`test/round5-polish.test.mjs` 源码断言改读 `lib/hub/tool.js`。
- **验证与边界**：隔离 worktree、开发仓、发布仓全量各 **1118/1118、0 fail / 0 skipped / 0 todo**；README、`lib/store/README.md` 与 `docs/contract.md` §10–§12 已更新，README 当前测试数同步为 1118。本批与上一节 2A+2C 均未改检索、权限、写入、真实数据或开关默认值；`boot/index.js` 兼容 shim 与其余 85 条过渡白名单仍在，第二步未宣称“业务模块只引用契”全部达标。

### 重构：中枢第二步 2A+2C——原始留档归归藏、失效器显式注入、对账与自动采集下沉（2026-12-31）

- **原始留档归位**：`lib/governance/raw-archive.js` 迁至 `lib/store/raw-archive.js`，旧路径不保留、两处不并存；数据仍独立、不可变、按整份源字节留档，不并入 `frames.db`。`store/hinge/index.js` 与对账改从 `../raw-archive.js` 引用。
- **清除账注入失效器（fail-closed）**：`lib/governance/erasure-ledger.js` 删除对原始留档的 import；`eraseEntry({confirm:true})` 接收 `invalidateRaw`，由 `scripts/erase-entry.mjs` 与测试显式传归藏公共入口的 `invalidateRawForSession`。未传、抛错或返回非 `{ok:true}` 时一律 `steps.rawArchive={ok:false}`、记录停在 `erasing` 并返回失败，恢复继续被拦截；原有清除顺序、`steps.rawArchive` 成功返回形状与其余失败处理不变。新增 `test/zhongshu2-erasure-injection.test.mjs` 2 条（缺失/抛错 fail-closed 与重试收口、CLI 真实失效原始留档），独立写预期，不调用被测实现算期望。
- **对账与自动采集下沉**：`zhongshu/reconcile.js` / `zhongshu/auto-collect.js` 迁至 `lib/store/hinge/`，归藏启动编排与采集调度由启调用、门负责宿主 `session/event`；新增 `lib/store/index.js` 公共入口，只显式转出原始留档操作、`registerAutoCollect` 与 `reconcileOnStartup`，`engine.js` 从该入口取用。采集/对账逻辑与行为不变，不直接接触宿主 `ctx`。
- **依赖守卫与验证**：架构测试允许启/门引用业务模块公共入口 `lib/<模块>/index.js`，仍禁止深层内部引用；过渡白名单由 114 条同步降至 **100 条（99 静态 + 1 动态）**，`maxEntries` 与测试上限一并下调，未新增过渡边；`erasure-ledger` 不再直接依赖归藏，`store/hinge → governance/raw-archive.js` 边移除。同步更新 README、`lib/store/README.md` 与 `docs/contract.md` §10–§11。隔离 worktree 全量 **1118/1118、0 fail / 0 skipped / 0 todo**（旧基线 1116 + 新增 2 条）。本批为第二步前半（2A+2C），2B 与兼容 shim 清理尚未完成，不宣称“业务模块只引用契”已达标；未改检索、权限、写入、真实数据或开关默认值。

### 新增 / 重构：中枢第一步——入口收拢、契 / 门 / 启分层与依赖守卫（2026-12-31）

- **入口收拢**：`package.json` 的 `main` 与 `exports "."` 改指 `lib/zhongshu/index.js`；`lib/boot/index.js` 改为只做 `export * from '../zhongshu/index.js'` 的临时兼容 shim。删除 `./boot/*`、`./store/*`、`./hub/*`、`./seam/*`、`./ui/*` 通配出口，保留 `./client` 与 `./package.json`。宿主工具、钩子、日志与启停时序保持行为等价。
- **契 / 门 / 启**：新增 `lib/zhongshu/contract.js`（纯形状校验与问题码，无导入、无 IO、不判权限）、`gate.js`（唯一直接接宿主 `ctx` 的注册适配层：`ctx.on`、`ctx.tools.register`、面板路由、停用；失败返回 `{ok:false,reason}` 不抛）与 `engine.js`（启装配：`createGate(ctx)` 后把业务模块 handler / 工具定义交门并注入适配器）；`auto-collect.js`、`reconcile.js` 归入启停编排，`registerAutoCollect(host,deps)` 改收 `host.registerSessionEvent`。
- **业务模块去掉直接注册**：`attachChongming` 改为 `createChongmingHandler`（`createChongmingDateLineHandler` 为别名）、`attachRecallHint` 改为 `createRecallHintHandler`，只返回 `{handler, dispose}`；`attachSeam` / `attachGarden` 不再接收 `ctx` 或 `toolRegister`，只产出 `toolDef`、初始化 / 同步 / 停用句柄，`sync()` / `status()` 只报 `{enabled}`。原先重明 pre-step、回看提示 pre-step、观隙工具、花园工具、自动采集 session/event 五处直挂，连同 `xh_suliu` 工具注册，均改为启交门等价接线。
- **账本落点与依赖守卫**：`duplicate-actions.js` 从 `lib/store/` 迁到治理账目录 `lib/governance/duplicate-actions.js`，旧路径不留转发、两处不并存；`erasure-ledger.js` 改同目录内部引用并断开该 `governance → store` 边，`approved-fold.js`、`scripts/duplicate-action.mjs`、测试与 `docs/duplicate-actions.md` 同步更新。剩余过渡引用登记在 `test/zhongshu-dependency-allowlist.json`（114 条：112 静态 + 2 动态，只减不增），由 `test/zhongshu-architecture.test.mjs` 精确核对，覆盖 `import`、动态 `import()`、`export ... from` 并排除 `.bak-*`。
- **测试**：新增 `test/zhongshu-adapter.test.mjs` 4 条（契纯校验、门注册/失败/生命周期/路由、入口收拢、业务模块无 raw 注册）与 `test/zhongshu-architecture.test.mjs` 3 条（永久边界、白名单精确匹配、宿主接线静态边界）；重明/观隙/花园/自动采集/对账等旧测试适配新接口。隔离 worktree 全量 **1116/1116、0 fail / 0 skipped / 0 todo**（约 18.6 秒；旧基线 1109 + 新增 7 条）。
- **已知边界**：这是中枢第一步，只完成入口收拢、契 / 门 / 启分层与依赖守卫白名单；兼容 shim 未删，`store/hinge/index.js → governance/raw-archive.js` 这一处依赖环及跨模块引用仍在白名单内，不宣称“业务模块只引用契”已达标；未改检索、权限、写入、真实数据或既有开关默认值。

### 新增 / 重构：重明第二阶段——观隙日记断档迁入统一投递（2026-12-30）

- **分家**：删除 `lib/seam/watch.js` 的 pre-step 投递链，观隙只保留断档供数 `lib/seam/gap-source.js`（资格、日记/账本落笔日、固定原句与落笔事实）和 `xh_seam` 的 `books / gaps / brief` 工具；观隙不再自己插提醒。断档供数仍先查 `seam.enabled`、`adapt.ownerPrivate`、房间、新会话闸、落笔日门槛，再给固定原句「（提醒：日记几天没写了。写不写都行，写点感受、情绪、想法就好，别写成账本。）」；不决定每日次数或投递。新增独立开关 `seam.gapReminderEnabled`（默认 `true`，只有显式布尔 `false` 才关）：只关日记断档提醒，不影响 `xh_seam` 工具或日期时间行。`seam-state.json` 只留落笔事实（`lastWriteSeen / lastWriteSource`），不再承担提醒计数。
- **统一钩子与顺序**：`lib/chongming/index.js` 改为唯一 `agent/pre-step`，同轮先判日期时间行、再判观隙日记断档，同一轮都有时先日期行后日记提醒，原句不改写；只命中日记时仍按旧锚点插到最后一条 claimed 之后（claimed 为空则末尾）。日期消息仍 `plugin:xh-chongming / date-time`，日记消息仍 `plugin:xh-seam / seam-reminder`；不改 system、历史前缀或顺序。日期资格仍只确认过的主人私聊顶层且最后一条 claimed 是真实用户；日记源独立按观隙资格供数。重明默认仍关，关闭时两源都不投，`xh_seam` 工具照常。花园提醒仍只在 `brief` 后追加、回看提示仍独立，均未并入。
- **状态分家与兼容**：`chongming-state.json` 升为 v2，含 `dateLine` 与 `diaryGap`（每房间 `gapKey / lastReportDate / reportCount`，同一断档上限 2）；读取兼容旧 v1 只有 `dateLine` 的状态，下一次写入升 v2。旧 `seam-state.json` 的提醒次数 / 上次提醒日先随事实保留，由重明合并迁入 `diaryGap`，重明状态成功落盘后才剥除旧计数；已存在的重明桶不被旧计数覆盖。日期时间行仍严格：状态写成功才注入，坏档、写失败或时钟倒退不投不覆盖；日记提醒沿用宽容：状态写失败仍投一次且不覆盖坏档，坏档时两源都不投。旧供数层不重复报、升级当天不重置旧断档次数。
- **验证**：新增 `test/seam-gap-source.test.mjs` 7 条（供数资格、门槛、落笔事实、旧计数交还、固定原句、开关解析）与 `test/chongming-diary-gap.test.mjs` 7 条（计数上限、v1/v2 与旧三房形状迁移、统一顺序、写失败严格/宽容、真实供数端到端、独立开关和钩子闸）；`test/chongming-date-line.test.mjs`、`test/chongming-boot.test.mjs`、`test/seam-plugin.test.mjs`、`test/seam-book.test.mjs`、`test/seam-actions.test.mjs`、`test/round4-access-boundaries.test.mjs` 随新契约更新；原 `seam-gapwatch` 的旧钩子测试随旧模块退役，覆盖拆到供数、纯计划与统一钩子三层。隔离 worktree 完整 **1109 tests / 1109 pass / 0 fail / 0 skipped / 0 todo**。未改真实库、配置或现役启用状态；未推远端。
### 新增：重明首期日期时间行投递（默认关，2026-12-30）

- 按《心海·重明讨论方案》第八节首期落地，先只做日期时间行。新增 `lib/chongming/`：`clock-source.js` 只读系统时钟并按 `paths.timeZone` 取本地日期、周几、时分与跨年窗口（跨年带年份）；`date-line.js` 负责成句与资格 / 触发纯判定；`state.js` 管独立 `chongming-state.json` 投递闸；`index.js` 经 `agent/pre-step` 把当轮临时的 user 消息插在最后一条 claimed 之后，不写 system、不重排、不改历史。
- `lib/store/config.js` 新增独立隐藏开关 `chongmingEnabled`，默认 `false`，只有显式写 `true` 才生效，`ALL_FEATURES_ON` / `--features on` 不暗开，可枚举功能键仍为 31 个。`lib/boot/index.js` 在显式开启时挂载并在关闭 / 停机时卸载；资格由现有受众判据给出，只认主人私聊顶层，群聊、访客、子代理 / 转交 / 侧会与判断失败一律不投；只在首个 pre-step 的进入轮、且 claimed 最后一条是真实用户消息时触发。
- 同一房间 / 无房间桶每本地自然日最多一条；先原子写入状态成功才注入，写失败、坏档或时钟倒退则不投且不覆盖，被拒轮次不写状态。重明不查帧库、索引与账本，不新增工具，不写查询日志或诊断记录，不改观隙 `brief` / `gaps` / 断档提醒与花园提醒的原有路径。首期只这一种来源，未接天气 / 节日，也未迁移回看提示或花园提醒。
- 验证：新增 `test/chongming-date-line.test.mjs` 7 条与 `test/chongming-boot.test.mjs` 1 条，覆盖时钟与跨年、资格负例、注入位置、状态闸、坏档不覆盖、默认关、显式开启与启动接线；隔离 worktree 完整 **1115/1115、0 fail / 0 skipped / 0 todo**。

### 整理清减第十八批：仓库说明文档只留现行口径（2026-12-29）
- 归档旧说明：`docs/scope.md`、`docs/gc-diag-spec.md`、`docs/regression.md`、`REVIEW.md` 的清理前副本移到项目归档 `归档/_历史版本/仓库旧文档-20261229/`（两份原本不同的 `REVIEW` 均留档），并从仓库工作树移除。现行入口是 README、`docs/contract.md`、`docs/memory-boundaries.md`；重复治理、证据账、过滤规则与存储说明仍在各自现行文档里。
- 精简 `docs/contract.md` 与 `docs/memory-boundaries.md`：去掉按轮次叠加的审计正文、旧测试计数与重复的访问说明，只保留当前契约与存储承诺；README 去掉历史补丁块、按批重构条目和计数沿革，当前测试口径只在第七节一处。`CHANGELOG.md` 继续保留为逐版历史账。本次没有代码、配置、数据或行为变化。
- 验证：完整测试仍 **1107/1107、0 fail / 0 skipped / 0 todo**。

### 整理清减第十七批：会话世界的纯规则单源（2026-12-29）
- 新增 `lib/hub/session-world.js`：集中渠道串解析、`channelWorld`、`majorityValue` 与 `sessionWorldFromCounts`，把多数取值（并列按 UTF-8 字节序，对齐原 SQLite BINARY 的稳定次序）、渠道前缀优先、场次兜底、私聊渠道遇群场次只向严取群写成同一份纯规则；`parseChannel` / `channelWorld` 仍经 `audience.js` 重导出，旧调用方不变。
- `audience.sessionWorld` 仍按单个会话读 `frames.channel` / `frames.scene` 的分组计数，旧库缺列仍分别退场次 / unknown；`report.sessionWorldResolver` 仍一次读取全表每会话计数。只统一计算，不合并两处读库方式，不改权限门、清除门、诊断降级或输出结构。正常渠道 id / 场次结果不变；原报告侧对极边缘的非 BMP 并列值按 JS 字典序，现统一随受众原 SQL 的 UTF-8 字节序对齐（普通 QQ 号不受影响）。
- 验证：新增 `test/cleanup17-session-world.test.mjs` 2 条，直接写定期望，覆盖多数/并列/缺省兜底/冲突/未识别渠道，并用同一临时库对上 `sessionWorld` 与实际 `buildRoomLedger` 的 `unknownWorld`。隔离 worktree 完整 **1107/1107、0 fail / 0 skipped / 0 todo**。

### 整理清减第十六批：慢路实体复用候选 speaker，去掉重复回查（2026-12-29）
- `lib/hub/scan/fast.js`：候选列增加 `e.speaker`，候选对象以非枚举的 `speaker` 字段携带原值；不进入 `Object.keys`、对象展开、JSON 或对外 hits，不改变候选形状。
- `lib/hub/scan/exact.js`：慢路和索引失败回落改为 `entityMapFromTable(candidates, entitiesEnabled)`，直接用候选已带的 `speaker` 调原 `entryFacts` 口径，删除按 400 分批的 `SELECT entryId, speaker FROM entries` 与 `speakers` Map。仅查询有实体词才算的条件、快慢路结果口径、评分、权限、门槛与返回结构不变。
- 验证：新增 `test/cleanup16-speaker-entity.test.mjs` 2 条（非枚举候选字段；快慢路对有/无说话人昵称条目的 `entityBoost` 与 score 一致，SQL spy 确认不再另查 entries；旧基线 a2f2b3b 能复现失败）。隔离 worktree 完整 **1105/1105、0 fail / 0 skipped / 0 todo**；固定合成库 10 项与 a2f2b3b 规范化计时后 `diffKeys=0`（该 fixture 不覆盖说话人实体请求，新增路径由独立断言覆盖）。
### 整理清减第十五批：先筛出可见候选，再装载特征与打分（2026-12-29）
- `lib/hub/scan/exact.js`：召回后先执行调用方传入的 `visible` 裁决；后续的实体集、三元组覆盖与 `scoreCandidate` 只对可见候选进行，删去「全量候选先打分、再按 `visibleIds` / `gatedScored` 二次过滤」旧分支。隐藏条目不进入门槛分母、放宽判定、排序、折叠、分页、总数或诊断内参，也不占特征/评分预算；全隐藏时零结果、不放宽。权限判据、评分公式、阈值、SQL、写入口与动作返回结构未改；原有无 `visible` 直调等价。
- 验证：新增 `test/cleanup15-visible-before-score.test.mjs` 2 条，直接断言 `visible` 回调发生时特征尚未挂载、隐藏候选裁决后不再被读取或挂特征、全隐藏时 `budgetCut` 为空且计数为零。隔离 worktree 完整 **1103/1103、0 fail / 0 skipped / 0 todo**。只读活库抽样 14 条 find 查询并确定性隐藏 75% 候选作前后对照：输出规范化后逐项相同；score 阶段合计约 101.7→30 ms，总耗时约 2.22→2.05 s（计时会波动，仅作趋势参考）。这取代了「先全量打分再滤」的旧顺序，不改召回候选池或任何权限门。

### 整理清减第十四批：find 独立成检索动作模块，actions 只作入口与分发（2026-12-29）
- 新增 `lib/hub/action-find.js`（359 行，导出 `find`），原样承接 `actions.js` 的 `find` 及其私有辅助 `DEGRADED_TEXT`/`degradedNote`/`termProbe`；`termProbe` 的访客恒为 null、主人零命中才查词、缺词与隐藏同答等规则不变。证据强弱、排序/折叠后的分页、时间锚与空窗回退、访客二次防线、告警文案、阈值与返回字段均未改；路径、权限、查询、折叠与所有规则保持原样，原可选诊断记录行为也照旧。
- `actions.js` 428→72 行，只留 `runAction`/状态收口、入口过滤参数预检、管理动作通道兜底与动作分发；删除已迁走的导入，按原样保留对外再导出；`runAction` 内 `case 'find'` 原样调用新模块。`action-find.js` 从既有 `audience`/`access-gate`/`action-params`/`action-scope`/`evidence-format`/`status` 等取用同一份规则，无副本、无环，`audience.js`、`access-gate.js` 未改，不加新权限门。
- 验证：`node --check` 通过；find 相关 20 个测试文件 **223/223**（含 actions、场景/受众边界、time-anchor、T-149 flip、T-99 证据档、T-175 门槛、T-86 判定留痕、recall、T-151/152 与 smoke）；固定合成库 10 项前后 `diffKeys=0`。隔离 worktree 全量 **1101/1101、0 fail／0 skipped／0 todo**（约20.69s）；未新增测试。动作面已逐项拆出，actions 只保留入口与分发；早先留着的保留项另计，不混为本批。

### 整理清减第十三批：list 与 sessions 拆成独立目录动作模块（2026-12-29）
- 新增 `lib/hub/action-list.js`（124 行）承接原 `actions.js` 的 `list`，新增 `lib/hub/action-sessions.js`（123 行）承接 `sessions`；导出后由 `actions.js` 的 `runAction` 分发调用。可见性门、访客空态与汇总、过滤与目录范围、自动/已确认折叠、邻居标记、相对日期注记、预算与返回字段均原样搬迁，未改规则、SQL、文案或写入面。
- 把 `list` 与 `find` 共用的 `reldateOptions`、`lineMark` 移到已有纯模块 `lib/hub/evidence-format.js`（145→168 行）导出，两处各取同一份，没有副本；该模块仍只读输入，不查库不写状态不改分。`actions.js` 删除失效的导入，665→428 行；`DEGRADED_TEXT`/`degradedNote`/`termProbe`/`find` 与分发仍暂留。依赖单向，`audience.js`、`access-gate.js` 未改，不加新权限门。
- 验证：`node --check` 通过；list、sessions、场景边界、受众门、工作区/私聊兼容与 smoke 等 12 个测试文件 **154/154**；隔离 worktree 全量 **1101/1101、0 fail／0 skipped／0 todo**（约20.71s）。固定合成库 10 项（含 list、sessions、state 等）规范化计时后 `diffKeys=0`。未新增测试；剩余 `find` 与动作分发仍待后续批次，不称拆完。

### 整理清减第十二批：state 动作独立，共用作用域统计下沉（2026-12-29）
- 新增 `lib/hub/action-scope.js`（245 行），承接原在 `actions.js` 的作用域统计 `scopeStats`、访客可见规模 `guestScopeStats`、涉事会话 `involvedSessions`、规模/范围对照与同步台账等只读辅助；`lagLabel` 只在模块内部使用。`actions.js` 与 `action-state.js` 共用这一份实现，没有复制规则；删除 `actions.js` 中已无引用的 `THINK_NOTE` 常量。
- 新增 `lib/hub/action-state.js`（97 行），承接原 `state` 动作（单条侧车/状态与主人侧作用域总览）。`runAction` 和动作分发仍留在 `actions.js`，原有入口、调用参数、返回字段、权限门、访客脱敏与文案均未改。
- `actions.js` 980→665 行，依赖方向 `actions → action-state → action-scope → access-gate/action-params` 单向无环，`access-gate.js` / `audience.js` 未改，未出新权限门，也未改数据、写入或检索规则。验证：语法检查通过；actions、actions-sessions、round2-scene-boundary、round4-access-boundaries、audience-gate、audience-failclosed、t105-status、smoke 定向 **136/136**，隔离完整 **1101/1101、0 fail／0 skipped／0 todo**（约19.7s）；固定合成库 10 项路径规范化计时后 **diffKeys=0**。未新增测试；剩余编排尚未全部拆完。

### 整理清减第十一批：主人侧运维动作并入管理复核模块（2026-12-29）
- 将 `actions.js` 的 `formatBytes`、`gc`、`integrityLine`、`diag`、`usageReport` 原样迁入 `lib/hub/action-admin-review.js`；`gc`、`diag`、`usageReport` 由该模块导出供 `actions.js` 分发调用，`formatBytes`、`integrityLine` 只在模块内部使用。模块头说明扩为主人侧管理、复核与运维动作；`runAction`、动作名、管理通道预门与状态收口均留在 `actions.js`，公开导出未变。
- 原先只有 `gc`/`diag`/`usage-report` 使用的 `adminBlock`、`truthy` 现在直接在同一模块内复用，无副本。`gc` 仍默认只预览，`confirm:true` 才删、`withEntries:true` 才连带删库条目、`vacuum:true` 才收缩；`diag` 的各行顺序、降级与只读口径、`usage-report` 的脱敏与透传均未改。`actions.js` 删除已迁走的导入，1285→980 行；`action-admin-review.js` 149→456 行；依赖仍单向 `actions -> action-admin-review -> store/access-gate 等`，无环。
- 验证：语法检查通过；gc、diag-report、round2-usage-action、usage、round4-diagnostics、context-cost、actions、actions-sessions、round5-polish、t105-status、panel 定向 **139/139**，隔离完整 **1101/1101、0 fail／0 skipped／0 todo**（约21.5s）；固定合成库 10 项主路径/失败路径规范化耗时后业务字段相同（唯一差为计时文本与 `cost.scan`）。未新增测试；这是剩余主人侧动作按面收拢的又一步，不表示所有动作已拆完。

### 整理清减第十批：read 与 read --block 回看动作独立成模块（2026-12-29）
- 新增 `lib/hub/action-read.js`（278 行）承接原在 `actions.js` 的 `readBlock` 与 `read`；`read` 由新模块导出，`runAction` 的 read 分发仍留在 `actions.js`。逐条可见性、访客门与块级隐藏、预算扣费、条目/数字 seq 回退、相对时间标记与“不回捞思考原文”等规则原样搬迁，未改判定、SQL、文案、返回字段或写入面。
- 共享的 `TRUNCATED_HINT` 从 `actions.js` 移到 `evidence-format.js` 并作为同一常量供两处导入，未复制文字；`MODEL_STAMP` 随 read 迁入；顺手删掉 `actions.js` 已无引用的 `readThinkingCold` 导入。`actions.js` 1549→1285 行；依赖方向 actions → action-read → access-gate / action-params / blocknote / evidence-format / usage 等，无环；`access-gate.js` 与 `audience.js` 未改。
- 验证：语法检查通过；thinking-read、block-audience、blocknote、actions、actions-sessions、audience-gate、round2-scene-boundary、round4-access-boundaries、t105-status 定向 **126/126**，隔离完整 **1101/1101、0 fail／0 skipped／0 todo**；固定合成库 10 项路径规范化计时后 **diffKeys=0**。未新增测试；这是动作面继续按块拆出的又一步，不表示全部编排已拆完。

### 整理清减第九批：主人侧管理/复核动作独立成模块（2026-12-29）
- 新增 `lib/hub/action-admin-review.js` 承接原在 `actions.js` 的管理通道门 `adminBlock`、布尔入参归一 `truthy`，以及 `orphans`、`reassign`、`delete-entry`、`review-queue`、`review-done`。各自用到的 `parseTags` 与风险标签表一起移动；所有查询、SQL、写入口、文案、返回字段与权限边界原样保留，未改数据或规则。
- `actions.js` 从新模块导入这些动作与两个共用辅助（未迁出的 `gc`、`diag`、`usage-report` 仍用同一个 `adminBlock` / `truthy`，没有副本）；并移除已不再使用的 `reassignSessionCwd`、`setEntryTags`、`tombstoneEntry`、`normalizeCwd` 导入。动作文件 1687→1549 行；新模块 149 行。依赖方向为 actions → action-admin-review → access-gate/store，无环；没有向 `access-gate.js` 加职责。
- 验证：管理/复核、动作、受众门、gc、诊断、索引、usage 等定向 **170/170** 通过；隔离 worktree、开发仓、发布仓完整均 **1101/1101、0 fail／0 skipped／0 todo**；固定合成库 10 项主路径与失败路径规范化计时后 **diffKeys=0**。未新增测试；这是管理动作按面拆出的又一步，不是全部动作编排已拆完。


### 整理清减第八批：quote 原话入口独立成模块，共用参数辅助下沉（2026-12-29）
- 新增 `lib/hub/action-quote.js` 承接原在 `actions.js` 的 `quote(db, args, budget, cfg)`、`oneLine`、`QUOTE_FRAGMENT_MAX = 200` 和原注释。过滤、可见性、排序、分页、`scanned` 口径、文案与返回结构均未改；入口仍是 `runAction` 的 `quote` 分支（它此前不是公共命名导出）。
- 新增 `lib/hub/action-params.js` 承接 `resolveLimit`、`pushDateConds`、`cwdLabel`、`scopeArgs`、`scopeCwd`、`scopeClause` 六个共用参数/范围辅助；`actions.js` 与 `action-quote.js` 共用它们，避免动作模块反向依赖 `actions.js`。依赖方向是 `actions -> action-quote -> action-params`，它们不是新的权限门。
- `lib/hub/actions.js` 从 1979 行降到 1687 行，只移出原实现并改为导入，没有重复保留一份规则；未改判定、字段、排序、权限、SQL 或数据。完整测试 **1101/1101 通过**（0 失败 / 0 跳过 / 0 todo）；固定合成库 10 项主路径与失败路径在规范化计时后 **diffKeys=0**。这是动作面切分的又一步，不表示 `actions.js` 其余动作已拆完。


### 整理清减第七批：证据判定与出口文案从 actions 拆为纯模块（2026-12-28）
- 新增 `lib/hub/evidence-format.js` 承接原在 `actions.js` 的 `weakTag`、`findEvidenceGrade`、`findEvidenceNotice`、`originTag`、`queryLine`、`hitVerdict` 及内部 `toolTraceLine`。这些函数只读取已有数值、枚举与文本，不查库、不写状态、不改分；依赖方向是 actions → evidence-format。
- `actions.js` 从新模块导入并继续重导出原六个公开名称，所有调用点与输出不变。未改规则、字段、文案、排序、阈值、权限、SQL 或数据；未新增开关或测试。
- 完整测试 **1101/1101 通过**（0 失败 / 0 跳过 / 0 todo）；固定合成库 10 项主路径与失败路径在规范化计时后与整理前逐项相同（`diffKeys=0`）。这是大文件拆分的下一步，不代表 `actions.js` 其余动作已拆完。新增回归与证据文案/调用边界由现有测试与前后对照确认。

### 修复：会话场次只由来源定（示例房甲混合场不再整屋升群聊，2026-12-27）
- **根因与修复**：`lib/store/hinge/process/parse.js` 删掉「同一会话里 ≥2 位不同具名群说话人 → 整场升 group」的旧例外，`session.scene = baseScene`（channels 映射 / source.scene / 标题与旧桥前缀 / 默认 private），不再把整间房判成群；从 `process/text.js` 与 `process/index.js` 移除 `sceneWithGroupEvidence` / `GROUP_SPEAKER_MIN`。群信封只标那一条：该条 `identity=heard` + `tags.groupEnvelope` + 条级 `channel=qq-group:<群号>`；同场主人 plain 仍 `owner` + 私聊渠道。`frames.channel` 随场次（真群 `qq-group:<主群号>`；带桥私聊证据的私聊 `qq-private:<号>`；桌面留空），`entries.channel` 按条回填，出站只在同帧入站渠道唯一时跟随。
- **重算脚本**：`scripts/t151-recalc.mjs` 扩为同步重算 `frames.scene` / `frames.channel` 与全部 `entries.channel`（+ 既有 inbound identity/tags），仍默认 dry-run，`--apply` 先 `VACUUM INTO` 备份、单事务更新、幂等；脚本不自动运行，重算不在测试中写活库。
- **兼容门**：`lib/hub/audience.js` 新增 `sessionGroupEnvelopeEvidence` / `seamAllowPrivateSessionHit`；示例房甲这类混合场回 private / qq-private 后，只要会话里仍有点名群（`seam.seamAllow`）≥2 位具名说话人的旧式群房证据，观隙 `seamAllow` 与花园示例房甲例外继续沿用；其它屋、未点名群、单人群信封不命中；R-06 受众判定不放宽。测试：`t151-group-envelope` / `channel` / `t35-mixed-audience` / `t151-recalc` / `t24-t34-attribution` 旧「整场升 group」断言改为新口径；新增 `test/t151-scene-private-compat.test.mjs`（与下一条合计 3 条回归）。
- **示例房乙私有例外（2026-12-28）**：`lib/garden/actions.js` 新增 `EXEMPT_PRIVATE_ROOM = '示例房乙'`，`lib/hub/audience.js` 的 `seamAllowPrivateSessionHit` 支持 `minSpeakers` / `requireOwner`；仅 `示例房乙` 屋的 `private` 会话、点名群有至少 1 位具名说话人的群信封证据且有至少 1 条 owner 入站条目时沿用花园例外（别屋 / 群世界 / 未点名群 / 无主人证据仍拒）。该门同时覆盖 `xh_garden` 读/写与经同一道门的 `brief` 花园提醒；经 groupException 放行的提醒用 `group-<sessionId>` scope，不占主人当日标记。新增回归合计 3 条，全量 **1098 tests / 1098 pass / 0 fail / 0 skipped / 0 todo**。只读核对活库：示例房乙主会话 `aaaa1111…` 在备份后回填 3 条 `entries.channel = qq-group:1000000001`（帧仍 337 条 private / channel null）；其他历史场次未据此宣称已全库重算。
- **文档与口径对齐**：README 第四节/花园提醒段、`docs/contract.md` §11、`docs/memory-boundaries.md` 同步：花园例外范围、`brief` 的同一道门及 `group-<sessionId>` scope、仅核对到单会话回填状态；`lib/garden/index.js` 的工具描述补全新例外。`docs/scope.md` / `docs/regression.md` 等历史快照不改正文。

- **R-06 private 认主修订（2026-12-28，通用规则）**：`lib/hub/audience.js` 的 `sessionIdentityEvidence` 不再只认唯一非空入站身份：private 世界且调用方无显式身份时，允许 `owner` + 仅带 `tags.groupEnvelope=1` 的 `heard` 旧群回放残留补认 `owner`；无信封 heard、空身份、external/unknown/auto/plugin/model 等其他身份混合仍不认主。`audienceOf` 在 private 分支调用该证据（此前只有花园/观隙的 `audienceOfSession` 用，`xh_suliu` 实时路径取不到身份一直判 guest），并覆盖 `audienceOfSession`；显式非 owner 身份不被覆盖，群世界始终 guest。现库口径下示例房甲 `cccc…`、示例房乙 `aaaa1111…`、示例房丙 `bbbb…` 三个 private 混合场由 guest 补认为 owner（均为历史群信封残留）；以后房间迁移完成后可再收紧。新增 `test/t152-private-owner-mix.test.mjs` 2 条（正向含经溯流翻到别的会话；负向覆盖无信封 heard、其他身份、群世界、显式非 owner 身份），同步更新 `round4-access-boundaries` / `recall-entry` / `t151-group-envelope` / `t151-scene-private-compat` 受影响断言；全量 **1100 tests / 1100 pass / 0 fail / 0 skipped / 0 todo**。README 第四节/花园段、`docs/contract.md` 5.5/§11、`docs/memory-boundaries.md` 已同步。

- **房间工作区隔离（2026-12-28）**：`lib/store/config.js` 新增 `workspaceAllowlistForCwd`；`boot` 工具面与 `chat` 源在主人侧统一取“本房间 cwd 前缀树下”作 `__workspaceAllowlist`，房间会话不再叠加全局 `workspace.allowlist`，并强制收回 `allWorkspaces`；非房间会话才沿用全局名单 / 跨区配置。`state` 范围对照改用实际生效的 allowlist。现库核验：示例房甲只出 `home`（22 会话）、示例房丙只出 `示例房丙`（9 会话）、示例房乙只出 `示例房乙`（22 会话），无房间归属的 57 条旧会话不再被房间检索看到。README 第四节/工作区目录墙、`docs/contract.md`、`docs/memory-boundaries.md` 已同步；`test/workspace-allowlist.test.mjs` 新增 1 条回归，全量 **1101 tests / 1101 pass / 0 fail / 0 skipped / 0 todo**。

### 整理清减第六批：旧设置键下次保存剥除与历史横幅校正（2026-12-27）
- `lib/store/settings.js` 的 `FileStore.mutate` 在正常保存时调用 `stripRetiredSettings`：从本机覆盖层的顶层 `features` 与 `xinhai.features` 副本中删去三个已移除旧键，保留未知字段、其他功能值及非对象输入原样；不主动改写磁盘，等你下一次正常保存时才顺带剥除。只读加载旧配置仍静默忽略旧键。新增 1 条回归覆盖顶层/内嵌旧键、无关字段保留与再次保存；全量 1095/1095 全绿。
- `docs/gc-diag-spec.md` 第二个历史横幅改为“当时设计意图，以现行文档为准”，首个横幅也不再引用冲突旧句；盘点报告文首标明“按批次追加，当前状态以第五批结论为准”。不改变任何安全门、现行规则或真实库数据。
### 整理清减第五批：动作面的访问/可见性门抽成共用模块（2026-12-27）
- 新 `lib/hub/access-gate.js` 承接 `actions.js` 开头的访问与可见性共用辅助：`committedOnly` 查询片段、群证据 SQL、`guestGroupEvidence / guestVisible / visibilityGate`、受众/诊断侧与通道判定、`gateBlock`、会话短号归一/唯一匹配及可见性过滤、相邻轮 `contextFlags`。它只含纯判据与查询辅助，不执行动作也不写业务状态；依赖方向 actions → access-gate → audience，无环。
- `lib/hub/actions.js` 从新模块引入原实现；原有公开导出 `guestGroupEvidence / guestVisible / resolveSessionId` 继续从 actions 重导出，调用方 import 不需改。未改任何规则、字段、排序、权限门、数据库访问或文案；旧 `actions.js.bak-cleanup5-20261227` 与本次隔离 git 历史可取回。
- 验证：隔离 worktree 全量 **1094 tests / 1094 pass / 0 fail / 0 skipped / 0 todo**（约18.95s），访问/会话定向套件全过；固定合成夹具 10 项主路径与失败路径输出与整理前第四批基线规范化后 `diffKeys=0`。无新增开关/配置/数据变化，不改变预算和对外契约；数量不变。

### 整理清减第四批：删除三个失效占位开关，旧设计文档标为非现行（2026-12-27）
- **按主人拍板彻底移除三个旧开关**：`nicknameIdAttachEnabled`、`bridgeIdAttachEnabled`、`thinkingReadEnabled` 从 `DEFAULTS.features`、装配注释、前端标签/分组、`cordis.patch.yml` 示例、README、contract、memory-boundaries 及当前代码注释中删除。没有后端隐藏占位；默认 features 由 34 键（29 true / 5 false）变为 **31 键（26 true / 5 false）**，`ALL_FEATURES_ON` 为 **27 true / 4 false**。配置合并仍只认默认键表，旧 settings 中的三键被静默忽略，不报错也不生成到解析结果。
- **行为保留**：普通 `read/state`（含 `thinking:true`）永不回捞冷存思考原文，仍只回正文/字数提示；新采集不再读桥历史回挂或昵称自动补号，已有显式 `userId` 保持不变；手动回填脚本及直接对齐 helper 不动。新增 `test/cleanup-removed-switches.test.mjs` 2 条：旧配置 trues/falses 三键加载后 features 与干净默认一致且键不进入结果，缺省库 list 输出一致。`thinking-read` 等旧测试去掉失效开关维度但保留全部行为断言，`bridge-history`/`nickname-id`/`audit-060` 清掉旧开关夹具；`quick-pool` 默认键数断言改 31/26/5。
- **保留项**：主人明确 `archive.provider`、未引用公开导出与转发门面暂不进清减，原样保留；`recallBoostBase`、`fusion.recall` 与所有安全/可见性/清除规则不动。
- **旧文档降历史指针**：`docs/scope.md`、`docs/gc-diag-spec.md`、`docs/regression.md` 原地保留，顶部加醒目「历史快照 / 非现行（2026-12-27 整理）」并链接 README/contract/memory-boundaries；旧正文不复制到现行权威文档。README 树形说明及测试入口不再把 regression/scope 当现行口径。
- **验证**：隔离 worktree 全量 **1094 tests / 1094 pass / 0 fail / 0 skipped / 0 todo**（约20.11s）；与整理前基线比较 10 项主路径/失败路径输出规范化后 `diffKeys=0`。不改数据库、预算/权限/运行逻辑或真实配置；旧键仅被忽略。

### 整理清减第三批：房间归屋复用唯一认屋函数（2026-12-27）
- `lib/hub/report.js` 的房间账 `roomIndex` 不再复制归一化/分段最长前缀匹配，改为调用 `store/config.js` 的 `roomOfCwd` 仅保留按规整 cwd 查索引的缓存及 `indexOf` 映射；房间表仍先走既有 `parseRooms`。同一 cwdKey 并列时沿用首个房间，空/无匹配仍 `-1`，不改任何热路径或返回字段。
- 验证：`test/diag-report.test.mjs`、`test/cleanup-shared-rules.test.mjs`、`test/round5-polish.test.mjs` 共 21 条通过；另在临时合成库对 11 种 cwd（重叠子目录、同前缀非目录、大小写、空/根路径、跨盘）与 5 间屋比较旧/新 `buildRoomLedger` 的完整对象和 `roomLedgerLines` 文本，均相同。全量 **1092/1092 通过，0 失败 / 0 skipped / 0 todo**；无新增测试数，无数据库/配置/权限变化，不重载。

### 整理清减第二批：时区与渠道/世界归一判据单源（2026-12-27）
- `lib/hub/filters.js` 删除本地 `validTimeZone` 副本，直接使用 `lib/store/hinge/derive/text.js` 的 `normalizeTimeZone`（默认与非法时区回退、trim、Intl 校验同口径）；过滤区间与日界仍沿用原导出函数及默认参数。
- `lib/hub/report.js` 删除本地 `normalizeChannel` / `channelWorldOf` 副本与旧注释，分别复用 `lib/store/hinge/process/text.js` 的 `normalizeChannel` 和 `lib/hub/audience.js` 的 `channelWorld`；保留 `report` 的既有导出名与内部调用（导入别名 `channelWorldOf` 后同时导出，避免导出别名不等于局部绑定）。依赖方向：audience → store/db，report → audience/process text，无环。
- 新增 `test/cleanup-shared-rules.test.mjs` 2 条：report 两出口与唯一实现同引用并对 28 种渠道样本同输出；filters 时区与 canonical 归一对 18 个值（含空、空白、非法、带空白、数字、false）的日界/区间一致。另运行旧/新模块对拍 `helperDiffs=0`，10 个主路径/失败路径输出规范化后 `diffKeys=0`。隔离树全量 **1092/1092 通过，0 失败 / 0 skipped / 0 todo**；只做判据单源、不改总分/门槛/输出/权限/数据。

### 整理清减第一批：只读基准/探针归档与无消费空壳配置移除（2026-12-27）
- **移出 43 个一次性脚本，不改运行链路**：从开发仓 `scripts/` 归档 `bench-*.mjs` 30 个、`trillion-*` 探针 4 个、`audience-tripwire` / `backlog-split` / `calibrate-cover` / `score-compare` / `score-dist` / `stale-trigger` / `t125-verify` / `twostage-check` / `verify-t138` 9 个，原字节存项目归档《04-实验与度量 / 整理清减移出-一次性脚本-20261227》并附 SHA-256。保留仍被现行脚本、测试或文档引用的 `bench-common`、`bench-draft`、`recall-benchmark`、`make-bench-cases`、`t152-channel-stats` 及 `bench-cases` JSON 模板；插件发布包原本就不含 `scripts/`，本次无运行/自动测试依赖被移出。
- **删无行为空壳配置**：`DEFAULTS.recall.tauDays/windowTau`、`DEFAULTS.budget.thinking`、`BudgetTracker.thinkingUsed/chargeThinking/remainingThinking` 从配置合并、面板白名单与状态、前端分组及输入项移除。源码实测无运行时消费者（普通 `read/state` 已永不回捞思考原文），旧 `recall` 覆盖项不再出现在解析结果且不报错；保留 `lib/store/ledger.js` 的独立衰减函数供直接回放，未删任何仍被测试/实验引用的算法。同步 README / `cordis.patch.yml` 示例注释并修正旧开关说明与默认键数（34 键 29 开 / 5 关，`ALL_FEATURES_ON` 30 开 / 4 关仍关）。
- **删零引用内部 helper**：`lib/governance/erasure-ledger.js` 的 `rawPurgeOnlyPlaceholder()` 与 `lib/governance/dsh-session-slice.js` 的 `readDshSessionFile()` 不属包 `exports` 白名单且全库零引用，连同后者不再使用的 `node:fs` import 一并删除；其余被包通配导出的未引用 helper 仅列待拍板，不当内部死代码删。
- **本批边界**：只做盘点与上述零行为改动；`nicknameIdAttachEnabled` / `bridgeIdAttachEnabled` / `thinkingReadEnabled`、`recallBoostBase` / `fusion.recall`、`archive.provider` 等兼容或量纲敏感项未删，保留为待拍板/不动；不改数据库、配置运行值、活库、账本、运行时接口或权限。
- **验证**：改前/改后隔离工作树完整测试均 **1090 tests / 1090 pass / 0 fail / 0 skipped / 0 todo**；同一合成夹具的主路径快照（list/find/find 无命中/quote/read/state 总览与单条/sessions、彻底清除预览、原始留档缺源失败）10 项业务字段全同，仅耗时数字与 `cost.scan` 计时为运行波动。候选盘点、待拍板项与后续合并建议另存讨论备案，不在本批顺手执行。

### 第四轮审阅 R4-01–R4-27 修复总汇（2026-12-27 深夜）

- **彻底清除与可靠写入（r5-erasure，R4-01/02/04/05/06/25）**：按真 schema 的 `entries.rowid` 清 `terms` / `trigrams`，异常 TEXT 查法不再让索引残留；新增 `lib/store/hinge/intake/erasure-gate.js`，`collectRun` / `importAll` / `reconcileOnStartup` / `rebuild-from-cold` 在写前按会话查清除账，`erasing` / `erased` / 坏账 fail-closed 一律停采零写（同会话之后的新发言也不复活，含显式 `erasureRoot` 且不靠 cwd）；清除过程在清除账锁内调用重复账本 mutator，与持锁写入并发时等锁并保留对方新增；原始留档锁只回收 pid 已确认退出的陈锁（活锁再旧也不抢）；prune 先持久写 prune 意图再删 blob，中断后 list/verify/backup 仍健康、下次对账清孤儿；清除账锁带 owner token，旧 owner 不能释放别人新锁。R4-03 仍按已定案口径（整会话 cold 整目录、该会话原始档整份失效）在预览/文档明示，不伪称逐条可归属。
- **采集与回挂（r5-collect，R4-07/08/09/10/27）**：写前失败也记冷却且不挡后一份，`onlySession` 同遵守 `known`；committed 后增长失败的冷却、按会话有界 failed 批次（`<= MAX`）、同时刻不重复记；桥历史同窗口包含只计数，不写 `userId` / `mentionedUserIds`（昵称 resolver 也不自动写号）；`archiveGaps` 先 `captureRaw` 留档再 `copyToCold` 并按真实 sha 校验，`coldGaps` 用 `describeColdFile` 真 sha 补录，留档失败不覆盖旧 cold、空哈希 copy 被 `importAll` 拒；主库 `frames.db` 迁移阶段损坏只报帧库损坏，不隔离健康 `index.db`；`ingest` 的 `frameCount` 只计真实 INSERT（重采同帧不算新增）；月日相对日期当前实现为前后一年取不到时放宽 ±8 年找最近合法闰日（如 2099→2096-02-29），等距偏过去。
- **访问边界（r5-access，R4-12/13/15/16/17/18）**：观隙 `brief` 只有成功且通过花园同一道门（主人私聊，或仅 `示例房甲` 群 + `seam.seamAllow` 点名）才读提醒条数；`seamAllow` 不等于花园授权，未授权群/判不明/缺 `exec` 不读不写；授权群独立 scope `garden\state\<room>.remind.group-<sessionId>`（不占主人当日 `.remind`），主人私聊仍用旧标记。`recallBoostEnabled` / `usageLogEnabled` 显式开也只主人侧 `find` / `read` 写 `recalls` / `usage_samples` / `open_rank`（`adopted`），访客有命中或 read 也一律不写；`query_log` / `decision` 仍由 `logging.queryLogEnabled` 独立控制。`audienceGateEnabled:false` 下受众探测抛错也直接 `audience_denied`（note「受众判定失败，已拒绝；受众门关闭时也不回退主人侧。」）；访客 `list` / 无 `entry` `state` 空态统一「这一圈没有对你可见的记忆。」，`sessions` 空页统一「这一圈没有对你可见的会话。」且不附总数、无 `cwdLabel`，访客 `session` 短号只在当前可见条目所属会话里解析（隐藏前缀与不存在同句，不挡可见同前缀）；主人照常。
- **文档与低风险（r5-polish，R4-19/20/21/22/23/24/26）**：确认预览显示说话人/角色身份来源差异并明示「同文不等于同一人」；面板回环/同源/通道与默认 dry-run 已只读验证；R03 用真清除入口和整目录哈希证明缺 `--confirm` 零写；文档说清条件跳过、日期集内 GC、实际恢复守卫、观隙 brief 会写提醒标记、seam 旧兼容与示例房甲群例外；`recall-hint` 注释不再称不开库。详见本节开头 P2 与低风险项各条。
- **验证**：新增 `test/round5-access.test.mjs`、`test/round5-collection.test.mjs`、`test/round5-erasure.test.mjs`、`test/round5-polish.test.mjs` 等定向回归；隔离工作树完整 node --test 为 1090 tests / 1090 pass / 0 fail / 0 skipped / 0 todo（当次环境；条件跳过另计）。本轮新增 31 条专项回归：round5-access 5、round5-collection 12、round5-erasure 6、round5-polish 8。

### 修复 / 文档：第四轮审阅 P2 与低风险项（2026-12-27 夜）
- **R4-27 月日闰年** `lib/hub/text/reldate.js`：`monthDay` 在基准年前后一年取不到合法日期时，放宽到 ±8 年寻找合法月日（如 2099-01-01 / 2099-12-31 → 2096-02-29，2100-03-01 → 2104-02-29；等距仍偏过去）。只增生 2 月 29 日的候选年份，不造 2100-02-29；2 月 30 日、13 月 1 日仍 invalid-date。`test/t44-reldate.test.mjs` 新增该组用例。
- **R4-19 确认预览知情** `scripts/memory-candidates.mjs` 的 `--show` 输出增加 `说话人 / 角色 / 身份 / 来源 / 用户号`（`speaker` 与 `userId` 只在表有该列时可读，缺列仍兼容旧假表）；`scripts/duplicate-action.mjs preview` 打印每条的这些字段，并在组内说话人 / 角色 / 身份 / 来源不一致时明示「同文不等于同一人」，空 speaker 时说明只能按角色 / 身份 / 来源区分。预览仍不向账本写说话人或原话；没有给确认加自动拦截。`test/duplicate-actions.test.mjs` 新增男女同文组（ownerSpeaker）与身份差异、旧库空 speaker 的断言。
- **R4-21 零写断言**：`test/round4-storage-reliability.test.mjs` R03 改用带 `--root` / `--erasure-root` 的真清除入口，在临时 data root 造条目并对整个目录做递归文件大小 + SHA-256 快照：缺 `--confirm` 退出 1 前后完全相同且不产生清除账；预先放一份旧账本时前后也不变（不只是看状态码）。
- **R4-20 只读验证**：新增 `test/round5-polish.test.mjs` 覆盖回环 Host（只认 localhost / 127.0.0.1 / ::1）与同源 Origin / Referer / sec-fetch-site / 默认端口边界、面板 `/action` 非回环与跨源 403 且不打到 adminAction、管理动作 channel 门（tool 拒；panel / cli 走通且 boot 的 adminAction 强制 `__channel:'panel'`，panel 不能冒用 cli 或 tool）、`admin.mjs` 的 delete-entry / gc 默认 dry-run 只预览不改逻辑状态。只读验证未发现需要改代码的真缺口（未比较 http/https scheme 的一点理论差异只作记录）。
- **R4-22 文档口径**：README / CHANGELOG / regression 不再把「0 跳过」写死为无条件事实；说明缺 `lib/seam`、缺 `7zr/7z`、文件系统不支持 junction/hardlink 时对应用例条件 skip，跳过不算通过。README 花园段删除状态型点名数字（群号名单不再抄进文档）；保留 2026-12-26 示例成员同意的示例房甲群例外说明。
- **R4-23 gc 文档**：README 与 `docs/gc-diag-spec.md` 改为实际「先按 session / olderThan 过滤出日期集，该日期集总量超过 maxBytesMb 才从最旧剪到线以下；未超则无候选」（日期集内裁剪，不是全冷存总量上限）。
- **R4-24 恢复措辞**：`docs/memory-boundaries.md` 与 `scripts/drill-restore.mjs` 的 `restoreBlockReason` 对齐：恢复 / 演练读清除账，存在 `erasing` / `erased` 或账本损坏就拒绝；不把「没有通用实弹替换恢复流程」当作不设防。
- **R4-13 / R4-14 / R4-16 现行说明**：README 写明观隙 `brief` 仅当经花园同一道门才可能写提醒 scope 标记，并非完全只读；写明 `seam` 段缺失时按旧兼容 `enabled = rooms.length > 0`，只有显式 `seam.enabled:false` 才关；写明检索默认不写 `query_log` / `recalls` / `usage_samples` / `open_rank`，显式开启也只主人侧 `find` / `read` 写诊断（访客不写；`query_log` 由 `logging.queryLogEnabled` 独立控制）。`docs/contract.md` 增补第四轮现行边界。
- **R4-26 注释**：`lib/seam/recall-hint.js` 头注释不再声称不打开数据库（authorize 会经 ensureOpen 开库）；明确 authorize 的库读取与 hint 本身不写库、不检索、不取正文。
- **r5-access 现行口径同步（R4-12/13/15/16/17/18）**：README / docs/contract.md / docs/memory-boundaries.md / docs/regression.md 对齐 r5-access 已落代码。观隙 `brief` 仅当成功且经花园同一道门（`cwd` 落屋；主人私聊，或仅 `示例房甲` 群且群号被 `seam.seamAllow` 点名）才读提醒条数并可能写标记；`seamAllow` 只放行观隙正文，不等于花园授权；未授权群/判不明/缺 `exec` 不给数量也不写 mark；授权群独立 scope `garden\state\<room>.remind.group-<sessionId>`，主人私聊仍 `garden\state\<room>.remind`，一天一次按 scope。`recallBoostEnabled` / `usageLogEnabled` 显式开也只主人侧 `find` / `read` 写 `recalls` / `usage_samples` / `open_rank`（`adopted`），访客有命中或 read 也一律不写（无 audience 旧直调仍主人兼容）；`query_log` / `decision` 由 `logging.queryLogEnabled` 独立控制。`audienceGateEnabled:false` 下受众探测抛错也直接 `audience_denied`（note「受众判定失败，已拒绝；受众门关闭时也不回退主人侧。」）。访客 `list` / 无 `entry` `state` 空态「这一圈没有对你可见的记忆。」，`sessions` 空页「这一圈没有对你可见的会话。」且不附总数、无 `cwdLabel`；访客 `session` 短号只在当前可见条目所属会话里解析（隐藏前缀与不存在同句，不挡可见同前缀）；主人照常。
- 本条目所列专项断言计入本轮合计 31 条与全量 1090 条；不在文档撰写阶段提前声称全绿，以合并后双仓实测为准。未对真实记忆确认折叠、开启试验或执行清除，不 push 远端。

### 修复 / 健壮性：第三轮外部审阅三批修复（2026-12-27 晚）
- **可见性与身份收紧**：无 `identity` 且不在主人白名单的私聊判 `guest`；只凭 committed 入站中唯一 `owner` 证据才为库内会话补齐认主，mixed/空仍拒。访客 `termProbe` 不查全库词表；`guestScopeStats` 与 `list` 判空、`sessions` 聚合与首句、`quote` 扫描/隐藏计数、`contextFlags` 邻接标签和 `read` 的上下轮提示都只经过可见性与 committed 过滤，guest 不显示标题、块主题、身份/思考计数/簇等额外元数据。`ownerPrivate(sessionId)` 单独核当前会话是主人私聊，不套 `seamAllow` 群例外；观隙缺此方法、非私聊、外人、异常一律不插也不改状态。
- **诊断停止自动回声**：默认 `recallBoostEnabled`、`usageLogEnabled` 都为 `false`；默认 find/read 不再写 `recalls`、`usage_samples`、`open_rank`，只有显式开启才保留为诊断。评分不再读历史 `recalls`/`usage_samples`，重要度不再读回捞/查询命中；旧记录不回溯删除、也不再影响排序、门槛或重要度。`usage_samples` 已有 `scope_key` 只补兼容迁移；`thinkingReadEnabled` 只保兼容，普通 read/state 都不回捞思考原文；`nicknameIdAttachEnabled` 只留昵称线索，不把 resolver 结果自动写 `userId`/主人身份。
- **保留、清除、备份与可靠性**：原始留档接入 `collectOne/collectRun` 和 `importAll`，在正式入库前以整份源字节留档；留档失败或留档与冷存哈希不一致，该份不入库。到期 prune 不删仍被未到期版本共享的 blob，仅失效到期会话。彻底清除 CLI 现在通过 `import.meta` 主入口实际运行；`confirm` 必须带 `--confirm`，缺参退出 1、预览不改字节。清除账加单机文件锁（活进程不抢），中断的 `erasing` 可幂等续清；重复治理旧备份只删动作/待确认实际涉及该条目的文件，坏件仅计数保留，其他条备份不误删；恢复/演练先核清账。本地/外部旧备份不改写，正式绕过入口不能防人为直接覆盖，详见 memory-boundaries。
- **采集、索引与查询边界**：`collectRun` 不再用旧 offset 续跑，每批取当前未归档的前 N 份。仅 SQLite 损坏/非数据库错误才隔离索引，BUSY/LOCKED 等不再误伤健康索引、原错误保留；重采 upsert 更新 frameId/seq/role；相对月日按离基准日最近年份（平年无 2 月 29 日则不造）。`contextFlags` 邻接只认 committed；时间过滤非法日期维持明确报错。
- **遗留分类**：R04 的整表清 `query_log/usage_samples`、整会话冷存清除是已定案政策，不按逐条可归属假称。R25 大文件复杂度仅记录；R19–R24/R26 的文档口径、注释、空壳审计字段说明与不稳定的环境性跳过/弱断言并非全部改成新测试机制，当时 1059 条全绿也不等于所有条件风险已清除。第三批条件性加固仍在（自动采集 dispose 等待、隙工具关闭重查、自持映射真实路径/文件身份与新目录 fsync、账本字段类型校验）。
- **验证**：新增 `test/round4-access-boundaries.test.mjs` 4、`test/round4-storage-reliability.test.mjs` 6、`test/round4-diagnostics.test.mjs` 1；相关旧夹具补明确 owner 证据/真实 committed 库证据。工作树 `npm test` **1059 tests / 1059 pass / 0 fail / 0 todo**（该次运行 0 跳过；跳过数随环境而异：未装 `lib/seam`、缺 `7zr/7z`、文件系统不支持 junction/hardlink 时对应用例条件跳过，不计通过）。该轮快照改动先在隔离工作树验证，再同步；不改真实记忆和设置，不自动确认真实条目，不 push 远端。

### 新增 / 加固：第三轮已定政策落地与条件性风险（2026-12-27）
- **查询日志独立开关与保留期**：新增 `logging.queryLogEnabled`（默认 `false`）和 `logging.queryLogRetentionDays`（默认 30，1–3650）。默认关时心海工具动作不再写 `query_log/decision`，检索、受众、排序不变；显式开才写。首次激活时间持久在 `meta['logging.queryLogStartedAt']` 且不后移；开启后每次写新日志前自动清激活后到保留期之外的行，旧行不自动删；手动 CLI 仍可预览/确认清理。`scripts/query-log-maintenance.mjs preview|prune --scope expired|all [--confirm]` 只读预览/确认清理且只动 `query_log`，不误伤 `usage_samples`/`recalls`/`meta`。
- **主人侧极短回看路标小试验**：`lib/seam/recall-hint.js` 的 `attachRecallHint` 只在 `features.recallHintEnabled===true` 时挂载，且只对确认的主人私聊首条真实用户发言（`step===1`、`enter`）最多注入一条短提示，不贴原话/候选/分数/数量、不自动查询、不写心海库；群、访客、子代理/转交、身份不明 fail-closed，关闭开关即卸载。提示可能被宿主记入其会话，不是无痕。
- **独立原始留档层**：新增 `lib/governance/raw-archive.js` 与 `scripts/raw-archive.mjs`，并将 `captureRawSource` 接入正式 `collectOne / collectRun`：写库前自动整份留档，失败则本份中止、不写帧库/冷存；默认写清洗规则版本 `xinhai-0.6.5-r3-20261227`（规则变化须手动递增）。把整份源文件原字节按 SHA-256 内容寻址保存到独立 `<数据根>/raw-archive/`，同会话重复采集幂等，元数据只记哈希/大小/时间/会话/源名/规则版本，不存正文或伪称逐字节证明同源；默认保留期 365 天（0 不到期），到期经预览+确认 prune 才删整份版本（不静默自动清）；同一字节被多个会话引用时撤销一个会话只失效该会话版本、不删共享对象；外部备份用 AES-256-GCM 独立密钥并校验 AAD/哈希/认证标签。日常 `read`/`state` 不再从冷存回捞思考原文。
- **主人点名后的彻底清除与恢复拦截**：新增 `lib/governance/erasure-ledger.js`、`scripts/erase-entry.mjs`。默认仅预览不改字节；`confirm --confirm` 才先把动作记入数据根外的 `erasure-actions.json`（`erasing`→完成才 `erased`，清除账损坏/有记录则恢复拦截）。清目标条目正文、哈希、主题/标签/思考工具引用、簇与派生元数据，清相关 sidecar/recalls、索引 terms/trigrams/entities/block_notes，清目标帧摘要元数据；因无可靠逐条归属整表清 `query_log`、`usage_samples`；整会话删 cold 与思考副本；原始档目标会话版本整份失效；移除重复治理账涉及目标条目的计划/动作及旧备份。不删宿主源，不自动执行，不声称可防绕过脚本直接覆盖旧备份。`drill-restore.mjs` 在任何解包前核清除账。
- **第三批条件性加固**：`auto-collect` 的 dispose 等待在途采集/轮询落定后再结束；`lib/seam/index.js` 动作入口和交付前都重验 `enabled`，关闭即不执行不交付；`channel-admin.js` 在词法外补真实路径与文件身份守卫防 junction/hardlink 混写 fish，并在 rename 后 fsync 目录；`evidence-ledger.js` 对表头/每行嵌套字段做类型与范围校验，允许合法负数对账差额、拒绝未知载荷与坏类型。
- **测试与边界**：新增 `test/round3-query-log.test.mjs`（5）、`test/round3-recall-hint.test.mjs`（4）、`test/round3-policy-modules.test.mjs`（3）、`test/round3-raw-intake.test.mjs`（2）；旧测试中把“调用就写 query_log”“read 回捞思考原文”更新为显式开启日志的新夹具与新不回捞契约。全量 **1047 条，1047 过 / 0 失败 / 0 todo**（当次运行 0 跳过；条件跳过取决于环境，见 README 测试节）。文档同步 `docs/memory-boundaries.md`、`docs/contract.md`、`docs/regression.md` 与 README。未对真实活库执行清除/确认、未改宿主源、未 push；外部原始备份副本与任意手工拷贝无法自动抹除，见边界文档。
### 修复 / 健壮性：第二轮外部审阅（2026-12-27）
- **访客边界与可见集先行**：`lib/boot/index.js` 即使在 `audienceGateEnabled:false` 时仍探测执行上下文；识别到群聊或访客（`guest`）就在读库、写日志前直接 `audience_denied`，只有真正无群语境的内核/单机兼容路径保持旧放行。`lib/hub/scan/exact.js` 先按同一可见判据筛候选，再以可见集构造 `evaluateGate` 门槛/放宽、排序、折叠与计数；隐藏候选不能改变放宽结论，`totalCandidates/cost/candidateIds/scoredAll` 不暴露隐藏数。
- **所有出口同一可见与来源边界**：`lib/hub/actions.js` 的 `sessions` 改为逐行可见后聚合，计数与首句只取该集合；`quote` 在可见后才 `scanned += 1`，隐藏只数不向 guest 返回；`list/find/read/readBlock` 不向 guest 展示标题、块主题等元数据。`quote` 先遍历全部匹配，再按时间新到旧排序截取，修复先截断后排序会漏掉更新命中；`read/state` 与 `blocknote.js` 补 committed 帧约束。
- **断掉历史回声对决策的影响**：`score.js` 不再读取候选的 `recallBoost/recallBoostBase`；`importance.js` 不再查询 `recalls/query_log` 做升档；`exact.js` 不再装载回声映射。历史 `recalls / usage_samples / query_log.topIds` 保留为不参与排序、门槛分与重要度的诊断记录。旧 `fused` 归一化常量只保持既有量纲，不构成加分；`recallBoostEnabled/recallBoostBase` 兼容保留但不生效。
- **使用样本按作用域隔离**：`schema.js` 给 `usage_samples` 幂等增补 `scope_key TEXT`（实际为侧别与会话标识，仍可能关联会话）；`ledger.js / usage.js / actions.js` 的最近轨迹、round、`adopt`、点开回挂都按该作用域隔离；旧库无列自动迁移，旧 NULL 行不混入新作用域，旧数据不重写。记录仍只供标定报告，不参与打分/重要度。
- **采集、索引与查询边界**：`collect.js` 单个会话子目录 `readdir` 失败显式记 `read-failed`（只记错误码，不泄 message，不中断其他会话）。`index-sync.js` 重建索引只取 committed 帧，在 `BEGIN IMMEDIATE` 单写事务内更新索引与水位，防交错写造成假健康。`filters.js` 严格校验 `since/until` 的类型与真实日历（保留 `MM-DD` 跨年语义），非法报 `invalid`；`time-anchor.js` 的“今天/今年”复用相对日期守卫，引号、转述、假设、习惯等不硬收窄。
- **文档与测试**：`docs/memory-boundaries.md`、`docs/contract.md`、`docs/regression.md` 与 README 同步第二轮边界；自动同会话折叠保守口径、阶段 A/C、T-44/T-54/T-56/T-99/T-149/T-175 等仍保持各节既有承诺。新增 8 个回归文件共 29 条：门槛可见集 2、受众门关闭仍拒 3、作用域样本 3+端到端 1、断回声 4、采集/索引 4、时间过滤与锚 6、场景边界 6。全量 **1033 条，1033 过 / 0 失败 / 0 todo**。本轮是本地代码/文档修复，不改活库数据、不改变四项已定案待执行政策的实现状态，也不 push 远端。

### 修复 / 校注：外部审阅首轮——同会话安全折叠与数据边界（2026-12-27）
- 修复同会话自动折叠越权猜测：`lib/hub/scan/cluster.js` 的 `collapseClusters(items, attributionOf?)` 保留 `clusterId`（同会话 + `textHash` 相同）只作候选键，出口再按可确认身份分组——只对同为 `owner` 或同为 `model`；不同身份、`heard`（即使同 `userId`）、`unknown / auto / plugin / external`、缺身份一律不自动并。`exact.js` 传候选身份给折叠器，避免评分对象原本未带身份时误用。`list / find` 行尾新增 `同文共N条` 表示本次可见参与者并入份数，`clusterSize` 也只计这些；`clusterEnabled:false` 不自动折。`quote / read / state` 不折。阶段 C 确认规则仍独立、可撤回；无原库/索引/schema 迁移。
- 文档先校正口径：`entries` 是清洗后的规范化底账不是逐字原文；只有尚在的 cold 是条件性字节副本，采集覆盖、可被 GC 清、可按整份源重解但不保证单条定位；`textHash` 不是落库正文校验和。回看动作不改原条目，但工具调用会写 `query_log`（原句最长 2000、最多 10 个命中条目 ID、会话/侧别、note、decision）且无查询日志独立开关/保留期；`usage_samples` 还落查询词项。撤回/墓碑保留正文行与帧摘要，日志/冷存/旧备份不清；物理硬删只按整会话且不是全域擦除。详见新增 `docs/memory-boundaries.md`。保留期限、撤回/删除优先级、查询日志原句去留未擅自改变。
- 新增 `test/safe-cluster-fold.test.mjs` 4 条：纯函数来源隔离；真实 owner 同文仍折并显 `同文共2条`；heard 同号/不同号均不自动折；owner 与 model 同文各保留。改前备份 `cluster.js` / `exact.js` / `actions.js` / `t104-trigram-direct.test.mjs` 各 `*.bak-safefold-20261227`，文档 `*.bak-external-audit-20261227`。未改库/配置/数据、未执行预演/确认/撤回、未 push。

### 新增：重复治理阶段 C 预演 / 确认 / 撤回与出口折叠（2026-12-27）
- 新 `scripts/duplicate-action.mjs`：仅本机主人手动 `preview → confirm / revoke / list`。`preview --candidate D####` 才按需显示该组原话并写一条待确认计划，**尚未生效**；`confirm --plan P-…` 再按同一库路径/口径核对候选完整成员、条数、会话数仍未变且 alive、无重叠生效动作，否则拒绝；同计划重复确认幂等，并重新按当前库核验回报 `effective`（过去确认过但成员已墓碑/指纹变化则报 false，不误称仍生效），已撤回不复活。`revoke --action A-… --reason` 保留确认事件并追加撤回，下一次 `list/find` 恢复。没有自动确认、模型工具、网页入口或删原文动作；日常 `--ledger` 不传，运行期固定只读数据根下 `duplicate-actions.json`。
- 新 `lib/store/duplicate-actions.js` 账本：只存待确认计划、精确条目 ID、口径、所核对本地库路径、计划/动作 ID、确认/撤回事件与原因；不存原话、正文、`textNorm` 或哈希。条目 ID 可能带会话前缀，仍须按私密本机账本对待。每次实际改写前备份旧账到同目录备份子目录，本地独占锁 + 临时文件 fsync + 同目录原子改名 + 回读校验；未变化不写也不造备份。锁 mtime 超过 30 秒仍要核对持锁进程是否已经不在才清理，写入进程仍活着时绝不抢锁。坏 JSON、版本不符、编号重复或生效动作条目重叠一律拒绝操作；运行期读取失败 fail-closed。
- 新 `lib/hub/scan/approved-fold.js` 与 `lib/hub/scan/exact.js` / `lib/hub/actions.js` 接线：每次 `list/find` 从数据根现读账本，并重查每个生效规则的精确成员仍存在、未墓碑、所确认口径的指纹仍一致且至少两个会话；任一不满足该规则本次不生效。只对已经过受众/可见性筛选且本次参与的同组可见成员折叠，保留最先出现的一条，计数只含可见参与项，不泄露隐藏成员；未参与或只见到一条则不标。行尾标 `已确认折叠同文·共N条`，`find` 命中可带 `approvedFoldId / approvedFoldSize`，保留项 `clusterSize` 同步。只影响 `list/find`，其分页/hits/total/头尾分/`collapsedIds` 按生效结果对齐；不改分数、门槛、候选池、原始库，`quote/read/state` 不折。规则钉住确认时条目，不自动纳同文新条目，同会话/墓碑/缺会话/近重复不处理。
- 新 `test/duplicate-actions.test.mjs` 9 条：纯折叠只计可见/顺序不改输入/坏规则原样/clusterSize 合并；参数与可确认候选条件；账本校验、备份、原子改与损坏不改字节；preview 只写 pending、不改帧库、无原话或哈希入账、重复预演复用；confirm 后 list/find 折、total/统计/续页、quote/read 仍可核对；幂等确认/撤回与事件保留；过期与重叠拒绝、撤回后重来；成员墓碑/指纹变/坏账 fail-closed；CLI preview/confirm/list/revoke 的退出码与 JSON；textNorm 口径与同会话既有折叠合并计数不双算。
- 2026-12-27 全量见下方测试收口。真实库没有为演示预演或确认任何组；先由主人运行阶段 A 看候选，再点名一组预演。操作与隐私边界见 `docs/duplicate-actions.md`。

### 新增：重复治理只读候选清单（阶段 A，2026-12-27）
- 新 `scripts/memory-candidates.mjs`（`REPORT_VERSION="memory-candidates/v1"`）：只读打开帧库，`readOnly + query_only + BEGIN DEFERRED` 同一快照、结束 `ROLLBACK`。只做正文非空的完全重复；默认 `--by textHash`（原始正文同文）、可切 `textNorm`（归一正文相同）；默认只读 alive、排除墓碑，`--include-tombstones` 才纳墓碑，缺 `tombstone` 列时默认 fail-closed 未测；显式 `--include-tombstones` 才会纳入墓碑，且需主人自行确认。不做近重复、矛盾、过时、无稳定处置的异常候选，不改搜索/召回。
- **隐私默认与按需展开**：默认汇总（文本 / `--json`）只有候选编号 `D0001…`、每组条数、组大小分布、倾向计数，不输出原话、会话号、条目 id 或内部哈希；编号按组大优先、同大小按内部键，只在当次只读快照有效，库变可能重排。只有主人本机明确 `--show D0001`，标准输出才出现该组原话、会话、时间、角色 / 身份 / 来源与建议处置。同会话重复倾向不改（原话保留；`list/find` 的重复簇折叠取决于 `clusterEnabled`，`quote` 不走），跨会话倾向待议（不删不并、先量挤占再议）。没有确认、执行、撤回入口，不改库、不写操作账、不写报告文件；SQLite WAL 模式可能用到瞬时 `-shm/-wal` 伴随文件。
- 新增 `test/memory-candidates.test.mjs` 6 条：参数与坏值；默认汇总与文案、库文件不变、无正文/会话/条目 id/哈希泄漏；显式展开原话与服务排序、同会话/跨会话倾向、找不到编号；`textNorm` / `--include-tombstones` 与默认不列墓碑、展开不泄内部键；缺表缺列未测（缺 tombstone 默认 fail-closed、显式含墓碑才可运行）；CLI 成功 / JSON / `--show` / 坏参数 / 缺库 / 帮助。`test/memory-health.test.mjs` 5 条保持全绿。
- 配套：《外部借鉴四项建议-评估与落地方案》按 2026-12-27 复核校正（查询日志 53 条、重复口径注明含不含墓碑、同会话折叠仅 list/find、隐私边界与明确交付），《心海-待办》在 T-07 只读摸底下挂阶段 A 交付、不另计条目。活库只读对照体检四口径组数 / 行数 / 冗余完全一致：alive textHash 157 组 / 424 行 / 冗余 267，textNorm 162 / 468 / 306；含墓碑 textHash 158 / 427 / 269，textNorm 163 / 472 / 309（2026-12-27 13:31 左右快照，库在增长）。没有写入或清理任何记忆。

### 健壮性：T-35 群证据门三动作统一收紧（2026-12-27）
- `lib/hub/actions.js` 导出 `guestGroupEvidence` / `guestVisible`，每个外人侧动作只读一次带 `tags.groupEnvelope`（GE）的会话集合（含墓碑条目的 GE）。有显式 GE 的 `heard` 条目可给；无 GE 时只有从未出现过任何 GE 的纯 `frames.scene=group` 老房才走 legacy 整间兜底；会话只要出现过 GE 就整间受管，不会因唯一 GE 条目墓碑后回退放行。集合装载失败停用 legacy（fail-closed）；guest 永不返回墓碑条目；主人 / 无 audience 直调不变。
- `list` / `find` / `read`（主目标、around 上下文、readBlock）/ `quote`（含同帧邻接）/ `state` 全部接同一 `visibilityGate → guestVisible`，封住此前尾段只套裸 `entryVisible` 的邻接、状态与块回放缺口；`lib/hub/scan/blocknote.js` 的 `blockEntryRows` 补投影 `tombstone`、`groupEnvelope`。查询投影用 `json_valid` 保护坏 tags；原 `GUEST_GROUP_EVIDENCE_SQL` 不改，坏 JSON 走查询失败、不放行。**不改表结构、不迁移、不回填**：审计时活库 2,890 条有效 group 房 heard 无 GE、188 条 GE 中 2 条在 private 房（T-151 审计例外），按 scene 回填会扩大外泄面，故只收紧统一出口。场景与 GE 的现行口径以 README 第四节为准；旧文档「entries.scene 两处合一」「查询侧只认 private」「映射最先」已校正。
- 新增 `test/t-scene-guest-gate.test.mjs` 6 条：纯函数（集合缺失 fail-closed / 显式 GE / 墓碑）、mixed group 全出口只给 GE 条目、owner 原样、quote 邻接不泄、唯一 GE 墓碑后仍管住整间、无 GE legacy 照放、readBlock 只给可见条目。全量见下方测试收口。改前 `actions.js.bak-scene-20261227`；`blocknote.js.bak-scene-20261227` 从提交前原件补备。

### 新增：只读记忆库体检脚本（无 T 号，2026-12-27）
- 新 `scripts/memory-health.mjs`（`REPORT_VERSION="memory-health/v1"`）：只读打开 `frames.db`（默认 `~/.dsh-fish/xinhai/frames.db`），`PRAGMA query_only=ON` + 单个 `BEGIN DEFERRED` 快照后 `ROLLBACK`，不写库；CLI 支持 `--data-dir`、`--db`、`--json`。报告全表 / alive / 墓碑、正文与 `textNorm` 空非空、`meta.entry_count` 对账，不可检索原因互斥（墓碑 → `textNorm` 空 → 缺帧 → 未提交批次 → 可入候选池），空正文按来源 / 身份 / 角色 / 思考 / 工具引用 / 注入分类，身份来源缺失、帧 / 会话关联、空 / 混用 scene、private 房间的 `groupEnvelope` 例外、正文非空完全重复（`textHash` / `textNorm`，另列 alive 与含空正文参照）。不输出正文或 entryId；缺表缺列标未测并 warning。**近重复不做相似度估算，明确 `not_tested`**（没有低风险精确口径）。
- 新 `test/memory-health.test.mjs` 5 条：参数、完整 fixture 计数 / 互斥原因 / 空正文分桶 / 身份 / scene / groupEnvelope / 重复、残缺库不抛、CLI 成功 / 帮助 / 失败码 / 无原文。活库首轮只读结果见归档 2026-12-27 体检记录；脚本未挂任何自动链路。

### 新增：T-99 弱命中分档出口（只降措辞，不改召回）
- `lib/hub/actions.js` 新增纯函数 `findEvidenceGrade(result, ctx)`：只有已有命中时给整批证据档 `none / weak / pass`；放宽轮（`relaxed:true`）或最高判定分仍 `< minScore × weakBand` 即 `weak`，理由码 `relaxed` / `top-in-weak-band`；`weakBatch`、零命中和缺判定分（`gate-unavailable`）不给弱提示，`pass` 只表示高过贴线带，不等于“正确/已证实”。
- `find` 成功返回追加 `hitGrade` 与 `hitGradeReasons`（纯增量，不改 `hits / total / topScore / tailScore / relaxed / status`）；`evidenceTagEnabled` 开时在命中结论前加一句「证据偏弱：…只作线索。」（放宽、贴线或两者），关时只隐藏这句与 `[勉强对]`，结构化档位仍如实。沿用本次自适应门槛与 `weakBand`，不新增 `.42/.46` 等绝对阈值，不改搜索、候选、排序、门槛、近邻回声或 T-86 判定留痕；整批低覆盖仍优先走 T-138 `weakBatch` 的「等于没有」。
- 新增 `test/t99-grade.test.mjs` 6 条：纯函数两档相对带与缺字段回落、文案合并、真实 `find` 的贴线弱（仍 `status:'hit'`、原命中/顺序不变）、放宽轮（不再重复 `[勉强对]`）、`evidenceTagEnabled:false` 只藏文案、`weakBatch` 仍 `empty` 且零命中不提示。改前备份 `lib/hub/actions.js.bak-t99-20261227`。

### 新增：T-149 人称翻转回补为只打分扩展（2026-12-27）
- `lib/hub/text/query.js` 的 `prepareQuery` 新增独立 `flipExpansions`（`flipPronouns(pronouns)`，如「我们」→「你们」，`weight:0.5, kind:'flip'`），先剔除已属于实词或原 expansions 的重名；`expansions` 原义不变、不并入召回词项。`scoreCandidate` 只把它并进打分词集（BM25 / tagN 分子），`tagDenom` 仍只数实词与非 flip 扩展；smallTalk 依旧清零。只有 flip、没有实词或原扩展时仍按 `noScoreTerms` 整套归零（`weightedTerms=[]`、gateScore 0），不靠翻称过门。
- `fast.js` 在候选池排定后只给已入选候选向 `tfMap` 补 flip 的命中次数，不改 `recallTerms`、不增候选；`exact.js` 只透传内部 `options.flipScore`（`false` 仅供 ON/OFF 对照，不是公开开关或配置项）；与调用方手塞的同名 flip 不重复计分。
- 真库只读 A/B（正例 120 / 负例 48，同一快照；门槛 .30 / weakBand 1.4 / relaxFactor 1）：OFF 与 ON 的 R@1 114/120、R@3 118/120、R@5 120/120 完全相同，负例有召回 19/48 相同；168 条 candidateIds 逐条一致（poolDiff=0），admittedIds 集合也逐条一致；flip 只在 4 条正例、0 条负例产生，2 条正例 top5 内换位，top1 / 召回数 / 过门数不变。当前增量只来自 tagN 分子（`stats.idf` 只由 recallTerms 构造，flip 词无 idf）。
- 新 `test/t149-flip-score.test.mjs` 5 条；改前备份 query / score / fast / exact / pairs 各 `*.bak-t149-20261227`。

### 新增：T-43 离线证据账（零原文用量对账）
- 新增 `lib/governance/evidence-ledger.js`、`lib/governance/evidence-ledger-safety.js`、`lib/governance/dsh-session-slice.js`、`scripts/evidence-ledger.mjs`、`docs/evidence-ledger.md`、`test/t43-evidence-ledger.test.mjs`；不改现有生产链路、零依赖、不自动触发。
- CLI `node scripts/evidence-ledger.mjs append|slice|verify`：`append --in <manifest.json|jsonl> --out <ledger.jsonl> [--now ISO] [--dry-run --json]` 把净化后的请求清单做成 SHA-256 指纹，按白名单落用量（reported / 估算 / 差额 / 来源），同一 requestId 同 hash 幂等、异 hash 拒绝；`slice --in <DSH v4 .jsonl|.jsonl.zstd|.gz> --out <ledger.jsonl> [--limit N]` 只取可见 user / assistant 文本历史快照（不是 provider 原始请求体）；`verify --ledger <ledger.jsonl> [--json]` 重算哈希链并拒绝坏链 / 篡改 / 未知字段。
- 清洗后才 hash / 估算：system / developer / tool / reasoning / thinking / tool-call / tool-output 与日记、墓碑、撤回条目丢弃；疑似密钥替换为 `[REDACTED:...]` 再入 hash，只落计数；token 估算按码点公式，不是 tokenizer 或账单。账本 UTF-8 LF JSONL 仅白名单字段，0600 新建 `wx`、已有账本先完整 verify 后追加。
- 安全：输入 / 输出命中活体运行目录（`~/.dsh` 整棵、`~/.dsh-fish`、DSH_FISH_HOME、DSH_PROFILE_DIR、自定义 fish 路径、homes 等按真实路径）或同路径 / 符号链接 / 硬链接 inode，退出码 2、零写；报错不回显原文 / 密钥。已知限制：hash 无盐不是加密，启发式脱敏不穷尽，估算非账单，`--now` 可指定，同账本并发 append 无跨进程锁；均写入 docs。新测试 23 条。

### 新增：P2-I 自持会话场景映射的配置卡写入口（2026-12-27）
- 新增 `lib/store/channel-admin.js`：心海只写自己的 `paths.channelsXinhai`（`~/.dsh-fish/xinhai/channels.json`），永不写 fish 的 `channels.json`；校验 `sessionId` / `scene`（只 group / private），拒绝与 fish 文件同路径。保留未知顶层与条目 / 未知字段，识别 sessionId 与 id 别名；坏 JSON / 结构不符报 `malformed_own_file` 不改原文件。
- 写路径：进程内同路径队列串行 → 同目录临时文件 `wx` 写入、fsync → rename（兼容重试）→ 重读并以 `loadChannelMapsSync` 校验实际映射；写入或校验失败恢复原字节 / 撤新文件并返回如实失败码。`lib/boot/index.js` 新增 `reloadChannelMaps` 与 `wiring.channelAdmin`（write 成功 / 采集后才重读，不写 fish）；`lib/boot/index.js` 的 T-543 查询说明保持。
- `lib/ui/panel.js` 新增 `GET /api/dsh-fish-xinhai/channels`（仅安全摘要，不含 sessionId）与 `POST`（`{action:'set'|'clear', sessionId, scene?}`），同源校验收紧为 hostname + 有效端口且在 Origin 存在（含空 / 坏值）时按 Origin 裁决；失败统一结构化。`lib/ui/client.js` 配置卡新增「会话场景归属」组件（输入会话号、选群聊 / 私聊、保存 / 清除、摘要与错误提示，中英同键）。**新前端组件需重载页面 / 重启 DSH 让客户端包生效；后端写入热重载即生效**。限制：不跨进程锁。新 `test/p2i-channel-admin.test.mjs` 21 条，并补 `client.test.mjs` 两处断言。

### 新增：T-543 查询时间锚（`find` 的额外日期筛选条件，2026-12-27）
- 新增 `lib/hub/text/time-anchor.js`：从 `find` 查询文本里认时间词（`昨天 / 昨晚 / 上周 / 12 月 / 12 月 25 日 / 上个月 / 今年 / 今天 / 3 天前 / 下周三` 等，复用 T-44 `reldate` 的识别与守卫，另补「今天 / 今年」），按当天（`paths.timeZone`）换算成 `[fromDate, toDate]`；不读系统时间（基准日与钟点由调用方传入），拿不准就不锚（引号内 / 转述 / 假设 / 习惯 / 比喻 / 过去叙述 / 约数 / 与明确日期并列 / 凌晨 0–5 点歧义；月初 / 月底 / 年初 / 年底 这类边界说法区间太糊也跳过）；一个查询多个时间词取并集外框。
- `lib/hub/filters.js` 导出 `dateBoundToMs`（与 `from/to` 纯日期同一切日界实现）；`lib/hub/actions.js` 的 `find` 把锚换算成毫秒闭区间，与 `from / to`、`since / until` 取交集下推（不改查询词、不改打分、不新增工具参数；只作用于 `find`）。出口附一行 `（按查询里的「昨天」只看 2026-12-26）`，返回对象带 `timeAnchor:{phrases,fromDate,toDate,fallback}`。
- 两条兜底：① 锚与显式 `from / to`、`since / until` 交集为空 → 弃锚，按调用方边界查（不拿启发式锚把查询清空）；② 按锚收窄后零命中 → 放开这道锚按原边界重查一次，出口注明「没命中，已放开收窄」。新增开关 `features.timeAnchorEnabled`（出厂 `true`；`false` 一键关），`DEFAULTS.features` 由 33 键 / 30 开变为 34 键 / 31 开（`ALL_FEATURES_ON` 28 开 / 4 项仍关）；工具面 `query` 参数说明同步。新 `test/t543-time-anchor.test.mjs` 8 条，`quick-pool` 键数断言更新。
- 真库只读 A/B（2026-12-27，正例 120 / 负例 48，产物在归档 `基准与脚本/T543-时间锚-AB-20261227.md`、脚本同名 `.mjs`）：基准卷带时间词的正例 7 条、负例 1 条，全是旧会话原话（「昨晚差不多的位置」这类），按今天硬收窄全部落空 → R@1 95.0%→89.2%、R@5 100%→94.2%；加入空窗回退后与不收窄一致（R@1 114/120、R@3 118/120、R@5 120/120，负例有召回 19），7 条正例全走回退。活库 `query_log` 33 条历史查询无一条含可锚的时间词。

### 新增：T-56 统一条目过滤（kind / from / to）
- 新增 `lib/hub/filters.js`：`kind` 只筛 `entries.sourceKind`（`user` 入站消息，含他人 heard，不等于主人侧；`model` 模型输出）；`from / to` 按 `entries.ts` 毫秒闭区间，认毫秒整数 / 数字串、带偏移或 `Z` 的 ISO、按 `paths.timeZone` 解释的本地日期时间；纯 `YYYY-MM-DD` 的 from 从当地零点起、to 含当地整天。非法值报参数错，不再静默忽略。
- `list / find / quote / state` 统一接受这组过滤；与既有 `since / until` 同时给出取交集（AND），`from > to` 是合法空集。`find` 经精确枝和慢路 SQL 同口径下推；`read` 按 entry / block 寻址不套用。工具参数表补 `kind / from / to`，无新参数时旧结果不变。新增 `test/t56-entry-filters.test.mjs` 5 条并更新 smoke 参数白名单。

### 新增：T-105 动作返回状态与工具 schema
- 新增 `lib/hub/status.js` 与 `lib/hub/actions.js` 统一收口：每次动作返回带 `status`，保留旧字段。上游认 `hit / empty / unavailable / disabled / audience_denied` 五码，`partial` 预留不发射；`invalid` 是内部参数错，不混入查无 / 故障。未知新码不覆盖，调用方保守回退。`find` 整批覆盖率不足仍 `ok:true`，但 `status:'empty'`；受众拒绝、工具面拒绝管理动作、库故障、未知动作各有其码，动作面意外异常转 `unavailable` 不抛。
- `xh_suliu` 输出 schema 要求 `ok / status`，boot 对 ensureOpen 失败、管理动作与执行异常给码，成功结果透传；chat 源保留 `status`，hub 旧调用方仍收到 `chat 源失败` 前缀。`hub/index.js gateSource` 的固定受众拒绝（`判不出世界，已拒绝。` / `认不出当前房间，已拒绝。`）也归 `audience_denied`，不误报成故障，补进同一测试文件。新增 `test/t105-status.test.mjs` 5 条。

### 新增：T-86 弱命中判定留痕 + 对外契约
- 新增 `docs/contract.md`：工具外壳、状态码、入参、T-56 过滤口径、各动作返回承诺、判定码与版本追加规则、未承诺边界。
- 新增 `lib/hub/decision-trace.js`：`buildFindDecisionTrace` 纯函数只吃数值 / 布尔 / 枚举，产出判定 JSON v1（门槛快照、放宽 / 整批弱 / 降级标志、计数、理由码、最多 10 条名次与分数理由）；不读也不存原句、查询词、正文、标题、摘录、条目 id。只对成功执行的 `find` 追加到 `query_log.decision`（TEXT，幂等迁移补列）；旧库写入失败先保 T-140 三列、再退旧写；`query` 与 `note` 既有存法不动。
- 读侧 `recentDecisionTraces` 只 SELECT `id / at / action / hitCount / latencyMs / decision`，坏 JSON 跳过；面板快照 `db.decisions` 给最近至多 20 条，`diag` 追加最近至多 5 条码行。原有“三查”在源码 / 归档没有定义，本次按主人选择只做能确定的契约与弱命中留痕，不发明三查。新增 `test/t86-decision-trace.test.mjs` 6 条。

### 新增：T-85 重要度只读治理标签
- 新增 `lib/store/hinge/importance.js`：按库内身份、世界 / 场景、风险与跨群标签、已有证据次数（召回记录 + query_log 命中行，按行去重）及空白正文，给四档只读标签 `核心 / 重要 / 常规 / 低`（墓碑另计）；非主人侧封顶“重要”，外来 / 风险标签封顶“常规”。只打标，不改召回分、门槛、GC 或条目；纯函数可复算。
- `lib/hub/report.js` 的 `diag` 追加重要度分布，面板快照 `db.importance` 给分布与标签；不新增库表、不写回。新增 `test/t85-importance.test.mjs` 13 条。

### 健壮性：T-54 启动对账 / 长回填让出 / 数据路径边界
- 新增 `lib/boot/reconcile.js`：设置读入并延迟（`reconcileDelayMs`，默认 3000ms、范围 0–60000ms，`unref`）补漏——原流水未入账或有新增用现有采集，只在冷存有且原侧无对应文件时补录，已入账但冷存缺 / 大小不符时补归档（`autoGcEnabled` 开启则不为被清理冷存对抗补回流水的副本）；索引缺 / 旧只做水位自愈，失败隔离，单轮默认最多 50 会话，重复执行幂等。关闭 `collectEnabled` 或 dispose 时不启动 / 清理定时器。
- 新增 `lib/store/yield.js`：`collectRun`、`importAll`、桥历史池与三元组存量回填默认分批 `setImmediate` 让出事件循环，返回统计与结果不变；启动回填改异步入口，同步旧入口保留。
- 新增 `lib/store/path-guard.js`：集中校验相对冷存 / 思考副本 / state / 索引路径，拒绝对路径、`..` 等逃逸片段及经 junction / 符号链接的真实路径逃逸；显式绝对 `indexPath` 覆盖按既有契约保留。`copyToCold / writeThinkingCold / readThinkingCold / safeColdTarget / statePathFor / resolvePaths / openDb / resetDatabase` 接入。新增 `test/t54-path-guard.test.mjs`、`t54-yield.test.mjs`、`t54-reconcile.test.mjs` 共 17 条。

### 新增：T-04 否定极性软降权（独立隐藏开关，默认关）
- 新增 `lib/hub/text/negation.js`：识别否定提示词与后向 6 字邻域（可传 0–32 窗口），同侧多次出现按奇偶求净极性；例外词与 A-不-A 问句掩成中性；否定提示词自身不算普通词项。`negationAlignment` 只对查询打分实词在两侧都以普通内容出现的词计 `compared`，净极性相左计 `mismatch`，给出 `penalty = 0.35 × mismatch / compared`（λ 可传）与方向标记 `否定相左：查询肯定·候选否定` / `查询否定·候选肯定`。
- `scoreCandidate` 仅在 `features.negationDownweightEnabled === true` 时应用 `score × (1 − penalty)`，并在每条结果附 `negationPenalty / negationTag / negationMismatch / negationCompared`（零也报）；**只压展示排序分**，`gateScore`、门槛、放宽、覆盖率、召回池、过滤与结果保留都不动。开关是独立隐藏键：出厂关、不在日常 features 键表，`--features on` 不暗开，只有显式写 `true` 才开；关闭时不计算且不出现新字段，逐字段等价旧行为。新 `test/t04-negation.test.mjs` 10 条（含默认关闭等价、显式开、双否定、例外/问句、排序变化而门槛分不变与确定性）。
- 最终版受控对照（2026-12-26，同一活库 18,034 条不变；仅本机 settings 的 features 在 off / on 两臂切换，正例 120 / 负例 48）：Recall@1 **0.95 → 0.9417**（114/120 → 113/120，一条正例从第 1 落到第 2）、Recall@3 **0.9833 两边同**、Recall@5 **1.0 两边同**；负例误召 **19/48 两边同**、沉默 **29/48 两边同**；负例排序分 / 门槛分变动 0，正例 7/120 的 `topScore` 改变，候选数、命中数与过门判定变动均为 0。开启能改变少数否定相左样本的排序，但本次未提升正例 R@1、反少 1 条，故出厂保持关闭，不把它当作默认提分开关。

### 新增：花园 `xh_garden`（可选附属；最小版本只做读 / 写）
- 一块三间屋（示例房丙 / 示例房乙 / 示例房甲）外的 append-only 明文留言板：`settings.json` 只加 `garden.path`（默认 `…\default-workspace\garden\留言板.md`），不建库、不起服务、不进心海索引 / 手写本库 / 备份包 / 面板，也不做聊天室、收件箱、已读、@、回复、置顶、摘要。
- 唯一工具 `xh_garden`，两个动作：`read`（不给 `after` 回最近 20 条，并把这回真看到的最大条号记进 `garden\state\<room>`；给 `after` 只回 `> after` 且不更新 state；板未建回「花园还没开门」）、`write`（只收 `text`，作者名由当前会话所认房间的 `rooms[].name` 自动带出，参数不能指定；最多 200 Unicode 码点，换行折空格、`|` 换全角 `｜`、去控制符与首尾空白）。
- 写盘：同目录 `.lock` 以 `wx` 独占建（pid + 时间；失败隔一下重试；mtime 超 30 秒按死锁收掉；等不到如实回「这次没写进去」）；锁内求 `max(板上最大条号, .seq) + 1`（最后一条被删也不重用旧号）、末尾缺换行先补、单次 append、回读整板只认自己追加的那一行。UTF-8 无 BOM、LF、每条带换行；9999 之后自然 10000。
- 门：三间屋的主人侧私聊会话能读能写（`audienceOfSession` 判 `side=owner` 且 `world=private`）；其余群、客人、判不出世界、cwd 落不进任何一间屋，一律「花园不是给客人的」。示例成员可直接按格式往末尾添一行，不经工具、不代笔。
- **示例房甲的群例外（示例成员同意，同日追加）**：只限 `示例房甲` 这一间屋，且所在群号已在 `seam.seamAllow` 里由主人点名（当时名单里的群号），视同主人侧；示例房丙 / 示例房乙在同一个群、示例房甲在没点名的群、群号认不出、名单为空，都照拒。`adapter.groupException` / `defaultGroupException`；不新增配置项。
- 接线：`lib/boot/index.js` 像观隙一样动态探测 `lib/garden/`，配了 `garden.path` 才注册；板 / 工具自身出错只回这一件，不拖账本、检索、采集或观隙。`~/.dsh-fish/config.json` 的 `tools.allow` 加 `xh_garden`。
- **醒来提醒（同日晚接上，示例成员同意）**：只随观隙 `xh_seam` 的 `brief` 成功结果末尾加一句 `花园有 N 条新的。`（N = 板上最大条号 − 本屋 `state` 里读到的最大号），N=0 / 缺或坏 state / 缺板 / 读不到 / 算不出 → 那行不出现，观隙原句照常；只报数不摘内容、不催、不 @；一天最多一次、同一批（板上最大号没变）只报一次，另记 `garden\state\<room>.remind`（`{boardMax,date}`），不动 read 的 state。不新增闹钟、不插 pre-step、不进 gaps / 断档 / 日记提醒。观隙 `brief` 与花园是可选注入（`gardenNotice`）：没装 / 没配 / 抛错都不拖累观隙。
- 测试：新增 `test/garden.test.mjs` 22 条 + `test/garden-remind.test.mjs` 4 条（提醒算式、日限 / 批限、失败不出现、观隙 brief 注入与 boot 接线），临时目录覆盖配置挂载、格式与规范化、读写、条号高水位、state、锁争用 / 死锁、隐私门（含示例房甲群例外边界）与失败隔离；全量 774 条：773 过 / 0 失败 / 1 待办（既有 `upstream-contract` 缺口）。


### 修复：T-542 引语前缀缺口（原契约 todo 转绿）
- `lib/store/hinge/process/text.js`：`looksLikeSystemHeard` 先剥固定引语前缀 `你（主人）说的：`（冒号兼容半角、前缀后可空白；`QUOTE_PREFIX`）再按 `SYSTEM_HEARD` 判。只认这一种固定字面，不泛化成「你说：」，普通消息正文一字不动；带前缀系统材料整条判注入（`shell: system`），不进 entries / heard。
- 测试：`test/upstream-contract.test.mjs` 那条 `{ todo }` 转正常用例，加 `inbound=0 / injections=1` 断言；新增 `test/t542-prefix.test.mjs` 5 条（群场景不落 heard、前后真原话保留、无前缀老行为、普通「你说：/你（主人）说的：」不被误剥、半角冒号与前缀后换行）。

### 重构：T-535 判定收成纯函数
- `lib/hub/scan/exact.js` 新增导出 `evaluateGate(signal, thresholds)`：只吃确定性数 / 布尔 / 枚举（`candidateCount`、纯数 `gateScores`、`degraded`、`fellBack`、`indexOk`/`indexCode`、`minScore`、`relaxFactor`），不接正文、不读时钟 / 环境 / 持久状态，返回 `{ stop, relax, degrade }`。`stop` 就地按首轮门槛收口；`relax` 首轮空且有候选、放宽线上有人过门；两者互斥。
- `search` 的零实词早退与门槛处真正调用它：按 `stop`/`relax` 选 `minScore` 或 `minScore × relaxFactor` 线、`relaxed` 与 `degraded` 由结论写出；阈值仍读度，输出字段、排序、预算、可见性顺序均未动。新增 `test/t535-evaluate.test.mjs` 11 条（6 纯函数 + 5 search 回归）；旧/新 `search` 283 组对拍 0 差异。

### 新增：T-174 纯寒暄整句归零
- `lib/hub/text/generic-terms.js` 导出 `SMALLTALK_SENTENCES` 与 `isPureSmallTalk`：整句大小写 / 全角半角 / 标点 / 空白归一后精确落表（可剥至多两个尾部语气词），覆盖基准负例里 9 条闲聊和常用寒暄；不往泛词表加字、不拆句。
- `prepareQuery` 标 `smallTalk`；`scoreCandidate` 沿用 T-168 的 `noScoreTerms` 分支把所有打分分量与 `gateScore` 归零，不开新链路；关 `genericTermStopEnabled` 回到旧行为；带实质内容的句子不误杀。新 `test/t174-smalltalk.test.mjs` 6 条。

### 新增：T-175 门槛按库规模自适应
- `config.js` 新增 `RELEVANCE_TIERS` / `relevanceTierFor` / `relevanceForLibrary`：库不足 8000 条取出厂档（0.12 / 1.2 / 0.6），满 8000 条取满库实测档（0.30 / 1.4 / 1.0，不放宽）；显式写的 `minScore / weakBand / relaxFactor` 仍优先，未写项跟档，不新加开关。只有两档有双卷证据，不凭感觉插中间档。
- `find` 与直接 `search` 共用同一组值；自动取档在统计之后，不再提前读库重复聚合；显式 `minScore` 但没给 `relaxFactor` 仍默认 0.6，不暗中改语义。新 `test/t175-adaptive-threshold.test.mjs` 6 条。

### 新增：T-44 相对日期注记整套
- `lib/hub/text/reldate.js` 覆盖 12 类说法（日、周几、周末、周、月、月初 / 月末、月日、相对月日、年、年初 / 年末、年月、N 天），21 类守卫（引号、转述、假设、习惯、过去叙述、已有公历日期、太远、坏数字、上限等）跳过；日期用纯整数日历，全程纯函数、不读当前时钟 / 时区 / 网络，幂等，UTF-16 偏移不切代理对，每句默认最多 3 处（可调至 64）。
- `annotateRelativeDates` 出口内联括号，`stripRelDates` 可还原；线上 `list / find` 从条目 `ts` 取小时传给守卫，凌晨 0–5 点不把同一句里的「明天」草率换算（只有显式给小时才启用这条）。只染出口，不改落盘原文与打分。
- 旧 `test/reldate.test.mjs` 12 条保持全绿；新 `test/t44-reldate.test.mjs` 43 条 + `test/t44-wire.test.mjs` 2 条（凌晨 / 白天、`list` / `find`）。

### 性能：T-104 正常快路三元组覆盖度直算
- `lib/hub/scan/score.js` 的 `trigramCoverage` 在候选没有 `triSet` 时直接对已水合正文算：3 字项用 `includes`，短于 3 字要求整段相等，结果仍是 `hit / qSet.size`；`exact.js` 正常索引快路不再 `SELECT ix.trigrams`、不建大 Map，也不占检索预算。
- 含代理对码元或 U+FFFD 的查询走 `trigramNeedsLegacyLoad`，保留旧批量装载与预算语义（SQLite 会把孤立代理码元存成 U+FFFD）。新 `test/t104-trigram-direct.test.mjs` 8 条：476 组逐字段 `Object.is` 对拍、短查询、代理对回退、合成库端到端与预算。
- 活库只读 12 条真实 `find` 查询：普通查询 `ix.trigrams` SELECT 0 次、全走索引快路；features 段中位 **1ms**（原均值约 373ms），总耗时中位 **53ms**、最大 252ms（样本中 4 条无命中，仅作性能参考）。

### 测试（首轮外部审阅收口：1004 条；已被顶部第二轮 1033 口径取代）
- 当时全量 `npm test`：**1004 条，1004 过 / 0 失败 / 0 todo**（2026-12-27 当前工作日全量：本轮外部审阅后 1000 → 1004 新增同源安全自动折叠与份数 4；此前本地已提交、未 push 的 1000 条：919 → 968 新增 T-149 人称翻转打分 5、T-43 证据账 23、P2-I 自持映射写入口 21；本轮 968 → 985 新增 T-99 弱命中分档 6、只读记忆库体检 5、scene 群证据门统一收紧 6；本轮 985 → 991 新增重复治理只读候选清单 6；本轮 991 → 1000 新增重复治理阶段 C 预演/确认/撤回与出口折叠 9；此前 911 → 919 新增 T-543 查询时间锚 8。上一批 2026-12-26 晚 911 条：在 855 条上新增 T-56 统一过滤 5、T-105 返回状态 5、T-86 弱命中留痕 6、T-85 重要度标签 13、T-54 启动对账 / 让出 / 路径边界 17、T-04 否定降权 10；原批含花园 26、T-542 5、T-535 11、T-174 6、T-175 6、T-104 8、T-44 43 + 接线 2 与既有）。未升版本号、未 push。


### 未发布批次：2026-12-25

### 性能：`quote` 取列收缩（结果不变）
- `SELECT` 只取判定与出口真正用到的列：主人侧 7 列（`entryId / frameId / text / ts / date / role / identity`），外人侧 10 列（多 `sessionId / userId / mentionedUserIds`——`entryVisible` 判黑名单、白名单豁免、跨群墙要用）。
- 删掉 `seq / speaker / tags / cwd`：全流程一处不读。`JOIN frames` 留着，committed 判定要走 `f.batchId`。
- 实测（活库副本 1.66 万条 / committed 8,695，端到端 5 轮中位）：慢查询 131.7 → 120.2ms、长句 131.2 → 118.0ms、「可以」120.0 → 108.4ms，端到端约省 **10%**。纯 SQL 取列层面是 116 → 94ms（省 19%），差额来自邻居查询与出口排版——那两块不随列数变。
- 结果一致性：三个样本的 `matched / scanned / gated / hits / 出口字数` 逐项对照完全相同，没有任何一条因为少取列而漏判。
- 副作用（明写）：`hits` 每条字段收窄，主人侧不再带 `sessionId / seq / speaker / tags / cwd`。要会话号或同轮位置，用 `entryId` 走 `read`。
- 测试：746 → 748（+2：锁 `hits` 必需字段、锁外人侧 `userId / mentionedUserIds` 没被裁掉）。

### 未发布批次：2026-12-24

### 新增：原话精确入口 `quote`（缺口二 V1）
- 新动作 `xh_suliu({action:'quote', query})`：按**原话片段**直查那一条，不排序、不打分、不做近似——命中就是命中，零命中就报零命中。与 `find` 是两种语义，所以是独立动作，不挂 `find` 的开关。
- **三级比、三级报**：①逐字命中 ②空白不同、文字一致 ③标点或字形不同、文字一致。两侧（库侧每行、查询片段）跑同一套归一再逐字比，命中哪级就按哪级说，不许混成"命中"。
- **扫 `entries.text`（原话），不扫 `textNorm`**：`textNorm` 入库时已把本地路径换成 `〈路径〉`、引用块换成 `〈引用〉`，拿它当原话查等于查洗过的版本——带路径的原话永远召不回，查 `〈路径〉` 又撞一片。
- 三级只去全角断句符 `，。、；！？…`；**冒号、引号、括号、破折号、全部半角标点一个不动**（守 `3.5 ≠ 35`、`-5 ≠ 5`；代价是 `hello, world` 与 `hello world` 判成不同，认）。字形差异（全角字母数字转半角、NFC）也归三级。
- 二级空白归一**含换行**：入库那套 `collapseWhitespace` 保留单个 `\n`，所以查询侧另写 `foldSpace`（`\r` 删、`[ \t　\n]+` 压一个空格、去首尾），两侧同做——跨行原话用打成一行（换行换成一个空格）的片段也召得回。**入库那个函数一个字没动**，`textNorm` 还挂在它上面。
- **闸门按命中条数，不按字数**：超过 `relevance.quoteHitGate`（出厂 **8**，实库标定）就不报"第几级命中"，只报"这几个字在 N 条里都有"，把判断权交回去。闸门不是第四级——它不参与比字，只在命中之后决定说法。标定数据：committed 8,556 条，3–4 字片段命中 0~811 条（45 样本，中位 8），整句原话（30–120 字）命中 1~2 条且不保证唯一，所以 K 不能取 1。
- 出口额度 `budget.quote`（出厂 2500）、摘录字数 `budget.quoteClip`（出厂 200，20~1000）。
- **三条硬约束**：①先收窄再取列——`tombstone=0` / committed / 目录 / 日期 / 外人侧身份 / 群证据全在 SQL 的 `WHERE` 里，只 `SELECT` 该看的行再进 JS 归一比对；②受众门两道（SQL 下推 + 出口 `entryVisible`，判据与 `find` 同一套）；③零命中不硬凑。
- 实测（活库副本，3 轮取中位）：`committed` 8,556 行 143ms；全表全列拉进 JS 173ms；只取三列 108ms。数据回填《缺口二-原话精确入口-讨论备案》§七，复跑用 `scripts/bench-quote.mjs order|gate <frames.db>`。
- 出口排版（实跑后改）：闸门档每条单行 + 只截 60 字（原贴 200 字×10 条会刷屏成两屏）；分级档与同轮上下文也单行化，正文一字不删，只把空白压成一个空格。出口仍走 `clip → sanitize`，与 `find` / `read` 同口径：**匹配用 `text` 原文（真路径召得回），显示时路径遮成 `〈路径〉`**——真库核过 `text` 列 0 条含占位符，`textNorm` 有 467 条 `〈路径〉` / 32 条 `〈引用〉`。
- 测试：730 → 746（+16，验收十条全覆盖），745 过 1 todo。

### 未发布批次：2026-12-23

### 健壮性：判定与取数收口（盲审三条 + 预算）
- **T-534 实体抽取只留户枢一个入口**：`scan/exact.js` 慢路原先直引 `store/hinge/derive/entities.js` 现算，等于溯流侧自建第二个人口；改调派生入口 `derive/entry.js` 的 `entryFacts(...).ents`，与入库（`process/ingest.js`）、索引重建（`derive/index-sync.js`）同一个函数、同一个开关口径。多算一遍词频只当慢路上的浪费。新增静态断言单测。
- **T-538 出口兜底不再静默虚高**：`find` 出口那道 `visible` 过滤在分页之后、只删不补，原先真掉了条也不改 `total`。现在真掉条就当场按掉条数扣回 `total` 并带 `exitDropped` 标记；正常路径内层已在分页前裁完，出口必须 0 掉条，掉了就是判据分家，露出来。新增单测（客人侧 / 主人侧各一次）。
- **T-539 时间预算落地（一半）**：新增 `budget.findMs`（出厂 800ms，0 = 不限时），经 `find` 传进 `exact.search({ timeBudget })`；段间超时只跳可选抬权段（实体集合 / 三元组预存 / 复现回声），召回 + 统计 + 打分 + 排序照做——统计一缺 idf 就全 0 分，宁可慢也不能跳。跳了什么记在返回的 `budgetCut`，不写进 `degraded`（那是索引语义）。**仍留口子**：`fast.js` 取候选 `limit = ALL_ROWS`，召回一旦开始不可中断（动它要改主干签名）。
- 测试：727 → 730（+3），729 过 1 todo。

### 未发布批次：2026-12-22

### 文档：名目定五目 + 权界（溯流不拿存权）
- **五目定稿**：归藏＝**痕归之处**（存）、户枢＝**痕转之处**（写）、度＝**痕定之处**（定；即原「设」，`config.js` + `state.js`）、溯流＝**沿流回看痕的口子**（看）、观隙＝**断处照一眼的小窗**（照）。写进《理念总纲》§〇 名目表。
- **权界四条**：五件事各归一处，不许借名越界；**溯流对外可以代表「检索与记忆」，但「记忆」指它所查的那座库，不是它的动作，它一个字都不许写**——采集、清洗、贴标签、删条、重建索引全在户枢；口径与开关只在「度」定一次，别处不许各自藏一份，但**「度」定的是值、不裁单条**（哪条算、给不给看、够不够格仍按 §13）；观隙不代写、不总结、不抢当前轮。
- 「度」**不是记忆库第三层**：它是给人用的一圈开关与记号（门槛、名单、房间、功能位），沿用原「设」的定位。**它只放人看得见的旋钮**——拨一下立刻见效、随时能拨回来的那种；**入库的固定规矩不归它**（脱壳、极短应答、系统材料怎么剔，是户枢写死的动作，不进度、不给人调）。判据：要讲理由、要审计、改了得重跑历史的归户枢代码；随手能拨、拨完见效的归度。
- **名目上下级**：**溯流是模块名**（工具面 `xh_suliu`），骨架就是 `lib/hub`；**「中枢」指原先那条根本路线**——入口门 + 主干 + 出口分发，不是新造组件。**主干分两层**：**地基**（最笨的原文底层扫描，永远可用，走慢如实说明）与**三条路**（索引路 / 泛召路 / 精确路，索引路即「按图索骥」）。**三条叫路，以后新加的才叫枝**。**主干是宪**：加主干级新路要单独定；其余外加检索通道（ANN、外部源、聚合重排）只能作枝挂在三条路上，不许改主干签名（`scan/base.js` 铁律）。
- **归藏改称总库**：归藏 = 容器，装本体 / 户枢 / 度三件；本体那条改口径为「**原文不改、删条留痕**」（删条是墓碑，不是物理删）。
- **溯流答题顺序写死**：先过受众门（没候选就拒）→ 按屋／人／日子收窄 → 走三条路，走不通落地基。
- **观隙边界补齐**：不判权限、不扩域、不另起索引，另加不总结、不代写、不抢当前轮、不当闹钟。
- **落地细则进附注**：①索引可坏、地基不依赖索引，原文在则地基在；②泛召现在靠词法＋同义/别名扩展，不等于语义大意，向量仍是可选枝；③地基与三条路同口径带 `tombstone = 0`，已删不复活（按 id 回取处靠上游先筛）；④权限三层——度只放开关与可见范围配置，受众门单点判权给范围，其余不二次判权。
- **新增 `lib/store/README.md`**：把「目录 = 名目」的对应写死在代码边上——`raw/` 归藏本体、`hinge/` 户枢、`config.js`+`state.js`+`settings.js` 度、`index-file.js` 户枢产物、`ledger.js`+`log.js` 账与日志；另写两条铁律（写只经户枢、度只放旋钮）。
- **心海之下三块**：归藏模块（本体／户枢／度）、溯流模块（＝检索中枢）、观隙。「归藏」不带限定指本体，说「归藏模块」指整块；「度」住在归藏模块里但权管全插件（位置归属 ≠ 权属）；户枢站在库门上（产物在内、动作在外）。

### 文档：溯流定位改写（星海对外检索与记忆入口）
- **README 定位段与总纲 §〇 同名目同步改写**：由「旁路长期记忆的可查入口」改为「**星海对外检索与记忆入口**」，补进「随行事实」与三条边界（旁路备用、只读、查不到静默回退；不代写、不改宿主、不抢当前轮）。同时删去「不替代 fish 本体回忆」这一句——它不是边界，是取舍，容易读成「两个入口并行」。
- **总纲加一句自限**：这段是定位、不是已实现清单；「短摘录 / 展开原文与相邻轮」两级在跑，上面那层「总览」仍缺（§23.3 缺口一）。
- 只改文档，不动码；无测试变化。

## [0.6.5] — 2026-12-21

本批＝外审《逝我实现指南》里可吸收的 A 档四条（过滤可查、口径成文、落笔日不被正文抢、上下游可测）＋观隙日记轨与术语统一两笔。

### 新增：过滤审计账（T-176，只报不删）
- **`scripts/audit-filter.mjs`**：只读开库，把「入库前被拦掉的条」按规则列成表——十项规则（极短应答 / 回执壳 / 占位 / 群私信封 / 系统材料 / 主动旁注 / 剥壳后空），每条只出日期、会话前 8 位、身份、字数、hash 前 8 位、60 字预览，不出全文、不写库。
- 参数 `--rule --limit --since --json --out`；退出码恒 0（报表不是闸）；另出「同时命中 ≥2 条规则」清单，方便判断是不是同一条被两处重复拦。
- 首跑实测：15782 条命中 16 条（0.10%）。真漏网 4 条（11-27 一条群信封没剥壳、11-13 owner 一个「嗯」、11-15 三个会话的 `[object Object]` 墓碑）；8 条是她在讲这个 bug 的提及，单列备查。

### 新增：过滤口径成文（T-177）
- **`docs/filter-rules.md`**：六道闸按执行顺序写清（非真用户消息 → 壳子前缀 → 回执壳 → 系统材料 → 剥壳后空 → 极短应答），另标两处「只剔不拦」（凭证行、主动旁注）。
- 写死三条「不扩大」：群信封只认行首、极短应答只认闭集、括号说明只剥已知几类；另列三条已知边界（长文关键词不算命中、`assistant turns above this point` 无行首锚定会误伤引述、墓碑条会被审计命中但不算漏网）与「新增一类走四步」的流程。

### 修复：账本正文不再抢落笔日（T-178）
- **问题**：正文里写 `## 12-25` 这类行（待办小标题、引述别人的日期）会被当落笔日；更糟的是「按今天归年」会把将来的日子**折回去年**——12-20 写的账提一句 `## 12-25`，这篇就挂到 2025-12-25，且不报错。
- **改法**：`derive/books.js` 的 `bookDate` 改用**文件修改日做年锚**：标题日期晚于修改日一天以上（容跨时区）判为正文误命中、回退修改日；只给「跨年补写」（元旦补写去年年底那篇，前 60 天内）留口子。`parseHeadingDates` 本身不动，其它调用方口径不变。
- 测试：`test/seam-book.test.mjs` 加一条五断言（正常标题 / 跨时区差一天 / 正文小标题回退 / 同篇多日取最新 / 跨年补写 / 文件名优先）。

### 新增：上下游契约试纸（T-180）
- **`test/upstream-contract.test.mjs`**：四步可重复跑——上游四类事件解析成帧与条目、守卫该拒的拒该放的放、工具面不缩水（`xh_suliu` action 枚举 + 配 rooms 后 `xh_seam` 动作齐）、channel 串解析世界与号。
- 5 pass + **1 todo**：todo 是查出来的真缺口——系统材料若被前置引语（`你（主人）说的：<memory-context source=…>`），行首锚定不认，整条会当原话入库。上游 1.4.2 动过引语前缀，这条待定。
- README 补一句维护约定：**DSH 或 `@ssamurias/dsh-fish` 升级后先跑这只试纸**。

### 结论：受众门不需要再收紧（T-179 结案）
- 复核 T-35 / T-137 后确认已覆盖：`scene` 自 T-137 起完全退出召回 SQL，外人侧靠「`identity='heard'` + 会话墙 + 条级 `tags.groupEnvelope=1`」三条同时生效，只有整间一条群证据都没有时才退整间 `f.scene='group'` 兜底。本机群会话 3785 条里 173 条带标记，兜底不触发。原拟「加 `e.channel LIKE 'qq-group:%'`」比条级标记更粗（老 heard 条没有群号），撤销。

### 观隙：断档提醒改看日记（`rooms[].diary`）
- **提醒句换成日记版**：「（提醒：日记几天没写了。写不写都行，写点感受、情绪、想法就好，别写成账本。）」——提醒写日记（感受 / 情绪 / 想法），不再催账本，并加「写不写都行，」（原为「想写就写」，2026-12-21 晚改为「写不写都行」，把可写可不明说）；`rooms[].word` 保留解析但不再进提醒句。
- **`rooms[].diary` 可选**：配了就把日记的落笔日当断档依据（单文件按 `## M-D` 标题，目录按 `YYYY-MM-DD.md`，形态按路径自动认），没配仍按 `ledger`（示例房甲 / 示例房丙的日账本身就是日记，不必另配）。
- 实现：`lib/store/config.js` 收 `diary`；`lib/store/hinge/serve/books.js` `lastWrite(room, { track: 'diary' })`；`lib/hub/sources/lite.js` `lastWriteFact` 透传 `track`；`lib/seam/watch.js` 断档默认走日记轨。
- 测试：`seam-gapwatch` 加日记轨 1 条、提醒文本 / word 断言随改；`seam-book` / `seam-plugin` 提醒句断言随改。全量 **719/719**。

### 术语统一：手写本 / 账本 / 日记 各归其位
- **三个词分开用**：**账本**＝记事的（流水账、日账）；**日记**＝写感受 / 情绪 / 想法的（`日记.md`）；**手写本**＝那一堆手写文件的统称 / 库（`手写本库`、`手写本通道未就绪`）。代码注释、字符串、README、docs、脚本、测试里的旧泛称全部退场，统一换成这三词；本文件旧条目保留原文不动。
- **配置默认字眼**：`DEFAULT_WORD`（`rooms[].word` 缺省）由旧泛称改为「账本」（`lib/store/config.js`）；错误文案与工具描述统一称「手写本」，`NOT_READY_BOOKS` 改为独立常量，不再由 `DEFAULT_WORD` 拼（`lib/seam/actions.js`）。
- 测试：提醒句 / 术语断言随改，全量 **719/719**。

## [0.6.4] — 2026-12-21（未推发布仓）

C 组三条（T-168 泛词停用 / T-169 元数据收窄 / T-170 门槛标定）加 T-171 基准卷，一批落地。**T-170 的门槛值只在本机装配生效，出厂值保持不动**——原因见该节（小库判定分整体偏低，固定门槛不能出厂通用）。

### 新增 / 收紧
- **T-168 · 泛词停用（词级 + 字符级两处）**：新增 `lib/hub/text/generic-terms.js`（`这个 / 那个 / 怎么 / 为什么 / 一下 / 其实 …` 一类指代与套话），只在**打分侧**停用——不进 BM25 词集、不进 tag 首句分子与分母、不进覆盖率分母；召回词项一律不动（该开门照旧开，只是不再给泛词托分）。`prepareQuery` 另出 `scoreNorm` / `scoreTrigramSet`（剔掉泛词后的句子），字符级三元组也按这份算，免得「那个」从字形相似度上偷偷加分。整句只有泛词（「那个呢」「怎么这样」）时其余分量一律归零，判「没有内容可判」，不靠句子形状过门。开关 `genericTermStopEnabled`（默认 `true`，本体口径）；关掉回旧行为。`test/t168-generic-and-narrow.test.mjs` 加 6。
- **T-169 · 元数据收窄（先修死口子）**：快枝交主干时 `channel` 原先**写死 `undefined`**，等于渠道这一维从来没收窄过。现改为 `narrowChannel(features, scope)` 按开关下推：调用方给了渠道才窄，没给就不窄——条目侧渠道是「来源渠道」，查询侧没有同域锚，硬注一个进去只会把「该召没召」换成绩效数字好看。开关 `metaNarrowEnabled`（默认 `true`）。`test/t168-generic-and-narrow.test.mjs` 收 4 条。

### 修复
- **diag 开关段不再无限膨胀**：原来逐条列全部开关（每加一个键就长一行，本轮两个键就把 `diag` 顶过 1500 字回显上限）。改成「N 开 / M 关（出厂 …）」加一行「与出厂不同」，只报偏离项。`test/gc.test.mjs` 断言随改。

### T-171 固定基准卷 + 负例卷（尺子先修）
- **先修尺子**：`search()` 增出 `topGateScore`（判定分，gateScore 口径）；`lib/hub/benchmark.js` 的 `passedFloor` 改为按判定分判，且**正例也真判**——原来正例这一项写死 `false`，等于所有正例恒记「沉默」，这是之前「正例 0/30 过门、负例 0.14 就误召」两个方向同时歪的根因。`test/recall-benchmark.test.mjs` 加 1（判定分在、过门跟门槛走、抬高门槛即不过门）。
- **卷子机标**：新增 `scripts/make-bench-cases.mjs`（确定性种子，可重出）。正例从主人当年入站原话里取 8–12 字片段，要求该片段在库内出现在 1–200 个会话（有同串竞争才测得出排序），期望命中＝该片段最早的会话；负例分母两组（冷词专名 30 / 工具指令 18），逐条做库内零命中校验；纯寒暄 26 条单列 `excluded`——两三个字全是「早 / 啊 / 今天」这类高频字，整串虽零命中，字符层必然给分，判它「必须沉默」测的是字表不是检索。卷子含真实原话，**只落归档目录不进仓**。
- 实测（现役库、本机装配）：**正例 120 条，R@1 95.0% / R@3 98.3% / R@5 100%**，未进候选 0，候选池均 1731，判定分 0.439–0.628，当前门槛 0.12 下 120/120 全过门；**负例 48 条（已剔纯寒暄），沉默 15 / 误召 33**，判定分中位 0.328、最高 0.464；另有 9 条纯寒暄单列不计分（判定分 0.20–0.37，其中 1 条无候选）。
- 门槛扫描（判定分，分母 48）：0.12→33；0.25→21；0.30→19；0.35→18；0.40→8；0.42→7；**0.43→正例 120/120、误召 5**；0.44→正例掉 1、误召 3；0.46→109/120、误召 1；0.50→109/120、误召 0。**结论：门槛高到 0.42–0.43 才分得开，但放宽轮（`relaxFactor` 0.6）会把有效门槛拉回 0.25 左右，等于白抬**——所以标定要门槛与放宽轮一起定，这半步由 T-170 收口（见下节）。
### T-170 门槛标定（本机装配生效，出厂值未动）
- **满库标定值 0.42 先在真机否掉了**：正例 120 条全过、负例误召 7/48，看着很好；但同一门槛在真实查询上把「观隙 缺口」（判定分 0.406）、「本子 私账」（0.294）这类短查询直接挡空。判定分是绝对分，高频词查询天然低分——单靠一个数字必是二选一：要么满屏噪声，要么真查询空。
- **落法：0.30 硬门槛 + weakBand 1.4（0.30–0.42 标「勉强对」）+ relaxFactor 1.0**。三档各司其职：≥0.42 正常命中；0.30–0.42 照常给、挂弱标排后；<0.30 沉默。噪声不再静默，也不冒充可靠命中。
- 复核（现役库、本机装配）：正例 120 条 **120/120 过门**，且**无一条落在弱标带**（说明正例质量都在 0.42 以上）；负例 48 条误召 **19**（其中 12 条落弱标带、7 条 ≥0.42），沉默 29。真实查询：「观隙 缺口」1 条弱标、「今天 会话 落账」7 条弱标、「桥 重启」4 条正常；「本子 私账」（0.294）仍空，是这套绝对分的下界。
- **出厂值不动**（仍 0.12 / weakBand 1.2 / relaxFactor 0.6）：合成小库、新装空库判定分整体偏低，0.30 会让全量回归挂 36 条——门槛绝对值与库规模强相关，出厂先保「小库能查到」。本机由 `settings.relevance` 覆盖三项，按库规模自适应另立 T-175。
### 测试
- 全量 **718/718**（工作仓 18s 级）。`quick-pool` 计数随两个新键改为 33 键 30 true / 3 false。

### 实测（本机装配，30 条基准卷 + 15 条负例卷）
- T-168：**未进候选 13 → 12**（沉底少一条），R@1/R@3/R@5 不变（20.0% / 26.7% / 30.0%），负例沉默 5/15 与误召 10/15 不变，负例最高分 0.335 → 0.333；**候选池均值 1828 不变**——打分侧改动按定义不动召回词项，池子要靠 T-169 收。
- T-170 摸底（**未动门槛**）：正例 top 分 0.318–0.518 全落在「过门」之外，负例 0.140–0.335 却有 10/15 判成误召。这组数说明现在 `passedFloor` 用的地板线不是 `gateScore` 口径，硬调 `minScore` 只会两个方向一起歪。先把「地板线到底量什么」对齐，再谈标定；`scripts/bench-bucket-300.json` 也不是用例卷（是 `xinhai-bucket/1` 离线快照），T-51 门槛半边与 T-170 都还缺一卷真负例。
  - **后续**：T-171 已出正例 120 / 负例 48 两卷，T-170 据此结档（见上两节）；本段保留摸底原样，不再作为现行口径。
## [0.6.3] — 2026-12-21

第二组「只理架构」四条（T-155 ~ T-158）与第五组归属五条（T-36 / T-35 / T-24 / T-34 / T-37）。**本批在本机装配、未推发布仓**。

### 修复 / 收紧
- **T-94 · 剥壳判据收窄（借上游 1.4.2 纪律）**：三条护栏。① 信封抬头只在**开头 600 字**内认——正文中段引述「`## 群里有人跟你说话` / `xx在群里说：`」不再当这一轮的信封，半条真话不会被剥掉；多轮缝合坨也要求首块抬头在窗口内。② 尾行 / 收尾指令改**行首锚**（上游 `archive-say-task.js` TAIL_RES 同尺）——真话里提到 `growth_commit`、`已完成` 不再把后面正文整段切掉（实库 17 条入站原话都在讨论这个工具，只因不在信封路径上才没被误切）；补上 `回不回你自己判断` 这条外部群聊收尾。③ 包装说明行补齐上游几条：`（群里最近 N 分钟有…）`、`（这条是 N 分钟前说的。）`、`（这 N 条是从…陆续说的…）`、`（这是在外部群里跟你说的…）`。`test/t94-peel-guard.test.mjs` 加 4。
- **T-155 · 查询侧不再猜群私**：`audienceOf` 撤掉旧兼容块里的标题关键词与 `agentPreset` 两档，只留四级——channels.json 映射 → 事件 `source.scene` → 会话 id 桥前缀（`qqb-g-` / `qqb-p-` / `qq-group:` / `qq-private:`，桥写进会话名的约定，照认不算猜）→ 库内 `frames.scene`；判不出仍按外人侧收紧。入库侧 `sceneOf` 口径不变（条目归属仍按信封证据判）。`test/audience-ctx.test.mjs` 改 1 加 2。
- **T-36 · 注入前缀先于归属剥离**（第五组首条）：入库判定先剥桥信封（抬头 `## 这次` / 「群里有人跟你说话」、群号提醒、渠道行、回话指令）再判归属；剥完只剩壳、没有原话的消息不建条，另记一条 `shell: 'peeled'` 注入；剥出的人名说话（`_ 示例群友甲在群里说：`）按 `heard`，不写主人名下——即使这条落在私聊会话里。落库正文与 `entryId` 口径不变（仍取原样正文参与 hash），重采不改 id。`test/ingest.test.mjs` 加 3（整条只有壳 / 壳在前原话在后 / 私聊夹群壳）。
- **T-158 · 跨工作区改配置项**：`allWorkspaces` 从查询参数搬进配置 `workspace.allWorkspaces`（出厂 `false`，`cordis.patch.yml` / `settings.json` 覆盖层可开）。工具 execute 入口显式丢掉同名参数键——模型误传也不扩大范围；外人侧仍强制 `false`。`test/smoke.test.mjs` 加 1（同一库两档配置对照）、`test/workspace-allowlist.test.mjs` 加 1（配置解析）。

- **T-35 · 混合会话归属（外人侧按条给）**：外人侧的群体裁从「整间会话 `f.scene = 'group'` 一刀切」改成**条目级群证据**——`tags.groupEnvelope` 命中就给，命中不到就藏；该会话一条条级证据都没有时（老数据 / 没有逐条标记的纯群房）仍按 `f.scene='group'` 整间兜底。`list` / `sessions` / `read` / `find` / `stats` 五处同一口径。实库效果：群友可见从 2637 条降到 187 条（书房那间 2607→173，其余是主人自己的对话），两间 private 会话里夹的真群消息从「被整间 scene 拦掉」变为可见（各 +1）。`test/t35-mixed-audience.test.mjs` 加 3。
  - **没动的一层（写清楚）**：`audienceOf` 判「这次调用算谁」仍是间级（frames.channel → frames.scene → 会话名桥前缀 → channels 映射）。桥调用常常只带 session header、不带 scene / senderId，去掉间级证据就会把 P0-1（群被当主人侧）放回来，所以这一层不降级。代价：主人自己在混合房开口，会被当外人只拿到群条——要修只能让桥把 scene / channel 带进调用（T-165 契约那侧的事）。

- **T-24 · 逐条来源归属复核**：会话世界不再「见两条信封就升群」——先认**本会话群号**（该群号在本会话出现两次以上）。有主群号时，只在冷门群号里出现过的说话人**不给这间房作证**（别处转来的一两条不会把私聊房升成群房），那条另落 `tags.foreignGroup` 留痕；拿不出主群号（每个群号都只出现一次、或只有一个）时不筛，按原口径认人——没有可比对的另一方，筛了就是瞎猜。新增 `test/t24-t34-attribution.test.mjs` 前 4 条（冷门群不作证 / 主群两位照旧升群 / 孤证不筛 / 外群条留痕）。存量 187 条群信封条落库时只记了布尔、没留信封群号，判外来要等重采，**不回填**。
- **T-34 · 群房归属降级标签与权重**：认不出人也不记主人——群房里没具名的入站条 `identity` 仍是 `heard`、`speaker` 列留空（不填假名，免得污染实体与检索），另落 `tags.speakerLabel='群里有人'` 作展示标签；并按证据档给 `tags.attributionWeight`：信封带具名 1、信封无具名 0.8、群房普通条 0.6、私聊普通条 0.9、外群转述封顶 0.7、无号又无昵称压到 0.5。权重是「这话是谁说的有多确定」，不是内容可信度；满档不落字段。出口最小消费：`admin review-queue` 待审行随行显示权重。`test/t24-t34-attribution.test.mjs` 后 3 条。
- **T-37 · 称呼标签来源**：`collect.ownerSpeaker` 新增 `ownerSpeakerSource`（`config` / `default`）——没写配置就用出厂「主人」，并在启动 `info` 一句提醒，免得「改称呼没生效」找不着原因；显式写空串算「不要这个标签」，不是漏配。「事件流最后一条 `name-set:`」这一档**不实现**：心海按边界只读帧库、不读本体 events，上游 1.4.2 也已把标记换成 `owner-name:` 并在 `derive.js` 里显式不认旧标记——这里再实现一遍就是第二条真相。`test/owner-speaker.test.mjs` 加 1。

### 工程（权责归位）
- **T-156 · 面板不再自己写 settings**：`stateDirectory` / `FileStore`（含 `writeFileAtomic` 落盘与读-改-写串行）搬进 `lib/store/settings.js`；`lib/ui/panel.js` 只拿实例、调 `mutate` 提交改动，并保留转发导出给装载入口与测试。面板白名单 / 深层合并仍在面板侧（纯策略，不碰盘）。
- **T-157 · 采集收尾只发信号**：新增 `gc.autoGcAfterCollect(db, paths, gcCfg, log)`，清哪几份、删哪些目录由存储侧定；`boot` 采集收尾不再 import `scanCold / planGc / pruneCold`。行为不变（只清冷存副本、不连带删库条目、失败只记日志）。`test/gc.test.mjs` 加 1（开关关 / 缺路径 / 开着清两份且库条目不减）。

### T-171 固定基准卷 + 负例卷（尺子先修）
- **先修尺子**：`search()` 增出 `topGateScore`（判定分，gateScore 口径）；`lib/hub/benchmark.js` 的 `passedFloor` 改为按判定分判，且**正例也真判**——原来正例这一项写死 `false`，等于所有正例恒记「沉默」，这是之前「正例 0/30 过门、负例 0.14 就误召」两个方向同时歪的根因。`test/recall-benchmark.test.mjs` 加 1（判定分在、过门跟门槛走、抬高门槛即不过门）。
- **卷子机标**：新增 `scripts/make-bench-cases.mjs`（确定性种子，可重出）。正例从主人当年入站原话里取 8–12 字片段，要求该片段在库内出现在 1–200 个会话（有同串竞争才测得出排序），期望命中＝该片段最早的会话；负例两组（冷词专名 / 寒暄口令），逐条做库内零命中校验。卷子含真实原话，**只落归档目录不进仓**。
- 实测（现役库、本机装配）：**正例 120 条，R@1 95.0% / R@3 98.3% / R@5 100%**，未进候选 0，候选池均 1731，判定分 0.439–0.628，当前门槛 0.12 下 120/120 全过门；**负例 57 条，沉默 16 / 误召 41**，判定分中位 0.326、最高 0.464。
- 门槛扫描（判定分）：0.12→误召 41；0.30→23；0.40→8；0.42→7；**0.43→正例 120/120、误召 5**；0.44→正例掉 1、误召 3。**结论：门槛高到 0.42–0.43 才分得开，但放宽轮（`relaxFactor` 0.6）会把有效门槛拉回 0.25 左右，等于白抬**——所以标定要门槛与放宽轮一起定，这半步留给 T-170 拍板。
### 测试
- 全量回归 **711 / 711**（0.6.2 为 688，本批 +23：T-155 +2、T-157 +1、T-158 +2、T-36 +3、T-94 +4、T-35 +3、T-24 +4、T-34 +3、T-37 +1）。

## [0.6.2] — 2026-12-21

弱信号记账（T-172）与快照堆积清理（T-173）。**本批已推发布仓 main（`cfcb1c6`）**。

### 新增（T-172 弱信号沿用标记）
- **`usage_samples` 补 `adopted`**：1 = 这一轮之后模型真去点开了召回（`read` 回挂位次同一次置 1）、0 = 同一序列里又换词重查、NULL = 之后没有任何可观测动作。老库靠 `ensureUsageCols` 幂等补列，旧行留 NULL 不回填（当时没记，猜就是把账写脏）。
- **`usage-report` 加 `adoption` 段**：总数给 `calls / adopted / retried / unknown / rate`（rate = adopted ÷ (adopted + retried)，分母 0 回 null），另按天给一份 `byDay`；每轮样本也带 `adopted`。只是趋势（门有没有被叫、叫了有没有被用），不进评测卷、不参与打分、不改检索。
- 记账仍只落数字：不存原句、正文、entryId、会话 id；`markPrevFindRetried` 只动同一 trace 上一条未定案的 find 行，失败不抛、不阻检索。
- 回归 +1：`test/usage.test.mjs` 一条钉住四种情形（点开 1 / 换词 0 / 无后续 null / 已点开不被覆盖）与报文三类相加等于调用数。

### 工程（T-173 快照堆积清理）
- 现役库目录一次性清扫：`backup/` 只留最新一份日备（12-21 04:30）、顶层 `bak-scene-*` 只留最老一份（12-20 12:45 改前样子）、`msgid-*` 演练快照保留；共释放 879.8MB。`cold/` 是活数据（逐会话冷存 + 块副本），不动；`cold-rebuild.db` 是 `rebuild-from-cold.mjs` 产物，README 口径「随时可删」，本批未动。
- 清理前对保留的三份跑了 `PRAGMA quick_check` 与帧数核对，均为 ok。

### T-171 固定基准卷 + 负例卷（尺子先修）
- **先修尺子**：`search()` 增出 `topGateScore`（判定分，gateScore 口径）；`lib/hub/benchmark.js` 的 `passedFloor` 改为按判定分判，且**正例也真判**——原来正例这一项写死 `false`，等于所有正例恒记「沉默」，这是之前「正例 0/30 过门、负例 0.14 就误召」两个方向同时歪的根因。`test/recall-benchmark.test.mjs` 加 1（判定分在、过门跟门槛走、抬高门槛即不过门）。
- **卷子机标**：新增 `scripts/make-bench-cases.mjs`（确定性种子，可重出）。正例从主人当年入站原话里取 8–12 字片段，要求该片段在库内出现在 1–200 个会话（有同串竞争才测得出排序），期望命中＝该片段最早的会话；负例两组（冷词专名 / 寒暄口令），逐条做库内零命中校验。卷子含真实原话，**只落归档目录不进仓**。
- 实测（现役库、本机装配）：**正例 120 条，R@1 95.0% / R@3 98.3% / R@5 100%**，未进候选 0，候选池均 1731，判定分 0.439–0.628，当前门槛 0.12 下 120/120 全过门；**负例 57 条，沉默 16 / 误召 41**，判定分中位 0.326、最高 0.464。
- 门槛扫描（判定分）：0.12→误召 41；0.30→23；0.40→8；0.42→7；**0.43→正例 120/120、误召 5**；0.44→正例掉 1、误召 3。**结论：门槛高到 0.42–0.43 才分得开，但放宽轮（`relaxFactor` 0.6）会把有效门槛拉回 0.25 左右，等于白抬**——所以标定要门槛与放宽轮一起定，这半步留给 T-170 拍板。
### 测试
- 全量回归 **688 / 688**（0.6.1 收口 687，本批 +1）。

## [0.6.1] — 2026-12-21

0.6.0 复核修复批（F1–F7、N3/N4/N6）与文档第 2 批收口。**本批已独立验收并合入发布仓 main（2026-12-21 推送）；版本号 0.6.1**。

### 修复
- **F1 · index.db 损坏隔离 + 无索引慢路 + 重建**：`openDb` 在索引 attach/init/migrate 失败时把已存在的 `index.db`（连同 `-wal`/`-shm`）改名为 `index.db.corrupt-<YYYYMMDD-HHMMSS>`，关闭坏句柄后重试一次；`frames.db` 不动，按无索引慢路启动（`index-missing`）；`boot` 启动 / ensureOpen 与 `scripts/rebuild-index.mjs` 先报隔离位置再继续，`rebuild-index` 可重建回快路。`test/index-split.test.mjs` +3。
- **F2 · 索引失败不洗白 gate、CLI 汇总可见**：新增 `indexStampAllowed(db, totals)`，仅 `indexFailed===0 && indexGate(db).ok` 才允许 `stampIndexBuilt`；`import-all` / `rebuild-from-cold` 汇总打印 `索引未跟上 N（原因）` 或 `索引未就绪…跳过索引版本戳刷新`。`test/cli-index-stamp.test.mjs` 3。
- **F3 · 备份 / 周巡 / 异地 / 演练补上 `seam-texts.db`**：`backup-db` 快照带 `frames.db`、`index.db`、`seam-texts.db`（索引快照失败仅告警，可重建）；本子库快照 / quick_check 失败删整份快照并 exit 1。`weekly-maintenance` 增加 `index.db` quick_check / 悬空词项、`seam-texts.db` quick_check / 篇数检查，本子库缺失或坏即失败。`offsite-upload` 帧库包带三库与 `manifest.files` 摘要；`drill-restore` 默认严格校验 `seam-texts.db`（quick_check / `book_docs` 篇数 / 首篇正文），新增 `--no-books` 供旧包显式跳过。`test/backup-seam.test.mjs` 5、`test/offsite-drill.test.mjs` 2（真 7zr）。
- **F4 · `--features` 档位语义**：新增 `resolveCliFeatures`：缺省 `DEFAULTS.features`（31 键 28 开 / 3 关）、`on`=`ALL_FEATURES_ON`（27 开 / 4 项仍关）、`off`=`FEATURES_ALL_OFF`（全关）；`import-all`、`rebuild-from-cold`、`recall-benchmark`、`admin` 帮助与解析同步。`test/cli-features.test.mjs` 3。
- **F5 · indexGate 优先序统一**：missing > version > stale > busy；空原文 + 无水位仍过版本检查。`test/index-split.test.mjs` 对应断言通过。
- **F6 · failed 批不占积压**：`diag` backlog 只计 pending / running，failed 单列 `feed.failed`，行显示 `未完成批N·失败M`；仅剩 failed 时不再误标「停摆（积压）」。`test/diag-report.test.mjs`。
- **F7 · lite / struct 展示与旧注释**：`diag` 改为 `struct=占位`、`lite=在跑`；清理 `lib/hub/index.js`、`lib/hub/sources/chat.js` 旧阶段注释。

### 修复（复核新观察）
- **N3 · 自动采集汇总**：`auto-collect` 消费 `runCollect` 返回的 totals，打印 info/warn 摘要（截 800 字），索引失败走 warn。`test/auto.test.mjs` +1。
- **N4 · 测试判别力**：`audit-060.test.mjs` 三拒绝样本与 guest 脏数据 read 断言改成可区分对错（旧码可抓泄漏）；新增 1 条。`test/audit-060.test.mjs` 7。
- **N6 · 注释校正**：`lib/store/hinge/process/text.js:371` 引用的 `schema.js:384-414` 改为 `396-414`。

### 新增（观隙批）
- **群私门放行名单 `seam.seamAllow`**：点名的群号视同私聊读本子。两道串联——`seam/actions.js` 放行、`seam/adapt.js` 把命中群折算成私聊口径（`world/scene=private`、`side/tier=owner`、`seamAllowHit`）再交 hub；**hub 的门一行未放宽**，没点名 / 认不出群号一律拒，出厂为空 = 全拒。`test/seam-actions.test.mjs` +1。
- **`gaps` 改水位线口径**：只报「**最后落笔之后、今天之前**」有会话却没落账的日子（≤30 条）。落笔之前的旧空档不再回溯（以前漏的就漏），今天还没到写的时候也不算；账本一次没写时水位为空，只看今天以前的会话日。`test/seam-a2.test.mjs` +1（水位后漏一天仍会报出），`seam-book` / `seam-plugin` 相关断言同步。

### 跟进（上游 1.4.2 契约只读复核）
- 复核范围 1.4.0 → 1.4.2 与心海契约的交点：**#269 系统消息不入私聊记忆** 已按同尺落地（正文级 `looksLikeSystemHeard`，文本带 `source=` / `file=` 属性的标签一律按注入算，`audit-060` 三条钉住）；**#268 引语前缀**上游改为独立标记、读旧账时去掉，心海不认这个前缀，但升级前落盘的正文里仍有「（她主动说）」——入库前统一剥掉（`text.js stripProactiveNote`，同上游 `clip.js:44`），`audit-060` 新增一条；**#270 读拒记录 / #271 无房间标识会话** 与心海无交点（采集按 cwd 前缀过滤，无 cwd 记 `collectSkips`，fail-closed）。
- 现役库残留：`entries` 里带该前缀的旧行 5 条（outbound），本次不写库，留待一次性清理时再处理。

### 脱敏（发布仓）
- 桥群房标题里的个人昵称 15 处换中性称谓（`lib/store/hinge/process/text.js` 注释 1 处、`test/channel.test.mjs` 9 处、`test/t151-group-envelope.test.mjs` 4 处、`test/t151-recalc.test.mjs` 1 处）；仓库内该昵称 0 残留。

### 基准口径统一（T-93）
- **库内可检索条目计数只留一份**：`benchmark.js` 新增 `liveEntryCount` / `libraryProfile`，口径 = committed 批 + 非墓碑 + 正文非空，与 `report.indexHealth` 的 `entriesLive` 同一条 SQL。`recall-benchmark.mjs`、`bench-cat-breakdown.mjs` 改用它，不再各写一份——此前负例卷只滤「非墓碑 + 正文非空」（6817）、分类别卷直接 `COUNT(*)`（7836 含 4 墓碑），同机同日的库报出两个 N，R@K 没法横向比。报文 `env` 改出 `entries` / `entriesDefinition` / `entriesTotal` / `tombstones`（后两个只作对照，不参与比率）。
- **分类别报文只出 catN**：`bench-cat-breakdown` 的 `categories` 改纯序号、`tiers.*.byCategory` 键换 `catN`、`totals` 里那份明文 `byCategory` 剥掉；类别明文只留本机明细 `bench-cat-breakdown-detail.json`，与负例卷 `buildReport` 对齐。
- 回归 +1：`test/recall-benchmark.test.mjs` 新增「墓碑 / 正文空 / 未提交批次各剔一次」的库口径断言。

### T-171 固定基准卷 + 负例卷（尺子先修）
- **先修尺子**：`search()` 增出 `topGateScore`（判定分，gateScore 口径）；`lib/hub/benchmark.js` 的 `passedFloor` 改为按判定分判，且**正例也真判**——原来正例这一项写死 `false`，等于所有正例恒记「沉默」，这是之前「正例 0/30 过门、负例 0.14 就误召」两个方向同时歪的根因。`test/recall-benchmark.test.mjs` 加 1（判定分在、过门跟门槛走、抬高门槛即不过门）。
- **卷子机标**：新增 `scripts/make-bench-cases.mjs`（确定性种子，可重出）。正例从主人当年入站原话里取 8–12 字片段，要求该片段在库内出现在 1–200 个会话（有同串竞争才测得出排序），期望命中＝该片段最早的会话；负例两组（冷词专名 / 寒暄口令），逐条做库内零命中校验。卷子含真实原话，**只落归档目录不进仓**。
- 实测（现役库、本机装配）：**正例 120 条，R@1 95.0% / R@3 98.3% / R@5 100%**，未进候选 0，候选池均 1731，判定分 0.439–0.628，当前门槛 0.12 下 120/120 全过门；**负例 57 条，沉默 16 / 误召 41**，判定分中位 0.326、最高 0.464。
- 门槛扫描（判定分）：0.12→误召 41；0.30→23；0.40→8；0.42→7；**0.43→正例 120/120、误召 5**；0.44→正例掉 1、误召 3。**结论：门槛高到 0.42–0.43 才分得开，但放宽轮（`relaxFactor` 0.6）会把有效门槛拉回 0.25 左右，等于白抬**——所以标定要门槛与放宽轮一起定，这半步留给 T-170 拍板。
### 测试
- 观隙批补测后回归 **687 / 687**（+4：放行名单、gaps 水位线、引语前缀剥离、库口径统一；`seam-book` / `seam-plugin` 断言同步改口径）。

### T-171 固定基准卷 + 负例卷（尺子先修）
- **先修尺子**：`search()` 增出 `topGateScore`（判定分，gateScore 口径）；`lib/hub/benchmark.js` 的 `passedFloor` 改为按判定分判，且**正例也真判**——原来正例这一项写死 `false`，等于所有正例恒记「沉默」，这是之前「正例 0/30 过门、负例 0.14 就误召」两个方向同时歪的根因。`test/recall-benchmark.test.mjs` 加 1（判定分在、过门跟门槛走、抬高门槛即不过门）。
- **卷子机标**：新增 `scripts/make-bench-cases.mjs`（确定性种子，可重出）。正例从主人当年入站原话里取 8–12 字片段，要求该片段在库内出现在 1–200 个会话（有同串竞争才测得出排序），期望命中＝该片段最早的会话；负例两组（冷词专名 / 寒暄口令），逐条做库内零命中校验。卷子含真实原话，**只落归档目录不进仓**。
- 实测（现役库、本机装配）：**正例 120 条，R@1 95.0% / R@3 98.3% / R@5 100%**，未进候选 0，候选池均 1731，判定分 0.439–0.628，当前门槛 0.12 下 120/120 全过门；**负例 57 条，沉默 16 / 误召 41**，判定分中位 0.326、最高 0.464。
- 门槛扫描（判定分）：0.12→误召 41；0.30→23；0.40→8；0.42→7；**0.43→正例 120/120、误召 5**；0.44→正例掉 1、误召 3。**结论：门槛高到 0.42–0.43 才分得开，但放宽轮（`relaxFactor` 0.6）会把有效门槛拉回 0.25 左右，等于白抬**——所以标定要门槛与放宽轮一起定，这半步留给 T-170 拍板。
### 测试
- 回归 **683 / 683**（665 + 18：新测试文件 4 个——`backup-seam` 5、`offsite-drill` 2、`cli-index-stamp` 3、`cli-features` 3；`index-split` +3、`auto` +1、`audit-060` +1）；工作仓与发布仓隔离全量各 683/683（发布仓含真 7zr 端到端）；test 文件 71 → 75。

### 文档
- 版本号 0.6.1；README 更新 `--features` 档位、`index.db` 损坏隔离、备份 / 周巡 / 异地 / 演练三库与 `--no-books`、`索引未跟上` 汇总与 683 测试数；REVIEW、`docs/regression.md` 同步 0.6.1 计数、已知缺口（P2-4 / P2-5 / P3×12、N1 / N2 / N5）与旧异地包注意；发布仓保持脱敏与 CRLF。
- **未改 / 遗留**：P2-4（去重指纹只认 size）、P2-5（兜底 private）、P3×12 仍记账；N1（`SYSTEM_HEARD` 与上游同尺的边界误伤）、N2（纯注入 turn 不进帧、`frames.injections` 丢）、N5（`..foo` 误拒 / symlink 未解、channels 同步读慢盘理论阻塞）未改；旧只含 frames 的异地包需重传或 `--no-books`。

## [0.6.0 审计回改] — 2026-12-21

### 审计回改（0.6.0 全量审计：2 P1 / 6 P2 / 12 P3；随 0.6.0 脱敏库推送）
- **P1-1 · 宿主系统材料正文级识别**：`lib/store/hinge/process/text.js` 新增 `SYSTEM_HEARD` + `looksLikeSystemHeard`（与上游 dsh-fish 1.4.2 `schema.js:396-414` 同尺：`[model changed]` / `[retrieved memory reference]` / `browser time zone for this request|call` / `time sampled while preparing` / `user set model` / `the following workspace instructions` / `<user_message` / `assistant turns above this point` / 带 `source=` 或 `file=` 属性的标签开头）；`parse.js` 的 user/message 命中即归注入（`injections[].shell='system'`），不进 entries / 倒排 / 实体。
- **P1-2 · 索引段失败进汇总**：`collectRun` / `importAll` 的 totals 增 `indexed` / `indexFailed`（+ `indexError`）；`boot/index.js` 采集汇总在 `indexFailed>0` 时打印「索引未跟上 N 份（…）：原文已落库，倒排落后；可跑 scripts/rebuild-index.mjs 重建索引。」。diag 停摆账本有「索引水位落后」判定（B 段失败 → 水位停旧 → 自动标停摆）。
- **P2-1 · 冷启动渠道映射同步载入**：`store/hinge/intake/channels.js` 新增 `loadChannelMapsSync`（启动同步读）；`boot/index.js` 改同步载入，`apply` 返回前映射就绪，不再有按空映射判场景的窗口。
- **P2-2 · `usageExportEnabled` 文档口径**：代码默认开（全开纪律）；README / config.js 注释 / usage.js 注释 / docs/regression 四处「默认关」改为「默认开，写 false 才不给词项」。
- **P2-3 · 冷存思考读取硬护**：`hub/scan/thinking-cold.js` 归一并校验路径必须落在 cold 根内（拒绝对路径 / `..`）；`hub/actions.js` 读思考前加主人侧闸（`audience?.side !== SIDE.GUEST`）。
- **P2-6 · 本地探针脚本移出 `scripts/`**：33 个 `scripts/_*.mjs`（.gitignore 忽略、未入库）挪到 `F:\AI\项目归档\心海记忆插件\探针脚本-存档-20261221\`。
- **测试**：新 `test/audit-060.test.mjs`（6 条）；回归 **665/665**（659+6）；`test/channels-map.test.mjs` 去掉 30ms 等待（同步载入后无需）。
- **记账未改**：P2-4 去重指纹只认 size（README 已声明，另议）；P2-5 兜底 private（既定口径，可在 diag 单列）；P3 12 条（裸表名 / gc IN 分块 / 静默吞错 / schema 注释等）。

## [0.6.0] — 2026-12-21

切分七步（阶段 0–6）落地：目录按 boot / store / hub / seam / ui 五区落位，索引拆出 `index.db`，检索收进 `hub/` 中枢，`store/hinge` 四段成形，真主干按《主干接口通知》定稿。**本批随 0.6.0 脱敏库推送**（发布仓 main `e58b141`）。

### 新增 / 变更
- **阶段 0 · 体检三账（T-161）**：`diag` 增三张账——房间账（每屋会话数 / 条目数 / 墓碑 / 判不出的世界；settings 顶层 `rooms[]` 权威、旧 `seam.rooms` 只读回退）、枝状态账（chat(主干) / fast / exact / books / struct / lite 六行；命中、耗时、状态、降级原因；索引不健康必标「降级」）、停摆账（进料 24h / 设 30d / find 7d；积压、派生缺口、状态 mtime）。`lib/hub/report.js`（原 `lib/core/report.js`）；`diag` 字数 1497/1500。
- **阶段 1 · 纯搬目录（T-162）**：`lib/` 按五区落位——`boot/`（宿主接线：index、auto-collect）、`store/`（config / state / ledger / log / books / index-file + `raw/` 原文库 + `hinge/` 户枢四段）、`hub/`（index / sources / scan / text / audience / actions / report / benchmark / usage / budget）、`seam/`、`ui/`（panel / client）。`package.json` `main = lib/boot/index.js`，exports 改 `./boot/*` `./store/*` `./hub/*` `./seam/*` `./ui/*`；行为零改动（625/625）。
- **阶段 2 · 中枢收口（T-163）**：`lib/hub/index.js` 的 `recall()` 成唯一入口 + `gateSource()` 入口真值表；`hub/sources/{chat,books,struct,lite}.js` 四适配器；`audienceOf` 收到 `hub/audience.js` 一处（判定序 channel → scene → cwd → 人，冲突取严，channels 只收紧）；`roomOfCwd()` 进 `store/config.js`；xh_suliu 五只读动作经入口；写点改调 `store/ledger.js`（hub 无写 SQL、无 hub→seam import）。群世界 chat 保持访客可见矩阵；有 rooms 而 cwd 落不进 → 全源拒；books/struct/lite 仅 private + owner + 已认屋。
- **阶段 3 · 观隙改调 hub + 状态搬家（T-164）**：`seam/adapt.js` 改走 `hub/sources/lite.js` 事实口 + `recall()`；删 `seam/rooms.js` / `seam/state.js` / `seam/ledger.js`；`seam-state.json` 读写并入 `store/state.js`；seam 只剩 `actions / adapt / index / watch` 四文件，无 SQL、无 fs 写、无 DB 句柄。
- **阶段 4 · 户枢收口（T-166）**：`lib/store/hinge/` 四段——`intake/`（发现 / 冷存 / 渠道 / 批次 / zstd / 收录）、`process/`（v4 解析 / 身份场景 / 组壳 / 改写 / 冷存思考；`ingest.js` 即原 writer 主体）、`derive/`（切词 / 实体 / 三元组 / entry & writer / 索引 meta 与水位 / 重建 / 块笔记 / 落笔日期）、`serve/`（lite / books / struct 只读事实口）；`hinge/index.js` 按序串、`gc.js` 旁路。DML 从 `store/raw` 剪出到 derive；越界静态测试 `test/hinge-boundary.test.mjs`。
- **阶段 5 · 索引拆 `index.db`（T-167）**：`terms` / `trigrams` / `entities` / `block_notes` 与 `index_meta(key,value)` 搬到独立 `index.db`（缺省与 frames.db 同目录，`config.indexPath` 可改；`openDb(dbPath,{indexPath})` 首开自动迁移）；旧 `index.*` meta 入 `index_meta`，新增 `index.layout='index.db/v1'`、水位 `indexedThrough`（镜像 `index.indexedThrough`）。写序：`source.rev` 在原文写事务内 +1，ingest 两阶段（A 原文库事务 → B 索引库事务写派生 + 水位）；B 失败不抛 → `indexed:false`，下次 derive 开头 `healIndexIfNeeded` 自动重建。`indexGate` 四码按优先级 index-missing > index-version > index-stale > index-busy；不 ok 时表扫描慢路（`cost.path:'table'`，`degraded` 码透传；find 尾注「索引缺失 / 索引水位落后 / 索引版本不符 / 索引正忙，这次走的是慢路」）。`rebuildIndex(db)` + `scripts/rebuild-index.mjs`；`backup-db.mjs` 顺带快照 `index.db`；`diag` 索引口径读 `index_meta` 带水位（1493 字）。
- **阶段 6 · 真主干（T-165）**：`lib/hub/scan/base.js` 按《主干接口通知》定稿——`scanBase(db, { cwd?, rooms?, since?, until?, seqRange?, identity?, channel?, terms?, useBlocks?, limit, cursor? }) → { rows, cursor, hasMore, cost, degraded }`；rows 16 字段（entryId / frameId / sessionId / seq / ts / role / speaker / userId / identity / channel / mentionedUserIds / quotedUserIds / cwd / text(前 500 字) / chars / hitTerms）；`terms: []` 正常用法；`useBlocks?: false` 预留；五码降级（+ blocks-missing 预留）；**seq 跨会话重号** → 复合游标 `seq|entryId`（数字 seq 仍接受）。`hub/scan/fast.js`（快枝）、`hub/scan/exact.js`（精确枝，原 search 全流程）拆分；`actions / benchmark` 与 10 个测试改从 exact 取 search；`scripts/` 21 处旧 import 改 exact。主干 imports 仅 `INDEX_ALIAS / termHits / indexGate`。
- **文档**：README 升 0.6.0（五区结构树、数据目录加 `index.db`、659 用例、索引口径）；REVIEW.md 与 `docs/regression.md` 同步（0.6.0 / 659 / 五区结构 / 新测试模块）；`docs/gc-diag-spec.md` 标历史设计稿。

### T-171 固定基准卷 + 负例卷（尺子先修）
- **先修尺子**：`search()` 增出 `topGateScore`（判定分，gateScore 口径）；`lib/hub/benchmark.js` 的 `passedFloor` 改为按判定分判，且**正例也真判**——原来正例这一项写死 `false`，等于所有正例恒记「沉默」，这是之前「正例 0/30 过门、负例 0.14 就误召」两个方向同时歪的根因。`test/recall-benchmark.test.mjs` 加 1（判定分在、过门跟门槛走、抬高门槛即不过门）。
- **卷子机标**：新增 `scripts/make-bench-cases.mjs`（确定性种子，可重出）。正例从主人当年入站原话里取 8–12 字片段，要求该片段在库内出现在 1–200 个会话（有同串竞争才测得出排序），期望命中＝该片段最早的会话；负例两组（冷词专名 / 寒暄口令），逐条做库内零命中校验。卷子含真实原话，**只落归档目录不进仓**。
- 实测（现役库、本机装配）：**正例 120 条，R@1 95.0% / R@3 98.3% / R@5 100%**，未进候选 0，候选池均 1731，判定分 0.439–0.628，当前门槛 0.12 下 120/120 全过门；**负例 57 条，沉默 16 / 误召 41**，判定分中位 0.326、最高 0.464。
- 门槛扫描（判定分）：0.12→误召 41；0.30→23；0.40→8；0.42→7；**0.43→正例 120/120、误召 5**；0.44→正例掉 1、误召 3。**结论：门槛高到 0.42–0.43 才分得开，但放宽轮（`relaxFactor` 0.6）会把有效门槛拉回 0.25 左右，等于白抬**——所以标定要门槛与放宽轮一起定，这半步留给 T-170 拍板。
### 测试
- 回归 **659 / 659**（0.5.27 为 611；+48：diag-report 14、recall-entry 7、hinge-boundary 11、index-split 7、scan-base 8、roomOfCwd 单源 1）。
- live 已上线验收（2026-12-21 06:00 重启）：`index.db` 145 MB（首启迁移）；frames 3,272 / entries 14,412 / 墓碑 4；terms 1,082,665 / trigrams 1,414,216 / entities 775 / block_notes 248；`xh_seam` 四动作与 `xh_suliu` sessions/find 正常；106 工具里 `xh_suliu` / `xh_seam` 在、`her_xinhai` 不在。

## [0.5.27] — 2026-12-21

### 变更
- **T-150 检索工具改名（溯流）**：工具注册名 `her_xinhai` → `xh_suliu`（`lib/fish/index.js` 注册名与 `registeredTools` 回执两处常量同步，`diag` 工具面随之显示新名）；测试断言与 README / `docs/gc-diag-spec.md` / `docs/regression.md` / `cordis.patch.yml` 注释同步，README 引言换上《心海理念总纲 v4.1》§〇「心海·溯流」模块介绍。`query_log` 仍按 `action` 记账（不记工具名），历史统计不断档；`her_xinhai_collect` 属已废工具的历史对照，保留不改。版本号随本批统一收口（0.5.27，2026-12-21）；本清单历史条目里的 `her_xinhai` 是当时工具名，原样留档。

- **T-152 来源渠道列 `channel`（schema v5）**：`frames` / `entries` 新增 `channel`（`qq-group:<号>` / `qq-private:<号>`，另 `unknown`；旧 `qqb-g-` / `qqb-p-` / `group:` / `private:` 归一）；`SCHEMA_VERSION=5`，`ensureChannelCols` 幂等补列 + `idx_entries_channel` / `idx_frames_channel`，`openDb` 放行 v4/v5 并自动迁移（旧行留 NULL）。新 `lib/fish/world.js`（会话世界 helper：`sessionWorld` / `currentWorld` / `isGroupWorld` / `isOwnerWorld` / `parseChannel` / `channelWorld`）；`audience-ctx.js` 改用 `sessionWorld`（channel 优先、scene 回退、判不出 guest）。采集侧 `parse.js` 落每帧 / 每条 inbound 的 channel 与 `stats.groupEnvelopes`；`scripts/t152-channel-stats.mjs` 只读复核。旧行 channel 全 NULL（读侧回退 scene），全新重采 entries.channel 28.8% / frames.channel 47.4%；全量回填未做（按 T-152 口径不做自动重采）。
- **T-151 群信封不再定会话场次，改「按条收紧、整屋不动」**：删「整屋升级」，只留 `session.groupEnvelopeSeen` 审计；真群信封条 `identity=heard` + `tags.groupEnvelope`；`GROUP_ENVELOPE` 收紧为锚定消息开头的桥抬头（`## 群里有人跟你说话` / `## 他在群里跟你说话` / `【群聊提醒】群号[:：]` / `_ XX在群里说：`）；整场 `scene = sceneWithGroupEvidence(baseScene, 真群信封具名说话人≥2 → group)`（`GROUP_SPEAKER_MIN=2`）；`audience-ctx` 先 `frames.channel` 再 `frames.scene`（只紧不松）。一次性重算脚本 `scripts/t151-recalc.mjs`（读 cold raw 重算；默认 dry-run，`--apply` 先 `VACUUM INTO` 备份，再 `BEGIN IMMEDIATE` 更新 `frames.scene` / `entries.identity` / `entries.tags`，幂等）。副本重算：group 1,793→1,146 / private 1,419→2,066；inbound heard 1,561→189 / owner 1,322→2,694；cccc3333 仍 group、aaaa1111 / bbbb2222 修回 private。（修前「890 具名外人」是 731 条主人 plain 被群信封误标；修后全库 heard 189。）
- **观隙（`xh_seam`，可选附属）+ 本子库 `seam-texts.db`**：新增 `lib/seam/`（`index.js` 工具注册 + `attachSeam`；`adapt.js` 唯一接触点；`rooms.js` 认 cwd 落屋；`actions.js` `books` / `books read` / `gaps` / `brief`；`watch.js` 断档闸——`agent/pre-step` 注入一行「（提醒：前面有本子未写）」，日闸 + 同一断档 ≤2 次，只进上下文不写会话；`ledger.js`；`state.js` 写 `seam-state.json`）；`lib/store/books.js`（唯一写 `seam-texts.db` 的模块：`book_docs` 表、按书 sha256 增量、只按日期排、本地删标 stale；导出落笔判定）；`scripts/sync-books.mjs`（独立收录，不依赖观隙）；`lib/fish/index.js` 启动 / 采集收尾接线 + `wiring.seam` + `xh_seam` 进 `registeredTools`。配置：settings 顶层 `rooms[]`（`{name,cwd,ledger,form:'daily-files'|'single-file',books}`）+ `seam {enabled,thresholdDays}`；观隙零落盘（除 `state.js`）、不写本子库、不判群私（用 hub/audience）；`tools.allow` 需加 `xh_seam`。新测试 `seam-*.test.mjs`（84）、`channel.test.mjs`（15）、`t151-group-envelope.test.mjs`（6）、`t151-recalc.test.mjs`（1）。
- **修复：`xh_seam` 注册被 JSON Schema 校验拒绝**：工具 `output.schema` 原缺 `type:'object'` / `properties` 外壳，DSH `tools.register` 抛 `JsonSchemaError` 被 catch 吞成一行 warn（工具不动、watch 照挂）→ 已补齐 schema（含 `present` / `size`）。
- **文档**：README 升 0.5.27（版本行 / 用例 611 / schema v5 / 观隙一节 + 数据目录两项）；`docs/regression.md` 与 REVIEW 同步（611 用例、新测试覆盖项、v5 口径）。

### T-171 固定基准卷 + 负例卷（尺子先修）
- **先修尺子**：`search()` 增出 `topGateScore`（判定分，gateScore 口径）；`lib/hub/benchmark.js` 的 `passedFloor` 改为按判定分判，且**正例也真判**——原来正例这一项写死 `false`，等于所有正例恒记「沉默」，这是之前「正例 0/30 过门、负例 0.14 就误召」两个方向同时歪的根因。`test/recall-benchmark.test.mjs` 加 1（判定分在、过门跟门槛走、抬高门槛即不过门）。
- **卷子机标**：新增 `scripts/make-bench-cases.mjs`（确定性种子，可重出）。正例从主人当年入站原话里取 8–12 字片段，要求该片段在库内出现在 1–200 个会话（有同串竞争才测得出排序），期望命中＝该片段最早的会话；负例两组（冷词专名 / 寒暄口令），逐条做库内零命中校验。卷子含真实原话，**只落归档目录不进仓**。
- 实测（现役库、本机装配）：**正例 120 条，R@1 95.0% / R@3 98.3% / R@5 100%**，未进候选 0，候选池均 1731，判定分 0.439–0.628，当前门槛 0.12 下 120/120 全过门；**负例 57 条，沉默 16 / 误召 41**，判定分中位 0.326、最高 0.464。
- 门槛扫描（判定分）：0.12→误召 41；0.30→23；0.40→8；0.42→7；**0.43→正例 120/120、误召 5**；0.44→正例掉 1、误召 3。**结论：门槛高到 0.42–0.43 才分得开，但放宽轮（`relaxFactor` 0.6）会把有效门槛拉回 0.25 左右，等于白抬**——所以标定要门槛与放宽轮一起定，这半步留给 T-170 拍板。
### 测试
- 回归 **611 / 611**（0.5.26 为 505 / 505；+106 = 观隙 84 + channel 15 + T-151 6 + recalc 1）。卸载演练（`lib/seam` 改名）533 pass / 78 skipped。

## [0.5.26] — 2026-12-20

阶段 4 安全收紧：guest 块号不泄漏、channels 自持只读、DB 场景只紧不松、判不出上下文 fail-closed、快通道前置收池 V0。

### 安全收紧
- **S4-1 guest `read --block` 不报块数**：guest 只在对它可见条目所属块里解析；0 可见统一「这块不在心海里（或已撤回）。」，多可见块「块号不够具体，请给更长的编号。」不报 N，单可见块正常；owner 不变；存在性检查不套 200 上限。
- **S4-4 channels 自持映射**：fish `channels.json` 心海只读、只认带 `key` 行（与 dsh-fish `readChannels` 同尺）；心海自持 `~/.dsh-fish/xinhai/channels.json`（own 覆盖 fish，无 key 要求；缺文件不算错）；坏 JSON / 结构不符 / 读失败收进 `diag`「渠道映射（channels）」行的「载入错误」，不抛错；心海不再写 fish 的 channels 文件（修 12-20 事件：审查现场写的无 key 行被 dsh-fish 认成她的场次）。
- **S4-3 DB 场景只紧不松**：查询侧 `frames.scene` 或 `guessed` 任一为 group → group；否则任一 private → private；判不出仍 guest。DB 已判 group 的会话不能被 channels 映射 / 标题翻回主人侧。
- **S4-2 tool 通道 fail-closed**：`audienceGateEnabled` 下 `audienceOf` 判不出上下文（无会话 / 无场景）默认按 guest（`guestAudience(execCwd)`）；`query_log` note 前缀 `audience=no-ctx`、side=guest；`diag` 增「判不出上下文→guest N 次」。旧 null=owner 兼容由新开关 `audienceNoCtxOwnerEnabled`（默认 false，且进 `KEEP_OFF_UNDER_ALL_ON`）回退。
- **S4-5 快通道前置收池 V0**：新增 `lib/core/recall/scope.js` `resolveScope(opts)`（只取 session/cwd/cwdPrefixes/since/until/requireCwd，按现状归一；不含 scene / 身份 / visibleSession / 查询推断）；`lib/core/recall/search.js` `recallCandidates` 的显式谓词改从 scope 取；新 feature `quickPoolEnabled` 默认 true，关时走旧 `filters` 路径。开关开/关 hits、分数、total 逐条等价、出口文本不变；零行为差异占位，无性能收益声明。
- **feature 分布**：`DEFAULTS.features` 31 键 **28 true / 3 false**（`audienceNoCtxOwnerEnabled`、`tagStopwordFloorEnabled`、`tagMultiCharOnlyEnabled`）；`ALL_FEATURES_ON` 27 true / 4 false。

### T-171 固定基准卷 + 负例卷（尺子先修）
- **先修尺子**：`search()` 增出 `topGateScore`（判定分，gateScore 口径）；`lib/hub/benchmark.js` 的 `passedFloor` 改为按判定分判，且**正例也真判**——原来正例这一项写死 `false`，等于所有正例恒记「沉默」，这是之前「正例 0/30 过门、负例 0.14 就误召」两个方向同时歪的根因。`test/recall-benchmark.test.mjs` 加 1（判定分在、过门跟门槛走、抬高门槛即不过门）。
- **卷子机标**：新增 `scripts/make-bench-cases.mjs`（确定性种子，可重出）。正例从主人当年入站原话里取 8–12 字片段，要求该片段在库内出现在 1–200 个会话（有同串竞争才测得出排序），期望命中＝该片段最早的会话；负例两组（冷词专名 / 寒暄口令），逐条做库内零命中校验。卷子含真实原话，**只落归档目录不进仓**。
- 实测（现役库、本机装配）：**正例 120 条，R@1 95.0% / R@3 98.3% / R@5 100%**，未进候选 0，候选池均 1731，判定分 0.439–0.628，当前门槛 0.12 下 120/120 全过门；**负例 57 条，沉默 16 / 误召 41**，判定分中位 0.326、最高 0.464。
- 门槛扫描（判定分）：0.12→误召 41；0.30→23；0.40→8；0.42→7；**0.43→正例 120/120、误召 5**；0.44→正例掉 1、误召 3。**结论：门槛高到 0.42–0.43 才分得开，但放宽轮（`relaxFactor` 0.6）会把有效门槛拉回 0.25 左右，等于白抬**——所以标定要门槛与放宽轮一起定，这半步留给 T-170 拍板。
### 测试
- 新增 `test/block-audience.test.mjs`（6）、`test/channels-map.test.mjs`（10）、`test/audience-failclosed.test.mjs`（8）、`test/quick-pool.test.mjs`（7）；`audience-ctx` / `audience-gate` / `scene-identity` / `smoke` 相应更新。
- 回归 **505 / 505**（0.5.25 为 470 / 470）。

## [0.5.25] — 2026-12-20

2026-12-20 独立审查 P1 批收口：出口四条、写库三条、flip 停用，以及文档与测试夹具对齐。

### 修复
- **检索 limit 归一**：`list` / `sessions` / `find` 及 `search()` 对 `limit` 统一归一——非有限数或 ≤0 回默认限额，正数向下取整并 clamp 到硬顶；负值不再被 `slice` 当倒数截断。
- **T-81 别名歧义回显**：`search()` 透传 `aliasAmbiguous`，`find` 出口恢复别名歧义「不互通」点名（生产路径不再失效）。
- **T-97 弱批次措辞**：`weakBatch` 不再套用零命中「库里没有 / 没召到」缺词话术，只保留弱批说明与统计，消除自相矛盾。
- **写库 ownerSpeaker（T-144）**：`import-all` 经第 6 参 `extra` 传 `ownerSpeaker`（`writeSession` 只从 extra 读），重采时主人标签不再写空。
- **写库 meter（T-136/T-143）**：`meter` 的 `collect.scope` 按宿主 cwd 归一后等值 / 树前缀匹配；`auto-collect` 枚举时传 `allowedCwdPrefixes`；已采齐指纹（最近 committed 有帧或终态失败）不再因文件移动/触碰 mtime 被误报未采。
- **tagN 分母（P1-D）**：`score.js` 的首句权重分母只计可召回词项（实词 + 同义/别名/语境），未命中的扩展词不再稀释 `tagN`；分子仍按命中计。
- **flip 停用（A6: 不再产生 flip 扩展、出口不显示人称、pairs 休眠）**
- 回退说明：`pairs.js` 的停用注释与 P1-D 同文件、同一 commit，回退需按 hunk 摘（`query.js` prepareQuery / `actions.js` queryLine / `pairs.js` 注释）。
- **文档与测试夹具**：README / REVIEW / `docs/regression.md` 对齐 0.5.25 已发与 460→470 用例；`audience-ctx` 注释/测试标题、`writer` 测试群提醒与句子、`t125-verify` 查询夹具换合成值并保留断言判别力（查询默认从会话正文派生）。

### T-171 固定基准卷 + 负例卷（尺子先修）
- **先修尺子**：`search()` 增出 `topGateScore`（判定分，gateScore 口径）；`lib/hub/benchmark.js` 的 `passedFloor` 改为按判定分判，且**正例也真判**——原来正例这一项写死 `false`，等于所有正例恒记「沉默」，这是之前「正例 0/30 过门、负例 0.14 就误召」两个方向同时歪的根因。`test/recall-benchmark.test.mjs` 加 1（判定分在、过门跟门槛走、抬高门槛即不过门）。
- **卷子机标**：新增 `scripts/make-bench-cases.mjs`（确定性种子，可重出）。正例从主人当年入站原话里取 8–12 字片段，要求该片段在库内出现在 1–200 个会话（有同串竞争才测得出排序），期望命中＝该片段最早的会话；负例两组（冷词专名 / 寒暄口令），逐条做库内零命中校验。卷子含真实原话，**只落归档目录不进仓**。
- 实测（现役库、本机装配）：**正例 120 条，R@1 95.0% / R@3 98.3% / R@5 100%**，未进候选 0，候选池均 1731，判定分 0.439–0.628，当前门槛 0.12 下 120/120 全过门；**负例 57 条，沉默 16 / 误召 41**，判定分中位 0.326、最高 0.464。
- 门槛扫描（判定分）：0.12→误召 41；0.30→23；0.40→8；0.42→7；**0.43→正例 120/120、误召 5**；0.44→正例掉 1、误召 3。**结论：门槛高到 0.42–0.43 才分得开，但放宽轮（`relaxFactor` 0.6）会把有效门槛拉回 0.25 左右，等于白抬**——所以标定要门槛与放宽轮一起定，这半步留给 T-170 拍板。
### 测试
- 回归 **470 / 470**（0.5.24 为 460 / 460）。

## [0.5.24] — 2026-12-20

出口措辞收口：把「没找到」说准，把运维看得见的面补齐。四个小补丁，不动检索算法、不改默认开关。

### 变更
- **T-97 空结果分两档**：零命中时回查词项索引——词根本不在库里才说「库里没有这个词」；词在库里只是这轮没进候选，就说「库里有提到「x」的 K 条，但这轮没召到（门槛或范围挡的）」，不再一律下「库里没有」的结论。采集未达标仍统一后缀「采集可能不全」；外人侧只认有没有，不带条数。
- **T-82 `state` 范围对照**：总览多一行 `范围：采集 a 段 / 检索 b 段；库内 x 个目录，检索可翻 y 个`，并把「仅采不查 / 仅查不采」的目录点出来；两边都空时提示「都跟当前目录，默认一致」。
- **T-81 别名歧义回显**：一对多的别名词本来就不参与互通，现在检索口径行把它点名——`别名歧义：x（不互通）`，免得当成已扩上。
- **T-42 `diag` 自洽体检**：多一行孤儿与计数对表——词项 / 三元组指向空条目、实体 / 侧车指向空条目、`meta` 计数与实表差多少；有孤儿或差数时带「跑 refresh 或重建索引」提示。只读，不改库。

### T-171 固定基准卷 + 负例卷（尺子先修）
- **先修尺子**：`search()` 增出 `topGateScore`（判定分，gateScore 口径）；`lib/hub/benchmark.js` 的 `passedFloor` 改为按判定分判，且**正例也真判**——原来正例这一项写死 `false`，等于所有正例恒记「沉默」，这是之前「正例 0/30 过门、负例 0.14 就误召」两个方向同时歪的根因。`test/recall-benchmark.test.mjs` 加 1（判定分在、过门跟门槛走、抬高门槛即不过门）。
- **卷子机标**：新增 `scripts/make-bench-cases.mjs`（确定性种子，可重出）。正例从主人当年入站原话里取 8–12 字片段，要求该片段在库内出现在 1–200 个会话（有同串竞争才测得出排序），期望命中＝该片段最早的会话；负例两组（冷词专名 / 寒暄口令），逐条做库内零命中校验。卷子含真实原话，**只落归档目录不进仓**。
- 实测（现役库、本机装配）：**正例 120 条，R@1 95.0% / R@3 98.3% / R@5 100%**，未进候选 0，候选池均 1731，判定分 0.439–0.628，当前门槛 0.12 下 120/120 全过门；**负例 57 条，沉默 16 / 误召 41**，判定分中位 0.326、最高 0.464。
- 门槛扫描（判定分）：0.12→误召 41；0.30→23；0.40→8；0.42→7；**0.43→正例 120/120、误召 5**；0.44→正例掉 1、误召 3。**结论：门槛高到 0.42–0.43 才分得开，但放宽轮（`relaxFactor` 0.6）会把有效门槛拉回 0.25 左右，等于白抬**——所以标定要门槛与放宽轮一起定，这半步留给 T-170 拍板。
### 测试
- `trust.test.mjs`：零命中措辞按新分档断言（absent / present / hidden 三档 + 采集未达标后缀）。
- `custom-vocab.test.mjs`：一对多别名点名为歧义，无歧义不点名。
- `actions.test.mjs`：`state` 范围对照（差异目录 / 两边都空两态）、零命中「词在有 K 条但没召到」、弱批次不再说「没召到」。
- `gc.test.mjs`：`diag` 自洽行全 0；删一条被引用条目后孤儿计数报出。
- 全量 **460 / 460**。

## [0.5.23] — 2026-12-20

自用口径改口：**出厂默认值按本体装配走，不再维持「出厂全关、由主人逐项打开」的外发假设**。

### 变更
- `DEFAULTS.features` 出厂全开（27 项 `true`），只留两项未做基线验证的收紧开关 `tagStopwordFloorEnabled` / `tagMultiCharOnlyEnabled` 为 `false`。原来唯一的例外 `blockNoteEnabled` 自然并入全开。
- `DEFAULTS.autoCollect` 维持三条触发源开、`eventTriggerSeconds` 180 / `idleHours` 1 / `batchSize` 5，与本体同值（行为未变，仅注释口径改写）。
- `cordis.patch.yml` 的 features / autoCollect 示例改成出厂全开，并注明「不想开某项就显式写 false」；顺手补上漏列的 `blockNoteEnabled`、`onTurnEnd`、`eventTriggerSeconds`。
- 新增 `FEATURES_ALL_OFF` 导出（全关档），给测试与对照场景显式取用；`ALL_FEATURES_ON` 语义不变（三项收紧开关仍保持关，避免离线基准口径被悄悄换掉）。

### T-171 固定基准卷 + 负例卷（尺子先修）
- **先修尺子**：`search()` 增出 `topGateScore`（判定分，gateScore 口径）；`lib/hub/benchmark.js` 的 `passedFloor` 改为按判定分判，且**正例也真判**——原来正例这一项写死 `false`，等于所有正例恒记「沉默」，这是之前「正例 0/30 过门、负例 0.14 就误召」两个方向同时歪的根因。`test/recall-benchmark.test.mjs` 加 1（判定分在、过门跟门槛走、抬高门槛即不过门）。
- **卷子机标**：新增 `scripts/make-bench-cases.mjs`（确定性种子，可重出）。正例从主人当年入站原话里取 8–12 字片段，要求该片段在库内出现在 1–200 个会话（有同串竞争才测得出排序），期望命中＝该片段最早的会话；负例两组（冷词专名 / 寒暄口令），逐条做库内零命中校验。卷子含真实原话，**只落归档目录不进仓**。
- 实测（现役库、本机装配）：**正例 120 条，R@1 95.0% / R@3 98.3% / R@5 100%**，未进候选 0，候选池均 1731，判定分 0.439–0.628，当前门槛 0.12 下 120/120 全过门；**负例 57 条，沉默 16 / 误召 41**，判定分中位 0.326、最高 0.464。
- 门槛扫描（判定分）：0.12→误召 41；0.30→23；0.40→8；0.42→7；**0.43→正例 120/120、误召 5**；0.44→正例掉 1、误召 3。**结论：门槛高到 0.42–0.43 才分得开，但放宽轮（`relaxFactor` 0.6）会把有效门槛拉回 0.25 左右，等于白抬**——所以标定要门槛与放宽轮一起定，这半步留给 T-170 拍板。
### 测试
- 原先把 `DEFAULTS.features` 当「全关基线」的用例，统一改用 `FEATURES_ALL_OFF`（10 个测试文件）。
- `smoke`：默认注册断言改为「出厂即装检索工具」，另加「显式全关不注册」；`latencyLineEnabled 关` 用例改成显式传 `false`；`resolveConfig` 默认值断言改为按新分布核，并补「显式 false 能关掉出厂开着的开关」。
- 全量 **455 / 455**。

## [0.5.22] — 2026-12-19

外部审阅（示例工作区·路过，六路子审）复现后的整批修复。核心是两件事：**受众门在真机上从没生效过**，以及**旧库 / 旧备份一打开就崩**。

### 修复
- **P0-3：0.5.20 之前的老库 / 老备份一打开就崩**。`idx_entries_msgid` 挂在 `DDL` 里，打开时先建索引后补 `msgId` 列 → `no such column: msgId`，连备份都读不回来。
  - 索引从 `DDL` 移出，统一由 `ensureEntryMsgId` 补完列之后再建。
  - 复验：weekly 副本（9,602 条）修复前 `OPEN FAIL`，修复后开成功、自动补列与索引、条目数不变；单测 `msgid.test.mjs` 加 1 条老库重开用例。
- **P0-1：受众门真机失效（群会话被判成主人侧）**。查询侧判场景时 `channels.json` 是空的、标题没写"群聊"、桥前缀也不带 → 一律判 `private` → owner，而入库侧认的是群。**入库认群、查询认私，门等于不存在。**
  - 新增 `lib/fish/audience-ctx.js`：场景按「channels 映射 > 事件 source > 标题关键词 > 旧桥前缀 > **库内 `frames.scene`** 」判，最后仍判不出就按外人收紧（fail-safe）。
  - 真机取舍：群里说话的人（含主人自己）现在一律按外人侧；要放开需在 `channels.json` 配映射或加白名单——桥侧拿不到可靠 QQ 号，这是源头限制。
  - 单测 `audience-ctx.test.mjs` 7 条。
- **P0-2：客人侧泄漏隐藏条数与原文首句**。`sessions` 的 `COUNT(*)` 与 `headOf` 都不过身份过滤，块头还报"块内已入库 N 条"，`state` 无条目时给全库/隔壁规模。
  - 新增 `guestScopeStats`：客人只数「当前群 + `identity='heard'`」，隔壁 / 全库 / 壳一律 0。
  - `sessions` / `find` / `state` / `list` / `read --block` 全面改客人口径（块头不再报条数、`total` 只算可见、空库不回规模与台账）。
  - `list` 是复核 0.5.22 时补上的漏网：原来只在「全被门拦住」时不报规模，正常翻页照样带「（5,148 条，壳 1,086 · …）」；现在客人侧一律不报，主人侧照旧。
  - `audience-gate.test.mjs` 加 3 条（sessions/find/state 口径 + list 规模行）。
- **P1-4：混合批次把 committed 指纹盖掉（T-147 副作用）**。同一会话既有 committed 又有失败批次时，`UNION ALL` 顺序导致失败批次胜出；T-147 把终态失败改成永久生效后，从"临时盖住"变成"一直盖住"。
  - `auto-collect.js` / `import-all.js` 的指纹查询加"同会话已有 committed 有帧批次则失败批次不参与"；`index.js` runCollect 的内联 SQL 换成 `defaultKnownIds`（上一轮漏改的第三处）。
  - `auto.test.mjs` 加 1 条。
- **P1-1：面板保存设置必 500**。`panel.js` 拿帧库 store 调 `mutate`（那个 store 没有 mutate），`wiring.reload` 也从没赋值。
  - 改走 `fileStore.mutate`（settings 覆盖层），`wiring.reload` 接上重算；未就绪时给明确 500 而不是 TypeError。
  - `panel.test.mjs` 加 1 条路由级用例（POST 落盘 + 重算回调 + 未就绪分支）。
- **P1-2：工具 schema 还在公开 `cwd` 和已关动作的参数**。
  - schema 只留检索实际用得到的 13 个参数（去掉 `cwd` / `batchSize` / `refresh` / `olderThan` / `maxBytesMb` / `withEntries` / `confirm` / `vacuum`）。
  - 外人侧强制收回目录：传 `cwd` / `allWorkspaces` 一概不认，只按当前会话目录翻。
  - `smoke.test.mjs` 加 1 条。
- **P1-3：重导 / 重建 / 验收脚本不传 `ownerSpeaker`**，跑一次就把 T-144 的「主人」标签写回空。
  - `import-all.js` 收参并在写入时透传；`import-all.mjs` / `rebuild-from-cold.mjs` / `t125-verify.mjs` 都从本机 settings 取同源值（读不到才留空＝旧口径）。
- **P1-5：写入事务边界**。批次行在 `BEGIN` 之外插、`committed` 在 `COMMIT` 之后写——中间崩一次就变成"帧已进库、批次还挂 pending"，指纹侧当没采过，反复重采。
  - 批次行与状态全部收进同一事务：`pending` 随事务进、`committed` 在 `COMMIT` 前落；回滚后按失败终态补写一条（T-147 的终态判据仍成立）。

### 健壮性
- **P1-6：六个只读脚本不再往 `backup/` 灌整库副本**（`audience-tripwire` / `backlog-split` / `bench-reverse` / `calibrate-cover` / `twostage-check` / `verify-t138`）。副本一律落系统临时目录，进程退出即删；`audience-tripwire` 里写死的绝对 `file:///` 导入也改成相对导入。
  - 真跑 `twostage-check` 复验：结论照旧（多给 0 条、`total` 不虚高、黑名单三联 PASS），备份目录不再新增文件、临时目录退出即清。
- **测试不再跨零点翻车**：`meter.test` 的「断采分位 / 堆积比拆桶 / 最长未采」与 `auto.test` 的「未采告警」原先用 `now - 10min` 造夹具，00:00 之后跑会落回前一天——实时样本被算成隔日补采、「今天」被判成昨天，四条用例必挂（实测 454 → 450）。
  - 一律锚到当天正午（`setHours(12,0,0,0)`），`staleSessions` 显式传 `now`；代码未动，只改夹具时间锚点。

### 文档
- README 口径对齐实况：出厂开关说法（功能开关默认关，唯 `blockNoteEnabled` 出厂开，自动采集三条触发源与 `eventTriggerSeconds` 180 / `idleHours` 1 / `batchSize` 5 同为本机装配值）、`collect` 不开放给本体工具面（传了直接拒）、`batchSize` 缺省（面板 / 工具面 5，`import-all.mjs` / `admin.mjs collect` 10）、动作面补 `sessions`、场景判定链补「库内 `frames.scene` → 判不出按外人收紧」、外人侧出口不显规模行、模块树补 14 个漏列模块、T-147 终态失败的措辞。
- REVIEW 同步：文件数改 lib 49 / scripts 92（.mjs）/ test 49，出厂默认纪律改成「`DEFAULTS.features` 除 `blockNoteEnabled` 外全 `false`，自动采集三条触发源为 `true`」。

### 运维
- **空会话不再被无限重试（T-147）**：`ingest_batches` 里 `reason` 含"批次无有效条目"的失败是**终态**——空会话 / 全是注入的流水，重试多少次都是同一结果。原先 failed 只按 1 小时冷却算"已采"，而静止扫描间隔正好 1 小时，冷却一到就重新排队。实测一份 405 B 的空会话从 12-11 起被重试 31 次，攒了 31 条失败批次。
  - `defaultKnownIds` 与 `ingest/import-all.js` 的 `knownSessionSizes` 都改为：终态失败不看冷却、永久算已采；文件 size 一变（指纹不同）自动重采。
  - 其它 failed（文件被占用 / 解析中断）仍按冷却放出来重试，不误伤。
  - 现役库已合并 30 条重复失败批次（条目 / 帧数不变），单测 `T-147`。
- **备份目录瘦身（T-148）**：`backup` 从 7.03 GB / 56 文件降到 0.41 GB / 4 文件——删掉 6.62 GB 度量临时副本（`skip-bench` / `twostage` / `skip-verify` / `tripwire` / `msgid-bench` / `calib` / `backlog` / `reverse` / `t138` / 旧 daily / 旧 weekly / 重复 drill 目录）。保留并 `quick_check` 通过：最新 daily（12-19 04:30，10,017 条 / 3,041 帧）、最新 weekly（12-18 22:00，9,602 条 / 3,034 帧）、drill 快照（`msgid-202612181647`）。

## [0.5.21] — 2026-12-19

### 修复
- **重采跳过不再被"抽不出词"的长尾拖住（T-125 收口）**：`terms` 判定原先要求「正文非空就必须有倒排行」，遇到纯标点 / 全是停用词的条目（现役库实测 2 行）永远不成立——每轮重采都判"派生缺口"，白重写一遍。改成先把该条的词项算出来，抽不出词就视为已满足，与「无实体不要求 `hasEntity=1`」同口径。
  - 真机复验（会话 `cccc3333`，3,367 条 / 1,089 帧，连跑 3 轮）：前一轮 `增 0 更 2 略 1` → 现在 `增 0 更 0 略 1`，条目集合指纹、帧数、三条固定查询位次全程不变。验收脚本 `scripts/t125-verify.mjs` 一并入库。
  - 单测 `T-125 补充：正文抽不出词的行，重采也要整行跳过`。

## [0.5.20] — 2026-12-19

- **块层降级为出口注记 / 回放（T-126）**：块不再当召回通道（块级 R@1/3/5 = 3.3 / 6.7 / 10.0%、净增 0、瓶颈在覆盖），只做"这段出自哪一块"的标注与原文回放。
  - 新表 `block_notes`（条目 → 块号 / 主题 / 日期，派生索引，可整表重建；`ensureBlockNotes` 幂等，老表缺列自动补）。
  - 新模块 `lib/core/recall/blocknote.js`：批量查注记、块号短前缀识别、块内条目回放、覆盖率统计。
  - `find` 行尾加 `｜块 cccc3333#b4「主题」`——**不打分、不占候选池、不改位次**，开关 `features.blockNoteEnabled` **出厂默认开**（2026-12-19 主人定：有注记总比没有好；2.4% 的行带注也只是"有的带、有的不带"，不误导）。
  - `read --block xxx` 按块回放块内已入库条目（时间正序、过受众门；外人侧可见 0 条时整块报"不在心海里"，不泄露条数）；`diag` 报映射覆盖率。
  - 块号在 trillion 里是**每会话** `b1/b2`，跨会话会撞，对外一律「会话短号#块号」。
  - 新增 `scripts/block-note-build.mjs`（只读 trillion 副本，整表重建映射；对链"有 upstream 消息号就用号，没有才比正文"）。
  - 实测现库 10,212 条 → 可映射 **248 条（2.4%）· 44 块 · 3 个会话**（原记"7 个会话"是数错，2026-12-19 复核实为 3）；单测 `blocknote.test.mjs` 3 条。

- **块内指回率口径更正（T-127）**：旧数 44.1% 的分母把压缩摘要、`system-reminder` 注入、图片占位也算成了"块内对话"。
  - 重算：块内 `kind=text` 且 role 为 user/assistant 共 528 条，其中注入 / 占位 281 条（本就不入库，`system-reminder` 151、图片 27、压缩摘要标签 6、Current state 1，余为交接摘要与后台任务通知），**真对话 247/247 = 100%**。
  - 对链加"前 30 字相同 + 全长相差 ≤20% + 唯一候选"二轮兜底，只多认 4 条，说明缺口不在文本形态；不再堆匹配规则。

- **归属原料：主人侧发言人标签（T-144）**：`collect.ownerSpeaker`（默认「主人」）——主人自己的入站条目在采集时补一个固定角色标签；**不猜昵称、不碰外人条目、存量不回填**，配空串即不落。
  - 群侧 sender 号确认拿不到：桥接信封只有昵称、没有号，只能走 `source.userId` 或昵称反查表；"有名字无号"是源头缺，不是漏落。
  - 单测 `owner-speaker.test.mjs` 3 条。

- **修复：整份没采的告警在算假数（T-143 触发时逮到）**：库里一条都没有时 `lastTs = 0`，`hostTs − lastTs` 成了"比库新 499,324 h"，这条报警在该档等于废掉，还把 `worst` 排序带跑。
  - `meter.js` 的 `staleSessions`：`never` 档的 `gapMs` 改量"宿主流水已经静了多久"（`now − hostTs`）。
  - `auto-collect.js` 的 `checkStale` 文案分档：有帧的说"宿主流水比库新 X h（库内 N 条）"，整份没采的说"整份没采：宿主流水已静 X h（库内 0 条）"。
  - 新增 `scripts/stale-trigger.mjs`（只读副本）：真实会话 + 真实 tick 跑一遍，留 `未采报警触发-20261219.json`；单测 `auto.test.mjs` 加 1 条。

- **两级取验收补覆盖量（T-137 补证）**：`search()` 的 `debugInternals` 多带 `admittedIds` / `droppedIds`；`twostage-check.mjs` 改报"判过多少条、裁掉多少条"，并按群单独核黑名单支（涉及被拉黑者本人的条目是否全被裁）。
  - 副本 10,192 条 × 30 查询 × 6 个外人上下文：主人侧不一致 0 / 多给通过裁决 0 / `total` 错位 0；判过 851 条/上下文；黑名单支涉及被拉黑者 49 条、放行 0。
  - 顺带把黑名单上下文从"随便取一个号"改成"该群最活跃带号者"，否则分支空转。
  - 全量 432/432。

- **堆积比拆三桶（T-146）**：`backlogRatio()` 原来只分"同日 / 隔日"，同日桶里混着当天晚些的一次性整批导入，把指标永久打到 156.87。
  - 判据定案：**同一会话、同一落库分钟内，这批消息自身 ts 跨度 > 10 分钟 = 整批导入**（回填 / 重导 / 整段补采）。不用"批 ≥ N 条"——实测小阈值只剩 4 个样本、大阈值又把整批算进实时。
  - 返回 `{ p95Ms, ratio, samples, judgeable, bulkP95Ms, bulkSamples, bulkBatches, backfillP95Ms }`；新增 `BACKLOG_MIN_SAMPLES = 100`、`BULK_SPAN_MS = 10 min`。
  - **样本 < 100 → `judgeable=false`**：比值照报，但不许当"超门"或"达标"引用；`trust.js` 新增 `backlog-unjudged` 原因，仍走保守档。
  - `scripts/meter.mjs` 三行出数 + meta 扩列（`last_meter_backlog_samples` / `_judgeable` / `last_meter_bulk_p95_ms` / `_samples`）；diag 行改两桶写法。
  - 实测（副本）：实时 43 样本 / p95 358.6 s / **1.33**；整批 1,393 样本 / 16 批 / 11.8 h；隔日补采 8,751 / 575.5 h。全量 431/431。

- **10 条反例集（T-139）**：新增 `scripts/reverse-cases.json`（冻结的 10 条：长查询 4 / 外来人名 4 / 跨会话事件 2）与 `scripts/bench-reverse.mjs`（先验正解片段确实在库里，再按**二分**判前 K 有没有；不报位次、不与主尺合成总分）。
  - 实测 **8 / 10**（长查询 4/4、外来人名 3/4、跨会话 1/2）；两条未中都在池里、排 47 / 27，属"池内靠后"不是漏召。

- **覆盖率硬线 + 出口交代（T-138 / T-138b）**：
  - `relevance.coverageHardLine = 0.5`：判**前 K 页**里有没有一条过线（只在第一页判），不过线只回一句"等于没有"，不再让整批尾部一条弱命中把整批判活。标定见 `scripts/calibrate-cover.mjs`（30 正例页内最高覆盖 p1 0.636 / 最低 0.56，0.5 处 0/30 误判）。
  - 新增 `lib/core/recall/trust.js`：没找到时的措辞只两种——"扫了 N/M，库里没有。"与"扫了 N/M，库里没有；采集可能不全。"。判据按**本次查询涉及的会话**看三条采集指标（断采不可解释残差 / 堆积比 / 最长未采），活跃窗 2 h 与"指名不了会话"一律保守。
  - `scripts/meter.mjs` 新写 `last_meter_sessions`（逐会话 `u` / `j` / `ts`），供出口按会话判定。
  - 现状：本机堆积比旧口径 156.87；T-146 拆桶后实时桶 1.33，但样本 43 < 100 → `backlog-unjudged`，真机仍恒为保守档——这是正确行为。
  - 单测 `test/trust.test.mjs` 8 条，全量 429/429。

- **两级取 + scene 归位（T-137）**：`search()` 新增 `visible(cand)` 选项——可见性裁决在折叠 / 分页之前逐条做，判掉的条目不占页配额、不进 `total`；先裁后折，避免不可见代表把同簇可见条一并折掉。
  - `actions.js` 的 `find` 去掉 `scene` 下推，可见性只由 `visible`（`cwd` 非空 && `scene==='group'` && `entryVisible`）判一处；会话墙 / 身份档仍前置；后置过滤保留作第二道锁。
  - 裁决只用池里已带的六标签（`scene`/`identity`/`cwd`/`sessionId`/`userId`/`mentionedUserIds`），不回表。打分仍需正文（覆盖 / phrase / 首句 tag），故"正文完全不读"不成立；省下的是页配额、`total` 与展示字段。
  - 验收 `scripts/twostage-check.mjs`（只读副本 10,187 条 × 30 查询 × 6 个外人上下文）：主人侧不一致 0、多给通过裁决 0、`total` 与页长错位 0。单测 `test/twostage.test.mjs` 6 条，全量 421/421。

- **第一批度量出数（T-141 / T-142）**：新增 `scripts/bench-leakupgrade.mjs`（只读）。
  - 漏升：30 条基准跑常规 `search`（不跑深扫、不加人工加成），位次取**打分全集**（不取折叠后）、K=20。实测前 5 / 10 / 20 = 5 / 6 / 9，**需补回 21 条**（20 条在池内但排到 20 名之外，1 条连候选池都没有）；现在没有自动升级动作，故"不在前 K"全部计入漏升，误升不报。
  - 对拍定性：`audience-tripwire.mjs --json` 重跑，不一致 **646**（多给 646 / 漏给 0；白名单跨群 595、黑名单 51）。逐条归类：①池内多给 646/646、②`total` 虚高 646/646（`actions.js:661` 在 `search()` 后过滤、`total` 是过滤前的数）、③裁决放行 **0**。黑名单样本 51 < 100，记未满。
  - 报告：《第一批度量-20261219.md》；明细：`对拍明细-20261219.json`。

- **写库四条量（T-136）**：断采率 / 日增量对账 / 堆积比 / 最长未采，四条都能出数，出口能在 diag 里看见。
  - 新增 `lib/fish/meter.js`（纯计算，可单测）：`classifyGap` 按 `entryId` 逐条比"解析器认为该进库的"与"库里真有的"，残差分四类——`rewritten`（同 seq 不同 textHash = 编辑改写覆盖）、`filtered`（归一为空 / 废话过滤，按本机 `trivialFilterEnabled` 判）、`pending`（末条落在 2 h 活跃窗内、还没轮到采，理念 §4 的活跃窗豁免）、`unexplained`（红灯）；分母用"应有 − 策略跳过 − 活跃窗未采"。`dailyDelta` 按入库日分 live / backfill；`backlogRatio` 取同一日入库滞后 p95 ÷ 270 s（补采样本单列，不进门）；`staleSessions` 只吃归档文件 mtime 与库内 `max(ts)`，不解压。
  - 新增 `scripts/meter.mjs`：逐会话解析归档（宿主消息 = `user` + `assistant` 两类，**不按 `turn/start` 数**）、出四条量、落 `meta.last_meter_*`（`--no-write` 可关、`--no-scan` 只看库侧）。
  - **未采报警（2a 独立件）落地**：`registerAutoCollect` 的静止轮询每轮末尾调 `checkStale()`，当日活跃会话超 2 h、非活跃超 24 h、整份没采且文件已静 24 h 各报一条 `warn`；同一会话一小时内只吼一次。
  - diag 加一行"写库四条量（时间）：断采不可解释 X / Y（率）· 今日入库 live（补采）· 堆积 p95/270s = 比值 · 最长未采"；没跑过 `meter.mjs` 时如实写"没有记录"。
  - 实测（2026-12-19 副本，31 份会话）：宿主消息 11,603 · 应有 10,194（策略跳过 7）· 库内 10,187 · **不可解释 0 条（0.000%）**（首轮报出的 6 条是刚聊完还没轮到采的，半小时后自动采集补齐；活跃窗豁免已落成 `pending` 类）；日增量 12-19 live 54 / backfill 524；堆积比同日桶 p95 42,354 s ÷ 270 s = **156.9 超门**（该桶含"当天晚些整批导入"，不能直接当链路延迟读）；最长未采 0 报警。
  - 测试：新增 `test/meter.test.mjs` 6 例，全量 414/414。

- **查询留痕补三列（T-140）**：`query_log` 补 `sessionId` / `side` / `topIds`，查询原句截断 200 → 2000 字。
  - 建表即带三列（新库）；老库由新增的 `ensureQueryLogCols()` 在 `initSchema` 末尾按 `PRAGMA table_info` 缺哪补哪（只 `ADD COLUMN`、不动行，幂等，失败不阻断首启）。
  - 写入：`logQuery()` 收 `sessionId` / `side` / `topIds`；`topIds` 取命中顺序前 10 个 `entryId` 逗号拼接，够反例集判"前 K 有没有"。`query` 截断放宽到 2000（`QUERY_MAX_CHARS`，长查询不再被切半句），`note` 仍 200。
  - 三列写入失败自动退回老 6 列写法——老库未迁完时宁可丢三列，不丢这条日志。
  - `SCHEMA_VERSION` 保持 4：加可空列属兼容变更，不按"不兼容才 +1"的注释强行升版（升了老库会被拒绝打开）。
  - 测试：新增 `test/query-log.test.mjs` 4 例（新库带列 / 三列落值 / 超长截断 / 老表幂等迁移+降级），全量 408/408。
  - 副本实测：迁移后 40 老行三列全 NULL，新行落值正常；线上库不动，下次开库自动补列。

- **采集补链路（T-124）**：补上 trillion 接管压缩层后断掉的自动采集。
  - **轮次落定触发**：监听 `session/event` 的 `turn/end`，按会话去抖（`autoCollect.eventTriggerSeconds`，默认 180 秒，0 = 关）后补采该会话；与压缩落定路径共用同一条 `session/event` 监听（按 `event.type` 分派，不挂两个监听互相覆盖）与同一个会话级 busy 闸——采集中再来的事件直接并掉，不并发、不排队重跑。
  - **条目带宿主消息号**：`entries` 新增 `msgId TEXT`（宿主 `user/message` 的 `data.id` / `assistant/message` 的 `data.message.id`）+ `idx_entries_msgid(sessionId, msgId)`；`ensureEntryMsgId()` 开库时按 `PRAGMA table_info` 判缺列，缺则 `ALTER TABLE ... ADD COLUMN` + 建索引，已有列只补索引（幂等，老行留 NULL 不猜）。有号时按 `sessionId + msgId` 去重（同号同文跳过、同号异文沿用原行就地更新），无号仍走 `textHash` 老口径，两条并存。
  - **口径**：`msgId` 存的是宿主 uuid，不是 trillion 的 `h_…`（后者按 `role|kind|toolCallId|toolName|text` 内容派生），所以它只用于去重与对账，块↔条目仍靠正文锚点。
  - **默认值与本体重对齐**：`autoCollect.onCompaction / onTurnEnd / onIdleScan` 出厂默认改为 `true`、`idleHours` 出厂默认改为 `1`（原 6），与本机运行配置一致，不再走「出厂关、本机另开」。其余开关数值不动。
  - 实测（本机库）：迁移 `entries` 9602 行 / `frames` 3034 行前后不变，体积 150.83 MB → 150.83 MB，迁移耗时 34 ms，`integrity_check` ok；单次静止扫描 33–83 ms（31 份会话、可采 7 份）；单份采集落库 0.5 s（新小会话）～41 s（24 MB 大会话，主要花在老行原地更新）。
  - 测试：新增 `test/msgid.test.mjs` 10 例（去抖 / 合并 / 关闸 / dispose / 解析取号 / 幂等迁移 / 同号去重 / 无号老口径），全量 400/400。

- **仓库口径**：私人备份库，只装插件本体（源码 / 测试 / 文档 / 默认配置模板），库、`settings.json`、bench 产物、日志一律 `.gitignore` 兜住；`main` 最新提交 = 可回退基线，库与配置回退时单独留。

- **归档映射失败口径（T-55，待定稿未落地）**：依附压缩归档层（T-59）；映射写失败时保留旧映射、下轮重试，不用本次扫到的列表整体覆盖，防旧房永久漏归档。

## [0.5.19] — 2026-12-18

0.5.18 之后把两份审阅里剩下的 P1 与文档批一起收掉：受众门收紧、凭证清洗不再看展示开关、失败不再静默、对账不再把出错轮算成漏采，脚本与文档口径同步。

### 修复

- **受众门三处**：外人侧 `sessions` 只列当前这个群（原来只按 scene 过滤，会把别的群连开头一句一起列出来）；外人侧 `read` 不再出「本轮工具」行；`channels.json` 空表 / 缺映射兜底成私聊时，正文里出现群聊信封硬证据（`群里有人跟你说话` 等）改判群——只收紧不放宽。
- **凭证清洗与展示开关解绑**：`【会话凭证】…` 行无条件剥掉，不再依赖 `bridgeUnwrapEnabled`；正文与倒排都不留。
- **静默失败**：`collect` 根目录 `readdir` 失败（非 ENOENT）直接报错，工作区子目录读不进去留 `read-failed` 痕；自动采集枚举失败改 `warn` 日志，不再静默 `return`。
- **failed 永不重试**：自动采集判据改为「committed 且真有帧算已采；failed 只认 1 小时冷却」，超时放出来重试。
- **gc / WAL**：删冷存失败单列 `failed` 分账（不再混进 missing）；删条目级联进一个事务，中途失败整体回滚；`reclaimWal` 按 `busy` 判成功，未完成时告警能触发。
- **对账零帧与假 stale**：error 轮识别后从「未采」里剔掉；零帧会话逐条列内/外、宿主轮、字节、末轮、cwd；JSON 补 `zeroFrame` / `erroredTurns` / `erroredAfter`。
- **CLI `admin diag` 不读本机覆盖**：改为「出厂默认 ← 本机 settings.json」合成，diag 不再把开关全显示成关；`diag` 另加「上次对账」行（读 `meta.last_audit_*`）。
- **会话短号各动作统一**：`find` / `gc` / `reassign` 与 `read` / `state` 同口径，唯一命中才认，命中不唯一直接要人补长。
- **异地清单跟着文件走**：旧包裁掉后，`manifest.jsonl` 里指向已删文件的死行一并清掉。

### 文档

- README：工具面动作数改为 5 个只读动作；`collect` 入参改 `session / batchSize / refresh / scope / features`，默认每批 10；`offset` 从 `collect` 移除；补 `--scope` 说明；identity 七档；版本号与当前对齐；7z 口令走 `-p` 的已知限制写清。
- `cordis.patch.yml`：补 `coverageFragDenomEnabled` / `relativeDateNoteEnabled` 两个开关，fusion 注释指明身份单列。
- `docs/regression.md`：去掉过时的分模块用例计数，总数按实测改为 390。

### T-171 固定基准卷 + 负例卷（尺子先修）
- **先修尺子**：`search()` 增出 `topGateScore`（判定分，gateScore 口径）；`lib/hub/benchmark.js` 的 `passedFloor` 改为按判定分判，且**正例也真判**——原来正例这一项写死 `false`，等于所有正例恒记「沉默」，这是之前「正例 0/30 过门、负例 0.14 就误召」两个方向同时歪的根因。`test/recall-benchmark.test.mjs` 加 1（判定分在、过门跟门槛走、抬高门槛即不过门）。
- **卷子机标**：新增 `scripts/make-bench-cases.mjs`（确定性种子，可重出）。正例从主人当年入站原话里取 8–12 字片段，要求该片段在库内出现在 1–200 个会话（有同串竞争才测得出排序），期望命中＝该片段最早的会话；负例两组（冷词专名 / 寒暄口令），逐条做库内零命中校验。卷子含真实原话，**只落归档目录不进仓**。
- 实测（现役库、本机装配）：**正例 120 条，R@1 95.0% / R@3 98.3% / R@5 100%**，未进候选 0，候选池均 1731，判定分 0.439–0.628，当前门槛 0.12 下 120/120 全过门；**负例 57 条，沉默 16 / 误召 41**，判定分中位 0.326、最高 0.464。
- 门槛扫描（判定分）：0.12→误召 41；0.30→23；0.40→8；0.42→7；**0.43→正例 120/120、误召 5**；0.44→正例掉 1、误召 3。**结论：门槛高到 0.42–0.43 才分得开，但放宽轮（`relaxFactor` 0.6）会把有效门槛拉回 0.25 左右，等于白抬**——所以标定要门槛与放宽轮一起定，这半步留给 T-170 拍板。
### 测试

- 新增 / 改写：凭据清洗解绑、短号跨动作一致、`gc` 事务回滚与 `failed` 分账、`collect` 枚举失败上报、周说法去重、面板坏 settings 报错、自动采集 failed 冷却、桥接信封判群、受众门群墙与工具行。
- 全量 `node --test test/*.test.mjs`：390 例全绿。

## [0.5.18] — 2026-12-18

两份外部审阅（路过 / glm）交叉指出的 P0 五条 + 一条数据毁灭风险，全部修掉。这批的共同点是「巡检报绿、真出事才发现没用」——不动数据、不动检索口径，只让失败能被看见，并把思考原文纳入灾备。

### 修复

- **备份自检失败不再算成功**：`backup-db.mjs` 的 `quick_check` 不是 ok、或读快照抛错时，删掉这份快照、`exit 1`，并且**跳过**旧快照清理（此前是打一行日志、退出 0，坏快照照样占名额，把旧的好快照删掉；周巡检只看退出码，会一路全绿）。
- **保留池标签锚定整个标签**：`--label pre-weekly` 不再被当成 weekly 池的一份；`-2` 顺延号仍认。
- **周巡检的对账不再假绿**：`[2/4]` 现在把 `--data-dir` 透传给 `audit-archive`（此前查默认库，`--data-dir` 指向副本时数字全错），并且 `退出码≠0 或拿不到 JSON 汇总` 直接算失败（不再「本段仅供参考」）。同时对账改回写 `meta.last_audit_*`，让「上次什么时候对过账」跟着巡检刷新。
- **`rebuild-from-cold` 的「不碰现役库」守卫按文件比，不按字符串比**：`resolve` + `realpathSync.native` + Windows 小写归一，大小写变体 / `..` / 正斜杠 / 相对路径都会被拦；另加一道「目标等于现役库直接拒」。此前换个写法就能把现役库的倒排与思考指针清掉。
- **v3→v4 迁移后同进程补建索引**：`DROP TABLE` 会把旧索引带走，`initSchema` 又在本进程早于迁移跑过，此前升级后首个进程的检索 / 删除会退化成百万行全表扫。迁移事务内补 `idx_terms_term` / `idx_terms_entry` / `idx_trigrams_entry`。
- **`import-all` / `migrate-terms-rowid` 读配置认 `--dsh-home` / `DSH_HOME`**：此前写死 `USERPROFILE`，换 home 时 `collect.scope` 读的是默认位置。
- **`offsite-upload` 显式 `--dest` 不再要求同步目录存在**：离线机、网盘装在 C–H 之外盘符也能带外备份；只有「自动找同步目录」这条路才要求它。
- **`make-demo-db` 加目录护栏**：`--dir` 指向不像玩具库的非空目录时默认拒绝，要 `--force` 才清（此前直接整棵 `rmSync`）。

### 新增

- **思考块单独打包**：`offsite-upload.mjs --kind frames|thinking`。`xinhai-thinking-<时间>.7z` 打整棵 `cold/`（会话副本 + reasoning 原文），与帧库包分开留、分开去重（frames 4 份 / thinking 2 份）。周巡检第 4 步现在跑两次：帧库包 + 思考块包。
- **恢复演练验两件东西**：`drill-restore.mjs` 在帧库之外解思考块包，报 `reasoning N 份 / 字节` 并真读一行；找不到思考块包直接失败（可用 `--no-thinking` 显式跳过）。

### T-171 固定基准卷 + 负例卷（尺子先修）
- **先修尺子**：`search()` 增出 `topGateScore`（判定分，gateScore 口径）；`lib/hub/benchmark.js` 的 `passedFloor` 改为按判定分判，且**正例也真判**——原来正例这一项写死 `false`，等于所有正例恒记「沉默」，这是之前「正例 0/30 过门、负例 0.14 就误召」两个方向同时歪的根因。`test/recall-benchmark.test.mjs` 加 1（判定分在、过门跟门槛走、抬高门槛即不过门）。
- **卷子机标**：新增 `scripts/make-bench-cases.mjs`（确定性种子，可重出）。正例从主人当年入站原话里取 8–12 字片段，要求该片段在库内出现在 1–200 个会话（有同串竞争才测得出排序），期望命中＝该片段最早的会话；负例两组（冷词专名 / 寒暄口令），逐条做库内零命中校验。卷子含真实原话，**只落归档目录不进仓**。
- 实测（现役库、本机装配）：**正例 120 条，R@1 95.0% / R@3 98.3% / R@5 100%**，未进候选 0，候选池均 1731，判定分 0.439–0.628，当前门槛 0.12 下 120/120 全过门；**负例 57 条，沉默 16 / 误召 41**，判定分中位 0.326、最高 0.464。
- 门槛扫描（判定分）：0.12→误召 41；0.30→23；0.40→8；0.42→7；**0.43→正例 120/120、误召 5**；0.44→正例掉 1、误召 3。**结论：门槛高到 0.42–0.43 才分得开，但放宽轮（`relaxFactor` 0.6）会把有效门槛拉回 0.25 左右，等于白抬**——所以标定要门槛与放宽轮一起定，这半步留给 T-170 拍板。
### 测试

- `test/migrate-rowid.test.mjs` 增断言：迁移后三条索引必须在同一进程内存在，且 `EXPLAIN QUERY PLAN` 对 `trigrams WHERE entry=?` 不得是 `SCAN`。
- 全量 `node --test test/*.test.mjs` 379 例全绿（用例数不变，只在既有迁移用例里加断言）。

### 实跑验证（本机，2026-12-18 22:00）

- 周巡检一次跑通：新快照 `220011-weekly` 145.5 MB `quick_check ok`，清 1 份旧周快照留 2；对账 31 会话 / 3034 帧 / 8+3+2+2+1 未采（全是活跃尾巴与 error 轮）；完整性 ok 悬空 0；帧库包同内容跳过；思考块包 `xinhai-thinking-20261218-220017.7z` 61.4 MB（远端 58.5 MB）落位，退出码 0。
- 恢复演练通过：帧库包 3034 帧 / 9598 条 / ok / 检索命中 3 Top1 0.511；思考块包 `reasoning 10 份 / 12.0 MB · 首条可读`。
- 备份失败分支实测：把校验结果改成非 ok 跑一次 → 打印「已删除这份坏快照」、退出码 1、旧快照未被清理。
- 重建守卫实测：`--db` 传 `FRAMES.DB`（大小写变体）与 `xinhai/../xinhai/frames.db`（正斜杠 + 上跳）两种写法，都被拦下、退出码 1。

## [0.5.17] — 2026-12-18

新增一份给外部审阅者的指南，外加一个造玩具库的脚本。目的是把「请别人审」这件事变成可执行：审的人拿不到真实数据，也能把该核的核掉。

### 新增

- `REVIEW.md`：审阅指南。写清四件事——会拿到什么 / 不会拿到什么（`frames.db`、`cold/`、备份包、标注文件一律不给，理由逐条列）、按什么顺序读（README 第一篇 → 动作与开关 → `docs/regression.md` → `docs/gc-diag-spec.md` → `cordis.patch.yml`，最后才定点抽查代码）、照哪四个方向核（文档↔代码一致、默认值纪律、隐私边界、静默吞错，每条给具体查法）、什么算问题什么不算（检索门槛高低、无向量、切词口径属设计选择，不记缺陷）。附已知缺口清单（免得外部把设计取舍当新发现）、内部审阅者追加四项（恢复演练、周巡检、对账口径、库数值核对）。
- `scripts/make-demo-db.mjs`：用**合成语料**造一块玩具库（3 会话 / 7 帧 / 14 条正文，内容全为编造），给没有数据的人跑 `diag` 与检索动词。`--dir` 指定位置、`--query` 建完顺手检索一次并打印命中分。不含任何真实对话。

### 文档

- README 第五节运维脚本表补 `make-demo-db.mjs` 一行；第七节补「审阅入口」一段指向 `REVIEW.md`。
- README 第五节补一条：请人审时先给 `REVIEW.md`，无数据者先造玩具库。

### T-171 固定基准卷 + 负例卷（尺子先修）
- **先修尺子**：`search()` 增出 `topGateScore`（判定分，gateScore 口径）；`lib/hub/benchmark.js` 的 `passedFloor` 改为按判定分判，且**正例也真判**——原来正例这一项写死 `false`，等于所有正例恒记「沉默」，这是之前「正例 0/30 过门、负例 0.14 就误召」两个方向同时歪的根因。`test/recall-benchmark.test.mjs` 加 1（判定分在、过门跟门槛走、抬高门槛即不过门）。
- **卷子机标**：新增 `scripts/make-bench-cases.mjs`（确定性种子，可重出）。正例从主人当年入站原话里取 8–12 字片段，要求该片段在库内出现在 1–200 个会话（有同串竞争才测得出排序），期望命中＝该片段最早的会话；负例两组（冷词专名 / 寒暄口令），逐条做库内零命中校验。卷子含真实原话，**只落归档目录不进仓**。
- 实测（现役库、本机装配）：**正例 120 条，R@1 95.0% / R@3 98.3% / R@5 100%**，未进候选 0，候选池均 1731，判定分 0.439–0.628，当前门槛 0.12 下 120/120 全过门；**负例 57 条，沉默 16 / 误召 41**，判定分中位 0.326、最高 0.464。
- 门槛扫描（判定分）：0.12→误召 41；0.30→23；0.40→8；0.42→7；**0.43→正例 120/120、误召 5**；0.44→正例掉 1、误召 3。**结论：门槛高到 0.42–0.43 才分得开，但放宽轮（`relaxFactor` 0.6）会把有效门槛拉回 0.25 左右，等于白抬**——所以标定要门槛与放宽轮一起定，这半步留给 T-170 拍板。
### 测试

- 全量 `node --test test/*.test.mjs` 仍为 379 例全绿（本次为文档 + 独立脚本，未动内核与适配层）。

## [0.5.16] — 2026-12-18

纯文档复核：把 0.5.9–0.5.15 这七版改过的东西跟说明文档对一遍，改掉对不上和缺的地方。代码零改动。

### 文档

- README 数据目录补 `backup/`（日 / 周分池保留）、`cold-rebuild.db`（重建产物，不是现役库）、`logs/daily.log`。
- README 第五节新增「**备用库运维脚本**」小节：`backup-db` / `audit-archive` / `weekly-maintenance` / `offsite-upload` / `set-offsite-pass` / `drill-restore` 六件的用途、关键参数、退出码，口令规则，两条计划任务的口径。此前这些脚本只写在 CHANGELOG 里，README 一个入口都没有。
- `docs/regression.md`：`PRAGMA user_version` 从停在三年的 `3` 改为实际 **v4**（T-108 倒排整型化早升了，文档没跟上）；「手动归档走 `her_xinhai` 的 `collect` 动作」改为实际口径（工具面拦、走 `admin.mjs collect` / 面板）；模块覆盖补 `backup-keep` 条目，并写明异地打包 / 恢复演练靠 `drill-restore.mjs` 实跑判定、不进单测。
- CHANGELOG 0.5.12 那条的默认网盘路径补注「0.5.13 起改为跨盘自动找」，免得照旧路径去放。

## [0.5.15] — 2026-12-18

备用库收尾：把「出事那天怎么救」和「最多丢几天」两件事固定下来。出厂默认开关不动。

### 新增

- **`scripts/drill-restore.mjs` 恢复演练**：拿网盘上最新那份加密 7z 当唯一来源，解包 → 摆成 `DSH_FISH_HOME` 认的形状 → `admin diag` 自检 → 内核 `search()` 真检索一次 → 删临时目录。一条命令复演「今天这份异地包能不能开、能不能查」，不碰现役库。真跑通过：145.2 MB 包 → frames 3029 / entries 9584 / `quick_check ok` / 检索命中 3 条、Top1 正文可读。
- **每日本地快照**：新增计划任务 `xinhai-daily-backup`（每日 04:30，`--label daily --keep 7`，日志 `logs/daily.log`）。此前只有周快照，周三坏库最多丢 7 天；现在最多丢 1 天。异地仍按周跑，不增加网盘压力。

### 改动

- `backup-db.mjs` 保留改为**按标签分池**（`--keep-scope label` 默认）：daily 只数 daily、weekly 只数 weekly，互不挤掉；`--keep-scope all` 可回到旧的全局计数。同一秒内连跑撞名时自动顺延 `-2`、`-3`，不再因「output file already exists」失败。
- 新增 `test/backup-keep.test.mjs` 2 例（分池保留、keep 0 不清）。全量 **379/379**。

## [0.5.14] — 2026-12-18

两个对不上的地方顺平：命令行补上采集入口，诊断补上看「检索日志还活着没」。

### 命令行

- `admin.mjs collect` 可用：`--session <短号>` 单补、`--batch-size` 调批、`--refresh` 重采；实现上直接转发 `import-all.mjs`，不重复写第二套采集。此前只有 `import-all.mjs` 一个入口，README 写着「见 import-all」，现在两边都通。
- `diag` 增一行 `查询日志：N 行；末行 <时间>`，末行距今 ≥ 2 天会标出天数。工具面每调一次 find/read 落一行，末行停住＝那条链没在跑，一眼能看出。

### 文档

- README 管理动作表：采集标注为「`admin.mjs collect`，等价 import-all」，并写清本体工具面不开放采集（代码一直是拦的，之前表述含糊）；`collectEnabled` 的影响面同步改正。

## [0.5.13] — 2026-12-18

出厂默认开关不变。本批按真机情况修异地副本的落点：同步空间不一定在 C 盘，找得到才写得进。

### 运维与脚本

- **同步目录自动找盘**：`offsite-upload.mjs` 不再写死 `%USERPROFILE%\BaiduSyncdisk`，改为「`XINHAI_OFFSITE_DIR` → 用户目录 → 各盘符根」依次探测 `BaiduSyncdisk`。本机实测同步空间落在 **`F:\BaiduSyncdisk`**，第一次落位就是在 F 盘。
- **子目录自动建**：同步根存在、只有 `xinhai` 子目录不在时自动 `mkdir`；同步根本身不存在才报错（避免往非同步目录里写）。
- **同一份快照不重复传**：清单里记 `sourceSha256`，打包前先比对——同一份源库已经传过就直接报「同内容已在远端」并跳过，省一次 29 MB 上传。清单里文件已不在的旧记录顺带清掉。
- 真机验证：文件落在 `F:\BaiduSyncdisk\xinhai\`，四步巡检整跑到**退出码 0**；同内容二次运行正确跳过。

## [0.5.12] — 2026-12-18

出厂默认开关不变。本批补上备用库的最后一块：**记忆本体出本机**。快照加密后放进网盘同步目录，由网盘客户端上传，远端留 4 份。

### 运维与脚本

- **异地副本（新）**：`scripts/offsite-upload.mjs` 取最新快照 → 用 7zr 打成 AES-256 加密包（连文件名一起加密，`-mhe=on`）→ 打后自检能读回 → 放进网盘同步目录（当时默认 `%USERPROFILE%\BaiduSyncdisk\xinhai`；0.5.13 起改为跨盘自动找）→ 追加一行 `manifest.jsonl`（时间 / 源快照 / 字节数 / sha256）→ 远端只留最近 4 份。145 MB 的库压成 29.7 MB。
  - 解包验过：解出来的库 frames 3029 / entries 9584 / `quick_check ok`，与源快照一致。
  - 口令由人保管，不参与打包逻辑：环境变量 `XINHAI_OFFSITE_PASS` 优先，其次 `<dsh-home>/state/dsh-fish-xinhai/offsite.pass`（脚本生成时用 `icacls` 收紧到当前用户）。
  - 目录不存在 / 打包失败 / 自检失败一律退出码 2，不静默放过。
- **口令生成**：`scripts/set-offsite-pass.mjs` 生成 20 位分 4 组的口令（去掉 0/O/1/I/l 易错字符）并写入 ACL 收紧的文件，屏幕上只打一次让人抄走；`--pass` 可指定自己的口令，`--show` 只看当前口令。
- **周巡检并入异地副本**：`weekly-maintenance.mjs` 从三步变四步（备份 → 对账 → 完整性 → 异地副本），新增 `--offsite-dest` / `--offsite-keep`（默认 4）/ `--no-offsite`。退出码分档：**1 = 本地备份或库有毛病，2 = 本地都好、只有异地那份没成**，0 = 全绿；没看到网盘客户端在跑时单独提示一句。

## [0.5.11] — 2026-12-18

出厂默认开关不变。本批把「备用库」从"手工体检"变成"每周自检"：备份 + 对账 + 完整性一条命令跑完，保留份数收到 2 份。

### 运维与脚本

- **周巡检（新）**：`scripts/weekly-maintenance.mjs` 一次跑三步——① `backup-db` 出快照并只留最近 2 份；② `audit-archive --no-write --json` 对账，直接列出「库末帧之后还没采」的会话与差几轮，并给补采命令；③ `PRAGMA quick_check` + 悬空引用自检。输出是给人看的，异常行带 ⚠；备份坏 / 库坏退出码 1，只有未采尾巴时退出码仍 0。本机计划任务 `xinhai-weekly-backup` 已改成调用它（周日 04:00，日志 `~/.dsh-fish/xinhai/logs/weekly.log`）。
- **备份保留 2 份**：`backup-db.mjs` 的 `--keep` 默认从 3 收到 2，超出直接从旧到新删；数据目录不再堆快照。

### 存储与采集

- **清掉过期采集留痕**：`collect_skips` 里 5 条 `default-workspace` 的 `out-of-scope` 是采集范围改前 / 改中写的旧账（现已在范围内），已删除，留痕表归 0。
- **灾备演练（首次实证）**：把备份快照复制到临时目录当库跑 `admin diag` + 只读查询——135.4 MB 快照可直接打开，frames 3018 / entries 9517 / `quick_check ok` / 索引口径齐全 / 正文与倒排都能查（最高频词 `回` 连正文 2698 条、`记忆库` 三元组 12 行）。演练副本用完即删。

## [0.5.10] — 2026-12-18

出厂默认开关不变。本批只修**采集判据**，不动打分、不动库结构：让「手工补采」和运行时自动采集用同一把尺子量，避免活跃会话采过一次就再也不补。

### 存储与采集

- **补采不再整份跳过（修复）**：`import-all` 原来把「已归档的会话 id」做成集合，命中就整份跳过，于是活跃会话第一次采完就永远停在旧版——宿主已经写到新一轮，库里还停在上次。改为与运行时同口径的**按文件大小指纹**（同会话上次提交批次的 `size` 与当前文件 `size` 比对，变了才重采）。实测活跃会话 `session-1a2b` 库内停在 00:38（UTC）、宿主已写到 07:35（UTC），补采后一次性进 1052 帧 / 55 条正文 / 28.4 万词项，坏行 0。
- **默认范围读本机配置（修复）**：`import-all` 不给 `--scope` 时原来退回 fish 根目录单目录，把 `Documents` 下 5 份工作区会话误判成「范围外」并留痕。改为读本机 `settings.json` 的 `collect.scope` 兜底，实测枚举 23 份 → 28 份、范围外 5 → 0。`--scope` 仍可显式覆盖。
- **`--session` 认短号（修复）**：原来只认全串 `session-cccc3333-…`，从对账输出直接粘 `session-1a2b` 会匹配不到、静默打印「待采 0」。现在先精确匹配、再唯一前缀匹配；前缀命中多份按没匹配处理，不猜、不误采别的会话。

### T-171 固定基准卷 + 负例卷（尺子先修）
- **先修尺子**：`search()` 增出 `topGateScore`（判定分，gateScore 口径）；`lib/hub/benchmark.js` 的 `passedFloor` 改为按判定分判，且**正例也真判**——原来正例这一项写死 `false`，等于所有正例恒记「沉默」，这是之前「正例 0/30 过门、负例 0.14 就误召」两个方向同时歪的根因。`test/recall-benchmark.test.mjs` 加 1（判定分在、过门跟门槛走、抬高门槛即不过门）。
- **卷子机标**：新增 `scripts/make-bench-cases.mjs`（确定性种子，可重出）。正例从主人当年入站原话里取 8–12 字片段，要求该片段在库内出现在 1–200 个会话（有同串竞争才测得出排序），期望命中＝该片段最早的会话；负例两组（冷词专名 / 寒暄口令），逐条做库内零命中校验。卷子含真实原话，**只落归档目录不进仓**。
- 实测（现役库、本机装配）：**正例 120 条，R@1 95.0% / R@3 98.3% / R@5 100%**，未进候选 0，候选池均 1731，判定分 0.439–0.628，当前门槛 0.12 下 120/120 全过门；**负例 57 条，沉默 16 / 误召 41**，判定分中位 0.326、最高 0.464。
- 门槛扫描（判定分）：0.12→误召 41；0.30→23；0.40→8；0.42→7；**0.43→正例 120/120、误召 5**；0.44→正例掉 1、误召 3。**结论：门槛高到 0.42–0.43 才分得开，但放宽轮（`relaxFactor` 0.6）会把有效门槛拉回 0.25 左右，等于白抬**——所以标定要门槛与放宽轮一起定，这半步留给 T-170 拍板。
### 测试

- `test/collect.test.mjs` 新增 1 例（短号前缀：唯一命中放行、命中多份不猜、查无此号返回空），全量 377/377 绿。

## [0.5.9] — 2026-12-18

出厂默认开关不变。本批是**存储层收口**：倒排条目引用改整型（schema v4，库缩 73%）、补索引口径版本戳、清备份老快照；另把 0.5.8 之后积攒的出口改动（相对日期注记、sessions 动作）与打分解耦（T-112）一并入版。全量 376 用例绿。

### 出口与动作面（T-116 备用库「翻得开」/ T-118 ③ 相对日期）

- **摘录内联相对日期（T-118 ③）**：`list` / `find` 的摘录里出现「昨天 / 前天 / 明天 / 后天 / 大后天 / 大前天 / 上周三 / 下周三 / 这周三」时，按**该条自己的日期**补一个括号落点：`昨天（=2026-12-17）`。翻旧账时才知道「明天」到底是哪天。只染色出口文本，落盘原文与打分链路一律不动；每行最多 3 处、每个说法只注第一次。
  - 拿不准就不注：假设句（`如果 / 要是 / 假如 / 万一 …`）、引号内（`「」『』“”`）的话、后面紧跟「后悔 / 后怕」的过去叙述，全部跳过；不带「上 / 下 / 这 / 本」的裸周说法（`周三`、`星期日`）分不清是本周还是下周，也不注。
  - `今天 / 今日` 故意不注：出口每行本来就带该条日期，注了纯属重复。
  - 新增 `lib/core/recall/reldate.js` 与 `test/reldate.test.mjs`（10 例），出口接线 1 例，全量 368/368。开关 `features.relativeDateNoteEnabled` 出厂关，本机已开。

- **新增 `sessions` 动作**：列「有话可翻」的会话（有正文、未墓碑、批次已提交），按最近活动排。每行给短号、起止日期、`N条/M轮`、目录末两段、最早一句，尾行给会话总数与翻法。纯目录视图不打分，条目原文仍走 `list` / `read`。只在工具面开放只读调用，不属管理动作。
- **`list` 按会话翻**：`session` 认全串也认短号前缀（`session-1a2b` 即可），不必从 `sessions` 抄全串；新增 `order: 'asc'` 从头时间正序连排，默认仍最新在前。只改排序，不碰打分链路。
- **日期不再要求带年份**：`since` / `until` 认 `2026-12-06`、`20261206` 和 `12-06`。只给月日时只比较 `substr(date,6)`，不去猜年份——老库里的往年数据也能对上；两端都是月日且起点晚于终点时按跨年处理。
- **短号在 `read` / `state` 也能用**：会话号短号前缀唯一命中才放行，命中多份直接提示消歧，不猜。
- **规模行与列表同口径**：`scopeStats` 的会话 / 日期收窄改成与出口一样的前缀 + 月日口径，避免「列表有 2416 条、尾行却写本目录无归档」。
- 新增 `test/actions-sessions.test.mjs` 6 例（会话清单、分页、短号翻会话、正序、三种日期写法、短号 + 序号读原文），全量 356/356。

### 检索打分

- **门槛与排序解耦（T-112）**：过门判定改用 `gateScore`——从融合分里扣掉回声基座常值（`fusion.recall × recallBoostBase`）、且不含覆盖率降权；排序仍用 `score`（含基线与降权）。此前 `recallBoostBase=0.5` 时零内容候选的融合分地板被顶到 `1.0×0.5/4.0=0.125`，高于 `minScore 0.12`，等于把门槛关掉；覆盖率软降权也会把低覆盖条目顺手踢出池，与「只压序」的注释相反。解耦后两者各归其位：常值只抬排序、不决定谁过门，降权只压序、不踢池。压线弱标 `[勉强对]` 同门槛口径。实测：30 条基准候选池均值 1688 → 1494（−11.5%），前 5 位次 27/30 条不变，2 条从深位（255 / 355 名）落到池外、1 条前移一位；R@1/R@3/R@5 无变化。
- **分数区分度基线（T-110，只度量未改权重）**：对 30 条基准、51,738 个候选逐分量出 p10/p50/p90、头尾差与众值占比，结论落文档：`entityN` / `phraseN` 在整池 **100% 落 0**（前 20 名内 95% / 92% 仍为 0），却占融合分母 1.4；`fusionSum = 4.0` 里 35% 永久空转，主分量 relevance 最多只能贡献 25% 带宽（实测头尾差 0.318 → 融合后 0.086）。权重、门槛、融合公式本批一处未改。

### 存储与采集

- **索引口径版本戳（T-111）**：库内 `meta` 新增 `index.*` 一组元数据——`index.version`、`index.termRule`（`cjk-stop-single+uni+bigram/v1`）、`index.trigramRule`（`cjk-3gram/v1`）、`index.termRef`（`entries.rowid/v4`）、`index.builtAt`，以及先留空的 `index.embeddingModel` / `index.embeddingDim`。零检索行为变化、不加每次查询开销。
  - 防静默漂移：版本戳首建即定，之后**不被新代码改写**；代码口径与库里不一致时只写 `index.rebuildNeeded`，要靠 `stampIndexBuilt()`（迁移 / 全量导入 / 从冷存重建后调用）才刷新版本与时间。`import-all` 导过就自动盖一次；`admin diag` 多一行「索引口径」把版本、分词口径、上次建库时间、向量状态一起列出来。
  - 新增 `test/index-meta.test.mjs` 5 例（首建补齐、重开不抖动、版本不符只打标记、重建后刷新、门面可用），全量 376/376。

- **倒排整型化（T-108，schema v4）**：`terms` / `trigrams` 的条目引用从 36 字符 UUID 文本（`entryId`）换成 `entries.rowid` 整型（列名 `entry`）。一条词项少存 34 字节，主键与两个索引跟着缩。
  - 实测（本机 3018 帧 / 9521 条 / 词项 98.96 万 / 三元组 124.98 万）：索引侧 terms 系列 196.2 MB → 56.1 MB、trigrams 系列 232.7 MB → 59.5 MB，合计 **428.9 → 115.6 MB（−73%）**；库本体 509.8 → 135.4 MB，同名快照 `VACUUM INTO` 出来 142.0 MB。
  - 迁移 `migrateTermEntryToRowid()` 在 `openDb` 内按表结构判定（看 `terms` 有没有 `entryId` 列），幂等；全程一个事务，建新表 → `JOIN entries` 回填 → 丢旧表 → 改名，失败整体回滚。指向已删条目的孤儿词项在 JOIN 时自然落不进来（等于顺手清掉）。回填 94.99 万词项耗时 24.9 s。
  - 不自动 VACUUM：迁移只把旧页标记空闲，体积要显式回收；新增 `scripts/migrate-terms-rowid.mjs`（`--db` / `--vacuum` / `--bench` / `--dry`）一次搞定迁移 + 回收 + 30 条基准。
  - 写侧：入库先取 `entries.rowid`（老行复用查到的行号，新行插完回查一次），词项 / 三元组按行号挂；实体 / 侧车 / 回声仍按 `entryId` 文本。派生清理分两路：`purgeDerived(entryId, rowId)`。
  - 出口侧：候选查询 `JOIN terms t ON t.entry = e.rowid`，三元组按行号批量载入；`gc` 的会话级删除与单条墓碑同样按行号清倒排。
  - 等价性直验（同数据 v3 / v4 两份逐项比）：词项 989,569 项、三元组 1,249,836 项、df 89,457 项**逐项一致**，30 条查询候选集合 **30/30 一致** —— 打分输入没变，排序与分数不可能变。
  - 回归：全量 **371/371**（原 368 + 迁移 3 例）。

- **WAL 回收（T-107）**：新增 `reclaimWal()`（`PRAGMA wal_checkpoint(TRUNCATE)`），采集收尾与 shutdown 各调一次；连接建立时设 `PRAGMA journal_size_limit = 33554432`。此前全仓没有任何 checkpoint / 体积上限设置，一次大采集能把 `frames.db-wal` 涨到数百 MB 且进程退出后不回落（实测 216MB，checkpoint 显示仅 3 帧待落，纯占位文件）。实机复核：216MB → 0。
- **采集跳过落账（T-113）**：新增 `collect_skips` 表与 `recordCollectSkips()`，采集与离线导入两条链路都把「范围内但被排除的会话」连原因（`out-of-scope` / `cwd-missing`）落库，出口摘要多一行「范围外跳过 N 份」，不再静默排除。
- **离线对账与重建脚本**：`scripts/audit-archive.mjs` 做会话级 / 轮次级对账（只读、带范围内外标记、`--json`）；`scripts/rebuild-from-cold.mjs` 只从 `cold/<sid>/session.v4.jsonl.zstd` 枚举重建到新库（默认 `cold-rebuild.db`，不碰现役库）；`scripts/import-all.mjs` 支持 `--scope` 指定工作区白名单。
- **对账结论落账（T-115）**：`audit-archive.mjs` 跑完把 `last_audit_at / sessions / frames / uncollected / out_of_scope / zero_frame` 写进 `meta`，出口和面板能直接看"上次什么时候对过账、差多少"。主连接仍只读，落账另开短写连接；`--no-write` 关掉落账，`--no-scan` 时不写（无轮次数据，写 0 反误导）。
- **快照备份与保留（T-114）**：`scripts/backup-db.mjs` 用 `VACUUM INTO` 出一份可直接打开的整库快照（不停库、不受 WAL 未落页影响），产出后 `quick_check` 校验，按 `--keep`（默认 2）从新到旧清理旧快照；不再靠手工列清单删。
- **写锁等待**：`openDb` 设 `PRAGMA busy_timeout = 5000`。宿主正在采集时，外部脚本（导入 / 对账 / 备份）也会连同一个库，默认 0 等待会让后到的写直接 `SQLITE_BUSY`，整轮白跑。
- **导入摘要口径**：`import-all` 的「正文条目」不再减思考空壳（`entries` 本身已排除空壳），之前会打出负数。

## [0.5.8] — 2026-12-11

出厂默认开关不变；本批收紧 tag 首句命中口径、补两个可选 tag 压序开关、基准框架支持负例与分类拆解，全量 336 用例绿。

### 检索打分

- **tag 首句命中口径收紧（T-79）**：首句碰中查询词还须在正文词面真命中才计 tag 分量；只在首句浮一层、正文倒排无该词的泛词 / 别名不再抬 tag 分。权重与出厂开关未动；离线对照复述 / 短查询两批真答案位次略升、未被压。覆盖率软降权本机装配已显式开启，源码出厂默认仍关。
- **首句泛词剔除（`tagStopwordFloorEnabled`，出厂关）**：首句碰中但 idf 低于 `tagIdfFloor` 的泛词不计 tag 位置加成，有区分度的首句命中仍保留；只压序不踢池、不进门槛，floor 待真机分布标定。
- **首句只认双字（`tagMultiCharOnlyEnabled`，出厂关）**：首句命中只认双字及以上词项，单字首句浮层不计 tag 加成，对齐召回多字才成立口径；只压序不踢池、不进门槛，待离线基线复测不误砍后再议默认档。
- **检索离线诊断内参**：`debugInternals` 可选带出候选池 id、门槛前打分全集、折叠后序与放宽门槛值，供只读分桶定位召回 / 门槛 / 排序责任；默认不输出。归因指纹补记上述两个 tag 开关。

### 基准与探针

- **负例沉默卷**：基准用例可标 `negative: true`，验收口径为召不到或最高分不过假命中线，过线记一次误召；正例、负例分开统计 Recall@K。
- **分类与位次分布**：用例带 `category`，可按类别拆召回；补前 1~5 / 5 名后 / 未命中的位次分布。
- **一批离线探针脚本入库**：分桶、分组、隔离、失分归因、负例归因、分段计时、AB 对照、分数分布与库统计等，均为只读离线工具，不改库。

## [0.5.7] — 2026-12-08

出厂默认开关不变；本批叠加检索同义 / 别名防守、检索边界、性能观测、安全隐私收口与健壮性兜底，全量 329 用例绿。

### 同义与别名防守

- **同义组同向校验（T-71）**：内置极小硬反义参照表；同义组内任一对互为反义即整组剔出扩展，不拆词保留同向词；强度差不跨档、情感评价词第一版不做同义扩展，原词各留。只作用查询侧扩展，不动入库口径。
- **别名跨组歧义不并（T-72）**：同一个叫法出现在两组及以上别名时判为一对多歧义，该词不参与别名互通、也不反查同组其他名，不硬归并到任一实体；一对多实体归并判断仍依附二期反查词典（T-16）。

### 检索边界

- **检索目录白名单（T-39）**：新增 `workspace.allowlist` 检索可见目录前缀数组，与采集 `collect.scope` 各管各的；前缀匹配（树下都算），空数组回落只看当前目录，不放宽成全库；群聊外人侧不享受本名单，仍只认当前群。旧 `allWorkspaces` 布尔兼容：`true` 放开全库，`false` 当空数组。
- **被双字覆盖单字去重（#569）**：新增 `dropCoveredSingleEnabled`（出厂关）。查询侧把被查询内双字相邻覆盖的非停用单字从召回 / 打分词项剔除，独立单字保留；只动查询侧，入库倒排不动、兼容存量。属收紧类新行为，不进内核直调兜底全开集；短文本召回分不靠单字重复计兜底，待闲时基线复测不误砍后再议默认档。

### 性能观测

- **耗时差额分段打点（T-52 插件内）**：find 在检索六段之外补 `attach` 段（后滤 / 上下文标记 / 规模统计 / 近邻回声 / 文本拼装；观测记账不计入）；工具入口边界拆 setup（开库 / 取上下文 / 受众解析）/ core（内核动作）/ post（返回后记账拼装）三段，并进 `query_log.note`（`a=…` 与 `setup=…,core=…,post=…` 毫秒）。attach 内再拆 `ap` 后滤 / `am` 上下文标记 / `ae` 回声写库 / `al` 逐条循环（含 ae）/ `as` 规模统计 / `ak` 尾段拼装，另记 `n` 出口条数，指纹串尾随子段。修正一处旧 bug：attach 计时起点原误打在 `search` 调用之前，把 search 本体包进了 a，已挪到 search 返回之后。纯观测口径，不改分数、门槛、排序与出口文本；宿主调度 / RPC 往返不在插件内，需真机读日志分段占比再定位。
- **规模统计 COUNT 口径复用（T-77）**：`scopeStats` 六条 COUNT JOIN 按口径去重复用——无目录墙时 cwd 口径复用全库，无 session / 日期收窄时本次作用域复用 cwd；无收窄场景 6 条降到 2 条、带目录墙降到 4 条。隔壁计数、日期范围口径不变；离线 stats 段由 160~240ms 降到 54~57ms。

### 安全与隐私收口（外部审计核对）

- **场景串归一（A2）**：`classifySide` 入口先去空格、转小写再判 group，`Group `/`GROUP` 这类不被误判主人侧。
- **黑名单补查 @ 列（A4）**：黑名单成员被他人 @ 的条目，外人侧一并隐藏，名字不随 @ 泄出；与白名单豁免的 @ 查法对齐。
- **面板写操作同源校验（A6）**：POST 动作 / 设置两条路由在回环 Host 之外，再校 `sec-fetch-site`（非 same-origin / none 拒）与 Origin / Referer 主机比对，挡跨站 CSRF 与 DNS rebinding；POST 要求 `application/json`。GET 只读维持原回环校验；无头直连（curl / 内部调用）放行。
- **路径脱敏补两支（A8）**：`maskPath` 正则补 UNC 共享路径（`\\server\share\…`）与 `..` 相对路径，不把机器路径甩进正文与倒排。
- **回显 JSON 行长度上限（A9）**：以 `"type":` / `"text":` 开头的 JSON 片段行，仅短行按回显壳剔；超上限的长 JSON 视为原话保留，防整段误伤。
- **注释口径对齐（A5）**：主人侧缺目录为硬拒绝，清理旧注释里「按 0.5 拒绝」的过时表述；README 口径本就一致，未改。
- **思考残留排查（A7，观察项）**：离线扫 7739 条正文，无思考本体漏进倒排；4 处命中均为正文讨论 think 标签的原话，主通道 reasoning 隔离有效，未改入库口径。

### 健壮性兜底

- **持久文件原子写（T-54）**：配置 JSON 与 cold 思考副本改走「临时件 → rename 覆盖」，rename 失败退避重试，全程保留旧件，不拿半截文件覆盖好的；仍失败抛错由下轮重试。三处定时器（静止轮询 / 面板轮询 / 归簇回填）既有防重入核对无缺。自动备份留最近 N 份依附归档层，后续再做。

## [0.5.6] — 2026-12-08

出厂默认开关不变；本批叠加收口两批改动，全量 313 用例绿。

### 检索体验

- **命中摘录窗口（T-18）**：`find` 摘录以命中的查询词 / 扩展词为中心前后截取，关键词落在正文深处时不再只从头截、看不到关键词；锚点找不到或为空才退回首截。`list` 无查询词、`read` 看全文，维持原从头截。
- **同步状态回显（T-30）**：`state` 总览挂一行采集同步状态——最近一批滞后多久、成功还是失败及原因，待同步与失败批次数；空库时分清「还没同步到，不等于库里没有」与「本目录已 committed，库里确实没有」。台账查询失败静默降级，不阻断 `state`。

### 复核与归属

- **高风险候选人工复核（T-12）**：入库不拦，两类风险先正常落库并进待审清单——外部 / 转述来源、归属歧义（入站非主人、缺号又缺昵称）。主人经 `review-queue` 逐条核对，确认后再走既有 `reassign` / `delete-entry` 修正归属、身份或去留；`review-done` 只置已复核标记，不改归属。两动作只走面板 / CLI 主人通道，本体工具面调不动。低置信实体一档本期未做（规则版实体无置信度概念），留后续。

### 档案来源占位

- **档案来源兼容门面（T-62）**：先留 `unset / local / trillion / both` 四种来源位；第一版只接本机自有档案，`unset` 回退 local；`trillion` / `both` 适配器留空未接——不双写、不读对方内部库、不自动把检索结果灌进档案。门面只做来源解析与能力探测，不接检索双源链路。

### 基准尺子

- **基准补样（T-14）**：离线基准夹具补近义 / 口语改写难例组（只跑出位次，不硬断言召回、不据此调参）；样例文件补口语难例与反向对照填写引导。真机正例仍由主人对照自己库填 `bench-cases.json`。

### 文档

- **文档对齐（T-49）**：README 受众门措辞更新为现行「场景二分类 + 身份矩阵 + 按人四档黑白名单」；身份矩阵补全七档（含 external）；通用参数表补全 `list/find/read/state` 收 cwd 过滤、`list/find` 收 session 过滤的适用动作；管理动作表补复核两动作。
- **README 分篇重排**：主说明拆为两篇——第一篇给人看（功能与效果，不带参数），第二篇给鱼看（装配 / 动作参数 / 开关 / 口径 / 脚本 / 出口对照 / 开发参考）；顶部引言写立场、宁滥不漏取向与本机调试起步配置，配目录与「第一篇 / 第一节」编号；CHANGELOG、regression、gc-diag-spec 三份维持独立不合并。

### 上一批收口（同样未发布）

- **外部 / 转述来源身份档（T-23）**：截图、转述、别处读到、回声回发、压缩摘要等单列 external 身份，不落真人名，外人侧隐藏、主人侧可见。
- **单条删除与墓碑防回灌（T-26）**：按 entryId 单条打墓碑并清派生索引；cold 副本整份保留，重采 / 离线导入不回灌已撤回条目；删前弹不可恢复提醒，只走面板 / CLI 主人通道。
- **同义组口径拆改（T-11）**：入库侧不做形态归并（过程态 / 完成态 / 经历态 / 否定态各自保留原文）；同义互通只留查询侧扩展，不改库；内置同义组剔误录异义、按词性 / 态收窄，吃饭组走语境相关档。
- **时区归一校验（T-25）**：时间戳归一 epoch ms / 秒级 / ISO 字符串，非法回 0 不落 1970；时区名非法回退上海时区。
- **摘录卫生出口贯通（T-45）**：read head 标题补清洗；媒体标签、本机路径、XML 残壳、控制字剥离，空白折叠，摘录无渠道前缀污染、无路径泄露。
- **版本号兜底小修（T-50）**：日志指纹版本号偶显 `v0.0.0`，路径解析上跳一级的根因已修，补版本断言。

## [0.5.5] — 2026-12-08

受众门两条并行收口：管理动作撤出本体工具面、改走面板 / CLI 主人通道并按通道兜底；检索侧按人分四档，黑白名单 + 白名单跨群可见。出厂默认开关不变，全量 300 用例绿。

- **动作面通道拆分（#542）**：本体 MCP 工具面只留 `list / find / state / read` 四只读检索；`orphans / reassign / gc / diag / usage-report` 与 `collect` 等写改删动作不再从工具面下发，只经回环面板动作接口（`/api/dsh-fish-xinhai/action`）或 `scripts/admin.mjs` 命令行调用。内核新增调用通道概念（tool / panel / cli / direct）：管理动作在 tool 通道一律拦，panel / cli / direct 主人通道不挂受众兜底；分发前再加一道通道兜底门，防各函数漏挂。
- **按人四档（#541）**：问话人按稳定 QQ 号分主人 / 白名单 / 普通群友 / 黑名单，昵称仅显示不参与匹配。黑名单成员的条目外人侧一律隐藏；普通群友维持仅当前群 heard；白名单熟人除当前群 heard 外，可跨群看到本人发言（条目号＝问话人号）与本条 @ 到问话人的条目；取不到问话人号保守按普通群友，不放开白名单跨群。
- **互动关系落库**：entries 新增 `mentionedUserIds`（本条 @ 到的号数组，采集时从桥历史 `atUserIds` 回挂）与 `quotedUserIds`（引用对象号，桥历史当前不落被引用者号，先留空框架待桥补字段）。旧 v3 库启动幂等补这两列，查询侧坏件回空数组不阻断召回。
- **名单配置**：新增 `audience.whitelist` / `audience.blacklist` 号数组段，出厂为空；面板可写这两条路径并回显生效值，配置模板补露键。
- **测试**：受众门补四档判定、黑名单隐藏、白名单本人发言 / 被 @ 跨群豁免、无号兜底、find 端到端跨群可见用例；桥历史补 @ 号回挂去重与空 / 坏件归一；配置补名单去空去重保序与非数组回空；面板补名单可写路径与快照键。全量 300 用例绿。

## [0.5.4] — 2026-12-08

检索体验按真机漏点收口：弱批不再冒充有结果、没结果时给最接近的叫法、本机可配别名表、同义表补动作词、出口回显本次检索口径；另补昵称反查号兜底；出厂默认开关不变，全量 290 用例绿。

- **整批弱命中判无**：一批候选实词覆盖率全都低于覆盖率线时，不摆成结果清单，回一句「这批候选最高只对上 x%，低于 y% 的线，等于没有（候选 N）」。此前十几条弱命中也长得像有结果，要自己猜覆盖率差多远；现在整批偏弱直接点明等于没有。判定在折叠全批上取最高覆盖率，不只看当前页。
- **0 命中 / 全弱近邻回声**：主人侧在无结果或整批偏弱时，回一行「最接近「叫法」N 条」。近邻从两处找：别名单同组词、实体名与查询词双向包含；只回叫法和可见条目数，不带正文、不带会话号。外人侧不扫近邻，避免泄露群外不可见昵称。
- **本机别名对照表**：新增 `custom.aliases`，同义组格式（每组至少两词，去空去重），面板可填。别名进召回词（不像同义只加权打分），群昵称、简称、记事叫法对不上时按表互通；别名扩展词同时并入实体检索口径。只叠加、不动内置表。
- **同义表补动作词**：内置同义组补「由来 / 来历 / 来源 / 出处」「取名 / 起名 / 命名 / 拆出」两组，「名字」组补「名称」；「名字由来」「拆出来」这类动作说法不再只认字面。
- **find 出口口径回显**：有命中时出口带一行检索口径——本次按哪些实词捞、走了哪些同义 / 别名 / 人称翻转扩展，让人看得出这批是按什么规则捞的、可能漏了什么；每条结果仍带 entryId，跨翻页批次可对齐前后。
- **昵称反查补号（路线 B 第二层兜底）**：新开关 `nicknameIdAttachEnabled`（出厂关）。桥历史里昵称唯一对应一个号时，给落库时没挂上号、但剥出了昵称的 inbound 条目反查补号；一个昵称对应多个号（歧义）或查表无记录留空不猜；主人（owner）条目不靠昵称反查，已有号不覆盖。对照表按归一昵称（去首尾与内部空白、小写）归集，建表与查表同一口径；读不到目录 / 坏行 / 无号 / 无昵称一律跳过返回空表，不阻断采集。在线采集与离线重采两条链路同构接入；面板归采集组，配置模板补露该键。
- **存量昵称补号回填脚本**：`scripts/backfill-nickname-ids.mjs`，不进宿主工具面、不挂自动钩子；默认干跑只出报告（可唯一补号 / 多号歧义列候选号 / 查表无记录），`--apply` 在事务内幂等更新 `userId` 为空的条目，只改 `userId` 列，不动身份档、正文、倒排与实体。反查号属敏感字段，不进导出报文、不进检索出口标注。
- **测试**：新增 `test/nickname-id.test.mjs`（对照表唯一号归集 / 多号进同一集合 / 无号无昵称坏行跳过 / 目录缺失空表；解析三态与昵称归一；resolver owner 不反查、歧义返 null；落库命中补号、歧义与无记录留空、已有号不覆盖；离线编排开关开透传 resolver、开关关不传）。全量 290 用例绿。

## [0.5.3] — 2026-12-07

多轮上下文回放副本按轮切块剥壳，夹在壳里的对方原话能取回来；出厂默认开关不变，全量 274 用例绿。

- **多轮缝合坨切块提取**：一条入站消息里拼了好几轮（上一轮回复 + 本轮桥接模板 + 本轮回复 + 下一轮模板）时，先按场景抬头把整坨切成一轮一块，每块单独走原来的信封剥壳：留说话人与对方原话，剔抬头、括号说明、结尾指令、群号提醒、用量 / 时间戳与回显行；一块里"已完成"之后是模型本轮回复，不收。剥出的多句真话合并成一条入库，说话人取首块切出的昵称。只有识别成 ≥2 轮信封的回放副本才切块；普通单轮长文仍走原单信封剥壳，不误拆。
- **对象化丢失兜底**：消息在投递层被字符串化成 `[object Object]`、原话没进来时，剥出即判空，不落空壳条目；该占位不再进正文与倒排。
- **存量刷新**：本机库按新规则离线重刷一遍；被采集工作区白名单排除的会话用冷存原始副本单独重灌；原话对象化丢失的旧壳行清派生后打墓碑，检索不再召回。剩余少量单轮信封里夹回显残句、真人整段对话贴入的条目属老路剥壳边界，留后续再收。
- **测试**：`test/writer.test.mjs` 补三条真机形态夹具——多轮坨两句真话合并、模型回复与壳行丢弃；对象化轮次整块判空不留占位；群聊轮带说话人、私聊轮无说话人两轮真话都保留。全量 274 用例绿。

## [0.5.2] — 2026-12-07

检索链路六段分段计时 + 可选回挂桥本地历史发送者号；出厂默认开关不变，全量 271 用例绿。

- **检索链路六段分段计时**：一次查询拆成 query（解析 / 扩展）、recall（候选召回）、stats（库统计）、features（实体 / 回声映射）、score（打分）、rank（门槛 / 排序 / 折叠）六段计时，随结果回传 `timings`；动作面透传并并进 `query_log.note` 指纹（`q=…,r=…,s=…,f=…,sc=…,k=…` 毫秒，非有限值落 0），便于事后分清慢在召回还是打分；空候选查询也带齐六段。纯观测口径，不改分数、门槛与排序。
- **可选回挂桥历史发送者号（路线 B）**：新开关 `bridgeIdAttachEnabled`（出厂关）。采集解析之后、落库之前，按会话场次（群 / 私分池）+ ±30s 时间窗 + 归一原话（去 @ / 标点 / 空白，小写，只留字母数字中文）对齐桥本地历史 jsonl，把发送者号回挂到 inbound 条目；完全相等优先，其次互相包含，同分取时间更近；已有号不覆盖，对不上留空。历史目录缺失、读失败、坏行一律返回空池跳过，不抛错、不阻断采集，不构成硬依赖。离线存量导入与在线采集两条链路同构接入；桥历史目录可经 `bridgeHistoryDir` 覆盖，缺省按桥插件约定位置找。面板归采集组，配置模板补露该键。
- **测试**：新增 `test/bridge-history.test.mjs`（分池 / 坏行 / 无号跳过 / 目录缺失空池；时间窗命中与超窗不命中；群私分池不错配 / 已有号不覆盖 / 非 inbound 不动；@标点归一包含兜底；离线编排开关开回挂 / 开关关不读历史）；`test/recall.test.mjs` 补六段非负毫秒、空候选带齐段；`test/smoke.test.mjs` 补分段计时指纹出串 / 落空串 / 非有限落 0。全量 271 用例绿。

## [0.5.1] — 2026-12-07

0.4.4 / 0.5.0 代码审查 19 条分批修复（P0 受众门根因起六批收口），另含三元组入库预计算等性能小项与真机桥形态回放夹具；阈值与权重出厂起步值不变，全量 264 用例绿。

- **场景判定接权威场次映射**：新增 `lib/fish/ingest/channels.js` 读 fish 落盘的 `channels.json`，建 `sessionId → scene` 映射（兼容 `{version,list}` 与顶层数组两种结构，`sessionId ?? id`、`scene` 归一，`qq-group-` / `qq-private-` key 前缀兜底；缺文件 / 坏 JSON / 字段不全静默回空表）。判定优先级：映射 ＞ 事件自带 `source.scene` ＞ 标题关键词兜底（默认「群聊」）＞ 旧桥前缀 / channel / agentPreset 约定 ＞ `private`。离线解析末尾按定稿场景回填 inbound 身份（群=heard，私=owner）。
- **采集范围边界**：`collect.scope` 为 cwd 前缀白名单数组；枚举后逐份解首帧取 `session.cwd`，前缀树下保留、其他 workspace 排除，首帧读不到 cwd 保守排除。白名单为空时默认只采 `fishRoot` 目录树下会话；离线导入脚本同口径贯通。
- **运行时上下文修正**：受众上下文改从 `exec.agent.session.header` 取会话 id / cwd / agentPreset / 标题，不再读 DSH 契约里不存在的 `exec.source`；有执行上下文但解析不出会话 id 时保守按外人侧收紧（无 sessionId 全隐藏），不默认主人侧放行；直调 / 测试无上下文仍按主人侧兼容放行。
- **scene 进检索 WHERE 墙**：外人侧 `list` / `find` / `read` 在 SQL 层下推 `f.scene = 'group'`，私聊旧稿对群不可见（条目可见性仍由身份矩阵后滤）；`read` 相邻轮条目一并过身份可见性。
- **修复 gc 大小阈值交集语义（P2-12）**：`planGc` 在 `maxBytesMb>0` 参与时，日期过滤后的候选总量未超阈值则候选置空、释放 0 字节；仅当超阈值才从最旧往上剪到线以下。此前未超阈值也把整份日期集当清理候选，与规格「两条件取交集、超阈值才按大小清」不符。纯日期档（不设大小阈值）行为不变。
- **entryId 缺 seq 兜底（P1-7）**：`parseSession` 对缺 / 非整数 `seq` 的事件派生稳定后缀（事件行号 + 正文短哈希），`seq` 列落负向占位，避免 entryId 落成 `session:undefined` 撞主键、多条 NULL 互相归并；有正常序号的条目仍沿用原序号键。
- **正文列存剥壳原话（P1-5）**：入库 `entries.text` 列改存桥接剥壳后的 body（此前剥壳结果只进 `textNorm`，`text` 列仍是带抬头 / 说话人前缀 / 结尾指令的原始信封，read 出口带出壳）；read 与 list/find 摘录同源一致。原始信封由 cold zstd 副本整份留存，库内不另设 rawText 列；存量旧条目需 refresh 重采后更新。
- **已采会话增量比对重采（P1-6）**：`ingest_batches` 批次回写文件字节 size；手动采集与静止兜底扫描按 `sessionId → size` 指纹比对，未采或文件变大才重采，指纹一致跳过；写入层 seq 级归并幂等，重采不重复入库。`planBatch` 兼容旧 Set 与新 Map 两种已归档口径。
- **find 受众 / 目录过滤下推（P2-8）**：外人侧身份白名单（仅 `heard`）与当前群会话约束、未归类（cwd 空）排除下推到召回 SQL，先过滤再分页；`total` 只数可见折叠条目，与当前页口径一致，`offset` 续跑不跳条、不虚高全集计数。动作面保留身份矩阵后滤作双保险。
- **证据标注独立开关（P2-9）**：`[勉强对]` 弱证据标与 `对上 x%` 覆盖率来路句从 `markersEnabled` 拆出，改挂新开关 `evidenceTagEnabled`（出厂关）；行内小标记（思 / ↑ / ↓）与 read 时效注仍随 `markersEnabled`，命中结论 verdict 行不挂任何标注开关。面板展示组与配置模板同步补露该键。
- **list 空态区分库空 / 被拦（P2-10）**：范围内有条目但当前身份 / 目录全不可见时，出口走「这一圈没有对你可见的记忆」中性口径，不附报总数的规模行、不泄露存在性；只有范围内真无条目才回「目录为空」。
- **read / state 主人侧放行未归类条目（P2-11）**：主人侧显式传会话（session + 序号回退）时放开工作区等值墙，cwd 空的未归类条目可回读 / 查状态；外人侧仍受 cwd / scene 墙与身份矩阵拦住，未归类条目对群等同于不存在。
- **补 terms / entities 的 entryId 索引（P3-14）**：`schema.js` 幂等补 `idx_terms_entry ON terms(entryId)`、`idx_entities_entry ON entities(entryId)`；旧库开库经 `initSchema` 自动补索引，未升 schema 版本。重采 / refresh 清派生按 entryId 走索引，不再回表全扫。
- **批次计数区分新增 / 更新（P3-16）**：写入层插入前先按 entryId 查存在与否，真 INSERT 计入 `entries`、冲突 `ON CONFLICT DO UPDATE` 计入新返回字段 `updated`；此前用 `changes` 累加把更新也算成新增。批次返回回传 `size`（源会话文件字节，增量指纹口径，非库内写入字节）；`index.js` / `import-all.js` 汇总同步累加 `updated`。
- **pruneCold 路径越界校验（P2-13）**：删除前对 sessionId 归一化，拒绝绝对路径与含 `..` 的越界段，归一后路径必须仍在 coldDir 前缀内；不合规输入进 `rejected` 清单，不删目录外内容。动作面出口附「拒绝越界路径」提示。
- **倒排规模预期（P3-15，观察项）**：README 写明 CJK 实词单字 + 相邻双字滑窗全量入倒排的规模预期（词项行随条目近似线性增长）；万条级库先按实测跑检索性能基线，不在候选池 / 门槛 / 切词口径上提前收紧。后续评估方向（单字旁路、低频截断）挂钩性能基线任务，库量上来实测有压力再动。
- **trigram 打分纯优化（性能项）**：查询侧三元组集合提到 `prepareQuery` 级缓存一次，打分循环复用，不再每条候选重算查询三元组；融合权重 `trigram=0` 时跳过该分量的正文三元组现算。行为不变，只省重复运算；正文三元组仍按候选现算，预存 / 延后精排留待基线复测后再议。
- **三元组入库预计算（性能项）**：正文字符三元组从「每次查询现翻正文现算」挪到「入库时按 `textNorm` 算好存 `trigrams` 表」，查询批量读现成集合，不再每条候选现翻正文。集合与现算同源同口径，分数 / 门槛 / 排序不变，不筛候选、不误伤。新采集自动带；存量老条目由 `backfillTrigrams` 随开库延迟回填幂等补算，预存缺失时打分侧回退按正文现算兜底。重采覆盖 / 冲突更新时旧三元组随 terms / entities / sidecar 一起清重算。另起 `trigrams` 表（`term, entryId`，照 terms 结构），不复用 terms；代价是每条多存一份字符三元组，行量随正文长度增长。先收池到前几十条再精排的方案仍暂缓，留待万条基线复测后再议。
- **查询日志归因指纹（性能项）**：成功查询的 `query_log.note` 记一行插件版本 + 本次参与打分的分量开关（phrase / entity / identity / recall / coverageDemote，1/0）；失败仍记错误信息。便于事后分清变慢是「库长了」还是「加了打分分量」，不检索正文、不带身份信息。
- **场景识别约定文档补齐（P3-18）**：README 补「场景识别约定」小节，展开 channels.json 权威映射口径（两种结构 / `sessionId ?? id` / `qq-group:`·`qq-private:` key 前缀兜底 / 缺文件坏件非对象条目静默回空表）、`source.scene`、标题关键词兜底、旧桥前缀与 preset 约定、兜底 private，以及身份随定稿场景回填；出口字符对照注明两类标注分层闸——行内小标记挂 `markersEnabled`，弱证据 `[勉强对]` 与覆盖率来路句挂独立 `evidenceTagEnabled`，两者解耦，verdict 结论行不挂标注闸。
- **真机桥形态回放夹具（P3-19）**：新增 `test/bridge-replay.test.mjs`，用匿名化事件骨架（`session-<hex>` + `standard` + 信封文本，不写真人名 / 群号 / 路径）回放现行桥形态，落库后断言 scene / identity 定稿并经真实受众门验可见性：映射判群 heard 可见、model 隐藏；标题兜底判群；兜底私形态 owner 外人侧不可见；正文壳「群聊」字样不参与场景判定。
- **测试**：新增 `test/scene-identity.test.mjs`（映射优先 / 标题兜底 / 无信号私形态 / source.scene / 身份回填 / 优先级 / 映射两种结构与坏件兜底）、`test/collect-scope.test.mjs`（前缀内保留 / 外排除 / 读不到 cwd 排除 / 等值与目录边界 / 无白名单全枚举）；`test/audience-gate.test.mjs` 补同目录私聊帧对群外人不可见的 scene 墙用例；`test/config.test.mjs` 补 `collect.scope` 解析（默认空 / 去空去重 / 非数组回空）；`test/gc.test.mjs` 补大小未超阈值候选为空、交集档未超线不清理、交集超阈值只在日期集内剪旧的三条 planGc 用例；`test/ingest.test.mjs` 补缺 seq 条目 entryId 非 undefined 且唯一、有序号沿用原键；`test/writer.test.mjs` 补缺 seq 同文落库不撞主键、入库 text 列为剥壳原话；`test/actions.test.mjs` 补 read 出口只见剥壳原话；`test/collect.test.mjs` 补 Map 指纹一致跳过 / 变化重采；`test/auto.test.mjs` 补已采但文件变大的静止会话重采；`test/audience-gate.test.mjs` 补 P2-8 外人侧 find 分页 total 只数可见 heard、offset 续跑不跳条，P2-10 有条目但全被拦住时走中性文案且不报总数，P2-11 主人侧显式会话回读未归类条目、外人侧仍拦；`test/actions.test.mjs` 补 P2-9 证据标注随 `evidenceTagEnabled` 闸、与 `markersEnabled` 解耦，verdict 结论行不挂标注开关；`test/writer.test.mjs` 补 P3-16 重采更新不计新增、updated 计数与 size 回传，P3-14 两索引存在；`test/gc.test.mjs` 补 P2-13 越界 sessionId（`..` / 绝对路径）进 rejected、目录外诱饵文件不被删；`test/recall.test.mjs` 补 trigram 查询级缓存与逐字现算一致、`fusion.trigram=0` 时分量回 0、预存缺失回退现算且分量与读预存一致；`test/writer.test.mjs` 补三元组入库预存集合与现算一致、重采覆盖旧三元组随派生清理不残留、存量回填幂等二次不重复；`test/smoke.test.mjs` 补日志指纹带版本号且打分分量按开关出 1/0；`test/bridge-replay.test.mjs` 补真机桥形态落库后受众门回放四条（映射判群 heard 露 model 藏 / 标题兜底判群 / 兜底私形态外人侧不可见 / 正文壳字样不参与场景判定）。全量 264 用例绿。

## [0.5.0] — 2026-12-07

- **本地配置面板（路线 B：自带回环 web 服务）**：后端挂两条本机回环路由——`GET /api/dsh-fish-xinhai/state` 只读整份快照、`POST /api/dsh-fish-xinhai/settings` 写一个白名单路径（`value=null` 删除覆盖、回落部署默认）。前端设置卡分两层：日常档（20 个功能开关 + 预算 / 摘录 / 衰减 / 日常阈值 + 本机词表）与进阶档折叠区（融合 / 身份 / BM25 / 压线带权重，挂警示「不知道自己在调什么就别动」）。只读快照给条目 / 帧 / 会话 / 实体 / 冷存计数、路径存在性、已注册工具与降级原因，不带原文 / 昵称 / userId / 会话 id。面板覆盖层落 `$DSH_HOME/state/dsh-fish-xinhai/settings.json`，稀疏叠加在 `cordis.patch.yml` 部署配置之上；写入后重算生效配置、刷新预算、先卸后重挂工具与自动钩子。焊死项（受众门身份矩阵、cwd 精确等值墙、写库门判定、脱敏口径、出厂默认全关）不进白名单，面板写不进来。宿主无 `webServer` 服务时静默降级、不挂路由。`package.json` 经 `./client` 导出前端 bundle、`dsh.client` 声明 web 客户端（立即加载，locale 注入）。
- **整段子串命中分量**：新开关 `phraseBoostEnabled`（出厂关）。查询抽 ≥3 字连续 CJK 段（拉丁 / 数字整词已由 BM25 整词覆盖，不重复收），正文整段包含才记命中；段不含标点，`textNorm` 保留标点换行，includes 不会跨句 / 跨标点假连续。只抬排序，不单独开召回、不进硬门槛；按查询段数归一 0–1，融合权重 `fusion.phrase` 起步 0.6（待标定）。泛段下限 `relevance.phraseIdfFloor`（起步 0 = 不压，待标定）：段内双字最大 idf 低于该值视为到处都有的泛段，不给加成。返回 `phraseRaw` / `phraseN`。与 trigram 口径分开：trigram 是无序字符三元组集合，phrase 是连续字面整段，不重复计分。
- **日常档旋钮转可配**：list / find 条数（`budget.resultLimit` 默认 20、`resultLimitMax` 硬顶 50）、行摘录字数（`listClip` 60 / `findClip` 120 / `refClip` 120）、read 翻轮边界（`aroundMin` -1 / `aroundMax` 2）、首轮空候选放宽系数（`relevance.relaxFactor` 0.6）由硬编码改走配置，缺项 / 非法回退内核默认并带范围钳制。进阶档（融合 / 身份权重、BM25 k1/b、phraseIdfFloor、coverageDemoteLambda）仍走 `relevance` 覆盖链，不懂别动。
- **本机追加词表**：`custom.stopSingle`（追加停用单字，只收单字）、`custom.synonyms`（追加同义组 `[基准, ...扩展]`，至少两词）只叠加、不动内置停用表 / 同义组；查询侧过滤与扩展、入库切词两侧共用。追加停用字只影响之后新采集，存量需 refresh 重采。离线脚本仍走独立 on/off 档，不经 yml 词表。
- **修复**：`relevance.phraseIdfFloor` 此前内核已支持但 `find` 动作面未传入，一直回退内核默认；现补传。
- **配置模板补露**：`cordis.patch.yml` 注释补此前漏列的 `weakBand / marginGap / coverageTagFloor / coverageDemoteLambda / phraseIdfFloor / fusion.phrase` 及新增日常档键。
- **测试**：新增 `test/config.test.mjs`（日常档键回退 / 钳制 / 上限抬升 / 翻轮纠正 / xinhai 包裹层）、`test/custom-vocab.test.mjs`（追加停用字不进频次与实词、追加同义组扩展、解析去空去重 / 单元素组过滤 / 缺省空表）；面板侧 `test/panel.test.mjs`（白名单放行 / 焊死项拒收、两层深拼、回环主机校验、覆盖层删键回落、只读快照计数与脱敏、前后端可写路径交叉对齐）、`test/client.test.mjs`（IIFE 注册、factory 产物、端点路径、zh/en 字典键一致）。全量 226 用例绿。

## [0.4.4] — 2026-12-07

命中强度出口分级（P3）+ 出口句式压缩：`find` 按轻重分两层——主判断给结论句与弱证据标，背景数进括号；不默认铺裸分。全量 192 用例绿。

### 出口标注
- **命中分布结论**：开头一行——首条覆盖率低于下限先判 `没对上大半`（分差再大也不夸突出）；其余按 `只有一条够上，无旁证`（单条，非不可靠、是没旁证）、`首条突出`（首末分差拉开）、`多条接近，词偏泛`（首尾挤在一起）分档。榜首 / 末位锚点分仍只走 `detail:true`。
- **弱证据两档分开**：放宽门槛才召回到的条目沿用尾行集合级「已放宽」（词不在库，换词）；过了严格门槛但贴线的条目逐条挂 `[勉强对]`（库里有但偏，收手）。两档区间不重叠。
- **位次与候选数进括号**：多条命中把位次并进条目括号 `(entryId · #k)`，不顶正文、不另起括号；尾行三数分开——`命中 M；候选 K`，未列全时才补 `显出 N`：M=过门槛折叠后命中总数，K=门槛前倒排沾边候选数；M>N 时附「余 X（offset 下一偏移）」（下一偏移 = 本次 offset + 已显出条数），避免把前几条当成全部。齐平不显显出数，零命中只留候选数。
- **余条翻页偏移**：`offset` 参数描述补 list/find 翻页口径（续跑取已取条数，collect 续跑同用）。
- **规模行压缩**：有归档 `（N 条[，壳 M][ · 日期范围]）`；隔壁行 `；隔壁 K 条（正文 a / 壳 b），不参与检索`；空库两档 `（本目录无归档…）` / `（库内无归档）`。命中 / 候选两个标签保留不省，避免两数混淆。
- **条目覆盖率来路句**：覆盖率（命中原查询双字词 ÷ 查询双字词数，单字滑窗不进覆盖率、仍参与打分）低于 `coverageTagFloor`（起步 0.3）的条目挂 `对上 x%[，靠扩展词对上]`，读数取整百分比；原词零命中、命中来自同义词扩展才补「靠扩展词对上」。只标注不过滤，达标 / 纯单字查询不挂；覆盖率不进条目括号。结论与覆盖率联动：首条也低覆盖时前置「没对上大半」。高频泛词压制另立停用表 / IDF，不走覆盖率。
- **覆盖率软降权**：新开关 `coverageDemoteEnabled`（出厂关）。开时融合分乘 `1−λ·(1−cover)`，低覆盖条目排序下沉；`cover=1` 不打折，纯单字查询不打折。只压排序，不踢候选池、不进门槛；λ 走 `relevance.coverageDemoteLambda`（起步 0.3，待标定）。换说法的真答案 cover 也可能偏低，系数留轻，真机再调。
- **召回率基准框架（Recall@K）**：`lib/core/recall/benchmark.js` 纯函数跑一批「查询 + 期望条目」用例，返回逐条位次与命中率；`scripts/recall-benchmark.mjs` 独立命令行只读真机库、不写库、不依赖宿主。正例改走外部 cases 文件（`--cases` 指定，缺省 `scripts/bench-cases.json`；样例与填写约束见 `scripts/bench-cases.example.json`），框架侧 `normalizeCases` 兼容裸数组 / `{cases:[]}` 并滤掉缺查询或缺匹配键的非法条。聚合出 Recall@1/@3/@5 与位次分布；`--report` 出脱敏 JSON 报文，剥查询句 / 备注 / 正文片段 / 会话 id，只留序号位次与统计，头部附 privacy 说明。默认本机明细含查询句供回看。夹具自检 `test/recall-benchmark.test.mjs`。阈值 / 降权 / 泛词表标定前先有尺子。
- **脱敏标定样本（动作记账 + 报文）**：新开关 `usageLogEnabled`（出厂关）开时，本地 `find` / `read` 只落骨架数字（词数、去重词长、命中 / 候选数、前 3 分数与覆盖率、点开位次、耗时），同一次换词序列按 10 分钟时间窗归组轮次；新增主人侧动作 `usage-report` 只读聚合出 JSON 报文，不联网、不写文件。`visitorId` 为首启随机 UUID，不用昵称 / userId / 路径哈希；报文不带原句、正文、entryId、sessionId、cwd、昵称；原句只留本机 `query_log`。双字词项默认不附出，`usageExportEnabled`（出厂关）开才随报文带。动作是弱标签（点开 ≈ 相关，没点开 ≠ 不相关），严格正例仍靠离线基准集。详见 README「使用数据与隐私」一节。
- **阈值起步待标定**：压线带 `minScore × weakBand`（起步 1.2）、首末分差拉开阈值 `marginGap`（起步 0.25）、覆盖率来路下限 `coverageTagFloor`（起步 0.3）、软降权强度 `coverageDemoteLambda`（起步 0.3），样本攒够再回调。

### T-171 固定基准卷 + 负例卷（尺子先修）
- **先修尺子**：`search()` 增出 `topGateScore`（判定分，gateScore 口径）；`lib/hub/benchmark.js` 的 `passedFloor` 改为按判定分判，且**正例也真判**——原来正例这一项写死 `false`，等于所有正例恒记「沉默」，这是之前「正例 0/30 过门、负例 0.14 就误召」两个方向同时歪的根因。`test/recall-benchmark.test.mjs` 加 1（判定分在、过门跟门槛走、抬高门槛即不过门）。
- **卷子机标**：新增 `scripts/make-bench-cases.mjs`（确定性种子，可重出）。正例从主人当年入站原话里取 8–12 字片段，要求该片段在库内出现在 1–200 个会话（有同串竞争才测得出排序），期望命中＝该片段最早的会话；负例两组（冷词专名 / 寒暄口令），逐条做库内零命中校验。卷子含真实原话，**只落归档目录不进仓**。
- 实测（现役库、本机装配）：**正例 120 条，R@1 95.0% / R@3 98.3% / R@5 100%**，未进候选 0，候选池均 1731，判定分 0.439–0.628，当前门槛 0.12 下 120/120 全过门；**负例 57 条，沉默 16 / 误召 41**，判定分中位 0.326、最高 0.464。
- 门槛扫描（判定分）：0.12→误召 41；0.30→23；0.40→8；0.42→7；**0.43→正例 120/120、误召 5**；0.44→正例掉 1、误召 3。**结论：门槛高到 0.42–0.43 才分得开，但放宽轮（`relaxFactor` 0.6）会把有效门槛拉回 0.25 左右，等于白抬**——所以标定要门槛与放宽轮一起定，这半步留给 T-170 拍板。
### 测试
- 新增用例：三档结论判定（无旁证 / 突出 / 接近）、首条低覆盖前置「没对上大半」、压线弱标区间（窄带内标、高出不带、放宽轮行内不重复）、出口分级（位次进括号、三数分开、单条无旁证、零命中带 0、余条翻页提示）、覆盖率来路句（达标不挂 / 低覆盖百分比 / 零命中靠扩展标扩展 / 边界比例 / 无查询词）、覆盖率软降权（低覆盖开后下沉、高覆盖降幅更小、候选不踢池）、基准框架夹具自检（正例全进前 3，Recall@3=1）；新增 usage 单测：匿名 id 稳定、骨架不含原句 / 正文 / entryId、同窗轨迹 round 递增、read 回挂位次、报文剥离原句 / 会话 / 路径、词项默认不带、主人侧出报文外人侧被拦；基准新增用例：cases 归一兼容两种包裹并滤非法条、多档 Recall 与位次分布、报文剥查询句 / 备注 / 正例键。断言同步压缩后句式，余条用例补下一偏移断言。全量 205 用例绿。

## [0.4.3] — 2026-12-07

出口修正：model 旧回复时效注同段去重。全量 189 用例绿。

### 出口标注
- **时效注同段去重**：`read` 同一段（一轮）内多条 `model` 条目，时效注只挂第一条 `model` 行尾，后续 `model` 行不再重复拼同一句注，避免同屏多条同句注占正文池；仍走 `markersEnabled` 闸，owner / heard / auto / plugin 不挂，判断细分仍留侧车。预算截断未写出的行不占位，下一条 `model` 仍可挂。

### T-171 固定基准卷 + 负例卷（尺子先修）
- **先修尺子**：`search()` 增出 `topGateScore`（判定分，gateScore 口径）；`lib/hub/benchmark.js` 的 `passedFloor` 改为按判定分判，且**正例也真判**——原来正例这一项写死 `false`，等于所有正例恒记「沉默」，这是之前「正例 0/30 过门、负例 0.14 就误召」两个方向同时歪的根因。`test/recall-benchmark.test.mjs` 加 1（判定分在、过门跟门槛走、抬高门槛即不过门）。
- **卷子机标**：新增 `scripts/make-bench-cases.mjs`（确定性种子，可重出）。正例从主人当年入站原话里取 8–12 字片段，要求该片段在库内出现在 1–200 个会话（有同串竞争才测得出排序），期望命中＝该片段最早的会话；负例两组（冷词专名 / 寒暄口令），逐条做库内零命中校验。卷子含真实原话，**只落归档目录不进仓**。
- 实测（现役库、本机装配）：**正例 120 条，R@1 95.0% / R@3 98.3% / R@5 100%**，未进候选 0，候选池均 1731，判定分 0.439–0.628，当前门槛 0.12 下 120/120 全过门；**负例 57 条，沉默 16 / 误召 41**，判定分中位 0.326、最高 0.464。
- 门槛扫描（判定分）：0.12→误召 41；0.30→23；0.40→8；0.42→7；**0.43→正例 120/120、误召 5**；0.44→正例掉 1、误召 3。**结论：门槛高到 0.42–0.43 才分得开，但放宽轮（`relaxFactor` 0.6）会把有效门槛拉回 0.25 左右，等于白抬**——所以标定要门槛与放宽轮一起定，这半步留给 T-170 拍板。
### 测试
- 新增用例：同轮两条 `model`，只第一条挂注、第二条不挂，整段注仅出现 1 次。全量 189 用例绿（基线 188 + 1）。

## [0.4.2] — 2026-12-07

离线存量一次性导入入口（方案 A）：命令行直调，不进宿主工具面、不挂自动钩子。全量 188 用例绿。

### 离线导入编排
- 新增 `lib/fish/ingest/import-all.js`：跨批循环把待补存量一次性灌完；枚举本体 zstd → 冷存隔离副本 → 离线解析 → 落库，复用手动归档同一套链路与幂等去重；不绕批次写隔离、不自动删旧条目。
- 新增 `scripts/import-all.mjs`：命令行入口。选项 `--fish-root / --dsh-home / --data-dir / --batch-size / --session / --refresh / --features on|off`；默认只补缺采会话，`--refresh` 强制重扫已归档；`--features` 缺省 `off`（与出厂默认一致），`on` 才按全开管线入库。单份失败不中断整轮，错误列输出末尾；枚举 / 开库失败退出码 1。
- 编排依赖（枚举 / 拷贝 / 解析 / 思考冷存 / 落库）全部可注入，便于单测用假依赖覆盖；不引入新运行时依赖。

### T-171 固定基准卷 + 负例卷（尺子先修）
- **先修尺子**：`search()` 增出 `topGateScore`（判定分，gateScore 口径）；`lib/hub/benchmark.js` 的 `passedFloor` 改为按判定分判，且**正例也真判**——原来正例这一项写死 `false`，等于所有正例恒记「沉默」，这是之前「正例 0/30 过门、负例 0.14 就误召」两个方向同时歪的根因。`test/recall-benchmark.test.mjs` 加 1（判定分在、过门跟门槛走、抬高门槛即不过门）。
- **卷子机标**：新增 `scripts/make-bench-cases.mjs`（确定性种子，可重出）。正例从主人当年入站原话里取 8–12 字片段，要求该片段在库内出现在 1–200 个会话（有同串竞争才测得出排序），期望命中＝该片段最早的会话；负例两组（冷词专名 / 寒暄口令），逐条做库内零命中校验。卷子含真实原话，**只落归档目录不进仓**。
- 实测（现役库、本机装配）：**正例 120 条，R@1 95.0% / R@3 98.3% / R@5 100%**，未进候选 0，候选池均 1731，判定分 0.439–0.628，当前门槛 0.12 下 120/120 全过门；**负例 57 条，沉默 16 / 误召 41**，判定分中位 0.326、最高 0.464。
- 门槛扫描（判定分）：0.12→误召 41；0.30→23；0.40→8；0.42→7；**0.43→正例 120/120、误召 5**；0.44→正例掉 1、误召 3。**结论：门槛高到 0.42–0.43 才分得开，但放宽轮（`relaxFactor` 0.6）会把有效门槛拉回 0.25 左右，等于白抬**——所以标定要门槛与放宽轮一起定，这半步留给 T-170 拍板。
### 测试
- 新增 `test/import-all.test.mjs` 6 例：跳过已归档、跨批循环分批、单份失败不中断、refresh 重扫、单会话过滤、思考冷存开关闸。全量 188 用例绿（基线 182 + 6）。

## [0.4.1] — 2026-12-07

出口隔离 / 时效标注：思考原文展开挂过程隔离提示；model 旧回复 read 行尾挂时效注。全量 182 用例绿。

### 出口标注（对照 FRSH 作者记忆系统材料分诊 F1）
- **思考原文隔离标注**：`read` 带 `thinking:true` 回捞思考原文时，标题行下独立一行挂「（当时的思考过程，不等于最终判断。）」；只在展开原文时挂，字数提示行 / 冷存不可用回退行不挂；标注与原文同走 thinking 独立额度，不混正文池。
- **model 旧回复时效注**：`read` 展开行中，身份为 `model` 的条目行尾挂「（当时的回复，不代表仍成立；结论以当前为准。）」；只提示当时 / 不代表仍成立 / 以当前为准，不断定已改口或被推翻；owner / heard / auto / plugin 不挂；随 `markersEnabled` 开关，混 read 正文池。list / find 目录行、state 元信息行不挂。
- 判断状态细分（仍成立 / 已改口 / 被取代）仍留侧车 verdict 占位，待近重复 / 聚类比对能力到位后再接；本轮只做笼统时效提示，不替本体判状态。

### T-171 固定基准卷 + 负例卷（尺子先修）
- **先修尺子**：`search()` 增出 `topGateScore`（判定分，gateScore 口径）；`lib/hub/benchmark.js` 的 `passedFloor` 改为按判定分判，且**正例也真判**——原来正例这一项写死 `false`，等于所有正例恒记「沉默」，这是之前「正例 0/30 过门、负例 0.14 就误召」两个方向同时歪的根因。`test/recall-benchmark.test.mjs` 加 1（判定分在、过门跟门槛走、抬高门槛即不过门）。
- **卷子机标**：新增 `scripts/make-bench-cases.mjs`（确定性种子，可重出）。正例从主人当年入站原话里取 8–12 字片段，要求该片段在库内出现在 1–200 个会话（有同串竞争才测得出排序），期望命中＝该片段最早的会话；负例两组（冷词专名 / 寒暄口令），逐条做库内零命中校验。卷子含真实原话，**只落归档目录不进仓**。
- 实测（现役库、本机装配）：**正例 120 条，R@1 95.0% / R@3 98.3% / R@5 100%**，未进候选 0，候选池均 1731，判定分 0.439–0.628，当前门槛 0.12 下 120/120 全过门；**负例 57 条，沉默 16 / 误召 41**，判定分中位 0.326、最高 0.464。
- 门槛扫描（判定分）：0.12→误召 41；0.30→23；0.40→8；0.42→7；**0.43→正例 120/120、误召 5**；0.44→正例掉 1、误召 3。**结论：门槛高到 0.42–0.43 才分得开，但放宽轮（`relaxFactor` 0.6）会把有效门槛拉回 0.25 左右，等于白抬**——所以标定要门槛与放宽轮一起定，这半步留给 T-170 拍板。
### 测试
- thinking-read 原有用例补隔离标注断言：开关关 / 不带参 / 冷存缺失不挂；展开原文与独立额度截断用例挂。
- 新增 read 时效注用例：`markersEnabled` 开仅 model 行挂注、owner 行不挂；开关关不挂。全量 182 用例绿。

## [0.4.0] — 2026-12-07

发布到公开仓库 main 分支；**永久不上 npm**，仅限本地源码自取，见下「发布口径」。全量 181 用例绿。

### GC 清理（N8，主人侧 `gc` 动作）
- `her_xinhai` 新增 `gc` 动作：扫描 `cold/<sessionId>/` 冷存副本，按 `session` / `olderThan`（保留天数）/ `maxBytesMb`（总量阈值，从最旧往上删）选候选。
- 默认 **dry-run**：`confirm` 非 true 不删任何文件 / 库行，只出候选与释放预估，并提醒旧条目仍在库内可被检索。
- `withEntries` 默认 `false`：连带删库内对应旧条目（entries → terms / entities / sidecar / recalls → frames → ingest_batches）必须显式带 `withEntries:true`，出口标明不可恢复；`vacuum:true` 删完按需收缩。
- 自动清理档 `autoCollect.gc`：`autoGcEnabled` 默认关；`gcMaxBytesMb` / `gcOlderDays` 阈值 0 = 不按该维度清。采集收尾顺带跑一档，**只清冷存副本，绝不自动删库条目**；结果写 info / warn 日志，不进会话出口。

### 诊断口（N4 + N5，主人侧 `diag` 动作，只读）
- 出口分四块：路径（fishRoot / dshHome / root / db / cold / logs 存在与否）、库规模（frames.db 大小、frames 数、entries 数、cold 份数与总大小）、`features` 各键 true/false 逐行、降级原因（库打开失败 / schema 版本不符 / Node 版本不足）。
- 不暴露 userId 等隐私字段；外人侧同管理动作一并拦住。

### 库统计缓存（X4，meta 表）
- 新增 `meta` 表（key/value）缓存库统计 `entry_count`（N）与 `avg_chars`（avgLen）；检索 `libraryStats` 优先读缓存，缺表 / 缺键 / 非有限正数回退全表聚合（原聚合函数保留作兜底）。
- 批次标 committed 后回写 meta（重算 N / avgLen 覆盖写），回写失败不阻断 committed；`gc` 连带删条目后同样刷新 meta。idf 的 df 仍按查询词查 terms，不经缓存。

### 归簇回填延迟化（N3）
- 开库 / 句柄重开路径不再同步跑 `recluster` 全量回填（库大后挡首查）；改装载后延迟异步触发，不挡第一次查询，失败仍不阻断检索。
- 回填定时器随插件 dispose 一起清除，不留游离定时器 / Promise；延迟可由 `reclusterDelayMs`（毫秒，配置链合并，clamp 100–60000，默认 1500）覆盖。

### 撤回墓碑识别位（X6-1，预留口）
- parser 预留识别口：消息带 `deleted/recalled/withdrawn/removed/revoked` 为真，或事件 type 命中撤回 / 删除类，条目写 `tombstone=1`；墓碑条目不进 terms / entities 倒排，list / find / read 按既有 `tombstone=0` 自过滤。
- 当前 v4 流水不带这些字段、宿主不推撤回源，识别分支空转、不改现有行为；不新增实时撤回事件订阅。库内已撤回内容仍可能被检索到，彻底清理走 `gc` 手动连带删条目。

### replace 旧稿残留清理（X6-3）
- 识别 `surfaceOp={op:'replace',startSeq,endSeq}`，按闭端点展开被替换 seq 集合随帧带出；writer 同 `(sessionId, seq)` 先清旧派生（terms / entities / sidecar）再写新稿，entryId 不同的残留旧行删除，不再因 hash 变化另插新行留旧词项。
- 区间内在库旧条目清派生并打墓碑；区间内找不到旧条目的 seq 跳过、不补幽灵行、不波及其他会话；append 路径不变。

### 思考原文调取出口（N15，D 档独立开关 `thinkingReadEnabled`，默认关）
- 两道开关独立：副本沿用已有 `thinkingColdEnabled`；新增调取口 `thinkingReadEnabled`，只控制能否把思考原文取回出口，关时 read / state 仍只给字数元信息。
- 默认出口不摊开：read / state 默认只回字数行；调取开关开且条目带思考时，字数行挂中性回捞提示（不带引导语）；`read` 带 `thinking:true` 才按本条 entryId 从该会话 `reasoning.jsonl` 筛回这一条，不整份塞回；不带参不读 cold 文件。`state` 不摊开原文，展开只走 read。
- 独立额度截断：取回文本走 thinking 独立分账（`chargeThinking` / `budget.thinking`），不混 read 正文池；超额度截断并附「思考原文已按独立额度截断」提示；单条上限沿用既有起步值，不新拍硬数字。
- 隔离与容错：先过 cwd 墙与 entryVisible 受众门，外人侧取不到思考（不可见等同不存在）；无副本 / 文件缺失 / jsonl 找不到该条回退中性提示，不报错、不抛栈；只读 cold，不回写本体。读取口落中立内核 `lib/core/recall/thinking-cold.js`（按 entryId 精确优先，回退 sessionId+seq，不存行号），fish 层 `thinking.js` 转发复用。
- 存量老库条目缺 `thinkingRef` 自然落空回退，不补幽灵行。

### 文档补全（N6 / N9 / N11 / N12 / N14 / N15）
- N6：README 顶部 quick start（装完三步能用），「默认全关」放第一行；维持出厂全关，不做 recall 默认开 / collect 默认关，不改任何现有默认开关值。
- N9：隐私提示——墓碑采集未接，库内可能含已撤回内容、仍会被检索到。
- N11：cwd 经 `normalizeCwd` 归一后为**精确等值**匹配（`f.cwd = ?`，非 LIKE 包含）；目录白名单数组列为可选增强，本轮不实现。
- N12：与原话检索插件分工——逐字核对用原话检索；模糊回忆 / 跨会话 / 省 token 用心海。
- N14：`refresh=true` 强制重扫已归档会话；thinking cold 开时每次采集重写该会话 reasoning；墓碑未接，重采不复活已撤回条目。
- N15：思考原文调取出口落地——与冷存副本开关独立，新增 `thinkingReadEnabled`（D 展示出口组，默认关）；`read` 带 `thinking:true` 才按本条 entryId 从该会话 reasoning.jsonl 回捞这一条，走 thinking 独立额度截断；`state` 不摊开原文；缺副本 / 找不到条目中性回退不抛栈。

### 发布口径（N10）
- **源码备份仓库**：不上 npm、不打公开 release；仓库只作源码备份与回退基线（2027-01-01 起公开）。
- 装配 / 升级只写本地 clone、junction、手动覆盖路径；不主动对外铺渠道。

### 可配置化
- 检索打分参数纳入 `config.relevance` 覆盖链，可在 patch.yml 逐项调整；缺项 / 非法值回退出厂默认：
  - BM25：`bm25.k1`（词频饱和，起步 1.5）、`bm25.b`（长度归一，起步 0.75）；
  - 融合分量权重：`fusion.trigram` / `tag` / `recall` / `entity` / `phrase`；
  - 身份类型权重：`identity.owner` / `heard` / `model` / `auto` / `plugin` / `unknown`。
- 装配模板 `cordis.patch.yml` 补上述参数的注释示例。

### 健壮性 / 边界补漏
- 开库设 `busy_timeout=3000`：采集写库与查询读库撞 `SQLITE_BUSY` 时等待重试，不再直接崩断。
- `read` / `state` 直查补上工作区目录墙：传错 cwd 时隔壁归档条目读不到，不串库；同目录或未指定目录（离线降级）仍可正常读取。

### 打分修正
- 各融合分量先归一到 0–1 再加权：BM25 走饱和值，首句命中、实体命中封顶归一；返回新增 `tagN` / `entityN` / `phraseN` 归一分量。
- 门槛过滤与排序统一到同一套归一融合分 `score`，不再用 relevance 单分量卡门槛；靠实体 / 首句抬分的条目不会在 BM25 门槛被误刷掉。
- 同义词权重提到饱和曲线之外：`weight × 词项分`，0.6 同义权重不再被饱和函数非线性变形。

### 工具面裁剪
- 检索工具描述瘦身到一句话（四动作 + 只读边界），标记 / 痕迹行 / 耗时行等开关细则不再随描述拼接；细则见 README 功能开关表。
- 模型参数表撤掉 `cwd` / `allWorkspaces`：工作区目录由执行侧自动取；直调 / 脚本仍可传这两个参数覆盖。跨区入口收紧随受众门检索门另落。
- **Y1**：撤下独立写库工具 `her_xinhai_collect`；手动归档并入 `her_xinhai` 的 `collect` 主人侧动作（与 `orphans` / `reassign` 同类），外人侧由写库门拦截。`collectEnabled` 现在只闸自动采集钩子；工具面不再出现第二个写库工具。
- **Y10-a**：`her_xinhai` 说明与参数注释再压短，细则不随工具描述堆叠。

### 上下文成本守护
- **Y10-b**：新增 `test/context-cost.test.mjs` 体积秤——度量工具 schema（名 / 说明 / 参数表）字符数与 list / find / read / state 样例返回字符数，各设起步上限，加功能撑超即测试失败，防止工具面与返回悄悄膨胀。

### 输出层收紧
- `read` 的 `around` 方向化：`1` 只带上一轮、`-1` 只带下一轮、`2` 前后两轮都带、`0` 只出本条；单条摘录 260 → 160 字；每轮先给 2 条，超出标「本轮还有 N 条」，留 entry 二次展开。
- `find` 默认不挂相关度 / BM25 分数行；新增 `detail:true` 才附带调试分数。
- 规模行按有无命中压缩：有命中只留「库内 N 条 · 日期范围」，隔壁正文 / 思考空壳计数挪到零命中或 `state` 总览展开。
- 行内标记收窄：`markersEnabled` 开启时只挂「思 / ↑ / ↓」；同轮条数、同簇条数不再拼进行内（同簇折叠行为保留）。
- 预算截断出口提示：`list` / `find` / `read` / `state` 按预算截断时，末尾附一行「已按预算截断：缩小 limit / 换更具体的词，或分两次调用」。
- 零命中换词引导：检索无结果时回一行「无相关记忆，换说法或换词。」，不自动拼近义词。

### 出口文案收口与检索链路优化
- 回退 / 异常出口统一精简：`read` / `state` 不存在合并为「这条不在心海里（或已撤回）。」；群聊拦截去掉「（外人侧）」括号；内部词（committed 帧 / cold 目录 / 本次预算）换成白话；库不可用统一「心海暂不可用，回退本体回忆。」；不可恢复、默认值、预览未删、连带删条目等硬信息保留。
- 出口标识精简：删掉重复的「（entry 用本条 id）」；翻轮回指引压成「如需上下文，再调 read 带 around。」；思考块提示压成「思考块：N 字；带 thinking:true 回捞原文。」；分轮 / 思考标题装饰线改方括号【本轮】/【上一轮】/【下一轮】/【思考原文】；余条行去掉「用 entry 指过去」；工具痕迹行成功态不写「成功」、仅出错标（出错）；`find` 尾行去候选数、「已放宽门槛」压「已放宽」；`state` 标签统一中文；`list` 未知场景不再挂 `·` 占位。
- 检索链路：放宽召回复用同一批分数，不重复打分；回声权重改一条 `GROUP BY` 批量取回，去掉逐条 COUNT 的 N+1；同簇折叠抽 `core/recall/cluster.js` 共用（search / actions 两处去重）；`read` 相邻轮三帧条目合并一条 `IN` 查询。
- 测试断言同步，全量仍 181 用例绿。

### 受众门（独立开关 `audienceGateEnabled`，默认关）
- 判定底座（中立内核 `lib/core/recall/audience.js`，不绑宿主）：场景二分类（群聊＝外人侧，私聊 / 频道 / 判不出 / 缺字段兜底主人侧）；身份六档可见矩阵——主人侧全可见，外人侧仅当前群 `heard` 可见，其余身份隐藏；跨工作区外人侧直拒；目录缺失按侧别回具体原因，不退化成全库。
- 检索门：`list` / `find` / `read` / `state` 过门拒由；候选 JS 层按条目受众过滤，未归类（cwd 空）日常隐藏；外人侧读到 model / owner 条目等同于不存在，不泄露存在性。
- 写库门 + 补归属口：群聊（外人侧）调采集被拒；自动钩子后台回调不传上下文，按主人侧放行。管理动作 `orphans`（列未归类会话）/ `reassign`（按 session 批量归入指定目录）并入现有 `her_xinhai`，主人侧可用、外人侧拦截。

### 文档
- README 补「工具动作一览」：`her_xinhai` 七动作（list / find / state / read / orphans / reassign / collect）用途、入参、出口概要，附通用参数表。
- README 补「出口字符对照」：场景符、身份六档、行内标记、分数前缀、read 块符号、规模 / 计数行、提示附加行、管理动作出口逐个列清。
- 分层结构段补全 `core/` 与 `fish/` 下各源文件职责；更正 markers 收窄后的旧标记口径（行内不再挂轮数 / 同簇条数）。

### T-171 固定基准卷 + 负例卷（尺子先修）
- **先修尺子**：`search()` 增出 `topGateScore`（判定分，gateScore 口径）；`lib/hub/benchmark.js` 的 `passedFloor` 改为按判定分判，且**正例也真判**——原来正例这一项写死 `false`，等于所有正例恒记「沉默」，这是之前「正例 0/30 过门、负例 0.14 就误召」两个方向同时歪的根因。`test/recall-benchmark.test.mjs` 加 1（判定分在、过门跟门槛走、抬高门槛即不过门）。
- **卷子机标**：新增 `scripts/make-bench-cases.mjs`（确定性种子，可重出）。正例从主人当年入站原话里取 8–12 字片段，要求该片段在库内出现在 1–200 个会话（有同串竞争才测得出排序），期望命中＝该片段最早的会话；负例两组（冷词专名 / 寒暄口令），逐条做库内零命中校验。卷子含真实原话，**只落归档目录不进仓**。
- 实测（现役库、本机装配）：**正例 120 条，R@1 95.0% / R@3 98.3% / R@5 100%**，未进候选 0，候选池均 1731，判定分 0.439–0.628，当前门槛 0.12 下 120/120 全过门；**负例 57 条，沉默 16 / 误召 41**，判定分中位 0.326、最高 0.464。
- 门槛扫描（判定分）：0.12→误召 41；0.30→23；0.40→8；0.42→7；**0.43→正例 120/120、误召 5**；0.44→正例掉 1、误召 3。**结论：门槛高到 0.42–0.43 才分得开，但放宽轮（`relaxFactor` 0.6）会把有效门槛拉回 0.25 左右，等于白抬**——所以标定要门槛与放宽轮一起定，这半步留给 T-170 拍板。
### 测试
- 新增：跨工作区目录 `read` / `state` 落空用例；分量归一 0–1 区间断言；`around` 方向化（上 / 下 / 前后）、`detail` 分数开关、同帧超条数剩余标注、规模行挪 `state` 总览用例。
- 新增：markers 行内收窄断言；零命中换词引导、极小预算截断提示用例；受众门二分类 / 身份矩阵 / 条目可见性 / 门控拒由底座用例；外人侧 list 过滤、跨区 / 缺目录拒绝、read 隐藏、未归类隐藏与 orphans / reassign 全流程、管理动作外人侧拦截、collect 群聊拦截用例。
- 新增：collect 并入 her_xinhai 后独立写库工具不注册断言；上下文成本体积秤（schema 与四动作返回字符上限）用例。
- 新增：gc 清理单测——dry-run 不删、真删冷存保留库条目、olderThan / maxBytesMb 候选选择、withEntries 级联删条目与关联 terms / entities / sidecar / recalls / frames / batches、无候选、vacuum 可选、diag 字段齐全与不泄 userId；audience-gate 补 gc / diag 外人侧拦截；context-cost 纳入 gc / diag 出口字符上限。
- 新增：meta 缓存 4 例（committed 回写口径、命中不跑聚合、非数 / 缺表失效回退）；recluster 延迟触发 2 例（同步不回填、dispose 清定时器）；撤回墓碑 3 例（字段命中写碑滤出、四类字段识别、无标记不变）；replace 清理 3 例（跨区间打墓碑清派生、同 seq 改稿归并无残留、缺 seq 跳过不补幽灵行）。
- 新增：thinking-read 8 例（调取开关关带参不回原文；开关开 + `thinking:true` 回捞本条；不带参只给字数提示；冷存缺失 / 找不到条目中性回退不抛栈；外人侧受众门拦取不到；thinking 独立额度截断且不占正文池；jsonl 按 entryId 定位不带出同会话另一条；state 开关开 / 关提示差异且不摊原文）。
- 测试入口改目录级自动发现（`node --test`），新增测试文件无需再登记 `package.json` script。
- 全量 181 用例绿。

## [0.3.6] — 基线（initial commit）

首版归档与检索补充层，细节见 `docs/regression.md`。

- **采集**：离线副本隔离；手动入口 `her_xinhai_collect`；两路自动钩子（压缩落定单补 / 静止轮询兜底）分源开关，默认全关。
- **存储**：SQLite 帧库；批次写隔离（pending → committed）、注入 / 思考 / 工具凭据隔离；身份六档、场景标记、工作区 cwd 隔离、会话粒度过滤；入库幂等去重。
- **检索**：BM25 + CJK 切词、同义扩展、人称消权、实体命中加权、复现回声软抬权、同簇折叠；两步动作面 `her_xinhai`（list / find / read / state），预算截断与滑动窗口记账。
- **开关**：入口 / 入库管线 / 召回打分 / 展示出口拆成独立 features 布尔，出厂默认全关。
- **已知缺口**：群 / 私受众门细分、近重复聚类、侧车 verdict 判断、长条目指针化、思考原文调取动作面、撤回墓碑写库、冷热淘汰策略等，详见 `docs/regression.md`。

