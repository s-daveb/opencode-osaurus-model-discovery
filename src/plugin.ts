import type { Plugin } from "@opencode/plugin"
import { parseOptions } from "./config.js"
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
 * `id` and a `setup` function; v1 took a bare plugin function. Provider
 * templates are only readable from inside a transform callback, so we snapshot
 * them synchronously on the first run, scan the Osaurus hosts out of band, and
 * then reload the provider domain so the transform re-runs with the results.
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
    let started = false

    await ctx.provider.transform((editor) => {
      if (!started) {
        started = true
        const candidates = editor.list().map((record) => record.provider)

        void (async () => {
          try {
            const summary = await discoverProviders(candidates, options, logger)
            if (summary.discovered.size === 0) return
            for (const [providerID, infos] of summary.discovered) discovered.set(providerID, infos)

            let total = 0
            for (const infos of discovered.values()) total += infos.length
            logger.info("Osaurus discovery complete", { providers: discovered.size, models: total })

            await ctx.provider.reload()
          } catch (error) {
            logger.error("Osaurus model discovery failed", {
              error: error instanceof Error ? error.message : String(error),
            })
          }
        })()

        return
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
