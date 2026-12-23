#!/usr/bin/env node
import { readFile } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const scriptRoot = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const IMPROVEMENT_VERB = /\b(improves?|improved|faster|slower|reduces?|reduced|cuts?|saves?|boosts?|lowers?|increases?|increased|decreases?|decreased)\b/i;
const QUANTITY = /\b\d+(?:\.\d+)?\s*(?:%|x\b|ms\b|seconds?\b|s\b|minutes?\b|calls?\b|tokens?\b|bytes?\b|kb\b|mb\b)/i;
const CITATION = /(docs\/experiments\/|experiments\/\d{4}-|evals\/reports\/|evals\/baselines\/|measured in experiment|not a measured result)/i;

export function scanClaims(text, label = "document") {
  const errors = [];
  const lines = text.split(/\r?\n/);
  lines.forEach((line, index) => {
    if (IMPROVEMENT_VERB.test(line) && QUANTITY.test(line) && !CITATION.test(line)) {
      errors.push(`${label}:${index + 1}: quantified improvement claim without an experiment citation: ${line.trim().slice(0, 180)}`);
    }
  });
  return errors;
}

export async function checkDocClaims(root = scriptRoot, files) {
  const relativeFiles = files ?? [
    "README.md",
    "OVERVIEW.md",
    "docs/deployment.md",
    "docs/improvements.md",
    "docs/seams.md",
    "docs/experiments/0001-repo-map.md",
  ];
  const errors = [];
  for (const relative of relativeFiles) {
    let text;
    try {
      text = await readFile(resolve(root, relative), "utf8");
    } catch (error) {
      errors.push(`could not read ${relative}: ${error.message}`);
      continue;
    }
    errors.push(...scanClaims(text, relative));
  }
  return errors;
}

async function main() {
  const args = process.argv.slice(2);
  let root = scriptRoot;
  const files = [];
  for (let index = 0; index < args.length; index += 1) {
    const arg = args[index];
    if (arg === "--root") {
      const value = args[index + 1];
      if (!value) {
        console.error("check-doc-claims: --root requires a path");
        process.exit(2);
      }
      root = resolve(value);
      index += 1;
    } else if (arg.startsWith("--")) {
      console.error(`check-doc-claims: unknown option ${arg}`);
      process.exit(2);
    } else {
      files.push(arg);
    }
  }
  const errors = await checkDocClaims(root, files.length > 0 ? files : undefined);
  if (errors.length === 0) {
    console.log("documentation claims ok: no uncited quantified improvement claim");
    process.exit(0);
  }
  for (const error of errors) console.error(`DOC CLAIM ERROR: ${error}`);
  process.exit(1);
}

if (process.argv[1] && resolve(process.argv[1]) === resolve(fileURLToPath(import.meta.url))) {
  await main();
}
