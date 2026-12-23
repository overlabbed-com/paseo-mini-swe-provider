import assert from "node:assert/strict";
import { chmod, mkdir, mkdtemp, readdir, readFile, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, relative } from "node:path";
import { beforeEach, test } from "node:test";
import {
  archiveSession,
  filenameFor,
  listSessions,
  pathFor,
  readStoredSession,
  saveSession,
  storeDir,
  titleFromText,
  toPersistence,
  validatePersistence,
} from "../server/internal/store.ts";

let home;
let counter = 0;

beforeEach(async () => {
  home = await mkdtemp(join(tmpdir(), "mini-store-test-"));
  process.env.PASEO_HOME = home;
  counter = 0;
});

function record(overrides = {}) {
  counter += 1;
  return {
    v: 2,
    sessionId: overrides.sessionId ?? `session-${counter}`,
    cwd: overrides.cwd ?? "/work/a",
    title: overrides.title ?? `Session ${counter}`,
    archived: overrides.archived ?? false,
    mini: overrides.mini ?? {
      messages: [{ role: "system", content: "s" }, { role: "user", content: "hi" }],
      cost: 0.5,
      nCalls: 1,
      exitStatus: "Submitted",
      submission: "done",
      context: { contextClass: "compact", start: 2, n_compactions: 0 },
    },
    turns: overrides.turns ?? [],
    updatedAt: overrides.updatedAt ?? "2026-12-22T23:00:00.000Z",
    ...overrides,
  };
}

test("store path is owner-only and session files are private", async () => {
  const rec = record();
  await saveSession(rec);
  const dir = storeDir();
  assert.equal(dir, join(home, "plugin-data", "mini-swe-provider", "sessions"));
  const dirMode = (await stat(dir)).mode & 0o777;
  assert.equal(dirMode, 0o700);
  const filePath = pathFor(rec.sessionId);
  assert.ok(filePath.startsWith(`${dir}/`));
  assert.equal((await stat(filePath)).mode & 0o777, 0o600);
  const loaded = await readStoredSession(rec.sessionId);
  assert.equal(loaded.sessionId, rec.sessionId);
  assert.equal(loaded.v, 2);
});

test("traversal ids stay inside the store and distinct ids never collide", () => {
  for (const id of ["../../etc/passwd", "a/b", "a_b", "..", "", "x".repeat(200), "é/雪"]) {
    const file = pathFor(id);
    assert.equal(file.startsWith(`${storeDir()}/`), true, id);
    const name = relative(storeDir(), file);
    assert.equal(name.includes("/"), false, id);
    assert.equal(name.includes("\\"), false, id);
  }
  assert.notEqual(filenameFor("a/b"), filenameFor("a_b"));
  assert.notEqual(filenameFor("../../etc/passwd"), filenameFor("etc_passwd"));
  assert.equal(filenameFor("a/b").length <= 24 + 1 + 64 + 5, true);
});

test("save is atomic, serializes concurrent snapshots and never lists temp files", async () => {
  const rec = record({ sessionId: "same-id", updatedAt: "2026-12-22T23:00:00.000Z" });
  await saveSession(rec);
  const dir = storeDir();
  await writeFile(join(dir, ".partial.json.tmp"), "{broken", "utf8");
  await writeFile(join(dir, ".partial.json"), "{broken", "utf8");
  const rows = await listSessions();
  assert.equal(rows.length, 1);
  assert.equal(rows[0].persistence.data.sessionId, "same-id");
  for (const name of [".partial.json.tmp", ".partial.json"]) {
    const { unlink } = await import("node:fs/promises");
    await unlink(join(dir, name));
  }
  const first = { ...rec, title: "first", updatedAt: "2026-12-22T23:01:00.000Z" };
  const second = { ...rec, title: "second", updatedAt: "2026-12-22T23:02:00.000Z" };
  const third = { ...rec, title: "third", updatedAt: "2026-12-22T23:03:00.000Z" };
  await Promise.all([saveSession(first), saveSession(second), saveSession(third)]);
  const loaded = await readStoredSession("same-id");
  assert.equal(loaded.title, "third");
  assert.equal(loaded.v, 2);
  const names = await readdir(dir);
  assert.equal(names.some((name) => name.endsWith(".tmp")), false);
});

