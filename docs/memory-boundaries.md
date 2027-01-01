# 心海的存储边界与核验口径

本文说明当前实现存了什么、能承诺到哪一层。接口、状态与访问规则见 [contract.md](contract.md)，配置、命令和测试见 [README](../README.md) 文档导览及 [setup.md](setup.md)、[cli.md](cli.md)、[development.md](development.md)，重复出口折叠见 [duplicate-actions.md](duplicate-actions.md)。宿主/上游自己的流水与备份不在心海能力内。

## 1. 四层与原文承诺

| 层 | 位置 | 当前承诺 |
| --- | --- | --- |
| 宿主源流水 | DSH 自己 | 心海不接管、不修改、不删除宿主源文件。 |
| 规范化底账 | `<数据根>/frames.db` | `entries.text` 是清洗后的正文，`textNorm` 再供检索；不等于逐字原话，可能去壳、截断或省略工具、系统、思考块，图片只留占位。 |
| 工作冷存 | `<数据根>/cold/` | 正在使用的整份压缩副本，以及从解析结果重写的 `reasoning.jsonl`；会被覆盖，也是认真清除时按整会话删的对象。日常 `read/state` 永不回捞思考原文，只有审计/恢复 reader 可读。 |
| 不可变原始留档 | `<数据根>/raw-archive/`，元数据 `index.jsonl` | 正式 `collectOne / collectRun` 在写库前自动调用 `captureRawSource`，把整份源文件按字节读取，以 SHA-256 内容寻址保存到 `blobs/aa/<sha>.zst`；同字节共享，同会话重复采集幂等。离线 `importAll` 同样留档，离线 CLI 可补做 canonical capture。 |

- 每条原始留档只记 `sha256 / bytes / capturedAt / sessionId / sourceName / cleanVersion / wholeFile:true`；没有字节偏移或行号。`cleanVersion` 由采集调用方写入，默认 `RAW_CLEAN_RULE_VERSION`，是规则版本标签，不是“已证明同源”的证明；清洗规则变了必须手动递增。核对清洗差异只能用导出的版本与 `seq` 对照，不伪造位置。
- 原始留档默认保留 365 天（`0` 表示不到期；按 `capturedAt` 对整份版本计）。`prune` 默认预览，`confirm` 才删到期版本；同字节仍被任一未到期版本引用时不删共享 blob，只写入 `prune-session` 失效该会话版本，全部引用都到期才删一次并记 `prune`。失效靠追加事件，不改旧事件。
- 原始留档可能含凭证、工具输出、思考或他人隐私。只有户枢或显式离线治理脚本能写；备份用独立 32 字节密钥做 AES-256-GCM（每 blob 随机 IV，AAD=sha256，解密校验标签与明文哈希），密钥不在库或账本。外部备份目录与密钥由主人按操作记录保管，不静默搜索全盘。

## 2. 底账、索引与旁侧记录

- `index.db` 里的词项、三元组、实体、块笔记是派生索引，可从 committed 条目重建；它坏了可以隔离重建，不等于原文丢失。原始留档失败、或留档与冷存副本哈希不一致时，该份不入库。
- **查询日志** `logging.queryLogEnabled` 默认 `false`：默认调用照常检索/回看，但不插新 `query_log`、也不写 `decision`。显式开启后 `logging.queryLogRetentionDays` 默认 30（1–3650）；首次写入持久记 `meta['logging.queryLogStartedAt']` 作截止，之后不后移。每次写新日志前只自动清 `at >= 激活时刻 && at < now - 保留期` 的新策略行；激活前的旧行永不自动清，只能手动预览确认清。`scripts/query-log-maintenance.mjs preview|prune --scope expired|all [--confirm]` 只动 `query_log`。长期不写新日志时没有自动清理；关闭或清空日志不删历史正文。
- `query_log` 列：`id/at/query/action/hitCount/latencyMs/note/sessionId/side/topIds/decision`。开启后 query 可存最长 2000 字的原句，topIds 最多 10 个命中 ID，sessionId 最长 80；decision 只存成功 find 的码、数值和计数。它和旧备份仍可能含敏感内容。
- `usage_samples` 是另一条样本：`features.usageLogEnabled` 默认关，显式开启也只主人侧 `find/read` 写；`usageExportEnabled` 只控制写样本时 `terms` 是否落双字词项，不是导出时的开关。`scope_key=侧别|会话标识` 隔离上轮、round、采纳与点开回挂，旧 NULL 行不混入；样本可关联会话且可能含词项，不是匿名数据，已无自动保留期，彻底清除按整表。
- `recalls / usage_samples / query_log.topIds` 一律是只读诊断旁证，永不参与 `gateScore`、门槛、放宽、排序、折叠或重要度。`recallBoostEnabled` 只控制是否写 `recalls`，`usageLogEnabled` 只控制是否写 `usage_samples`；二者默认关，即使显式开也只主人侧写，历史记录保留但只准诊断。`recallBoostBase` 等为兼容常量，不产生加分。

