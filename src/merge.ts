import type { Model } from "@opencode/plugin"
import {
  DEFAULT_CONTEXT_LIMIT,
  type OsaurusDiscoveryOptions,
  type OsaurusModelInfo,
} from "./types.js"

export interface MergeOptions {
  /** Derive capability flags from `/show`. Default: false. */
  capabilities?: boolean
  /** Keep an existing `limit.context` instead of refreshing it. Default: false. */
  preserveContext?: boolean
}

/** The fields discovery wants to write onto a model. */
export interface ModelPatch {
  limit?: { context: number }
  capabilities?: Model.Capabilities
}

export interface MergeOutcome {
  id: string
  changed: string[]
  context?: number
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
 * Decide what discovery has to say about one model.
 *
 * The patch may be empty. That still matters: the caller materialises the model
 * by writing to it, so a model the config never declared shows up with
 * opencode's own defaults even when `/show` reported nothing about it.
 */
export function patchFor(info: OsaurusModelInfo, options: MergeOptions = {}): ModelPatch {
  const patch: ModelPatch = {}

  // `preserveContext` means "leave limits alone". opencode materialises every
  // model with a default `limit.context`, so a value the user wrote by hand is
  // indistinguishable from that default — the only safe reading of the option
  // is to not write limits at all.
  if (!options.preserveContext && typeof info.context === "number" && info.context > 0) {
    patch.limit = { context: info.context }
  }

  if (options.capabilities === true) {
    patch.capabilities = capabilitiesOf(info, true)
  }

  return patch
}

/** Apply a patch onto an existing model entry. */
export function applyPatch(model: Record<string, any>, patch: ModelPatch): string[] {
  const changed: string[] = []

  if (patch.limit && typeof patch.limit.context === "number") {
    model.limit = { ...model.limit, context: patch.limit.context }
    changed.push(`limit.context=${patch.limit.context}`)
  }

  if (patch.capabilities) {
    const current = (model.capabilities ?? {}) as Record<string, unknown>
    const next = patch.capabilities as unknown as Record<string, unknown>
    const differs =
      current.tools !== next.tools ||
      (Array.isArray(next.input) &&
        Array.isArray(current.input) &&
        next.input.length !== current.input.length)
    if (differs) {
      model.capabilities = { ...current, ...next }
      changed.push("capabilities")
    }
  }

  return changed
}

/**
 * Compute the patches for a whole provider's discovered models.
 *
 * Every discovered model gets an entry, including ones with nothing to change,
 * because the entry is what causes the model to be materialised at all.
 */
export function patchesFor(
  infos: readonly OsaurusModelInfo[],
  options: MergeOptions = {},
): Map<string, ModelPatch> {
  const patches = new Map<string, ModelPatch>()
  for (const info of infos) patches.set(info.id, patchFor(info, options))
  return patches
}

/** Map plugin options onto merge options. */
export function mergeOptionsOf(options: OsaurusDiscoveryOptions): MergeOptions {
  return {
    capabilities: options.capabilities === true,
    preserveContext: options.preserveContext === true,
  }
}

/** Re-exported for callers that want opencode's own default. */
export { DEFAULT_CONTEXT_LIMIT }
