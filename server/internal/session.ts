import { randomUUID } from "node:crypto";
import type {
  ProviderCatalog,
  ProviderCommand,
  ProviderConfigChanges,
  ProviderConfigState,
  ProviderError,
  ProviderEvent,
  ProviderMetric,
  ProviderPersistence,
  ProviderPrompt,
  ProviderSessionConfig,
  ProviderTimelineItem,
  ProviderUsage,
} from "@getpaseo/plugin/server/provider";
import type { JsonValue } from "@getpaseo/protocol/agent-types";
import { BridgeError } from "./errors.ts";
import { BridgeProcess, type BridgeFrame } from "./bridge.ts";
import { parseBridgeFrame, type MiniSnapshot } from "./frames.ts";
import {
  CONTROLS,
  MODES,
  THINKING_EFFORT,
  buildCatalog,
  catalogCacheKey,
  modelIds,
  thinkingOptionsFor,
} from "./catalog.ts";
import {
  applyProviderOptionChanges,
  collectSecretValues,
  committedProviderOptions,
  defaultOptionValues,
  redactText,
  redactValue,
  validateProviderOptions,
  type ProviderOptionValues,
} from "./options.ts";
import { preparePrompt, type PreparedPrompt } from "./inputs.ts";
import {
  accumulateUsage,
  compactionItem,
  emptyUsageTotals,
  errorItem,
  sessionMetrics,
  submissionItem,
  toolItem,
  turnFooterMetrics,
  usageValue,
  type UsageTotals,
} from "./timeline.ts";
import { deriveReplay } from "./replay.ts";
import { COMMANDS, commandName } from "./commands.ts";
import {
  saveSession,
  titleFromText,
  toPersistence,
  validatePersistence,
  type MiniSnapshotRecord,
  type StoredSession,
  type TurnRecord,
} from "./store.ts";

export interface SessionDeps {
  sessionId: string;
  config: ProviderSessionConfig;
  capabilities: readonly string[];
  emit(event: ProviderEvent): void;
  launchCommand: string;
  launchEnv: Readonly<Record<string, string>>;
  wrap?: readonly [string, ...string[]];
}

interface QueuedPrompt {
  kind: "message" | "command";
  clientMessageId: string;
  prepared?: PreparedPrompt;
  commandName?: string;
  arguments?: string;
  silentAdmission?: boolean;
}

interface ActiveTurn {
  turnId: string;
  clientMessageId: string;
  userIndex: number;
  userText: string;
  startedAtMs: number;
  startedAtIso: string;
  startCalls: number;
  startCost: number;
  model: string;
  usage: UsageTotals;
  errorRows: number;
  nextMsgIndex: number;
}

interface Pending<T> {
  resolve(value: T): void;
  reject(error: unknown): void;
}

function withTimeout<T>(promise: Promise<T>, milliseconds: number, message: string, code: string): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => reject(new BridgeError(message, code)), milliseconds);
    timer.unref?.();
    promise.then(
      (value) => {
        clearTimeout(timer);
        resolve(value);
      },
      (error) => {
        clearTimeout(timer);
        reject(error);
      },
    );
  });
}

function normalizeMode(value: string | undefined): string {
  const mode = value ?? "confirm";
  if (mode !== "confirm" && mode !== "yolo") {
    throw new BridgeError("Invalid option mode: must be confirm or yolo", "INVALID_OPTION");
  }
  return mode;
}

function modelGuard(model: string, values: ProviderOptionValues, catalogIds: readonly string[]): void {
  if (!values.apiBase) return;
  if (!model.startsWith("openai/")) {
    throw new BridgeError(
      `Model ${JSON.stringify(model)} is not allowed with a gateway apiBase; use an openai/<id> from the committed catalog.`,
      "MODEL_NOT_ALLOWED",
    );
  }
  if (!catalogIds.includes(model)) {
    throw new BridgeError(
      `Model ${JSON.stringify(model)} is not in the committed catalog for this gateway session.`,
      "UNKNOWN_MODEL",
    );
  }
}

function bridgeOptions(values: ProviderOptionValues): Record<string, unknown> {
  return { ...values, modelKwargs: { ...values.modelKwargs }, whitelist: [...values.whitelist] };
}

function emptySnapshot(): MiniSnapshotRecord {
  return { messages: [], cost: 0, nCalls: 0, exitStatus: "", submission: "", context: {} };
}

export class Session {
  readonly id: string;
  private readonly deps: SessionDeps;
  private readonly config: ProviderSessionConfig;
  private readonly capabilities: readonly string[];
  private readonly effectiveEnv: Record<string, string>;
  private bridge: BridgeProcess | undefined;
  private closed = false;
  private closing = false;
  private ready = false;
  private openRequestId: string | undefined;
  private values: ProviderOptionValues;
  private committed: Record<string, JsonValue>;
  private model = "";
  private mode = "confirm";
  private thinkingOption = "high";
  private catalog: ProviderCatalog;
  private snapshot: MiniSnapshotRecord = emptySnapshot();
  private turns: TurnRecord[] = [];
  private archived = false;
  private title: string | undefined;
  private updatedAt = new Date(0).toISOString();
  private secrets: string[];
  private catalogNotices: Array<{ severity: "info" | "warning" | "error"; title: string; description: string }> = [];
  private queue: QueuedPrompt[] = [];
  private activeTurn: ActiveTurn | undefined;
  private admitting = false;
  private commandPending: { requestId: string; clientMessageId: string } | undefined;
  private pendingPermission: { id: string; command: string; cwd: string } | undefined;
  private readonly calls = new Map<string, { command: string; cwd: string }>();
  private readonly pendingConfigure = new Map<string, Pending<BridgeFrame>>();
  private readonly pendingRewind = new Map<string, Pending<BridgeFrame>>();
  private readonly pendingCompact = new Map<string, Pending<BridgeFrame>>();
  private readonly pendingInterrupts = new Map<string, Pending<void>>();
  private helloFrame: BridgeFrame | undefined;
  private helloResolver: Pending<BridgeFrame> | undefined;
  private readyResolver: Pending<void> | undefined;
  private turnUsageById = new Map<string, UsageTotals>();
  private cumulativeUsage = emptyUsageTotals();
  private contextWindowMax: number | undefined;
  private contextWindowUsed: number | undefined;

  constructor(deps: SessionDeps) {
    this.deps = deps;
    this.id = deps.sessionId;
    this.config = deps.config;
    this.capabilities = deps.capabilities;
    this.effectiveEnv = { ...deps.launchEnv, ...deps.config.env };
    this.secrets = [...new Set(collectSecretValues(this.effectiveEnv))];
    this.values = defaultOptionValues(deps.launchCommand);
    this.committed = committedProviderOptions(this.values);
    this.catalog = buildCatalog({ env: deps.launchEnv });
  }

