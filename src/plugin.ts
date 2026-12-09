import type { Model, Plugin } from "@opencode/plugin"
import { isOsaurusProvider, parseOptions, type ProviderLike } from "./config.js"
import { type ReportChannelEntry } from "./channel.js"
import { OsaurusReport } from "./rpc.js"
import { discoverProviders, type ProviderScanSummary } from "./enhance.js"
import { createLogger } from "./logger.js"
import { applyPatch, mergeOptionsOf, patchesFor, variantIdsWritten, type ModelPatch } from "./merge.js"
import { defaultMlxModelsDirs, scanMlxModels, type VariantSpec } from "./mlx.js"
import { renderDiscovery, renderInfo, type EffectiveModel, type ReportState } from "./report.js"
import type { OsaurusModelInfo } from "./types.js"
import { readUserLimits, type UserLimits } from "./userconfig.js"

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
/**
 * The runtime fills `ctx.location` in for plugin sessions, but the current
 * RPC typings only declare a bare `Info`, so the fields are read through a
 * structural cast.
 */
interface PluginLocationLike {
  directory?: string
  project?: { canonical?: string }
}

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

    /**
     * `limit.context` values the user wrote in their config. The model editor
     * only sees the merged value, where a hand-written limit is
     * indistinguishable from opencode's default, so the files are read
     * directly. Best-effort: an unreadable config discovers normally.
     */
    const readLimits = async (): Promise<UserLimits> => {
      const location = ctx.location as PluginLocationLike | undefined
      try {
        return await readUserLimits({
          configHome: options.configHome,
          projectDir: options.projectDir ?? location?.directory,
          projectRoot: location?.project?.canonical,
        })
      } catch (error) {
        logger.debug("User config unreadable; server limits win", {
          error: error instanceof Error ? error.message : String(error),
        })
        return new Map()
      }
    }
    let userLimits = await readLimits()

    /**
     * Variants from the chat templates of local MLX model folders, keyed by the
     * lowercased model id. Read again on rescan so a newly downloaded model is
     * picked up without a restart.
     */
    const readVariants = async (): Promise<Map<string, VariantSpec[]>> => {
      if (!options.autoDetectVariants) return new Map()
      try {
        const dirs = options.mlxModelsDir === undefined ? defaultMlxModelsDirs() : [options.mlxModelsDir].flat()
        const found = await scanMlxModels(dirs)
        logger.debug("MLX chat templates scanned", { models: found.size })
        return found
      } catch (error) {
        logger.debug("MLX model folder unreadable; no variants added", {
          error: error instanceof Error ? error.message : String(error),
        })
        return new Map()
      }
    }
    let localVariants = await readVariants()

    /** providerID -> modelID -> what discovery wants written. */
    const patches = new Map<string, Map<string, ModelPatch>>()
    const attempted = new Set<string>()
    /** `<providerID>/<modelID>` for models discovery had to create from scratch. */
    const added = new Set<string>()
    /** What `/models` + `/show` returned, keyed by provider ID. */
    const discovered = new Map<string, OsaurusModelInfo[]>()
    /** `<providerID>/<modelID>` -> the `limit.context` discovery actually wrote. */
    const appliedContext = new Map<string, number>()
    /** `<providerID>/<modelID>` -> sampling values discovery wrote, to refresh on replay. */
    const writtenBody = new Map<string, Record<string, number>>()
    /** `<providerID>/<modelID>` -> variant ids discovery wrote, to refresh on replay. */
    const writtenVariants = new Map<string, string[]>()
    /** One entry per provider attempted, successful or not, for the report. */
    const scanned: ProviderScanSummary[] = []
    let scannedAt: Date | undefined

    const reportState = (): ReportState => ({ scanned, discovered, added, scannedAt, appliedContext })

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
      const mergeOptions = { ...mergeOptionsOf(options), userLimits, localVariants }
      scanned.push(...summary.scanned)
      scannedAt = new Date()
      for (const [providerID, infos] of summary.discovered) {
        discovered.set(providerID, infos)
        const perProvider = patchesFor(infos, mergeOptions, providerID)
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
      appliedContext.clear()
      scanned.length = 0
      scannedAt = undefined

      // Pick up a config edit (a hand-written limit, a changed body) without a
      // restart; the config files are the authority for user-set values.
      userLimits = await readLimits()
      localVariants = await readVariants()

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
        // Provider-scope `body` from the config: a key set there is the user's
        // choice and must not be overridden by a model-scope discovery value.
        const providerBody = (editor.provider.get(providerID)?.provider as { body?: Record<string, unknown> } | undefined)
          ?.body
        let updated = 0
        for (const [modelID, patch] of perProvider) {
          // Recorded before the update: `editor.update` materialises the model
          // when it does not exist yet, so this is the only chance to tell a
          // model discovery created from one the config already declared.
          if (!editor.get(providerID, modelID)) added.add(`${providerID}/${modelID}`)

          editor.update(providerID, modelID, (model) => {
            const key = `${providerID}/${modelID}`
            const changed = applyPatch(
              model as unknown as Record<string, unknown>,
              patch,
              providerBody,
              writtenBody.get(key),
              writtenVariants.get(key),
            )
            if (changed.length > 0) updated++

            if (patch.variants) {
              const ids = variantIdsWritten(model as unknown as Record<string, any>, patch)
              if (ids.length > 0) writtenVariants.set(key, ids)
            }

            // Remember what discovery put there so a replay can tell its own
            // value from one the user configured; equal values count either way.
            if (patch.sampling) {
              const record: Record<string, number> = {}
              const named = model as unknown as { body?: Record<string, unknown>; limit?: { context?: number } }
              const body = named.body ?? {}
              for (const [samplingKey, value] of Object.entries(patch.sampling)) {
                if (typeof value === "number" && body[samplingKey] === value) record[samplingKey] = value
              }
              if (Object.keys(record).length > 0) writtenBody.set(key, record)
            }

            // What discovery intended `limit.context` to be. The report uses
            // this rather than the raw /show value, so a limit the user wrote
            // (and discovery therefore left alone) is not flagged as drift.
            if (patch.limit) {
              const named = model as unknown as { limit?: { context?: number } }
              appliedContext.set(key, named.limit?.context ?? patch.limit.context)
            }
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
    // The rendered text does not go into the transcript directly. A server
    // plugin's `ctx.session` excludes `shell` and `ctx.shell` is hook-only, so
    // the only output primitive here is a `synthetic` notice, which the chat
    // draws as a detached grey block. Instead the report is emitted over the
    // plugin RPC and the TUI plugin renders it as a shell row, which interleaves
    // in transcript order. See ./rpc.ts and ./channel.ts.
    //
    // The sequence handed to the TUI is monotonic per session. Events are
    // live-only and normally arrive once, but two TUI instances can sit on the
    // same session and both receive one; the TUI renders only entries newer than
    // the last it showed, so a second instance cannot duplicate the row.
    const reportSeq = new Map<string, number>()
    const registration = await ctx.rpc.register(OsaurusReport, {})

    const post = async (sessionID: string, text: string, title: string): Promise<void> => {
      const seq = (reportSeq.get(sessionID) ?? 0) + 1
      reportSeq.set(sessionID, seq)
      await registration.events.emit("report", {
        sessionID,
        seq,
        // A shell row prints raw terminal output, not markdown, so the fence
        // markers that keep the table monospaced in a renderer would show up as
        // literal backticks. The terminal is already monospaced, so the column
        // alignment survives without them. See notice() below.
        text: notice(text),
        title,
        at: new Date().toISOString(),
      })
    }

    // ACP clients such as Xcode prepend their own context, so the slash command
    // lands at the end of the prompt and OpenCode would send it to the model as
    // text. Move a trailing command to the front so it dispatches.
    await ctx.session.hook("prompt", (input) => {
      const command = trailingCommand(input.prompt.text, COMMANDS)
      if (command) input.prompt.text = `/${command}`
    })

    await ctx.command.transform((editor) => {
      editor.add({
        name: "osaurus-model-discovery",
        description: "Rescan every Osaurus host and show what was detected",
        execute: async ({ sessionID }) => {
          const result = await rescan()
          await post(
            sessionID,
            result.ok
              ? renderDiscovery(reportState())
              : `Provider inventory could not be read (${result.reason}). Showing the last successful scan.\n\n${renderDiscovery(reportState())}`,
            "osaurus-model-discovery",
          )
        },
      })

      editor.add({
        name: "osaurus-model-info",
        description: "Show the model limits opencode holds for Osaurus providers",
        execute: async ({ sessionID }) => {
          const listed = (await ctx.model.list()) as { data?: EffectiveModel[] } | undefined
          await post(sessionID, renderInfo(reportState(), listed?.data ?? []), "osaurus-model-info")
        },
      })
    })
  },
}

const COMMANDS = ["osaurus-model-discovery", "osaurus-model-info"] as const

/**
 * The name of a command this plugin owns when `text` ends with `/<name>` and
 * does not already start with a slash. Returns `undefined` otherwise.
 */
export function trailingCommand(text: string, commands: readonly string[]): string | undefined {
  const trimmed = text.trimEnd()
  if (trimmed.startsWith("/")) return undefined
  for (const name of commands) {
    if (new RegExp(`(^|\\s)/${name}$`).test(trimmed)) return name
  }
  return undefined
}

function isProviderLike(value: unknown): value is ProviderLike {
  return !!value && typeof value === "object" && typeof (value as ProviderLike).id === "string"
}

/**
 * Turn a report into the plain text a shell row prints.
 *
 * A report is authored as markdown, where a fenced block keeps the table
 * monospaced. A shell row prints raw terminal output, so those fence markers
 * would appear as literal backticks. The terminal is already monospaced, so the
 * column alignment survives once they are removed.
 */
export function notice(report: string): string {
  return report.replace(/^```[a-z]*$/gm, "").trim()
}

export default plugin
export { plugin as OsaurusModelDiscoveryPlugin }
