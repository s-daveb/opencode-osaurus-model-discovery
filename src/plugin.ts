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
 * `id` and a `setup` function; v1 took a bare plugin function. Models are
 * contributed through a provider transform, which is the only place provider
 * templates are readable.
 *
 * The provider list fills in progressively as opencode resolves providers: an
 * early pass can see catalog providers while the config-defined ones (the usual
 * Osaurus hosts) only appear on a later one. Discovery therefore runs on every
 * pass, scanning each Osaurus provider at most once, and each completed scan
 * reloads the provider domain so the transform runs again with a fuller list.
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
    const attempted = new Set<string>()

    await ctx.provider.transform((editor) => {
      const pending = editor
        .list()
        .map((record) => record.provider as unknown as ProviderLike)
        .filter(
          (provider) =>
            !!provider.id && !attempted.has(provider.id) && isOsaurusProvider(provider.id, provider, options),
        )

      if (pending.length > 0) {
        for (const provider of pending) attempted.add(provider.id!)
        logger.debug("Scanning Osaurus providers", { providers: pending.map((provider) => provider.id).join(",") })

        void (async () => {
          try {
            const summary = await discoverProviders(pending, options, logger)
            for (const [providerID, infos] of summary.discovered) discovered.set(providerID, infos)

            let total = 0
            for (const infos of discovered.values()) total += infos.length
            logger.info("Osaurus discovery complete", { providers: discovered.size, models: total })

            // Reload unconditionally: a later pass may reveal providers that
            // were not in the list when this scan started, and the reload is
            // what re-runs this transform. `attempted` bounds it to one scan
            // per provider, so this settles.
            await ctx.provider.reload()
          } catch (error) {
            logger.error("Osaurus model discovery failed", {
              error: error instanceof Error ? error.message : String(error),
            })
          }
        })()
      }

      for (const [providerID, infos] of discovered) {
        const record = editor.get(providerID)
        if (!record) continue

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
