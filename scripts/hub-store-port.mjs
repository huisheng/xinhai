/**
 * scripts/hub-store-port.mjs —— 离线脚本统一装配：把归藏只读端口注入溯流。
 * 任何直接或动态 import hub 模块、会调用其检索/打分/动作函数的脚本先引本文件。
 */

import { HUB_STORE_PORT } from '../lib/store/index.js'
import { configureHubStorePort } from '../lib/hub/index.js'

configureHubStorePort(HUB_STORE_PORT)
