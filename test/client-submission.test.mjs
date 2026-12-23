import assert from "node:assert/strict";
import { readdir, readFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { submissionPresentation, submissionSchema } from "../shared/submission.ts";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");

test("submission schema accepts valid data and rejects malformed data", () => {
  assert.equal(submissionSchema.safeParse({ text: "done", exitStatus: "Submitted" }).success, true);
  assert.equal(submissionSchema.safeParse({ text: "", exitStatus: "LimitsExceeded" }).success, true);
  for (const bad of [{}, { text: 1, exitStatus: "Submitted" }, { text: "x" }, { text: "x", exitStatus: "Submitted", extra: true }]) {
    assert.equal(submissionSchema.safeParse(bad).success, false, JSON.stringify(bad));
  }
});

test("submission presentation covers success, non-success and empty output", () => {
  assert.deepEqual(submissionPresentation({ text: " done\n", exitStatus: "Submitted" }), {
    submitted: true,
    heading: "Submitted",
    body: "done",
    tone: "success",
  });
  assert.deepEqual(submissionPresentation({ text: "", exitStatus: "RepeatedFormatError" }), {
    submitted: false,
    heading: "RepeatedFormatError",
    body: "(no final output)",
    tone: "non-success",
  });
  assert.deepEqual(submissionPresentation({ text: "   ", exitStatus: "Submitted" }), {
    submitted: true,
    heading: "Submitted",
    body: "(no final output)",
    tone: "success",
  });
  assert.equal(submissionPresentation({ text: "x", exitStatus: "" }).heading, "Finished");
});

test("client code uses React Native primitives only and registers version 1", async () => {
  const clientDir = join(root, "client");
  const files = await readdir(clientDir);
  assert.ok(files.length > 0);
  const forbidden = [
    /<div\b/i,
    /<span\b/i,
    /<p\b/i,
    /\bclassName\s*=/,
    /\bdocument\./,
    /\bwindow\./,
    /dangerouslySetInnerHTML/,
    /\binnerHTML\b/,
  ];
  for (const file of files) {
    const source = await readFile(join(clientDir, file), "utf8");
    for (const pattern of forbidden) assert.equal(pattern.test(source), false, `${file} matched ${pattern}`);
    assert.match(source, /from "react-native"/);
    assert.doesNotMatch(source, /from "@getpaseo\/plugin\/server/);
  }
  const index = await readFile(join(root, "index.client.tsx"), "utf8");
  assert.match(index, /kind:\s*"mini-submission"/);
  assert.match(index, /version:\s*1/);
  assert.match(index, /schema:\s*submissionSchema/);
  assert.match(index, /Component:\s*Submission/);
});
