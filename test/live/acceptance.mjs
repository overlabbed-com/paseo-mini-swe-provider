#!/usr/bin/env node
// Opt-in live acceptance harness against the installed Paseo daemon and gateway model.
import { execFileSync } from "node:child_process";
import { mkdtempSync, writeFileSync, mkdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import process from "node:process";
import { fileURLToPath } from "node:url";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..", "..");
const args = process.argv.slice(2);
const dryRun = args.includes("--dry-run");
const optIn = process.env.PASEO_LIVE_ACCEPTANCE === "1";
const reportPath = args.includes("--report")
  ? resolve(args[args.indexOf("--report") + 1])
  : join(root, "openspec", "changes", "build-paseo-mini-swe-provider", "artifacts", "live-acceptance.json");

const AUTOMATED_SCENARIOS = [
  "probe-paseo",
  "probe-mini",
  "open-turn-tool-submission",
  "list-search",
  "archive",
  "image",
];
const MANUAL_SCENARIOS = [
  "permission-allow-deny",
  "steer",
  "interrupt",
  "configure",
  "persistence-replay",
  "rewind",
  "compaction-metrics",
];
const SCENARIO_NAMES = new Set(AUTOMATED_SCENARIOS);
const SCENARIO_STATUSES = ["passed", "failed"];
const OVERALL_STATUSES = ["passed", "failed"];
const ACCEPTANCE_TOKEN = "ACCEPTANCE_TOKEN_5112";

function validateSchema(value, schema, path = "$") {
  const errors = [];
  const actual = Array.isArray(value) ? "array" : value === null ? "null" : typeof value;
  if (schema.type !== undefined && actual !== schema.type) {
    errors.push(`${path}: expected ${schema.type}, got ${actual}`);
    return errors;
  }
  if (schema.enum !== undefined && !schema.enum.includes(value)) {
    errors.push(`${path}: ${JSON.stringify(value)} is not one of ${JSON.stringify(schema.enum)}`);
  }
  if (actual === "string") {
    if (schema.minLength !== undefined && value.length < schema.minLength) errors.push(`${path}: shorter than ${schema.minLength}`);
    if (schema.pattern !== undefined && !new RegExp(schema.pattern).test(value)) errors.push(`${path}: does not match ${schema.pattern}`);
  }
  if (Array.isArray(value)) {
    if (schema.minItems !== undefined && value.length < schema.minItems) errors.push(`${path}: fewer than ${schema.minItems} items`);
    if (schema.uniqueItems === true) {
      const seen = new Set();
      for (const item of value) {
        const key = JSON.stringify(item);
        if (seen.has(key)) errors.push(`${path}: duplicate item ${key}`);
        seen.add(key);
      }
    }
    if (schema.items !== undefined) value.forEach((item, index) => errors.push(...validateSchema(item, schema.items, `${path}[${index}]`)));
  }
  if (actual === "object") {
    for (const key of schema.required ?? []) {
      if (!(key in value)) errors.push(`${path}: missing required property ${key}`);
    }
    for (const [key, child] of Object.entries(schema.properties ?? {})) {
      if (key in value) errors.push(...validateSchema(value[key], child, `${path}.${key}`));
    }
    if (schema.additionalProperties === false) {
      for (const key of Object.keys(value)) {
        if (!(schema.properties && key in schema.properties)) errors.push(`${path}: unexpected property ${key}`);
      }
    }
  }
  return errors;
}

const SCENARIO_RESULT_SCHEMA = {
  type: "object",
  required: ["name", "status", "evidence"],
  additionalProperties: false,
  properties: {
    name: { type: "string", enum: AUTOMATED_SCENARIOS },
    status: { type: "string", enum: SCENARIO_STATUSES },
    evidence: { type: "string" },
  },
};

const REPORT_SCHEMA = {
  type: "object",
  required: ["paseoVersion", "miniVersion", "model", "startedAt", "endedAt", "status", "scenarios", "manualPending"],
  additionalProperties: false,
  properties: {
    paseoVersion: { type: "string" },
    miniVersion: { type: "string" },
    model: { type: "string" },
    startedAt: { type: "string" },
    endedAt: { type: "string" },
    status: { type: "string", enum: OVERALL_STATUSES },
    scenarios: { type: "array", minItems: AUTOMATED_SCENARIOS.length, items: SCENARIO_RESULT_SCHEMA },
    manualPending: { type: "array", minItems: MANUAL_SCENARIOS.length, uniqueItems: true, items: { type: "string", enum: MANUAL_SCENARIOS } },
  },
};

const PLAN_SCHEMA = {
  type: "object",
  required: ["dryRun", "schemaValid", "reportSchemaValid", "scenarioNamesUnique", "requiredEnv", "scenarios", "manualScenarios", "reportSchema"],
  properties: {
    dryRun: { type: "boolean", enum: [true] },
    schemaValid: { type: "boolean" },
    reportSchemaValid: { type: "boolean" },
    scenarioNamesUnique: { type: "boolean" },
    requiredEnv: { type: "array", minItems: 1, items: { type: "string" } },
    scenarios: { type: "array", minItems: AUTOMATED_SCENARIOS.length, uniqueItems: true, items: { type: "string", enum: AUTOMATED_SCENARIOS } },
    manualScenarios: { type: "array", minItems: MANUAL_SCENARIOS.length, uniqueItems: true, items: { type: "string", enum: MANUAL_SCENARIOS } },
    reportSchema: { type: "object" },
  },
};

function dryRunPlan() {
  const timestamp = new Date().toISOString();
  const sampleReport = {
    paseoVersion: "unknown",
    miniVersion: "unknown",
    model: "",
    startedAt: timestamp,
    endedAt: timestamp,
    status: "failed",
    scenarios: AUTOMATED_SCENARIOS.map((name) => ({ name, status: "failed", evidence: "dry-run sample" })),
    manualPending: MANUAL_SCENARIOS,
  };
  const reportErrors = validateSchema(sampleReport, REPORT_SCHEMA);
  const plan = {
    dryRun: true,
    schemaValid: true,
    reportSchemaValid: reportErrors.length === 0,
    scenarioNamesUnique: SCENARIO_NAMES.size === AUTOMATED_SCENARIOS.length && new Set(MANUAL_SCENARIOS).size === MANUAL_SCENARIOS.length,
    requiredEnv: ["PASEO_LIVE_ACCEPTANCE=1"],
    scenarios: AUTOMATED_SCENARIOS,
    manualScenarios: MANUAL_SCENARIOS,
    reportSchema: REPORT_SCHEMA,
    schemaErrors: reportErrors,
  };
  const planErrors = validateSchema(plan, PLAN_SCHEMA);
  if (!plan.scenarioNamesUnique) planErrors.push("scenario names are not unique");
  planErrors.push(...reportErrors.map((error) => `reportSchema: ${error}`));
  plan.schemaValid = planErrors.length === 0;
  plan.schemaErrors = planErrors;
  return plan;
}

if (dryRun) {
  const plan = dryRunPlan();
  process.stdout.write(`${JSON.stringify(plan, null, 2)}\n`);
  process.exit(plan.schemaValid ? 0 : 1);
}

if (!optIn) {
  process.stderr.write("Live acceptance is opt-in: set PASEO_LIVE_ACCEPTANCE=1 (and configure the installed daemon and gateway model).\n");
  process.exit(2);
}

function run(command, argv, options = {}) {
  try {
    const stdout = execFileSync(command, argv, { encoding: "utf8", cwd: root, timeout: options.timeout ?? 60_000, env: { ...process.env, ...(options.env ?? {}) }, stdio: ["ignore", "pipe", "pipe"] });
    return { ok: true, code: 0, stdout, stderr: "" };
  } catch (error) {
    return { ok: false, code: typeof error.status === "number" ? error.status : 1, stdout: String(error.stdout ?? ""), stderr: String(error.stderr ?? error.message) };
  }
}

function parseJson(stdout) {
  try {
    return JSON.parse(stdout);
  } catch {
    return undefined;
  }
}

function extractAgentId(parsed) {
  if (typeof parsed === "string" && parsed.trim() !== "") return parsed.trim();
  if (parsed && typeof parsed === "object") {
    for (const candidate of [parsed.id, parsed.agentId, parsed.agent?.id]) {
      if (typeof candidate === "string" && candidate.trim() !== "") return candidate.trim();
    }
  }
  return undefined;
}

function listingEntries(parsed) {
  if (Array.isArray(parsed)) return parsed;
  if (parsed && typeof parsed === "object") {
    for (const key of ["data", "agents", "items", "sessions"]) {
      if (Array.isArray(parsed[key])) return parsed[key];
    }
  }
  return undefined;
}

function listingEntryId(entry) {
  if (!entry || typeof entry !== "object") return undefined;
  for (const candidate of [entry.id, entry.agentId, entry.agent?.id]) {
    if (typeof candidate === "string") return candidate;
  }
  return undefined;
}

function inspectRunEvidence(text) {
  // A prompt echo alone must not satisfy this: require the token plus a tool event and a submission marker.
  const missing = [];
  if (!text.includes(ACCEPTANCE_TOKEN)) missing.push("acceptance token in logs");
  const toolEvidence =
    /"(?:type|kind|event)"\s*:\s*"(?:tool[^"]*|bash|command)"/i.test(text) ||
    /\b(?:tool_call|tool_start|tool_result|tool-card|mini-tool)\b/i.test(text) ||
    /"tool"\s*:/.test(text);
  if (!toolEvidence) missing.push("tool call/result evidence in logs");
  const submissionEvidence =
    /mini-submission/i.test(text) ||
    /"(?:type|kind|event)"\s*:\s*"submission"/i.test(text) ||
    /"(?:kind|name)"\s*:\s*"mini-submission"/i.test(text);
  if (!submissionEvidence) missing.push("submission evidence in logs");
  return missing;
}

