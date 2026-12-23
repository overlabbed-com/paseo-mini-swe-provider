import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { access, chmod, mkdir, mkdtemp, readFile, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { delimiter, dirname, join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";

const execFileAsync = promisify(execFile);
const root = join(dirname(fileURLToPath(import.meta.url)), "..");

async function exists(path) {
  try {
    await access(path);
    return true;
  } catch {
    return false;
  }
}

test("plugin manifest, package metadata and declared files are complete", async () => {
  const manifest = JSON.parse(await readFile(join(root, "paseo-plugin.json"), "utf8"));
  assert.equal(manifest.id, "mini-swe-provider");
  assert.equal(manifest.name, "mini-swe-agent");
  assert.equal(typeof manifest.description, "string");
  assert.ok(manifest.description.length > 10);
  assert.deepEqual(manifest.requirements, { paseo: ">=0.20.1" });
  assert.deepEqual(manifest.media, []);

  const pkg = JSON.parse(await readFile(join(root, "package.json"), "utf8"));
  assert.equal(pkg.name, "paseo-mini-swe-provider");
  assert.equal(pkg.version, "1.0.0");
  assert.equal(pkg.type, "module");
  assert.equal(pkg.license, "MIT");
  assert.equal(pkg.devDependencies["@getpaseo/plugin"], "0.22.3");
  assert.ok(pkg.engines.node);
  for (const script of ["typecheck", "test", "gen:bridge", "check", "check:coverage", "check:docs", "test:bridge", "eval:offline", "eval:live"]) {
    assert.equal(typeof pkg.scripts[script], "string", `missing script ${script}`);
  }
  for (const declared of ["paseo-plugin.json", "OVERVIEW.md", "README.md", "THIRD-PARTY-NOTICES.md", "docs/", "icon.svg"]) {
    assert.ok(pkg.files.includes(declared), `files missing ${declared}`);
    assert.equal(await exists(join(root, declared)), true, declared);
  }
  for (const entry of ["index.server.ts", "index.client.tsx", "client/", "server/", "shared/"]) {
    assert.ok(pkg.files.includes(entry), `files missing ${entry}`);
    assert.equal(await exists(join(root, entry)), true, entry);
  }
  for (const required of ["LICENSE", "THIRD-PARTY-NOTICES.md", "package-lock.json", "tsconfig.json", "paseo-plugin.json", "docs/assets/mini-swe-agent-banner.svg", ".github/workflows/test.yml"]) {
    assert.equal(await exists(join(root, required)), true, required);
  }
  const license = await readFile(join(root, "LICENSE"), "utf8");
  assert.match(license, /^MIT License/);
});

test("official icon provenance and attribution are pinned", async () => {
  const icon = await readFile(join(root, "icon.svg"));
  const hash = createHash("sha256").update(icon).digest("hex");
  assert.equal(hash, "14f549e2a0d3be26c587f188d467ef6ff1419f38671af3ca0dd86dd27ac76d02");
  assert.equal(icon.length, 10762);
  assert.match(icon.toString("utf8"), /<svg\b/);
  const notices = await readFile(join(root, "THIRD-PARTY-NOTICES.md"), "utf8");
  assert.match(notices, /SWE-agent\/mini-swe-agent/);
  assert.match(notices, /eea7bc9f9c5eed05a176203c4eb8734c95d26e1e/);
  assert.match(notices, /docs\/assets\/mini_square\.svg/);
  assert.match(notices, /MIT/i);
  const banner = await stat(join(root, "docs", "assets", "mini-swe-agent-banner.svg"));
  assert.ok(banner.size > 100);
  const readme = await readFile(join(root, "README.md"), "utf8");
  assert.match(readme, /docs\/assets\/mini-swe-agent-banner\.svg/);
});

test("CI workflow runs every offline layer with read-only contents permission and no secrets", async () => {
  const workflow = await readFile(join(root, ".github", "workflows", "test.yml"), "utf8");
  assert.match(workflow, /on:\s*\n\s+push:/);
  assert.match(workflow, /pull_request:/);
  assert.match(workflow, /permissions:\s*\n\s+contents:\s*read/);
  for (const needle of [
    "node-version: \"26\"",
    "python-version: \"3.13\"",
    "npm ci",
    "npm run typecheck",
    "npm test",
    "mini-swe-agent==3.1.0",
    "python3 test/bridge/run_all.py",
    "npm run check:coverage",
    "npm run check:docs",
    "npm run gen:bridge -- --check",
    "scripts/mutation-check.py --selftest",
    "scripts/mutation-check.py --suite scripts/tests/mutants/seams.json --min-killed 5",
    "MINI_SWE_PYTHON=$PWD/.venv/bin/python python3 scripts/eval.py offline --report evals/reports/offline.json",
    "python3 scripts/compare_eval.py evals/baselines/offline.json evals/reports/offline.json --ignore-duration",
  ]) {
    assert.ok(workflow.includes(needle), `workflow missing ${needle}`);
  }
  assert.doesNotMatch(workflow, /secrets\.|api[_-]?key|token\s*:/i);
  assert.match(workflow, /MINI_SWE_PYTHON/);
});

test("live acceptance refuses without opt-in and has a valid dry-run schema", async () => {
  const report = join(await mkdtemp(join(tmpdir(), "acceptance-gate-")), "report.json");
  const script = join(root, "test", "live", "acceptance.mjs");
  await assert.rejects(
    execFileAsync(process.execPath, [script, "--report", report], { cwd: root, env: { ...process.env, PASEO_LIVE_ACCEPTANCE: "" } }),
    (error) => error.code === 2 && /opt-in/i.test(error.stderr),
  );
  assert.equal(await exists(report), false);
  const dry = await execFileAsync(process.execPath, [script, "--dry-run"], { cwd: root });
  const plan = JSON.parse(dry.stdout);
  assert.equal(plan.dryRun, true);
  assert.equal(plan.schemaValid, true);
  assert.equal(plan.reportSchemaValid, true);
  assert.equal(plan.scenarioNamesUnique, true);
  assert.equal(plan.scenarios.length, new Set(plan.scenarios).size);
  assert.deepEqual(plan.schemaErrors, []);
  assert.deepEqual(plan.reportSchema.properties.status.enum, ["passed", "failed"]);
  assert.deepEqual(plan.reportSchema.properties.scenarios.items.properties.status.enum, ["passed", "failed"]);
  assert.ok(plan.scenarios.includes("open-turn-tool-submission"));
  assert.equal(plan.scenarios.includes("compaction-metrics"), false);
  assert.ok(plan.manualScenarios.includes("compaction-metrics"));
  assert.ok(plan.manualScenarios.includes("permission-allow-deny"));
  assert.equal(plan.manualScenarios.length, 7);
});

test("npm pack ships attribution and linked docs", async () => {
  const pkg = JSON.parse(await readFile(join(root, "package.json"), "utf8"));
  assert.ok(pkg.files.includes("THIRD-PARTY-NOTICES.md"), "files missing THIRD-PARTY-NOTICES.md");
  assert.ok(pkg.files.includes("docs/"), "files missing docs/");
  const { stdout } = await execFileAsync("npm", ["pack", "--dry-run", "--json", "--ignore-scripts"], {
    cwd: root,
    maxBuffer: 16 * 1024 * 1024,
    timeout: 60_000,
  });
  const entries = JSON.parse(stdout);
  const packed = (Array.isArray(entries) ? entries : [entries]).flatMap((entry) => (entry.files ?? []).map((file) => file.path));
  for (const required of ["THIRD-PARTY-NOTICES.md", "README.md", "icon.svg", "docs/deployment.md", "docs/assets/mini-swe-agent-banner.svg"]) {
    assert.ok(packed.includes(required), `npm pack missing ${required}`);
  }
});

test("opt-in live acceptance with a stub paseo never reports passed", async () => {
  const workdir = await mkdtemp(join(tmpdir(), "acceptance-stub-"));
  const bin = join(workdir, "bin");
  await mkdir(bin, { recursive: true });
  const paseo = join(bin, "paseo");
  const fakePython = join(bin, "python");
  await writeFile(
    paseo,
    [
      "#!/bin/sh",
      'case "$*" in',
      '  *"--version"*) echo "9.9.9-stub"; exit 0 ;;',
      '  *"plugin ls"*) echo "mini-swe-provider running"; exit 0 ;;',
      '  *"provider diagnostic"*) echo \'{"status":"Ready","miniVersion":"3.1.0"}\'; exit 0 ;;',
      '  *" run "*) echo \'{"id":"stub-agent-1"}\'; exit 0 ;;',
      '  *" logs "*) echo \'{"agentId":"stub-agent-1","items":[]}\'; exit 0 ;;',
      '  *" ls "*) echo \'{"type":"list","data":[{"id":"stub-agent-1"}]}\'; exit 0 ;;',
      '  *" archive "*) echo \'{"ok":true}\'; exit 0 ;;',
      "  *) exit 1 ;;",
      "esac",
      "",
    ].join("\n"),
    { mode: 0o755 },
  );
  await writeFile(fakePython, "#!/bin/sh\nexit 0\n", { mode: 0o755 });
  await chmod(paseo, 0o755);
  await chmod(fakePython, 0o755);
  const report = join(workdir, "report.json");
  const script = join(root, "test", "live", "acceptance.mjs");
  let failure;
  try {
    await execFileAsync(process.execPath, [script, "--report", report, "--model", "stub/model"], {
      cwd: root,
      timeout: 30_000,
      env: {
        ...process.env,
        PATH: `${bin}${delimiter}${process.env.PATH}`,
        PASEO_LIVE_ACCEPTANCE: "1",
        MINI_SWE_PYTHON: fakePython,
        MSWEA_MODEL_NAME: "stub/model",
      },
    });
  } catch (error) {
    failure = error;
  }
  assert.ok(failure, "stub acceptance run must exit non-zero");
  assert.equal(failure.code, 1);
  const parsed = JSON.parse(await readFile(report, "utf8"));
  assert.equal(parsed.status, "failed");
  assert.equal(new Set(parsed.scenarios.map((entry) => entry.name)).size, parsed.scenarios.length);
  assert.equal(new Set(parsed.manualPending).size, 7);
  const openTurn = parsed.scenarios.find((entry) => entry.name === "open-turn-tool-submission");
  assert.equal(openTurn.status, "failed");
  assert.match(openTurn.evidence, /missing:/);
});

test("opt-in live acceptance reports passed only when every automated scenario has real evidence", async () => {
  const workdir = await mkdtemp(join(tmpdir(), "acceptance-pass-"));
  const bin = join(workdir, "bin");
  await mkdir(bin, { recursive: true });
  const paseo = join(bin, "paseo");
  const fakePython = join(bin, "python");
  const marker = join(workdir, "archived");
  await writeFile(
    paseo,
    [
      "#!/bin/sh",
      `ARCHIVED="${marker}"`,
      'case "$*" in',
      '  *"--version"*) echo "0.22.3"; exit 0 ;;',
      '  *"plugin ls"*) echo \'[{"id":"mini-swe-provider","status":"running"}]\'; exit 0 ;;',
      '  *"provider diagnostic"*) echo \'{"status":"Ready","miniVersion":"3.1.0"}\'; exit 0 ;;',
      '  *" run "*) echo \'{"id":"agent-ok"}\'; exit 0 ;;',
      '  *" archive "*) touch "$ARCHIVED"; echo \'{"ok":true}\'; exit 0 ;;',
      '  *"--json logs"*) echo \'{"items":[{"type":"tool_call","name":"bash","command":"echo ACCEPTANCE_TOKEN_5112"},{"kind":"mini-submission","data":{"text":"ACCEPTANCE_TOKEN_5112"}}]}\'; exit 0 ;;',
      '  *" ls --global"*) if [ -f "$ARCHIVED" ]; then echo \'{"data":[]}\'; else echo \'{"data":[{"id":"agent-ok"}]}\'; fi; exit 0 ;;',
      '  *" --json ls "*) if [ -f "$ARCHIVED" ]; then echo \'{"data":[]}\'; else echo \'{"data":[{"id":"agent-ok"}]}\'; fi; exit 0 ;;',
      "  *) exit 1 ;;",
      "esac",
      "",
    ].join("\n"),
    { mode: 0o755 },
  );
  await writeFile(
    fakePython,
    "#!/bin/sh\nprintf '%s\\n' '{\"ok\":true,\"version\":\"3.1.0\",\"configuredModel\":\"stub/model\"}'\n",
    { mode: 0o755 },
  );
  await chmod(paseo, 0o755);
  await chmod(fakePython, 0o755);
  const report = join(workdir, "report.json");
  const script = join(root, "test", "live", "acceptance.mjs");
  const result = await execFileAsync(process.execPath, [script, "--report", report, "--model", "stub/model"], {
    cwd: root,
    timeout: 30_000,
    env: {
      ...process.env,
      PATH: `${bin}${delimiter}${process.env.PATH}`,
      PASEO_LIVE_ACCEPTANCE: "1",
      MINI_SWE_PYTHON: fakePython,
      MSWEA_MODEL_NAME: "stub/model",
    },
  });
  const parsed = JSON.parse(await readFile(report, "utf8"));
  assert.equal(parsed.status, "passed");
  assert.equal(parsed.scenarios.length, 6);
  assert.ok(parsed.scenarios.every((entry) => entry.status === "passed"), JSON.stringify(parsed.scenarios));
  assert.equal(parsed.manualPending.length, 7);
  assert.match(result.stdout, /"status": "passed"/);
});

test("server code never imports React or client modules", async () => {
  const { readdir } = await import("node:fs/promises");
  const walk = async (directory) => {
    const out = [];
    for (const entry of await readdir(join(root, directory), { withFileTypes: true })) {
      const relative = `${directory}/${entry.name}`;
      if (entry.isDirectory()) out.push(...(await walk(relative)));
      else if (entry.name.endsWith(".ts") || entry.name.endsWith(".tsx")) out.push(relative);
    }
    return out;
  };
  for (const file of await walk("server")) {
    const source = await readFile(join(root, file), "utf8");
    assert.doesNotMatch(source, /from\s+["']react(?:-native)?["']|from\s+["'][^"']*client\//, file);
  }
});
