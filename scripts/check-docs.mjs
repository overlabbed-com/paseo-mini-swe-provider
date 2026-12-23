#!/usr/bin/env node
import { readFile } from "node:fs/promises";
import { dirname, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { checkDocClaims } from "./check-doc-claims.mjs";

const scriptRoot = resolve(dirname(fileURLToPath(import.meta.url)), "..");

export async function checkDocs(root = scriptRoot) {
  const resolvedRoot = resolve(root);
  const errors = [];
  let cacheKey = 0;
  const load = (relative) => import(`${pathToFileURL(resolve(resolvedRoot, relative)).href}?v=${Date.now()}-${(cacheKey += 1)}`);
  const [{ SUPPORTED_CAPABILITIES, UNSUPPORTED_CAPABILITIES }, { COMMANDS }, { CONTROLS }, { PROVIDER_OPTION_KEYS }] = await Promise.all([
    load("server/internal/capabilities.ts"),
    load("server/internal/commands.ts"),
    load("server/internal/catalog.ts"),
    load("server/internal/options.ts"),
  ]);
  const read = async (relative) => {
    try {
      return await readFile(resolve(resolvedRoot, relative), "utf8");
    } catch (error) {
      errors.push(`missing or unreadable ${relative}: ${error.message}`);
      return "";
    }
  };
  const readme = await read("README.md");
  const overview = await read("OVERVIEW.md");
  const seams = await read("docs/seams.md");
  const matrix = await read("docs/coverage-matrix.md");
  const deployment = await read("docs/deployment.md");
  const improvements = await read("docs/improvements.md");
  await read("docs/experiments/0001-repo-map.md");
  await read("THIRD-PARTY-NOTICES.md");
  await read("LICENSE");

  const requiredReadmeSections = [
    "## Install",
    "## Requirements",
    "## Configuration",
    "### Controls",
    "## Models, modes and thinking",
    "## Capabilities",
    "### Supported capabilities",
    "### Unsupported capabilities",
    "## Host execution, data flow and storage disclosures",
    "## Development and tests",
    "## Logo attribution",
  ];
  for (const section of requiredReadmeSections) {
    if (!readme.includes(section)) errors.push(`README.md is missing section: ${section}`);
  }
  for (const option of PROVIDER_OPTION_KEYS) {
    if (!new RegExp(`\\|\\s*\`${option}\`\\s*\\|`).test(readme)) errors.push(`README.md options table does not document ${option}`);
  }
  for (const control of CONTROLS) {
    if (!readme.includes(`\`${control.key}\``)) errors.push(`README.md does not document control ${control.key}`);
    if (!readme.includes(`\`${control.defaultValue}\``)) errors.push(`README.md does not document default ${control.defaultValue} for ${control.key}`);
  }
  for (const capability of SUPPORTED_CAPABILITIES) {
    if (!readme.includes(`\`${capability}\``)) errors.push(`README.md does not document supported capability ${capability}`);
    if (seams.includes(`\`${capability}\``) === false && !seams.includes(capability)) errors.push(`docs/seams.md does not mention ${capability}`);
  }
  for (const entry of UNSUPPORTED_CAPABILITIES) {
    if (!readme.includes(`\`${entry.capability}\``)) errors.push(`README.md does not document unsupported capability ${entry.capability}`);
    if (!readme.includes(entry.reason)) errors.push(`README.md does not give the reason for unsupported capability ${entry.capability}`);
  }
  const unsupportedSection = readme.split("### Unsupported capabilities")[1]?.split("## ")[0] ?? "";
  for (const capability of SUPPORTED_CAPABILITIES) {
    if (unsupportedSection.includes(`\`${capability}\``)) errors.push(`README.md lists advertised capability ${capability} as unsupported`);
  }
  for (const command of COMMANDS) {
    if (!readme.includes(`/${command.name}`)) errors.push(`README.md does not document /${command.name}`);
  }
  for (const needle of [
    "paseo plugin install",
    "mini-swe-agent >=3.1.0,<4.0.0",
    "mini-swe-agent==3.1.0",
    "npm ci",
    "npm run typecheck",
    "npm test",
    "npm run check",
    "docs/coverage-matrix.md",
    "docs/deployment.md",
    "SWE-agent/mini-swe-agent",
    "THIRD-PARTY-NOTICES.md",
    "MIT",
    "eea7bc9f9c5eed05a176203c4eb8734c95d26e1e",
    "14f549e2a0d3be26c587f188d467ef6ff1419f38671af3ca0dd86dd27ac76d02",
    "MINI_SWE_MODELS",
    "MSWEA_MODEL_NAME",
    "MINI_SWE_THINKING",
  ]) {
    if (!readme.includes(needle)) errors.push(`README.md is missing required documentation text: ${needle}`);
  }
  for (const [label, text] of [["README.md", readme], ["OVERVIEW.md", overview]]) {
    if (!/unsandboxed|not a (?:security )?sandbox/i.test(text)) errors.push(`${label} is missing host-execution disclosure (unsandboxed host commands)`);
    if (!/Model traffic goes to/i.test(text)) errors.push(`${label} is missing model data-flow disclosure`);
    if (!/Session history is stored/i.test(text)) errors.push(`${label} is missing stored-data disclosure`);
    if (!/PASEO_HOME|plugin data directory|plugin-data/i.test(text)) errors.push(`${label} is missing storage path disclosure`);
    const flat = text.replace(/\s+/g, " ");
    const listingDisclosure = [
      /Session listings include a resumable v2 persistence snapshot/i,
      /full message history/i,
      /prompts/i,
      /tool calls/i,
      /tool outputs/i,
      /submission/i,
      /0700/,
      /0600/,
      /Archiving hides .* without (?:deleting|erasing)/i,
    ];
    for (const pattern of listingDisclosure) {
      if (!pattern.test(flat)) errors.push(`${label} is missing corrected session-listing disclosure (listings include the full resumable history snapshot): ${pattern}`);
    }
    if (/listings?\s+(?:contain|expose|show)\s+only/i.test(flat)) errors.push(`${label} falsely claims session listings expose only summary metadata`);
    const whitelistDisclosure = text
      .split(/\n\s*\n/)
      .filter((paragraph) => /whitelist|whole[- ]command/i.test(paragraph))
      .map((paragraph) => paragraph.replace(/\s+/g, " "))
      .join(" ");
    if (!/whole[- ]command/i.test(whitelistDisclosure)) errors.push(`${label} whitelist disclosure must say patterns match the whole command`);
    if (!/full match|fullmatch/i.test(whitelistDisclosure)) errors.push(`${label} whitelist disclosure must say matching is full-match`);
    if (!/not a (?:shell )?sandbox/i.test(whitelistDisclosure)) errors.push(`${label} whitelist disclosure must say the whitelist is not a shell sandbox`);
    if (!/confirm/i.test(whitelistDisclosure)) errors.push(`${label} whitelist disclosure must say the whitelist applies in confirm mode`);
  }
  for (const forbidden of [/paseo plugin (?:add|install)/i, /\bnpm (?:install|i)\b/i, /\bbadge\b/i, /shields\.io/i, /\bchangelog\b/i]) {
    if (forbidden.test(overview)) errors.push(`OVERVIEW.md contains a forbidden registry phrase: ${forbidden}`);
  }
  for (const feature of ["Bridge", "DefaultAgent", "LitellmModel", "LocalEnvironment", "CompactContext"]) {
    if (!seams.includes(feature)) errors.push(`docs/seams.md does not name the mini/Paseo seam: ${feature}`);
  }
  if (!matrix.includes("| Kind | Name | Test id(s) | Command |")) errors.push("docs/coverage-matrix.md does not have the machine-readable header");
  if (!deployment.includes("paseo plugin ls") || !deployment.includes("paseo provider diagnostic mini-swe")) errors.push("docs/deployment.md lacks verification readback commands");
  if (!deployment.includes("paseo plugin install /Users/tmiller/repos/mini-swe-provider --id mini-swe-provider")) errors.push("docs/deployment.md lacks early rollback command");
  if (!deployment.includes("mini-swe-provider")) errors.push("docs/deployment.md lacks stable runtime id mini-swe-provider");
  if (!improvements.includes("Seam") || !improvements.includes("Symptom") || !improvements.includes("Proposed change") || !improvements.includes("Metric")) {
    errors.push("docs/improvements.md backlog lacks seam/symptom/change/metric columns");
  }
  errors.push(...(await checkDocClaims(resolvedRoot)));
  return { passed: errors.length === 0, errors };
}

async function main() {
  const args = process.argv.slice(2);
  const index = args.indexOf("--root");
  const root = index >= 0 ? args[index + 1] : scriptRoot;
  const result = await checkDocs(root);
  if (result.passed) {
    console.log("docs check ok: sections, options, capabilities, disclosures, attribution and claims verified");
    process.exit(0);
  }
  for (const error of result.errors) console.error(`DOC ERROR: ${error}`);
  process.exit(1);
}

if (process.argv[1] && resolve(process.argv[1]) === resolve(fileURLToPath(import.meta.url))) {
  await main();
}