test("corrupt records are skipped and listing filters/sorts/limits", async () => {
  const a = record({ sessionId: "a", cwd: "/work/a", title: "Alpha Fix", updatedAt: "2026-12-22T23:01:00.000Z" });
  const b = record({ sessionId: "b", cwd: "/work/b", title: "Beta Fix", updatedAt: "2026-12-22T23:03:00.000Z" });
  const c = record({ sessionId: "c", cwd: "/work/a", title: "Gamma fix", updatedAt: "2026-12-22T23:02:00.000Z" });
  await Promise.all([saveSession(a), saveSession(b), saveSession(c)]);
  const dir = storeDir();
  await writeFile(join(dir, "broken.json"), "{not json", "utf8");
  const all = await listSessions();
  assert.deepEqual(all.map((row) => row.persistence.data.sessionId), ["b", "c", "a"]);
  const inA = await listSessions(undefined, "/work/a");
  assert.deepEqual(inA.map((row) => row.persistence.data.sessionId), ["c", "a"]);
  const fixed = await listSessions("FIX", undefined);
  assert.deepEqual(fixed.map((row) => row.persistence.data.sessionId), ["b", "c", "a"]);
  const limited = await listSessions("fix", "/work/a", 1);
  assert.deepEqual(limited.map((row) => row.persistence.data.sessionId), ["c"]);
  assert.equal(limited[0].persistence.version, 2);
  assert.match(limited[0].description, /2 messages/);
  assert.equal(JSON.stringify(limited[0]).includes("hi"), true); // resumable persistence includes stored messages
  assert.equal(limited[0].title, "Gamma fix");
});

test("archive hides a session and unarchive restores it persistently", async () => {
  const rec = record({ sessionId: "arch", title: "Archive me" });
  await saveSession(rec);
  const archived = await archiveSession(toPersistence(rec), true);
  assert.equal(archived.persistence.data.archived, true);
  assert.deepEqual(await listSessions(), []);
  assert.equal((await readStoredSession("arch")).archived, true);
  const restored = await archiveSession(archived.persistence, false);
  assert.equal(restored.persistence.data.archived, false);
  const rows = await listSessions();
  assert.equal(rows.length, 1);
  assert.equal(rows[0].persistence.data.sessionId, "arch");
});

test("legacy v1 records map in memory for listing and are not rewritten", async () => {
  const dir = storeDir();
  await mkdir(dir, { recursive: true });
  const legacy = {
    version: 1,
    cwd: "/legacy/work",
    title: "Legacy title",
    updatedAt: "2026-12-01T00:00:00.000Z",
    exitStatus: "Submitted",
    submission: "legacy output",
    messages: 3,
    cost: 1.25,
    data: {
      messages: [
        { role: "system", content: "s" },
        { role: "user", content: "## Repository map\n...\n---\nlegacy human prompt" },
        { role: "assistant", content: "done" },
      ],
      cost: 1.25,
      nCalls: 2,
      exitStatus: "Submitted",
      submission: "legacy output",
    },
  };
  const legacyPath = join(dir, "legacy-file.json");
  const legacyRaw = JSON.stringify(legacy);
  await writeFile(legacyPath, legacyRaw, "utf8");
  await writeFile(join(dir, "bad-legacy.json"), JSON.stringify({ version: 1, cwd: "/x", data: { messages: "nope" } }), "utf8");
  const rows = await listSessions();
  assert.equal(rows.length, 1);
  const mapped = rows[0].persistence.data;
  assert.equal(rows[0].persistence.version, 2);
  assert.equal(mapped.v, 2);
  assert.equal(mapped.sessionId, "legacy-file");
  assert.equal(mapped.turns.length, 1);
  assert.equal(mapped.turns[0].userIndex, 1);
  assert.equal(mapped.turns[0].userText, "legacy human prompt");
  assert.equal(mapped.mini.nCalls, 2);
  assert.equal(await readFile(legacyPath, "utf8"), legacyRaw);
});

