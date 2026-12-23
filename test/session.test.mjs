import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, test } from "node:test";
import { listSessions, readStoredSession } from "../server/internal/store.ts";
import {
  ALL_CAPABILITIES,
  FAKE_BRIDGE,
  WRAP_WRITER,
  connect,
  eventsOf,
  newHome,
  openSession,
  sleep,
  waitFor,
  waitForEvent,
} from "./host_helpers.mjs";

const connections = [];

beforeEach(() => {
  newHome();
});

afterEach(async () => {
  for (const connection of connections.splice(0)) {
    await connection.close().catch(() => {});
  }
});

async function setup({ env = {}, config = {}, offered = ALL_CAPABILITIES, launchEnvExtra = {}, sessionId = "s1" } = {}) {
  const ctx = await connect({ offered, launchEnvExtra });
  connections.push(ctx.connection);
  const cwd = mkdtempSync(join(tmpdir(), "mini-session-cwd-"));
  const recordFile = join(mkdtempSync(join(tmpdir(), "mini-session-record-")), "frames.ndjson");
  const sessionEnv = { FAKE_RECORD: recordFile, ...env };
  await openSession(ctx.connection, sessionId, { env: sessionEnv, config, cwd });
  return { ...ctx, cwd, recordFile, sessionId, sessionEnv, config };
}

function recorded(recordFile) {
  if (!existsSync(recordFile)) return [];
  return readFileSync(recordFile, "utf8")
    .split("\n")
    .filter((line) => line.trim() !== "")
    .map((line) => JSON.parse(line));
}

function messagePrompt(text, clientMessageId = "c1", extra = {}) {
  return {
    type: "session.prompt",
    sessionId: "s1",
    prompt: {
      clientMessageId,
      delivery: "auto",
      input: { type: "message", content: [{ type: "text", text }] },
      ...extra,
    },
  };
}

function commandPrompt(name, clientMessageId = "cmd-1", args = "", extra = {}) {
  return {
    type: "session.prompt",
    sessionId: "s1",
    prompt: { clientMessageId, delivery: "auto", input: { type: "command", name, arguments: args }, ...extra },
  };
}

async function runTurn(connection, events, text, clientMessageId) {
  await connection.send(messagePrompt(text, clientMessageId));
  const result = await waitForEvent(
    events,
    "session.prompt_result",
    (event) => event.clientMessageId === clientMessageId && event.result.type === "turn",
  );
  const terminal = await waitForEvent(
    events,
    "session.turn",
    (event) => event.turnId === result.result.turnId && event.state !== "started",
  );
  return { turnId: result.result.turnId, result, terminal };
}

test("fresh open publishes committed state before ready", async () => {
  const { connection, events, cwd } = await setup({
    config: { mode: "confirm", thinkingOption: "low", providerOptions: { stepLimit: "25", costLimit: "10" } },
  });
  const types = events.map((event) => event.type);
  const openedIndex = types.indexOf("session.opened");
  const configIndex = types.indexOf("session.config");
  const commandsIndex = types.indexOf("session.commands");
  const readyIndex = types.indexOf("session.ready");
  assert.ok(openedIndex >= 0 && openedIndex < configIndex && configIndex < commandsIndex && commandsIndex < readyIndex);
  const opened = events[openedIndex];
  assert.equal(opened.sessionId, "s1");
  assert.equal(opened.restoration, "core");
  assert.equal(opened.cwd, cwd);
  assert.deepEqual([...opened.capabilities], ALL_CAPABILITIES);
  const config = events[configIndex].config;
  assert.equal(config.model, "openai/test-model");
  assert.equal(config.mode, "confirm");
  assert.equal(config.thinkingOption, "low");
  assert.deepEqual(config.models.map((m) => m.id), ["openai/test-model", "openai/other-model"]);
  assert.deepEqual(config.modes.map((m) => m.id), ["confirm", "yolo"]);
  assert.deepEqual(config.thinkingOptions.map((o) => o.id), ["off", "low", "high", "xhigh", "max"]);
  assert.deepEqual(config.controls.map((c) => c.key), ["costLimit", "stepLimit", "commandTimeout", "wallTimeLimit"]);
  assert.equal(config.providerOptions.stepLimit, "25");
  assert.equal(config.providerOptions.costLimit, "10");
  assert.equal(config.providerOptions.commandTimeout, "120");
  assert.equal(config.providerOptions.apiBase, null);
  assert.equal(config.providerOptions.python, process.execPath);
  assert.deepEqual(events[commandsIndex].commands.map((c) => c.name), ["compact", "status"]);
  assert.equal(events.filter((event) => event.type === "session.persistence").at(-1).persistence.version, 2);
});

