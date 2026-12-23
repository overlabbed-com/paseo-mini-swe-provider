import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { cp, mkdtemp, readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { checkDocs } from "../scripts/check-docs.mjs";
import { scanClaims } from "../scripts/check-doc-claims.mjs";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");

async function docCopy() {
  const temp = await mkdtemp(join(tmpdir(), "mini-docs-copy-"));
  for (const relative of ["README.md", "OVERVIEW.md", "THIRD-PARTY-NOTICES.md", "LICENSE", "docs", "server/internal"]) {
    await cp(join(root, relative), join(temp, relative), { recursive: true });
  }
  return temp;
}

test("docs gate passes: required sections, options, attribution, disclosures and claims", async () => {
  const result = await checkDocs(root);
  assert.deepEqual(result.errors, []);
  assert.equal(result.passed, true);
});

test("docs gate fails on missing option, missing capability reason and forbidden OVERVIEW phrase", async () => {
  const temp = await docCopy();
  const readmePath = join(temp, "README.md");
  const readme = await readFile(readmePath, "utf8");
  await writeFile(readmePath, readme.replace(/\| `apiBase` \|.*\n/, ""), "utf8");
  let result = await checkDocs(temp);
  assert.equal(result.passed, false);
  assert.ok(result.errors.some((error) => error.includes("apiBase")));
  await writeFile(readmePath, readme.replace(/mini-swe-agent has no subagents or child sessions\./g, "unsupported"), "utf8");
  result = await checkDocs(temp);
  assert.ok(result.errors.some((error) => error.includes("session.subsession")));
  await writeFile(readmePath, readme, "utf8");
  const overviewPath = join(temp, "OVERVIEW.md");
  const overview = await readFile(overviewPath, "utf8");
  await writeFile(overviewPath, `${overview}\nRun npm install to set it up.\n`, "utf8");
  result = await checkDocs(temp);
  assert.equal(result.passed, false);
  assert.ok(result.errors.some((error) => error.includes("OVERVIEW.md contains a forbidden")));
  await writeFile(overviewPath, overview, "utf8");
  assert.equal((await checkDocs(temp)).passed, true);
});

test("docs gate fails when a supported capability becomes undocumented or the unsupported list drifts", async () => {
  const temp = await docCopy();
  const readmePath = join(temp, "README.md");
  const readme = await readFile(readmePath, "utf8");
  await writeFile(readmePath, readme.replace(/\| `session.metric[^|]*\|[^\n]*\n/, ""), "utf8");
  let result = await checkDocs(temp);
  assert.ok(result.errors.some((error) => error.includes("session.metrics")));
  const capabilitiesPath = join(temp, "server", "internal", "capabilities.ts");
  const capabilities = await readFile(capabilitiesPath, "utf8");
  await writeFile(capabilitiesPath, capabilities.replace('"timeline.plugin",\n] as const;', '"timeline.plugin",\n  "prompt.bogus",\n] as const;'), "utf8");
  await writeFile(readmePath, readme, "utf8");
  result = await checkDocs(temp);
  assert.ok(result.errors.some((error) => error.includes("prompt.bogus")));
});

test("docs gate rejects the old summary-only listing claim and non-whole-command whitelist disclosure", async () => {
  const temp = await docCopy();
  const readmePath = join(temp, "README.md");
  const readme = await readFile(readmePath, "utf8");
  const falseListing = readme.replace(
    /Session listings include a resumable v2 persistence snapshot[\s\S]*?without deleting\s+the stored record\./,
    "Session listings contain only titles, message counts, cost and exit status. Archiving hides a session from listings; it does not erase the stored record.",
  );
  assert.notEqual(falseListing, readme);
  await writeFile(readmePath, falseListing, "utf8");
  let result = await checkDocs(temp);
  assert.equal(result.passed, false);
  assert.ok(result.errors.some((error) => error.includes("corrected session-listing disclosure")));
  const oldWhitelist = readme
    .replace(/\| `whitelist` \|[^\n]*\n/, "| `whitelist` | `[]` | yes | Regex strings; in confirm mode a matching command runs without an approval card. An invalid pattern always fails closed. |\n")
    .replace(/\| `confirm` \(default\) \|[^\n]*\n/, "| `confirm` (default) | moderate | Every command is approved per action or matches `whitelist`; a denial is returned to the model verbatim. |\n");
  assert.notEqual(oldWhitelist, readme);
  await writeFile(readmePath, oldWhitelist, "utf8");
  result = await checkDocs(temp);
  assert.equal(result.passed, false);
  assert.ok(result.errors.some((error) => error.includes("whitelist disclosure")));
  await writeFile(readmePath, readme, "utf8");
  const overviewPath = join(temp, "OVERVIEW.md");
  const overview = await readFile(overviewPath, "utf8");
  const badOverview = overview.replace(
    /Session listings\s+include[\s\S]*?stored\s+record\./,
    "Listings expose only titles, counts, cost and status. Archiving hides a record from listings without erasing it.",
  );
  assert.notEqual(badOverview, overview);
  await writeFile(overviewPath, badOverview, "utf8");
  result = await checkDocs(temp);
  assert.equal(result.passed, false);
  assert.ok(result.errors.some((error) => /OVERVIEW\.md.*(?:session-listing|falsely claims)/.test(error)));
  await writeFile(overviewPath, overview, "utf8");
  assert.equal((await checkDocs(temp)).passed, true);
});

test("check-doc-claims CLI scans the first file argument with and without --root", async () => {
  const dir = await mkdtemp(join(tmpdir(), "mini-claims-cli-"));
  const bad = join(dir, "bad.md");
  const good = join(dir, "good.md");
  await writeFile(bad, "Our change improves latency by 25% thanks to caching.\n", "utf8");
  await writeFile(good, "This cut calls by 30% (docs/experiments/0001-repo-map.md).\n", "utf8");
  const script = join(root, "scripts", "check-doc-claims.mjs");
  const badRun = spawnSync(process.execPath, [script, bad], { encoding: "utf8" });
  assert.equal(badRun.status, 1);
  assert.match(badRun.stderr, /without an experiment citation/);
  const goodRun = spawnSync(process.execPath, [script, good], { encoding: "utf8" });
  assert.equal(goodRun.status, 0);
  const badWithRoot = spawnSync(process.execPath, [script, "--root", dir, "bad.md"], { encoding: "utf8" });
  assert.equal(badWithRoot.status, 1);
  const goodWithRoot = spawnSync(process.execPath, [script, "--root", dir, "good.md"], { encoding: "utf8" });
  assert.equal(goodWithRoot.status, 0);
});

test("quantified improvement claims require an experiment citation", () => {
  const uncited = scanClaims("Our change improves latency by 25% thanks to caching.", "seeded.md");
  assert.equal(uncited.length, 1);
  assert.match(uncited[0], /seeded\.md:1/);
  assert.match(uncited[0], /without an experiment citation/);
  assert.deepEqual(scanClaims("This cut calls by 30% (docs/experiments/0001-repo-map.md).", "ok.md"), []);
  assert.deepEqual(scanClaims("Commands time out after 120 seconds; that is a limit, not a claim.", "ok.md"), []);
  assert.equal(scanClaims("It saves 3 seconds per turn.", "bad.md").length, 1);
});