test("persistence validation rejects unsupported versions and malformed shapes", () => {
  const rec = record();
  assert.equal(validatePersistence(toPersistence(rec)).sessionId, rec.sessionId);
  assert.throws(() => validatePersistence({ version: 99, data: {} }), (error) => error.code === "UNSUPPORTED_PERSISTENCE");
  assert.throws(() => validatePersistence({ version: 2, data: { v: 1 } }), (error) => error.code === "UNSUPPORTED_PERSISTENCE");
  assert.throws(() => validatePersistence({ version: 2, data: { ...rec, mini: { messages: "bad" } } }), (error) => error.code === "UNSUPPORTED_PERSISTENCE");
  assert.equal(validatePersistence(undefined), undefined);
});

test("title derivation uses first line and fallback", () => {
  assert.equal(titleFromText("  First line\nsecond"), "First line");
  assert.equal(titleFromText("   \n"), "mini-swe-agent session");
  assert.equal(titleFromText("x".repeat(200)).length, 120);
});

test("archive read-modify-write is serialized with an in-flight save", async () => {
  const old = record({
    sessionId: "race",
    mini: { messages: [{ role: "system", content: "s" }, { role: "user", content: "old" }], cost: 0, nCalls: 0, exitStatus: "", submission: "", context: {} },
  });
  await saveSession(old);
  const freshMessages = Array.from({ length: 60 }, (_, index) => ({ role: "user", content: `fresh-${index}` }));
  const fresh = {
    ...old,
    title: "fresh title",
    updatedAt: "2026-12-23T00:30:00.000Z",
    mini: { ...old.mini, messages: freshMessages },
    turns: [],
  };
  const pendingSave = saveSession(fresh);
  const pendingArchive = archiveSession(toPersistence(old), true);
  await Promise.all([pendingSave, pendingArchive]);
  const archived = await readStoredSession("race");
  assert.equal(archived.archived, true);
  assert.equal(archived.title, "fresh title");
  assert.equal(archived.mini.messages.length, 60);
  assert.deepEqual(await listSessions(), []);
  await archiveSession(toPersistence(archived), false);
  const restored = await listSessions();
  assert.equal(restored.length, 1);
  assert.equal(restored[0].persistence.data.mini.messages.length, 60);
});

test("legacy v1 archive and unarchive do not duplicate or rewrite the legacy file", async () => {
  const dir = storeDir();
  await mkdir(dir, { recursive: true });
  const legacy = {
    version: 1,
    cwd: "/legacy/archive",
    title: "Legacy archive",
    updatedAt: "2026-12-01T00:00:00.000Z",
    data: {
      messages: [
        { role: "system", content: "s" },
        { role: "user", content: "legacy prompt" },
        { role: "exit", content: "done", extra: { exit_status: "Submitted", submission: "done" } },
      ],
      cost: 0.1,
      nCalls: 1,
      exitStatus: "Submitted",
      submission: "done",
    },
  };
  const legacyPath = join(dir, "legacy-archive-file.json");
  const legacyRaw = JSON.stringify(legacy);
  await writeFile(legacyPath, legacyRaw, "utf8");
  const listed = await listSessions();
  assert.equal(listed.length, 1);
  const persistence = listed[0].persistence;
  assert.equal(persistence.data.sessionId, "legacy-archive-file");
  await archiveSession(persistence, true);
  assert.deepEqual(await listSessions(), []);
  assert.equal(await readFile(legacyPath, "utf8"), legacyRaw);
  await archiveSession(persistence, false);
  const restored = await listSessions();
  assert.equal(restored.length, 1);
  assert.equal(restored[0].persistence.data.sessionId, "legacy-archive-file");
  assert.equal(restored[0].persistence.data.archived, false);
  assert.equal(await readFile(legacyPath, "utf8"), legacyRaw);
});

test("session ids with a leading dot are listed and path-safe", async () => {
  const dot = record({ sessionId: ".hidden-id", title: "Hidden id" });
  await saveSession(dot);
  assert.equal(filenameFor(".hidden-id").startsWith("."), false);
  const listed = await listSessions();
  assert.equal(listed.some((row) => row.persistence.data.sessionId === ".hidden-id"), true);
  assert.equal((await readStoredSession(".hidden-id")).title, "Hidden id");
});
