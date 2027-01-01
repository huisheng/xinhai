/**
 * support/hub-store.mjs —— 测试进程统一装配：归藏端口 + 观隙 / 花园 / 重明运行时端口。
 *
 * 测试直接 import 业务模块时由文件头一行引入本 helper；离线脚本另走 scripts/hub-store-port.mjs。
 * 只装配端口，不替代各模块自身的输入与断言。
 */

import {
  HUB_STORE_PORT, SEAM_STORE_PORT, GARDEN_STORE_PORT, CHONGMING_STORE_PORT,
} from '../lib/store/index.js'
import {
  configureHubStorePort, SEAM_HUB_PORT, GARDEN_HUB_PORT,
} from '../lib/hub/index.js'
import { configureSeamRuntimePort } from '../lib/seam/index.js'
import { configureGardenRuntimePort } from '../lib/garden/index.js'
import { configureChongmingRuntimePort } from '../lib/chongming/index.js'

configureHubStorePort(HUB_STORE_PORT)
configureSeamRuntimePort(Object.freeze({ store: SEAM_STORE_PORT, hub: SEAM_HUB_PORT }))
configureGardenRuntimePort(Object.freeze({ store: GARDEN_STORE_PORT, hub: GARDEN_HUB_PORT }))
configureChongmingRuntimePort(Object.freeze({ store: CHONGMING_STORE_PORT }))
