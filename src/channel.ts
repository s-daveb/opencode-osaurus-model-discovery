/**
 * The server -> TUI report channel.
 *
 * The server plugin runs the `/osaurus-*` commands, but it cannot render a
 * proper transcript row: its `ctx.session` deliberately excludes `shell`, and
 * its `ctx.shell` is a hook-only domain, so the only output primitive it has is
 * a `synthetic` notice. A notice is drawn as a detached grey block, which is
 * exactly the cosmetic problem this channel exists to fix.
 *
 * The TUI plugin *can* post a shell row (`context.client.session.shell`), and a
 * shell row interleaves in transcript order. So the two halves split the work:
 * the server keeps running the command and hands the rendered text over, and the
 * TUI renders it as a shell row.
 *
 * Plugin storage is the handoff. It is durable and live-synced across the
 * server and every running TUI, so no IPC, no temp file, and no polling loop is
 * needed: the server writes, the TUI observes.
 */

/** Prefix every key in this channel shares, so the TUI can scan one namespace. */
export const REPORT_KEY_PREFIX = "osaurus-model-discovery.report"

/**
 * The single storage key holding every session's latest report.
 *
 * The server writes a {@link ReportChannelMap} here and the TUI reads it with
 * `storage.store`, which binds one key to one JSON object. A per-session key
 * would force the TUI to know every session up front; one map lets it observe
 * all of them at once.
 *
 * The key is validated by opencode as a single storage segment matching
 * `^[a-zA-Z0-9][a-zA-Z0-9._-]*$`, so it uses dots and dashes: a colon is
 * rejected outright and the plugin fails to load.
 */
export const REPORT_KEY = `${REPORT_KEY_PREFIX}.all`

/**
 * A report published by the server, ready for the TUI to render.
 *
 * `seq` is a monotonically increasing counter. The TUI keeps the last sequence
 * it rendered and ignores anything it has already shown, which matters because
 * storage updates can replay and because several TUI instances may be
 * observing the same key.
 */
export interface ReportChannelEntry {
  /** The session the report belongs to, so the TUI posts into the right one. */
  readonly sessionID: string
  /** Monotonic per-session counter; the TUI renders only entries newer than the last it saw. */
  readonly seq: number
  /** The rendered table, exactly as `renderDiscovery` / `renderInfo` produced it. */
  readonly text: string
  /** A short human label, used as the shell command's displayed line. */
  readonly title: string
  /** ISO timestamp the report was produced. */
  readonly at: string
}

/** Every session's latest report, keyed by session ID. This is what lives at {@link REPORT_KEY}. */
export type ReportChannelMap = Record<string, ReportChannelEntry>

/**
 * True when `value` has the shape of a {@link ReportChannelEntry}.
 *
 * Storage is shared, versioned state, so a value read back is untrusted: it may
 * have been written by an older plugin build or hand-edited. Validating here
 * keeps a malformed entry from crashing the TUI.
 */
export function isReportChannelEntry(value: unknown): value is ReportChannelEntry {
  if (!value || typeof value !== "object") return false
  const entry = value as Partial<Record<keyof ReportChannelEntry, unknown>>
  return (
    typeof entry.sessionID === "string" &&
    typeof entry.seq === "number" &&
    typeof entry.text === "string" &&
    typeof entry.title === "string" &&
    typeof entry.at === "string"
  )
}

/**
 * True when `value` has the shape of a {@link ReportChannelMap}.
 *
 * Entries that fail {@link isReportChannelEntry} are dropped rather than
 * rejecting the whole map, so one bad entry cannot hide the rest.
 */
export function isReportChannelMap(value: unknown): value is ReportChannelMap {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false
  return Object.values(value as Record<string, unknown>).every(isReportChannelEntry)
}
