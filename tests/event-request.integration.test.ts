import assert from "node:assert/strict";
import { mkdtemp, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { assistantMessage, text, toolCall } from "pi-coding-agent-test";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const harnessRoot = dirname(createRequire(import.meta.url).resolve("pi-coding-agent-test/package.json"));
const requireHarness = createRequire(join(harnessRoot, "package.json"));
const pty = requireHarness("node-pty") as typeof import("node-pty");
type RecordEntry = { type: string; runtime: string; [key: string]: unknown };
const pause = (ms: number) => new Promise(resolve => setTimeout(resolve, ms));

async function records(file: string): Promise<RecordEntry[]> {
  const contents = await readFile(file, "utf8").catch((error: NodeJS.ErrnoException) => {
    if (error.code === "ENOENT") return "";
    throw error;
  });
  return contents.split("\n").filter(Boolean).map(line => JSON.parse(line) as RecordEntry);
}

for (const scenario of ["idle", "busy", "blocked"] as const) {
  test(`real Pi event request: ${scenario}`, { timeout: 60000 }, async t => {
    const directory = await mkdtemp(join(tmpdir(), "pi-event-request-"));
    const sessionDir = join(directory, "sessions");
    const agentDir = join(directory, "agent");
    await Promise.all([mkdir(sessionDir), mkdir(agentDir)]);
    const config = join(directory, "config.json");
    const trace = join(directory, "trace.jsonl");
    const eventFile = join(directory, "events.jsonl");
    await writeFile(config, JSON.stringify({
      providerMode: "scripted",
      conversation: scenario === "busy" ? [
        assistantMessage([toolCall({ id: "request", name: "event_reload_request", arguments: {} })], { stopReason: "toolUse" }),
        assistantMessage([text("TURN_COMPLETED_BEFORE_RELOAD")]),
      ] : [],
    }));
    await writeFile(trace, "");

    // PiIntegrationTest stops 50ms after agent_settled. The real startup probe may
    // take longer, so keep its scripted harness alive until the outcome arrives.
    const child = pty.spawn("pi", [
      "--no-extensions", "--extension", join(harnessRoot, "dist/harness/extension.js"),
      "--extension", join(root, "src/index.ts"), "--extension", join(root, "tests/fixtures/event-request.ts"),
      "--no-context-files", "--no-skills", "--no-prompt-templates", "--no-themes",
      "--model", "scripted/scripted-model", "--session-dir", sessionDir, "--no-approve",
      ...(scenario === "busy" ? ["Request a reload during this turn."] : []),
    ], {
      name: "xterm-256color", cols: 160, rows: 50, cwd: directory,
      env: { ...process.env, PI_CODING_AGENT_DIR: agentDir, PI_OFFLINE: "1", PI_INTEGRATION_TEST_CONFIG: config,
        PI_INTEGRATION_TEST_TRACE: trace, RELOAD_EVENT_DIRECTORY: directory, RELOAD_EVENT_SCENARIO: scenario },
    });
    let output = "";
    let exitCode: number | undefined;
    child.onData(data => { output += data; });
    child.onExit(event => { exitCode = event.exitCode; });
    t.after(async () => {
      if (exitCode === undefined) {
        const exited = new Promise<void>(resolve => child.onExit(() => resolve()));
        child.kill();
        await exited;
      }
      await rm(directory, { recursive: true, force: true });
    });

    const deadline = Date.now() + 45000;
    let events: RecordEntry[] = [];
    while (Date.now() < deadline) {
      events = await records(eventFile);
      const outcome = events.find(event => event.type === "outcome");
      const reloadStarted = events.some(event => event.type === "start" && event.reason === "reload");
      if (outcome && (scenario === "blocked" || reloadStarted)) break;
      if (exitCode !== undefined) throw new Error(`Pi exited ${exitCode} before the outcome:\n${output}`);
      await pause(20);
    }
    await pause(250);
    events = await records(eventFile);
    const accepts = events.filter(event => event.type === "accept");
    assert.equal(accepts.length, 1, output);
    assert.equal(accepts[0].synchronous, true);
    assert.ok(events.indexOf(accepts[0]) < events.findIndex(event => event.type === "emit-returned"));
    const replies = events.filter(event => event.type === "reply");
    assert.equal(replies.length, 1, output);
    const reply = replies[0].reply as { status: string; diagnostics?: string[] };
    assert.equal(reply.status, scenario === "idle" ? "reloading" : scenario === "busy" ? "pending" : "blocked");
    const outcomes = events.filter(event => event.type === "outcome");
    assert.equal(outcomes.length, 1, output);
    const outcome = outcomes[0].outcome as { requestId: string; status: string; diagnostics?: string[] };
    assert.equal(outcome.requestId, "fixture-request");
    assert.equal(outcome.status, scenario === "blocked" ? "blocked" : "reloaded");
    const initial = events.find(event => event.type === "start")!;
    const reload = events.find(event => event.type === "start" && event.reason === "reload");
    const traceEvents = await records(trace);
    if (scenario === "blocked") {
      assert.equal(reload, undefined);
      assert.equal(outcomes[0].runtime, initial.runtime);
      assert.match(JSON.stringify(reply.diagnostics), /event-fixture-broken-startup/);
      assert.equal(traceEvents.filter(event => event.type === "provider_request").length, 0);
    } else {
      assert.ok(reload, output);
      assert.notEqual(reload.runtime, initial.runtime);
      assert.equal(outcomes[0].runtime, reload.runtime);
      assert.equal(reload.sessionId, initial.sessionId);
      const branch = reload.branch as Array<{ type: string; message?: { role: string; content: unknown }; customType?: string }>;
      assert.equal(branch.filter(entry => entry.type === "custom_message").length, 0);
      if (scenario === "idle") {
        assert.equal(branch.filter(entry => entry.type === "message").length, 0);
        assert.equal(traceEvents.filter(event => event.type === "provider_request").length, 0);
      } else {
        assert.equal(events.filter(event => event.type === "agent-start").length, 1);
        assert.ok(events.findIndex(event => event.type === "agent-end") < events.indexOf(outcomes[0]));
        assert.equal(traceEvents.filter(event => event.type === "provider_request").length, 2);
        assert.ok(branch.some(entry => entry.message?.role === "toolResult"));
        assert.ok(branch.some(entry => JSON.stringify(entry.message?.content)?.includes("TURN_COMPLETED_BEFORE_RELOAD")));
      }
    }
  });
}