const startedAt = new Date().toISOString();
const scenarioMap = new Map();
function recordScenario(name, status, evidence) {
  if (!SCENARIO_NAMES.has(name)) throw new Error(`unknown scenario ${name}`);
  if (!SCENARIO_STATUSES.includes(status)) throw new Error(`unknown scenario status ${status}`);
  if (scenarioMap.has(name)) throw new Error(`duplicate scenario ${name}`);
  scenarioMap.set(name, { name, status, evidence: String(evidence ?? "").slice(-2000) });
}
let paseoVersion = "unknown";
let miniVersion = "unknown";
const model = args.includes("--model") ? args[args.indexOf("--model") + 1] : (process.env.MSWEA_MODEL_NAME || process.env.MINI_SWE_MODELS?.split(",")[0]?.split("|")[0] || "");

const version = run("paseo", ["--version"]);
const plugins = run("paseo", ["--json", "plugin", "ls", "mini-swe-provider"]);
const probePaseoOk = version.ok && /\d+\.\d+/.test(version.stdout) && plugins.ok && /mini-swe-provider/.test(plugins.stdout);
if (version.ok) paseoVersion = version.stdout.trim();
recordScenario(
  "probe-paseo",
  probePaseoOk ? "passed" : "failed",
  `${version.stdout || version.stderr}\n${plugins.stdout || plugins.stderr}`,
);

