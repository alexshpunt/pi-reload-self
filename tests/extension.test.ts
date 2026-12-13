import assert from "node:assert/strict";
import test from "node:test";
import { createEventBus } from "@earendil-works/pi-coding-agent";

import { registerReloadSelf, type StartupCheck } from "../src/index.ts";
import { encodeReloadPayload } from "../src/payload.ts";
import { clearPendingReloadCommand, takeContinuationPrompt } from "../src/runtime-reload.ts";

interface RegisteredCommand {
  description: string;
  handler: (args: string, ctx: FakeCommandContext) => Promise<void> | void;
}

interface RegisteredTool {
  name: string;
  label: string;
  description: string;
  parameters: unknown;
  execute: (
    toolCallId: string,
    params: { next_action: string },
    signal?: AbortSignal,
    onUpdate?: unknown,
    ctx?: unknown,
  ) => Promise<{ content: Array<{ type: "text"; text: string }>; details: unknown }>;
}

interface FakeCommandContext {
  reload: () => Promise<void>;
  isIdle: () => boolean;
  ui?: { notify: (message: string, level: string) => void };
}

async function loadExtension(check: StartupCheck = async (ctx) => ({
  ok: true, cwd: ctx?.cwd ?? "/session/current", reason: "ready", diagnostics: [],
})) {
  clearPendingReloadCommand();
  takeContinuationPrompt();

  const commands = new Map<string, RegisteredCommand>();
  const tools = new Map<string, RegisteredTool>();
  const sentUserMessages: Array<{
    content: string;
    options?: { deliverAs?: string; expandPromptTemplates?: boolean };
  }> = [];
  const handlers = new Map<string, Array<(...args: never[]) => unknown>>();
  const messages: unknown[] = [];
  const messageOptions: unknown[] = [];
  const entries: Array<{ customType: string; data: any }> = [];
  const sessionManager = {
    getSessionId: () => "fixture-session",
    getLeafId: () => "fixture-anchor",
    getBranch: () => [{ id: "fixture-anchor" }],
  };

  const fakePi = {
    events: createEventBus(),
    registerEntryRenderer() {},
    appendEntry(customType: string, data: any) { entries.push({ customType, data }); },
    sendMessage(message: unknown, options?: unknown) { messages.push(message); messageOptions.push(options); },
    registerCommand(name: string, command: RegisteredCommand) {
      commands.set(name, { ...command, handler: (args, ctx) => command.handler(args, Object.assign({ sessionManager }, ctx)) });
    },
    registerTool(tool: RegisteredTool) {
      const execute = tool.execute;
      tools.set(tool.name, {
        ...tool,
        execute: (id, params, signal) => execute(id, params, signal, undefined, { cwd: "/session/current", sessionManager }),
      });
    },
    sendUserMessage(content: string, options?: { deliverAs?: string; expandPromptTemplates?: boolean }) {
      sentUserMessages.push({ content, options });
    },
    on(name: string, handler: (...args: never[]) => unknown) {
      const existing = handlers.get(name) ?? [];
      existing.push(((event: never, ctx: object) => handler(event, Object.assign({ sessionManager }, ctx) as never)) as never);
      handlers.set(name, existing);
    },
  };

  await registerReloadSelf(fakePi as never, check);

  return { commands, tools, sentUserMessages, handlers, messages, messageOptions, entries };
}

test("registers reload_pi tool and internal command", async () => {
  const { commands, tools } = await loadExtension();

  assert.ok(commands.has("pi-reload-self-run"));
  assert.ok(tools.has("reload_pi"));
  const tool = tools.get("reload_pi")!;
  assert.equal(tool.label, "Reload Pi");
  const schema = tool.parameters as { required: string[]; properties: Record<string, unknown> };
  assert.deepEqual(schema.required, ["next_action"]);
  assert.deepEqual(Object.keys(schema.properties), ["next_action"]);
});

