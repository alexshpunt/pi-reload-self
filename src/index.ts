import { randomUUID } from "node:crypto";
import type { ExtensionAPI, ExtensionCommandContext, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";

import { createProbeLaunch } from "./probe-launch.ts";
import { probeStartup, type StartupProbeResult } from "./startup-probe.ts";
import { publishReloadOutcome, registerReloadOutcomeRenderer, type ReloadOrigin } from "./reload-outcome.ts";

import {
  decodeReloadPayload,
  encodeReloadPayload,
  extractReloadPayloadToken,
  validateContinuationPrompt,
} from "./payload.ts";
import {
  clearPendingReloadCommand,
  hasPendingReloadCommand,
  getInitialLaunchCwd,
  storeCancelledOutcomes,
  storeContinuationPrompt,
  storeEventReloadOutcome,
  takeEventReloadOutcome,
  storePendingReloadCommand,
  takeCancelledOutcomes,
  takeContinuationPrompt,
  takePendingReloadCommand,
} from "./runtime-reload.ts";

const COMMAND_NAME = "pi-reload-self-run";
const TOOL_NAME = "reload_pi";
const EVENT_COMMAND = "pi-reload-self-event";
type EventReply = { status: "reloading" | "pending" | "busy" } | { status: "blocked"; diagnostics: string[] };
type EventRequest = { requestId: string; accept: () => void; reply: (outcome: EventReply) => void };

/** Startup gate shared by the tool and direct command paths. */
export type StartupCheck = (ctx: ExtensionContext, signal: AbortSignal) => Promise<StartupProbeResult>;

function probeText(result: StartupProbeResult): string {
  const status = result.ok ? "Startup check passed" : "Reload blocked: startup check failed";
  const diagnostics = result.diagnostics.join("\n");
  return `${status}.\nCWD: ${result.cwd}\n${diagnostics}`.trimEnd();
}

/** Register reload orchestration around an isolated, cancellable startup check. */
export async function registerReloadSelf(pi: ExtensionAPI, check: StartupCheck): Promise<void> {
  let lifetime = new AbortController();
  let generation = 0;
  let checking = false;
  let currentContext: ExtensionContext | undefined;
  let eventRequest: { request: EventRequest; token: string; replied: boolean; sessionId: string; dispatched: boolean } | undefined;
  const emitEventOutcome = (requestId: string, status: "reloaded" | "blocked" | "cancelled", diagnostics?: string[]) => {
    pi.events.emit("pi-reload-self:outcome", { requestId, status, ...(diagnostics ? { diagnostics } : {}) });
  };
  const replyEvent = (state: NonNullable<typeof eventRequest>, outcome: EventReply) => {
    if (!state.replied) { state.replied = true; state.request.reply(outcome); }
  };
  const cancelEvent = () => {
    const state = eventRequest;
    if (!state) return;
    eventRequest = undefined;
    replyEvent(state, { status: "blocked", diagnostics: ["Reload request cancelled: session changed."] });
    emitEventOutcome(state.request.requestId, "cancelled");
  };
  const roots = new Map<string, string>();
  const requests = new Map<string, ReloadOrigin>();
  registerReloadOutcomeRenderer(pi);
  const ownsBranch = (origin: ReloadOrigin, ctx: ExtensionContext) =>
    origin.sessionId === ctx.sessionManager.getSessionId() &&
    (origin.anchorId === null || ctx.sessionManager.getBranch().some(entry => entry.id === origin.anchorId));
  pi.on("tool_execution_start", event => {
    roots.set(event.toolCallId, event.parentToolCallId === undefined
      ? event.toolCallId : roots.get(event.parentToolCallId) ?? event.parentToolCallId);
  });
  pi.on("tool_execution_end", event => { roots.delete(event.toolCallId); });
  const checkStartup: StartupCheck = async (ctx, signal) => {
    const currentGeneration = generation;
    const cwd = ctx.cwd;
    const sessionSignal = lifetime.signal;
    let result: StartupProbeResult;
    try {
      result = await check(ctx, AbortSignal.any([signal, sessionSignal]));
    } catch (error) {
      result = { ok: false, cwd, reason: "process-error", diagnostics: [error instanceof Error ? error.message : String(error)] };
    }
    if (currentGeneration !== generation || signal.aborted || sessionSignal.aborted) {
      return { ok: false, cwd, reason: "cancelled", diagnostics: ["Startup check cancelled: session changed or operation aborted."] };
    }
    return result;
  };

  const dispatchEvent = (state: NonNullable<typeof eventRequest>) => {
    if (state.dispatched) return;
    state.dispatched = true;
    pi.sendUserMessage(`/${EVENT_COMMAND} ${state.token}`, { deliverAs: "followUp", expandPromptTemplates: true });
  };
  const unsubscribeEvent = pi.events.on("pi-reload-self:request", data => {
    const request = data as Partial<EventRequest> | null;
    if (!request || typeof request.requestId !== "string" || typeof request.accept !== "function" || typeof request.reply !== "function") return;
    request.accept();
    const valid = request as EventRequest;
    const ctx = currentContext;
    if (!ctx || checking || eventRequest || hasPendingReloadCommand()) {
      valid.reply({ status: "busy" });
      emitEventOutcome(valid.requestId, "cancelled");
      return;
    }
    const state = { request: valid, token: randomUUID(), replied: false, dispatched: false, sessionId: ctx.sessionManager.getSessionId() };
    eventRequest = state;
    if (!ctx.isIdle()) replyEvent(state, { status: "pending" });
    checking = true;
    void (async () => {
      let result: StartupProbeResult;
      try { result = await checkStartup(ctx, new AbortController().signal); }
      finally { checking = false; }
      if (eventRequest !== state) return;
      if (!result.ok) {
        eventRequest = undefined;
        replyEvent(state, { status: "blocked", diagnostics: result.diagnostics });
        emitEventOutcome(valid.requestId, result.reason === "cancelled" ? "cancelled" : "blocked", result.diagnostics);
      } else if (!ctx.isIdle()) {
        replyEvent(state, { status: "pending" });
      } else {
        dispatchEvent(state);
      }
    })();
  });

  pi.on("session_shutdown", async event => {
    unsubscribeEvent();
    cancelEvent();
    currentContext = undefined;
    lifetime.abort();
    // An unconsumed request can never run after its runtime is replaced. The
    // next runtime reports its cancellation only if it still owns the origin.
    if (event.reason !== "quit") {
      storeCancelledOutcomes([...requests.values()].map(origin => ({ ...origin, status: "cancelled", cause: event.reason })));
    }
  });
  pi.on("session_tree", () => {
    cancelEvent();
    lifetime.abort();
    lifetime = new AbortController();
    generation += 1;
    roots.clear();
    requests.clear();
    clearPendingReloadCommand();
  });
  pi.on("session_start", async (event, ctx) => {
    cancelEvent();
    currentContext = ctx;
    const eventOutcome = takeEventReloadOutcome();
    if (eventOutcome) {
      emitEventOutcome(eventOutcome.requestId,
        event.reason === "reload" && eventOutcome.sessionId === ctx.sessionManager.getSessionId() ? "reloaded" : "cancelled");
    }
    lifetime.abort();
    lifetime = new AbortController();
    generation += 1;
    // A pending command belongs to the run that created it. If the session is
    // replaced or reloaded before that run settles, do not carry it forward.
    clearPendingReloadCommand();

    roots.clear();
    requests.clear();
    for (const cancelled of takeCancelledOutcomes()) if (ownsBranch(cancelled, ctx)) publishReloadOutcome(pi, cancelled);
    const continuation = takeContinuationPrompt();
    if (continuation && (!continuation.outcome || (event.reason === "reload" && ownsBranch(continuation.outcome, ctx)))) {
      if (continuation.outcome) publishReloadOutcome(pi, continuation.outcome);
      pi.sendMessage(
        { customType: "pi-reload-self-continuation", content: continuation.prompt, display: true },
        { triggerTurn: true, deliverAs: "followUp" },
      );
    }
  });

  pi.on("agent_settled", async (_event, ctx) => {
    if (!ctx.isIdle()) return;
    if (eventRequest && !checking) dispatchEvent(eventRequest);

    const command = takePendingReloadCommand();
    if (!command) return;

    // This is intentionally sent only from agent_settled. Pi expands and
    // dispatches slash commands before queueing messages, so sending from the
    // tool would invoke ctx.reload() while that tool's run is still active.
    pi.sendUserMessage(command, { deliverAs: "followUp", expandPromptTemplates: true });
  });

  pi.registerCommand(EVENT_COMMAND, {
    description: "Internal command for an event-requested safe reload",
    handler: async (args: string, ctx: ExtensionCommandContext) => {
      const state = eventRequest;
      if (!state || args.trim() !== state.token) return;
      state.dispatched = false;
      if (!ctx.isIdle()) {
        replyEvent(state, { status: "pending" });
        return;
      }
      if (checking) return;
      checking = true;
      try {
        const result = await checkStartup(ctx, new AbortController().signal);
        if (eventRequest !== state) return;
        if (!result.ok) {
          eventRequest = undefined;
          replyEvent(state, { status: "blocked", diagnostics: result.diagnostics });
          emitEventOutcome(state.request.requestId, result.reason === "cancelled" ? "cancelled" : "blocked", result.diagnostics);
          return;
        }
        if (!ctx.isIdle()) {
          replyEvent(state, { status: "pending" });
          return;
        }
        storeEventReloadOutcome({ requestId: state.request.requestId, sessionId: state.sessionId });
        eventRequest = undefined;
        replyEvent(state, { status: "reloading" });
        try {
          await ctx.reload();
        } catch {
          takeEventReloadOutcome();
          emitEventOutcome(state.request.requestId, "cancelled");
        }
      } finally {
        checking = false;
      }
    },
  });

  pi.registerCommand(COMMAND_NAME, {
    description: "Internal command used by reload_pi to reload Pi and continue",
    handler: async (args: string, ctx: ExtensionCommandContext) => {
      let payload: ReturnType<typeof decodeReloadPayload>;

      try {
        payload = decodeReloadPayload(extractReloadPayloadToken(args, COMMAND_NAME));
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        ctx.ui?.notify(`pi-reload-self: ${message}`, "error");
        return;
      }

      const { continuationPrompt, requestId } = payload;
      const origin = requestId === undefined ? undefined : requests.get(requestId);
      // A copied, consumed or stale command cannot manufacture execution ownership.
      if (requestId !== undefined && (!origin || !ownsBranch(origin, ctx))) {
        requests.delete(requestId);
        ctx.ui?.notify("pi-reload-self: reload request no longer belongs to this session branch", "warning");
        return;
      }
      if (checking || eventRequest) {
        ctx.ui?.notify("pi-reload-self: a startup check is already running", "warning");
        return;
      }
      const deferReload = () => {
        const command = `/${COMMAND_NAME} ${encodeReloadPayload(payload)}`;
        const queued = storePendingReloadCommand(command);
        ctx.ui?.notify(queued
          ? "pi-reload-self: reload deferred until the current run settles; startup will be checked again"
          : "pi-reload-self: a reload is already queued; its continuation is unchanged", "warning");
      };
      if (!ctx.isIdle()) {
        deferReload();
        return;
      }
      checking = true;
      let result: StartupProbeResult;
      const commandGeneration = generation;
      try {
        // Recheck immediately before reload: files or CWD may have changed while settling.
        result = await checkStartup(ctx, ctx.signal ?? new AbortController().signal);
      } finally {
        checking = false;
      }
      if (commandGeneration !== generation || lifetime.signal.aborted) return;
      if (!origin) ctx.ui?.notify(probeText(result), result.ok ? "info" : "error");
      if (!result.ok) {
        if (requestId) requests.delete(requestId);
        if (origin) publishReloadOutcome(pi, { ...origin, status: "blocked", probe: result });
        else pi.sendMessage({ customType: "pi-reload-self", content: probeText(result), display: false, details: result });
      }
      if (!result.ok) return;
      if (!ctx.isIdle()) {
        deferReload();
        return;
      }

      if (requestId) requests.delete(requestId);
      storeContinuationPrompt(continuationPrompt, origin ? { ...origin, status: "reloaded", probe: result } : undefined);
      try {
        await ctx.reload();
      } catch (error) {
        takeContinuationPrompt();
        throw error;
      }
      return;
    },
  });

  pi.registerTool({
    name: TOOL_NAME,
    label: "Reload Pi",
    description: "Use reload_pi to apply changes that require reloading Pi, such as changes to extensions or MCP configuration, and continue work afterward.",
    promptSnippet: "Reload Pi and continue work.",
    parameters: Type.Object({
      next_action: Type.String({
        description: "Write the next action to take after reload. Do not repeat context already in the conversation.",
      }),
    }),
    async execute(toolCallId, params, signal, _onUpdate, ctx) {
      const continuationPrompt = validateContinuationPrompt(params.next_action);
      const origin: ReloadOrigin = {
        toolCallId,
        parentToolCallId: roots.get(toolCallId) ?? toolCallId,
        sessionId: ctx.sessionManager.getSessionId(),
        anchorId: ctx.sessionManager.getLeafId(),
      };
      if (checking || eventRequest || hasPendingReloadCommand()) {
        return {
          content: [{ type: "text", text: "Reload already queued or being checked; the existing continuation is unchanged." }],
          details: { queued: false, reason: "already-queued" },
        };
      }
      checking = true;
      let probe: StartupProbeResult;
      try {
        probe = await checkStartup(ctx, signal ?? ctx.signal ?? new AbortController().signal);
      } finally {
        checking = false;
      }
      if (!probe.ok) {
        return {
          isError: true,
          content: [{ type: "text", text: probeText(probe) }],
          details: { queued: false, reason: "startup-check-failed", probe },
        };
      }
      const requestId = randomUUID();
      const payload = encodeReloadPayload({ continuationPrompt, requestId });
      const command = `/${COMMAND_NAME} ${payload}`;

      if (!storePendingReloadCommand(command)) {
        return {
          content: [
            {
              type: "text",
              text: "Reload already queued; the existing continuation will run after Pi settles.",
            },
          ],
          details: { queued: false, reason: "already-queued" },
        };
      }

      requests.set(requestId, origin);
      return {
        content: [
          {
            type: "text",
            text:
              `${probeText(probe)}\nPi reload is scheduled for agent_settled and will be rechecked immediately before reload.`,
          },
        ],
        details: { queued: true, reason: "scheduled-after-settled" },
      };
    },
  });
}

/** Load the real CLI startup gate for normal Pi extension use. */
export default async function reloadSelfExtension(pi: ExtensionAPI): Promise<void> {
  const launchCwd = getInitialLaunchCwd();
  await registerReloadSelf(pi, (ctx, signal) => probeStartup({ ...createProbeLaunch(ctx, launchCwd), signal }));
}