  private get catalogEnv(): Readonly<Record<string, string>> {
    return this.effectiveEnv;
  }

  redactError(error: ProviderError): ProviderError {
    return {
      message: redactText(error.message, this.secrets),
      ...(error.code === undefined ? {} : { code: error.code }),
      ...(error.diagnostic === undefined ? {} : { diagnostic: redactText(error.diagnostic, this.secrets) }),
    };
  }

  private emitEvent(event: ProviderEvent): void {
    if (this.closed && !this.closing && event.type !== "session.closed") return;
    try {
      this.deps.emit(redactValue(event, this.secrets) as ProviderEvent);
    } catch (error) {
      console.error(`[mini-swe] could not emit ${event.type}: ${error instanceof Error ? error.message : String(error)}`);
    }
  }

  private emitItem(item: ProviderTimelineItem): void {
    this.emitEvent({ type: "timeline.item", sessionId: this.id, item });
  }

  private emitNotice(severity: "info" | "warning" | "error", title: string, description: string): void {
    this.emitEvent({
      type: "session.notice",
      sessionId: this.id,
      notice: { id: `notice:${randomUUID()}`, severity, title, description },
    });
  }

  // -- open ---------------------------------------------------------------

  async open(requestId: string | undefined, persistence: ProviderPersistence | undefined, history: "replay" | "skip"): Promise<void> {
    const stored = validatePersistence(persistence);
    const values = validateProviderOptions(this.config.providerOptions ?? this.config.settings ?? {}, this.deps.launchCommand);
    const mode = normalizeMode(this.config.mode);
    this.values = values;
    this.committed = committedProviderOptions(values);
    this.mode = mode;
    this.archived = stored?.archived ?? false;
    this.snapshot = stored === undefined ? emptySnapshot() : structuredClone(stored.mini);
    this.turns = stored === undefined ? [] : structuredClone(stored.turns);
    this.title = this.config.title ?? stored?.title;
    this.updatedAt = stored?.updatedAt ?? new Date().toISOString();
    this.openRequestId = requestId;
    this.turnUsageById.clear();
    this.cumulativeUsage = emptyUsageTotals();
    const thinking = thinkingOptionsFor(this.catalogEnv);
    this.thinkingOption = this.config.thinkingOption ?? thinking.defaultId;
    const opening = this.openBridge(requestId, stored, history);
    try {
      await opening;
    } catch (error) {
      this.closed = true;
      await this.bridge?.close().catch(() => {});
      this.bridge = undefined;
      throw error;
    }
  }

  private async openBridge(
    requestId: string | undefined,
    stored: StoredSession | undefined,
    history: "replay" | "skip",
  ): Promise<void> {
    const helloPromise = new Promise<BridgeFrame>((resolve, reject) => {
      this.helloResolver = { resolve, reject };
    });
    this.bridge = await BridgeProcess.start({
      python: this.values.python,
      env: this.effectiveEnv,
      cwd: this.config.cwd,
      ...(this.deps.wrap === undefined ? {} : { wrap: this.deps.wrap }),
    });
    this.bridge.onFrame((raw) => this.onRawFrame(raw));
    this.bridge.onExit((code) => this.onExit(code));
    const hello = await withTimeout(helloPromise, 30_000, "Bridge did not complete its handshake in time", "BRIDGE_OPEN_FAILED");
    if (hello.t !== "hello") throw new BridgeError("Bridge sent no hello frame", "BRIDGE_OPEN_FAILED");
    if (hello.protocol !== 2) {
      throw new BridgeError(`Unsupported bridge protocol ${String(hello.protocol)}; expected protocol 2.`, "UNSUPPORTED_PROTOCOL");
    }
    if (!isSupportedMiniVersion(hello.miniVersion)) {
      throw new BridgeError(
        `mini-swe-agent ${hello.miniVersion} is outside the supported range >=3.1.0,<4.0.0. Install mini-swe-agent 3.1.0 or newer (below 4).`,
        "UNSUPPORTED_MINI_VERSION",
      );
    }
    this.helloFrame = hello;
    this.catalog = this.buildSessionCatalog(hello.configuredModel);
    const catalogIds = this.catalog.models.map((entry) => entry.id);
    const model = (this.config.model ?? this.catalog.defaultModel ?? "").trim();
    if (model === "") {
      throw new BridgeError(
        catalogIds.length === 0
          ? "No models configured. Set MINI_SWE_MODELS (id|Label,id|Label) or MSWEA_MODEL_NAME for mini-swe-agent."
          : "No model selected and the provider catalog has no default model.",
        "INVALID_OPTION",
      );
    }
    modelGuard(model, this.values, this.catalog.models.map((entry) => entry.id));
    this.model = model;
    this.thinkingOption = this.config.thinkingOption ?? this.catalog.defaultThinkingOption ?? this.thinkingOption;
    this.emitEvent({
      type: "session.opened",
      ...(requestId === undefined ? {} : { requestId }),
      sessionId: this.id,
      capabilities: this.capabilities,
      restoration: "core",
      ...(stored === undefined
        ? {}
        : {
            persistence: toPersistence({ ...stored, sessionId: this.id }),
          }),
      ...(this.title === undefined ? {} : { title: this.title }),
      cwd: this.config.cwd,
    });
    const readyPromise = new Promise<void>((resolve, reject) => {
      this.readyResolver = { resolve, reject };
    });
    this.bridge.send({
      t: "open",
      requestId,
      cwd: this.config.cwd,
      env: this.effectiveEnv,
      ...(this.config.systemPrompt === undefined ? {} : { systemPrompt: this.config.systemPrompt }),
      model: this.model,
      mode: this.mode,
      thinkingEffort: THINKING_EFFORT[this.thinkingOption] ?? null,
      options: bridgeOptions(this.values),
      capabilities: this.capabilities,
      catalog: catalogIds,
      ...(stored === undefined ? {} : { resumeMini: stored.mini }),
      history,
    });
    await withTimeout(readyPromise, 30_000, "Bridge did not become ready in time", "BRIDGE_OPEN_FAILED");
    this.ready = true;
    for (const notice of this.catalogNotices) this.emitNotice(notice.severity, notice.title, notice.description);
    if (stored !== undefined && history === "replay") {
      const record: StoredSession = { ...stored, sessionId: this.id };
      for (const entry of deriveReplay(record)) {
        if (entry.kind === "item") {
          if (entry.item.type === "plugin" && !this.capabilities.includes("timeline.plugin")) continue;
          this.emitEvent({ type: "timeline.item", sessionId: this.id, item: entry.item });
        } else {
          this.emitEvent({
            type: "session.turn",
            sessionId: this.id,
            turnId: entry.turnId,
            state: entry.state,
            ...(entry.metrics === undefined ? {} : { metrics: entry.metrics }),
          });
        }
      }
    }
    this.emitConfig();
    if (this.capabilities.includes("prompt.command")) {
      this.emitEvent({ type: "session.commands", sessionId: this.id, commands: COMMANDS.map((command) => ({ ...command })) });
    }
    this.emitEvent({ type: "session.ready", ...(requestId === undefined ? {} : { requestId }), sessionId: this.id });
    this.updatedAt = new Date().toISOString();
    this.emitPersistence();
    this.admitNext();
  }