test("open failures are cleaned up and duplicate ids do not disturb the live session", async () => {
  const ctx = await connect();
  connections.push(ctx.connection);
  const cwd = mkdtempSync(join(tmpdir(), "mini-session-open-"));
  const baseConfig = { cwd, env: { PATH: process.env.PATH, MINI_SWE_BRIDGE: FAKE_BRIDGE }, mcpServers: {}, settings: {}, persist: true, model: "openai/test-model", mode: "confirm" };
  await ctx.connection.send({
    type: "session.open",
    requestId: "bad-persistence",
    sessionId: "bad-1",
    config: { ...baseConfig, providerOptions: { python: "/nonexistent/pre-validation-python" } },
    persistence: { version: 99, data: {} },
    history: "skip",
  });
  const badPersist = await waitForEvent(ctx.events, "request.failed", (event) => event.requestId === "bad-persistence");
  assert.equal(badPersist.error.code, "UNSUPPORTED_PERSISTENCE");
  await ctx.connection.send({ type: "session.can_stop_runtime", requestId: "q-bad-1", sessionId: "bad-1" });
  const missing1 = await waitForEvent(ctx.events, "request.failed", (event) => event.requestId === "q-bad-1");
  assert.equal(missing1.error.code, "UNKNOWN_SESSION");

  await ctx.connection.send({
    type: "session.open",
    requestId: "bad-open",
    sessionId: "bad-2",
    config: { ...baseConfig, env: { ...baseConfig.env, FAKE_OPEN_ERROR: "BRIDGE_OPEN_FAILED" } },
    history: "skip",
  });
  const failedOpen = await waitForEvent(ctx.events, "request.failed", (event) => event.requestId === "bad-open");
  assert.equal(failedOpen.error.code, "BRIDGE_OPEN_FAILED");
  await ctx.connection.send({ type: "session.can_stop_runtime", requestId: "q-bad-2", sessionId: "bad-2" });
  const missing2 = await waitForEvent(ctx.events, "request.failed", (event) => event.requestId === "q-bad-2");
  assert.equal(missing2.error.code, "UNKNOWN_SESSION");

  for (const [version, expected] of [["2.4.6", "UNSUPPORTED_MINI_VERSION"], ["4.0.0", "UNSUPPORTED_MINI_VERSION"]]) {
    const sessionId = `bad-version-${version}`;
    await ctx.connection.send({
      type: "session.open",
      requestId: `open-${version}`,
      sessionId,
      config: { ...baseConfig, env: { ...baseConfig.env, FAKE_MINI_VERSION: version } },
      history: "skip",
    });
    const failure = await waitForEvent(ctx.events, "request.failed", (event) => event.requestId === `open-${version}`);
    assert.equal(failure.error.code, expected);
    assert.match(failure.error.message, /3\.1\.0,<4\.0\.0/);
  }
  await ctx.connection.send({
    type: "session.open",
    requestId: "open-proto",
    sessionId: "bad-proto",
    config: { ...baseConfig, env: { ...baseConfig.env, FAKE_PROTOCOL: "1" } },
    history: "skip",
  });
  const protoFailure = await waitForEvent(ctx.events, "request.failed", (event) => event.requestId === "open-proto");
  assert.equal(protoFailure.error.code, "UNSUPPORTED_PROTOCOL");

  await ctx.connection.send({
    type: "session.open",
    requestId: "good-open",
    sessionId: "good",
    config: baseConfig,
    history: "skip",
  });
  await waitForEvent(ctx.events, "session.ready", (event) => event.sessionId === "good");
  await ctx.connection.send({ type: "session.open", requestId: "dup-open", sessionId: "good", config: baseConfig, history: "skip" });
  const dup = await waitForEvent(ctx.events, "request.failed", (event) => event.requestId === "dup-open");
  assert.equal(dup.error.code, "SESSION_EXISTS");
  await ctx.connection.send({ type: "session.can_stop_runtime", requestId: "good-idle", sessionId: "good" });
  const idle = await waitForEvent(ctx.events, "session.can_stop_runtime", (event) => event.requestId === "good-idle");
  assert.equal(idle.canStop, true);
});

test("a prompt produces one terminal turn, timeline rows, submission, usage, metrics and persistence", async () => {
  const { connection, events, recordFile } = await setup({ env: { FAKE_NO_REASONING: "" } });
  const start = events.length;
  await connection.send(messagePrompt("hello", "c1"));
  const result = await waitForEvent(events, "session.prompt_result", (event) => event.clientMessageId === "c1");
  assert.equal(result.result.type, "turn");
  const turnId = result.result.turnId;
  const terminal = await waitForEvent(events, "session.turn", (event) => event.turnId === turnId && event.state === "completed");
  const slice = events.slice(start);
  assert.equal(slice.filter((event) => event.type === "session.prompt_result").length, 1);
  assert.equal(slice.filter((event) => event.type === "session.turn" && event.state === "started").length, 1);
  assert.equal(slice.filter((event) => event.type === "session.turn" && event.state !== "started").length, 1);
  const items = slice.filter((event) => event.type === "timeline.item").map((event) => event.item);
  const user = items.find((item) => item.type === "user_message");
  assert.equal(user.id, `user:${turnId}`);
  assert.equal(user.text, "hello");
  assert.equal(user.clientMessageId, "c1");
  assert.deepEqual(user.revertToken, { msgIndex: 1 });
  assert.equal(items.find((item) => item.type === "reasoning").id, `reasoning:${turnId}:2`);
  assert.equal(items.find((item) => item.type === "assistant_message").text, "fake assistant reply 1");
  const tools = items.filter((item) => item.type === "tool_call");
  assert.equal(tools.length, 2);
  assert.equal(tools[0].id, tools[1].id);
  assert.equal(tools[0].status, "running");
  assert.equal(tools[1].status, "completed");
  assert.equal(tools[1].detail.output, "fake output 1");
  assert.equal(tools[1].detail.exitCode, 0);
  const submission = items.find((item) => item.type === "plugin");
  assert.deepEqual(submission, {
    type: "plugin",
    id: `submission:${turnId}`,
    pluginId: "mini-swe-provider",
    kind: "mini-submission",
    version: 1,
    data: { text: "fake submission 1", exitStatus: "Submitted" },
  });
  assert.deepEqual(terminal.metrics.map((m) => m.label), ["Model", "Elapsed", "Calls", "Tokens", "Cost"]);
  assert.equal(terminal.metrics.find((m) => m.label === "Model").value, "openai/test-model");
  assert.equal(terminal.metrics.find((m) => m.label === "Calls").value, "1");
  assert.equal(terminal.metrics.find((m) => m.label === "Tokens").value, "1.0K ↑ · 200 ↓");
  assert.equal(terminal.metrics.find((m) => m.label === "Cost").value, "$0.5000");
  const usage = slice.filter((event) => event.type === "session.usage");
  assert.ok(usage.some((event) => event.usage.inputTokens === 1000 && event.usage.outputTokens === 200 && event.usage.cachedInputTokens === 50));
  const metrics = eventsOf(events, "session.metrics").at(-1);
  assert.equal(metrics.metrics.find((m) => m.label === "Turns").value, "1");
  assert.equal(metrics.metrics.find((m) => m.label === "Calls").value, "1");
  assert.equal(metrics.metrics.find((m) => m.label === "Cost").value, "$0.5000");
  assert.equal(metrics.metrics.find((m) => m.label === "Context").value, "1200/4096");
  const persistence = eventsOf(events, "session.persistence").at(-1).persistence;
  assert.equal(persistence.version, 2);
  assert.equal(persistence.data.sessionId, "s1");
  assert.equal(persistence.data.title, "hello");
  assert.equal(persistence.data.turns.length, 1);
  assert.equal(persistence.data.turns[0].userIndex, 1);
  assert.equal(persistence.data.turns[0].userText, "hello");
  assert.equal(persistence.data.mini.nCalls, 1);
  const frames = recorded(recordFile);
  assert.ok(frames.some((frame) => frame.t === "open" && frame.model === "openai/test-model"));
  assert.ok(frames.some((frame) => frame.t === "prompt" && frame.text === "hello"));
});

