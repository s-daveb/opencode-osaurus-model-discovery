import { getProviderApiKey } from "./auth.js"
import { baseUrlOf, isOsaurusProvider, type ProviderLike } from "./config.js"
import type { PluginLogger } from "./logger.js"
import { scanModels } from "./osaurus.js"
import type { OsaurusDiscoveryOptions, OsaurusModelInfo } from "./types.js"

export interface ProviderScanSummary {
  provider: string
  baseURL: string
  modelCount: number
  contextsFound: number
  error?: string
}

export interface EnhanceSummary {
  /** Discovered model info keyed by provider ID, ready to merge. */
  discovered: Map<string, OsaurusModelInfo[]>
  scanned: ProviderScanSummary[]
}

/** True when a scan failed on the host's auth check. */
function isUnauthorized(error: Error): boolean {
  return /^HTTP 401\b/.test(error.message)
}

/**
 * Scan every Osaurus-backed provider and return the detected model info keyed
 * by provider ID.
 *
 * This performs no mutation: opencode v2 plugins contribute provider models via
 * a synchronous `ctx.provider.transform` callback, so all network I/O has to
 * finish before that callback runs.
 */
export async function discoverProviders(
  providers: readonly ProviderLike[],
  options: OsaurusDiscoveryOptions,
  logger: PluginLogger,
): Promise<EnhanceSummary> {
  const summary: EnhanceSummary = { discovered: new Map(), scanned: [] }
  if (options.enabled === false) {
    logger.debug("Osaurus discovery disabled")
    return summary
  }

  await Promise.all(
    providers.map(async (provider) => {
      const name = provider?.id
      if (!name || !isOsaurusProvider(name, provider, options)) return

      const baseURL = baseUrlOf(provider)
      if (!baseURL) return

      const configuredKey = provider.settings?.apiKey
      const apiKey =
        (typeof configuredKey === "string" ? configuredKey : undefined) ?? (await getProviderApiKey(name))

      try {
        const infos = await scanModels(baseURL, apiKey, {
          showEndpoint: options.showEndpoint,
          modelsEndpoint: options.modelsEndpoint,
          timeoutMs: options.timeoutMs,
        })
        summary.discovered.set(name, infos)
        summary.scanned.push({
          provider: name,
          baseURL,
          modelCount: infos.length,
          contextsFound: infos.filter((i) => typeof i.context === "number").length,
        })
        logger.info("Scanned Osaurus provider", {
          provider: name,
          models: infos.length,
          contextsFound: infos.filter((i) => typeof i.context === "number").length,
        })
      } catch (error) {
        const message =
          error instanceof Error && isUnauthorized(error) && !apiKey
            ? // A 401 with no key is the plugin failing to read the auth store,
              // not the host rejecting a key. Naming that saves a wild goose
              // chase through network and host configuration.
              `no credential found for provider "${name}" (${error.message})`
            : error instanceof Error
              ? error.message
              : String(error)
        summary.scanned.push({ provider: name, baseURL, modelCount: 0, contextsFound: 0, error: message })
        logger.warn("Failed to scan Osaurus provider", { provider: name, baseURL, error: message })
      }
    }),
  )

  return summary
}