  private buildSessionCatalog(configuredModel: string | undefined): ProviderCatalog {
    const full = buildCatalog({ env: this.catalogEnv, configuredModel });
    this.catalogNotices = [];
    if (!this.values.apiBase) return full;
    const allowed = full.models.filter((entry) => entry.id.startsWith("openai/"));
    const omitted = full.models.filter((entry) => !entry.id.startsWith("openai/"));
    if (omitted.length > 0) {
      this.catalogNotices.push({
        severity: "warning",
        title: "Some catalog models omitted for gateway routing",
        description: `Model ids must start with openai/ while apiBase is set: ${omitted.map((entry) => entry.id).join(", ")}`,
      });
    }
    if (allowed.length > 0) allowed[0] = { ...allowed[0], isDefault: true };
    return {
      ...full,
      models: allowed,
      ...(allowed[0] === undefined ? { defaultModel: undefined } : { defaultModel: allowed[0].id }),
    };
  }

  private emitConfig(): void {
    const state: ProviderConfigState = {
      model: this.model,
      mode: this.mode,
      thinkingOption: this.thinkingOption,
      models: this.catalog.models,
      modes: MODES,
      thinkingOptions: this.catalog.thinkingOptions ?? [],
      controls: CONTROLS,
      providerOptions: this.committed,
    };
    this.emitEvent({ type: "session.config", sessionId: this.id, config: state });
  }

  // -- persistence --------------------------------------------------------

  private buildRecord(): StoredSession {
    const title = this.title ?? this.config.title ?? "mini-swe-agent session";
    const record: StoredSession = {
      v: 2,
      sessionId: this.id,
      cwd: this.config.cwd,
      title,
      archived: this.archived,
      mini: structuredClone(this.snapshot),
      turns: structuredClone(this.turns),
      updatedAt: this.updatedAt,
    };
    return redactValue(record, this.secrets) as StoredSession;
  }

  private emitPersistence(): void {
    const record = this.buildRecord();
    if (this.capabilities.includes("session.persistence")) {
      this.emitEvent({ type: "session.persistence", sessionId: this.id, persistence: toPersistence(record) });
    }
    saveSession(record).catch((error: unknown) => {
      console.warn(`[mini-swe] could not store session snapshot: ${error instanceof Error ? error.message : String(error)}`);
    });
  }

  private async savePersistenceAwait(): Promise<void> {
    try {
      await saveSession(this.buildRecord());
    } catch (error) {
      console.warn(`[mini-swe] could not store session snapshot: ${error instanceof Error ? error.message : String(error)}`);
    }
  }

  private emitSessionMetrics(): void {
    if (!this.capabilities.includes("session.metrics")) return;
    const context = isObject(this.snapshot.context) ? this.snapshot.context : {};
    const compactions =
      numericField(context.n_compactions) + numericField(context.n_truncations);
    const metrics = sessionMetrics({
      turns: this.turns.length,
      calls: this.snapshot.nCalls,
      costUsd: this.snapshot.cost,
      usage: this.cumulativeUsage,
      ...(this.contextWindowUsed === undefined ? {} : { contextUsedTokens: this.contextWindowUsed }),
      ...(this.contextWindowMax === undefined ? {} : { contextWindowMaxTokens: this.contextWindowMax }),
      compactions,
    });
    this.emitEvent({ type: "session.metrics", sessionId: this.id, metrics });
  }

  // -- prompts and turns --------------------------------------------------

  async handlePrompt(prompt: ProviderPrompt): Promise<void> {
    if (this.closed || !this.ready) throw new BridgeError("Session is not open", "CONNECTION_CLOSED");
    if (prompt.outputSchema !== undefined) {
      throw new BridgeError("mini-swe-agent does not enforce output schemas; prompt.output_schema is unsupported.", "UNSUPPORTED_PROMPT");
    }
    if (prompt.input.type === "command") {
      const rawName = prompt.input.name.trim();
      const name = commandName(rawName);
      if (name !== "compact" && name !== "status") {
        throw new BridgeError(`Unknown command: ${rawName}`, "UNKNOWN_COMMAND");
      }
      if ((prompt.input.arguments ?? "").trim() !== "") {
        throw new BridgeError(`Command ${rawName} does not take arguments`, "UNSUPPORTED_COMMAND");
      }
      this.queue.push({ kind: "command", clientMessageId: prompt.clientMessageId, commandName: name });
      this.admitNext();
      return;
    }
    if (prompt.input.type !== "message") {
      throw new BridgeError("Unsupported prompt input type", "UNSUPPORTED_PROMPT");
    }
    const prepared = preparePrompt(prompt.input.content, this.config.cwd);
    const steering = prompt.delivery === "steer" && this.activeTurn !== undefined;
    if (steering) {
      if (!this.bridge) throw new BridgeError("Session is not open", "CONNECTION_CLOSED");
      if (prompt.clearPendingPermissions === true && this.pendingPermission !== undefined) {
        this.answerPermission(this.pendingPermission.id, {
          behavior: "deny",
          message: "The user sent a steering message.",
        });
      }
      const turnId = this.activeTurn!.turnId;
      this.bridge.send({
        t: "steer",
        turnId,
        text: prepared.modelText,
        ...(prepared.images.length === 0 ? {} : { images: prepared.images }),
      });
      this.emitEvent({
        type: "session.prompt_result",
        sessionId: this.id,
        clientMessageId: prompt.clientMessageId,
        result: { type: "steer", turnId },
      });
      this.emitItem({
        type: "user_message",
        id: `user:${randomUUID()}`,
        text: prepared.rowText,
        clientMessageId: prompt.clientMessageId,
      });
      return;
    }
    this.queue.push({
      kind: "message",
      clientMessageId: prompt.clientMessageId,
      prepared,
    });
    this.admitNext();
  }

  private admitNext(): void {
    if (this.admitting || this.closed || !this.ready) return;
    this.admitting = true;
    try {
      while (!this.closed && this.activeTurn === undefined && this.commandPending === undefined && this.queue.length > 0) {
        const item = this.queue.shift()!;
        if (item.kind === "command") {
          void this.runCommand(item);
          break;
        }
        this.startTurn(item);
        break;
      }
    } finally {
      this.admitting = false;
    }
  }

