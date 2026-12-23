#!/usr/bin/env node
// Scriptable NDJSON bridge for host tests. It is not production code.
import { appendFileSync, writeFileSync } from "node:fs";
import process from "node:process";
import readline from "node:readline";

const env = process.env;
const record = (frame) => {
  if (env.FAKE_RECORD) appendFileSync(env.FAKE_RECORD, `${JSON.stringify(frame)}\n`);
};
const emit = (frame) => {
  process.stdout.write(`${JSON.stringify(frame)}\n`);
};
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

if (process.argv.includes("--selftest")) {
  if (env.FAKE_PID_FILE) writeFileSync(env.FAKE_PID_FILE, String(process.pid), "utf8");
  if (env.FAKE_SLEEP_SELFTEST_MS) await sleep(Number(env.FAKE_SLEEP_SELFTEST_MS));
  if (env.FAKE_SELFTEST_ERROR) {
    process.stdout.write(`${JSON.stringify({ ok: false, error: env.FAKE_SELFTEST_ERROR, executable: process.execPath, protocol: 2 })}\n`);
    process.exit(1);
  }
  process.stdout.write(`${JSON.stringify({
    ok: true,
    python: process.execPath,
    executable: process.execPath,
    pythonVersion: process.version,
    protocol: 2,
    version: env.FAKE_MINI_VERSION ?? "3.1.0",
    modelClass: env.FAKE_MODEL_CLASS ?? "litellm",
    ...(env.FAKE_CONFIGURED_MODEL ? { configuredModel: env.FAKE_CONFIGURED_MODEL } : {}),
  })}\n`);
  process.exit(0);
}

let closed = false;
let messageCount = 1;
let messages = [{ role: "system", content: "fake system" }];
let nCalls = 0;
let cost = 0;
let turnCounter = 0;
let pendingApproval = null;
let activeTurnId = null;
let currentModel = "";
let mode = "confirm";
let contextClass = "compact";
let contextWindow = 4096;
let contextState = { contextClass: "compact", start: 2, n_compactions: 0, n_truncations: 0 };

function snapshot() {
  const last = messages[messages.length - 1] ?? {};
  const extra = last.extra ?? {};
  return {
    messages,
    cost,
    nCalls,
    exitStatus: extra.exit_status ?? "",
    submission: extra.submission ?? "",
    context: contextState,
  };
}

function emitHello() {
  emit({
    t: "hello",
    protocol: Number(env.FAKE_PROTOCOL ?? "2"),
    bridgeVersion: "fake-1",
    miniVersion: env.FAKE_MINI_VERSION ?? "3.1.0",
    python: process.version,
    executable: process.execPath,
    ...(env.FAKE_CONFIGURED_MODEL ? { configuredModel: env.FAKE_CONFIGURED_MODEL } : {}),
  });
}

