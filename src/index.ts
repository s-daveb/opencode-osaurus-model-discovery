export { OsaurusModelDiscoveryPlugin, default } from "./plugin.js"
export { discoverProviders } from "./enhance.js"
export type { EnhanceSummary, ProviderScanSummary } from "./enhance.js"
export {
  applyPatch,
  capabilitiesOf,
  mergeOptionsOf,
  patchFor,
  patchesFor,
} from "./merge.js"
export type { MergeOptions, MergeOutcome, ModelPatch } from "./merge.js"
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
export { baseUrlOf, isOsaurusProvider, parseOptions, DEFAULT_AUTO_DETECT_PORTS } from "./config.js"
export type { ProviderLike } from "./config.js"
export { parseJsonc, stripJsonc } from "./jsonc.js"
export { readUserLimits, configFiles, defaultConfigHome } from "./userconfig.js"
export type { UserLimits, UserConfigOptions } from "./userconfig.js"
export { renderDiscovery, renderInfo } from "./report.js"
export type { EffectiveModel, ReportState } from "./report.js"
export { createLogger, SERVICE } from "./logger.js"
export type { PluginLogger } from "./logger.js"
export {
  REPORT_KEY,
  REPORT_KEY_PREFIX,
  isReportChannelEntry,
  isReportChannelMap,
} from "./channel.js"
export type { ReportChannelEntry, ReportChannelMap } from "./channel.js"
export * from "./types.js"
