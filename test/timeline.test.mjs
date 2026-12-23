import assert from "node:assert/strict";
import { test } from "node:test";
import {
  MAX_TOOL_OUTPUT,
  accumulateUsage,
  boundToolOutput,
  compactionItem,
  emptyUsageTotals,
  formatElapsed,
  sessionMetrics,
  submissionItem,
  toolItem,
  turnFooterMetrics,
  usageValue,
} from "../server/internal/timeline.ts";

test("tool output is bounded at 32,000 characters with an explicit marker", () => {
  assert.equal(boundToolOutput("x".repeat(MAX_TOOL_OUTPUT)), "x".repeat(MAX_TOOL_OUTPUT));
  const long = "a".repeat(MAX_TOOL_OUTPUT + 123);
  const bounded = boundToolOutput(long);
  assert.equal(bounded, `${"a".repeat(MAX_TOOL_OUTPUT)}\n… [output truncated: ${long.length} characters total]`);
  assert.match(bounded, /\[output truncated: 32123 characters total\]/);
});

test("tool card states reuse id and keep output/exit code", () => {
  const running = toolItem({ callId: "c1", command: "echo hi", cwd: "/w", status: "running" });
  assert.equal(running.type, "tool_call");
  assert.equal(running.id, "tool:c1");
  assert.equal(running.callId, "c1");
  assert.equal(running.name, "bash");
  assert.deepEqual(running.detail, { type: "shell", command: "echo hi", cwd: "/w" });
  assert.equal(running.status, "running");
  assert.equal(running.error, null);
  const completed = toolItem({ callId: "c1", command: "echo hi", cwd: "/w", status: "completed", output: "hi\n", exitCode: 0 });
  assert.equal(completed.id, "tool:c1");
  assert.equal(completed.detail.output, "hi\n");
  assert.equal(completed.detail.exitCode, 0);
  assert.equal(completed.error, null);
  const failed = toolItem({ callId: "c2", command: "false", cwd: "/w", status: "failed", output: "oops", exitCode: 7, error: "exit 7" });
  assert.equal(failed.status, "failed");
  assert.equal(failed.error, "exit 7");
  assert.equal(failed.detail.exitCode, 7);
  assert.equal(failed.detail.output, "oops");
  const canceled = toolItem({ callId: "c3", command: "sleep", cwd: "/w", status: "canceled", output: "", exitCode: null });
  assert.equal(canceled.status, "canceled");
  assert.equal(canceled.error, null);
  assert.equal(canceled.detail.output, undefined);
});

test("submission and compaction items have stable ids", () => {
  const submission = submissionItem("t1", "done", "Submitted");
  assert.deepEqual(submission, {
    type: "plugin",
    id: "submission:t1",
    pluginId: "mini-swe-provider",
    kind: "mini-submission",
    version: 1,
    data: { text: "done", exitStatus: "Submitted" },
  });
  assert.deepEqual(compactionItem("compaction:abc", "loading", "auto", 900), {
    type: "compaction",
    id: "compaction:abc",
    status: "loading",
    trigger: "auto",
    preTokens: 900,
  });
  assert.equal(compactionItem("abc", "completed", "manual").id, "compaction:abc");
});

test("usage totals omit unmeasured tokens and format measured ones", () => {
  const empty = emptyUsageTotals();
  assert.equal(turnFooterMetrics({ model: "openai/x", elapsedMs: 12345, calls: 2, usage: empty, costUsd: 0 }).some((m) => m.label === "Tokens"), false);
  const metrics = turnFooterMetrics({ model: "openai/x", elapsedMs: 12345, calls: 2, usage: empty, costUsd: 0 });
  assert.deepEqual(metrics, [
    { label: "Model", value: "openai/x" },
    { label: "Elapsed", value: "12.3s" },
    { label: "Calls", value: "2" },
    { label: "Cost", value: "$0.0000" },
  ]);
  const totals = accumulateUsage(emptyUsageTotals(), { inputTokens: 18900, outputTokens: 2300, cachedInputTokens: 500 });
  const measured = turnFooterMetrics({ model: "openai/x", elapsedMs: 1000, calls: 1, usage: totals, costUsd: 0.0123 });
  assert.equal(measured.find((m) => m.label === "Tokens").value, "18.9K ↑ · 2.3K ↓");
  assert.equal(measured.find((m) => m.label === "Cost").value, "$0.0123");
  assert.equal(formatElapsed(0), "0.0s");
  assert.equal(formatElapsed(12400), "12.4s");
});

test("session metrics are cumulative and only included when measured", () => {
  const totals = accumulateUsage(emptyUsageTotals(), {
    inputTokens: 100,
    outputTokens: 20,
    cachedInputTokens: 0,
    contextWindowMaxTokens: 4096,
    contextWindowUsedTokens: 1200,
  });
  const metrics = sessionMetrics({ turns: 2, calls: 4, costUsd: 1.2345, usage: totals, compactions: 2 });
  assert.deepEqual(metrics.map((m) => m.label), ["Turns", "Calls", "Cost", "Tokens", "Context", "Compactions"]);
  assert.equal(metrics.find((m) => m.label === "Turns").value, "2");
  assert.equal(metrics.find((m) => m.label === "Calls").value, "4");
  assert.equal(metrics.find((m) => m.label === "Cost").value, "$1.2345");
  assert.equal(metrics.find((m) => m.label === "Context").value, "1200/4096");
  assert.equal(metrics.find((m) => m.label === "Compactions").value, "2");
  const bare = sessionMetrics({ turns: 1, calls: 1, costUsd: 0, usage: emptyUsageTotals(), compactions: 0 });
  assert.deepEqual(bare.map((m) => m.label), ["Turns", "Calls", "Cost"]);
});

test("usageValue keeps only measured numeric fields", () => {
  assert.deepEqual(usageValue({ inputTokens: 10, outputTokens: undefined, totalCostUsd: 0, extra: "drop" }), {
    inputTokens: 10,
    totalCostUsd: 0,
  });
  assert.deepEqual(usageValue({}), {});
});