async function runTurn(frame) {
  const turnId = frame.turnId;
  const text = frame.text;
  activeTurnId = turnId;
  turnCounter += 1;
  if (env.FAKE_CRASH_ON_PROMPT) {
    emit({ t: "assistant", turnId, text: "partial before crash", reasoning: "", msgIndex: messageCount });
    process.exit(Number(env.FAKE_CRASH_CODE ?? "7"));
  }
  messageCount += 1;
  messages.push({ role: "user", content: text });
  if (env.FAKE_MALFORMED_LINE) process.stdout.write("not-json garbage line\n");
  if (env.FAKE_MALFORMED_TURN_END && turnCounter === 1) {
    emit({ t: "turn_end", turnId: 123 });
    activeTurnId = null;
    return;
  }
  nCalls += 1;
  cost += 0.5;
  const callId = `call-${turnCounter}`;
  const msgIndex = messageCount;
  messageCount += 1;
  emit({
    t: "assistant",
    turnId,
    id: `assistant:${turnId}:${msgIndex}`,
    text: `fake assistant reply ${turnCounter}`,
    reasoning: env.FAKE_NO_REASONING ? "" : `fake reasoning ${turnCounter}`,
    msgIndex,
  });
  messages.push({
    role: "assistant",
    content: `fake assistant reply ${turnCounter}`,
    reasoning_content: `fake reasoning ${turnCounter}`,
    tool_calls: [{ id: callId, type: "function", function: { name: "bash", arguments: JSON.stringify({ command: `echo fake-${turnCounter}` }) } }],
    extra: { actions: [{ command: `echo fake-${turnCounter}`, tool_call_id: callId }] },
  });
  emit({
    t: "usage",
    turnId,
    usage: {
      inputTokens: 1000,
      outputTokens: 200,
      cachedInputTokens: 50,
      totalCostUsd: 0.5,
      contextWindowMaxTokens: 4096,
      contextWindowUsedTokens: 1200,
    },
  });
  if (env.FAKE_PERMISSION) {
    const id = `perm-${turnCounter}`;
    emit({ t: "permission", turnId, id, command: `echo fake-${turnCounter}`, cwd: process.cwd() });
    const reply = await new Promise((resolve) => {
      pendingApproval = resolve;
    });
    pendingApproval = null;
    if (!reply.allow) {
      emit({
        t: "notice",
        turnId,
        severity: "info",
        title: "Command declined",
        description: `Commands not executed. The user rejected your commands with the following message: ${reply.message ?? ""}`,
      });
      messages.push({ role: "user", content: `denied: ${reply.message ?? ""}` });
      emit({ t: "state", mini: snapshot() });
      emit({ t: "turn_end", turnId, state: "completed", exitStatus: "", metrics: [] });
      activeTurnId = null;
      return;
    }
  }
  if (env.FAKE_DELAY_MS) await sleep(Number(env.FAKE_DELAY_MS));
  emit({ t: "tool_start", turnId, callId, command: `echo fake-${turnCounter}`, cwd: process.cwd() });
  emit({ t: "tool_end", turnId, callId, status: "completed", output: `fake output ${turnCounter}`, exitCode: 0 });
  messages.push({
    role: "tool",
    tool_call_id: callId,
    content: `fake output ${turnCounter}`,
    extra: { raw_output: `fake output ${turnCounter}\n`, returncode: 0 },
  });
  if (env.FAKE_COMPACT == "1") {
    emit({ t: "compaction", turnId, id: `c-${turnCounter}`, phase: "loading", trigger: "auto", preTokens: 900 });
    emit({ t: "compaction", turnId, id: `c-${turnCounter}`, phase: "completed", trigger: "auto", preTokens: 900, postTokens: 200 });
    contextState = { ...contextState, n_compactions: contextState.n_compactions + 1, start: messageCount };
  }
  const exitStatus = env.FAKE_NO_EXIT_STATUS ? "" : "Submitted";
  const submission = exitStatus ? `fake submission ${turnCounter}` : "";
  if (exitStatus) {
    messages.push({ role: "exit", content: submission, extra: { exit_status: exitStatus, submission } });
  }
  emit({ t: "state", mini: snapshot() });
  const unapplied =
    env.FAKE_UNAPPLIED_STEERS && turnCounter === 1
      ? env.FAKE_UNAPPLIED_STEERS.split("|").map((text) => ({ text }))
      : [];
  emit({
    t: "turn_end",
    turnId,
    state: "completed",
    exitStatus,
    metrics: [],
    ...(unapplied.length > 0 ? { unappliedSteers: unapplied } : {}),
  });
  activeTurnId = null;
}