## 3. 自动折叠与确认折叠

- `list/find` 自动折叠只对同源、可确认的 `owner+owner` 或 `model+model`；行尾 `同文共N条` 只计本次可见参与数。`heard`、未知来源不自动折，不改原库，不按昵称猜人。`quote/read/state` 不折。
- 阶段 C 只能由主人本机显式 `preview → confirm → revoke`；只折 `list/find` 的当前可见项，钉住精确旧条目集并逐次核验指纹、存活与会话数；不纳新同文，不删原文，不改评分，分页与计数对齐，撤回后下次查询恢复。账本只存精确 entryId、口径、本地库路径与事件，不存正文或哈希；entryId 自身可能带会话前缀。

## 4. 撤回、默认墓碑与彻底清除

| 操作 | 实际作用范围 |
| --- | --- |
| 普通 `delete-entry`（默认预览，`confirm:true`） | **停止使用、保留痕迹**：`tombstone=1`，读出口过滤，清 sidecar/recalls/索引派生，重采不复活。不是彻底删除：底账行与帧元数据、`query_log、usage_samples`、冷存/思考、手写本、重复账、旧备份仍可能保留。 |
| `scripts/erase-entry.mjs preview --entry-id …` | 只读预览，不改字节、不写清除账；说明会清整会话冷存/思考、整表 query_log 与 usage_samples、原始档整份会话版本失效等影响。 |
| `… confirm --entry-id … --confirm` | CLI 必须同时显式带 `--confirm`，缺省退出 1 且不改数据。先取清除账互斥锁，把 `erasing` 记到数据根外的 `xinhai-erasure/erasure-actions.json`，再清目标条目正文、指纹、主题、标签、思考与工具引用、簇哈希等，以及关联的 sidecar/recalls、索引 terms/trigrams/entities/block_notes、目标帧的派生元数据；`query_log` 与 `usage_samples` 因无可靠逐条归属而**整表清**；删该会话 `cold` 整目录；原始档目标会话的版本失效，同哈希仍被其他会话引用则保留共享 blob；重复治理账中涉及该条的规则/待确认移除，只删确实涉及目标的旧账本备份，其他与无法确认的备份保留。成功才记 `erased`；同一 `erasing` 可再带 `--confirm` 加锁续清；有层失败留 `erasing` 并拒恢复。 |
| 清除后的旧备份、恢复与演练 | 旧备份不就地改写；独立清除账是恢复守卫：正式恢复与演练先读它，存在 `erasing/erased` 即拒（“存在彻底清除记录，拒绝用旧备份恢复以免复活；仅可离线审计”），账本损坏同样拒。`scripts/drill-restore.mjs` 在任何解包写盘前调用 `restoreBlockReason`；没有另一个通用实弹恢复脚本。旧备份自然轮转；不经该入口、直接手工覆盖旧库或直接写库不在防护内。 |
| 边界 | 不删宿主源文件、截图或上游自己的备份；不扫手写本/花园；不宣称对任意外部拷贝或已解密备份可擦除；无确认不执行，不自动触发。 |

### 已知限制

- **撤回残留接受项（自用边界）**：当前 v4 流水不带撤回信号，宿主不推撤回事件；心海不接 QQ 桥侧撤回信号，也不额外维护「频道 + 群号 + QQ 消息 id → 条目」映射。因此已撤回的消息只要先被心海采到，仍可能留在库内并被检索到；删除只能走手动 `delete-entry` / 显式 `gc` 的既有路径。这是自用口径下明确接受的限制，不做跨仓链路以避免外部依赖。
- 对原始档台账与外部加密备份只处理本机可定位的数据；外部目录与密钥由主人按操作记录处理。
- 清目标条目的整个会话 `cold` 目录（含同会话其他条目的思考原文），但不会删同会话其他规范化正文条目；预览会说明这层影响。
- 清除账锁只协调本机遵循同一锁的脚本，没有跨机事务；失败保持 `erasing` 并拦住恢复是刻意保守，不假装已完成。清到一半时数据可能不全，不应把该状态当成可用底账。