  private startTurn(item: QueuedPrompt): void {
    const prepared = item.prepared!;
    const turnId = randomUUID();
    const userIndex = this.snapshot.messages.length === 0 ? 1 : this.snapshot.messages.length;
    if (this.title === undefined || this.title === "") {
      this.title = this.config.title ?? titleFromText(prepared.rowText);
    }
    const active: ActiveTurn = {
      turnId,
      clientMessageId: item.clientMessageId,
      userIndex,
      userText: prepared.rowText,
      startedAtMs: Date.now(),
      startedAtIso: new Date().toISOString(),
      startCalls: this.snapshot.nCalls,
      startCost: this.snapshot.cost,
      model: this.model,
      usage: emptyUsageTotals(),
      errorRows: 0,
      nextMsgIndex: 0,
    };
    this.activeTurn = active;
    if (!item.silentAdmission) {
      this.emitItem({
        type: "user_message",
        id: `user:${turnId}`,
        text: prepared.rowText,
        clientMessageId: item.clientMessageId,
        revertToken: { msgIndex: userIndex },
      });
      this.emitEvent({
        type: "session.prompt_result",
        sessionId: this.id,
        clientMessageId: item.clientMessageId,
        result: { type: "turn", turnId },
      });
    }
    this.emitEvent({ type: "session.turn", sessionId: this.id, turnId, state: "started" });
    this.bridge?.send({
      t: "prompt",
      turnId,
      text: prepared.modelText,
      ...(prepared.images.length === 0 ? {} : { images: prepared.images }),
    });
  }

  private async runCommand(item: QueuedPrompt): Promise<void> {
    const commandName = item.commandName ?? "";
    if (commandName === "status") {
      this.emitStatusNotice();
      this.emitEvent({
        type: "session.prompt_result",
        sessionId: this.id,
        clientMessageId: item.clientMessageId,
        result: { type: "completed" },
      });
      this.admitNext();
      return;
    }
    if (this.values.contextClass === "full") {
      this.emitEvent({
        type: "session.prompt_result",
        sessionId: this.id,
        clientMessageId: item.clientMessageId,
        result: {
          type: "failed",
          error: { message: "Context compaction is disabled by contextClass 'full'.", code: "COMPACTION_DISABLED" },
        },
      });
      this.admitNext();
      return;
    }
    const requestId = `compact:${randomUUID()}`;
    this.commandPending = { requestId, clientMessageId: item.clientMessageId };
    try {
      const result = await this.requestBridge("compact", requestId, this.pendingCompact, {
        t: "compact",
        requestId,
        trigger: "manual",
      });
      if (result.t === "compacted") {
        this.snapshot = snapshotOf(result.mini);
        this.updatedAt = new Date().toISOString();
        this.emitPersistence();
        this.emitSessionMetrics();
      }
      this.emitEvent({
        type: "session.prompt_result",
        sessionId: this.id,
        clientMessageId: item.clientMessageId,
        result: { type: "completed" },
      });
    } catch (error) {
      const providerError = toProviderError(error);
      this.emitEvent({
        type: "session.prompt_result",
        sessionId: this.id,
        clientMessageId: item.clientMessageId,
        result: { type: "failed", error: providerError },
      });
    } finally {
      this.commandPending = undefined;
      this.admitNext();
    }
  }

  private emitStatusNotice(): void {
    const context = isObject(this.snapshot.context) ? this.snapshot.context : {};
    const compactions = numericField(context.n_compactions) + numericField(context.n_truncations);
    const lines = [
      `Model: ${this.model}`,
      `Mode: ${this.mode}`,
      `Thinking: ${this.thinkingOption}`,
      `Calls: ${this.snapshot.nCalls}`,
      `Cost: $${(Number.isFinite(this.snapshot.cost) ? this.snapshot.cost : 0).toFixed(4)}`,
      `Context: ${
        this.contextWindowUsed !== undefined || this.contextWindowMax !== undefined
          ? `${this.contextWindowUsed ?? "unknown"}/${this.contextWindowMax ?? "unknown"}`
          : "not measured"
      }`,
      `Compactions: ${compactions}`,
      `Options: ${JSON.stringify(this.committed)}`,
    ];
    this.emitNotice("info", "Session status", lines.join("\n"));
  }

  private requestBridge<T extends "configured" | "rewound" | "compacted">(
    kind: "configure" | "rewind" | "compact",
    requestId: string,
    map: Map<string, Pending<BridgeFrame>>,
    frame: Record<string, unknown>,
  ): Promise<Extract<BridgeFrame, { t: T }>> {
    return new Promise((resolve, reject) => {
      map.set(requestId, {
        resolve: (value) => resolve(value as Extract<BridgeFrame, { t: T }>),
        reject,
      });
      try {
        this.bridge?.send(frame);
      } catch (error) {
        map.delete(requestId);
        reject(error);
      }
      const timer = setTimeout(() => {
        if (map.delete(requestId)) reject(new BridgeError(`Bridge ${kind} request timed out`, "BRIDGE_EXCEPTION"));
      }, 30_000);
      timer.unref?.();
      void map.get(requestId);
    });
  }

  // -- control inputs -----------------------------------------------------

  async interrupt(requestId: string): Promise<void> {
    if (!this.bridge || this.closed) throw new BridgeError("Session is not open", "CONNECTION_CLOSED");
    if (this.activeTurn === undefined) {
      if (this.pendingPermission !== undefined) {
        this.resolvePermissionForInterrupt();
      }
      return;
    }
    if (this.pendingPermission !== undefined) this.resolvePermissionForInterrupt();
    const interruptPromise = new Promise<void>((resolve, reject) => {
      this.pendingInterrupts.set(requestId, { resolve, reject });
    });
    this.bridge.send({ t: "interrupt", requestId });
    await withTimeout(interruptPromise, 10_000, "Bridge did not acknowledge interrupt", "BRIDGE_EXCEPTION");
  }

  private resolvePermissionForInterrupt(): void {
    const pending = this.pendingPermission;
    if (pending === undefined) return;
    this.pendingPermission = undefined;
    // The bridge's interrupt handler denies the pending card itself. Sending an
    // approval first could let the agent observe a normal denial and finish the turn
    // before the interrupt frame lands.
    if (this.capabilities.includes("permission")) {
      this.emitEvent({ type: "session.permission_resolved", sessionId: this.id, permissionId: pending.id });
    }
  }

  answerPermission(permissionId: string, response: { behavior: "allow" | "deny"; message?: string; interrupt?: boolean }): void {
    const pending = this.pendingPermission;
    if (pending === undefined || pending.id !== permissionId) {
      throw new BridgeError(`Unknown approval request: ${permissionId}`, "UNKNOWN_PERMISSION");
    }
    const allow = response.behavior === "allow";
    this.pendingPermission = undefined;
    this.bridge?.send({
      t: "approval",
      id: permissionId,
      allow,
      ...(allow ? {} : response.message === undefined ? {} : { message: response.message }),
    });
    if (this.capabilities.includes("permission")) {
      this.emitEvent({ type: "session.permission_resolved", sessionId: this.id, permissionId });
    }
    if (!allow && response.interrupt === true && this.activeTurn !== undefined) {
      void this.interrupt(`permission-interrupt:${randomUUID()}`).catch(() => {});
    }
  }

