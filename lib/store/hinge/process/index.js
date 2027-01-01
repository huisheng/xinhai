/**
 * process/index.js —— 加工段入口：清洗 / 剥壳 / 去凭证 / 剔思考 / 帧解析 / 贴事实标签 / 入库。
 *
 * 边界（§五）：加工不入派生（派生写套件由 hinge/index.js 注入 process/ingest.js）；
 * 写 frames / entries / ingest_batches 的语句只在 process/ingest.js；正文归一与日期口径复用派生段纯函数。
 */

export { parseSession } from './parse.js'
export { ingestFile, ingestBuffer } from './read.js'
export { ingestSession, createBatchId } from './ingest.js'
export { writeThinkingCold, collectThinkingEntries } from './thinking.js'
export {
  loadNicknameIdMap,
  resolveNicknameId,
  buildNicknameResolver,
} from './nickname-id.js'
export { reassignSessionCwd, setEntryTags } from './admin.js'
export {
  identityOf,
  sceneOf,
  isReceiptShell,
  bridgeEnvelopeOf,
  bridgeSpeakerOf,
  normalizeChannel,
  channelIdFromSession,
  unwrapBridge,
  stripSecretShell,
  looksLikeGroupEnvelope,
} from './text.js'
