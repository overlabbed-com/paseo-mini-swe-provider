import type {
  ProviderMetric,
  ProviderTimelineItem,
  ProviderUsage,
} from "@getpaseo/plugin/server/provider";

export const MAX_TOOL_OUTPUT = 32_000;

export function boundToolOutput(output: string): string {
  if (output.length <= MAX_TOOL_OUTPUT) return output;
  return `${output.slice(0, MAX_TOOL_OUTPUT)}\n… [output truncated: ${output.length} characters total]`;
}

export function toolItem(input: {
  callId: string;
  command: string;
  cwd: string;
  status: "running" | "completed" | "failed" | "canceled";
  output?: string;
  exitCode?: number | null;
  error?: string;
}): ProviderTimelineItem {
  const output = input.output === undefined || input.output === "" ? undefined : boundToolOutput(input.output);
  const item: ProviderTimelineItem = {
    type: "tool_call",
    id: `tool:${input.callId}`,
    callId: input.callId,
    name: "bash",
    detail: {
      type: "shell",
      command: input.command,
      cwd: input.cwd,
      ...(output === undefined ? {} : { output }),
      ...(input.exitCode === undefined ? {} : { exitCode: input.exitCode }),
    },
    ...(input.status === "failed"
      ? { status: "failed" as const, error: input.error ?? "command failed" }
      : { status: input.status, error: null as null }),
  };
  return item;
}

export function submissionItem(turnId: string, text: string, exitStatus: string): ProviderTimelineItem {
  return {
    type: "plugin",
    id: `submission:${turnId}`,
    pluginId: "mini-swe-provider",
    kind: "mini-submission",
    version: 1,
    data: { text, exitStatus },
  };
}

export function errorItem(id: string, message: string): ProviderTimelineItem {
  return { type: "error", id: `error:${id}`, message };
}

export function notificationItem(id: string, level: "info" | "warning" | "error", message: string): ProviderTimelineItem {
  return { type: "notification", id: `notification:${id}`, level, message };
}

export function compactionItem(id: string, status: "loading" | "completed", trigger?: "auto" | "manual", preTokens?: number): ProviderTimelineItem {
  return {
    type: "compaction",
    id: id.startsWith("compaction:") ? id : `compaction:${id}`,
    status,
    ...(trigger === undefined ? {} : { trigger }),
    ...(preTokens === undefined ? {} : { preTokens }),
  };
}

export interface UsageTotals {
  inputTokens: number;
  outputTokens: number;
  cachedInputTokens: number;
  hasInput: boolean;
  hasOutput: boolean;
  hasCached: boolean;
  contextWindowUsedTokens?: number;
  contextWindowMaxTokens?: number;
}

export function emptyUsageTotals(): UsageTotals {
  return {
    inputTokens: 0,
    outputTokens: 0,
    cachedInputTokens: 0,
    hasInput: false,
    hasOutput: false,
    hasCached: false,
  };
}

export function accumulateUsage(totals: UsageTotals, usage: ProviderUsage): UsageTotals {
  if (typeof usage.inputTokens === "number" && Number.isFinite(usage.inputTokens)) {
    totals.inputTokens += usage.inputTokens;
    totals.hasInput = true;
  }
  if (typeof usage.outputTokens === "number" && Number.isFinite(usage.outputTokens)) {
    totals.outputTokens += usage.outputTokens;
    totals.hasOutput = true;
  }
  if (typeof usage.cachedInputTokens === "number" && Number.isFinite(usage.cachedInputTokens)) {
    totals.cachedInputTokens += usage.cachedInputTokens;
    totals.hasCached = true;
  }
  if (typeof usage.contextWindowUsedTokens === "number") totals.contextWindowUsedTokens = usage.contextWindowUsedTokens;
  if (typeof usage.contextWindowMaxTokens === "number") totals.contextWindowMaxTokens = usage.contextWindowMaxTokens;
  return totals;
}

export function hasMeasuredTokens(totals: UsageTotals): boolean {
  return totals.hasInput || totals.hasOutput || totals.hasCached;
}

export function formatTokenCount(value: number): string {
  if (value >= 1_000_000) return `${(value / 1_000_000).toFixed(1)}M`;
  if (value >= 1_000) return `${(value / 1_000).toFixed(1)}K`;
  return String(Math.round(value));
}

export function tokensString(totals: UsageTotals): string | undefined {
  if (!hasMeasuredTokens(totals)) return undefined;
  const parts: string[] = [];
  if (totals.hasInput) parts.push(`${formatTokenCount(totals.inputTokens)} ↑`);
  if (totals.hasOutput) parts.push(`${formatTokenCount(totals.outputTokens)} ↓`);
  if (parts.length === 0 && totals.hasCached) parts.push(`${formatTokenCount(totals.cachedInputTokens)} cached`);
  return parts.length === 0 ? undefined : parts.join(" · ");
}

export function formatElapsed(milliseconds: number): string {
  return `${(Math.max(0, milliseconds) / 1000).toFixed(1)}s`;
}

export function turnFooterMetrics(input: {
  model: string;
  elapsedMs: number;
  calls: number;
  usage: UsageTotals;
  costUsd: number;
}): ProviderMetric[] {
  const metrics: ProviderMetric[] = [
    { label: "Model", value: input.model },
    { label: "Elapsed", value: formatElapsed(input.elapsedMs) },
    { label: "Calls", value: String(input.calls) },
  ];
  const tokens = tokensString(input.usage);
  if (tokens !== undefined) metrics.push({ label: "Tokens", value: tokens });
  metrics.push({ label: "Cost", value: `$${(Number.isFinite(input.costUsd) ? input.costUsd : 0).toFixed(4)}` });
  return metrics;
}

export function sessionMetrics(input: {
  turns: number;
  calls: number;
  costUsd: number;
  usage: UsageTotals;
  contextUsedTokens?: number;
  contextWindowMaxTokens?: number;
  compactions: number;
}): ProviderMetric[] {
  const metrics: ProviderMetric[] = [
    { label: "Turns", value: String(input.turns) },
    { label: "Calls", value: String(input.calls) },
    { label: "Cost", value: `$${(Number.isFinite(input.costUsd) ? input.costUsd : 0).toFixed(4)}` },
  ];
  const tokens = tokensString(input.usage);
  if (tokens !== undefined) metrics.push({ label: "Tokens", value: tokens });
  const used = input.contextUsedTokens ?? input.usage.contextWindowUsedTokens;
  const max = input.contextWindowMaxTokens ?? input.usage.contextWindowMaxTokens;
  if (typeof used === "number" && typeof max === "number") {
    metrics.push({ label: "Context", value: `${used}/${max}` });
  }
  if (input.compactions > 0) metrics.push({ label: "Compactions", value: String(input.compactions) });
  return metrics;
}

export function usageValue(usage: Record<string, unknown>): ProviderUsage {
  const out: Record<string, number> = {};
  for (const key of [
    "inputTokens",
    "cachedInputTokens",
    "outputTokens",
    "totalCostUsd",
    "contextWindowMaxTokens",
    "contextWindowUsedTokens",
  ]) {
    const value = usage[key];
    if (typeof value === "number" && Number.isFinite(value)) out[key] = value;
  }
  return out as ProviderUsage;
}