  async configure(changes: ProviderConfigChanges, requestIdOverride?: string): Promise<void> {
    if (!this.bridge || !this.ready || this.closed) throw new BridgeError("Session is not open", "CONNECTION_CLOSED");
    const nextValues = structuredClone(this.values);
    const optionChanges = changes.providerOptions ?? changes.settings ?? undefined;
    const appliedOptions = applyProviderOptionChanges(this.values, optionChanges, this.deps.launchCommand);
    Object.assign(nextValues, appliedOptions.values);
    let nextModel = this.model;
    let nextMode = this.mode;
    let nextThinking = this.thinkingOption;
    if (changes.model !== undefined) {
      if (changes.model === null) {
        if (this.catalog.defaultModel === undefined) throw new BridgeError("No default model is available to reset to", "INVALID_OPTION");
        nextModel = this.catalog.defaultModel;
      } else {
        if (typeof changes.model !== "string" || changes.model.trim() === "") {
          throw new BridgeError("Invalid option model: must be a non-empty string", "INVALID_OPTION");
        }
        nextModel = changes.model;
      }
      modelGuard(nextModel, nextValues, this.catalog.models.map((entry) => entry.id));
    }
    if (changes.mode !== undefined) {
      nextMode = changes.mode === null ? "confirm" : normalizeMode(changes.mode);
    }
    if (changes.thinkingOption !== undefined) {
      nextThinking =
        changes.thinkingOption === null
          ? thinkingOptionsFor(this.catalogEnv).defaultId
          : String(changes.thinkingOption);
    }
    const bridgeChanges: Record<string, unknown> = {};
    for (const [key, value] of Object.entries(appliedOptions.changed)) bridgeChanges[key] = value;
    if (nextModel !== this.model) bridgeChanges.model = nextModel;
    if (nextMode !== this.mode) bridgeChanges.mode = nextMode;
    if (changes.thinkingOption !== undefined) bridgeChanges.thinkingEffort = THINKING_EFFORT[nextThinking] ?? null;
    if (Object.keys(bridgeChanges).length === 0) {
      this.emitConfig();
      return;
    }
    const requestId = requestIdOverride ?? `configure:${randomUUID()}`;
    const response = await this.requestBridge("configure", requestId, this.pendingConfigure, {
      t: "configure",
      requestId,
      changes: bridgeChanges,
      catalog: this.catalog.models.map((entry) => entry.id),
    });
    if (response.t !== "configured") throw new BridgeError("Bridge returned an unexpected configure reply", "BRIDGE_EXCEPTION");
    this.values = nextValues;
    this.committed = committedProviderOptions(nextValues);
    this.model = nextModel;
    this.mode = nextMode;
    this.thinkingOption = nextThinking;
    if (response.contextWindow !== undefined) this.contextWindowMax = response.contextWindow;
    this.updatedAt = new Date().toISOString();
    this.emitConfig();
    this.emitPersistence();
    this.emitSessionMetrics();
  }

  async revert(token: JsonValue, requestIdOverride?: string): Promise<void> {
    if (!this.bridge || !this.ready || this.closed) throw new BridgeError("Session is not open", "CONNECTION_CLOSED");
    if (typeof token !== "object" || token === null || Array.isArray(token)) {
      throw new BridgeError("This item has no rewind point", "NO_REVERT_TOKEN");
    }
    const msgIndex = (token as { msgIndex?: unknown }).msgIndex;
    if (typeof msgIndex !== "number" || !Number.isInteger(msgIndex) || msgIndex < 0) {
      throw new BridgeError("This item has no rewind point", "NO_REVERT_TOKEN");
    }
    if (
      this.activeTurn !== undefined ||
      this.commandPending !== undefined ||
      this.pendingPermission !== undefined ||
      this.pendingConfigure.size > 0 ||
      this.pendingRewind.size > 0 ||
      this.pendingCompact.size > 0
    ) {
      throw new BridgeError("Cannot rewind while the session is busy", "REVERT_BUSY");
    }
    const requestId = requestIdOverride ?? `rewind:${randomUUID()}`;
    const response = await this.requestBridge("rewind", requestId, this.pendingRewind, {
      t: "rewind",
      requestId,
      keepIndex: msgIndex,
    });
    if (response.t !== "rewound") throw new BridgeError("Bridge returned an unexpected rewind reply", "BRIDGE_EXCEPTION");
    this.snapshot = snapshotOf(response.mini);
    const dropped = this.turns.filter((turn) => turn.userIndex >= msgIndex);
    this.turns = this.turns.filter((turn) => turn.userIndex < msgIndex);
    for (const turn of dropped) {
      const usage = this.turnUsageById.get(turn.turnId);
      if (usage !== undefined) {
        this.cumulativeUsage.inputTokens = Math.max(0, this.cumulativeUsage.inputTokens - usage.inputTokens);
        this.cumulativeUsage.outputTokens = Math.max(0, this.cumulativeUsage.outputTokens - usage.outputTokens);
        this.cumulativeUsage.cachedInputTokens = Math.max(0, this.cumulativeUsage.cachedInputTokens - usage.cachedInputTokens);
        if (!usage.hasInput && !usage.hasOutput && !usage.hasCached) {
          // leave presence flags as they were for other retained usage
        }
      }
      this.turnUsageById.delete(turn.turnId);
    }
    if (this.cumulativeUsage.hasInput || this.cumulativeUsage.hasOutput || this.cumulativeUsage.hasCached) {
      if (this.cumulativeUsage.inputTokens === 0) this.cumulativeUsage.hasInput = false;
      if (this.cumulativeUsage.outputTokens === 0) this.cumulativeUsage.hasOutput = false;
      if (this.cumulativeUsage.cachedInputTokens === 0) this.cumulativeUsage.hasCached = false;
    }
    this.updatedAt = new Date().toISOString();
    if (this.capabilities.includes("session.persistence")) {
      this.emitEvent({ type: "session.persistence", sessionId: this.id, persistence: toPersistence(this.buildRecord()) });
    }
    await this.savePersistenceAwait();
    this.emitSessionMetrics();
  }

  canStopRuntime(): boolean {
    if (!this.ready || this.closed) return false;
    return (
      this.activeTurn === undefined &&
      this.pendingPermission === undefined &&
      this.commandPending === undefined &&
      this.queue.length === 0 &&
      this.pendingConfigure.size === 0 &&
      this.pendingRewind.size === 0 &&
      this.pendingCompact.size === 0 &&
      this.pendingInterrupts.size === 0
    );
  }

