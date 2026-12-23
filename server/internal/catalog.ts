import type {
  ProviderCatalog,
  ProviderMode,
  ProviderModel,
  ProviderOptionControl,
  ProviderThinkingOption,
} from "@getpaseo/plugin/server/provider";

export const DEFAULT_THINKING_IDS = ["off", "low", "high", "xhigh", "max"] as const;
export const ALLOWED_THINKING_IDS = new Set<string>(DEFAULT_THINKING_IDS);

export const THINKING_EFFORT: Record<string, string> = {
  low: "low",
  high: "high",
  xhigh: "xhigh",
  max: "max",
};

const THINKING_LABELS: Record<string, [string, string]> = {
  off: ["No effort hint", "Send no reasoning_effort; the engine decides"],
  low: ["Low", "reasoning_effort=low"],
  high: ["High", "reasoning_effort=high"],
  xhigh: ["Extra high", "reasoning_effort=xhigh"],
  max: ["Max", "reasoning_effort=max"],
};

export const MODES: ProviderMode[] = [
  {
    id: "confirm",
    label: "Confirm",
    description: "Ask before running each command the agent was not whitelisted for.",
    icon: "ShieldCheck",
    colorTier: "moderate",
    permissionTier: "moderate",
    isUnattended: false,
  },
  {
    id: "yolo",
    label: "Yolo",
    description: "Run every command the agent proposes without asking.",
    icon: "Zap",
    colorTier: "dangerous",
    permissionTier: "dangerous",
    isUnattended: true,
  },
];

export const CONTROLS: ProviderOptionControl[] = [
  {
    type: "select",
    key: "costLimit",
    label: "Cost limit",
    description: "Stop the agent after this much spend (0 = unlimited).",
    icon: "CircleDollarSign",
    defaultValue: "3",
    choices: [
      { value: "0", label: "Unlimited", description: "No spend ceiling" },
      { value: "1", label: "$1" },
      { value: "3", label: "$3", description: "mini's own default" },
      { value: "10", label: "$10" },
      { value: "50", label: "$50" },
    ],
  },
  {
    type: "select",
    key: "stepLimit",
    label: "Step limit",
    description: "Stop the agent after this many model calls (0 = unlimited).",
    icon: "Footprints",
    defaultValue: "0",
    choices: [
      { value: "0", label: "Unlimited" },
      { value: "25", label: "25 steps" },
      { value: "50", label: "50 steps" },
      { value: "250", label: "250 steps", description: "SWE-bench's own cap" },
    ],
  },
  {
    type: "select",
    key: "commandTimeout",
    label: "Command timeout",
    description: "Seconds any single bash command may run before it is killed.",
    icon: "Timer",
    defaultValue: "120",
    choices: [
      { value: "30", label: "30s" },
      { value: "120", label: "2 min" },
      { value: "600", label: "10 min" },
    ],
  },
  {
    type: "select",
    key: "wallTimeLimit",
    label: "Wall-time limit",
    description: "Stop the agent after this many seconds of wall-clock time (0 = unlimited).",
    icon: "Clock",
    defaultValue: "0",
    choices: [
      { value: "0", label: "Unlimited" },
      { value: "300", label: "5 min" },
      { value: "900", label: "15 min" },
      { value: "3600", label: "1 hour" },
    ],
  },
];

export interface CatalogInput {
  env: Readonly<Record<string, string>>;
  /** Model reported by the bridge hello/selftest when the launch env has no MSWEA_MODEL_NAME. */
  configuredModel?: string;
}

export function thinkingOptionsFor(env: Readonly<Record<string, string>>): {
  options: ProviderThinkingOption[];
  defaultId: string;
} {
  const configured = env.MINI_SWE_THINKING;
  let ids: string[];
  if (configured === undefined || configured.trim() === "") {
    ids = [...DEFAULT_THINKING_IDS];
  } else {
    ids = [];
    for (const part of configured.split(",")) {
      const id = part.trim().toLowerCase();
      if (ALLOWED_THINKING_IDS.has(id) && !ids.includes(id)) ids.push(id);
    }
    if (ids.length === 0) ids = ["off"];
  }
  const defaultId = ids.includes("high") ? "high" : (ids[0] ?? "off");
  const options: ProviderThinkingOption[] = ids.map((id) => {
    const [label, description] = THINKING_LABELS[id] ?? [id, ""];
    return { id, label, description, ...(id === defaultId ? { isDefault: true } : {}) };
  });
  return { options, defaultId };
}

export function modelsOf(env: Readonly<Record<string, string>>, configuredModel?: string): ProviderModel[] {
  const rows: Array<[string, string]> = [];
  const configured = env.MINI_SWE_MODELS;
  if (configured !== undefined && configured.trim() !== "") {
    for (const entry of configured.split(",")) {
      const [rawId, ...labelParts] = entry.split("|");
      const id = rawId?.trim() ?? "";
      if (id === "" || rows.some(([existing]) => existing === id)) continue;
      const label = labelParts.join("|").trim();
      rows.push([id, label === "" ? id : label]);
    }
  }
  const current = (env.MSWEA_MODEL_NAME ?? "").trim() || (configuredModel ?? "").trim();
  if (rows.length === 0) {
    if (current !== "") rows.push([current, current]);
  } else if (current !== "" && !rows.some(([id]) => id === current)) {
    rows.unshift([current, current]);
  }
  return rows.map(([id, label], index) => ({
    id,
    label,
    ...(index === 0 ? { isDefault: true } : {}),
  }));
}

export function modelIds(env: Readonly<Record<string, string>>, configuredModel?: string): string[] {
  return modelsOf(env, configuredModel).map((model) => model.id);
}

export function catalogCacheKey(env: Readonly<Record<string, string>>): string {
  return JSON.stringify([
    env.MINI_SWE_MODELS ?? "",
    env.MSWEA_MODEL_NAME ?? "",
    env.MINI_SWE_THINKING ?? "",
  ]);
}

export function catalogDiagnostic(env: Readonly<Record<string, string>>, configuredModel?: string): string | undefined {
  if (modelsOf(env, configuredModel).length > 0) return undefined;
  return "No models configured. Set MINI_SWE_MODELS (id|Label,id|Label) in the daemon environment or configure MSWEA_MODEL_NAME for mini-swe-agent.";
}

export function buildCatalog(input: CatalogInput): ProviderCatalog {
  const models = modelsOf(input.env, input.configuredModel);
  const thinking = thinkingOptionsFor(input.env);
  const suffix = models.length === 0 ? " Use MINI_SWE_MODELS to configure models." : "";
  return {
    models: models.map((model) => ({
      ...model,
      ...(model.isDefault ? { thinkingOptions: thinking.options, defaultThinkingOptionId: thinking.defaultId } : {}),
    })),
    modes: MODES,
    thinkingOptions: thinking.options,
    ...(models[0] === undefined ? {} : { defaultModel: models[0].id }),
    defaultMode: "confirm",
    defaultThinkingOption: thinking.defaultId,
    ...(suffix === "" ? {} : {}),
  };
}
