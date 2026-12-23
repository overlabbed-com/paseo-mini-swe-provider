import type { JsonValue } from "@getpaseo/protocol/agent-types";
import { isDeepStrictEqual } from "node:util";
import { BridgeError } from "./errors.ts";

export type ProviderOptionValues = {
  python: string;
  apiBase: string | null;
  modelKwargs: Record<string, unknown>;
  modelClass: "litellm" | "litellm_textbased" | "deterministic";
  costTracking: "default" | "ignore_errors";
  whitelist: string[];
  repoMap: "auto" | "off";
  contextClass: "compact" | "truncate" | "full";
  contextWindow: number | null;
  compactThreshold: number;
  keepRatio: number;
  costLimit: number;
  stepLimit: number;
  wallTimeLimit: number;
  commandTimeout: number;
  trajectoryPath: string | null;
};

export const PROVIDER_OPTION_KEYS = [
  "python",
  "apiBase",
  "modelKwargs",
  "modelClass",
  "costTracking",
  "whitelist",
  "repoMap",
  "contextClass",
  "contextWindow",
  "compactThreshold",
  "keepRatio",
  "costLimit",
  "stepLimit",
  "wallTimeLimit",
  "commandTimeout",
  "trajectoryPath",
] as const;

export type ProviderOptionKey = (typeof PROVIDER_OPTION_KEYS)[number];

export const LIVE_OPTION_KEYS = [
  "whitelist",
  "costLimit",
  "stepLimit",
  "wallTimeLimit",
  "commandTimeout",
  "trajectoryPath",
] as const;

export type LiveOptionKey = (typeof LIVE_OPTION_KEYS)[number];

export const OPEN_ONLY_OPTION_KEYS = [
  "python",
  "apiBase",
  "modelKwargs",
  "modelClass",
  "costTracking",
  "repoMap",
  "contextClass",
  "contextWindow",
  "compactThreshold",
  "keepRatio",
] as const;

export const CONTROL_KEYS = ["costLimit", "stepLimit", "commandTimeout", "wallTimeLimit"] as const;

const CONTROL_KEY_SET = new Set<string>(CONTROL_KEYS);
const LIVE_KEY_SET = new Set<string>(LIVE_OPTION_KEYS);
const OPEN_ONLY_KEY_SET = new Set<string>(OPEN_ONLY_OPTION_KEYS);
const KNOWN_KEY_SET = new Set<string>(PROVIDER_OPTION_KEYS);

export function defaultOptionValues(launchCommand = "python3"): ProviderOptionValues {
  return {
    python: launchCommand,
    apiBase: null,
    modelKwargs: {},
    modelClass: "litellm",
    costTracking: "ignore_errors",
    whitelist: [],
    repoMap: "auto",
    contextClass: "compact",
    contextWindow: null,
    compactThreshold: 0.9,
    keepRatio: 0.5,
    costLimit: 3,
    stepLimit: 0,
    wallTimeLimit: 0,
    commandTimeout: 120,
    trajectoryPath: null,
  };
}

/** Secret-shaped keys are refused before any value is echoed. */
export function isSecretKey(key: string): boolean {
  return isSecretName(key);
}

/** Shared credential-shaped name detector for option keys and environment names. */
function isSecretName(name: string): boolean {
  const lower = name.toLowerCase();
  const normalized = lower.replace(/[^a-z0-9]/g, "");
  if (
    normalized.includes("apikey") ||
    normalized.includes("secret") ||
    normalized.includes("password") ||
    normalized.includes("passwd") ||
    normalized.includes("passphrase") ||
    normalized.includes("credential") ||
    normalized.includes("privatekey") ||
    normalized.includes("accesskey") ||
    normalized.includes("authorization") ||
    normalized.includes("bearer")
  ) {
    return true;
  }
  if (normalized.endsWith("token")) return true;
  return /(^|_)(?:pat|pass|key)$/i.test(lower) || /_pwd$/i.test(lower);
}

function normalizedQueryName(name: string): string {
  return name
    .replace(/([a-z0-9])([A-Z])/g, "$1_$2")
    .replace(/([A-Z]+)([A-Z][a-z])/g, "$1_$2")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "_");
}

/** Routing/header overrides that would bypass the gateway guard or smuggle credentials. */
function isRoutingOverrideKey(key: string): boolean {
  const normalized = key.toLowerCase().replace(/[^a-z0-9]/g, "");
  return new Set([
    "apibase",
    "baseurl",
    "apiurl",
    "customllmprovider",
    "extraheaders",
    "headers",
  ]).has(normalized);
}