test("tool defers command dispatch until agent_settled and dispatches it once", async () => {
  const { commands, tools, sentUserMessages, handlers } = await loadExtension();
  const tool = tools.get("reload_pi");
  const command = commands.get("pi-reload-self-run");
  const settled = handlers.get("agent_settled")?.[0];
  assert.ok(tool);
  assert.ok(command);
  assert.ok(settled);

  const result = await tool.execute("tool-1", {
    next_action: "  continue after reload  ",
  });
  const duplicate = await tool.execute("tool-2", {
    next_action: "a second continuation must not replace the first",
  });
  assert.deepEqual(duplicate.details, { queued: false, reason: "already-queued" });

  // Tool execution only records pending state; it must not dispatch while the
  // originating agent run is active.
  assert.deepEqual(sentUserMessages, []);
  await settled({} as never, { isIdle: () => false } as never);
  assert.deepEqual(sentUserMessages, []);

  await settled({} as never, { isIdle: () => true } as never);
  const queued = sentUserMessages[0] as {
    content: string;
    options?: { deliverAs?: string; expandPromptTemplates?: boolean };
  };
  assert.equal(sentUserMessages.length, 1);
  assert.match(queued.content, /^\/pi-reload-self-run [A-Za-z0-9_-]+$/);
  assert.deepEqual(queued.options, { deliverAs: "followUp", expandPromptTemplates: true });

  // The settled handler is one-shot for this pending command.
  await settled({} as never, { isIdle: () => true } as never);
  assert.equal(sentUserMessages.length, 1);

  let reloaded = false;
  await command.handler(queued.content, {
    isIdle: () => true,
    reload: async () => {
      reloaded = true;
    },
  });
  assert.equal(reloaded, true);
  assert.match(result.content[0]?.text ?? "", /agent_settled/);
  assert.deepEqual(result.details, { queued: true, reason: "scheduled-after-settled" });
});

test("internal command reports invalid payload without reloading", async () => {
  const { commands, sentUserMessages } = await loadExtension();
  const command = commands.get("pi-reload-self-run");
  assert.ok(command);

  const events: string[] = [];
  const notifications: Array<{ message: string; level: string }> = [];
  await command.handler("not valid !!!", {
    isIdle: () => true,
    reload: async () => {
      events.push("reload");
    },
    ui: {
      notify: (message, level) => {
        notifications.push({ message, level });
      },
    },
  });

  assert.deepEqual(events, []);
  assert.deepEqual(sentUserMessages, []);
  assert.equal(notifications.length, 1);
  assert.match(notifications[0]?.message ?? "", /Invalid reload payload/);
  assert.equal(notifications[0]?.level, "error");
});

test("internal command handles invalid payload when ui is unavailable", async () => {
  const { commands } = await loadExtension();
  const command = commands.get("pi-reload-self-run");
  assert.ok(command);

  await assert.doesNotReject(async () => {
    await command.handler("not valid !!!", {
      isIdle: () => true,
      reload: async () => {
        throw new Error("reload should not run");
      },
    });
  });
});

test("internal command reloads and session_start sends the continuation", async () => {
  const { commands, sentUserMessages, handlers, messages, messageOptions } = await loadExtension();
  const command = commands.get("pi-reload-self-run");
  assert.ok(command);

  const events: string[] = [];
  const payload = encodeReloadPayload({ continuationPrompt: "continue after reload" });
  await command.handler(payload, {
    isIdle: () => true,
    reload: async () => {
      events.push("reload");
    },
  });

  assert.deepEqual(events, ["reload"]);
  assert.deepEqual(sentUserMessages, []);
  await handlers.get("session_start")?.[0]?.({} as never, {} as never);
  assert.deepEqual(sentUserMessages, []);
  assert.deepEqual(messages, [{ customType: "pi-reload-self-continuation", content: "continue after reload", display: true }]);
  assert.deepEqual(messageOptions, [{ triggerTurn: true, deliverAs: "followUp" }]);
  await handlers.get("session_start")?.[0]?.({} as never, {} as never);
  assert.equal(messages.length, 1);
});

test("internal command accepts copied command text", async () => {
  const { commands } = await loadExtension();
  const command = commands.get("pi-reload-self-run");
  assert.ok(command);

  const payload = encodeReloadPayload({ continuationPrompt: "continue after reload" });
  let reloaded = false;
  await command.handler(`/pi-reload-self-run ${payload}`, {
    isIdle: () => true,
    reload: async () => {
      reloaded = true;
    },
  });

  assert.equal(reloaded, true);
});

for (const failByThrowing of [false, true]) {
  test(`failed startup ${failByThrowing ? "exception" : "result"} cannot queue a reload`, async () => {
    const { tools, handlers, sentUserMessages } = await loadExtension(async (ctx) => {
      if (failByThrowing) throw new Error("fixture-probe-error");
      return { ok: false, cwd: ctx.cwd, reason: "startup-error", diagnostics: ["fixture-probe-error"] };
    });
    const result = await tools.get("reload_pi")!.execute("failed", {
      next_action: "must never run",
    });
    assert.equal((result as { isError?: boolean }).isError, true);
    assert.match(result.content[0].text, /fixture-probe-error/);
    assert.match(result.content[0].text, /CWD: \/session\/current/);
    await handlers.get("agent_settled")![0]({} as never, { isIdle: () => true } as never);
    assert.deepEqual(sentUserMessages, []);
  });
}

