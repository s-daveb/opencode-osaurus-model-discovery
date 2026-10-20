import { define } from "@opencode/plugin/tui/plugin"
import { isReportChannelEntry, REPORT_KEY, type ReportChannelEntry } from "./channel.js"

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
 * So this plugin watches the report channel in plugin storage and, when the
 * server publishes a report for the currently open session, posts it as a shell
 * row. See ../src/channel.ts for the handoff contract.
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
    // Durable, live-synced storage shared with the server plugin. The store is a
    // Solid store, so reading an entry inside a reactive computation re-runs that
    // computation when the server writes a newer report.
    const [reports] = context.storage.store<Record<string, ReportChannelEntry>>(REPORT_KEY, {
      initial: {},
    })

    /** Highest sequence already rendered, per session, so replays do not duplicate rows. */
    const rendered = new Map<string, number>()

    const publish = async (entry: ReportChannelEntry): Promise<void> => {
      const seen = rendered.get(entry.sessionID) ?? 0
      if (entry.seq <= seen) return

      // The user may be in a different session than the report's. Only render
      // into the session the report was produced for; a command runs against the
      // session it was invoked from, so this normally matches.
      const route = context.ui.router.current()
      if (route.type !== "session" || route.sessionID !== entry.sessionID) return

      rendered.set(entry.sessionID, entry.seq)
      await context.client.session.shell({
        sessionID: entry.sessionID,
        command: shellCommandFor(entry),
      })
    }

    // A keymap layer factory runs reactively, so reading the store here
    // subscribes this computation to server writes. The layer itself carries no
    // commands: it exists only to hold the reactive watch alive for the plugin's
    // lifetime, which is what makes the shell row appear without the user having
    // to invoke a second command.
    context.keymap.layer(() => {
      for (const value of Object.values(reports)) {
        if (!isReportChannelEntry(value)) continue
        void publish(value)
      }

      return { mode: "global", commands: [] }
    })
  },
})
