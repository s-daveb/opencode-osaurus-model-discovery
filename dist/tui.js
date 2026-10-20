// src/tui.ts
import { define } from "@opencode/plugin/tui/plugin";

// src/channel.ts
var REPORT_KEY_PREFIX = "osaurus-model-discovery.report";
var REPORT_KEY = `${REPORT_KEY_PREFIX}.all`;
function isReportChannelEntry(value) {
  if (!value || typeof value !== "object")
    return false;
  const entry = value;
  return typeof entry.sessionID === "string" && typeof entry.seq === "number" && typeof entry.text === "string" && typeof entry.title === "string" && typeof entry.at === "string";
}

// src/tui.ts
function shellCommandFor(entry) {
  const encoded = Buffer.from(entry.text, "utf8").toString("base64");
  return `echo ${encoded} | base64 -d`;
}
var tui_default = define({
  id: "osaurus-model-discovery.tui",
  setup(context) {
    const [reports] = context.storage.store(REPORT_KEY, {
      initial: {}
    });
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
        command: shellCommandFor(entry)
      });
    };
    context.keymap.layer(() => {
      for (const value of Object.values(reports)) {
        if (!isReportChannelEntry(value))
          continue;
        publish(value);
      }
      return { mode: "global", commands: [] };
    });
  }
});
export {
  tui_default as default
};
