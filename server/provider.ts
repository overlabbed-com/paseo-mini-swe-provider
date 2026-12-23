import { spawnProcess, terminateProcess } from "@getpaseo/plugin/server";
import {
  negotiateProviderCapabilities,
  parseProviderEvent,
  parseProviderInput,
  requireProviderCapabilities,
  type ProviderCatalog,
  type ProviderConnection,
  type ProviderError,
  type ProviderEvent,
  type ProviderInput,
  type ProviderInstallation,
  type ProviderInstallationContext,
  type ProviderLaunch,
  type ProviderRegistration,
  type ProviderStatus,
  type ProviderUpdateCheckContext,
  type ProviderUpdateContext,
} from "@getpaseo/plugin/server/provider";
import { resolveBridgeScript } from "./internal/bridge.ts";
import { buildCatalog, catalogCacheKey, catalogDiagnostic } from "./internal/catalog.ts";
import { SUPPORTED_CAPABILITIES } from "./internal/capabilities.ts";
import { asProviderError, BridgeError } from "./internal/errors.ts";
import { collectSecretValues, redactText } from "./internal/options.ts";
import { Session, isSupportedMiniVersion } from "./internal/session.ts";
import { archiveSession, listSessions } from "./internal/store.ts";

const DOCS = "https://mini-swe-agent.com/latest/";
const DESCRIPTION = "The bash-only coding agent from the SWE-bench team, as a Paseo provider";
const PYPI_URL = "https://pypi.org/pypi/mini-swe-agent/json";

