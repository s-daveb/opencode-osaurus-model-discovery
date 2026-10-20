import { define } from "@opencode/plugin/tui/plugin"
import { isReportChannelEntry, type ReportChannelEntry } from "./channel.js"
import { OsaurusReport } from "./rpc.js"

/**
 * CLI (TUI) plugin for osaurus-model-discovery — the rendering half.
 *
 * The server plugin owns the `/osaurus-*` commands and produces their text, but
 * it cannot render a shell row: its `ctx.session` excludes `shell` and its
 * `ctx.shell` is hook-only, so its only output primitive is a `synthetic`
 * notice, which the chat draws as a detached grey block. The TUI context carries
 * the full client whose `session.shell()` posts a real shell row that
 * interleaves in transcript order.
 *
 * So this plugin subscribes to the server's `report` event over the plugin RPC
 * and posts each report as a shell row into the session the command was invoked
 * from. See ./rpc.ts for the wire shape and ./channel.ts for the payload.
 */

/** Shell rows echo the command; keep it a stable, readable one-liner. */
function shellCommandFor(entry: ReportChannelEntry): string {
  // The report is arbitrary text, so it is carried as base64 rather than
  // interpolated into the command line. That keeps the row's displayed command
  // tidy and avoids quoting or escaping the table's newlines and quotes.
  const encoded = Buffer.from(entry.text, "utf8").toString("base64")
  return `echo ${encoded} | base64 -d`
}

export default define({
  id: "osaurus-model-discovery.tui",

  setup(context) {
    /** Highest sequence already rendered, per session, so replays do not duplicate rows. */
    const rendered = new Map<string, number>()

    const publish = async (entry: ReportChannelEntry): Promise<void> => {
      const seen = rendered.get(entry.sessionID) ?? 0
      if (entry.seq <= seen) return

      // Render into the session the report was produced for. A command runs
      // against the session it was invoked from, so this normally matches the
      // open one; if the user has since switched sessions, the row would appear
      // in the wrong transcript, so it is dropped instead.
      const route = context.ui.router.current()
      if (route.type !== "session" || route.sessionID !== entry.sessionID) return

      rendered.set(entry.sessionID, entry.seq)
      await context.client.session.shell({
        sessionID: entry.sessionID,
        command: shellCommandFor(entry),
      })
    }

    const reports = context.client.rpc(OsaurusReport)
    const unsubscribe = reports.events.on("report", (event) => {
      const payload = (event as { data?: unknown }).data
      if (!isReportChannelEntry(payload)) return
      void publish(payload)
    })

    return () => unsubscribe()
  },
})
