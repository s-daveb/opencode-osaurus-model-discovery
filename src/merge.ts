import type { Model } from "@opencode/plugin"
import {
  DEFAULT_CONTEXT_LIMIT,
  SAMPLING_KEYS,
  type OsaurusDiscoveryOptions,
  type OsaurusModelInfo,
  type OsaurusSamplingParams,
} from "./types.js"
import type { UserLimits } from "./userconfig.js"
import type { VariantSpec } from "./mlx.js"

export interface MergeOptions {
  /** Derive capability flags from `/show`. Default: false. */
  capabilities?: boolean
  /** Keep an existing `limit.context` instead of refreshing it. Default: false. */
  preserveContext?: boolean
  /** Push discovered sampling params into the model request `body`. Default: true. */
  sampling?: boolean
  /**
   * `limit.context` values the user wrote in an opencode config file, keyed by
   * `<providerID>/<modelID>`. Discovery never overwrites these.
   */
  userLimits?: UserLimits
  /** Variants derived from local MLX chat templates, keyed by lowercased model id. */
  localVariants?: ReadonlyMap<string, VariantSpec[]>
}

/** The fields discovery wants to write onto a model. */
export interface ModelPatch {
  limit?: { context: number }
  capabilities?: Model.Capabilities
  /** Sampling values to merge into the model request `body`. */
  sampling?: OsaurusSamplingParams
  /** Chat-template variants from a local MLX model folder. */
  variants?: VariantSpec[]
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
export function patchFor(info: OsaurusModelInfo, options: MergeOptions = {}, providerID?: string): ModelPatch {
  const patch: ModelPatch = {}

  // `preserveContext` means "leave limits alone". opencode materialises every
  // model with a default `limit.context`, so a value the user wrote by hand is
  // indistinguishable from that default — the only safe reading of the option
  // is to not write limits at all.
  //
  // A `limit.context` the user wrote in a config file is detected separately
  // (see userconfig.ts) and always wins over the server value.
  const userLimit =
    providerID !== undefined ? options.userLimits?.get(`${providerID}/${info.id}`) : undefined
  if (!options.preserveContext && userLimit === undefined && typeof info.context === "number" && info.context > 0) {
    patch.limit = { context: info.context }
  }

  if (options.capabilities === true) {
    patch.capabilities = capabilitiesOf(info, true)
  }

  // Sampling values are explicit every request: neither the server's defaults
  // nor opencode's request shaping is trusted to line up on its own.
  if (options.sampling === true) {
    const sampling: OsaurusSamplingParams = {}
    for (const key of SAMPLING_KEYS) {
      const value = info.params[key]
      if (typeof value === "number" && Number.isFinite(value)) sampling[key] = value
    }
    if (Object.keys(sampling).length > 0) patch.sampling = sampling
  }

  const variants = options.localVariants?.get(info.id.toLowerCase())
  if (variants && variants.length > 0) patch.variants = variants

  return patch
}

function sameBody(left: unknown, right: VariantSpec): boolean {
  return JSON.stringify((left as { body?: unknown })?.body) === JSON.stringify(right.body)
}

/**
 * Apply a patch onto an existing model entry.
 *
 * `providerBody` is the provider-scope request `body` from the config. Model
 * values override provider values at request time, so writing a key the user
 * already set at either scope would silently override their configuration —
 * those keys are skipped instead.
 *
 * `written` is what discovery wrote on a previous pass for this model. A value
 * that still matches it is discovery's own and may be refreshed; a different
 * value is the user's and is left alone. Without this, a replay would mistake
 * discovery's own output for user configuration and freeze stale params.
 *
 * Variants follow the same rule, keyed by id: a missing id is added, and an id
 * in `writtenVariants` (discovery's from a previous pass) may be refreshed. A
 * user-declared variant with the same id is never replaced.
 */
export function applyPatch(
  model: Record<string, any>,
  patch: ModelPatch,
  providerBody?: Record<string, unknown>,
  written?: Record<string, number>,
  writtenVariants?: readonly string[],
): string[] {
  const changed: string[] = []

  if (patch.limit && typeof patch.limit.context === "number") {
    model.limit = { ...model.limit, context: patch.limit.context }
    changed.push(`limit.context=${patch.limit.context}`)
  }

  if (patch.variants && patch.variants.length > 0) {
    let next = Array.isArray(model.variants) ? [...model.variants] : []
    let touched = false
    // Earlier releases named the thinking switch `thinking` / `no-thinking`.
    // Those entries were written by discovery, so they are replaced rather
    // than left behind as if the user had declared them.
    const before = next.length
    next = next.filter((existing) => !(LEGACY_THINKING_IDS.includes(existing?.id as string) && isThinkingSwitch(existing)))
    if (next.length !== before) touched = true
    for (const variant of patch.variants) {
      const index = next.findIndex((existing) => existing?.id === variant.id)
      if (index === -1) {
        next.push({ id: variant.id, body: variant.body })
        touched = true
        changed.push(`variant=${variant.id}`)
      } else if (writtenVariants?.includes(variant.id) && !sameBody(next[index], variant)) {
        next[index] = { id: variant.id, body: variant.body }
        touched = true
        changed.push(`variant=${variant.id}`)
      }
    }
    if (touched) model.variants = next
  }

  if (patch.sampling) {
    const body = (model.body ?? {}) as Record<string, unknown>
    const write: Record<string, number> = {}
    for (const [key, value] of Object.entries(patch.sampling)) {
      if (typeof value !== "number") continue
      if (body[key] === value) continue
      // A provider-scope value is inherited at request time; a model-scope
      // write would shadow it, so it always wins.
      if (providerBody?.[key] !== undefined) continue
      // A model-scope value is the user's unless it is exactly what discovery
      // wrote on the previous pass.
      if (body[key] !== undefined && written?.[key] !== body[key]) continue
      write[key] = value
    }
    if (Object.keys(write).length > 0) {
      model.body = { ...body, ...write }
      for (const [key, value] of Object.entries(write)) changed.push(`body.${key}=${value}`)
    }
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

const LEGACY_THINKING_IDS = ["thinking", "no-thinking"]

function isThinkingSwitch(variant: { body?: unknown } | undefined): boolean {
  const kwargs = (variant?.body as { chat_template_kwargs?: Record<string, unknown> } | undefined)?.chat_template_kwargs
  return !!kwargs && typeof kwargs.enable_thinking === "boolean"
}

/**
 * Ids of the variants discovery holds on a model after `applyPatch`.
 *
 * Only ids whose body matches discovery's own value count, so a user-declared
 * variant with the same id is never claimed as discovery's on replay.
 */
export function variantIdsWritten(model: Record<string, any>, patch: ModelPatch): string[] {
  const held: Array<{ id?: string; body?: unknown }> = Array.isArray(model.variants) ? model.variants : []
  return (patch.variants ?? [])
    .filter((variant) => held.some((existing) => existing?.id === variant.id && sameBody(existing, variant)))
    .map((variant) => variant.id)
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
  providerID?: string,
): Map<string, ModelPatch> {
  const patches = new Map<string, ModelPatch>()
  for (const info of infos) patches.set(info.id, patchFor(info, options, providerID))
  return patches
}

/** Map plugin options onto merge options. */
export function mergeOptionsOf(options: OsaurusDiscoveryOptions): MergeOptions {
  return {
    capabilities: options.capabilities === true,
    preserveContext: options.preserveContext === true,
    sampling: options.sampling !== false,
  }
}

/** Re-exported for callers that want opencode's own default. */
export { DEFAULT_CONTEXT_LIMIT }
