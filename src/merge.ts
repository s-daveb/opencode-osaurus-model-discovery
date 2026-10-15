import type { OsaurusModelInfo } from "./types.js"

export interface MergeOptions {
  /**
   * Also derive capability flags (tool_call, reasoning, image modality) from
   * the `/show` capabilities list. Default: false.
   */
  capabilities?: boolean
}

export interface MergeOutcome {
  id: string
  /** Fields that were added or updated on the model entry. */
  changed: string[]
  context?: number
}

/**
 * Merge a single detected model's info into a provider's `models` map.
 *
 * The merge is non-destructive: values already present in the user's config
 * (explicit limits, capabilities, variants, etc.) are never overwritten. Only
 * missing `limit.context` and capability flags are filled in.
 */
export function mergeModelInfo(
  models: Record<string, any>,
  info: OsaurusModelInfo,
  options: MergeOptions = {},
): MergeOutcome {
  const entry: Record<string, any> = models[info.id] ?? {}
  const changed: string[] = []

  // opencode requires both `context` and `output` when a limit object is set.
  // `output: 0` keeps opencode's own output-token fallback.
  if (typeof info.context === "number" && info.context > 0 && entry.limit?.context == null) {
    entry.limit = { context: info.context, output: entry.limit?.output ?? 0 }
    changed.push(`limit.context=${info.context}`)
  }

  // Numeric temperature is not supported at the model level in opencode; the
  // model-level flag is a boolean capability. We only advertise support.
  if (info.params.temperature != null && entry.temperature == null) {
    entry.temperature = true
    changed.push("temperature")
  }

  if (options.capabilities) {
    if (info.capabilities.includes("tools") && entry.tool_call == null) {
      entry.tool_call = true
      changed.push("tool_call")
    }

    if (info.capabilities.includes("thinking") && entry.reasoning == null) {
      entry.reasoning = true
      changed.push("reasoning")
    }

    if (info.capabilities.includes("vision")) {
      const input = new Set<string>(Array.isArray(entry.modalities?.input) ? entry.modalities.input : ["text"])
      if (!input.has("image")) {
        input.add("image")
        entry.modalities = { ...(entry.modalities ?? {}), input: [...input] }
        changed.push("modalities.input+=image")
      }
    }
  }

  models[info.id] = entry
  return { id: info.id, changed, context: info.context }
}

/** Merge a batch of detected models into a provider's models map. */
export function mergeModels(
  models: Record<string, any>,
  infos: OsaurusModelInfo[],
  options: MergeOptions = {},
): MergeOutcome[] {
  return infos.map((info) => mergeModelInfo(models, info, options))
}