## 5. 主人侧提醒注入

`features.recallHintEnabled` 默认 `false`，且为非枚举隐藏开关，只在显式设 true 时启用。仅已确认的主人私聊、真实用户第一条进入轮最多注入一条固定短提示：「（提示：想回看旧记录可调用 xh_suliu；不会自动查询。）」；不贴原话/候选/分数/数量，不自动检索、不写心海库。群聊、访客、子代理、转交或无法确认身份一律不注入；关闭即摘钩子。提示文字可能被宿主记进自己的会话记录，因此不称无痕。

### 重明统一投递：日期时间、天气、节日节气、日记断档与花园未读

`features.chongmingEnabled` 默认 `false`，独立于回看提示、观隙与花园工具；显式开启才挂唯一 `agent/pre-step`，同轮固定顺序为 日期时间 → 天气 → 节日节气 → 观隙日记断档 → 花园未读，各自开关与资格独立，原句不改。日期行只在 `payload.step === 1`、`decision.kind === 'enter'`、已确认的主人私聊顶层、claimed 最后一条是真实用户消息且无访客消息时才可能投；时间由系统时钟按 `paths.timeZone` 算。天气与节日节气**只随当天日期行获准当次投递**出现：日期时间行未获准、状态写失败或被拦时二者也不投；天气还需 `chongming.weather.enabled` 不为 `false` 且 `chongming.weather.city` 非空、缓存可用；节日节气由 2025–2040 本地静态表计算，清明当天只报节日，同日合并为 `节日：…；节气：…`，表外留空。日记提醒由观隙供数：要求 `seam.enabled` 与 `adapt.ownerPrivate`、房间归属、新会话闸、日记 / 账本落笔日达到 `thresholdDays`；`seam.gapReminderEnabled` 默认 `true`，仅显式布尔 `false` 时只关这一源。固定原句是「（提醒：日记几天没写了。写不写都行，写点感受、情绪、想法就好，别写成账本。）」，每天至多一次、同一断档最多两次。花园未读由花园供数：需 `garden.path` 非空、`garden.unreadReminderEnabled` 不为 `false`、真实用户轮、花园门放行（主人私聊或授权群例外，含授权群）；原句「花园有 N 条新的。」，不摘内容、不设未读、不改 `xh_garden read` 的 state；花园标记只在确认投递前写，写不进就撤回花园句，不影响其它来源。

投递闸状态在独立的 `<数据根>/chongming-state.json`（v2）：`dateLine` 记各房间 / 无房桶上次日期时间行日期，`diaryGap` 记每房间 `gapKey / lastReportDate / reportCount`；不含正文、会话号或查询。`seam-state.json` 只留落笔事实；花园提醒标记在 `garden\state\<room>.remind`（主人私聊）或 `.remind.group-<sessionId>`（授权群），也只在花园目录内。日期行严格：状态写成功后才注入，坏档、写失败或时钟倒退不投不覆盖，天气与节日节气随之不投；日记提醒宽容：状态写失败仍投一次且不覆盖坏档。坏 `chongming-state.json` 时不投日期 / 天气 / 节日 / 日记，但花园未读走自己的标记和门，仍可独立投。被拒调用不留状态，写失败也不阻塞本轮。重明不改记忆正文、`query_log` 或 `seam-state.json` 的落笔事实；关掉总闸即无钩子、各来源都不投，但 `xh_seam` 的 `brief / gaps / books` 与 `xh_garden` 照常；提示可能留在宿主会话记录里。

### 天气缓存与外部请求

天气默认开，但 `chongming.weather.city` 默认空：城市为空、天气关闭或重明总闸关闭时不联网、不建定时器、不写缓存、天气整段留空。填了城市才在后台运行刷新：启动 / 配置重载时立即一次，随后每 30 分钟一次，单次超时 20 秒；**pre-step 从不联网**，只读 `chongming-weather.json`。请求只发往 Open-Meteo 的两个域名：位置查询发送城市名，天气查询只发送经纬度与目标时区，来源名固定 `Open-Meteo`。缓存 `chongming-weather.json` 只存 `{version, cityHash, fetchedAt, weather}`（城市 SHA-256 指纹与数值天气），不存城市原文；提醒文本、投递上下文、日志不含城市、URL 或坐标，失败日志只记类别。缓存三档：取用 ≤60 分钟且同日为新鲜值；>60 分钟且 ≤24 小时为旧值并带取用时间 `（HH:mm 取）`，跨日带 `（MM-DD HH:mm 取）`；>24 小时、时间在将来、城市指纹不符、未知天气码、坏缓存或取不到则留空。天气失败、坏缓存或过期只影响天气这一句，不拖累日期、节日、日记、花园或工具。城市只放在本机 `settings.json`，不外泄到其它文件；若在 settings 里写城市，位置查询必然会把城市名发给 Open-Meteo，这是该功能的必要外部请求。

