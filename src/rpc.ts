import { Rpc } from "@opencode/plugin/rpc"

/**
 * The server -> TUI report channel, as a plugin RPC.
 *
 * My first channel was plugin storage: the server wrote the report with
 * `ctx.storage.set` and the TUI read it with `storage.store`. It never worked,
 * because the two sides do not share a store — the server's `ctx.storage` backs
 * onto a database `kv` table namespaced by plugin id, while the TUI's
 * `storage.store` writes JSON files under `<data>/tui/<key>.json`. Two
 * different backends behind one name, and the report landed in the one the TUI
 * never reads. The RPC exists precisely to cross between the server and a
 * client, so it is the right primitive.
 *
 * A method is not needed: the command already runs server-side. The TUI needs
 * one event, `report`, emitted when a command's report is ready.
 */

export const OsaurusReport = Rpc.define({
  id: "osaurus-model-discovery",
  // Events-only: the command already runs server-side, so no method is needed.
  methods: {},
  events: {
    report: {
      schema: {
        type: "object",
        properties: {
          sessionID: { type: "string" },
          seq: { type: "number" },
          text: { type: "string" },
          title: { type: "string" },
          at: { type: "string" },
        },
        required: ["sessionID", "seq", "text", "title", "at"],
        additionalProperties: false,
      },
    },
  },
})
