export { OsaurusModelDiscoveryPlugin, default } from "./plugin.js"
export { enhanceConfig } from "./enhance.js"
export type { EnhanceSummary, ProviderScanSummary } from "./enhance.js"
export { mergeModelInfo, mergeModels } from "./merge.js"
export type { MergeOutcome } from "./merge.js"
export {
  scanModels,
  fetchModelIds,
  fetchShow,
  parseParameters,
  extractContext,
  toModelInfo,
  originOf,
  DEFAULT_TIMEOUT_MS,
  DEFAULT_MODELS_ENDPOINT,
} from "./osaurus.js"
export { getProviderApiKey, getAuthFilePath } from "./auth.js"
export { isOsaurusProvider, parseOptions } from "./config.js"
export type { ProviderConfig } from "./config.js"
export { parseJsonc, stripJsonc } from "./jsonc.js"
export * from "./types.js"