## 6. 清除闸门与写入可靠性

- 清除账中有 `erasing/erased` 的会话自动停采；账本坏或读不了时 fail-closed。`collectRun / importAll / reconcileOnStartup / rebuild-from-cold` 在写原始档、cold、thinking 或帧库前按会话检查，命中跳过并零写，以后新发言也不复活。显式 `erasureRoot` 可用且不依赖 cwd。
- 正式采集逐份续取当前未归档的前 N 份，不接旧 offset；`onlySession` 不绕失败冷却；写库前失败也留可重试冷却，failed 批次按会话有界（5）；单会话目录读取失败记 `read-failed`，不静默丢弃。
- 只有 SQLite 明确损坏/非库且主库自身也不健康时才隔离 `index.db`；BUSY/LOCKED 不隔离健康库。`rebuildIndex` 只收 committed 正文，在同一写事务里写水位。对账补录先留档并比真实 sha；复制失败不覆盖旧 cold，不留假档。桥历史/昵称只作线索，不自动写 `userId/mentionedUserIds`。
- 原始档或清除账锁只回收确认已退出的持锁进程，不抢活进程；`prune` 先追加失效意图再删 blob，中断时下次对账收孤儿。

## 7. 访问与提醒边界

访问与身份的现行规则统一见 [contract.md](contract.md) §6 和 [setup.md](setup.md)「场景识别与受众门口径」；这里只记容易误认的链路：

- `xh_suliu` 实际工具路径和 `audienceOfSession` 共用私聊证据判据。私聊 world 不因“无身份”默认主人；只有显式 owner、可信白名单号，或 committed、未墓碑的库内入站证据满足 owner 唯一、或 owner + 仅带群信封的 heard，才认主。群世界始终 guest；组/私聊边界不能靠关闭受众总门绕过。
- 观隙 `brief` 只读手写本与落笔事实，不再读花园条数、不附花园句、不写提醒书签；花园未读改由重明在真实用户轮主动投递，并在确认投递前由花园写自己的提醒标记。断档供数在读会话/账本或写 state 前先确认 adapter 的主私聊判定，并要求 `seam.enabled` 与 `seam.gapReminderEnabled`；不满足不写 `seam-state.json`。提醒钩子由重明统一挂，每日次数与同断档上限存于 `chongming-state.json`。花园授权例外只经花园自己的门，不等于其他出口或整个受众门放宽。
- 面板写路由仅本机回环且同源；`admin.mjs` 等管理动作默认 dry-run，`--confirm` 才真做。环境条件跳过（未装 `lib/seam`、缺 7zr/7z、文件系统不支持 junction/hardlink）只说明该环境未覆盖，不算通过。

## 8. 开关速查

- 查询日志：默认关；开启后保留 30 天，下一次成功写日志前清策略期到期行。全部手动清理仍走预览+确认。
- 原始留档：正式采集自动写，默认 365 天；`scripts/raw-archive.mjs capture|list|verify|prune|backup` 供补录、只读核对、预览后清理、独立备份。到期清理不自动跑。
- 彻底清除：`scripts/erase-entry.mjs preview|confirm|status`；无自动确认，账本在数据根外。
- 日常思考：`read/state` 永久不回显冷存思考原文；冷存仅供审计/恢复读取。
- 回看提示：`recallHintEnabled` 默认关，只作小范围试验。
- 重明统一投递：`chongmingEnabled` 默认关（日期时间、天气、节日节气、观隙日记断档、花园未读）；`seam.gapReminderEnabled`、`garden.unreadReminderEnabled`、`chongming.festivalEnabled`、`chongming.weather.enabled` 默认开，仅显式布尔 `false` 关；`chongming.weather.city` 默认空（空城市不联网）；投递状态存 `chongming-state.json` v2，天气缓存独立存 `chongming-weather.json`。
- 所有配置项、默认值与命令细节见 [setup.md](setup.md)、[tools.md](tools.md) 与 [cli.md](cli.md)；本文件不重复维护配置表。