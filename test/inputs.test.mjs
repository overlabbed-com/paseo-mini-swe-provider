import assert from "node:assert/strict";
import { test } from "node:test";
import { preparePrompt, renderContentPart } from "../server/internal/inputs.ts";

function codeOf(fn) {
  try {
    fn();
  } catch (error) {
    return error.code;
  }
  assert.fail("expected error");
}

const PNG = "aGVsbG8=";

test("text parts keep order, blank-line separation and verbatim text attachments", () => {
  const prepared = preparePrompt([
    { type: "text", text: "human first" },
    { type: "text", mimeType: "text/plain", text: "attachment text\nline 2" },
    { type: "text", text: "last part" },
  ]);
  assert.equal(prepared.modelText, "human first\n\nattachment text\nline 2\n\nlast part");
  assert.equal(prepared.rowText, prepared.modelText);
  assert.deepEqual(prepared.images, []);
});

test("images become data URLs, timeline row has markers and no base64", () => {
  const prepared = preparePrompt([
    { type: "text", text: "look" },
    { type: "image", mimeType: "image/png", data: PNG },
  ]);
  assert.equal(prepared.modelText, "look");
  assert.deepEqual(prepared.images, [{ mimeType: "image/png", data: PNG }]);
  assert.equal(prepared.rowText, "look\n[image: image/png]");
  assert.equal(prepared.rowText.includes(PNG), false);
});

test("image-only prompt gets placeholder for model and row", () => {
  const prepared = preparePrompt([{ type: "image", mimeType: "image/jpeg", data: PNG }]);
  assert.equal(prepared.modelText, "(image)");
  assert.match(prepared.rowText, /^\(image\)/);
  assert.match(prepared.rowText, /\[image: image\/jpeg\]/);
});

test("malformed images fail before any model call", () => {
  for (const bad of [
    { type: "image", mimeType: "image/svg+xml", data: PNG },
    { type: "image", mimeType: "image/png", data: "" },
    { type: "image", mimeType: "image/png", data: "not base64!!" },
    { type: "image", mimeType: "image/png" },
  ]) {
    assert.equal(codeOf(() => preparePrompt([bad])), "INVALID_ATTACHMENT", JSON.stringify(bad));
  }
});

test("PR and issue attachments render identifier, title, URL and body", () => {
  const pr = renderContentPart({
    type: "github_pr",
    mimeType: "application/github-pr",
    number: 42,
    title: "Add feature",
    url: "https://github.com/org/repo/pull/42",
    body: "PR body",
    baseRefName: "main",
    headRefName: "feature",
  });
  assert.equal(
    pr,
    "## Pull request #42: Add feature\nURL: https://github.com/org/repo/pull/42\nBase: main\nHead: feature\n\nPR body",
  );
  const forge = renderContentPart({
    type: "forge_change_request",
    mimeType: "application/paseo-forge-change-request",
    number: 7,
    title: "Forge MR",
    url: "https://forge/mr/7",
    body: null,
  });
  assert.match(forge, /## Pull request #7: Forge MR/);
  assert.match(forge, /\(no body\)/);
  const issue = renderContentPart({
    type: "github_issue",
    mimeType: "application/github-issue",
    number: 3,
    title: "Bug",
    url: "https://github.com/org/repo/issues/3",
    body: "Steps",
  });
  assert.equal(issue, "## Issue #3: Bug\nURL: https://github.com/org/repo/issues/3\n\nSteps");
  const forgeIssue = renderContentPart({
    type: "forge_issue",
    mimeType: "application/paseo-forge-issue",
    number: 4,
    title: "Forge bug",
    url: "https://forge/issues/4",
  });
  assert.match(forgeIssue, /## Issue #4: Forge bug/);
  assert.match(forgeIssue, /\(no body\)/);
});

test("review attachment renders path, line, side, comment and hunk context", () => {
  const text = renderContentPart({
    type: "review",
    mimeType: "application/paseo-review",
    cwd: "/repo",
    mode: "base",
    baseRef: "origin/main",
    comments: [
      {
        filePath: "src/a.ts",
        side: "new",
        lineNumber: 12,
        body: "Please rename this",
        context: {
          hunkHeader: "@@ -10,3 +10,3 @@",
          targetLine: { oldLineNumber: 10, newLineNumber: 12, type: "add", content: "const x = 1;" },
          lines: [
            { oldLineNumber: 9, newLineNumber: 9, type: "context", content: "const y = 0;" },
            { oldLineNumber: 10, newLineNumber: null, type: "remove", content: "const x = 0;" },
            { oldLineNumber: null, newLineNumber: 12, type: "add", content: "const x = 1;" },
          ],
        },
      },
    ],
  });
  assert.match(text, /## Code review \(base, base: origin\/main\)/);
  assert.match(text, /src\/a\.ts:12 \(new\)/);
  assert.match(text, /Comment: Please rename this/);
  assert.match(text, /@@ -10,3 \+10,3 @@/);
  assert.match(text, /\+const x = 1;/);
  assert.match(text, /-const x = 0;/);
  assert.match(text, / const y = 0;/);
  const defaultBase = renderContentPart({
    type: "review",
    mimeType: "application/paseo-review",
    cwd: "/repo",
    mode: "uncommitted",
    comments: [],
  });
  assert.equal(defaultBase, "## Code review (uncommitted, base: current)");
});

test("uploaded file references absolute path and does not claim to read it", () => {
  const text = renderContentPart(
    {
      type: "uploaded_file",
      id: "f1",
      fileName: "notes.txt",
      mimeType: "text/plain",
      size: 12,
      path: "notes.txt",
    },
    "/work/session",
  );
  assert.equal(text, "[uploaded file] notes.txt (text/plain, 12 bytes) at /work/session/notes.txt");
  assert.doesNotMatch(text, /read|contents:/i);
});

test("unknown attachment types and empty prompts are rejected", () => {
  assert.equal(
    codeOf(() => preparePrompt([{ type: "mystery_attachment", value: 1 }])),
    "INVALID_ATTACHMENT",
  );
  let attachmentError;
  try {
    preparePrompt([{ type: "mystery_attachment", secret: "do-not-echo" }]);
  } catch (error) {
    attachmentError = error;
  }
  assert.ok(attachmentError);
  assert.equal(attachmentError.code, "INVALID_ATTACHMENT");
  assert.equal(attachmentError.message.includes("mystery_attachment"), false);
  assert.equal(attachmentError.message.includes("do-not-echo"), false);
  assert.equal(codeOf(() => preparePrompt([])), "EMPTY_PROMPT");
  assert.equal(codeOf(() => preparePrompt([{ type: "text", text: "   " }])), "EMPTY_PROMPT");
  const attachmentsInOrder = preparePrompt([
    { type: "text", text: "intro" },
    {
      type: "github_issue",
      mimeType: "application/github-issue",
      number: 1,
      title: "t",
      url: "u",
      body: "b",
    },
  ]);
  assert.match(attachmentsInOrder.modelText, /^intro\n\n## Issue #1: t/);
});
