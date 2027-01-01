# lib/store — 归藏（zàng）

本目录就是名目里的**归藏**（zàng）——心海的记忆库，装本体、户枢、度三件（《心海理念总纲》§三）；存原文底账、随行事实、写入链和可重建的派生。代码名与名目一一对得上，改目录名前先看总纲。

| 目录 / 文件 | 名目 | 干什么 |
| --- | --- | --- |
| `index.js` | 公共入口 | 归藏对外唯一窄口：只显式转出配置、开库/索引、采集服务、原始留档操作、启动对账与自动采集调度、频道/库元信息及归藏端口等窄范围能力，不暴露整库内部 |
| `hub-port.js` | 归藏端口对象 | 面向溯流的冻结 `HUB_STORE_PORT`：按 rules / config / state / watermark / index / diagnostics / serve / books / db / ledger / gc / hinge / intakeBooks / bookDates / pathGuard / queryLog / settings 分组转出归藏能力，由启通过 `store/index.js` 注入；溯流不直接 import 本目录 |
| `aux-ports.js` | 附属模块端口对象 | 面向观隙 / 花园 / 重明的冻结辅助归藏端口：`SEAM_STORE_PORT` / `GARDEN_STORE_PORT` / `CHONGMING_STORE_PORT`；由启或测试 helper 注入，附属模块经各自 `runtime-port.js` 取用，不直接 import 本目录 |
| `collect.js` | 采集与同步包装 | 采集入口与手写本库同步包装：群聊写库门、结果文案、采集收尾（冷存 GC / WAL / 书库同步）；宿主注册不在这里 |
| `raw-archive.js` | 原始留档 | 独立、不可变、按整份源字节内容寻址的底账（不并入 `frames.db`）；由户枢采集前调用，彻底清除时由调用方注入失效器 |
| `raw/` | **本体** | 原文之本，底账之体；存规范化原文底账、随行事实与墓碑；**原文不改、删条留痕**，谁都能读，任何路径不得直写 |
| `hinge/` | **户枢** | 归藏唯一的写者：采集、清洗、加工、派生、回填都走这里；`auto-collect.js` / `reconcile.js` 的采集与对账编排由启调用、门注册宿主事件；两段共用的空白折叠纯函数在 `hinge/whitespace.js` |
| `config.js` / `state.js` / `settings.js` / `settings-read.js` | **度** | 尺子，只定分寸：谁能看、给多少、认哪几间房、开哪些开关；给溯流、观隙、花园与重明共用房间表、受众设置和开关（含重明节日 / 天气与花园主动提醒的本地开关）；`state.js` 另有面板库计数 `libraryCounts`；`settings-read.js` 是本机 settings.json 的唯一纯同步读口（`strict` / `lenient` 显式模式、缺文件空覆盖层、成功读取统一剥退役功能键），面板 `FileStore`、诊断报告与各脚本共用，不写盘不缓存 |
| `index-file.js` | 户枢的产物 | 派生索引（`index.db`）的定位与句柄 |
| `ledger.js` / `log.js` | 账与日志 | 查询流水与运行日志，不是原文底账 |

> 清除闸的检查器与折叠规则加载器均由启或调用方显式注入；归藏 / 溯流不直接依赖治理账，未注入检查器时有 root 与 sessionId 的会话按拦截处理（fail-closed）。溯流对归藏的规则、配置、只读有状态与写库能力均经 `lib/hub/store-port.js` 与 `HUB_STORE_PORT` 端口，不自建存储能力；观隙 / 花园 / 重明经各自 `runtime-port.js` 接收 `aux-ports.js` 注入的冻结端口，同样不直接 import 归藏内部或溯流。

**两条铁律**（本目录不执行，靠上游守）：

1. **写只经户枢**：`raw/` 不许被别处直写，写入一律走 `hinge/`。
2. **度只放旋钮**：入库的固定规矩（脱壳、极短应答、系统材料怎么剔）是户枢代码写死的，不进 `config.js`，也不给人调。判据——要讲理由、要审计、改了得重跑历史的归户枢；随手能拨、拨完就见效的归度。