test("the direct reload command also checks startup and records its failure", async () => {
  const { commands, handlers, sentUserMessages, messages } = await loadExtension(async () => ({
    ok: false, cwd: "/current/session", reason: "timeout", diagnostics: ["fixture-timeout"],
  }));
  let reloads = 0;
  await commands.get("pi-reload-self-run")!.handler(
    encodeReloadPayload({ continuationPrompt: "must never run" }),
    { isIdle: () => true, reload: async () => { reloads += 1; } },
  );
  await handlers.get("session_start")![0]({} as never, {} as never);
  assert.equal(reloads, 0);
  assert.deepEqual(sentUserMessages, []);
  assert.equal(messages.length, 1);
});

test("a second startup failure after settling blocks the previously checked reload", async () => {
  let checks = 0;
  const { commands, tools, handlers, sentUserMessages } = await loadExtension(async (ctx) => ({
    ok: ++checks === 1, cwd: ctx?.cwd ?? "/session/current", reason: checks === 1 ? "ready" : "startup-error",
    diagnostics: checks === 1 ? [] : ["changed-on-disk"],
  }));
  await tools.get("reload_pi")!.execute("checked", {
    next_action: "must never run",
  });
  await handlers.get("agent_settled")![0]({} as never, { isIdle: () => true } as never);
  let reloaded = false;
  await commands.get("pi-reload-self-run")!.handler(sentUserMessages[0].content, {
    isIdle: () => true, reload: async () => { reloaded = true; },
  });
  await handlers.get("session_start")![0]({} as never, {} as never);
  assert.equal(checks, 2);
  assert.equal(reloaded, false);
  assert.equal(sentUserMessages.length, 1);
});

test("session replacement while checking cannot queue the old continuation", async () => {
  let finish!: () => void;
  const { tools, handlers, sentUserMessages } = await loadExtension(async (ctx) => {
    await new Promise<void>((resolve) => { finish = resolve; });
    return { ok: true, cwd: ctx.cwd, reason: "ready", diagnostics: [] };
  });
  const pending = tools.get("reload_pi")!.execute("pending", {
    next_action: "old session",
  });
  await handlers.get("session_start")![0]({} as never, {} as never);
  finish();
  const result = await pending;
  assert.equal((result as { isError?: boolean }).isError, true);
  await handlers.get("agent_settled")![0]({} as never, { isIdle: () => true } as never);
  assert.deepEqual(sentUserMessages, []);
});

test("cancelling a check does not leave a queued command", async () => {
  const controller = new AbortController();
  const { tools, handlers, sentUserMessages } = await loadExtension(async (ctx) => {
    controller.abort();
    return { ok: true, cwd: ctx.cwd, reason: "ready", diagnostics: [] };
  });
  const result = await tools.get("reload_pi")!.execute("cancelled", {
    next_action: "cancelled",
  }, controller.signal);
  assert.equal((result as { isError?: boolean }).isError, true);
  await handlers.get("agent_settled")![0]({} as never, { isIdle: () => true } as never);
  assert.deepEqual(sentUserMessages, []);
});

test("a rejected reload cannot leave its continuation armed", async () => {
  const { commands, handlers, sentUserMessages } = await loadExtension();
  await assert.rejects(async () => {
    await commands.get("pi-reload-self-run")!.handler(
      encodeReloadPayload({ continuationPrompt: "stale continuation" }),
      { isIdle: () => true, reload: async () => { throw new Error("reload failed"); } },
    );
  }, /reload failed/);
  await handlers.get("session_start")![0]({} as never, {} as never);
  assert.deepEqual(sentUserMessages, []);
});

