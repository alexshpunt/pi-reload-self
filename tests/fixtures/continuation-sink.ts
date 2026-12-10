import { appendFileSync } from "node:fs";
import { join } from "node:path";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

export default function continuationSink(pi: ExtensionAPI): void {
  const records = join(process.env.PROBE_RECORD_DIR!, "reload-events.jsonl");
  pi.on("session_start", (event, ctx) => {
    appendFileSync(records, JSON.stringify({
      type: "start", pid: process.pid, sessionId: ctx.sessionManager.getSessionId(),
      cwd: ctx.cwd, reason: event.reason,
    }) + "\n");
  });
  pi.on("before_agent_start", (event, ctx) => {
    if (event.messageType !== "custom" || event.message.customType !== "pi-reload-self-continuation") return;
    appendFileSync(records, JSON.stringify({
      type: "continuation", pid: process.pid, sessionId: ctx.sessionManager.getSessionId(),
      text: event.message.content, source: event.messageType,
    }) + "\n");
  });
  pi.on("turn_start", (_event, ctx) => ctx.abort());
}
