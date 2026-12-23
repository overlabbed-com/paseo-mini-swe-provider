import { createHash, randomUUID } from "node:crypto";
import { chmod, mkdir, readFile, readdir, rename, unlink, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { basename, join, resolve } from "node:path";
import type { JsonValue } from "@getpaseo/protocol/agent-types";
import type { ProviderMetric, ProviderPersistence, ProviderSessionSummary } from "@getpaseo/plugin/server/provider";
import { z } from "zod";
import { BridgeError } from "./errors.ts";
import { MAX_TOOL_OUTPUT } from "./timeline.ts";

export const STORE_VERSION = 2 as const;

export const MiniSnapshotRecordSchema = z
  .object({
    messages: z.array(z.record(z.string(), z.unknown())),
    cost: z.number().finite().default(0),
    nCalls: z.number().int().nonnegative().default(0),
    exitStatus: z.string().default(""),
    submission: z.string().default(""),
    context: z.record(z.string(), z.unknown()).default({}),
  })
  .strip();

export type MiniSnapshotRecord = z.infer<typeof MiniSnapshotRecordSchema>;

export const TurnRecordSchema = z
  .object({
    turnId: z.string(),
    clientMessageId: z.string().optional(),
    userIndex: z.number().int().nonnegative(),
    userText: z.string(),
    state: z.enum(["completed", "failed", "canceled"]),
    exitStatus: z.string().default(""),
    startedAt: z.string(),
    endedAt: z.string(),
    metrics: z
      .array(
        z
          .object({
            label: z.string(),
            value: z.string(),
            tone: z.enum(["default", "ok", "warning", "danger"]).optional(),
          })
          .strip(),
      )
      .default([]),
  })
  .strip();

export type TurnRecord = z.infer<typeof TurnRecordSchema>;

export const StoredSessionSchema = z
  .object({
    v: z.literal(2),
    sessionId: z.string().min(1),
    cwd: z.string(),
    title: z.string().default(""),
    archived: z.boolean().default(false),
    mini: MiniSnapshotRecordSchema,
    turns: z.array(TurnRecordSchema).default([]),
    updatedAt: z.string(),
  })
  .strip();

export type StoredSession = z.infer<typeof StoredSessionSchema>;

export function storeDir(): string {
  const home = process.env.PASEO_HOME ?? join(homedir(), ".paseo");
  return join(home, "plugin-data", "mini-swe-provider", "sessions");
}

/** Path-safe filename: readable prefix, full SHA-256 suffix so distinct ids never collide. */
export function filenameFor(sessionId: string): string {
  const safe = sessionId.replace(/[^A-Za-z0-9._-]/g, "_").slice(0, 24).replace(/^\.+/u, "") || "session";
  const hash = createHash("sha256").update(sessionId, "utf8").digest("hex");
  return `${safe}-${hash}.json`;
}

export function pathFor(sessionId: string): string {
  const directory = resolve(storeDir());
  const path = resolve(directory, filenameFor(sessionId));
  if (!path.startsWith(`${directory}/`) && path !== directory) {
    throw new BridgeError("Session id maps outside the store", "INVALID_SESSION_ID");
  }
  return path;
}

const writeQueues = new Map<string, Promise<unknown>>();

async function withWriteQueue<T>(filePath: string, task: () => Promise<T>): Promise<T> {
  const previous = writeQueues.get(filePath) ?? Promise.resolve();
  const next = previous.catch(() => {}).then(task);
  writeQueues.set(filePath, next);
  try {
    return await next;
  } finally {
    if (writeQueues.get(filePath) === next) writeQueues.delete(filePath);
  }
}

async function atomicWrite(directory: string, filePath: string, content: string, mode = 0o600): Promise<void> {
  await mkdir(directory, { recursive: true, mode: 0o700 });
  await chmod(directory, 0o700);
  const temp = join(directory, `.${basename(filePath)}.${process.pid}.${randomUUID()}.tmp`);
  try {
    await writeFile(temp, content, { encoding: "utf8", mode });
    await chmod(temp, mode);
    await rename(temp, filePath);
    await chmod(filePath, mode);
  } catch (error) {
    await unlink(temp).catch(() => {});
    throw error;
  }
}

export async function saveSession(record: StoredSession): Promise<void> {
  const parsed = StoredSessionSchema.parse(record);
  const directory = storeDir();
  const filePath = pathFor(parsed.sessionId);
  await withWriteQueue(filePath, async () => {
    await atomicWrite(directory, filePath, `${JSON.stringify(parsed, null, 2)}\n`);
  });
}

export function toPersistence(record: StoredSession): ProviderPersistence {
  return { version: STORE_VERSION, data: deepClone(record) as unknown as JsonValue };
}

function deepClone<T>(value: T): T {
  return JSON.parse(JSON.stringify(value)) as T;
}

export function validatePersistence(persistence: ProviderPersistence | undefined): StoredSession | undefined {
  if (persistence === undefined) return undefined;
  if (persistence.version !== STORE_VERSION) {
    throw new BridgeError(
      `Unsupported session persistence version ${String(persistence.version)}; expected version ${STORE_VERSION}.`,
      "UNSUPPORTED_PERSISTENCE",
    );
  }
  const parsed = StoredSessionSchema.safeParse(persistence.data);
  if (!parsed.success) {
    throw new BridgeError("Malformed session persistence data; refusing to resume.", "UNSUPPORTED_PERSISTENCE");
  }
  return parsed.data;
}

export function titleFromText(text: string): string {
  const first = text.trim().split("\n")[0]?.trim() ?? "";
  return first === "" ? "mini-swe-agent session" : first.slice(0, 120);
}

export async function readStoredSession(sessionId: string): Promise<StoredSession | undefined> {
  const filePath = pathFor(sessionId);
  try {
    const raw = await readFile(filePath, "utf8");
    const parsed = StoredSessionSchema.safeParse(JSON.parse(raw) as unknown);
    return parsed.success ? parsed.data : undefined;
  } catch {
    return undefined;
  }
}

function contentToText(content: unknown): string {
  if (typeof content === "string") return content;
  if (Array.isArray(content)) {
    return content
      .map((part) => (typeof part === "object" && part !== null ? String((part as { text?: unknown }).text ?? "") : ""))
      .filter((part) => part !== "")
      .join("\n");
  }
  return "";
}

function stripMapForTitle(text: string): string {
  const marker = "\n---\n";
  const index = text.lastIndexOf(marker);
  return index >= 0 ? text.slice(index + marker.length) : text;
}

interface LegacyRecord {
  version: 1;
  cwd: string;
  title?: string;
  updatedAt?: string;
  exitStatus?: string;
  submission?: string;
  messages?: number;
  cost?: number;
  data?: {
    messages?: unknown;
    cost?: unknown;
    nCalls?: unknown;
    exitStatus?: unknown;
    submission?: unknown;
    context?: unknown;
    data?: {
      messages?: unknown;
      cost?: unknown;
      nCalls?: unknown;
      exitStatus?: unknown;
      submission?: unknown;
      context?: unknown;
    };
  };
}

/** In-memory only: early v1 store records are never rewritten on disk. */
function mapLegacyRecord(legacy: LegacyRecord, filename: string): StoredSession | undefined {
  try {
    if (legacy.version !== 1 || typeof legacy.cwd !== "string") return undefined;
    const rawData = legacy.data;
    if (typeof rawData !== "object" || rawData === null) return undefined;
    const snapshot = typeof rawData.messages === "undefined" && typeof rawData.data === "object" && rawData.data !== null ? rawData.data : rawData;
    const messages = (snapshot as { messages?: unknown }).messages;
    if (!Array.isArray(messages) || !messages.every((entry) => typeof entry === "object" && entry !== null)) return undefined;
    const updatedAt = typeof legacy.updatedAt === "string" && legacy.updatedAt !== "" ? legacy.updatedAt : new Date(0).toISOString();
    const mini: MiniSnapshotRecord = {
      messages: messages as Array<Record<string, unknown>>,
      cost: Number((snapshot as { cost?: unknown }).cost ?? legacy.cost ?? 0) || 0,
      nCalls: Number((snapshot as { nCalls?: unknown }).nCalls ?? 0) || 0,
      exitStatus: String(legacy.exitStatus ?? (snapshot as { exitStatus?: unknown }).exitStatus ?? ""),
      submission: String(legacy.submission ?? (snapshot as { submission?: unknown }).submission ?? ""),
      context: typeof (snapshot as { context?: unknown }).context === "object" && (snapshot as { context?: unknown }).context !== null
        ? ((snapshot as { context?: unknown }).context as Record<string, unknown>)
        : {},
    };
    const userIndices: number[] = [];
    messages.forEach((message, index) => {
      if (typeof message === "object" && message !== null && (message as { role?: unknown }).role === "user") userIndices.push(index);
    });
    const sessionId = filename.replace(/\.json$/u, "");
    const turns: TurnRecord[] = userIndices.map((userIndex, ordinal) => {
      const message = messages[userIndex] as Record<string, unknown>;
      const extra = typeof message.extra === "object" && message.extra !== null ? (message.extra as Record<string, unknown>) : {};
      const rawText = contentToText(message.content);
      const userText = rawText === "" ? "(image)" : stripMapForTitle(rawText);
      const nextIndex = userIndices[ordinal + 1] ?? messages.length;
      let exitStatus = "";
      for (const later of messages.slice(userIndex, nextIndex)) {
        if (typeof later === "object" && later !== null && (later as { role?: unknown }).role === "exit") {
          const ex = (later as { extra?: unknown }).extra;
          exitStatus = String((ex as { exit_status?: unknown } | undefined)?.exit_status ?? "");
        }
      }
      return {
        turnId: `v1-${ordinal + 1}`,
        userIndex,
        userText,
        state: exitStatus === "Submitted" ? "completed" : exitStatus === "" ? "canceled" : "failed",
        exitStatus,
        startedAt: updatedAt,
        endedAt: updatedAt,
        metrics: [],
      };
    });
    const firstText = turns[0]?.userText;
    return {
      v: 2,
      sessionId,
      cwd: legacy.cwd,
      title: legacy.title ?? (firstText ? titleFromText(firstText) : "mini-swe-agent session"),
      archived: false,
      mini,
      turns,
      updatedAt,
    };
  } catch {
    return undefined;
  }
}

function parseStoredFile(raw: string, filename: string): { record: StoredSession; legacy: boolean } | undefined {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return undefined;
  }
  if (typeof parsed !== "object" || parsed === null) return undefined;
  const record = parsed as Record<string, unknown>;
  if (record.v === 2) {
    const v2 = StoredSessionSchema.safeParse(record);
    return v2.success ? { record: v2.data, legacy: false } : undefined;
  }
  if (record.version === 1) {
    const mapped = mapLegacyRecord(record as unknown as LegacyRecord, filename);
    return mapped === undefined ? undefined : { record: mapped, legacy: true };
  }
  return undefined;
}

