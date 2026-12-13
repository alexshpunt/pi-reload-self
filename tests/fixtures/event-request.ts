import { appendFileSync, existsSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { randomUUID } from "node:crypto";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";

/** A separate extension acts as the caller, including in the freshly loaded runtime. */
export default function eventRequester(pi: ExtensionAPI): void {
  const directory = process.env.RELOAD_EVENT_DIRECTORY!;
  const scenario = process.env.RELOAD_EVENT_SCENARIO!;
  const armed = join(directory, "armed");
  if (existsSync(armed)) throw new Error("event-fixture-broken-startup");
  // The startup probe loads the same extensions in an RPC child. Only the
  // interactive requester should emit events or write lifecycle records.
  if (process.argv.includes("--mode") && process.argv.includes("rpc")) return;

  const runtime = randomUUID();
  const record = (data: object) => appendFileSync(join(directory, "events.jsonl"), JSON.stringify({ runtime, ...data }) + "\n");
  let context: ExtensionContext | undefined;
  const unsubscribe = pi.events.on("pi-reload-self:outcome", outcome => record({ type: "outcome", outcome }));
  pi.on("session_shutdown", () => unsubscribe());
  const request = () => {
    let inEmit = true;
    pi.events.emit("pi-reload-self:request", {
      requestId: "fixture-request",
      accept: () => record({ type: "accept", synchronous: inEmit }),
      reply: (reply: unknown) => record({ type: "reply", reply }),
    });
    inEmit = false;
    record({ type: "emit-returned" });
  };
  pi.on("session_start", (event, ctx) => {
    context = ctx;
    record({ type: "start", reason: event.reason, sessionId: ctx.sessionManager.getSessionId(), branch: ctx.sessionManager.getBranch() });
    if (event.reason !== "reload" && scenario !== "busy") {
      if (scenario === "blocked") writeFileSync(armed, "armed");
      setTimeout(request, 50);
    }
  });
  pi.on("agent_start", () => record({ type: "agent-start" }));
  pi.on("agent_end", () => record({ type: "agent-end" }));
  pi.on("agent_settled", () => record({ type: "settled", branch: context!.sessionManager.getBranch() }));
  pi.registerTool({
    name: "event_reload_request", label: "Request reload", description: "Request a reload during an active turn.",
    parameters: Type.Object({}),
    async execute() {
      request();
      return { content: [{ type: "text", text: "Request sent; the current turn can complete." }], details: {} };
    },
  });
}