test("session invalidation during a command check never reads the old context again", async () => {
  let active = true;
  let finish!: () => void;
  const { commands, handlers } = await loadExtension(async () => {
    await new Promise<void>((resolve) => { finish = resolve; });
    throw new Error("probe cancelled by session change");
  });
  const ctx = {
    get cwd() { if (!active) throw new Error("context invalidated"); return "/old/session"; },
    get ui() { if (!active) throw new Error("context invalidated"); return undefined; },
    get signal() { if (!active) throw new Error("context invalidated"); return undefined; },
    isIdle: () => { if (!active) throw new Error("context invalidated"); return true; },
    reload: async () => { throw new Error("must not reload"); },
  };
  const pending = commands.get("pi-reload-self-run")!.handler(
    encodeReloadPayload({ continuationPrompt: "old session" }), ctx,
  );
  active = false;
  await handlers.get("session_shutdown")![0]({} as never, {} as never);
  await handlers.get("session_start")![0]({} as never, {} as never);
  finish();
  await assert.doesNotReject(async () => { await pending; });
});

test("a run starting during the final probe defers reload without losing its continuation", async () => {
  let idle = true;
  let checks = 0;
  let reloads = 0;
  const { commands, handlers, sentUserMessages, messages } = await loadExtension(async () => {
    checks += 1;
    if (checks === 1) idle = false;
    return { ok: true, cwd: "/session/current", reason: "ready", diagnostics: [] };
  });
  const command = commands.get("pi-reload-self-run")!;
  const context = { isIdle: () => idle, reload: async () => { reloads += 1; } };
  const payload = encodeReloadPayload({ continuationPrompt: "continue exactly once" });
  await command.handler(payload, context);
  assert.equal(reloads, 0);
  idle = true;
  await handlers.get("agent_settled")![0]({} as never, { isIdle: () => true } as never);
  assert.equal(sentUserMessages.length, 1);
  await command.handler(sentUserMessages[0].content, context);
  assert.equal(reloads, 1);
  await handlers.get("session_start")![0]({} as never, {} as never);
  assert.deepEqual(messages[0], {
    customType: "pi-reload-self-continuation", content: "continue exactly once", display: true,
  });
  await handlers.get("agent_settled")![0]({} as never, { isIdle: () => true } as never);
  assert.equal(sentUserMessages.length, 1);
});

for (const nested of [false, true]) {
  test(`a ${nested ? "deeply nested" : "direct"} reload links its post-reload outcome to its real visible call once`, async () => {
    const fixture = await loadExtension();
    const emit = async (name: string, event = { reason: "reload" } as object) => fixture.handlers.get(name)?.[0]?.(event as never, {} as never);
    await emit("tool_execution_start", { toolCallId: "outer", toolName: "codemode" });
    if (nested) await emit("tool_execution_start", { toolCallId: "middle", parentToolCallId: "outer", toolName: "wrapper" });
    await emit("tool_execution_start", {
      toolCallId: "reload-leaf", ...(nested ? { parentToolCallId: "middle" } : {}), toolName: "reload_pi",
    });
    const receipt = await fixture.tools.get("reload_pi")!.execute("reload-leaf", {
      next_action: "original continuation",
    });
    assert.equal(fixture.entries.length, 0, "scheduling must not claim completion");
    assert.equal((receipt.details as any).queued, true);
    await fixture.handlers.get("agent_settled")![0]({} as never, { isIdle: () => true } as never);
    await fixture.commands.get("pi-reload-self-run")!.handler(fixture.sentUserMessages[0].content, {
      isIdle: () => true, reload: async () => {},
    });
    assert.equal(fixture.entries.length, 0, "only the fresh runtime can claim reload completion");
    await emit("session_start");
    await emit("session_start");
    assert.equal(fixture.entries.length, 1);
    assert.equal(fixture.entries[0].data.parentToolCallId, nested ? "outer" : "reload-leaf");
    assert.equal(fixture.entries[0].data.status, "reloaded");
    assert.equal((fixture.messages[0] as any).details.toolCallId, "reload-leaf");
    assert.equal((fixture.messages[0] as any).display, false);
    assert.equal(fixture.sentUserMessages.length, 1);
    assert.deepEqual(fixture.messages[1], { customType: "pi-reload-self-continuation", content: "original continuation", display: true });
    assert.deepEqual(fixture.messageOptions[1], { triggerTurn: true, deliverAs: "followUp" });
  });
}