export function createMiniSweProvider(): ProviderRegistration {
  const installation: ProviderInstallation = {
    installUrl: DOCS,
    updateUrl: DOCS,
    async inspect({ launch, signal }: ProviderInstallationContext) {
      if (launch === undefined || launch.resolved === false) return { status: "not_installed" };
      const result = await probe(launch, signal);
      if (result.ok && isSupportedMiniVersion(result.version)) {
        return { status: "installed", version: result.version };
      }
      return { status: "not_installed" };
    },
    async checkForUpdates({ installedVersion, signal }: ProviderUpdateCheckContext) {
      const url = process.env.MINI_SWE_PYPI_URL || PYPI_URL;
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), 10_000);
      timer.unref?.();
      const onAbort = () => controller.abort();
      if (signal?.aborted) controller.abort();
      else signal?.addEventListener("abort", onAbort, { once: true });
      try {
        const response = await fetch(url, { signal: controller.signal, headers: { accept: "application/json" } });
        if (!response.ok) return { status: "unknown", message: `PyPI returned HTTP ${response.status}` };
        const payload = (await response.json()) as { info?: { version?: unknown } };
        const latest = payload.info?.version;
        if (typeof latest !== "string" || latest.trim() === "") {
          return { status: "unknown", message: "PyPI did not report a version" };
        }
        if (installedVersion !== undefined && latest === installedVersion) return { status: "current" };
        const versionMatch = /^(\d+)\.(\d+)\./u.exec(latest);
        if (versionMatch !== null) {
          const major = Number(versionMatch[1]);
          const minor = Number(versionMatch[2]);
          if (major !== 3 || minor < 1) {
            return { status: "unknown", message: `Latest mini-swe-agent ${latest} is outside the supported >=3.1.0,<4.0.0 range` };
          }
        }
        return { status: "available", versions: [latest], message: `mini-swe-agent ${latest} is available` };
      } catch (error) {
        return { status: "unknown", message: `Could not reach PyPI: ${error instanceof Error ? error.message : String(error)}` };
      } finally {
        clearTimeout(timer);
        signal?.removeEventListener("abort", onAbort);
      }
    },
    async update({ launch, signal, report }: ProviderUpdateContext) {
      if (launch === undefined) return { status: "failed", message: "No launch for this provider" };
      if (signal.aborted) return { status: "failed", message: "Update aborted" };
      const secrets = collectSecretValues(launch.env);
      let child;
      try {
        child = spawnProcess(launch.command, [...launch.args, "-m", "pip", "install", "-U", "mini-swe-agent>=3.1.0,<4.0.0"], {
          env: { ...launch.env },
          stdio: "pipe",
        });
      } catch (error) {
        return { status: "failed", message: `Could not start pip: ${error instanceof Error ? error.message : String(error)}` };
      }
      child.stdout?.setEncoding("utf8");
      child.stderr?.setEncoding("utf8");
      child.stdout?.on("data", (chunk: string) => report({ type: "stdout", text: redactText(String(chunk), secrets) }));
      child.stderr?.on("data", (chunk: string) => report({ type: "stderr", text: redactText(String(chunk), secrets) }));
      const closed = new Promise<number | null>((resolve) => {
        child.once("close", (code) => resolve(code));
        child.once("error", () => resolve(null));
      });
      let aborted = false;
      const onAbort = () => {
        aborted = true;
        void terminateProcess(child).catch(() => {});
      };
      signal.addEventListener("abort", onAbort, { once: true });
      const code = await closed;
      signal.removeEventListener("abort", onAbort);
      if (aborted || signal.aborted) return { status: "failed", message: "Update aborted" };
      if (code !== 0) return { status: "failed", message: `pip exited with code ${code === null ? "unknown" : String(code)}` };
      return { status: "succeeded", message: "New sessions use the new version; running ones keep theirs." };
    },
  };

  return {
    id: "mini-swe",
    label: "mini-swe-agent",
    description: DESCRIPTION,
    docsUrl: DOCS,
    icon: "icon.svg",
    command: ["python3"],
    launchWrap: true,
    installation,
    async getCatalogCacheKey({ launch }) {
      return launch === undefined ? undefined : catalogCacheKey(launch.env);
    },
    async status({ launch }): Promise<ProviderStatus> {
      if (launch === undefined) {
        return {
          available: false,
          diagnostic:
            "The daemon supplies no launch for this provider. Set its command in the daemon config or install mini-swe-agent for python3.",
        };
      }
      try {
        const result = await probe(launch);
        if (!result.ok) return { available: false, diagnostic: result.diagnostic };
        if (!isSupportedMiniVersion(result.version)) {
          return {
            available: false,
            diagnostic: `mini-swe-agent ${result.version} on ${result.executable} is outside the supported range >=3.1.0,<4.0.0. Install mini-swe-agent 3.1.0 or newer (below 4).`,
          };
        }
        const diag = catalogDiagnostic(launch.env, result.configuredModel);
        return {
          available: true,
          diagnostic: `mini-swe-agent ${result.version} on ${result.executable}${diag === undefined ? "" : `. ${diag}`}`,
        };
      } catch (error) {
        return {
          available: false,
          diagnostic: `Could not probe mini-swe-agent with ${launch.command}: ${error instanceof Error ? error.message : String(error)}`,
        };
      }
    },
    async connect(request) {
      if (!request.versions.includes(1)) {
        throw new BridgeError("Provider protocol version 1 is required", "UNSUPPORTED_PROTOCOL");
      }
      const launch = request.launch;
      if (launch === undefined) {
        throw new BridgeError("The daemon must supply the Python launch for mini-swe-agent", "NO_LAUNCH");
      }
      const capabilities = negotiateProviderCapabilities(request.capabilities, SUPPORTED_CAPABILITIES);
      return createConnection(launch, capabilities);
    },
  };
}

interface ProbeResult {
  ok: boolean;
  version: string;
  executable: string;
  pythonVersion?: string;
  modelClass?: string;
  configuredModel?: string;
  baseUrl?: string;
  diagnostic: string;
}

function abortFailure(): Error {
  const error = new Error("Probe aborted");
  error.name = "AbortError";
  return error;
}

