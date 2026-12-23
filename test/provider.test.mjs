import assert from "node:assert/strict";
import { chmod, mkdtemp, readFile, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { createMiniSweProvider } from "../server/provider.ts";
import { SUPPORTED_CAPABILITIES } from "../server/internal/capabilities.ts";
import { BridgeProcess, resolveBridgeScript } from "../server/internal/bridge.ts";
import {
  ALL_CAPABILITIES,
  FAKE_BRIDGE,
  FAKE_PIP,
  connect,
  eventsOf,
  launchEnv,
  makeLaunch,
  newHome,
  sleep,
  waitFor,
  waitForEvent,
} from "./host_helpers.mjs";

function pidAlive(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return error.code === "EPERM";
  }
}

test("provider identity is official and launch-wrap is declared", () => {
  const provider = createMiniSweProvider();
  assert.equal(provider.id, "mini-swe");
  assert.equal(provider.label, "mini-swe-agent");
  assert.equal(provider.description, "The bash-only coding agent from the SWE-bench team, as a Paseo provider");
  assert.equal(provider.icon, "icon.svg");
  assert.equal(provider.docsUrl, "https://mini-swe-agent.com/latest/");
  assert.deepEqual(provider.command, ["python3"]);
  assert.equal(provider.launchWrap, true);
  assert.equal(SUPPORTED_CAPABILITIES.length, 16);
  assert.equal(typeof provider.connect, "function");
  assert.equal(typeof provider.status, "function");
  assert.equal(typeof provider.installation.inspect, "function");
  assert.equal(typeof provider.installation.checkForUpdates, "function");
  assert.equal(typeof provider.installation.update, "function");
});

test("connect requires protocol 1 and a launch, and negotiates offered∩supported", async () => {
  const provider = createMiniSweProvider();
  await assert.rejects(
    provider.connect({ launch: makeLaunch(), versions: [2, 3], capabilities: ALL_CAPABILITIES }),
    (error) => error.code === "UNSUPPORTED_PROTOCOL",
  );
  await assert.rejects(
    provider.connect({ versions: [1], capabilities: ALL_CAPABILITIES }),
    (error) => error.code === "NO_LAUNCH",
  );
  const all = await connect({ offered: ALL_CAPABILITIES });
  assert.equal(all.connection.version, 1);
  assert.deepEqual([...all.connection.capabilities], ALL_CAPABILITIES);
  await all.connection.close();
  const subset = await connect({ offered: ["session.metrics", "bogus", "prompt.message", "session.metrics"] });
  assert.deepEqual([...subset.connection.capabilities], ["session.metrics", "prompt.message"]);
  await subset.connection.close();
});

test("catalog reflects configured models, thinking, modes and controls and cache key changes", async () => {
  const { provider, connection, events } = await connect({
    launchEnvExtra: { MINI_SWE_MODELS: "openai/a|A,openai/b|B", MSWEA_MODEL_NAME: "openai/c", MINI_SWE_THINKING: "low,high,medium" },
  });
  const keyA = await provider.getCatalogCacheKey({ scope: "global", launch: makeLaunch({ MINI_SWE_MODELS: "openai/a|A" }) });
  const keyB = await provider.getCatalogCacheKey({ scope: "global", launch: makeLaunch({ MINI_SWE_MODELS: "openai/b|B" }) });
  assert.notEqual(keyA, keyB);
  assert.equal(await provider.getCatalogCacheKey({ scope: "global" }), undefined);
  await connection.send({ type: "catalog", requestId: "cat-1" });
  const event = await waitForEvent(events, "catalog", (candidate) => candidate.requestId === "cat-1");
  assert.deepEqual(event.catalog.models.map((m) => m.id), ["openai/c", "openai/a", "openai/b"]);
  assert.equal(event.catalog.models[0].label, "openai/c");
  assert.equal(event.catalog.models.filter((m) => m.isDefault).length, 1);
  assert.equal(event.catalog.defaultModel, "openai/c");
  assert.equal(event.catalog.modes.find((m) => m.id === "confirm").permissionTier, "moderate");
  assert.equal(event.catalog.modes.find((m) => m.id === "yolo").isUnattended, true);
  assert.deepEqual(event.catalog.thinkingOptions.map((o) => o.id), ["low", "high"]);
  assert.equal(event.catalog.defaultThinkingOption, "high");
  assert.equal(JSON.stringify(event.catalog).includes("glm-5.3-flash"), false);
  await connection.close();
});

