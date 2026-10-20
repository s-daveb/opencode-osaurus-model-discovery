import type { ProviderScanSummary } from "./enhance.js"
import { SAMPLING_KEYS, type OsaurusModelInfo } from "./types.js"

/** The subset of opencode's `Model.Info` the report reads. */
export interface EffectiveModel {
  id: string
  providerID: string
  limit?: { context?: number; input?: number; output?: number }
  /** Request-body overrides merged into every call. */
  body?: Record<string, unknown>
}

export interface ReportState {
  /** One entry per provider we attempted, successful or not. */
  scanned: readonly ProviderScanSummary[]
  /** What `/models` + `/show` returned, keyed by provider ID. */
  discovered: Map<string, OsaurusModelInfo[]>
  /** `"<providerID>/<modelID>"` for models discovery had to create. */
  added: ReadonlySet<string>
  /** `<providerID>/<modelID>` -> the `limit.context` discovery wrote, if any. */
  appliedContext?: ReadonlyMap<string, number>
  /** When the scan finished, for the report header. */
  scannedAt?: Date
}

const MISSING = "-"

/**
 * Render a left-aligned fixed-width table inside a fenced block.
 *
 * The chat renders a fenced block monospaced, so the column padding actually
 * lines up. Proportional text would leave every row after the first ragged.
 */
function table(headers: readonly string[], rows: readonly (readonly string[])[]): string {
  const widths = headers.map((header, column) =>
    Math.max(header.length, ...rows.map((row) => (row[column] ?? "").length), 0),
  )
  const render = (cells: readonly string[]) =>
    cells
      .map((cell, column) => (cell ?? "").padEnd(widths[column]))
      .join("  ")
      .trimEnd()
  const body = [render(headers), widths.map((width) => "-".repeat(width)).join("  "), ...rows.map(render)].join("\n")
  return ["```", body, "```"].join("\n")
}

function num(value: number | undefined | null): string {
  return typeof value === "number" && Number.isFinite(value) ? String(value) : MISSING
}

function when(scannedAt: Date | undefined): string {
  return scannedAt ? ` — scanned ${scannedAt.toISOString()}` : ""
}

/** `temp=0.7 top_p=0.95 top_k=20` for whatever sampling the body carries. */
function sampling(body: Record<string, unknown> | undefined): string {
  if (!body) return MISSING
  const parts: string[] = []
  for (const key of SAMPLING_KEYS) {
    const value = body[key]
    if (typeof value === "number" && Number.isFinite(value)) {
      parts.push(`${key === "temperature" ? "temp" : key}=${value}`)
    }
  }
  return parts.join(" ") || MISSING
}

function providerHeading(summary: ProviderScanSummary): string {
  if (summary.error) return `=== ${summary.provider}  ${summary.baseURL}  FAILED: ${summary.error} ===`
  return `=== ${summary.provider}  ${summary.baseURL}  ${summary.modelCount} models / ${summary.contextsFound} contexts ===`
}

/**
 * What the plugin detected: every provider it tried, what `/models` listed,
 * and what `/show` reported for each model.
 */
export function renderDiscovery(state: ReportState): string {
  const lines: string[] = [`Osaurus model discovery${when(state.scannedAt)}`, ""]

  if (state.scanned.length === 0) {
    lines.push("No Osaurus-backed providers were found, so nothing was scanned.")
    lines.push("")
    lines.push("A provider qualifies when its baseURL host ends in .local or .agent.osaurus.ai, its")
    lines.push("port is in autoDetectPorts (default [1337]), or settings.osaurus is true.")
    return lines.join("\n")
  }

  let totalModels = 0
  let totalContexts = 0
  let failed = 0

  for (const summary of [...state.scanned].sort((a, b) => a.provider.localeCompare(b.provider))) {
    lines.push(providerHeading(summary))
    lines.push("")

    if (summary.error) {
      failed++
      lines.push("  no models could be read from this host")
      lines.push("")
      continue
    }

    const infos = state.discovered.get(summary.provider) ?? []
    totalModels += infos.length
    totalContexts += infos.filter((info) => typeof info.context === "number").length

    lines.push(
      table(
        ["model", "context", "temperature", "top_p", "top_k", "capabilities"],
        [...infos]
          .sort((a, b) => a.id.localeCompare(b.id))
          .map((info) => [
            info.id,
            num(info.context),
            num(info.params.temperature),
            num(info.params.top_p),
            num(info.params.top_k),
            info.capabilities.join(",") || MISSING,
          ]),
      ),
    )
    lines.push("")
  }

  lines.push(
    `${state.scanned.length} provider(s) attempted, ${totalModels} model(s) detected, ${totalContexts} with a context.` +
      (failed > 0 ? ` ${failed} failed.` : ""),
  )
  return lines.join("\n")
}

