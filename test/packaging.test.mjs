import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { access, mkdtemp, readFile, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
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
  for (const declared of ["paseo-plugin.json", "OVERVIEW.md", "README.md", "icon.svg"]) {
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
  assert.ok(plan.scenarios.includes("open-turn-tool-submission"));
  assert.ok(plan.scenarios.includes("compaction-metrics"));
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