test("queued prompts run strictly FIFO with one prompt_result and one terminal event each", async () => {
  const { connection, events, recordFile } = await setup({ env: { FAKE_DELAY_MS: "120" } });
  await connection.send(messagePrompt("first", "c1"));
  await connection.send(messagePrompt("second", "c2"));
  await connection.send(messagePrompt("third", "c3"));
  await waitFor(() => events.filter((event) => event.type === "session.turn" && event.state === "completed").length === 3, { label: "three completed turns" });
  const promptResults = eventsOf(events, "session.prompt_result");
  assert.deepEqual(promptResults.map((event) => event.clientMessageId), ["c1", "c2", "c3"]);
  assert.ok(promptResults.every((event) => event.result.type === "turn"));
  const userRows = eventsOf(events, "timeline.item").map((event) => event.item).filter((item) => item.type === "user_message");
  assert.deepEqual(userRows.map((item) => item.text), ["first", "second", "third"]);
  const starts = events.filter((event) => event.type === "session.turn" && event.state === "started");
  const terminals = events.filter((event) => event.type === "session.turn" && event.state === "completed");
  assert.equal(starts.length, 3);
  assert.equal(terminals.length, 3);
  for (let index = 0; index < 3; index += 1) {
    const startIndex = events.findIndex((event) => event.type === "session.turn" && event.state === "started" && event.turnId === starts[index].turnId);
    const endIndex = events.findIndex((event) => event.type === "session.turn" && event.state === "completed" && event.turnId === starts[index].turnId);
    assert.ok(startIndex < endIndex);
    if (index + 1 < 3) {
      const nextStart = events.findIndex((event) => event.type === "session.turn" && event.state === "started" && event.turnId === starts[index + 1].turnId);
      assert.ok(endIndex < nextStart, "second turn must not start before the first terminal event");
    }
  }
  assert.equal(recorded(recordFile).filter((frame) => frame.t === "prompt").length, 3);
});

test("live steer attaches to the active turn while idle steer starts a turn", async () => {
  const { connection, events, recordFile } = await setup({ env: { FAKE_DELAY_MS: "200" } });
  await connection.send(messagePrompt("active task", "c1"));
  const result = await waitForEvent(events, "session.prompt_result", (event) => event.clientMessageId === "c1");
  const turnId = result.result.turnId;
  await connection.send({ ...messagePrompt("steer explanation", "c-steer"), prompt: { ...messagePrompt("steer explanation", "c-steer").prompt, delivery: "steer" } });
  const steerResult = await waitForEvent(events, "session.prompt_result", (event) => event.clientMessageId === "c-steer");
  assert.deepEqual(steerResult.result, { type: "steer", turnId });
  const steerRow = eventsOf(events, "timeline.item").map((event) => event.item).find((item) => item.type === "user_message" && item.clientMessageId === "c-steer");
  assert.equal(steerRow.text, "steer explanation");
  await waitFor(() => recorded(recordFile).filter((frame) => frame.t === "steer").length === 1, { label: "steer frame recorded" });
  await waitForEvent(events, "session.turn", (event) => event.turnId === turnId && event.state === "completed");
  assert.equal(eventsOf(events, "session.turn").filter((event) => event.state === "completed").length, 1);

  const idleSteer = {
    type: "session.prompt",
    sessionId: "s1",
    prompt: { clientMessageId: "c-idle", delivery: "steer", input: { type: "message", content: [{ type: "text", text: "idle steer task" }] } },
  };
  await connection.send(idleSteer);
  const idleResult = await waitForEvent(events, "session.prompt_result", (event) => event.clientMessageId === "c-idle");
  assert.equal(idleResult.result.type, "turn");
  await waitForEvent(events, "session.turn", (event) => event.turnId === idleResult.result.turnId && event.state === "completed");
  assert.equal(eventsOf(events, "session.turn").filter((event) => event.state === "completed").length, 2);
  assert.equal(eventsOf(events, "session.turn").filter((event) => event.state === "started").length, 2);
});

