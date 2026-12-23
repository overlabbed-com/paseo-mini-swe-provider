import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { createMiniSweProvider } from "../server/provider.ts";
import { SUPPORTED_CAPABILITIES } from "../server/internal/capabilities.ts";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
export const FAKE_BRIDGE = join(root, "test", "fixtures", "fake_bridge.mjs");
export const FAKE_PIP = join(root, "test", "fixtures", "fake_pip.mjs");
export const WRAP_WRITER = join(root, "test", "fixtures", "wrap_writer.mjs");
export const ALL_CAPABILITIES = [...SUPPORTED_CAPABILITIES];
export const BASE_ENV = { PATH: process.env.PATH ?? "", MINI_SWE_BRIDGE: FAKE_BRIDGE };
export const MODEL_LIST = "openai/test-model|Test Model,openai/other-model|Other Model";

export function newHome() {
  const home = mkdtempSync(join(tmpdir(), "mini-host-home-"));
  process.env.PASEO_HOME = home;
  process.env.MINI_SWE_BRIDGE = FAKE_BRIDGE;
  return home;
}

newHome();

export function launchEnv(extra = {}) {
  return {
    ...BASE_ENV,
    MINI_SWE_MODELS: MODEL_LIST,
    MSWEA_MODEL_NAME: "openai/test-model",
    ...extra,
  };
}

export function sessionEnv(extra = {}) {
  return { ...BASE_ENV, ...extra };
}

export function makeLaunch(extraEnv = {}, overrides = {}) {
  return { command: process.execPath, args: [], env: launchEnv(extraEnv), ...overrides };
}

export async function connect({ offered = ALL_CAPABILITIES, launchEnvExtra = {} } = {}) {
  const provider = createMiniSweProvider();
  const events = [];
  const connection = await provider.connect({ launch: makeLaunch(launchEnvExtra), versions: [1], capabilities: offered });
  connection.onEvent((event) => events.push(event));
  return { provider, connection, events, launch: makeLaunch(launchEnvExtra) };
}

export async function openSession(connection, sessionId = "s1", options = {}) {
  const {
    env = {},
    config = {},
    persistence,
    history = "skip",
    requestId = `open-${sessionId}`,
    cwd = mkdtempSync(join(tmpdir(), "mini-host-cwd-")),
  } = options;
  const sessionConfig = {
    cwd,
    env: sessionEnv(env),
    mcpServers: {},
    settings: {},
    persist: true,
    model: "openai/test-model",
    mode: "confirm",
    ...config,
  };
  await connection.send({
    type: "session.open",
    requestId,
    sessionId,
    config: sessionConfig,
    ...(persistence === undefined ? {} : { persistence }),
    history,
  });
  return sessionConfig;
}

export const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

export async function waitFor(predicate, { timeout = 8000, label = "condition" } = {}) {
  const end = Date.now() + timeout;
  while (Date.now() < end) {
    const value = await predicate();
    if (value) return value;
    await sleep(10);
  }
  throw new Error(`timed out waiting for ${label}`);
}

export function waitForEvent(events, type, predicate = () => true, options = {}) {
  return waitFor(() => events.find((event) => event.type === type && predicate(event)), { label: type, ...options });
}

export function eventsOf(events, type) {
  return events.filter((event) => event.type === type);
}
