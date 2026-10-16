import type { Model, Plugin } from "@opencode/plugin"
import { isOsaurusProvider, parseOptions, type ProviderLike } from "./config.js"
import { discoverProviders, type ProviderScanSummary } from "./enhance.js"
import { createLogger } from "./logger.js"
import { applyPatch, mergeOptionsOf, patchesFor, type ModelPatch } from "./merge.js"
import { renderDiscovery, renderInfo, type EffectiveModel, type ReportState } from "./report.js"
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
    /** `<providerID>/<modelID>` for models discovery had to create from scratch. */
    const added = new Set<string>()
    /** What `/models` + `/show` returned, keyed by provider ID. */
    const discovered = new Map<string, OsaurusModelInfo[]>()
    /** One entry per provider attempted, successful or not, for the report. */
    const scanned: ProviderScanSummary[] = []
    let scannedAt: Date | undefined

    const reportState = (): ReportState => ({ scanned, discovered, added, scannedAt })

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
      scanned.push(...summary.scanned)
      scannedAt = new Date()
      for (const [providerID, infos] of summary.discovered) {
        discovered.set(providerID, infos)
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

    /**
     * Drop the snapshot and scan every Osaurus provider again.
     *
     * Only clears state once the provider inventory has been read successfully,
     * so a failed inventory call cannot wipe a good report. Reloads the model
     * domain afterwards so the transform re-runs and opencode actually picks up
     * newly served models.
     */
    const rescan = async (): Promise<{ ok: boolean; reason?: string; found: number }> => {
      let current: unknown[] = []
      try {
        current = ((await ctx.provider.list()) as { data?: unknown[] } | undefined)?.data ?? []
      } catch (error) {
        return { ok: false, reason: error instanceof Error ? error.message : String(error), found: 0 }
      }

      attempted.clear()
      patches.clear()
      added.clear()
      discovered.clear()
      scanned.length = 0
      scannedAt = undefined

      const found = await scan(current.filter(isProviderLike))
      if (found > 0) {
        try {
          await ctx.model.reload()
        } catch (error) {
          logger.debug("Model reload after rescan skipped", {
            error: error instanceof Error ? error.message : String(error),
          })
        }
      }
      return { ok: true, found }
    }

    await ctx.model.transform((editor) => {
      for (const [providerID, perProvider] of patches) {
        let updated = 0
        for (const [modelID, patch] of perProvider) {
          // Recorded before the update: `editor.update` materialises the model
          // when it does not exist yet, so this is the only chance to tell a
          // model discovery created from one the config already declared.
          if (!editor.get(providerID, modelID)) added.add(`${providerID}/${modelID}`)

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

    // Session commands for inspecting what the plugin found and what opencode
    // ended up holding. Both render from the same state the transform writes.
    //
    // They post through `session.synthetic`, never `session.prompt`, because a
    // prompt is a request for the model to answer and would spend a turn on a
    // table the model cannot add anything to.
    //
    // `resume: false` is what actually keeps the agent loop out of it. Synthetic
    // input is not a passive transcript write: the endpoint "schedules execution
    // unless resume is false", so leaving resume unset lets the model reply to a
    // report it had no part in producing.
    //
    // A report has to arrive as `description`, not just `text`, or the chat shows
    // nothing at all: a client draws a synthetic message as a notice whose body is
    // the description, and the transcript reducer drops the row outright when the
    // description is empty. `text` is what a promoted message would hand the model,
    // so the report goes in both.
    const post = async (sessionID: string, text: string, delivery: "steer" | "queue") => {
      await ctx.session.synthetic({ sessionID, text, description: notice(text), delivery, resume: false })
    }

    await ctx.command.transform((editor) => {
      editor.add({
        name: "osaurus-model-discovery",
        description: "Rescan every Osaurus host and show what was detected",
        execute: async ({ sessionID, delivery }) => {
          const result = await rescan()
          await post(
            sessionID,
            result.ok
              ? renderDiscovery(reportState())
              : `Provider inventory could not be read (${result.reason}). Showing the last successful scan.\n\n${renderDiscovery(reportState())}`,
            delivery,
          )
        },
      })

      editor.add({
        name: "osaurus-model-info",
        description: "Show the model limits opencode holds for Osaurus providers",
        execute: async ({ sessionID, delivery }) => {
          const listed = (await ctx.model.list()) as { data?: EffectiveModel[] } | undefined
          await post(sessionID, renderInfo(reportState(), listed?.data ?? []), delivery)
        },
      })
    })
  },
}

function isProviderLike(value: unknown): value is ProviderLike {
  return !!value && typeof value === "object" && typeof (value as ProviderLike).id === "string"
}

/**
 * Turn a report into the notice body the transcript actually draws.
 *
 * The notice is plain text, so the fence markers that keep the table monospaced
 * in a markdown renderer would show up as literal backticks. The terminal is
 * already monospaced, so the column alignment survives without them.
 */
export function notice(report: string): string {
  return report.replace(/^```[a-z]*$/gm, "").trim()
}

export default plugin
export { plugin as OsaurusModelDiscoveryPlugin }
