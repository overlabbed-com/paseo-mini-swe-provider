#!/usr/bin/env node
import { access, readFile } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const scriptRoot = resolve(dirname(fileURLToPath(import.meta.url)), "..");

export const REQUIRED_FEATURES = [
  "auth",
  "redaction",
  "store",
  "installation",
  "wrap",
  "cancel",
  "replay",
  "rewind",
  "archive",
  "compaction",
  "images",
  "attachments",
  "trajectory",
  "eval",
  "mutation",
  "ci",
  "docs",
  "live acceptance",
];

function strip(value) {
  return value.trim().replace(/^`+|`+$/g, "").trim();
}

function parseMatrix(text) {
  const rows = [];
  for (const line of text.split(/\r?\n/)) {
    if (!line.trim().startsWith("|")) continue;
    const cells = line.trim().split("|").slice(1, -1).map((cell) => cell.trim());
    if (cells.length < 4) continue;
    if (/^kind$/i.test(strip(cells[0])) || /^-+$/.test(cells[0].replace(/\s/g, ""))) continue;
    rows.push({
      kind: strip(cells[0]).toLowerCase(),
      name: strip(cells[1]),
      testIds: cells[2].split(",").map((entry) => strip(entry)).filter(Boolean),
      command: strip(cells[3]),
    });
  }
  return rows;
}

async function checkTestId(root, id) {
  const [rawPath, symbol] = id.split("::");
  const path = strip(rawPath);
  if (path === "" || path.startsWith("/") || path.split(/[\\/]/).includes("..")) {
    return `invalid test id path: ${id}`;
  }
  const absolute = join(root, path);
  try {
    await access(absolute);
  } catch {
    return `test id does not exist: ${path}`;
  }
  if (symbol !== undefined) {
    let content;
    try {
      content = await readFile(absolute, "utf8");
    } catch {
      return `test id is not readable: ${id}`;
    }
    const parts = symbol.split(".");
    const found =
      parts.length === 1
        ? new RegExp(`\\b${parts[0]}\\b`).test(content)
        : parts.every((part) => new RegExp(`\\b${part}\\b`).test(content));
    if (!found) return `test symbol does not exist: ${id}`;
  }
  return null;
}

export async function checkCoverage({ root = scriptRoot, matrixPath } = {}) {
  const resolvedRoot = resolve(root);
  const errors = [];
  let cacheKey = 0;
  const load = (relative) => import(`${pathToFileURL(join(resolvedRoot, relative)).href}?v=${Date.now()}-${(cacheKey += 1)}`);
  const [{ SUPPORTED_CAPABILITIES, TIMELINE_KINDS }, { COMMANDS }, { CONTROLS }, { PROVIDER_OPTION_KEYS }] = await Promise.all([
    load("server/internal/capabilities.ts"),
    load("server/internal/commands.ts"),
    load("server/internal/catalog.ts"),
    load("server/internal/options.ts"),
  ]);
  const path = matrixPath ? resolve(matrixPath) : join(resolvedRoot, "docs", "coverage-matrix.md");
  let text;
  try {
    text = await readFile(path, "utf8");
  } catch (error) {
    return { passed: false, errors: [`could not read coverage matrix ${path}: ${error.message}`], rows: 0 };
  }
  const rows = parseMatrix(text);
  const required = [
    ...SUPPORTED_CAPABILITIES.map((name) => ({ kind: "capability", name })),
    ...TIMELINE_KINDS.map((name) => ({ kind: "timeline", name })),
    ...CONTROLS.map((control) => ({ kind: "control", name: control.key })),
    ...COMMANDS.map((command) => ({ kind: "command", name: command.name })),
    ...PROVIDER_OPTION_KEYS.map((name) => ({ kind: "option", name })),
    ...REQUIRED_FEATURES.map((name) => ({ kind: "feature", name })),
  ];
  for (const item of required) {
    if (!rows.some((row) => row.kind === item.kind && row.name === item.name)) {
      errors.push(`missing coverage row for ${item.kind}: ${item.name}`);
    }
  }
  for (const row of rows) {
    if (!["capability", "timeline", "control", "command", "option", "feature"].includes(row.kind)) {
      errors.push(`unknown matrix kind ${row.kind} for ${row.name}`);
    }
    if (row.command === "") errors.push(`missing command for ${row.kind}: ${row.name}`);
    if (row.testIds.length === 0) errors.push(`missing test id for ${row.kind}: ${row.name}`);
    for (const id of row.testIds) {
      const problem = await checkTestId(resolvedRoot, id);
      if (problem !== null) errors.push(`${row.kind}: ${row.name}: ${problem}`);
    }
  }
  return { passed: errors.length === 0, errors, rows: rows.length };
}

async function main() {
  const args = process.argv.slice(2);
  const valueOf = (flag) => {
    const index = args.indexOf(flag);
    return index >= 0 ? args[index + 1] : undefined;
  };
  const result = await checkCoverage({ root: valueOf("--root") ?? scriptRoot, matrixPath: valueOf("--matrix") });
  if (result.passed) {
    console.log(`coverage matrix ok: ${result.rows} rows, all required entries mapped to existing tests`);
    process.exit(0);
  }
  for (const error of result.errors) console.error(`COVERAGE ERROR: ${error}`);
  process.exit(1);
}

if (process.argv[1] && resolve(process.argv[1]) === resolve(fileURLToPath(import.meta.url))) {
  await main();
}
