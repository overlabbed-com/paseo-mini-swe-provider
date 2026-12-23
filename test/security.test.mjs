import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, test } from "node:test";
import {
  ALL_CAPABILITIES,
  FAKE_BRIDGE,
  connect,
  newHome,
  openSession,
  sleep,
  waitForEvent,
} from "./host_helpers.mjs";
import { pathFor } from "../server/internal/store.ts";

const connections = [];
beforeEach(() => {
  newHome();
});
afterEach(async () => {
  for (const connection of connections.splice(0)) await connection.close().catch(() => {});
});

function prompt(text, clientMessageId = "c1") {
  return {
    type: "session.prompt",
    sessionId: "s1",
    prompt: { clientMessageId, delivery: "auto", input: { type: "message", content: [{ type: "text", text }] } },
  };
}

test("gateway routing guard rejects models at open and live configure before any turn", async () => {
  const ctx = await connect();
  connections.push(ctx.connection);
  const cwd = mkdtempSync(join(tmpdir(), "mini-guard-"));
  const base = {
    cwd,
    env: { PATH: process.env.PATH, MINI_SWE_BRIDGE: FAKE_BRIDGE },
    mcpServers: {},
    settings: {},
    persist: true,
    mode: "confirm",
    model: "anthropic/claude-sonnet-4-5",
    providerOptions: { apiBase: "http://gateway.example/v1" },
  };
  await ctx.connection.send({ type: "session.open", requestId: "open-cloud", sessionId: "cloud", config: base, history: "skip" });
  const cloud = await waitForEvent(ctx.events, "request.failed", (event) => event.requestId === "open-cloud");
  assert.equal(cloud.error.code, "MODEL_NOT_ALLOWED");
  await ctx.connection.send({
    type: "session.open",
    requestId: "open-unlisted",
    sessionId: "unlisted",
    config: { ...base, model: "openai/not-in-catalog" },
    history: "skip",
  });
  const unlisted = await waitForEvent(ctx.events, "request.failed", (event) => event.requestId === "open-unlisted");
  assert.equal(unlisted.error.code, "UNKNOWN_MODEL");
  await ctx.connection.send({
    type: "session.open",
    requestId: "open-bare",
    sessionId: "bare",
    config: { ...base, model: "gpt-4o" },
    history: "skip",
  });
  const bare = await waitForEvent(ctx.events, "request.failed", (event) => event.requestId === "open-bare");
  assert.equal(bare.error.code, "MODEL_NOT_ALLOWED");

  await openSession(ctx.connection, "s1", { config: { ...base, model: "openai/test-model" } });
  const configCount = ctx.events.filter((event) => event.type === "session.config").length;
  await ctx.connection.send({ type: "session.configure", requestId: "cfg-cloud", sessionId: "s1", changes: { model: "anthropic/claude-sonnet-4-5" } });
  const cfgCloud = await waitForEvent(ctx.events, "request.failed", (event) => event.requestId === "cfg-cloud");
  assert.equal(cfgCloud.error.code, "MODEL_NOT_ALLOWED");
  await ctx.connection.send({ type: "session.configure", requestId: "cfg-unknown", sessionId: "s1", changes: { model: "openai/not-in-catalog" } });
  const cfgUnknown = await waitForEvent(ctx.events, "request.failed", (event) => event.requestId === "cfg-unknown");
  assert.equal(cfgUnknown.error.code, "UNKNOWN_MODEL");
  assert.equal(ctx.events.filter((event) => event.type === "session.config").length, configCount);
  assert.equal(ctx.events.filter((event) => event.type === "session.config").at(-1).config.model, "openai/test-model");
  await ctx.connection.send(prompt("should not run"));
  await waitForEvent(ctx.events, "session.turn", (event) => event.state === "completed");
  assert.equal(ctx.events.some((event) => event.type === "timeline.item" && event.item.type === "tool_call" && event.item.detail.command.includes("cloud")), false);
});

test("gateway catalog omits non-openai ids with a notice", async () => {
  const ctx = await connect({
    launchEnvExtra: {
      MINI_SWE_MODELS: "openai/allowed|Allowed,anthropic/cloud|Cloud",
      MSWEA_MODEL_NAME: "anthropic/cloud",
    },
  });
  connections.push(ctx.connection);
  await openSession(ctx.connection, "s1", {
    config: { model: "openai/allowed", providerOptions: { apiBase: "http://gateway.example/v1" } },
  });
  const config = ctx.events.filter((event) => event.type === "session.config").at(-1).config;
  assert.deepEqual(config.models.map((m) => m.id), ["openai/allowed"]);
  assert.equal(config.defaultModel ?? "openai/allowed", "openai/allowed");
  assert.equal(JSON.stringify(config.models).includes("anthropic/cloud"), false);
  const notice = ctx.events.find((event) => event.type === "session.notice" && event.notice.title.includes("omitted"));
  assert.ok(notice, "gateway omission notice expected");
  assert.match(notice.notice.description, /anthropic\/cloud/);
});

