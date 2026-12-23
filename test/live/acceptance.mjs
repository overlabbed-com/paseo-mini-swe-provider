#!/usr/bin/env node
// Opt-in live acceptance harness against the installed Paseo daemon and gateway model.
import { execFileSync } from "node:child_process";
import { mkdtempSync, writeFileSync, mkdirSync, readFileSync } from "node:fs";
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

const SCENARIOS = [
  "probe-paseo",
  "probe-mini",
  "open-turn-tool-submission",
  "list-search",
  "archive",
  "permission-allow-deny",
  "steer",
  "interrupt",
  "configure",
  "persistence-replay",
  "rewind",
  "image",
  "compaction-metrics",
];

const REPORT_SCHEMA = {
  type: "object",
  required: ["paseoVersion", "miniVersion", "model", "startedAt", "endedAt", "scenarios"],
  properties: {
    paseoVersion: { type: "string" },
    miniVersion: { type: "string" },
    model: { type: "string" },
    startedAt: { type: "string" },
    endedAt: { type: "string" },
    scenarios: { type: "array" },
  },
};

function schemaLooksValid() {
  return SCENARIOS.length > 0 && REPORT_SCHEMA.required.every((key) => typeof key === "string") && SCENARIOS.every((name) => typeof name === "string");
}

if (dryRun) {
  const plan = {
    dryRun: true,
    schemaValid: schemaLooksValid(),
    requiredEnv: ["PASEO_LIVE_ACCEPTANCE=1"],
    scenarios: SCENARIOS,
    reportSchema: REPORT_SCHEMA,
  };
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

const startedAt = new Date().toISOString();
const scenario = (name, status, evidence) => ({ name, status, evidence: String(evidence ?? "").slice(-2000) });
const results = [];
let paseoVersion = "unknown";
let miniVersion = "unknown";
const model = args.includes("--model") ? args[args.indexOf("--model") + 1] : (process.env.MSWEA_MODEL_NAME || process.env.MINI_SWE_MODELS?.split(",")[0]?.split("|")[0] || "");

const version = run("paseo", ["--version"]);
if (version.ok) {
  paseoVersion = version.stdout.trim();
  results.push(scenario("probe-paseo", "passed", version.stdout));
} else {
  results.push(scenario("probe-paseo", "failed", version.stderr || version.stdout));
}
const plugins = run("paseo", ["--json", "plugin", "ls", "mini-swe-provider"]);
results.push(scenario("list-search", plugins.ok ? "passed" : "failed", plugins.stdout || plugins.stderr));
const diagnostic = run("paseo", ["--json", "provider", "diagnostic", "mini-swe"]);
results.push(scenario("probe-mini", diagnostic.ok && /3\.1\.0/.test(diagnostic.stdout) ? "passed" : "failed", diagnostic.stdout || diagnostic.stderr));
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
  const parsed = parseJson(runResult.stdout);
  const id = parsed?.id ?? parsed?.agentId ?? parsed?.agent?.id ?? (typeof parsed === "string" ? parsed : undefined);
  results.push(scenario("open-turn-tool-submission", runResult.ok && Boolean(id) ? "passed" : "failed", runResult.stdout || runResult.stderr));
  if (id) {
    const logs = run("paseo", ["--json", "logs", id]);
    results.push(scenario("list-search", logs.ok && /ACCEPTANCE_TOKEN_5112/.test(logs.stdout) ? "passed" : "failed", logs.stdout || logs.stderr));
    const archive = run("paseo", ["--json", "archive", id]);
    results.push(scenario("archive", archive.ok ? "passed" : "failed", archive.stdout || archive.stderr));
  } else {
    results.push(scenario("archive", "failed", "no agent id returned by paseo run"));
  }
  const imageRun = run(
    "paseo",
    ["--json", "run", "--provider", "mini-swe", "--model", model, "--mode", "yolo", "--cwd", cwd, "--wait-timeout", "180s", "--image", imagePath, "Describe the attached image marker."],
    { timeout: 200_000 },
  );
  results.push(scenario("image", imageRun.ok ? "passed" : "failed", imageRun.stdout || imageRun.stderr));
} else {
  results.push(scenario("open-turn-tool-submission", "failed", !diagnostic.ok ? diagnostic.stdout || diagnostic.stderr : "no model id; pass --model or configure MSWEA_MODEL_NAME/MINI_SWE_MODELS"));
}

for (const name of SCENARIOS) {
  if (!results.some((entry) => entry.name === name)) {
    results.push(scenario(name, "not_run", "requires interactive daemon control not exposed by this harness; verify manually or extend the daemon transport"));
  }
}

const report = {
  paseoVersion,
  miniVersion,
  model,
  startedAt,
  endedAt: new Date().toISOString(),
  scenarios: results,
};
mkdirSync(dirname(reportPath), { recursive: true });
writeFileSync(reportPath, `${JSON.stringify(report, null, 2)}\n`, "utf8");
process.stdout.write(`${JSON.stringify(report, null, 2)}\n`);
const failed = results.some((entry) => entry.status === "failed");
process.exit(failed ? 1 : 0);
