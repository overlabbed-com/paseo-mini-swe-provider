import { z } from "zod";

export const MiniSnapshotSchema = z
  .object({
    messages: z.array(z.record(z.string(), z.unknown())),
    cost: z.number().finite(),
    nCalls: z.number().int().nonnegative(),
    exitStatus: z.string().optional().default(""),
    submission: z.string().optional().default(""),
    context: z.record(z.string(), z.unknown()).optional().default({}),
  })
  .passthrough();

export type MiniSnapshot = z.infer<typeof MiniSnapshotSchema>;

const UsageSchema = z
  .object({
    inputTokens: z.number().finite().optional(),
    cachedInputTokens: z.number().finite().optional(),
    outputTokens: z.number().finite().optional(),
    totalCostUsd: z.number().finite().optional(),
    contextWindowMaxTokens: z.number().finite().optional(),
    contextWindowUsedTokens: z.number().finite().optional(),
  })
  .strip();

const ErrorSchema = z
  .object({
    message: z.string(),
    code: z.string().optional(),
    diagnostic: z.string().optional(),
  })
  .strip();

const MetricSchema = z
  .object({
    label: z.string(),
    value: z.string(),
    tone: z.enum(["default", "ok", "warning", "danger"]).optional(),
  })
  .strip();

export const HelloFrameSchema = z
  .object({
    t: z.literal("hello"),
    protocol: z.number(),
    bridgeVersion: z.string(),
    miniVersion: z.string(),
    python: z.string(),
    executable: z.string(),
    configuredModel: z.string().optional(),
    baseUrl: z.string().optional(),
  })
  .strip();

export const BridgeFrameSchema = z.discriminatedUnion("t", [
  HelloFrameSchema,
  z.object({ t: z.literal("opened"), cwd: z.string(), model: z.string(), contextClass: z.string(), contextWindow: z.number().optional() }).strip(),
  z.object({ t: z.literal("ready") }).strip(),
  z
    .object({
      t: z.literal("assistant"),
      turnId: z.string(),
      id: z.string().optional(),
      text: z.string().default(""),
      reasoning: z.string().default(""),
      msgIndex: z.number().int().nonnegative().optional(),
    })
    .strip(),
  z
    .object({
      t: z.literal("tool_start"),
      turnId: z.string(),
      callId: z.string(),
      command: z.string(),
      cwd: z.string().optional(),
    })
    .strip(),
  z
    .object({
      t: z.literal("tool_end"),
      turnId: z.string(),
      callId: z.string(),
      status: z.enum(["completed", "failed", "canceled"]),
      output: z.string().optional().default(""),
      exitCode: z.number().nullable().optional(),
      error: z.string().optional(),
    })
    .strip(),
  z
    .object({
      t: z.literal("permission"),
      turnId: z.string().optional(),
      id: z.string(),
      command: z.string(),
      cwd: z.string().optional(),
    })
    .strip(),
  z
    .object({
      t: z.literal("compaction"),
      turnId: z.string().optional(),
      id: z.string(),
      phase: z.enum(["loading", "completed"]),
      trigger: z.enum(["auto", "manual"]),
      preTokens: z.number().finite().optional(),
      postTokens: z.number().finite().optional(),
      replaced: z.tuple([z.number().int(), z.number().int()]).optional(),
    })
    .strip(),
  z
    .object({
      t: z.literal("notice"),
      turnId: z.string().optional(),
      severity: z.enum(["info", "warning", "error"]),
      title: z.string(),
      description: z.string().optional().default(""),
    })
    .strip(),
  z
    .object({
      t: z.literal("error"),
      turnId: z.string().optional(),
      requestId: z.string().optional(),
      code: z.string().optional(),
      message: z.string(),
      diagnostic: z.string().optional(),
    })
    .strip(),
  z
    .object({
      t: z.literal("usage"),
      turnId: z.string().optional(),
      usage: UsageSchema,
    })
    .strip(),
  z.object({ t: z.literal("state"), mini: MiniSnapshotSchema }).strip(),
  z
    .object({
      t: z.literal("turn_end"),
      turnId: z.string(),
      state: z.enum(["completed", "failed", "canceled"]),
      exitStatus: z.string().optional().default(""),
      error: ErrorSchema.optional(),
      metrics: z.array(MetricSchema).optional().default([]),
      unappliedSteers: z.array(z.object({ text: z.string(), images: z.array(z.unknown()).optional() }).passthrough()).optional(),
    })
    .strip(),
  z.object({ t: z.literal("configured"), requestId: z.string(), model: z.string(), contextWindow: z.number().optional() }).strip(),
  z.object({ t: z.literal("rewound"), requestId: z.string(), mini: MiniSnapshotSchema }).strip(),
  z
    .object({
      t: z.literal("compacted"),
      requestId: z.string(),
      mini: MiniSnapshotSchema,
      preTokens: z.number().optional(),
      postTokens: z.number().optional(),
      summary: z.string().optional(),
    })
    .strip(),
  z.object({ t: z.literal("interrupted"), requestId: z.string().optional() }).strip(),
]);

export type BridgeFrame = z.infer<typeof BridgeFrameSchema>;

/** Parse one bridge frame; unknown frame kinds return null and are ignored. */
export function parseBridgeFrame(raw: unknown): BridgeFrame | null {
  if (typeof raw !== "object" || raw === null || typeof (raw as { t?: unknown }).t !== "string") {
    throw new Error("Bridge frame is not an object with a string t");
  }
  const kind = (raw as { t: string }).t;
  const known = BridgeFrameSchema.options.some((option) => option.shape.t.value === kind);
  if (!known) return null;
  return BridgeFrameSchema.parse(raw);
}
