import type { Model, Plugin } from "@opencode/plugin"
import { isOsaurusProvider, parseOptions, type ProviderLike } from "./config.js"
import { discoverProviders } from "./enhance.js"
import { createLogger } from "./logger.js"
import { applyPatch, mergeOptionsOf, patchesFor, type ModelPatch } from "./merge.js"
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
 * Discovery is a **model** transform. `editor.update` materialises a model that
 * does not exist yet as long as its provider is available, which is exactly
 * what is needed: a model the config never declared still gets a correct
 * context window, and one it did declare keeps its variants and metadata.
 *
 * The callback is synchronous and replayable, so all the network work happens
 * during `setup` and the result is captured in `patches`. Nothing is reloaded:
 * the transform's first pass already has the data.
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

    /** providerID -> modelID -> what discovery wants written. */
    const patches = new Map<string, Map<string, ModelPatch>>()
    const attempted = new Set<string>()

    const scan = async (candidates: readonly ProviderLike[]): Promise<number> => {
      const pending = candidates.filter(
        (provider) =>
          !!provider.id && !attempted.has(provider.id) && isOsaurusProvider(provider.id, provider, options),
      )
      if (pending.length === 0) return 0

      for (const provider of pending) attempted.add(provider.id!)
      logger.debug("Scanning Osaurus providers", {
        providers: pending.map((provider) => provider.id).join(","),
      })

      const summary = await discoverProviders(pending, options, logger)
      const mergeOptions = mergeOptionsOf(options)
      for (const [providerID, infos] of summary.discovered) {
        const perProvider = patchesFor(infos, mergeOptions)
        if (perProvider.size > 0) patches.set(providerID, perProvider)
      }

      let providers = 0
      let models = 0
      for (const perProvider of patches.values()) {
        providers++
        models += perProvider.size
      }
      logger.info("Osaurus discovery complete", { providers, models })
      return summary.discovered.size
    }

    // Find providers before registering the transform, so its first pass
    // already carries results and no domain has to be reloaded.
    let inventory: unknown[] = []
    try {
      inventory = ((await ctx.provider.list()) as { data?: unknown[] } | undefined)?.data ?? []
    } catch (error) {
      logger.debug("Provider inventory unavailable", {
        error: error instanceof Error ? error.message : String(error),
      })
    }
    await scan(inventory.filter(isProviderLike))

    await ctx.model.transform((editor) => {
      for (const [providerID, perProvider] of patches) {
        let updated = 0
        for (const [modelID, patch] of perProvider) {
          // `editor.update` materialises the model when it does not exist yet,
          // so every entry here results in the model being present.
          editor.update(providerID, modelID, (model) => {
            if (applyPatch(model as unknown as Record<string, unknown>, patch).length > 0) updated++
          })
        }
        logger.debug("Applied Osaurus models", { provider: providerID, models: perProvider.size, updated })
      }

      // `editor.provider` carries inactive templates too, so it is a second
      // chance at providers the setup inventory did not include. If any turn
      // up, scan them and reload so the transform replays with their data.
      void (async () => {
        const missing = editor.provider
          .list()
          .map((record) => record.provider as unknown as ProviderLike)
          .filter((provider) => !!provider.id && !attempted.has(provider.id))
        if (missing.length === 0) return

        const gained = await scan(missing)
        if (gained === 0) return
        try {
          await ctx.model.reload()
        } catch (error) {
          logger.debug("Model reload skipped", {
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