test("catalog falls back to the selftest configured model and request.cancel kills its probe", async () => {
  newHome();
  const home = await mkdtemp(join(tmpdir(), "mini-probe-"));
  const fallback = createMiniSweProvider();
  const events = [];
  const launch = makeLaunch({ MINI_SWE_MODELS: "", MSWEA_MODEL_NAME: "", FAKE_CONFIGURED_MODEL: "openai/probed-model" });
  const connection = await fallback.connect({ launch, versions: [1], capabilities: ALL_CAPABILITIES });
  connection.onEvent((event) => events.push(event));
  await connection.send({ type: "catalog", requestId: "probe-1" });
  const catalog = await waitForEvent(events, "catalog", (event) => event.requestId === "probe-1");
  assert.deepEqual(catalog.catalog.models.map((m) => m.id), ["openai/probed-model"]);
  await connection.close();

  const pidFile = join(home, "probe.pid");
  const slowEvents = [];
  const slowProvider = createMiniSweProvider();
  const slowLaunch = makeLaunch({
    MINI_SWE_MODELS: "",
    MSWEA_MODEL_NAME: "",
    FAKE_SLEEP_SELFTEST_MS: "4000",
    FAKE_PID_FILE: pidFile,
  });
  const slow = await slowProvider.connect({ launch: slowLaunch, versions: [1], capabilities: ALL_CAPABILITIES });
  slow.onEvent((event) => slowEvents.push(event));
  const catalogPromise = slow.send({ type: "catalog", requestId: "cancel-me" });
  await waitFor(() => import("node:fs/promises").then(({ access }) => access(pidFile).then(() => true, () => false)), { label: "probe pid" });
  const pid = Number(await readFile(pidFile, "utf8"));
  await slow.send({ type: "request.cancel", requestId: "cancel-me" });
  await catalogPromise;
  await waitFor(() => !pidAlive(pid), { label: "probe process exit", timeout: 5000 });
  await sleep(100);
  assert.equal(slowEvents.some((event) => event.type === "catalog" && event.requestId === "cancel-me"), false);
  await slow.close();
});