/** Run the bridge's own `--selftest`; a cancellation kills the probe process tree. */
async function probe(launch: ProviderLaunch, signal?: AbortSignal): Promise<ProbeResult> {
  if (signal?.aborted) throw abortFailure();
  let script: string;
  try {
    script = await resolveBridgeScript();
  } catch (error) {
    return {
      ok: false,
      version: "",
      executable: launch.command,
      diagnostic: `Could not materialise the bridge script: ${error instanceof Error ? error.message : String(error)}`,
    };
  }
  const secrets = collectSecretValues(launch.env);
  const executable = launch.command;
  const child = spawnProcess(launch.command, [script, "--selftest"], {
    env: { ...launch.env },
    stdio: "pipe",
  });
  let stdout = "";
  let stderr = "";
  let aborted = false;
  let timedOut = false;
  child.stdout?.setEncoding("utf8");
  child.stderr?.setEncoding("utf8");
  child.stdout?.on("data", (chunk: string) => {
    if (stdout.length < 200_000) stdout += String(chunk);
  });
  child.stderr?.on("data", (chunk: string) => {
    if (stderr.length < 50_000) stderr += String(chunk);
  });
  const closed = new Promise<number | null>((resolve) => {
    let settled = false;
    const finish = (code: number | null) => {
      if (settled) return;
      settled = true;
      resolve(code);
    };
    child.once("close", (code) => finish(code));
    child.once("error", (error) => {
      stderr += `\n${error.message}`;
      finish(null);
    });
  });
  const timer = setTimeout(() => {
    timedOut = true;
    void terminateProcess(child).catch(() => {});
  }, 20_000);
  timer.unref?.();
  const onAbort = () => {
    aborted = true;
    void terminateProcess(child).catch(() => {});
  };
  signal?.addEventListener("abort", onAbort, { once: true });
  const code = await closed;
  clearTimeout(timer);
  signal?.removeEventListener("abort", onAbort);
  if (aborted || signal?.aborted) throw abortFailure();
  const cleanStdout = redactText(stdout, secrets);
  const cleanStderr = redactText(stderr, secrets);
  if (timedOut) {
    return {
      ok: false,
      version: "",
      executable,
      diagnostic: `The bridge selftest timed out after 20s using ${executable}.`,
    };
  }
  const lines = cleanStdout
    .trim()
    .split(/\r?\n/u)
    .map((line) => line.trim())
    .filter((line) => line !== "");
  let payload: Record<string, unknown> | undefined;
  for (let index = lines.length - 1; index >= 0; index -= 1) {
    const line = lines[index]!;
    if (!line.startsWith("{")) continue;
    try {
      const parsed = JSON.parse(line) as unknown;
      if (typeof parsed === "object" && parsed !== null) {
        payload = parsed as Record<string, unknown>;
        break;
      }
    } catch {
      // try the previous line
    }
  }
  if (payload === undefined) {
    const detail = (cleanStderr || cleanStdout).trim().slice(0, 400);
    return {
      ok: false,
      version: "",
      executable,
      diagnostic: `mini-swe-agent selftest did not answer with JSON using ${executable}${detail === "" ? "" : `: ${detail}`}. Install it with \`pip install mini-swe-agent\` or set providerOptions.python.`,
    };
  }
  if (payload.ok !== true) {
    const error = typeof payload.error === "string" ? redactText(payload.error, secrets) : "unknown error";
    const missing =
      /No module named ['"]?minisweagent|ModuleNotFoundError/u.test(error) ||
      /ModuleNotFoundError/u.test(cleanStderr);
    return {
      ok: false,
      version: "",
      executable: typeof payload.executable === "string" ? payload.executable : executable,
      diagnostic: missing
        ? `mini-swe-agent is not importable by ${executable}: ${error}. Install it with \`pip install mini-swe-agent\` or set providerOptions.python to an interpreter that has it.`
        : `mini-swe-agent selftest failed with ${executable}: ${error}. Install it with \`pip install mini-swe-agent\` or check providerOptions.python.`,
    };
  }
  return {
    ok: true,
    version: typeof payload.version === "string" && payload.version !== "" ? payload.version : "unknown",
    executable: typeof payload.executable === "string" && payload.executable !== "" ? payload.executable : executable,
    ...(typeof payload.pythonVersion === "string" ? { pythonVersion: payload.pythonVersion } : {}),
    ...(typeof payload.modelClass === "string" ? { modelClass: payload.modelClass } : {}),
    ...(typeof payload.configuredModel === "string" && payload.configuredModel !== "" ? { configuredModel: payload.configuredModel } : {}),
    ...(typeof payload.baseUrl === "string" ? { baseUrl: payload.baseUrl } : {}),
    diagnostic: typeof payload.warning === "string" ? redactText(payload.warning, secrets) : "",
  };
}

function createConnection(launch: ProviderLaunch, capabilities: readonly string[]): ProviderConnection {
  const sessions = new Map<string, Session>();
  const listeners = new Set<(event: ProviderEvent) => void>();
  const cancelledRequests = new Set<string>();
  const controllersByRequest = new Map<string, AbortController>();
  const connectionSecrets = collectSecretValues(launch.env);
  let closed = false;

  function redactProviderError(error: ProviderError): ProviderError {
    return {
      ...error,
      message: redactText(error.message, connectionSecrets),
      ...(error.code === undefined ? {} : { code: error.code }),
      ...(error.diagnostic === undefined ? {} : { diagnostic: redactText(error.diagnostic, connectionSecrets) }),
    };
  }

  function redactForInput(input: ProviderInput, error: ProviderError): ProviderError {
    const base = redactProviderError(error);
    const sessionId = "sessionId" in input && typeof input.sessionId === "string" ? input.sessionId : undefined;
    const session = sessionId === undefined ? undefined : sessions.get(sessionId);
    return session === undefined ? base : session.redactError(base);
  }

  function emit(event: ProviderEvent): void {
    if (closed) return;
    let safe: unknown = event;
    if (connectionSecrets.length > 0) {
      // Sessions already scrub their secrets; this covers connection-level diagnostics too.
      const walk = (value: unknown): unknown => {
        if (typeof value === "string") return redactText(value, connectionSecrets);
        if (Array.isArray(value)) return value.map(walk);
        if (typeof value === "object" && value !== null) {
          const out: Record<string, unknown> = {};
          for (const [key, entry] of Object.entries(value)) out[key] = walk(entry);
          return out;
        }
        return value;
      };
      safe = walk(event);
    }
    let parsed: ProviderEvent | null;
    try {
      parsed = parseProviderEvent(safe);
    } catch (error) {
      console.error(`[mini-swe] refused to emit malformed ${event.type}: ${error instanceof Error ? error.message : String(error)}`);
      return;
    }
    if (parsed === null) return;
    for (const listener of listeners) listener(parsed);
  }

  function sessionOf(sessionId: string): Session {
    const session = sessions.get(sessionId);
    if (session === undefined) throw new BridgeError(`Unknown session: ${sessionId}`, "UNKNOWN_SESSION");
    return session;
  }

  function failForInput(input: ProviderInput, error: ProviderError): void {
    if (input.type === "session.prompt") {
      emit({
        type: "session.prompt_result",
        sessionId: input.sessionId,
        clientMessageId: input.prompt.clientMessageId,
        result: { type: "failed", error },
      });
      return;
    }
    if ("requestId" in input && typeof input.requestId === "string") {
      emit({ type: "request.failed", requestId: input.requestId, error });
      return;
    }
    throw Object.assign(new Error(error.message), { code: error.code, providerError: error });
  }

  async function dispatch(input: ProviderInput): Promise<void> {
    switch (input.type) {
      case "catalog": {
        await Promise.resolve();
        if (cancelledRequests.has(input.requestId)) return;
        let configuredModel: string | undefined;
        const hasConfiguredList =
          (launch.env.MINI_SWE_MODELS ?? "").trim() !== "" || (launch.env.MSWEA_MODEL_NAME ?? "").trim() !== "";
        if (!hasConfiguredList) {
          const controller = new AbortController();
          controllersByRequest.set(input.requestId, controller);
          try {
            const result = await probe(launch, controller.signal);
            if (result.ok) configuredModel = result.configuredModel;
          } catch (error) {
            if (controller.signal.aborted || cancelledRequests.has(input.requestId)) return;
            throw error;
          } finally {
            controllersByRequest.delete(input.requestId);
          }
        }
        if (cancelledRequests.has(input.requestId) || closed) return;
        const catalog: ProviderCatalog = buildCatalog({ env: launch.env, configuredModel });
        emit({ type: "catalog", requestId: input.requestId, catalog });
        return;
      }
      case "sessions": {
        await Promise.resolve();
        if (cancelledRequests.has(input.requestId)) return;
        const rows = await listSessions(input.query, input.cwd, input.limit ?? 50);
        if (cancelledRequests.has(input.requestId) || closed) return;
        emit({ type: "sessions", requestId: input.requestId, sessions: rows });
        return;
      }
      case "session.open": {
        if (sessions.has(input.sessionId)) {
          throw new BridgeError(`Session already exists: ${input.sessionId}`, "SESSION_EXISTS");
        }
        const wrap = capabilities.includes("session.launch_wrap") ? input.config.wrap : undefined;
        const session = new Session({
          sessionId: input.sessionId,
          config: input.config,
          capabilities,
          emit,
          launchCommand: launch.command,
          launchEnv: launch.env,
          ...(wrap === undefined ? {} : { wrap }),
        });
        sessions.set(input.sessionId, session);
        try {
          await session.open(input.requestId, input.persistence, input.history);
        } catch (error) {
          if (sessions.get(input.sessionId) === session) sessions.delete(input.sessionId);
          await session.close().catch(() => {});
          throw error;
        }
        return;
      }
      case "session.prompt":
        await sessionOf(input.sessionId).handlePrompt(input.prompt);
        return;
      case "session.interrupt":
        await sessionOf(input.sessionId).interrupt(input.requestId);
        emit({ type: "request.completed", requestId: input.requestId });
        return;
      case "session.permission": {
        const response = input.response;
        sessionOf(input.sessionId).answerPermission(input.permissionId, {
          behavior: response.behavior,
          ...("message" in response && typeof response.message === "string" ? { message: response.message } : {}),
          ...("interrupt" in response && typeof response.interrupt === "boolean" ? { interrupt: response.interrupt } : {}),
        });
        return;
      }
      case "session.configure":
        await sessionOf(input.sessionId).configure(input.changes, input.requestId);
        emit({ type: "request.completed", requestId: input.requestId });
        return;
      case "session.revert": {
        if (input.scope !== "conversation") {
          throw new BridgeError(
            "mini-swe-agent has no workspace file snapshot, so only conversation rewind is available",
            "REVERT_FILES_UNSUPPORTED",
          );
        }
        await sessionOf(input.sessionId).revert(input.token, input.requestId);
        emit({ type: "request.completed", requestId: input.requestId });
        return;
      }
      case "session.archive":
      case "session.unarchive": {
        const archived = input.type === "session.archive";
        const persistenceData = input.persistence.data;
        const requestedId =
          typeof persistenceData === "object" && persistenceData !== null && !Array.isArray(persistenceData)
            ? (persistenceData as Record<string, unknown>).sessionId
            : undefined;
        const liveSession = typeof requestedId === "string" ? sessions.get(requestedId) : undefined;
        const previousArchived = liveSession?.setArchived(archived);
        let summary;
        try {
          summary = await archiveSession(input.persistence, archived);
        } catch (error) {
          if (liveSession !== undefined && previousArchived !== undefined) liveSession.setArchived(previousArchived);
          throw error;
        }
        const sessionId =
          typeof summary.persistence.data === "object" && summary.persistence.data !== null && !Array.isArray(summary.persistence.data)
            ? (summary.persistence.data as Record<string, unknown>).sessionId
            : undefined;
        if (typeof sessionId === "string") sessions.get(sessionId)?.setArchived(archived);
        emit({ type: "request.completed", requestId: input.requestId });
        return;
      }
      case "session.can_stop_runtime":
        emit({
          type: "session.can_stop_runtime",
          requestId: input.requestId,
          sessionId: input.sessionId,
          canStop: sessionOf(input.sessionId).canStopRuntime(),
        });
        return;
      case "session.close": {
        const session = sessions.get(input.sessionId);
        if (session !== undefined) {
          sessions.delete(input.sessionId);
          await session.close();
        }
        emit({ type: "request.completed", requestId: input.requestId });
        return;
      }
      case "request.cancel": {
        cancelledRequests.add(input.requestId);
        controllersByRequest.get(input.requestId)?.abort();
        return;
      }
      default:
        throw new BridgeError(`Unsupported operation: ${(input as { type: string }).type}`, "UNSUPPORTED_OPERATION");
    }
  }

  return {
    version: 1,
    capabilities,
    async send(rawInput) {
      let input: ProviderInput;
      try {
        input = parseProviderInput(rawInput);
      } catch (error) {
        const raw = rawInput as { type?: unknown; requestId?: unknown; prompt?: { clientMessageId?: unknown } };
        const message = `Malformed provider input: ${error instanceof Error ? error.message : String(error)}`;
        if (raw !== null && typeof raw === "object" && raw.type === "session.prompt" && typeof raw.prompt?.clientMessageId === "string") {
          emit({
            type: "session.prompt_result",
            sessionId: String((raw as { sessionId?: unknown }).sessionId ?? ""),
            clientMessageId: raw.prompt.clientMessageId,
            result: { type: "failed", error: { message, code: "INVALID_INPUT" } },
          });
          return;
        }
        if (raw !== null && typeof raw === "object" && typeof raw.requestId === "string") {
          emit({ type: "request.failed", requestId: raw.requestId, error: { message, code: "INVALID_INPUT" } });
          return;
        }
        throw error;
      }
      if (closed) {
        const failure: ProviderError = { message: "Connection is closed", code: "CONNECTION_CLOSED" };
        if (input.type === "session.prompt") return failForInput(input, failure);
        if ("requestId" in input && typeof input.requestId === "string") {
          emit({ type: "request.failed", requestId: input.requestId, error: failure });
          return;
        }
        throw new BridgeError(failure.message, "CONNECTION_CLOSED");
      }
      if (input.type === "session.revert" && input.scope !== "conversation") {
        emit({
          type: "request.failed",
          requestId: input.requestId,
          error: redactForInput(input, {
            message: "mini-swe-agent has no workspace file snapshot, so only conversation rewind is available",
            code: "REVERT_FILES_UNSUPPORTED",
          }),
        });
        return;
      }
      try {
        requireProviderCapabilities(capabilities, input);
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        const providerError: ProviderError =
          input.type === "session.prompt"
            ? { message, code: "UNSUPPORTED_PROMPT" }
            : { message, code: "UNSUPPORTED_OPERATION" };
        try {
          failForInput(input, redactForInput(input, providerError));
        } catch (rethrow) {
          throw rethrow;
        }
        return;
      }
      try {
        await dispatch(input);
      } catch (error) {
        const providerError = redactForInput(input, asProviderError(error));
        if (input.type === "session.prompt") {
          emit({
            type: "session.prompt_result",
            sessionId: input.sessionId,
            clientMessageId: input.prompt.clientMessageId,
            result: { type: "failed", error: providerError },
          });
        } else if ("requestId" in input && typeof input.requestId === "string") {
          emit({ type: "request.failed", requestId: input.requestId, error: providerError });
        } else if (input.type === "session.permission") {
          throw error;
        } else {
          console.error(`[mini-swe] ${input.type} failed: ${providerError.message}`);
        }
      }
    },
    onEvent(listener) {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    async close() {
      if (closed) return;
      closed = true;
      for (const controller of controllersByRequest.values()) controller.abort();
      controllersByRequest.clear();
      const openSessions = [...sessions.values()];
      sessions.clear();
      await Promise.all(openSessions.map((session) => session.close().catch(() => {})));
      listeners.clear();
    },
  };
}