  setArchived(archived: boolean): boolean {
    const previous = this.archived;
    this.archived = archived;
    this.updatedAt = new Date().toISOString();
    return previous;
  }

  // -- bridge frames ------------------------------------------------------

  private onRawFrame(raw: unknown): void {
    if (this.closed) return;
    let safe: unknown;
    try {
      safe = redactValue(raw, this.secrets);
    } catch {
      safe = raw;
    }
    const rawType = isObject(safe) && typeof safe.t === "string" ? safe.t : undefined;
    if (rawType === "hello") {
      try {
        const frame = parseBridgeFrame(safe);
        if (frame !== null && frame.t === "hello") {
          this.helloFrame = frame;
          this.helloResolver?.resolve(frame);
          this.helloResolver = undefined;
          return;
        }
      } catch (error) {
        this.failHello(error);
        return;
      }
    }
    if (rawType === "opened") {
      try {
        const frame = parseBridgeFrame(safe);
        if (frame?.t === "opened" && frame.contextWindow !== undefined) this.contextWindowMax = frame.contextWindow;
      } catch (error) {
        this.handleMalformedFrame(safe, error);
      }
      return;
    }
    let frame: BridgeFrame | null;
    try {
      frame = parseBridgeFrame(safe);
    } catch (error) {
      this.handleMalformedFrame(safe, error);
      return;
    }
    if (frame === null) return;
    this.handleFrame(frame);
  }

  private failHello(error: unknown): void {
    const failure = new BridgeError(
      `Malformed bridge hello frame: ${error instanceof Error ? error.message : String(error)}`,
      "BRIDGE_OPEN_FAILED",
    );
    this.helloResolver?.reject(failure);
    this.helloResolver = undefined;
  }

  private handleMalformedFrame(raw: unknown, error: unknown): void {
    const kind = isObject(raw) && typeof raw.t === "string" ? raw.t : "unknown";
    const requestId = isObject(raw) && typeof raw.requestId === "string" ? raw.requestId : undefined;
    const failure = new BridgeError(
      `Malformed bridge ${kind} frame: ${error instanceof Error ? error.message : String(error)}`,
      "BRIDGE_EXCEPTION",
    );
    if ((kind === "opened" || kind === "ready" || kind === "error") && !this.ready) {
      this.readyResolver?.reject(failure);
      this.readyResolver = undefined;
      return;
    }
    if (kind === "configured") {
      this.rejectPending(this.pendingConfigure, requestId, failure);
      return;
    }
    if (kind === "rewound") {
      this.rejectPending(this.pendingRewind, requestId, failure);
      return;
    }
    if (kind === "compacted") {
      this.rejectPending(this.pendingCompact, requestId, failure);
      return;
    }
    if (kind === "interrupted") {
      this.rejectInterrupts(requestId, failure);
      return;
    }
    if (this.activeTurn !== undefined) {
      const active = this.activeTurn;
      active.errorRows += 1;
      this.emitItem(errorItem(randomUUID(), failure.message));
      this.failActiveTurn(failure);
    } else {
      console.warn(`[mini-swe] ignored malformed bridge frame: ${failure.message}`);
    }
  }

  private rejectPending(map: Map<string, Pending<BridgeFrame>>, requestId: string | undefined, error: unknown): void {
    if (requestId !== undefined) {
      const pending = map.get(requestId);
      if (pending !== undefined) {
        map.delete(requestId);
        pending.reject(error);
        return;
      }
    }
    if (map.size === 1) {
      const [key, pending] = [...map.entries()][0]!;
      map.delete(key);
      pending.reject(error);
    } else if (requestId === undefined) {
      for (const [key, pending] of [...map.entries()]) {
        map.delete(key);
        pending.reject(error);
      }
    }
  }

  private rejectInterrupts(requestId: string | undefined, error: unknown): void {
    if (requestId !== undefined) {
      const pending = this.pendingInterrupts.get(requestId);
      if (pending !== undefined) {
        this.pendingInterrupts.delete(requestId);
        pending.reject(error);
        return;
      }
    }
    for (const [key, pending] of [...this.pendingInterrupts.entries()]) {
      this.pendingInterrupts.delete(key);
      pending.reject(error);
    }
  }

