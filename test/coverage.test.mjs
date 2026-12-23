import assert from "node:assert/strict";
import { cp, mkdtemp, readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { checkCoverage } from "../scripts/check-coverage.mjs";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");

test("coverage matrix covers every capability, timeline kind, control, command, option and feature", async () => {
  const result = await checkCoverage({ root });
  assert.deepEqual(result.errors, []);
  assert.equal(result.passed, true);
  assert.ok(result.rows >= 60);
});

test("a missing capability row and a renamed test id both fail the gate", async () => {
  const matrix = await readFile(join(root, "docs", "coverage-matrix.md"), "utf8");
  const temp = await mkdtemp(join(tmpdir(), "mini-coverage-matrix-"));
  const missingRow = join(temp, "missing-row.md");
  await writeFile(missingRow, matrix.split("\n").filter((line) => !line.includes("| capability | prompt.image |")).join("\n"), "utf8");
  const missing = await checkCoverage({ root, matrixPath: missingRow });
  assert.equal(missing.passed, false);
  assert.ok(missing.errors.some((error) => error.includes("prompt.image")));
  const renamed = join(temp, "renamed-test.md");
  await writeFile(renamed, matrix.replace("test/session.test.mjs", "test/session-renamed.test.mjs"), "utf8");
  const renameResult = await checkCoverage({ root, matrixPath: renamed });
  assert.equal(renameResult.passed, false);
  assert.ok(renameResult.errors.some((error) => error.includes("session-renamed.test.mjs")));
});

test("adding an uncovered capability in source fails the gate naming it", async () => {
  const temp = await mkdtemp(join(tmpdir(), "mini-coverage-source-"));
  for (const relative of ["server/internal", "test"]) {
    await cp(join(root, relative), join(temp, relative), { recursive: true });
  }
  await cp(join(root, "docs", "coverage-matrix.md"), join(temp, "docs", "coverage-matrix.md"));
  const capabilitiesPath = join(temp, "server", "internal", "capabilities.ts");
  const source = await readFile(capabilitiesPath, "utf8");
  assert.match(source, /"timeline\.plugin",\n\] as const;/);
  await writeFile(capabilitiesPath, source.replace('"timeline.plugin",\n] as const;', '"timeline.plugin",\n  "prompt.uncovered",\n] as const;'), "utf8");
  const result = await checkCoverage({ root: temp });
  assert.equal(result.passed, false);
  assert.ok(result.errors.some((error) => error.includes("prompt.uncovered")));
});
