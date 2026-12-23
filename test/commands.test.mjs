import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, test } from "node:test";
import { connect, newHome, openSession, waitForEvent } from "./host_helpers.mjs";

const connections = [];
beforeEach(() => newHome());
afterEach(async () => {
  for (const connection of connections.splice(0)) await connection.close().catch(() => {});
});

async function open(offered, config = {}) {
  const ctx = await connect({ offered });
  connections.push(ctx.connection);
  await openSession(ctx.connection, "s1", { config: { cwd: mkdtempSync(join(tmpdir(), "mini-commands-")), ...config } });
  return ctx;
}

function command(name, clientMessageId, args = "") {
  return {
    type: "session.prompt",
    sessionId: "s1",
    prompt: { clientMessageId, delivery: "auto", input: { type: "command", name, arguments: args } },
  };
}

test("compact and status commands complete without starting a turn", async () => {
  const { connection, events } = await open(undefined);
  await connection.send(command("/compact", "c-compact"));
  const compact = await waitForEvent(events, "session.prompt_result", (event) => event.clientMessageId === "c-compact");
  assert.deepEqual(compact.result, { type: "completed" });
  assert.equal(events.filter((event) => event.type === "session.turn" && event.state === "started").length, 0);
  assert.deepEqual(
    events.filter((event) => event.type === "timeline.item" && event.item.type === "compaction").map((event) => event.item.status),
    ["loading", "completed"],
  );
  await connection.send(command("/status", "c-status"));
  const status = await waitForEvent(events, "session.prompt_result", (event) => event.clientMessageId === "c-status");
  assert.deepEqual(status.result, { type: "completed" });
  const notice = await waitForEvent(events, "session.notice", (event) => event.notice.title === "Session status");
  assert.match(notice.notice.description, /Model: openai\/test-model/);
  assert.match(notice.notice.description, /Mode: confirm/);
  assert.match(notice.notice.description, /Calls: 0/);
  assert.match(notice.notice.description, /Options:/);
});

test("unknown commands, arguments and full-context compact fail with stable codes", async () => {
  const { connection, events } = await open();
  await connection.send(command("bogus", "c-unknown"));
  const unknown = await waitForEvent(events, "session.prompt_result", (event) => event.clientMessageId === "c-unknown");
  assert.equal(unknown.result.error.code, "UNKNOWN_COMMAND");
  await connection.send(command("compact", "c-args", "--force"));
  const withArgs = await waitForEvent(events, "session.prompt_result", (event) => event.clientMessageId === "c-args");
  assert.equal(withArgs.result.error.code, "UNSUPPORTED_COMMAND");
  const full = await open(undefined, { providerOptions: { contextClass: "full" } });
  await full.connection.send(command("compact", "c-full"));
  const refused = await waitForEvent(full.events, "session.prompt_result", (event) => event.clientMessageId === "c-full");
  assert.equal(refused.result.type, "failed");
  assert.equal(refused.result.error.code, "COMPACTION_DISABLED");
});

test("command capability is enforced and outputSchema is refused honestly", async () => {
  const restricted = await open(["prompt.message"]);
  await restricted.connection.send(command("status", "c-no-cap"));
  const noCap = await waitForEvent(restricted.events, "session.prompt_result", (event) => event.clientMessageId === "c-no-cap");
  assert.equal(noCap.result.type, "failed");
  assert.equal(noCap.result.error.code, "UNSUPPORTED_PROMPT");
  const full = await open();
  await full.connection.send({
    type: "session.prompt",
    sessionId: "s1",
    prompt: {
      clientMessageId: "c-schema",
      delivery: "auto",
      input: { type: "command", name: "status", arguments: "" },
      outputSchema: { type: "object" },
    },
  });
  const schema = await waitForEvent(full.events, "session.prompt_result", (event) => event.clientMessageId === "c-schema");
  assert.equal(schema.result.type, "failed");
  assert.equal(schema.result.error.code, "UNSUPPORTED_PROMPT");
});