  private handleFrame(frame: BridgeFrame): void {
    switch (frame.t) {
      case "hello":
        return;
      case "opened":
        if (frame.contextWindow !== undefined) this.contextWindowMax = frame.contextWindow;
        return;
      case "ready":
        this.readyResolver?.resolve();
        this.readyResolver = undefined;
        return;
      case "assistant": {
        const active = this.activeTurn;
        const msgIndex = frame.msgIndex ?? active?.nextMsgIndex ?? 0;
        if (active !== undefined) active.nextMsgIndex = Math.max(active.nextMsgIndex, msgIndex + 1);
        if (frame.reasoning !== "") {
          this.emitItem({
            type: "reasoning",
            id: `reasoning:${frame.turnId}:${msgIndex}`,
            text: frame.reasoning,
          });
        }
        if (frame.text !== "") {
          this.emitItem({
            type: "assistant_message",
            id: `assistant:${frame.turnId}:${msgIndex}`,
            text: frame.text,
          });
        }
        return;
      }
      case "tool_start": {
        const cwd = frame.cwd ?? this.config.cwd;
        this.calls.set(frame.callId, { command: frame.command, cwd });
        this.emitItem(toolItem({ callId: frame.callId, command: frame.command, cwd, status: "running" }));
        return;
      }
      case "tool_end": {
        const remembered = this.calls.get(frame.callId);
        const cwd = remembered?.cwd ?? this.config.cwd;
        const command = remembered?.command ?? "";
        this.emitItem(
          toolItem({
            callId: frame.callId,
            command,
            cwd,
            status: frame.status,
            output: frame.output,
            exitCode: frame.exitCode === undefined ? null : frame.exitCode,
            ...(frame.status === "failed" ? { error: frame.error ?? "command failed" } : {}),
          }),
        );
        return;
      }
      case "permission": {
        if (!this.capabilities.includes("permission")) {
          this.bridge?.send({
            t: "approval",
            id: frame.id,
            allow: false,
            message: "This Paseo connection does not support command approvals.",
          });
          return;
        }
        if (this.pendingPermission !== undefined) {
          const old = this.pendingPermission;
          this.bridge?.send({ t: "approval", id: old.id, allow: false, message: "Superseded by another approval request." });
          this.emitEvent({ type: "session.permission_resolved", sessionId: this.id, permissionId: old.id });
        }
        const cwd = frame.cwd ?? this.config.cwd;
        this.pendingPermission = { id: frame.id, command: frame.command, cwd };
        this.emitEvent({
          type: "session.permission",
          sessionId: this.id,
          request: {
            id: frame.id,
            name: "bash",
            kind: "tool",
            title: "Run this command?",
            description: "mini-swe-agent is in confirm mode.",
            input: { command: frame.command },
            detail: { type: "shell", command: frame.command, cwd },
            actions: [
              { id: "allow", label: "Run", behavior: "allow", variant: "primary" },
              { id: "deny", label: "Skip", behavior: "deny", variant: "secondary" },
            ],
          },
        });
        return;
      }
      case "compaction": {
        this.emitItem(compactionItem(frame.id, frame.phase, frame.trigger, frame.preTokens));
        return;
      }
      case "notice":
        this.emitNotice(frame.severity, frame.title, frame.description);
        return;
      case "error": {
        if (frame.code === "BRIDGE_FRAME_TOO_LARGE" && this.activeTurn !== undefined) {
          const failure = new BridgeError(frame.message, frame.code, frame.diagnostic);
          this.emitItem(errorItem(randomUUID(), failure.message));
          this.failActiveTurn(failure);
          this.emitPersistence();
          this.emitSessionMetrics();
          return;
        }
        if (frame.requestId !== undefined) {
          const failure = new BridgeError(frame.message, frame.code ?? "BRIDGE_EXCEPTION", frame.diagnostic);
          if (!this.ready && (this.openRequestId === frame.requestId || this.readyResolver !== undefined)) {
            this.readyResolver?.reject(failure);
            this.readyResolver = undefined;
            return;
          }
          for (const map of [this.pendingConfigure, this.pendingRewind, this.pendingCompact]) {
            const pending = map.get(frame.requestId);
            if (pending !== undefined) {
              map.delete(frame.requestId);
              pending.reject(failure);
            }
          }
          const interrupt = this.pendingInterrupts.get(frame.requestId);
          if (interrupt !== undefined) {
            this.pendingInterrupts.delete(frame.requestId);
            interrupt.reject(failure);
          }
          return;
        }
        if (!this.ready && this.readyResolver !== undefined) {
          this.readyResolver.reject(new BridgeError(frame.message, frame.code ?? "BRIDGE_OPEN_FAILED", frame.diagnostic));
          this.readyResolver = undefined;
          return;
        }
        if (this.activeTurn !== undefined) {
          this.activeTurn.errorRows += 1;
          this.emitItem(errorItem(randomUUID(), frame.message));
        } else {
          this.emitItem(errorItem(randomUUID(), frame.message));
        }
        if (frame.diagnostic !== undefined) {
          console.warn(`[mini-swe] bridge diagnostic: ${frame.diagnostic.slice(0, 4000)}`);
        }
        return;
      }
      case "usage": {
        const usage = usageValue(frame.usage as unknown as Record<string, unknown>);
        const turnId = frame.turnId ?? this.activeTurn?.turnId;
        this.emitEvent({
          type: "session.usage",
          sessionId: this.id,
          ...(turnId === undefined ? {} : { turnId }),
          usage,
        });
        if (this.activeTurn !== undefined) {
          accumulateUsage(this.activeTurn.usage, usage);
          accumulateUsage(this.cumulativeUsage, usage);
        }
        if (usage.contextWindowMaxTokens !== undefined) this.contextWindowMax = usage.contextWindowMaxTokens;
        if (usage.contextWindowUsedTokens !== undefined) this.contextWindowUsed = usage.contextWindowUsedTokens;
        return;
      }
      case "state":
        this.snapshot = snapshotOf(frame.mini);
        return;
      case "turn_end":
        this.handleTurnEnd(frame);
        return;
      case "configured": {
        const pending = this.pendingConfigure.get(frame.requestId);
        if (pending !== undefined) {
          this.pendingConfigure.delete(frame.requestId);
          pending.resolve(frame);
        }
        return;
      }
      case "rewound": {
        const pending = this.pendingRewind.get(frame.requestId);
        if (pending !== undefined) {
          this.pendingRewind.delete(frame.requestId);
          pending.resolve(frame);
        }
        return;
      }
      case "compacted": {
        const pending = this.pendingCompact.get(frame.requestId);
        if (pending !== undefined) {
          this.pendingCompact.delete(frame.requestId);
          pending.resolve(frame);
        }
        return;
      }
      case "interrupted": {
        if (frame.requestId !== undefined) {
          const pending = this.pendingInterrupts.get(frame.requestId);
          if (pending !== undefined) {
            this.pendingInterrupts.delete(frame.requestId);
            pending.resolve();
          }
        } else {
          for (const [key, pending] of [...this.pendingInterrupts.entries()]) {
            this.pendingInterrupts.delete(key);
            pending.resolve();
          }
        }
        return;
      }
    }
  }

  private handleTurnEnd(frame: Extract<BridgeFrame, { t: "turn_end" }>): void {
    const active = this.activeTurn;
    if (active === undefined || active.turnId !== frame.turnId) return;
    const endedAtIso = new Date().toISOString();
    const elapsedMs = Date.now() - active.startedAtMs;
    const calls = Math.max(0, this.snapshot.nCalls - active.startCalls);
    const costDelta = Math.max(0, this.snapshot.cost - active.startCost);
    const metrics: ProviderMetric[] = turnFooterMetrics({
      model: active.model,
      elapsedMs,
      calls,
      usage: active.usage,
      costUsd: costDelta,
    });
    const exitStatus = frame.exitStatus || this.snapshot.exitStatus || "";
    if (exitStatus !== "" && this.capabilities.includes("timeline.plugin")) {
      this.emitItem(submissionItem(active.turnId, this.snapshot.submission ?? "", exitStatus));
    }
    if (frame.state === "failed" && frame.error !== undefined) {
      this.emitItem(errorItem(randomUUID(), frame.error.message));
    }
    this.emitEvent({
      type: "session.turn",
      sessionId: this.id,
      turnId: active.turnId,
      state: frame.state,
      ...(frame.error === undefined ? {} : { error: frame.error }),
      metrics,
    });
    if (this.pendingPermission !== undefined) {
      const pending = this.pendingPermission;
      this.pendingPermission = undefined;
      if (this.capabilities.includes("permission")) {
        this.emitEvent({ type: "session.permission_resolved", sessionId: this.id, permissionId: pending.id });
      }
    }
    const turnRecord: TurnRecord = {
      turnId: active.turnId,
      clientMessageId: active.clientMessageId,
      userIndex: active.userIndex,
      userText: active.userText,
      state: frame.state,
      exitStatus,
      startedAt: active.startedAtIso,
      endedAt: endedAtIso,
      metrics,
    };
    this.turns.push(turnRecord);
    this.turnUsageById.set(active.turnId, accumulateUsage(emptyUsageTotals(), {
      inputTokens: active.usage.hasInput ? active.usage.inputTokens : undefined,
      outputTokens: active.usage.hasOutput ? active.usage.outputTokens : undefined,
      cachedInputTokens: active.usage.hasCached ? active.usage.cachedInputTokens : undefined,
    }));
    this.activeTurn = undefined;
    this.updatedAt = new Date().toISOString();
    this.contextWindowUsed = active.usage.contextWindowUsedTokens ?? this.contextWindowUsed;
    this.emitPersistence();
    this.emitSessionMetrics();
    for (const steer of [...(frame.unappliedSteers ?? [])].reverse()) {
      const images = imageInputs(steer.images);
      const prepared: PreparedPrompt = {
        modelText: steer.text || (images.length > 0 ? "(image)" : ""),
        rowText: `${steer.text || (images.length > 0 ? "(image)" : "")}${images.map((image) => `\n[image: ${image.mimeType}]`).join("")}`,
        images,
      };
      this.queue.unshift({
        kind: "message",
        clientMessageId: `steer:${active.turnId}:${randomUUID()}`,
        prepared,
        silentAdmission: true,
      });
    }
    this.admitNext();
  }

