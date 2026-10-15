import type { Model } from "@opencode/plugin"
import {
  DEFAULT_CONTEXT_LIMIT,
  DEFAULT_OUTPUT_LIMIT,
  type OsaurusDiscoveryOptions,
  type OsaurusModelInfo,
} from "./types.js"

export interface MergeOptions {
  /** Derive capability flags from `/show`. Default: false. */
  capabilities?: boolean
  /** Keep an existing `limit.context` instead of refreshing it. Default: false. */
  preserveContext?: boolean
  /** `limit.output` for newly discovered models. */
  outputLimit?: number
  /** `limit.context` fallback when the server reports none. */
  contextLimit?: number
}

export interface MergeOutcome {
  id: string
  /** Fields that were added or updated on the model entry. */
  changed: string[]
  context?: number
  /** True when the model was not previously known and had to be constructed. */
  added?: boolean
}

export interface MergeResult {
  models: Model.Info[]
  outcomes: MergeOutcome[]
}

/**
 * Map an Osaurus `/show` capability list onto opencode model capabilities.
 *
 * Osaurus reports strings such as `completion`, `tools`, `vision`, `thinking`.
 * We only ever *narrow* opencode's default, so an unrecognised report leaves
 * the defaults in place.
 */
export function capabilitiesOf(info: OsaurusModelInfo, enabled: boolean): Model.Capabilities {
  const input: string[] = ["text"]
  let tools = true

  if (enabled) {
    const reported = new Set(info.capabilities)
    if (reported.size > 0) {
      if (!reported.has("tools")) tools = false
      if (reported.has("vision")) input.push("image")
    }
  }

  return { tools, input, output: ["text"] } as Model.Capabilities
}

/**
 * Build a complete `Model.Info` for a model the config does not declare yet.
 *
 * opencode brands its `Model.ID`/`Provider.ID` types, which cannot be forged
 * from a plain string, so the literal is widened once here rather than casting
 * each field.
 */
export function buildModel(providerID: string, info: OsaurusModelInfo, options: MergeOptions = {}): Model.Info {
  const context = info.context ?? options.contextLimit ?? DEFAULT_CONTEXT_LIMIT
  return {
    id: info.id,
    modelID: info.id,
    providerID,
    name: info.id,
    capabilities: capabilitiesOf(info, options.capabilities === true),
    variants: [],
    time: { released: 0 },
    cost: [],
    status: "active",
    enabled: true,
    limit: {
      context,
      output: options.outputLimit ?? DEFAULT_OUTPUT_LIMIT,
    },
  } as unknown as Model.Info
}

/**
 * Merge detected Osaurus info into a provider's model list.
 *
 * Existing models keep everything opencode already resolved for them (variants,
 * cost, status, enabled, ...); only `limit.context` is refreshed from the server
 * unless `preserveContext` is set. Models the server serves but opencode does
 * not know about are appended as fully-formed entries.
 */
export function mergeModels(
  existing: Iterable<Model.Info>,
  discovered: readonly OsaurusModelInfo[],
  providerID: string,
  options: MergeOptions = {},
): MergeResult {
  const byID = new Map<string, Model.Info>()
  for (const model of existing) byID.set(model.id, model)

  const preserve = options.preserveContext === true
  const outcomes: MergeOutcome[] = []

  for (const info of discovered) {
    const current = byID.get(info.id)

    if (!current) {
      const model = buildModel(providerID, info, options)
      byID.set(info.id, model)
      outcomes.push({
        id: info.id,
        changed: [`limit.context=${model.limit.context}`],
        context: info.context,
        added: true,
      })
      continue
    }

    const changed: string[] = []
    if (typeof info.context === "number" && info.context > 0 && !preserve) {
      if (current.limit?.context !== info.context) {
        byID.set(info.id, { ...current, limit: { ...current.limit, context: info.context } })
        changed.push(`limit.context=${info.context}`)
      }
    }

    if (options.capabilities === true) {
      const capabilities = capabilitiesOf(info, true)
      const currentCaps = current.capabilities
      const differs =
        !!currentCaps &&
        (currentCaps.tools !== capabilities.tools ||
          (capabilities.input.includes("image") && !currentCaps.input.includes("image")))
      if (differs) {
        byID.set(info.id, { ...current, capabilities: { ...capabilities } })
        changed.push("capabilities")
      }
    }

    if (changed.length > 0) outcomes.push({ id: info.id, changed, context: info.context })
  }

  return { models: [...byID.values()], outcomes }
}

/** Convenience wrapper mirroring the single-model entry point. */
export function mergeModelInfo(
  models: Iterable<Model.Info>,
  info: OsaurusModelInfo,
  providerID: string,
  options: MergeOptions = {},
): MergeResult {
  return mergeModels(models, [info], providerID, options)
}

/** Map plugin options onto merge options. */
export function mergeOptionsOf(options: OsaurusDiscoveryOptions): MergeOptions {
  return {
    capabilities: options.capabilities === true,
    preserveContext: options.preserveContext === true,
  }
}
