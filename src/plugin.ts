import type { Plugin } from "@opencode/plugin"
import { isOsaurusProvider, parseOptions, type ProviderLike } from "./config.js"
import { discoverProviders } from "./enhance.js"
import { createLogger } from "./logger.js"
import { mergeModels, mergeOptionsOf } from "./merge.js"
import type { OsaurusModelInfo } from "./types.js"

/**
 * OpenCode v2 plugin entry point.
 *
 * Usage in `opencode.jsonc`:
 *   {
 *     "plugins": [
 *       {
 *         "package": "opencode-osaurus-model-discovery",
 *         "options": { "timeoutMs": 1500 }
 *       }
 *     ]
 *   }
 *
 * opencode v2 requires the default export to be a definition object carrying an
 * `id` and a `setup` function; v1 took a bare plugin function.
 *
 * Models are contributed through a provider transform — it is the only editor
 * that can *add* a model. The model domain's editor can only edit models that
 * already exist, so it is no use for discovery.
 *
 * The provider inventory is read during `setup` rather than inside the
 * transform. Reading it from the transform does not work: the provider list
 * fills in progressively, and a transform pass that observes it mid-resolution
 * misses the config-defined providers that are actually Osaurus-backed.
 * Scanning up front also means the transform's first pass already has results,
 * so nothing has to reload a domain afterwards.
 */
const plugin: Plugin.Plugin = {
  id: "osaurus-model-discovery",

  setup: async (ctx) => {
    const logger = createLogger()
    const options = parseOptions(ctx.options as Record<string, unknown> | undefined)

    logger.debug("Osaurus model discovery plugin initialized", {
      enabled: options.enabled,
      timeoutMs: options.timeoutMs,
      capabilities: options.capabilities,
      autoDetectPorts: options.autoDetectPorts,
    })

    if (options.enabled === false) return

    const discovered = new Map<string, OsaurusModelInfo[]>()

    let inventory: unknown[] = []
    try {
      const listed = (await ctx.provider.list()) as { data?: unknown[] } | undefined
      inventory = listed?.data ?? []
    } catch (error) {
      logger.warn("Could not read the provider inventory", {
        error: error instanceof Error ? error.message : String(error),
      })
    }

    const candidates = inventory.filter(
      (provider): provider is ProviderLike =>
        !!provider &&
        typeof provider === "object" &&
        typeof (provider as ProviderLike).id === "string",
    )
    const targets = candidates.filter((provider) => isOsaurusProvider(provider.id!, provider, options))
    logger.debug("Osaurus providers detected", { providers: targets.map((provider) => provider.id).join(",") })

    if (targets.length === 0) {
      logger.info("No Osaurus providers found; nothing to do")
      return
    }

    const summary = await discoverProviders(targets, options, logger)
    for (const [providerID, infos] of summary.discovered) discovered.set(providerID, infos)

    let total = 0
    for (const infos of discovered.values()) total += infos.length
    logger.info("Osaurus discovery complete", { providers: discovered.size, models: total })

    if (discovered.size === 0) return

    await ctx.provider.transform((editor) => {
      for (const [providerID, infos] of discovered) {
        const record = editor.get(providerID)
        if (!record) {
          logger.debug("Provider not present in the provider editor", { provider: providerID })
          continue
        }

        const merged = mergeModels(record.models.values(), infos, providerID, mergeOptionsOf(options))
        if (merged.outcomes.length === 0) continue

        editor.models.set(providerID, merged.models)

        logger.info("Applied Osaurus models", {
          provider: providerID,
          added: merged.outcomes.filter((outcome) => outcome.added).length,
          updated: merged.outcomes.filter((outcome) => !outcome.added).length,
          total: merged.models.length,
        })
      }
    })
  },
}

export default plugin
export { plugin as OsaurusModelDiscoveryPlugin }
