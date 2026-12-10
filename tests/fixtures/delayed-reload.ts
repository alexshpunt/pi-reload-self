import { appendFileSync } from "node:fs";
import { join } from "node:path";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";

import { registerReloadSelf } from "../../src/index.ts";

/** Exercise real command dispatch, nested execution and runtime replacement with a controlled startup gate. */
export default async function delayedReloadFixture(pi: ExtensionAPI): Promise<void> {
  let checks = 0;
  await registerReloadSelf(pi, async ctx => {
    const ok = ++checks === 1 || process.env.RELOAD_DELAYED_CASE !== "blocked";
    return { ok, cwd: ctx.cwd, reason: ok ? "ready" : "startup-error", diagnostics: ok ? [] : ["delayed-probe-diagnostic-marker"] };
  });
  const record = (data: unknown) => appendFileSync(join(process.env.RELOAD_RECORD_DIR!, "events.jsonl"), JSON.stringify(data) + "\n");
  pi.on("session_start", (event, ctx) => record({ type: "start", reason: event.reason, sessionId: ctx.sessionManager.getSessionId() }));
  pi.on("input", event => { record({ type: "input", text: event.text }); });
  pi.on("before_agent_start", event => {
    record({ type: "before_agent_start", messageType: event.messageType });
  });
  pi.on("agent_start", () => record({ type: "agent_start" }));
  pi.registerTool({
    name: "nested_reload", label: "Nested reload", description: "Call the reload tool through the real nested execution API.",
    parameters: Type.Object({}),
    async execute(_id, _params, signal, _update, ctx) {
      const outcome = await ctx.executeTool("reload_pi", {
        next_action: "CONTINUATION_EXACT_TEXT",
      }, { signal });
      return { ...outcome.result, isError: outcome.isError };
    },
  });
}
