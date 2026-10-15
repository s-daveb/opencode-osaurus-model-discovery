import type { Plugin } from "@opencode/plugin"
import { baseUrlOf, isOsaurusProvider, parseOptions, type ProviderLike } from "./config.js"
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
 * Models are contributed through a provider transform, which is the only editor
 * that can *add* a model rather than only restrict an existing one.
 *
 * Candidates are harvested from two places, because neither alone is complete:
 *
 *   - `provider` domain `editor.list()` — carries provider settings, but only
 *     for providers the provider domain has already taken up.
 *   - `model` domain `editor.provider.list()` — documented to include inactive
 *     templates, and runs after provider availability is resolved, so the
 *     config-defined Osaurus hosts show up here.
 *
 * Each provider is scanned at most once, and a completed scan reloads both
 * domains so the transforms re-run against a fuller view.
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

    const describe = (records: ReadonlyArray<{ provider: unknown }>): string =>
      records
        .map((record) => {
          const provider = record.provider as ProviderLike
          return `${provider.id}:${baseUrlOf(provider) ?? "-"}`
        })
        .join(",")

    /** Start a scan for every Osaurus provider in `candidates` not yet tried. */
    const startScans = (candidates: readonly ProviderLike[]): void => {
      const pending = candidates.filter(
        (provider) => !!provider.id && !attempted.has(provider.id) && isOsaurusProvider(provider.id, provider, options),
      )
      if (pending.length === 0) return

      for (const provider of pending) attempted.add(provider.id!)
      logger.debug("Scanning Osaurus providers", { providers: pending.map((provider) => provider.id).join(",") })

      void (async () => {
        try {
          const summary = await discoverProviders(pending, options, logger)
          for (const [providerID, infos] of summary.discovered) discovered.set(providerID, infos)

          let total = 0
          for (const infos of discovered.values()) total += infos.length
          logger.info("Osaurus discovery complete", { providers: discovered.size, models: total })

          // Reload unconditionally: a later pass may reveal providers that were
          // not visible when this scan started, and the reload is what re-runs
          // these transforms. `attempted` bounds this to one scan per provider,
          // so the reload chain settles.
          await ctx.provider.reload()
          await ctx.model.reload()
        } catch (error) {
          logger.error("Osaurus model discovery failed", {
            error: error instanceof Error ? error.message : String(error),
          })
        }
      })()
    }

    await ctx.provider.transform((editor) => {
      const records = editor.list()
      logger.debug("provider transform pass", { providers: describe(records) })

      startScans(records.map((record) => record.provider as unknown as ProviderLike))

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

    await ctx.model.transform((editor) => {
      const records = editor.provider.list()
      logger.debug("model transform pass", { providers: describe(records) })
      startScans(records.map((record) => record.provider as unknown as ProviderLike))
    })
  },
}

export default plugin
export { plugin as OsaurusModelDiscoveryPlugin }
