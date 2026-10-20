/**
 * The payload the server hands the TUI when a `/osaurus-*` command finishes.
 *
 * The server plugin runs the commands, but it cannot render a proper transcript
 * row: its `ctx.session` deliberately excludes `shell`, and its `ctx.shell` is a
 * hook-only domain, so the only output primitive it has is a `synthetic` notice.
 * A notice is drawn as a detached grey block, which is the cosmetic problem this
 * channel exists to fix.
 *
 * The TUI plugin *can* post a shell row (`context.client.session.shell`), and a
 * shell row interleaves in transcript order. So the two halves split the work:
 * the server runs the command and emits the rendered text over RPC, and the TUI
 * renders it as a shell row. See ./rpc.ts for the wire shape.
 */

/** The RPC id. Events arrive at clients prefixed as `rpc.<id>.<event>`. */
export const RPC_ID = "osaurus-model-discovery"

/**
 * A report published by the server, ready for the TUI to render.
 *
 * `seq` is a monotonically increasing per-session counter. Events are
 * live-only, so an emitted report is normally delivered exactly once, but the
 * sequence still guards the delivery: two TUI instances can sit on the same
 * session and both receive the event, and the rendered sequence is what keeps
 * both halves from writing a duplicate row.
 */
export interface ReportChannelEntry {
  /** The session the report belongs to, so the TUI posts into the right one. */
  readonly sessionID: string
  /** Monotonic per-session counter; the TUI renders only entries newer than the last it saw. */
  readonly seq: number
  /** The rendered table, exactly as `renderDiscovery` / `renderInfo` produced it (fences stripped). */
  readonly text: string
  /** The command that produced the report, shown when delivery fails. */
  readonly title: string
  /** ISO timestamp the report was produced. */
  readonly at: string
}

/**
 * True when `value` has the shape of a {@link ReportChannelEntry}.
 *
 * The payload crosses a process boundary and is validated by opencode's RPC
 * schema on both ends, but the TUI narrows an `unknown` event payload before
 * touching it, so a malformed entry cannot crash the TUI.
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