test("status and installation inspect handle ready, missing, unsupported and unresolved launches", async () => {
  newHome();
  const provider = createMiniSweProvider();
  const ready = await provider.status({ launch: makeLaunch() });
  assert.equal(ready.available, true);
  assert.match(ready.diagnostic, /mini-swe-agent 3\.1\.0/);
  const inspect = await provider.installation.inspect({ launch: { ...makeLaunch(), resolved: true }, signal: new AbortController().signal });
  assert.deepEqual(inspect, { status: "installed", version: "3.1.0" });
  const unresolved = await provider.installation.inspect({
    launch: { command: "/nonexistent/interpreter", args: [], env: {}, resolved: false },
    signal: new AbortController().signal,
  });
  assert.deepEqual(unresolved, { status: "not_installed" });
  const missing = await provider.status({
    launch: makeLaunch({ FAKE_SELFTEST_ERROR: "ModuleNotFoundError: No module named 'minisweagent'" }),
  });
  assert.equal(missing.available, false);
  assert.match(missing.diagnostic, /not importable/);
  assert.match(missing.diagnostic, /pip install mini-swe-agent/);
  assert.match(missing.diagnostic, new RegExp(process.execPath.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")));
  for (const version of ["2.4.6", "4.0.0"]) {
    const unsupported = await provider.status({ launch: makeLaunch({ FAKE_MINI_VERSION: version }) });
    assert.equal(unsupported.available, false);
    assert.match(unsupported.diagnostic, />=3\.1\.0,<4\.0\.0/);
    const oldInspect = await provider.installation.inspect({ launch: { ...makeLaunch({ FAKE_MINI_VERSION: version }), resolved: true }, signal: new AbortController().signal });
    assert.deepEqual(oldInspect, { status: "not_installed" });
  }
  const noModels = await provider.status({
    launch: { command: process.execPath, args: [], env: { PATH: launchEnv().PATH, MINI_SWE_BRIDGE: FAKE_BRIDGE } },
  });
  assert.equal(noModels.available, true);
  assert.match(noModels.diagnostic, /MINI_SWE_MODELS/);
});

test("checkForUpdates reports current, available and unknown without throwing", async () => {
  newHome();
  const provider = createMiniSweProvider();
  const originalFetch = globalThis.fetch;
  try {
    globalThis.fetch = async () => ({ ok: true, json: async () => ({ info: { version: "3.2.0" } }) });
    assert.deepEqual(await provider.installation.checkForUpdates({ installedVersion: "3.2.0", signal: new AbortController().signal }), { status: "current" });
    const available = await provider.installation.checkForUpdates({ installedVersion: "3.1.0", signal: new AbortController().signal });
    assert.equal(available.status, "available");
    assert.deepEqual(available.versions, ["3.2.0"]);
    globalThis.fetch = async () => ({ ok: true, json: async () => ({ info: { version: "4.0.0" } }) });
    const nextMajor = await provider.installation.checkForUpdates({ installedVersion: "3.1.0", signal: new AbortController().signal });
    assert.equal(nextMajor.status, "unknown");
    assert.match(nextMajor.message, /outside the supported/);
    globalThis.fetch = async () => ({ ok: false, status: 503 });
    const httpError = await provider.installation.checkForUpdates({ installedVersion: "3.1.0", signal: new AbortController().signal });
    assert.equal(httpError.status, "unknown");
    globalThis.fetch = async () => {
      throw new Error("network down");
    };
    const offline = await provider.installation.checkForUpdates({ installedVersion: "3.1.0", signal: new AbortController().signal });
    assert.equal(offline.status, "unknown");
    assert.match(offline.message, /network down/);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("update streams pip output, returns failure on nonzero and kills the tree on abort", async () => {
  newHome();
  const provider = createMiniSweProvider();
  const reports = [];
  const argsFile = join(await mkdtemp(join(tmpdir(), "mini-pip-args-")), "args.json");
  const ok = await provider.installation.update({
    launch: makeLaunch({ FAKE_PIP_EXIT_CODE: "0", FAKE_PIP_ARGS_FILE: argsFile }, { command: process.execPath, args: [FAKE_PIP] }),
    signal: new AbortController().signal,
    report: (event) => reports.push(event),
  });
  assert.equal(ok.status, "succeeded");
  assert.equal(JSON.parse(await readFile(argsFile, "utf8")).includes("mini-swe-agent>=3.1.0,<4.0.0"), true);
  assert.ok(reports.some((event) => event.type === "stdout" && event.text.includes("fake pip stdout")));
  assert.ok(reports.some((event) => event.type === "stderr" && event.text.includes("fake pip stderr")));
  const failed = await provider.installation.update({
    launch: makeLaunch({ FAKE_PIP_EXIT_CODE: "2" }, { command: process.execPath, args: [FAKE_PIP] }),
    signal: new AbortController().signal,
    report: () => {},
  });
  assert.equal(failed.status, "failed");
  assert.match(failed.message, /code 2/);
  const dir = await mkdtemp(join(tmpdir(), "mini-pip-abort-"));
  const pidFile = join(dir, "pip.pid");
  const controller = new AbortController();
  const pending = provider.installation.update({
    launch: makeLaunch({ FAKE_PIP_SLEEP_MS: "5000", FAKE_PIP_PID_FILE: pidFile }, { command: process.execPath, args: [FAKE_PIP] }),
    signal: controller.signal,
    report: () => {},
  });
  await waitFor(() => readFile(pidFile, "utf8").then(() => true, () => false), { label: "pip pid" });
  const pid = Number(await readFile(pidFile, "utf8"));
  controller.abort();
  const aborted = await pending;
  assert.equal(aborted.status, "failed");
  assert.match(aborted.message, /aborted/i);
  await waitFor(() => !pidAlive(pid), { label: "pip exit" });
});

test("malformed input and unnegotiated requests fail without breaking the connection", async () => {
  newHome();
  const { connection, events } = await connect();
  await connection.send({ type: "catalog", requestId: "bad-cat", cwd: 123 });
  const failed = await waitForEvent(events, "request.failed");
  assert.equal(failed.error.code, "INVALID_INPUT");
  await connection.send({ type: "catalog", requestId: "still-works" });
  await waitForEvent(events, "catalog", (event) => event.requestId === "still-works");
  await connection.close();

  const restricted = await connect({ offered: ["prompt.message"] });
  await restricted.connection.send({ type: "session.prompt", sessionId: "missing", prompt: { clientMessageId: "c1", delivery: "auto", input: { type: "message", content: [{ type: "text", text: "hi" }] } } });
  const promptResult = await waitForEvent(restricted.events, "session.prompt_result", (event) => event.clientMessageId === "c1");
  assert.equal(promptResult.result.type, "failed");
  assert.equal(promptResult.result.error.code, "UNKNOWN_SESSION");
  await restricted.connection.send({ type: "session.can_stop_runtime", requestId: "stop-1", sessionId: "missing" });
  const stopFailed = await waitForEvent(restricted.events, "request.failed", (event) => event.requestId === "stop-1");
  assert.equal(stopFailed.error.code, "UNSUPPORTED_OPERATION");
  await restricted.connection.send({
    type: "session.prompt",
    sessionId: "missing",
    prompt: {
      clientMessageId: "c2",
      delivery: "auto",
      input: { type: "message", content: [{ type: "text", text: "hi" }] },
      outputSchema: { type: "object" },
    },
  });
  const schemaResult = await waitForEvent(restricted.events, "session.prompt_result", (event) => event.clientMessageId === "c2");
  assert.equal(schemaResult.result.type, "failed");
  assert.equal(schemaResult.result.error.code, "UNSUPPORTED_PROMPT");
  await restricted.connection.close();
});

test("embedded bridge materialises into a private temp directory", async () => {
  newHome();
  const previous = process.env.MINI_SWE_BRIDGE;
  delete process.env.MINI_SWE_BRIDGE;
  try {
    const script = await resolveBridgeScript();
    const dir = await stat(join(script, ".."));
    const file = await stat(script);
    assert.equal(dir.mode & 0o777, 0o700);
    assert.equal(file.mode & 0o777, 0o600);
    assert.equal(script.endsWith("mini_bridge.py"), true);
    const content = await readFile(script, "utf8");
    assert.ok(content.length > 2000);
    for (const name of ["adapter.py", "repo_map.py", "prompts.py"]) {
      const moduleStat = await stat(join(script, "..", name));
      assert.equal(moduleStat.mode & 0o777, 0o600);
    }
  } finally {
    if (previous !== undefined) process.env.MINI_SWE_BRIDGE = previous;
  }
});