test("a delayed startup failure links a concise outcome and preserves full hidden diagnostics", async () => {
  let checks = 0;
  const fixture = await loadExtension(async () => ({
    ok: ++checks === 1, cwd: "/fixture", reason: checks === 1 ? "ready" : "startup-error",
    diagnostics: checks === 1 ? [] : ["full-diagnostic-marker\nstack/private/source"],
  }));
  await fixture.tools.get("reload_pi")!.execute("blocked-owner", {
    next_action: "must not run",
  });
  await fixture.handlers.get("agent_settled")![0]({} as never, { isIdle: () => true } as never);
  let reloads = 0;
  await fixture.commands.get("pi-reload-self-run")!.handler(fixture.sentUserMessages[0].content, {
    isIdle: () => true, reload: async () => { reloads++; },
  });
  assert.equal(reloads, 0);
  assert.equal(fixture.entries.length, 1);
  assert.equal(fixture.entries[0].data.parentToolCallId, "blocked-owner");
  assert.equal(fixture.entries[0].data.status, "blocked");
  assert.doesNotMatch(JSON.stringify(fixture.entries[0]), /full-diagnostic-marker/);
  assert.match((fixture.messages[0] as any).content, /full-diagnostic-marker/);
  assert.equal((fixture.messages[0] as any).display, false);
});

test("ordinary direct commands do not acquire a tool owner or completion entry", async () => {
  const fixture = await loadExtension();
  await fixture.commands.get("pi-reload-self-run")!.handler(encodeReloadPayload({ continuationPrompt: "user command" }), {
    isIdle: () => true, reload: async () => {},
  });
  await fixture.handlers.get("session_start")![0]({} as never, {} as never);
  assert.deepEqual(fixture.entries, []);
  assert.deepEqual(fixture.messages, [{ customType: "pi-reload-self-continuation", content: "user command", display: true }]);
});

test("a consumed or fabricated request cannot reload again or borrow an owner", async () => {
  const fixture = await loadExtension();
  await fixture.tools.get("reload_pi")!.execute("one-owner", {
    next_action: "once",
  });
  await fixture.handlers.get("agent_settled")![0]({} as never, { isIdle: () => true } as never);
  let reloads = 0;
  const context = { isIdle: () => true, reload: async () => { reloads++; } };
  const command = fixture.commands.get("pi-reload-self-run")!;
  await command.handler(fixture.sentUserMessages[0].content, context);
  await command.handler(fixture.sentUserMessages[0].content, context);
  await command.handler(encodeReloadPayload({ continuationPrompt: "forged", requestId: "not-a-real-request" }), context);
  assert.equal(reloads, 1);
  assert.deepEqual(fixture.entries, []);
});

test("branch navigation drops a scheduled reload and cannot leak its outcome into the next branch", async () => {
  const fixture = await loadExtension();
  await fixture.tools.get("reload_pi")!.execute("old-branch", {
    next_action: "must not run",
  });
  await fixture.handlers.get("session_tree")![0]({} as never, {} as never);
  await fixture.handlers.get("agent_settled")![0]({} as never, { isIdle: () => true } as never);
  assert.deepEqual(fixture.sentUserMessages, []);
  assert.deepEqual(fixture.entries, []);
});

for (const reason of ["new", "reload"]) {
  test(`a continuation cannot claim success in an unrelated session (${reason})`, async () => {
    const fixture = await loadExtension();
    await fixture.tools.get("reload_pi")!.execute("session-owner", {
      next_action: "must not leak",
    });
    await fixture.handlers.get("agent_settled")![0]({} as never, { isIdle: () => true } as never);
    await fixture.commands.get("pi-reload-self-run")!.handler(fixture.sentUserMessages[0].content, {
      isIdle: () => true, reload: async () => {},
    });
    await fixture.handlers.get("session_start")![0]({ reason } as never, {
      sessionManager: { getSessionId: () => "another-session" },
    } as never);
    assert.equal(fixture.sentUserMessages.length, 1);
    assert.deepEqual(fixture.entries, []);
    assert.deepEqual(fixture.messages, []);
  });
}

async function scheduleRootedReload(fixture: Awaited<ReturnType<typeof loadExtension>>, nested: boolean) {
  const emit = (name: string, event: object) => fixture.handlers.get(name)?.[0]?.(event as never, {} as never);
  await emit("tool_execution_start", { toolCallId: "outer", toolName: "codemode" });
  if (nested) await emit("tool_execution_start", { toolCallId: "middle", parentToolCallId: "outer", toolName: "wrapper" });
  await emit("tool_execution_start", {
    toolCallId: "reload-leaf", ...(nested ? { parentToolCallId: "middle" } : {}), toolName: "reload_pi",
  });
  await fixture.tools.get("reload_pi")!.execute("reload-leaf", {
    next_action: "must not run",
  });
}