test("credential values never appear in events, logs or persistence", async () => {
  const secret = "sk-live-SENTINEL-VALUE-1234567890";
  const captured = [];
  const originalLog = console.log;
  const originalError = console.error;
  const originalWarn = console.warn;
  console.log = (...args) => captured.push(args.join(" "));
  console.error = (...args) => captured.push(args.join(" "));
  console.warn = (...args) => captured.push(args.join(" "));
  try {
    const ctx = await connect();
    connections.push(ctx.connection);
    const cwd = mkdtempSync(join(tmpdir(), "mini-secret-"));
    await openSession(ctx.connection, "s1", {
      cwd,
      env: {
        OPENAI_API_KEY: secret,
        FAKE_LEAK_VALUE: secret,
        FAKE_STDERR_LEAK: secret,
      },
    });
    const notice = ctx.events.find((event) => event.type === "session.notice" && event.notice.title === "Leak check");
    assert.ok(notice);
    assert.equal(notice.notice.description.includes(secret), false);
    assert.match(notice.notice.description, /\[redacted\]/);
    await ctx.connection.send(prompt(`please handle ${secret}`, "c-secret"));
    await waitForEvent(ctx.events, "session.turn", (event) => event.state === "completed");
    const persistence = ctx.events.filter((event) => event.type === "session.persistence").at(-1).persistence;
    assert.equal(JSON.stringify(ctx.events).includes(secret), false);
    assert.equal(JSON.stringify(persistence).includes(secret), false);
    const stored = readFileSync(pathFor("s1"), "utf8");
    assert.equal(stored.includes(secret), false);
    assert.equal(captured.some((line) => line.includes(secret)), false);
    assert.ok(captured.some((line) => line.includes("[mini-swe]") && line.includes("[redacted]")));
  } finally {
    console.log = originalLog;
    console.error = originalError;
    console.warn = originalWarn;
  }
});

test("secret-shaped provider options are rejected without echoing their values", async () => {
  const ctx = await connect();
  connections.push(ctx.connection);
  const secret = "sk-option-SENTINEL-987654321";
  const cwd = mkdtempSync(join(tmpdir(), "mini-secret-option-"));
  const base = {
    cwd,
    env: { PATH: process.env.PATH, MINI_SWE_BRIDGE: FAKE_BRIDGE },
    mcpServers: {},
    settings: {},
    persist: true,
    mode: "confirm",
    model: "openai/test-model",
  };
  for (const [index, providerOptions] of [
    { apiKey: secret },
    { OPENAI_API_KEY: secret },
    { modelKwargs: { api_key: secret } },
  ].entries()) {
    const requestId = `secret-open-${index}`;
    await ctx.connection.send({ type: "session.open", requestId, sessionId: `sec-${index}`, config: { ...base, providerOptions }, history: "skip" });
    const failed = await waitForEvent(ctx.events, "request.failed", (event) => event.requestId === requestId);
    assert.equal(failed.error.code, "INVALID_OPTION");
    assert.equal(JSON.stringify(failed).includes(secret), false);
  }
});

test("invalid whitelist fails closed and an unoffered permission capability denies without emitting permission events", async () => {
  const ctx = await connect();
  connections.push(ctx.connection);
  const cwd = mkdtempSync(join(tmpdir(), "mini-whitelist-"));
  await ctx.connection.send({
    type: "session.open",
    requestId: "bad-whitelist",
    sessionId: "bad-wl",
    config: {
      cwd,
      env: { PATH: process.env.PATH, MINI_SWE_BRIDGE: FAKE_BRIDGE },
      mcpServers: {},
      settings: {},
      persist: true,
      mode: "confirm",
      model: "openai/test-model",
      providerOptions: { whitelist: ["["] },
    },
    history: "skip",
  });
  const badWl = await waitForEvent(ctx.events, "request.failed", (event) => event.requestId === "bad-whitelist");
  assert.equal(badWl.error.code, "INVALID_WHITELIST");

  const noPermission = await connect({ offered: ["prompt.message", "session.persistence"] });
  connections.push(noPermission.connection);
  const recordDir = mkdtempSync(join(tmpdir(), "mini-no-perm-record-"));
  const recordFile = join(recordDir, "frames.ndjson");
  await openSession(noPermission.connection, "s1", {
    env: { FAKE_PERMISSION: "1", FAKE_RECORD: recordFile },
    config: { mode: "confirm" },
  });
  await noPermission.connection.send(prompt("ask"));
  await waitForEvent(noPermission.events, "session.turn", (event) => event.state === "completed");
  assert.equal(noPermission.events.some((event) => event.type === "session.permission"), false);
  const frames = existsSync(recordFile) ? readFileSync(recordFile, "utf8").trim().split("\n").map((line) => JSON.parse(line)) : [];
  const approval = frames.find((frame) => frame.t === "approval");
  assert.ok(approval);
  assert.equal(approval.allow, false);
  assert.match(approval.message, /does not support command approvals/i);
});

