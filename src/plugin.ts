import type { Model, Plugin } from "@opencode/plugin"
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
 * The awkward part is *when* the provider list is complete:
 *
 *   - `ctx.provider.list()` during `setup` can already return the config-defined
 *     providers, but on a cold start it often returns only the catalog.
 *   - The provider transform's `editor` only carries providers that domain has
 *     already taken up, so it is not a reliable place to look for them either.
 *   - The model transform's `editor.provider.list()` runs after provider
 *     availability is resolved and does carry them.
 *
 * So both sources are used. The scan always completes *before* the provider
 * domain is reloaded, which means the transform pass triggered by that reload
 * already has results and can apply them. Reloads are best-effort: if the
 * runtime is shutting down the reload fails, and there is nothing to recover.
 *
 * Models are applied through the provider editor because it is the only one
 * that can *add* a model; the model editor can only edit models that already
 * exist.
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
    const merged = new Map<string, Model.Info[]>()
    const attempted = new Set<string>()
    let reloadRequested = false

    /** Scan every Osaurus provider in `candidates` that has not been tried. */
    const startScans = async (candidates: readonly ProviderLike[]): Promise<number> => {
      const pending = candidates.filter(
        (provider) => !!provider.id && !attempted.has(provider.id) && isOsaurusProvider(provider.id, provider, options),
      )
      if (pending.length === 0) return 0

      for (const provider of pending) attempted.add(provider.id!)
      logger.debug("Scanning Osaurus providers", { providers: pending.map((provider) => provider.id).join(",") })

      const summary = await discoverProviders(pending, options, logger)
      for (const [providerID, infos] of summary.discovered) discovered.set(providerID, infos)

      let total = 0
      for (const infos of discovered.values()) total += infos.length
      logger.info("Osaurus discovery complete", { providers: discovered.size, models: total })
      return summary.discovered.size
    }

    const refresh = (providerID: string, existing: Iterable<Model.Info>): void => {
      const infos = discovered.get(providerID)
      if (!infos) return
      const result = mergeModels(existing, infos, providerID, mergeOptionsOf(options))
      if (result.outcomes.length === 0) return
      merged.set(providerID, result.models)
    }

    // Fast path: the inventory may already be complete.
    let inventory: unknown[] = []
    try {
      inventory = ((await ctx.provider.list()) as { data?: unknown[] } | undefined)?.data ?? []
    } catch (error) {
      logger.debug("Provider inventory unavailable", {
        error: error instanceof Error ? error.message : String(error),
      })
    }
    await startScans(inventory.filter(isProviderLike))

    await ctx.provider.transform((editor) => {
      for (const providerID of discovered.keys()) {
        const record = editor.get(providerID)
        if (!record) {
          logger.debug("Provider editor does not carry this provider yet", { provider: providerID })
          continue
        }
        refresh(providerID, record.models.values())
      }

      for (const [providerID, models] of merged) {
        editor.models.set(providerID, models)
        logger.info("Applied Osaurus models", { provider: providerID, total: models.length })
      }
      merged.clear()
    })

    // Second source: the model domain resolves later and lists the
    // config-defined providers. Scan anything still missing, then reload the
    // provider domain so the transform re-runs and applies it.
    await ctx.model.transform((editor) => {
      void (async () => {
        try {
          const gained = await startScans(editor.provider.list().map((record) => record.provider as unknown as ProviderLike))
          if (gained === 0 || reloadRequested) return
          reloadRequested = true
          await ctx.provider.reload()
        } catch (error) {
          logger.debug("Provider reload skipped", {
            error: error instanceof Error ? error.message : String(error),
          })
        }
      })()
    })
  },
}

function isProviderLike(value: unknown): value is ProviderLike {
  return !!value && typeof value === "object" && typeof (value as ProviderLike).id === "string"
}

export default plugin
export { plugin as OsaurusModelDiscoveryPlugin }