test("permission lifecycle: allow, deny path, double answer and interrupt while pending", async () => {
  const { connection, events, recordFile } = await setup({ env: { FAKE_PERMISSION: "1" }, config: { mode: "confirm" } });
  await connection.send(messagePrompt("needs approval", "c1"));
  const permission = await waitForEvent(events, "session.permission");
  assert.equal(permission.request.id, "perm-1");
  assert.equal(permission.request.input.command, "echo fake-1");
  assert.equal(permission.request.detail.type, "shell");
  await connection.send({ type: "session.can_stop_runtime", requestId: "while-perm", sessionId: "s1" });
  const busy = await waitForEvent(events, "session.can_stop_runtime", (event) => event.requestId === "while-perm");
  assert.equal(busy.canStop, false);
  await connection.send({
    type: "session.permission",
    sessionId: "s1",
    permissionId: "perm-1",
    response: { behavior: "allow" },
  });
  await waitForEvent(events, "session.permission_resolved", (event) => event.permissionId === "perm-1");
  await waitForEvent(events, "session.turn", (event) => event.state === "completed");
  assert.ok(recorded(recordFile).some((frame) => frame.t === "approval" && frame.id === "perm-1" && frame.allow === true));
  await assert.rejects(
    connection.send({ type: "session.permission", sessionId: "s1", permissionId: "perm-1", response: { behavior: "deny" } }),
    (error) => error.code === "UNKNOWN_PERMISSION",
  );
  await assert.rejects(
    connection.send({ type: "session.permission", sessionId: "s1", permissionId: "missing", response: { behavior: "allow" } }),
    (error) => error.code === "UNKNOWN_PERMISSION",
  );

  await connection.send(messagePrompt("deny this", "c2"));
  const permission2 = await waitForEvent(events, "session.permission", (event) => event.request.id === "perm-2");
  assert.equal(permission2.request.id, "perm-2");
  await connection.send({ type: "session.permission", sessionId: "s1", permissionId: "perm-2", response: { behavior: "deny", message: "not allowed" } });
  await waitForEvent(events, "session.notice", (event) => event.notice.title === "Command declined" && event.notice.description.includes("not allowed"));
  await waitForEvent(events, "session.turn", (event) => event.state === "completed" && event.turnId !== eventsOf(events, "session.turn").find((e) => e.state === "completed").turnId);
  assert.ok(recorded(recordFile).some((frame) => frame.t === "approval" && frame.id === "perm-2" && frame.allow === false && frame.message === "not allowed"));

  await connection.send(messagePrompt("interrupt pending", "c3"));
  const permission3 = await waitForEvent(events, "session.permission", (event) => event.request.id === "perm-3");
  await connection.send({ type: "session.interrupt", requestId: "int-pending", sessionId: "s1" });
  await waitForEvent(events, "request.completed", (event) => event.requestId === "int-pending");
  await waitForEvent(events, "session.permission_resolved", (event) => event.permissionId === permission3.request.id);
  await waitForEvent(events, "session.turn", (event) => event.state === "canceled");
  assert.equal(recorded(recordFile).some((frame) => frame.t === "approval" && frame.id === "perm-3"), false);
});

test("live configure commits atomically, resets nulls, and leaves state untouched on failure", async () => {
  const { connection, events, recordFile } = await setup();
  const configCount = () => eventsOf(events, "session.config").length;
  await connection.send({
    type: "session.configure",
    requestId: "cfg-1",
    sessionId: "s1",
    changes: {
      model: "openai/other-model",
      mode: "yolo",
      thinkingOption: "low",
      providerOptions: { stepLimit: "25", costLimit: "10", commandTimeout: "60", whitelist: ["^echo "] },
    },
  });
  await waitForEvent(events, "request.completed", (event) => event.requestId === "cfg-1");
  let config = eventsOf(events, "session.config").at(-1).config;
  assert.equal(config.model, "openai/other-model");
  assert.equal(config.mode, "yolo");
  assert.equal(config.thinkingOption, "low");
  assert.equal(config.providerOptions.stepLimit, "25");
  assert.equal(config.providerOptions.costLimit, "10");
  assert.equal(config.providerOptions.commandTimeout, "60");
  assert.deepEqual(config.providerOptions.whitelist, ["^echo "]);
  let configureFrame = recorded(recordFile).filter((frame) => frame.t === "configure").at(-1);
  assert.equal(configureFrame.changes.model, "openai/other-model");
  assert.equal(configureFrame.changes.mode, "yolo");
  assert.equal(configureFrame.changes.thinkingEffort, "low");
  assert.equal(configureFrame.changes.stepLimit, 25);
  assert.equal(configureFrame.changes.costLimit, 10);
  assert.equal(configureFrame.changes.commandTimeout, 60);

  const beforeFailures = configCount();
  await connection.send({
    type: "session.configure",
    requestId: "cfg-atomic",
    sessionId: "s1",
    changes: { providerOptions: { stepLimit: 5, apiBase: "http://127.0.0.1:9/v1" } },
  });
  const atomicFailure = await waitForEvent(events, "request.failed", (event) => event.requestId === "cfg-atomic");
  assert.equal(atomicFailure.error.code, "OPTION_NOT_LIVE");
  assert.equal(configCount(), beforeFailures);
  const afterAtomic = eventsOf(events, "session.config").at(-1).config;
  assert.equal(afterAtomic.providerOptions.stepLimit, "25");
  assert.equal(afterAtomic.providerOptions.apiBase, null);

  await connection.send({ type: "session.configure", requestId: "cfg-bad-model", sessionId: "s1", changes: { model: "bad-model" } });
  const modelFailure = await waitForEvent(events, "request.failed", (event) => event.requestId === "cfg-bad-model");
  assert.equal(modelFailure.error.code, "INVALID_OPTION");
  assert.equal(configCount(), beforeFailures);
  await connection.send({ type: "session.configure", requestId: "cfg-unknown", sessionId: "s1", changes: { providerOptions: { stepLimt: 4 } } });
  const unknownFailure = await waitForEvent(events, "request.failed", (event) => event.requestId === "cfg-unknown");
  assert.equal(unknownFailure.error.code, "INVALID_OPTION");
  assert.equal(configCount(), beforeFailures);

  await connection.send({
    type: "session.configure",
    requestId: "cfg-reset",
    sessionId: "s1",
    changes: {
      model: null,
      mode: null,
      thinkingOption: null,
      providerOptions: { stepLimit: null, costLimit: null, whitelist: null, commandTimeout: null },
    },
  });
  await waitForEvent(events, "request.completed", (event) => event.requestId === "cfg-reset");
  config = eventsOf(events, "session.config").at(-1).config;
  assert.equal(config.model, "openai/test-model");
  assert.equal(config.mode, "confirm");
  assert.equal(config.thinkingOption, "high");
  assert.equal(config.providerOptions.stepLimit, "0");
  assert.equal(config.providerOptions.costLimit, "3");
  assert.equal(config.providerOptions.commandTimeout, "120");
  assert.deepEqual(config.providerOptions.whitelist, []);

  await connection.send({ type: "session.configure", requestId: "cfg-weird", sessionId: "s1", changes: { thinkingOption: "mystery" } });
  await waitForEvent(events, "request.completed", (event) => event.requestId === "cfg-weird");
  config = eventsOf(events, "session.config").at(-1).config;
  assert.equal(config.thinkingOption, "mystery");
  configureFrame = recorded(recordFile).filter((frame) => frame.t === "configure").at(-1);
  assert.equal(configureFrame.changes.thinkingEffort, null);
});