  private failActiveTurn(error: BridgeError): void {
    const active = this.activeTurn;
    if (active === undefined) return;
    const endedAtIso = new Date().toISOString();
    const metrics = turnFooterMetrics({
      model: active.model,
      elapsedMs: Date.now() - active.startedAtMs,
      calls: Math.max(0, this.snapshot.nCalls - active.startCalls),
      usage: active.usage,
      costUsd: Math.max(0, this.snapshot.cost - active.startCost),
    });
    this.emitEvent({
      type: "session.turn",
      sessionId: this.id,
      turnId: active.turnId,
      state: "failed",
      error: { message: error.message, code: error.code, ...(error.diagnostic === undefined ? {} : { diagnostic: error.diagnostic }) },
      metrics,
    });
    this.turns.push({
      turnId: active.turnId,
      clientMessageId: active.clientMessageId,
      userIndex: active.userIndex,
      userText: active.userText,
      state: "failed",
      exitStatus: "",
      startedAt: active.startedAtIso,
      endedAt: endedAtIso,
      metrics,
    });
    this.activeTurn = undefined;
    this.updatedAt = endedAtIso;
  }

  private onExit(code: number | null): void {
    const failure = new BridgeError(
      `mini-swe-agent bridge exited${code === null ? "" : ` with code ${code}`}`,
      "BRIDGE_EXITED",
    );
    this.helloResolver?.reject(failure);
    this.helloResolver = undefined;
    this.readyResolver?.reject(failure);
    this.readyResolver = undefined;
    for (const map of [this.pendingConfigure, this.pendingRewind, this.pendingCompact]) {
      for (const [key, pending] of [...map.entries()]) {
        map.delete(key);
        pending.reject(failure);
      }
    }
    this.rejectInterrupts(undefined, failure);
    if (this.closing || this.closed) return;
    if (!this.ready) return; // the open() catch path cleans up and reports request.failed
    if (this.pendingPermission !== undefined) {
      const pending = this.pendingPermission;
      this.pendingPermission = undefined;
      if (this.capabilities.includes("permission")) {
        this.emitEvent({ type: "session.permission_resolved", sessionId: this.id, permissionId: pending.id });
      }
    }
    if (this.activeTurn !== undefined) {
      this.emitItem(errorItem(randomUUID(), failure.message));
      this.failActiveTurn(failure);
      this.emitPersistence();
      this.emitSessionMetrics();
    }
    const queued = this.queue.splice(0);
    for (const item of queued) {
      this.emitEvent({
        type: "session.prompt_result",
        sessionId: this.id,
        clientMessageId: item.clientMessageId,
        result: { type: "failed", error: { message: "The mini-swe-agent runtime is unavailable", code: "CONNECTION_CLOSED" } },
      });
    }
    this.closed = true;
    this.emitEvent({
      type: "session.closed",
      sessionId: this.id,
      error: { message: failure.message, code: failure.code },
    });
  }

  async close(): Promise<void> {
    if (this.closed) return;
    this.closing = true;
    this.closed = true;
    const closingError = new BridgeError("Session closed", "CONNECTION_CLOSED");
    this.helloResolver?.reject(closingError);
    this.helloResolver = undefined;
    this.readyResolver?.reject(closingError);
    this.readyResolver = undefined;
    for (const map of [this.pendingConfigure, this.pendingRewind, this.pendingCompact]) {
      for (const pending of map.values()) pending.reject(closingError);
      map.clear();
    }
    this.rejectInterrupts(undefined, closingError);
    if (this.pendingPermission !== undefined) {
      const pending = this.pendingPermission;
      this.pendingPermission = undefined;
      if (this.capabilities.includes("permission")) {
        this.emitEvent({ type: "session.permission_resolved", sessionId: this.id, permissionId: pending.id });
      }
    }
    this.queue = [];
    if (this.ready) await this.savePersistenceAwait();
    const bridge = this.bridge;
    this.bridge = undefined;
    await bridge?.close().catch(() => {});
  }
}

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function numericField(value: unknown): number {
  return typeof value === "number" && Number.isFinite(value) ? value : 0;
}

function snapshotOf(mini: MiniSnapshot): MiniSnapshotRecord {
  return {
    messages: mini.messages as Array<Record<string, unknown>>,
    cost: mini.cost,
    nCalls: mini.nCalls,
    exitStatus: mini.exitStatus ?? "",
    submission: mini.submission ?? "",
    context: mini.context ?? {},
  };
}

function imageInputs(raw: unknown): Array<{ mimeType: string; data: string }> {
  if (!Array.isArray(raw)) return [];
  const out: Array<{ mimeType: string; data: string }> = [];
  for (const item of raw) {
    if (isObject(item) && typeof item.data === "string") {
      out.push({ mimeType: typeof item.mimeType === "string" ? item.mimeType : "image/png", data: item.data });
    }
  }
  return out;
}

function toProviderError(error: unknown): { message: string; code: string; diagnostic?: string } {
  if (error instanceof BridgeError) {
    return { message: error.message, code: error.code, ...(error.diagnostic === undefined ? {} : { diagnostic: error.diagnostic }) };
  }
  return { message: error instanceof Error ? error.message : String(error), code: "INTERNAL_ERROR" };
}

export function isSupportedMiniVersion(version: string): boolean {
  const match = /^(\d+)\.(\d+)\.(\d+)/u.exec(version.trim());
  if (match === null) return false;
  const major = Number(match[1]);
  const minor = Number(match[2]);
  const patch = Number(match[3]);
  if (major < 3 || major > 3) return false;
  if (minor < 1) return false;
  if (minor === 1 && patch < 0) return false;
  return true;
}