function optionError(name: string, message: string): BridgeError {
  return new BridgeError(`Invalid option ${name}: ${message}`, "INVALID_OPTION");
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function numeric(name: string, value: unknown): number {
  if (typeof value === "boolean") throw optionError(name, "must be a number");
  let number: number;
  if (typeof value === "number") number = value;
  else if (typeof value === "string" && value.trim() !== "" && Number.isFinite(Number(value))) number = Number(value);
  else throw optionError(name, "must be a number");
  if (!Number.isFinite(number)) throw optionError(name, "must be a finite number");
  return number;
}

function checkNoSecretKeys(value: unknown, path: string): void {
  if (Array.isArray(value)) {
    value.forEach((entry, index) => checkNoSecretKeys(entry, `${path}[${index}]`));
    return;
  }
  if (!isPlainObject(value)) return;
  for (const [key, entry] of Object.entries(value)) {
    if (isSecretKey(key) || isRoutingOverrideKey(key)) {
      throw new BridgeError(`Invalid option ${path}.${key}: credentials and routing/header overrides are not accepted in options`, "INVALID_OPTION");
    }
    checkNoSecretKeys(entry, `${path}.${key}`);
  }
}

function compileWhitelist(name: string, value: unknown): string[] {
  if (!Array.isArray(value) || !value.every((entry) => typeof entry === "string")) {
    throw optionError(name, "must be an array of regular-expression strings");
  }
  for (const pattern of value) {
    if (pattern.trim() === "") {
      throw new BridgeError(`Invalid whitelist pattern ${JSON.stringify(pattern)}: pattern must not be empty`, "INVALID_WHITELIST");
    }
    try {
      new RegExp(pattern);
    } catch (error) {
      throw new BridgeError(
        `Invalid whitelist pattern ${JSON.stringify(pattern)}: ${error instanceof Error ? error.message : String(error)}`,
        "INVALID_WHITELIST",
      );
    }
  }
  return [...(value as string[])];
}

function validateOne(key: string, raw: unknown): unknown {
  if (key === "python") {
    if (typeof raw !== "string" || raw.trim() === "") throw optionError(key, "must be a non-empty string");
    return raw;
  }
  if (key === "apiBase") {
    if (raw === null || raw === undefined || raw === "") return null;
    if (typeof raw !== "string") throw optionError(key, "must be an http(s) URL string");
    let parsed: URL;
    try {
      parsed = new URL(raw);
    } catch {
      throw optionError(key, "must be an http(s) URL");
    }
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") throw optionError(key, "must be an http(s) URL");
    if (parsed.username !== "" || parsed.password !== "") {
      throw optionError(key, "must not include credentials in the URL");
    }
    for (const [name] of parsed.searchParams) {
      if (isSecretKey(name) || /(^|_)(?:sig|signature|auth)$/u.test(normalizedQueryName(name))) {
        throw optionError(key, "must not include credentials in the query string");
      }
    }
    return raw;
  }
  if (key === "modelKwargs") {
    if (!isPlainObject(raw)) throw optionError(key, "must be an object");
    checkNoSecretKeys(raw, "modelKwargs");
    return structuredClone(raw);
  }
  if (key === "modelClass") {
    if (raw !== "litellm" && raw !== "litellm_textbased" && raw !== "deterministic") {
      throw optionError(key, "must be litellm, litellm_textbased or deterministic");
    }
    return raw;
  }
  if (key === "costTracking") {
    if (raw !== "default" && raw !== "ignore_errors") throw optionError(key, "must be default or ignore_errors");
    return raw;
  }
  if (key === "whitelist") return compileWhitelist(key, raw);
  if (key === "repoMap") {
    if (raw === "on") return "auto";
    if (raw !== "auto" && raw !== "off") throw optionError(key, "must be auto or off");
    return raw;
  }
  if (key === "contextClass") {
    if (raw !== "compact" && raw !== "truncate" && raw !== "full") {
      throw optionError(key, "must be compact, truncate or full");
    }
    return raw;
  }
  if (key === "contextWindow") {
    if (raw === null || raw === undefined || raw === "") return null;
    const number = numeric(key, raw);
    if (!Number.isInteger(number) || number <= 0) throw optionError(key, "must be a positive integer");
    return number;
  }
  if (key === "compactThreshold") {
    const number = numeric(key, raw);
    if (!(number > 0 && number < 1)) throw optionError(key, "must be > 0 and < 1");
    return number;
  }
  if (key === "keepRatio") {
    const number = numeric(key, raw);
    if (!(number > 0 && number <= 1)) throw optionError(key, "must be > 0 and <= 1");
    return number;
  }
  if (key === "costLimit") {
    const number = numeric(key, raw);
    if (number < 0) throw optionError(key, "must be >= 0");
    return number;
  }
  if (key === "stepLimit") {
    const number = numeric(key, raw);
    if (!Number.isInteger(number) || number < 0) throw optionError(key, "must be an integer >= 0");
    return number;
  }
  if (key === "wallTimeLimit") {
    const number = numeric(key, raw);
    if (!Number.isInteger(number) || number < 0) throw optionError(key, "must be an integer >= 0");
    return number;
  }
  if (key === "commandTimeout") {
    const number = numeric(key, raw);
    if (!Number.isInteger(number) || number < 1) throw optionError(key, "must be an integer >= 1");
    return number;
  }
  if (key === "trajectoryPath") {
    if (raw === null || raw === undefined || raw === "") return null;
    if (typeof raw !== "string") throw optionError(key, "must be a string path or null");
    return raw;
  }
  throw optionError(key, "unknown option");
}

/** Internal canonical values (numbers for numeric keys). */
export function validateProviderOptions(raw: unknown, launchCommand = "python3"): ProviderOptionValues {
  const values = defaultOptionValues(launchCommand);
  if (raw === undefined || raw === null) return values;
  if (!isPlainObject(raw)) throw new BridgeError("Provider options must be an object", "INVALID_OPTION");
  const record = values as unknown as Record<string, unknown>;
  for (const [key, value] of Object.entries(raw)) {
    if (isSecretKey(key)) {
      throw new BridgeError(`Invalid option ${key}: credentials are not accepted in options`, "INVALID_OPTION");
    }
    if (!KNOWN_KEY_SET.has(key)) throw optionError(key, "unknown option");
    record[key] = validateOne(key, value);
  }
  return values;
}

/** Provider-facing committed values: control keys are strings; unset optional values are null. */
export function committedProviderOptions(values: ProviderOptionValues): Record<string, JsonValue> {
  const out: Record<string, JsonValue> = {};
  const record = values as unknown as Record<string, unknown>;
  for (const key of PROVIDER_OPTION_KEYS) {
    const value = record[key];
    if (CONTROL_KEY_SET.has(key) && typeof value === "number") out[key] = String(value);
    else out[key] = value as JsonValue;
  }
  return out;
}

export interface ConfigureResult {
  values: ProviderOptionValues;
  committed: Record<string, JsonValue>;
  changes: Record<string, unknown>;
  model?: string;
  mode?: string;
  thinkingOption?: string | null;
  changed: boolean;
}

export function applyProviderOptionChanges(
  current: ProviderOptionValues,
  rawChanges: unknown,
  launchCommand = "python3",
): { values: ProviderOptionValues; changed: Record<string, unknown> } {
  const next = structuredClone(current);
  const nextRecord = next as unknown as Record<string, unknown>;
  const changed: Record<string, unknown> = {};
  if (rawChanges === undefined || rawChanges === null) return { values: next, changed };
  if (!isPlainObject(rawChanges)) throw new BridgeError("providerOptions must be an object", "INVALID_OPTION");
  for (const [key, rawValue] of Object.entries(rawChanges)) {
    if (isSecretKey(key)) {
      throw new BridgeError(`Invalid option ${key}: credentials are not accepted in options`, "INVALID_OPTION");
    }
    if (!KNOWN_KEY_SET.has(key)) throw optionError(key, "unknown option");
    const isLive = LIVE_KEY_SET.has(key);
    if (!isLive && !OPEN_ONLY_KEY_SET.has(key)) throw optionError(key, "unknown option");
    const value = rawValue === null ? defaultOptionValues(launchCommand)[key as ProviderOptionKey] : rawValue;
    const validated = validateOne(key, value);
    if (!isLive) {
      if (!isDeepStrictEqual(validated, current[key as ProviderOptionKey])) {
        throw new BridgeError(
          `Option ${key} can only be changed when opening a session`,
          "OPTION_NOT_LIVE",
        );
      }
      continue;
    }
    if (!isDeepStrictEqual(validated, current[key as ProviderOptionKey])) changed[key] = validated;
    nextRecord[key] = validated;
  }
  return { values: next, changed };
}

export function liveChangesForBridge(values: ProviderOptionValues, changed: Record<string, unknown>): Record<string, unknown> {
  return { ...changed, ...(changed.whitelist === undefined ? {} : { whitelist: values.whitelist }) };
}

// -- credential redaction ---------------------------------------------------

export function collectSecretValues(env: Readonly<Record<string, string>> | undefined): string[] {
  const secrets: string[] = [];
  if (env === undefined) return secrets;
  for (const [key, value] of Object.entries(env)) {
    if (typeof value === "string" && value.length >= 4 && isSecretName(key) && !secrets.includes(value)) {
      secrets.push(value);
    }
  }
  return secrets.sort((left, right) => right.length - left.length);
}

export function redactText(text: string, secrets: readonly string[]): string {
  let out = text;
  for (const secret of [...new Set(secrets)].filter((item) => item !== "").sort((left, right) => right.length - left.length)) {
    if (secret !== "" && out.includes(secret)) out = out.split(secret).join("[redacted]");
  }
  return out;
}

export function redactValue(value: unknown, secrets: readonly string[]): unknown {
  if (secrets.length === 0) return value;
  if (typeof value === "string") return redactText(value, secrets);
  if (Array.isArray(value)) return value.map((entry) => redactValue(entry, secrets));
  if (isPlainObject(value)) {
    const out: Record<string, unknown> = {};
    for (const [key, entry] of Object.entries(value)) out[key] = redactValue(entry, secrets);
    return out;
  }
  return value;
}
