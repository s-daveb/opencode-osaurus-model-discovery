import { getProviderApiKey } from "./auth.js"
import { isOsaurusProvider, type ProviderConfig } from "./config.js"
import type { PluginLogger } from "./logger.js"
import { mergeModels, type MergeOutcome } from "./merge.js"
import { scanModels } from "./osaurus.js"
import type { OsaurusDiscoveryOptions } from "./types.js"

export interface ProviderScanSummary {
  provider: string
  baseURL: string
  modelCount: number
  contextsFound: number
  outcomes: MergeOutcome[]
  error?: string
}

export interface EnhanceSummary {
  scanned: ProviderScanSummary[]
}

/**
 * Scan every Osaurus provider in the opencode config and merge the detected
 * context limits / capabilities into `config.provider[].models`.
 *
 * Mutates `config` in place (opencode's config hook convention).
 */
export async function enhanceConfig(
  config: any,
  options: OsaurusDiscoveryOptions,
  logger: PluginLogger,
): Promise<EnhanceSummary> {
  const summary: EnhanceSummary = { scanned: [] }
  if (options.enabled === false) {
    logger.debug("Osaurus discovery disabled")
    return summary
  }

  const providers = (config?.provider ?? {}) as Record<string, ProviderConfig>
  for (const [name, providerConfig] of Object.entries(providers)) {
    if (!isOsaurusProvider(name, providerConfig, options)) continue

    const baseURL = providerConfig.options?.baseURL
    if (typeof baseURL !== "string" || baseURL.length === 0) continue

    const apiKey = providerConfig.options?.apiKey ?? (await getProviderApiKey(name))

    try {
      const infos = await scanModels(baseURL, apiKey, {
        showEndpoint: options.showEndpoint,
        timeoutMs: options.timeoutMs,
      })

      providerConfig.models = providerConfig.models ?? {}
      const outcomes = mergeModels(providerConfig.models, infos, { capabilities: options.capabilities })
      const contextsFound = outcomes.filter((o) => typeof o.context === "number").length

      summary.scanned.push({
        provider: name,
        baseURL,
        modelCount: infos.length,
        contextsFound,
        outcomes,
      })

      logger.info("Scanned Osaurus provider", {
        provider: name,
        models: infos.length,
        contextsFound,
        updated: outcomes.filter((o) => o.changed.length > 0).length,
      })
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error)
      summary.scanned.push({
        provider: name,
        baseURL,
        modelCount: 0,
        contextsFound: 0,
        outcomes: [],
        error: message,
      })
      logger.warn("Failed to scan Osaurus provider", { provider: name, baseURL, error: message })
    }
  }

  return summary
}