const diagnostic = run("paseo", ["--json", "provider", "diagnostic", "mini-swe"]);
recordScenario("probe-mini", diagnostic.ok && /3\.1\.0/.test(diagnostic.stdout) ? "passed" : "failed", diagnostic.stdout || diagnostic.stderr);

const selftest = run(process.env.MINI_SWE_PYTHON || "python3", [join(root, "server", "bridge", "mini_bridge.py"), "--selftest"], { env: { MINI_SWE_BRIDGE: "" } });
const selfJson = parseJson(selftest.stdout);
if (selfJson?.ok) miniVersion = selfJson.version;
if (!model && selfJson?.configuredModel) model = selfJson.configuredModel;

const cwd = mkdtempSync(join(tmpdir(), "mini-live-acceptance-"));
const png = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAusB9Y9Zl1sAAAAASUVORK5CYII=", "base64");
const imagePath = join(cwd, "pixel.png");
writeFileSync(imagePath, png);

if (diagnostic.ok && model) {
  const prompt = "Run `echo ACCEPTANCE_TOKEN_5112` with the bash tool, then finish with echo COMPLETE_TASK_AND_SUBMIT_FINAL_OUTPUT and a one-line submission containing ACCEPTANCE_TOKEN_5112.";
  const runResult = run(
    "paseo",
    ["--json", "run", "--provider", "mini-swe", "--model", model, "--mode", "yolo", "--cwd", cwd, "--wait-timeout", "180s", prompt],
    { timeout: 200_000 },
  );
  const parsedRun = parseJson(runResult.stdout);
  const id = extractAgentId(parsedRun);
  let logs = { ok: false, stdout: "", stderr: "no agent id returned by paseo run" };
  if (runResult.ok && id) {
    logs = run("paseo", ["--json", "logs", id]);
  }
  const evidenceMissing = runResult.ok && id ? (logs.ok ? inspectRunEvidence(logs.stdout) : ["readable logs"]) : ["agent id from paseo run"];
  const openTurnOk = runResult.ok && Boolean(id) && logs.ok && evidenceMissing.length === 0;
  const openTurnEvidence = openTurnOk
    ? logs.stdout
    : `${runResult.stdout || runResult.stderr}\n${logs.stdout || logs.stderr}\nmissing: ${evidenceMissing.join(", ")}`;
  recordScenario("open-turn-tool-submission", openTurnOk ? "passed" : "failed", openTurnEvidence);

  if (id) {
    const listing = run("paseo", ["--json", "ls", "--global"]);
    const entries = listingEntries(parseJson(listing.stdout));
    const matches = entries === undefined ? 0 : entries.filter((entry) => listingEntryId(entry) === id).length;
    const listOk = listing.ok && entries !== undefined && matches === 1;
    recordScenario(
      "list-search",
      listOk ? "passed" : "failed",
      `${listing.stdout || listing.stderr}\nentries matching ${id}: ${matches} (expected exactly 1)`,
    );

    const archive = run("paseo", ["--json", "archive", id]);
    const afterArchive = run("paseo", ["--json", "ls", "--global"]);
    const afterEntries = listingEntries(parseJson(afterArchive.stdout));
    const remaining = afterEntries === undefined ? -1 : afterEntries.filter((entry) => listingEntryId(entry) === id).length;
    const archiveOk = archive.ok && afterArchive.ok && afterEntries !== undefined && remaining === 0;
    recordScenario(
      "archive",
      archiveOk ? "passed" : "failed",
      `${archive.stdout || archive.stderr}\n${afterArchive.stdout || afterArchive.stderr}\nentries after archive: ${remaining} (expected 0)`,
    );
  } else {
    recordScenario("list-search", "failed", "no agent id returned by paseo run");
    recordScenario("archive", "failed", "no agent id returned by paseo run");
  }

  const imageRun = run(
    "paseo",
    ["--json", "run", "--provider", "mini-swe", "--model", model, "--mode", "yolo", "--cwd", cwd, "--wait-timeout", "180s", "--image", imagePath, "Describe the attached image marker."],
    { timeout: 200_000 },
  );
  const imageId = extractAgentId(parseJson(imageRun.stdout));
  recordScenario("image", imageRun.ok && Boolean(imageId) ? "passed" : "failed", imageRun.stdout || imageRun.stderr);
} else {
  recordScenario("open-turn-tool-submission", "failed", !diagnostic.ok ? diagnostic.stdout || diagnostic.stderr : "no model id; pass --model or configure MSWEA_MODEL_NAME/MINI_SWE_MODELS");
}

for (const name of AUTOMATED_SCENARIOS) {
  if (!scenarioMap.has(name)) {
    recordScenario(name, "failed", "prerequisite probe or run failed before this scenario could be observed");
  }
}

const results = AUTOMATED_SCENARIOS.map((name) => scenarioMap.get(name));
const status = results.some((entry) => entry.status === "failed") ? "failed" : "passed";
const report = {
  paseoVersion,
  miniVersion,
  model,
  startedAt,
  endedAt: new Date().toISOString(),
  status,
  scenarios: results,
  manualPending: MANUAL_SCENARIOS,
};
const reportErrors = validateSchema(report, REPORT_SCHEMA);
if (SCENARIO_NAMES.size !== AUTOMATED_SCENARIOS.length) reportErrors.push("automated scenario names are not unique");
if (reportErrors.length > 0) {
  process.stderr.write(`Live acceptance report failed schema validation:\n${reportErrors.join("\n")}\n`);
  process.exit(1);
}
mkdirSync(dirname(reportPath), { recursive: true });
writeFileSync(reportPath, `${JSON.stringify(report, null, 2)}\n`, "utf8");
process.stdout.write(`${JSON.stringify(report, null, 2)}\n`);
process.exit(status === "passed" ? 0 : 1);
