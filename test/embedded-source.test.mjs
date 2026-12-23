import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { cp, mkdtemp, readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { BRIDGE_MODULES, BRIDGE_SOURCE } from "../server/internal/bridge-source.ts";

const execFileAsync = promisify(execFile);
const root = join(dirname(fileURLToPath(import.meta.url)), "..");

test("embedded bridge source matches every hand-edited Python file", async () => {
  const main = await readFile(join(root, "server", "bridge", "mini_bridge.py"), "utf8");
  assert.ok(main.length > 2000);
  assert.equal(BRIDGE_SOURCE, main);
  assert.ok(BRIDGE_SOURCE.length > 2000);
  for (const name of ["adapter.py", "repo_map.py", "prompts.py"]) {
    const source = await readFile(join(root, "server", "bridge", name), "utf8");
    assert.ok(source.length > 200);
    assert.equal(BRIDGE_MODULES[name], source, `${name} drift`);
  }
});

test("gen:bridge --check passes on the current tree and fails on a drifted temp copy", async () => {
  const script = join(root, "scripts", "gen-bridge-source.mjs");
  await execFileAsync(process.execPath, [script, "--check"], { cwd: root });
  const temp = await mkdtemp(join(tmpdir(), "gen-bridge-drift-"));
  await cp(join(root, "server", "bridge"), join(temp, "server", "bridge"), { recursive: true });
  await cp(join(root, "server", "internal", "bridge-source.ts"), join(temp, "server", "internal", "bridge-source.ts"));
  await execFileAsync(process.execPath, [script, "--root", temp, "--check"], { cwd: root });
  const adapterPath = join(temp, "server", "bridge", "adapter.py");
  const original = await readFile(adapterPath, "utf8");
  await writeFile(adapterPath, `${original}\n# drift\n`, "utf8");
  await assert.rejects(
    execFileAsync(process.execPath, [script, "--root", temp, "--check"], { cwd: root }),
    (error) => error.code === 1 && /out of date/.test(error.stderr),
  );
  await writeFile(adapterPath, original, "utf8");
  await execFileAsync(process.execPath, [script, "--root", temp, "--check"], { cwd: root });
});
