import assert from "node:assert/strict";
import { test } from "node:test";
import { deriveReplay, replayEvents, replayItems } from "../server/internal/replay.ts";

function baseRecord(messages, turns) {
  return {
    v: 2,
    sessionId: "s1",
    cwd: "/work",
    title: "title",
    archived: false,
    mini: { messages, cost: 2, nCalls: 2, exitStatus: "Submitted", submission: "done", context: {} },
    turns,
    updatedAt: "2026-12-22T23:00:00.000Z",
  };
}

function turn(overrides) {
  return {
    turnId: "t1",
    clientMessageId: "client-1",
    userIndex: 1,
    userText: "human prompt",
    state: "completed",
    exitStatus: "Submitted",
    startedAt: "2026-12-22T23:00:00.000Z",
    endedAt: "2026-12-22T23:00:01.000Z",
    metrics: [{ label: "Calls", value: "1" }],
    ...overrides,
  };
}

test("chat trajectory replays user token, reasoning, text, tool card, submission and turn metrics", () => {
  const messages = [
    { role: "system", content: "system" },
    { role: "user", content: "human prompt" },
    {
      role: "assistant",
      content: "thinking text",
      reasoning_content: "reasoning text",
      tool_calls: [{ id: "call_1", type: "function", function: { name: "bash", arguments: '{"command":"echo hi"}' } }],
      extra: { actions: [{ command: "echo hi", tool_call_id: "call_1" }] },
    },
    {
      role: "tool",
      tool_call_id: "call_1",
      content: "<returncode>0</returncode>",
      extra: { raw_output: "hi\n", returncode: 0 },
    },
    { role: "exit", content: "final answer", extra: { exit_status: "Submitted", submission: "final answer" } },
  ];
  const record = baseRecord(messages, [turn({})]);
  const entries = deriveReplay(record);
  assert.deepEqual(entries.map((entry) => (entry.kind === "item" ? entry.item.type : "turn")), [
    "user_message",
    "reasoning",
    "assistant_message",
    "tool_call",
    "plugin",
    "turn",
  ]);
  const user = entries[0].item;
  assert.equal(user.id, "user:t1");
  assert.equal(user.text, "human prompt");
  assert.equal(user.clientMessageId, "client-1");
  assert.deepEqual(user.revertToken, { msgIndex: 1 });
  assert.equal(entries[1].item.id, "reasoning:t1:2");
  assert.equal(entries[1].item.text, "reasoning text");
  assert.equal(entries[2].item.id, "assistant:t1:2");
  assert.equal(entries[2].item.text, "thinking text");
  const tool = entries[3].item;
  assert.equal(tool.id, "tool:call_1");
  assert.equal(tool.status, "completed");
  assert.equal(tool.detail.command, "echo hi");
  assert.equal(tool.detail.output, "hi\n");
  assert.equal(tool.detail.exitCode, 0);
  assert.deepEqual(entries[4].item.data, { text: "final answer", exitStatus: "Submitted" });
  assert.equal(entries[5].turnId, "t1");
  assert.equal(entries[5].state, "completed");
  assert.deepEqual(entries[5].metrics, [{ label: "Calls", value: "1" }]);
});

test("text-based observations pair in order without tool_call_id", () => {
  const messages = [
    { role: "system", content: "s" },
    { role: "user", content: "prompt" },
    { role: "assistant", content: "run", extra: { actions: [{ command: "echo a" }] } },
    { role: "user", content: "<returncode>0</returncode>", extra: { raw_output: "a\n", returncode: 0 } },
    { role: "assistant", content: "fail", extra: { actions: [{ command: "false" }] } },
    { role: "user", content: "<returncode>7</returncode>", extra: { raw_output: "oops\n", returncode: 7, exception_info: "exit 7" } },
  ];
  const entries = deriveReplay(baseRecord(messages, [turn({ userIndex: 1, userText: "prompt" })]));
  const cards = entries.filter((entry) => entry.kind === "item" && entry.item.type === "tool_call").map((entry) => entry.item);
  assert.equal(cards.length, 2);
  assert.equal(cards[0].detail.command, "echo a");
  assert.equal(cards[0].status, "completed");
  assert.equal(cards[1].detail.command, "false");
  assert.equal(cards[1].status, "failed");
  assert.equal(cards[1].detail.exitCode, 7);
  assert.equal(cards[1].error, "exit 7");
  assert.equal(cards[0].id, "tool:call-1");
  assert.equal(cards[1].id, "tool:call-2");
});

test("Responses API items and content parts replay reasoning, text and function output", () => {
  const messages = [
    { role: "system", content: "s" },
    { role: "user", content: "prompt" },
    {
      object: "response",
      output: [
        { type: "reasoning", summary: [{ type: "summary_text", text: "why" }] },
        { type: "message", role: "assistant", content: [{ type: "output_text", text: "answer" }] },
        { type: "function_call", call_id: "fc_1", name: "bash", arguments: '{"command":"pwd"}' },
      ],
      extra: { actions: [{ command: "pwd", tool_call_id: "fc_1" }] },
    },
    { type: "function_call_output", call_id: "fc_1", output: '{"returncode":0,"output":"/tmp\\n"}' },
    { role: "exit", content: "ok", extra: { exit_status: "Submitted", submission: "ok" } },
  ];
  const items = replayItems(baseRecord(messages, [turn({})]));
  assert.deepEqual(items.map((item) => item.type), ["user_message", "reasoning", "assistant_message", "tool_call", "plugin"]);
  assert.equal(items[1].text, "why");
  assert.equal(items[2].text, "answer");
  assert.equal(items[3].id, "tool:fc_1");
  assert.equal(items[3].detail.output, "/tmp\n");
  assert.equal(items[3].status, "completed");
});