/**
 * What opencode actually holds after discovery, and how each value got there.
 *
 * Disabled models are absent from opencode's model list entirely, so detected
 * models with no row here are reported as unavailable rather than dropped.
 */
export function renderInfo(state: ReportState, models: readonly EffectiveModel[]): string {
  const lines: string[] = [`Osaurus models in opencode${when(state.scannedAt)}`, ""]

  if (models.length === 0) {
    lines.push("opencode reports no models. Check that the provider is allowed by a `provider.use` policy.")
    return lines.join("\n")
  }

  const osaurus = new Set<string>()
  for (const [providerID, infos] of state.discovered) for (const info of infos) osaurus.add(`${providerID}/${info.id}`)

  const detectedContext = new Map<string, number>()
  for (const [providerID, infos] of state.discovered) {
    for (const info of infos) {
      if (typeof info.context === "number") detectedContext.set(`${providerID}/${info.id}`, info.context)
    }
  }

  const rows: string[][] = []
  const unavailable: string[] = []
  let added = 0
  let configured = 0

  const sorted = [...models].sort((a, b) => a.providerID.localeCompare(b.providerID) || a.id.localeCompare(b.id))

  for (const model of sorted) {
    const key = `${model.providerID}/${model.id}`
    if (!osaurus.has(key)) continue

    const detected = detectedContext.get(key)
    const effective = model.limit?.context
    const isAdded = state.added.has(key)
    if (isAdded) added++
    else configured++

    // What discovery meant the context to be. When the state carries the
    // applied map, a model absent from it was left alone (the user wrote the
    // limit), so there is nothing to drift from.
    const intended = state.appliedContext ? state.appliedContext.get(key) : detected
    // A mismatch here means discovery wrote something other than it read.
    const drifted = intended != null && effective != null && intended !== effective
    const state_ = drifted ? "MISMATCH" : isAdded ? "added by discovery" : "declared in config"

    rows.push([
      model.providerID,
      model.id,
      num(effective),
      num(model.limit?.output),
      sampling(model.body),
      state_,
    ])
  }

  // Detected but not present in opencode's list: disabled, or filtered out.
  for (const key of osaurus) {
    const [providerID, modelID] = key.split("/")
    if (rows.some((row) => row[0] === providerID && row[1] === modelID)) continue
    unavailable.push(`${providerID}/${modelID}`)
  }

  if (rows.length === 0) {
    lines.push("None of the detected models are currently available in opencode.")
  } else {
    lines.push(table(["provider", "model", "limit.context", "limit.output", "sampling", "state"], rows))
  }

  lines.push("")
  lines.push(`${rows.length} model(s): ${added} added by discovery, ${configured} declared in config.`)

  if (unavailable.length > 0) {
    lines.push("")
    lines.push(`Detected but not available (${unavailable.length}):`)
    for (const key of unavailable.sort()) lines.push(`  ${key}`)
  }

  const drift = rows.filter((row) => row[5] === "MISMATCH")
  if (drift.length > 0) {
    lines.push("")
    lines.push(`MISMATCH: ${drift.length} model(s) hold a context that differs from what /show reported.`)
  }

  lines.push("")
  lines.push("limit.context comes from the host's /show response unless the config sets one.")
  lines.push("limit.output is opencode's own default (32000) and is never discovered from Osaurus.")
  lines.push("sampling holds the temperature/top_p/top_k pushed into each model body from /show.")
  lines.push("A value already set in the config is never overwritten.")
  return lines.join("\n")
}
