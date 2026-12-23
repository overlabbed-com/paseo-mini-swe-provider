import assert from "node:assert/strict";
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

test("quantified improvement claims require an experiment citation", () => {
  const uncited = scanClaims("Our change improves latency by 25% thanks to caching.", "seeded.md");
  assert.equal(uncited.length, 1);
  assert.match(uncited[0], /seeded\.md:1/);
  assert.match(uncited[0], /without an experiment citation/);
  assert.deepEqual(scanClaims("This cut calls by 30% (docs/experiments/0001-repo-map.md).", "ok.md"), []);
  assert.deepEqual(scanClaims("Commands time out after 120 seconds; that is a limit, not a claim.", "ok.md"), []);
  assert.equal(scanClaims("It saves 3 seconds per turn.", "bad.md").length, 1);
});