async function findLegacyRecord(sessionId: string): Promise<StoredSession | undefined> {
  let names: string[];
  try {
    names = await readdir(storeDir());
  } catch {
    return undefined;
  }
  for (const name of names) {
    if (!name.endsWith(".json") || name.startsWith(".")) continue;
    let raw: string;
    try {
      raw = await readFile(join(storeDir(), name), "utf8");
    } catch {
      continue;
    }
    const parsed = parseStoredFile(raw, name);
    if (parsed?.legacy && parsed.record.sessionId === sessionId) return parsed.record;
  }
  return undefined;
}

export async function listSessions(
  query: string | undefined,
  cwd: string | undefined,
  limit = 50,
): Promise<ProviderSessionSummary[]> {
  const directory = storeDir();
  let names: string[];
  try {
    names = await readdir(directory);
  } catch {
    return [];
  }
  const needle = (query ?? "").trim().toLowerCase();
  const maximum = Number.isFinite(limit) ? Math.max(0, Math.floor(limit)) : 50;
  const bySession = new Map<string, { record: StoredSession; legacy: boolean }>();
  for (const name of names) {
    if (!name.endsWith(".json") || name.startsWith(".")) continue;
    let raw: string;
    try {
      raw = await readFile(join(directory, name), "utf8");
    } catch {
      continue;
    }
    const parsed = parseStoredFile(raw, name);
    if (parsed === undefined) continue;
    const existing = bySession.get(parsed.record.sessionId);
    if (existing === undefined || (existing.legacy && !parsed.legacy)) {
      bySession.set(parsed.record.sessionId, parsed);
    }
  }
  const rows: Array<{ summary: ProviderSessionSummary; record: StoredSession }> = [];
  for (const { record } of bySession.values()) {
    if (record.archived) continue;
    if (cwd !== undefined && cwd !== "" && record.cwd !== cwd) continue;
    if (needle !== "" && !record.title.toLowerCase().includes(needle)) continue;
    const cost = Number.isFinite(record.mini.cost) ? record.mini.cost : 0;
    rows.push({
      record,
      summary: {
        persistence: toPersistence(record),
        cwd: record.cwd,
        title: record.title,
        description: `${record.mini.messages.length} messages · $${cost.toFixed(4)} · ${record.mini.exitStatus || "in progress"}`,
        updatedAt: record.updatedAt,
      },
    });
  }
  rows.sort((left, right) => (right.record.updatedAt ?? "").localeCompare(left.record.updatedAt ?? ""));
  return rows.slice(0, maximum).map((row) => row.summary);
}

export async function archiveSession(persistence: ProviderPersistence, archived: boolean): Promise<ProviderSessionSummary> {
  const record = validatePersistence(persistence);
  if (record === undefined) throw new BridgeError("Archive requires v2 persistence", "UNSUPPORTED_PERSISTENCE");
  const directory = storeDir();
  const filePath = pathFor(record.sessionId);
  const next = await withWriteQueue(filePath, async () => {
    const existing = (await readStoredSession(record.sessionId)) ?? (await findLegacyRecord(record.sessionId));
    const candidate = StoredSessionSchema.parse({
      ...(existing ?? record),
      archived,
      updatedAt: new Date().toISOString(),
    });
    await atomicWrite(directory, filePath, `${JSON.stringify(candidate, null, 2)}\n`);
    return candidate;
  });
  const cost = Number.isFinite(next.mini.cost) ? next.mini.cost : 0;
  return {
    persistence: toPersistence(next),
    cwd: next.cwd,
    title: next.title,
    description: `${next.mini.messages.length} messages · $${cost.toFixed(4)} · ${next.mini.exitStatus || "in progress"}`,
    updatedAt: next.updatedAt,
  };
}

export { MAX_TOOL_OUTPUT };