test("split stderr chunks are redacted as complete lines and oversized bridge lines are dropped", async () => {
  const secret = "sk-split-SENTINEL-123456789";
  const captured = [];
  const originalLog = console.log;
  const originalWarn = console.warn;
  console.log = (...args) => captured.push(args.join(" "));
  console.warn = (...args) => captured.push(args.join(" "));
  try {
    const ctx = await connect();
    connections.push(ctx.connection);
    await openSession(ctx.connection, "s1", {
      env: { OPENAI_API_KEY: secret, FAKE_SPLIT_STDERR_VALUE: secret },
    });
    await waitForEvent(ctx.events, "session.ready");
    await sleep(150);
    await ctx.connection.close();
    assert.equal(captured.some((line) => line.includes(secret)), false);
    assert.equal(captured.some((line) => line.includes("sk-split-")), false);
    assert.ok(captured.some((line) => line.includes("[redacted]")));

    const boundarySecret = "sk-live-BOUNDARY-SECRET-1234567890";
    captured.length = 0;
    const boundary = await connect();
    connections.push(boundary.connection);
    await openSession(boundary.connection, "s1", {
      env: { OPENAI_API_KEY: boundarySecret, FAKE_BOUNDARY_STDERR_VALUE: boundarySecret },
    });
    await waitForEvent(boundary.events, "session.ready");
    await sleep(200);
    await boundary.connection.close();
    assert.equal(captured.some((line) => line.includes(boundarySecret)), false);
    assert.equal(captured.some((line) => line.includes("sk-live-BOUNDARY-SECRET")), false);
    assert.equal(captured.some((line) => line.includes("SECRET-1234567890")), false);

    const alignedSecret = "sk-live-ALIGNED-SECRET-1234567890";
    captured.length = 0;
    const aligned = await connect();
    connections.push(aligned.connection);
    await openSession(aligned.connection, "s1", {
      env: { OPENAI_API_KEY: alignedSecret, FAKE_ALIGNED_STDERR_VALUE: alignedSecret },
    });
    await waitForEvent(aligned.events, "session.ready");
    await sleep(200);
    await aligned.connection.close();
    assert.equal(captured.some((line) => line.includes(alignedSecret)), false);
    assert.equal(captured.some((line) => line.includes("sk-live-ALIGNED")), false);
    assert.equal(captured.some((line) => line.includes("ALIGNED-SECRET")), false);

    const big = await connect();
    connections.push(big.connection);
    await openSession(big.connection, "s1", { env: { FAKE_HUGE_LINE: "1" } });
    assert.ok(big.events.some((event) => event.type === "session.ready"));
  } finally {
    console.log = originalLog;
    console.warn = originalWarn;
  }
});

test("session-only credential values are scrubbed from validation errors", async () => {
  const ctx = await connect();
  connections.push(ctx.connection);
  const secret = "sk-session-only-SENTINEL-778899";
  await openSession(ctx.connection, "s1", { env: { SESSION_API_KEY: secret, GITHUB_PAT: secret } });
  await ctx.connection.send({
    type: "session.prompt",
    sessionId: "s1",
    prompt: {
      clientMessageId: "c-secret-image",
      delivery: "auto",
      input: { type: "message", content: [{ type: "image", mimeType: secret, data: "aGVsbG8=" }] },
    },
  });
  const failed = await waitForEvent(ctx.events, "session.prompt_result", (event) => event.clientMessageId === "c-secret-image");
  assert.equal(failed.result.type, "failed");
  assert.equal(failed.result.error.code, "INVALID_ATTACHMENT");
  assert.equal(JSON.stringify(failed).includes(secret), false);
});
