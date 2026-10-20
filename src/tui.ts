import { mkdir, writeFile } from "node:fs/promises"
import { dirname } from "node:path"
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
 * from. The row's command reads the report from a scratch file rather than
 * carrying the text on the command line, so the transcript shows a short,
 * readable line instead of a blob of base64. See ./rpc.ts for the wire shape and
 * ./channel.ts for the payload.
 */

/**
 * The report is written here just before its row is posted. The file is
 * overwritten on every report, so at most one report of text exists at a time;
 * the transcript stores each row's output at execution time, so later
 * overwrites cannot alter previously rendered rows.
 */
const reportPath = "/tmp/opencode/osaurus-report.txt"

/**
 * The shell row's command: read the file just written. The text never sits on
 * the command line, so the displayed row stays a short, readable `cat`.
 * If the file cannot be written (read-only tmp, exotic sandbox), fall back to
 * carrying the text as base64 on the command line so the report still renders.
 */
async function shellCommandFor(entry: ReportChannelEntry): Promise<string> {
  try {
    await mkdir(dirname(reportPath), { recursive: true })
    await writeFile(reportPath, entry.text)
    return `cat ${reportPath}`
  } catch {
    const encoded = Buffer.from(entry.text, "utf8").toString("base64")
    return `echo ${encoded} | base64 -d`
  }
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
        command: await shellCommandFor(entry),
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