test("metrics and permission events are withheld when their capability is not negotiated", async () => {
  const ctx = await connect({ offered: ["prompt.message", "session.persistence"] });
  connections.push(ctx.connection);
  await openSession(ctx.connection, "s1", { env: { FAKE_PERMISSION: "1" }, config: { mode: "confirm" } });
  await ctx.connection.send(messagePrompt("needs approval but capability is absent", "c1"));
  await waitForEvent(ctx.events, "session.turn", (event) => event.state === "completed");
  assert.deepEqual([...ctx.events.find((event) => event.type === "session.opened").capabilities], ["prompt.message", "session.persistence"]);
  assert.equal(ctx.events.some((event) => event.type === "session.metrics"), false);
  assert.equal(ctx.events.some((event) => event.type === "session.permission"), false);
  assert.equal(ctx.events.some((event) => event.type === "session.permission_resolved"), false);
  assert.equal(
    ctx.events.some((event) => event.type === "timeline.item" && event.item.type === "plugin"),
    false,
  );
});

test("commands: /compact, /status, unknown command, full refusal and output-schema refusal", async () => {
  const { connection, events, recordFile } = await setup();
  await connection.send(commandPrompt("compact", "cmd-compact"));
  const compactResult = await waitForEvent(events, "session.prompt_result", (event) => event.clientMessageId === "cmd-compact");
  assert.deepEqual(compactResult.result, { type: "completed" });
  const compactionItems = eventsOf(events, "timeline.item").map((event) => event.item).filter((item) => item.type === "compaction");
  assert.deepEqual(compactionItems.map((item) => [item.id, item.status, item.trigger]), [
    ["compaction:manual-1", "loading", "manual"],
    ["compaction:manual-1", "completed", "manual"],
  ]);
  assert.equal(eventsOf(events, "session.turn").filter((event) => event.state === "started").length, 0);
  assert.ok(recorded(recordFile).some((frame) => frame.t === "compact"));

  await connection.send(commandPrompt("status", "cmd-status"));
  const statusResult = await waitForEvent(events, "session.prompt_result", (event) => event.clientMessageId === "cmd-status");
  assert.deepEqual(statusResult.result, { type: "completed" });
  const statusNotice = await waitForEvent(events, "session.notice", (event) => event.notice.title === "Session status");
  for (const fragment of ["Model: openai/test-model", "Mode: confirm", "Options:", "Calls:", "Cost:", "Context:"]) {
    assert.match(statusNotice.notice.description, new RegExp(fragment.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")));
  }

  await connection.send(commandPrompt("nope", "cmd-nope"));
  const unknownResult = await waitForEvent(events, "session.prompt_result", (event) => event.clientMessageId === "cmd-nope");
  assert.equal(unknownResult.result.type, "failed");
  assert.equal(unknownResult.result.error.code, "UNKNOWN_COMMAND");

  await connection.send(messagePrompt("must refuse schema", "c-schema", { outputSchema: { type: "object" } }));
  const schemaResult = await waitForEvent(events, "session.prompt_result", (event) => event.clientMessageId === "c-schema");
  assert.equal(schemaResult.result.type, "failed");
  assert.equal(schemaResult.result.error.code, "UNSUPPORTED_PROMPT");
  assert.equal(recorded(recordFile).some((frame) => frame.t === "prompt" && frame.text === "must refuse schema"), false);
  await connection.send(messagePrompt("   ", "c-empty"));
  const emptyResult = await waitForEvent(events, "session.prompt_result", (event) => event.clientMessageId === "c-empty");
  assert.equal(emptyResult.result.error.code, "EMPTY_PROMPT");
  await connection.send({
    type: "session.prompt",
    sessionId: "s1",
    prompt: { clientMessageId: "c-img", delivery: "auto", input: { type: "message", content: [{ type: "image", mimeType: "image/svg+xml", data: "abc=" }] } },
  });
  const imageResult = await waitForEvent(events, "session.prompt_result", (event) => event.clientMessageId === "c-img");
  assert.equal(imageResult.result.error.code, "INVALID_ATTACHMENT");
  const full = await setup({ env: {}, config: { providerOptions: { contextClass: "full" } } });
  await full.connection.send({ ...commandPrompt("compact", "cmd-full"), sessionId: "s1" });
  const fullResult = await waitForEvent(full.events, "session.prompt_result", (event) => event.clientMessageId === "cmd-full");
  assert.equal(fullResult.result.type, "failed");
  assert.equal(fullResult.result.error.code, "COMPACTION_DISABLED");
  assert.equal(recorded(full.recordFile).some((frame) => frame.t === "compact"), false);
});

test("idle cleanup safety, persistence replay and history skip", async () => {
  const { connection, events, sessionEnv, cwd, recordFile } = await setup();
  await connection.send({ type: "session.can_stop_runtime", requestId: "idle-1", sessionId: "s1" });
  const idle = await waitForEvent(events, "session.can_stop_runtime", (event) => event.requestId === "idle-1");
  assert.equal(idle.canStop, true);
  await runTurn(connection, events, "hello replay", "c1");
  await connection.send({ type: "session.can_stop_runtime", requestId: "idle-2", sessionId: "s1" });
  const idle2 = await waitForEvent(events, "session.can_stop_runtime", (event) => event.requestId === "idle-2");
  assert.equal(idle2.canStop, true);
  const persistence = eventsOf(events, "session.persistence").at(-1).persistence;
  await connection.send({ type: "session.close", requestId: "close-1", sessionId: "s1" });
  await waitForEvent(events, "request.completed", (event) => event.requestId === "close-1");
  await connection.send({ type: "session.can_stop_runtime", requestId: "gone", sessionId: "s1" });
  const gone = await waitForEvent(events, "request.failed", (event) => event.requestId === "gone");
  assert.equal(gone.error.code, "UNKNOWN_SESSION");

  await openSession(connection, "s1-replay", { env: { ...sessionEnv, FAKE_RECORD: recordFile }, config: { cwd }, persistence: { ...persistence, data: { ...persistence.data, sessionId: "s1-replay" } }, history: "replay" });
  const replayEvents = events.slice(events.findIndex((event) => event.sessionId === "s1-replay" && event.type === "session.opened"));
  const types = replayEvents.map((event) => event.type);
  const readyIndex = types.indexOf("session.ready");
  const beforeReady = replayEvents.slice(0, readyIndex);
  const items = beforeReady.filter((event) => event.type === "timeline.item").map((event) => event.item);
  assert.deepEqual(items.map((item) => item.type), ["user_message", "reasoning", "assistant_message", "tool_call", "plugin"]);
  assert.equal(items[0].text, "hello replay");
  assert.deepEqual(items[0].revertToken, { msgIndex: 1 });
  assert.equal(items[3].id, "tool:call-1");
  assert.equal(items[3].status, "completed");
  assert.equal(items[3].detail.output, "fake output 1\n");
  const replayedTurn = beforeReady.find((event) => event.type === "session.turn");
  assert.equal(replayedTurn.state, "completed");
  assert.ok(replayedTurn.metrics.length > 0);
  assert.ok(types.indexOf("session.config") > readyIndex - 1 - 3, "config must come after replay rows");
  const openFrames = recorded(recordFile).filter((frame) => frame.t === "open");
  assert.ok(openFrames.at(-1).resumeMini);

  await openSession(connection, "s1-skip", { env: { ...sessionEnv, FAKE_RECORD: recordFile }, config: { cwd }, persistence: { ...persistence, data: { ...persistence.data, sessionId: "s1-skip" } }, history: "skip" });
  const skipStart = events.findIndex((event) => event.sessionId === "s1-skip" && event.type === "session.opened");
  const skipEvents = events.slice(skipStart);
  const skipReady = skipEvents.findIndex((event) => event.type === "session.ready");
  const skipBeforeReady = skipEvents.slice(0, skipReady);
  assert.equal(skipBeforeReady.some((event) => event.type === "timeline.item" || event.type === "session.turn"), false);
  assert.deepEqual(skipBeforeReady.map((event) => event.type).filter((type) => ["session.opened", "session.config", "session.commands", "session.ready"].includes(type)), ["session.opened", "session.config", "session.commands"]);
});

test("history listing, search, archive and unarchive persist", async () => {
  const { connection, events } = await setup();
  await runTurn(connection, events, "First human title", "c1");
  const persistence = eventsOf(events, "session.persistence").at(-1).persistence;
  await connection.send({ type: "sessions", requestId: "list-1", query: "human", cwd: events.find((e) => e.type === "session.opened").cwd });
  let listed = await waitForEvent(events, "sessions", (event) => event.requestId === "list-1");
  if (listed.sessions.length === 0) {
    await connection.send({ type: "sessions", requestId: "list-2", query: "human", cwd: events.find((e) => e.type === "session.opened").cwd });
    listed = await waitForEvent(events, "sessions", (event) => event.requestId === "list-2");
  }
  assert.equal(listed.sessions.length, 1);
  assert.equal(listed.sessions[0].title, "First human title");
  assert.equal(listed.sessions[0].persistence.version, 2);
  assert.equal(listed.sessions[0].cwd, events.find((e) => e.type === "session.opened").cwd);
  await connection.send({ type: "session.archive", requestId: "archive-1", persistence });
  await waitForEvent(events, "request.completed", (event) => event.requestId === "archive-1");
  await connection.send({ type: "sessions", requestId: "list-3", cwd: events.find((e) => e.type === "session.opened").cwd });
  const archivedList = await waitForEvent(events, "sessions", (event) => event.requestId === "list-3");
  assert.equal(archivedList.sessions.some((row) => row.persistence.data.sessionId === "s1"), false);
  await connection.send({ type: "session.unarchive", requestId: "unarchive-1", persistence });
  await waitForEvent(events, "request.completed", (event) => event.requestId === "unarchive-1");
  await connection.send({ type: "sessions", requestId: "list-4", cwd: events.find((e) => e.type === "session.opened").cwd });
  const restoredList = await waitForEvent(events, "sessions", (event) => event.requestId === "list-4");
  assert.equal(restoredList.sessions.some((row) => row.persistence.data.sessionId === "s1"), true);
});

test("conversation rewind truncates turns, refuses busy/files and survives replay", async () => {
  const { connection, events, recordFile, cwd, sessionEnv } = await setup();
  const first = await runTurn(connection, events, "one", "c1");
  const second = await runTurn(connection, events, "two", "c2");
  const before = eventsOf(events, "session.persistence").at(-1).persistence;
  assert.equal(before.data.turns.length, 2);
  const secondUserRow = eventsOf(events, "timeline.item").map((event) => event.item).find((item) => item.type === "user_message" && item.clientMessageId === "c2");
  assert.deepEqual(secondUserRow.revertToken, { msgIndex: 5 });
  for (const scope of ["files", "both"]) {
    await connection.send({ type: "session.revert", requestId: `rev-${scope}`, sessionId: "s1", token: { msgIndex: 5 }, scope });
    const failed = await waitForEvent(events, "request.failed", (event) => event.requestId === `rev-${scope}`);
    assert.equal(failed.error.code, "REVERT_FILES_UNSUPPORTED");
  }
  await connection.send({ type: "session.revert", requestId: "rev-bad-token", sessionId: "s1", token: {}, scope: "conversation" });
  const badToken = await waitForEvent(events, "request.failed", (event) => event.requestId === "rev-bad-token");
  assert.equal(badToken.error.code, "NO_REVERT_TOKEN");
  await connection.send({ type: "session.revert", requestId: "rev-1", sessionId: "s1", token: { msgIndex: 5 }, scope: "conversation" });
  await waitForEvent(events, "request.completed", (event) => event.requestId === "rev-1");
  assert.ok(recorded(recordFile).some((frame) => frame.t === "rewind" && frame.keepIndex === 5));
  const after = eventsOf(events, "session.persistence").at(-1).persistence;
  assert.equal(after.data.turns.length, 1);
  assert.equal(after.data.turns[0].turnId, first.turnId);
  assert.equal(after.data.mini.messages.length, 5);
  assert.equal(eventsOf(events, "session.metrics").at(-1).metrics.find((m) => m.label === "Turns").value, "1");
  await connection.send({ type: "session.can_stop_runtime", requestId: "post-rewind", sessionId: "s1" });
  const idle = await waitForEvent(events, "session.can_stop_runtime", (event) => event.requestId === "post-rewind");
  assert.equal(idle.canStop, true);

  await openSession(connection, "rewound-replay", {
    env: { ...sessionEnv, FAKE_RECORD: recordFile },
    config: { cwd },
    persistence: { ...after, data: { ...after.data, sessionId: "rewound-replay" } },
    history: "replay",
  });
  const start = events.findIndex((event) => event.sessionId === "rewound-replay" && event.type === "session.opened");
  const ready = events.findIndex((event, index) => index > start && event.sessionId === "rewound-replay" && event.type === "session.ready");
  const rows = events.slice(start, ready).filter((event) => event.type === "timeline.item").map((event) => event.item);
  assert.equal(rows.filter((item) => item.type === "user_message").length, 1);
  assert.equal(rows.find((item) => item.type === "user_message").text, "one");
  assert.equal(rows.some((item) => item.type === "user_message" && item.text === "two"), false);

  const busy = await setup({ env: { FAKE_DELAY_MS: "200" } });
  await busy.connection.send(messagePrompt("busy", "busy-c"));
  await waitForEvent(busy.events, "session.turn", (event) => event.state === "started");
  await busy.connection.send({ type: "session.revert", requestId: "rev-busy", sessionId: "s1", token: { msgIndex: 1 }, scope: "conversation" });
  const busyFail = await waitForEvent(busy.events, "request.failed", (event) => event.requestId === "rev-busy");
  assert.equal(busyFail.error.code, "REVERT_BUSY");
  await waitForEvent(busy.events, "session.turn", (event) => event.state === "completed");
});

test("interrupt during a turn cancels it, completes the request and the session remains usable", async () => {
  const { connection, events } = await setup({ env: { FAKE_DELAY_MS: "2000" } });
  await connection.send(messagePrompt("slow", "c1"));
  const result = await waitForEvent(events, "session.prompt_result", (event) => event.clientMessageId === "c1");
  const turnId = result.result.turnId;
  await connection.send({ type: "session.interrupt", requestId: "int-1", sessionId: "s1" });
  await waitForEvent(events, "request.completed", (event) => event.requestId === "int-1");
  await waitForEvent(events, "session.turn", (event) => event.turnId === turnId && event.state === "canceled");
  assert.equal(eventsOf(events, "session.closed").length, 0);
  await connection.send({ type: "session.can_stop_runtime", requestId: "after-int", sessionId: "s1" });
  const canStop = await waitForEvent(events, "session.can_stop_runtime", (event) => event.requestId === "after-int");
  assert.equal(canStop.canStop, true);
  await connection.send({ type: "session.close", requestId: "close-int", sessionId: "s1" });
  await waitForEvent(events, "request.completed", (event) => event.requestId === "close-int");
  assert.equal(eventsOf(events, "session.closed").length, 0);
});

test("bridge crash fails the active turn and closes the session; malformed frames are isolated", async () => {
  const crashed = await setup({ env: { FAKE_CRASH_ON_PROMPT: "1", FAKE_CRASH_CODE: "9" } });
  await crashed.connection.send(messagePrompt("crash", "c1"));
  const failedTurn = await waitForEvent(crashed.events, "session.turn", (event) => event.state === "failed");
  assert.equal(failedTurn.error.code, "BRIDGE_EXITED");
  const closed = await waitForEvent(crashed.events, "session.closed");
  assert.equal(closed.error.code, "BRIDGE_EXITED");
  await crashed.connection.send(messagePrompt("after crash", "c2"));
  const afterCrash = await waitForEvent(crashed.events, "session.prompt_result", (event) => event.clientMessageId === "c2");
  assert.equal(afterCrash.result.type, "failed");
  assert.equal(afterCrash.result.error.code, "CONNECTION_CLOSED");

  const garbage = await setup({ env: { FAKE_MALFORMED_LINE: "1" } });
  await garbage.connection.send(messagePrompt("garbage line", "c1"));
  const garbageTurn = await waitForEvent(garbage.events, "session.turn", (event) => event.state === "completed");
  assert.equal(garbageTurn.state, "completed");

  const malformed = await setup({ env: { FAKE_MALFORMED_TURN_END: "1" } });
  await malformed.connection.send(messagePrompt("bad frame", "c1"));
  const badTurn = await waitForEvent(malformed.events, "session.turn", (event) => event.state === "failed");
  assert.equal(badTurn.error.code, "BRIDGE_EXCEPTION");
  await malformed.connection.send(messagePrompt("recover", "c2"));
  const recovered = await waitForEvent(malformed.events, "session.turn", (event) => event.turnId !== badTurn.turnId && event.state === "completed");
  assert.equal(recovered.state, "completed");
});

test("launch wrap is passed to the bridge process", async () => {
  const dir = mkdtempSync(join(tmpdir(), "mini-wrap-"));
  const recordPath = join(dir, "invocation.json");
  const { events } = await setup({ env: { FAKE_WRAP_RECORD: recordPath }, config: { wrap: [process.execPath, WRAP_WRITER] } });
  assert.ok(events.some((event) => event.type === "session.ready"));
  const invocation = JSON.parse(readFileSync(recordPath, "utf8"));
  assert.deepEqual(invocation, [process.execPath, FAKE_BRIDGE]);
});

test("provider launch environment reaches the bridge and is redacted", async () => {
  const sentinel = "sk-launch-only-SENTINEL-778899";
  const { events } = await setup({
    launchEnvExtra: { MINI_SWE_ONLY_SECRET: sentinel },
    env: { FAKE_ECHO_ENV_NAME: "MINI_SWE_ONLY_SECRET" },
  });
  const notice = events.find((event) => event.type === "session.notice" && event.notice.title === "Env check");
  assert.ok(notice, "fake bridge should echo the launch-only env variable");
  assert.match(notice.notice.description, /\[redacted\]/u);
  assert.equal(JSON.stringify(events).includes(sentinel), false);
});

test("archiving an open session stays archived across later live persistence writes", async () => {
  const { connection, events, cwd } = await setup();
  await runTurn(connection, events, "archive me", "c1");
  const persistence = eventsOf(events, "session.persistence").at(-1).persistence;
  await connection.send({ type: "session.archive", requestId: "archive-live", persistence });
  await waitForEvent(events, "request.completed", (event) => event.requestId === "archive-live");
  assert.equal((await listSessions(undefined, cwd)).length, 0);
  await connection.send({
    type: "session.configure",
    requestId: "cfg-after-archive",
    sessionId: "s1",
    changes: { providerOptions: { costLimit: "10" } },
  });
  await waitForEvent(events, "request.completed", (event) => event.requestId === "cfg-after-archive");
  assert.equal((await listSessions(undefined, cwd)).length, 0);
  await connection.send({ type: "session.unarchive", requestId: "unarchive-live", persistence });
  await waitForEvent(events, "request.completed", (event) => event.requestId === "unarchive-live");
  const rows = await listSessions(undefined, cwd);
  assert.equal(rows.length, 1);
  assert.equal(rows[0].persistence.data.sessionId, "s1");
});

test("archive and a concurrently dispatched configure cannot resurrect a stale unarchived record", async () => {
  const { connection, events, cwd } = await setup();
  await runTurn(connection, events, "archive race", "c1");
  const persistence = eventsOf(events, "session.persistence").at(-1).persistence;
  await Promise.all([
    connection.send({ type: "session.archive", requestId: "archive-concurrent", persistence }),
    connection.send({
      type: "session.configure",
      requestId: "cfg-concurrent",
      sessionId: "s1",
      changes: { providerOptions: { costLimit: "10" } },
    }),
  ]);
  await waitForEvent(events, "request.completed", (event) => event.requestId === "archive-concurrent");
  await waitForEvent(events, "request.completed", (event) => event.requestId === "cfg-concurrent");
  const stored = await readStoredSession("s1");
  assert.equal(stored.archived, true);
  assert.equal((await listSessions(undefined, cwd)).length, 0);
});

test("request.cancel never desyncs an already-sent configure from the bridge", async () => {
  const { connection, events } = await setup({ env: { FAKE_DELAY_CONFIGURE_MS: "400" } });
  const configBefore = eventsOf(events, "session.config").at(-1).config;
  const configurePending = connection.send({
    type: "session.configure",
    requestId: "cfg-cancelled",
    sessionId: "s1",
    changes: { providerOptions: { costLimit: "10" } },
  });
  await sleep(20);
  await connection.send({ type: "request.cancel", requestId: "cfg-cancelled" });
  await configurePending;
  await waitForEvent(events, "request.completed", (event) => event.requestId === "cfg-cancelled");
  assert.notEqual(configBefore.providerOptions.costLimit, "10");
  assert.equal(eventsOf(events, "session.config").at(-1).config.providerOptions.costLimit, "10");
});

test("steer with clearPendingPermissions denies the pending card and is accepted", async () => {
  const { connection, events, recordFile } = await setup({ env: { FAKE_PERMISSION: "1" }, config: { mode: "confirm" } });
  await connection.send(messagePrompt("ask first", "c1"));
  const permission = await waitForEvent(events, "session.permission");
  await connection.send({
    type: "session.prompt",
    sessionId: "s1",
    prompt: {
      clientMessageId: "c-steer-clear",
      delivery: "steer",
      clearPendingPermissions: true,
      input: { type: "message", content: [{ type: "text", text: "steer now" }] },
    },
  });
  const steerResult = await waitForEvent(events, "session.prompt_result", (event) => event.clientMessageId === "c-steer-clear");
  assert.equal(steerResult.result.type, "steer");
  await waitForEvent(events, "session.permission_resolved", (event) => event.permissionId === permission.request.id);
  await waitForEvent(events, "session.turn", (event) => event.state === "completed");
  await waitFor(() => recorded(recordFile).some((frame) => frame.t === "approval" && frame.id === permission.request.id), {
    label: "approval frame recorded",
  });
  const approval = recorded(recordFile).find((frame) => frame.t === "approval" && frame.id === permission.request.id);
  assert.equal(approval.allow, false);
  assert.match(approval.message, /steering message/u);
  assert.ok(recorded(recordFile).some((frame) => frame.t === "steer" && frame.text === "steer now"));
});

test("unapplied steers run in arrival order as silent continuation turns without duplicate rows", async () => {
  const { connection, events, recordFile } = await setup({
    env: { FAKE_UNAPPLIED_STEERS: "first correction|second correction" },
  });
  await connection.send(messagePrompt("main task", "c1"));
  await waitFor(
    () => events.filter((event) => event.type === "session.turn" && event.state === "completed").length === 3,
    { label: "three completed turns" },
  );
  const results = eventsOf(events, "session.prompt_result");
  assert.equal(results.length, 1);
  assert.equal(results[0].clientMessageId, "c1");
  const userRows = eventsOf(events, "timeline.item")
    .map((event) => event.item)
    .filter((item) => item.type === "user_message");
  assert.deepEqual(userRows.map((item) => item.text), ["main task"]);
  await waitFor(
    () =>
      recorded(recordFile)
        .filter((frame) => frame.t === "prompt")
        .map((frame) => frame.text)
        .join("|") === "main task|first correction|second correction",
    { label: "prompt frames in arrival order" },
  );
});