test("compaction rows, rejection notices and format errors are derived without fake user rows", () => {
  const messages = [
    { role: "system", content: "s" },
    { role: "user", content: "prompt" },
    { role: "assistant", content: "step" },
    {
      role: "user",
      content: "[Context compaction] summary",
      extra: { compaction: { replaced_messages: [2, 3], preTokens: 900, response: {} } },
    },
    { role: "user", content: "Commands not executed. The user rejected your commands", extra: { interrupt_type: "UserRejection" } },
    { role: "user", content: "Tool call error: no tool calls", extra: { interrupt_type: "FormatError" } },
    { role: "user", content: "steer instruction", extra: { steer: true } },
    { role: "exit", content: "RepeatedFormatError", extra: { exit_status: "RepeatedFormatError", submission: "" } },
  ];
  const items = replayItems(baseRecord(messages, [turn({ state: "failed", exitStatus: "RepeatedFormatError" })]));
  assert.deepEqual(items.map((item) => item.type), [
    "user_message",
    "assistant_message",
    "compaction",
    "notification",
    "error",
    "user_message",
    "plugin",
  ]);
  assert.equal(items[2].status, "completed");
  assert.equal(items[2].preTokens, 900);
  assert.equal(items[3].level, "info");
  assert.equal(items[3].message.includes("rejected"), true);
  assert.equal(items[4].message, "Tool call error: no tool calls");
  assert.equal(items[5].id, "user:steer:t1:6");
  assert.equal(items[6].data.exitStatus, "RepeatedFormatError");
});

test("repository map prefix never leaks into user rows; turns are sliced in order", () => {
  const messages = [
    { role: "system", content: "s" },
    { role: "user", content: "## Repository map\nsecret map text\n---\nhuman one" },
    { role: "assistant", content: "one" },
    { role: "exit", content: "done one", extra: { exit_status: "Submitted", submission: "done one" } },
    { role: "user", content: "human two" },
    { role: "assistant", content: "two" },
  ];
  const turns = [
    turn({ turnId: "t1", userIndex: 1, userText: "human one" }),
    turn({ turnId: "t2", userIndex: 4, userText: "human two", state: "canceled", exitStatus: "", metrics: [] }),
  ];
  const entries = deriveReplay(baseRecord(messages, turns));
  const users = entries.filter((entry) => entry.kind === "item" && entry.item.type === "user_message").map((entry) => entry.item);
  assert.equal(users.length, 2);
  assert.equal(users[0].text, "human one");
  assert.deepEqual(users[0].revertToken, { msgIndex: 1 });
  assert.equal(users[1].text, "human two");
  assert.deepEqual(users[1].revertToken, { msgIndex: 4 });
  assert.equal(JSON.stringify(entries).includes("secret map text"), false);
  const turnEntries = entries.filter((entry) => entry.kind === "turn");
  assert.deepEqual(turnEntries.map((entry) => [entry.turnId, entry.state]), [["t1", "completed"], ["t2", "canceled"]]);
  assert.equal("metrics" in turnEntries[1], false);
  const events = replayEvents(baseRecord(messages, turns));
  assert.equal(events[0].type, "timeline.item");
  assert.equal(events.at(-1).type, "session.turn");
  assert.equal(events.at(-1).sessionId, "s1");
});

test("denied, canceled and skipped observations replay as canceled cards, not failed executions", () => {
  const messages = [
    { role: "system", content: "s" },
    { role: "user", content: "prompt" },
    {
      role: "assistant",
      content: "run two",
      tool_calls: [
        { id: "call_ok", type: "function", function: { name: "bash", arguments: '{"command":"echo ok"}' } },
        { id: "call_denied", type: "function", function: { name: "bash", arguments: '{"command":"touch nope"}' } },
      ],
      extra: { actions: [{ command: "echo ok", tool_call_id: "call_ok" }, { command: "touch nope", tool_call_id: "call_denied" }] },
    },
    { role: "tool", tool_call_id: "call_ok", content: "<returncode>0</returncode>", extra: { raw_output: "ok\n", returncode: 0 } },
    {
      role: "tool",
      tool_call_id: "call_denied",
      content: "The user denied this command.",
      extra: { raw_output: "", returncode: -1, exception_info: "The user denied this command.", denied: true },
    },
    {
      role: "assistant",
      content: "run canceled",
      tool_calls: [{ id: "call_canceled", type: "function", function: { name: "bash", arguments: '{"command":"sleep 10"}' } }],
      extra: { actions: [{ command: "sleep 10", tool_call_id: "call_canceled" }] },
    },
    {
      role: "tool",
      tool_call_id: "call_canceled",
      content: "The command was canceled.",
      extra: { raw_output: "", returncode: -1, exception_info: "The command was canceled.", canceled: true },
    },
  ];
  const items = replayItems(baseRecord(messages, [turn({})]));
  const cards = Object.fromEntries(items.filter((item) => item.type === "tool_call").map((item) => [item.callId, item]));
  assert.equal(cards.call_ok.status, "completed");
  assert.equal(cards.call_denied.status, "canceled");
  assert.equal(cards.call_denied.error, null);
  assert.equal(cards.call_denied.detail.exitCode, null);
  assert.equal(cards.call_canceled.status, "canceled");
  assert.equal(cards.call_canceled.error, null);
});