for (const nested of [false, true]) {
  test(`a ${nested ? "nested" : "direct"} reload still queued when its runtime is replaced is cancelled at its visible call once`, async () => {
    const fixture = await loadExtension();
    await scheduleRootedReload(fixture, nested);
    await fixture.handlers.get("session_shutdown")![0]({ reason: "resume" } as never, {} as never);
    await fixture.handlers.get("session_start")![0]({ reason: "resume" } as never, {} as never);
    await fixture.handlers.get("session_start")![0]({ reason: "resume" } as never, {} as never);
    await fixture.handlers.get("agent_settled")![0]({} as never, { isIdle: () => true } as never);
    assert.deepEqual(fixture.sentUserMessages, [], "neither the reload command nor its continuation is sent");
    assert.deepEqual(fixture.entries.map(entry => [entry.data.parentToolCallId, entry.data.status]), [[nested ? "outer" : "reload-leaf", "cancelled"]]);
    assert.equal(fixture.messages.length, 1);
    const delivery = fixture.messages[0] as any;
    assert.equal(delivery.display, false);
    assert.equal(delivery.details.toolCallId, "reload-leaf");
    assert.equal(delivery.details.cause, "resume");
    assert.match(delivery.content, /Reload cancelled[\s\S]*"resume"[\s\S]*Call reload_pi again/);
  });
}

test("a reload whose final check is running when its runtime is replaced is cancelled and never reloads", async () => {
  let checks = 0;
  let finish!: () => void;
  const fixture = await loadExtension(async () => {
    if (++checks === 2) await new Promise<void>(resolve => { finish = resolve; });
    return { ok: true, cwd: "/session/current", reason: "ready", diagnostics: [] };
  });
  await fixture.tools.get("reload_pi")!.execute("checking-owner", {
    next_action: "must not run",
  });
  await fixture.handlers.get("agent_settled")![0]({} as never, { isIdle: () => true } as never);
  let reloads = 0;
  const pending = fixture.commands.get("pi-reload-self-run")!.handler(fixture.sentUserMessages[0].content, {
    isIdle: () => true, reload: async () => { reloads++; },
  });
  await fixture.handlers.get("session_shutdown")![0]({ reason: "resume" } as never, {} as never);
  await fixture.handlers.get("session_start")![0]({ reason: "resume" } as never, {} as never);
  finish();
  await pending;
  assert.equal(reloads, 0);
  assert.deepEqual(fixture.entries.map(entry => [entry.data.parentToolCallId, entry.data.status]), [["checking-owner", "cancelled"]]);
  assert.equal(fixture.sentUserMessages.length, 1, "only the original command was dispatched");
});

for (const [name, shutdown, start] of [
  ["another session", { reason: "new" }, { sessionManager: { getSessionId: () => "another-session", getBranch: () => [] } }],
  ["an abandoned branch", { reason: "resume" }, { sessionManager: { getSessionId: () => "fixture-session", getBranch: () => [{ id: "other" }] } }],
  ["a quitting runtime", { reason: "quit" }, {}],
] as const) {
  test(`a cancelled reload is not reported to ${name}`, async () => {
    const fixture = await loadExtension();
    await fixture.tools.get("reload_pi")!.execute("owner", {
      next_action: "must not run",
    });
    await fixture.handlers.get("session_shutdown")![0](shutdown as never, {} as never);
    await fixture.handlers.get("session_start")![0]({ reason: "resume" } as never, start as never);
    await fixture.handlers.get("session_start")![0]({ reason: "resume" } as never, {} as never);
    assert.deepEqual(fixture.entries, []);
    assert.deepEqual(fixture.messages, []);
  });
}

test("a request consumed by its own reload is reported as reloaded, never cancelled", async () => {
  const fixture = await loadExtension();
  await fixture.tools.get("reload_pi")!.execute("own-reload", {
    next_action: "continue",
  });
  await fixture.handlers.get("agent_settled")![0]({} as never, { isIdle: () => true } as never);
  await fixture.commands.get("pi-reload-self-run")!.handler(fixture.sentUserMessages[0].content, {
    isIdle: () => true, reload: async () => {},
  });
  await fixture.handlers.get("session_shutdown")![0]({ reason: "reload" } as never, {} as never);
  await fixture.handlers.get("session_start")![0]({ reason: "reload" } as never, {} as never);
  assert.deepEqual(fixture.entries.map(entry => entry.data.status), ["reloaded"]);
});