const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
emitHello();
if (env.FAKE_STDERR_LEAK) process.stderr.write(`bridge stderr leak ${env.FAKE_STDERR_LEAK}\n`);
if (env.FAKE_SPLIT_STDERR_VALUE) {
  const value = String(env.FAKE_SPLIT_STDERR_VALUE);
  const middle = Math.ceil(value.length / 2);
  process.stderr.write(`bridge split prefix ${value.slice(0, middle)}`);
  setTimeout(() => process.stderr.write(`${value.slice(middle)} suffix\n`), 40);
}
if (env.FAKE_BOUNDARY_STDERR_VALUE) {
  const value = String(env.FAKE_BOUNDARY_STDERR_VALUE);
  const middle = Math.ceil(value.length / 2);
  process.stderr.write(`${"x".repeat(1024 * 1024 - 5)}${value.slice(0, middle)}`);
  setTimeout(() => process.stderr.write(`${value.slice(middle)} END\n`), 40);
}
if (env.FAKE_ALIGNED_STDERR_VALUE) {
  const value = String(env.FAKE_ALIGNED_STDERR_VALUE);
  process.stderr.write(`${"x".repeat(1024 * 1024)}${value}`);
  setTimeout(() => process.stderr.write("\n"), 40);
}
if (env.FAKE_HUGE_LINE) process.stdout.write(`${"x".repeat(17 * 1024 * 1024)}\n`);
rl.on("line", (line) => {
  let frame;
  try {
    frame = JSON.parse(line);
  } catch {
    return;
  }
  record(frame);
  if (frame.t === "open") {
    currentModel = frame.model;
    mode = frame.mode;
    contextClass = frame.options?.contextClass ?? "compact";
    contextWindow = frame.options?.contextWindow ?? 4096;
    const resume = frame.resumeMini;
    if (resume && Array.isArray(resume.messages) && resume.messages.length > 0) {
      messages = resume.messages;
      messageCount = messages.length;
      nCalls = resume.nCalls ?? 0;
      cost = resume.cost ?? 0;
      contextState = resume.context ?? contextState;
    } else {
      messages = [{ role: "system", content: "fake system" }];
      messageCount = 1;
    }
    if (env.FAKE_OPEN_ERROR) {
      emit({ t: "error", requestId: frame.requestId, code: env.FAKE_OPEN_ERROR, message: `fake open failed: ${env.FAKE_OPEN_ERROR}` });
      if (env.FAKE_EXIT_ON_OPEN_ERROR) process.exit(3);
      return;
    }
    emit({ t: "opened", cwd: frame.cwd, model: currentModel, contextClass, contextWindow });
    if (env.FAKE_OPEN_NOTICE) emit({ t: "notice", severity: "info", title: "Repository map pre-loaded", description: env.FAKE_OPEN_NOTICE });
    if (env.FAKE_LEAK_VALUE) emit({ t: "notice", severity: "warning", title: "Leak check", description: `value=${env.FAKE_LEAK_VALUE}` });
    if (env.FAKE_ECHO_ENV_NAME) {
      emit({ t: "notice", severity: "warning", title: "Env check", description: `value=${env[env.FAKE_ECHO_ENV_NAME] ?? ""}` });
    }
    emit({ t: "ready" });
  } else if (frame.t === "prompt") {
    void runTurn(frame);
  } else if (frame.t === "approval") {
    if (pendingApproval) pendingApproval({ allow: Boolean(frame.allow), message: frame.message });
  } else if (frame.t === "steer") {
    // Host tests assert the frame via FAKE_RECORD; ack by emitting a state update later is unnecessary.
  } else if (frame.t === "configure") {
    const finishConfigure = () => {
      if (env.FAKE_CONFIGURE_ERROR) {
        emit({ t: "error", requestId: frame.requestId, code: env.FAKE_CONFIGURE_ERROR, message: "fake configure failure" });
      } else if (frame.changes?.model === "bad-model") {
        emit({ t: "error", requestId: frame.requestId, code: "INVALID_OPTION", message: "Invalid option model: bad-model" });
      } else {
        if (frame.changes?.mode) mode = frame.changes.mode;
        if (frame.changes?.model) currentModel = frame.changes.model;
        emit({ t: "configured", requestId: frame.requestId, model: currentModel, contextWindow });
      }
    };
    if (env.FAKE_DELAY_CONFIGURE_MS) setTimeout(finishConfigure, Number(env.FAKE_DELAY_CONFIGURE_MS));
    else finishConfigure();
  } else if (frame.t === "rewind") {
    if (env.FAKE_REVERT_BUSY) {
      emit({ t: "error", requestId: frame.requestId, code: "REVERT_BUSY", message: "busy" });
    } else {
      const keep = Number(frame.keepIndex);
      messages = messages.slice(0, keep);
      messageCount = messages.length;
      contextState = { ...contextState, start: 2, n_compactions: 0, n_truncations: 0 };
      emit({ t: "rewound", requestId: frame.requestId, mini: snapshot() });
    }
  } else if (frame.t === "compact") {
    if (env.FAKE_COMPACT_ERROR) {
      emit({ t: "error", requestId: frame.requestId, code: env.FAKE_COMPACT_ERROR, message: "fake compact failure" });
    } else {
      emit({ t: "compaction", id: "manual-1", phase: "loading", trigger: "manual", preTokens: 700 });
      emit({ t: "compaction", id: "manual-1", phase: "completed", trigger: "manual", preTokens: 700, postTokens: 100 });
      contextState = { ...contextState, n_compactions: contextState.n_compactions + 1 };
      const mini = snapshot();
      emit({ t: "state", mini });
      emit({ t: "compacted", requestId: frame.requestId, mini, preTokens: 700, postTokens: 100 });
    }
  } else if (frame.t === "interrupt") {
    emit({ t: "interrupted", requestId: frame.requestId });
    if (activeTurnId !== null) {
      const turnId = activeTurnId;
      activeTurnId = null;
      setTimeout(() => emit({ t: "turn_end", turnId, state: "canceled", exitStatus: "", metrics: [] }), 10);
    }
  } else if (frame.t === "shutdown") {
    closed = true;
    process.exit(0);
  }
});
rl.on("close", () => {
  if (!closed) process.exit(0);
});
