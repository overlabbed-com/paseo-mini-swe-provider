import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { readFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";

const execFileAsync = promisify(execFile);
const root = join(dirname(fileURLToPath(import.meta.url)), "..");

test("mutation runner selftest proves killed, survived, no-run and exact-once classification", async () => {
  const result = await execFileAsync("python3", [join(root, "scripts", "mutation-check.py"), "--selftest"], { cwd: root });
  assert.match(result.stdout, /mutation selftest passed/);
});

test("mutant suite covers every required guard class", async () => {
  const suite = JSON.parse(await readFile(join(root, "scripts", "tests", "mutants", "seams.json"), "utf8"));
  const ids = new Set(suite.mutants.map((mutant) => mutant.id));
  for (const id of ["capability-gating", "per-action-permission", "cancel-kill", "context-window-handling", "secret-redaction", "store-path-safety", "version-gate"]) {
    assert.equal(ids.has(id), true, `missing mutant ${id}`);
  }
  assert.ok(suite.mutants.length >= 7);
  for (const mutant of suite.mutants) {
    assert.equal(typeof mutant.target, "string");
    assert.equal(typeof mutant.find, "string");
    assert.ok(mutant.find.length > 10);
  }
});
