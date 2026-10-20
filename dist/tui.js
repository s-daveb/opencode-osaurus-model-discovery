// src/tui.ts
import { mkdir, writeFile } from "node:fs/promises";
import { dirname } from "node:path";
import { define } from "@opencode/plugin/tui/plugin";

// src/channel.ts
function isReportChannelEntry(value) {
  if (!value || typeof value !== "object")
    return false;
  const entry = value;
  return typeof entry.sessionID === "string" && typeof entry.seq === "number" && typeof entry.text === "string" && typeof entry.title === "string" && typeof entry.at === "string";
}

// src/rpc.ts
import { Rpc } from "@opencode/plugin/rpc";
var OsaurusReport = Rpc.define({
  id: "osaurus-model-discovery",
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
          at: { type: "string" }
        },
        required: ["sessionID", "seq", "text", "title", "at"],
        additionalProperties: false
      }
    }
  }
});

// src/tui.ts
var reportPath = "/tmp/opencode/osaurus-report.txt";
async function shellCommandFor(entry) {
  try {
    await mkdir(dirname(reportPath), { recursive: true });
    await writeFile(reportPath, entry.text);
    return `cat ${reportPath}`;
  } catch {
    const encoded = Buffer.from(entry.text, "utf8").toString("base64");
    return `echo ${encoded} | base64 -d`;
  }
}
var tui_default = define({
  id: "osaurus-model-discovery.tui",
  setup(context) {
    const rendered = new Map;
    const publish = async (entry) => {
      const seen = rendered.get(entry.sessionID) ?? 0;
      if (entry.seq <= seen)
        return;
      const route = context.ui.router.current();
      if (route.type !== "session" || route.sessionID !== entry.sessionID)
        return;
      rendered.set(entry.sessionID, entry.seq);
      await context.client.session.shell({
        sessionID: entry.sessionID,
        command: await shellCommandFor(entry)
      });
    };
    const reports = context.client.rpc(OsaurusReport);
    const unsubscribe = reports.events.on("report", (event) => {
      const payload = event.data;
      if (!isReportChannelEntry(payload))
        return;
      publish(payload);
    });
    return () => unsubscribe();
  }
});
export {
  tui_default as default
};
