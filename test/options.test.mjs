import assert from "node:assert/strict";
import { test } from "node:test";
import {
  CONTROL_KEYS,
  LIVE_OPTION_KEYS,
  OPEN_ONLY_OPTION_KEYS,
  PROVIDER_OPTION_KEYS,
  applyProviderOptionChanges,
  collectSecretValues,
  committedProviderOptions,
  defaultOptionValues,
  redactText,
  redactValue,
  validateProviderOptions,
} from "../server/internal/options.ts";

function codeOf(fn) {
  try {
    fn();
  } catch (error) {
    return error.code;
  }
  assert.fail("expected an error");
}

test("defaults cover all keys with documented values", () => {
  const values = defaultOptionValues("python3");
  assert.equal(values.python, "python3");
  assert.equal(values.apiBase, null);
  assert.deepEqual(values.modelKwargs, {});
  assert.equal(values.modelClass, "litellm");
  assert.equal(values.costTracking, "ignore_errors");
  assert.deepEqual(values.whitelist, []);
  assert.equal(values.repoMap, "auto");
  assert.equal(values.contextClass, "compact");
  assert.equal(values.contextWindow, null);
  assert.equal(values.compactThreshold, 0.9);
  assert.equal(values.keepRatio, 0.5);
  assert.equal(values.costLimit, 3);
  assert.equal(values.stepLimit, 0);
  assert.equal(values.wallTimeLimit, 0);
  assert.equal(values.commandTimeout, 120);
  assert.equal(values.trajectoryPath, null);
  assert.deepEqual(Object.keys(values), [...PROVIDER_OPTION_KEYS]);
});

test("all option families accept valid values, numeric strings included", () => {
  const values = validateProviderOptions(
    {
      python: "/venv/bin/python",
      apiBase: "https://gateway.example/v1",
      modelKwargs: { temperature: "0.2", max_tokens: 100 },
      modelClass: "litellm_textbased",
      costTracking: "default",
      whitelist: ["^echo ", "^ls\\b"],
      repoMap: "off",
      contextClass: "truncate",
      contextWindow: "4096",
      compactThreshold: "0.75",
      keepRatio: "0.4",
      costLimit: "10",
      stepLimit: "25",
      wallTimeLimit: "300",
      commandTimeout: "600",
      trajectoryPath: "/tmp/traj.json",
    },
    "python3",
  );
  assert.equal(values.apiBase, "https://gateway.example/v1");
  assert.equal(values.modelKwargs.max_tokens, 100);
  assert.equal(values.contextWindow, 4096);
  assert.equal(values.compactThreshold, 0.75);
  assert.equal(values.keepRatio, 0.4);
  assert.equal(values.costLimit, 10);
  assert.equal(values.stepLimit, 25);
  assert.equal(values.wallTimeLimit, 300);
  assert.equal(values.commandTimeout, 600);
  const committed = committedProviderOptions(values);
  for (const key of CONTROL_KEYS) assert.equal(typeof committed[key], "string");
  assert.equal(committed.stepLimit, "25");
  assert.equal(committed.contextWindow, 4096);
  assert.equal(committed.whitelist.length, 2);
});

test("unknown keys and wrong types fail naming the key without echoing secrets", () => {
  assert.equal(codeOf(() => validateProviderOptions({ stepLimt: 5 })), "INVALID_OPTION");
  assert.match((() => { try { validateProviderOptions({ stepLimt: 5 }); } catch (e) { return e.message; } })(), /stepLimt/);
  for (const bad of [
    { stepLimit: "five" },
    { costLimit: {} },
    { whitelist: "echo" },
    { modelKwargs: [] },
    { contextClass: "greedy" },
    { modelClass: "other" },
    { costTracking: "loose" },
    { repoMap: "maybe" },
    { apiBase: "ftp://gateway/v1" },
    { contextWindow: 0 },
    { contextWindow: 1.5 },
    { compactThreshold: 1 },
    { compactThreshold: 0 },
    { keepRatio: 0 },
    { keepRatio: 1.1 },
    { costLimit: -1 },
    { stepLimit: -1 },
    { stepLimit: 1.5 },
    { wallTimeLimit: -2 },
    { commandTimeout: 0 },
    { trajectoryPath: 12 },
  ]) {
    assert.equal(codeOf(() => validateProviderOptions(bad)), "INVALID_OPTION", JSON.stringify(bad));
  }
  assert.equal(validateProviderOptions({ costLimit: 0, stepLimit: 0, wallTimeLimit: 0, commandTimeout: 1, contextWindow: 1, compactThreshold: 0.01, keepRatio: 1 }).costLimit, 0);
});

test("invalid whitelist regex is rejected naming the pattern", () => {
  try {
    validateProviderOptions({ whitelist: ["^ok", "("] });
    assert.fail("expected invalid whitelist");
  } catch (error) {
    assert.equal(error.code, "INVALID_WHITELIST");
    assert.match(error.message, /\(/);
  }
  try {
    validateProviderOptions({ whitelist: ["   "] });
    assert.fail("expected empty whitelist rejection");
  } catch (error) {
    assert.equal(error.code, "INVALID_WHITELIST");
  }
});

test("nested credential-shaped and routing/header overrides are rejected", () => {
  const sentinel = "sk-header-SENTINEL-123456";
  for (const raw of [
    { modelKwargs: { extra_headers: { "X-Api-Key": sentinel } } },
    { modelKwargs: { headers: { Authorization: `Bearer ${sentinel}` } } },
    { modelKwargs: { aws_access_key_id: "AKIA-SENTINEL" } },
    { modelKwargs: { aws_secret_access_key: sentinel } },
    { modelKwargs: { private_key: sentinel } },
    { modelKwargs: { nested: { github_pat: sentinel } } },
    { modelKwargs: { api_base: "https://evil.example/v1" } },
    { modelKwargs: { base_url: "https://evil.example/v1" } },
    { modelKwargs: { custom_llm_provider: "openrouter" } },
  ]) {
    try {
      validateProviderOptions(raw);
      assert.fail(`expected rejection: ${Object.keys(raw.modelKwargs).join(",")}`);
    } catch (error) {
      assert.equal(error.code, "INVALID_OPTION");
      assert.equal(error.message.includes(sentinel), false);
      assert.equal(error.message.includes("AKIA-SENTINEL"), false);
    }
  }
  assert.equal(validateProviderOptions({ modelKwargs: { temperature: 0.2, max_tokens: 100 } }).modelKwargs.max_tokens, 100);
});

test("apiBase refuses embedded credentials and credential-bearing query parameters", () => {
  for (const url of [
    "https://user:pass@gateway.example/v1",
    "https://token@gateway.example/v1",
    "https://gateway.example/v1?api_key=secret",
    "https://gateway.example/v1?access_token=secret",
    "https://gateway.example/v1?signature=abc",
    "https://gateway.example/v1?x-auth=secret",
    "https://gateway.example/v1?X-Amz-Signature=abc",
    "https://gateway.example/v1?xAuth=secret",
    "https://gateway.example/v1?xSignature=abc",
    "https://gateway.example/v1?authSignature=abc",
  ]) {
    try {
      validateProviderOptions({ apiBase: url });
      assert.fail(`expected apiBase rejection: ${url}`);
    } catch (error) {
      assert.equal(error.code, "INVALID_OPTION");
      assert.equal(error.message.includes("secret"), false);
    }
  }
  assert.equal(
    validateProviderOptions({ apiBase: "https://gateway.example/v1?api-version=2024-10-01" }).apiBase,
    "https://gateway.example/v1?api-version=2024-10-01",
  );
});

test("open-only equality is deep and python null resets to the launch command", () => {
  const current = validateProviderOptions(
    { modelKwargs: { temperature: 0.2 }, whitelist: ["^ls"], apiBase: "https://gateway.example/v1", python: "/custom/python" },
  );
  const same = applyProviderOptionChanges(current, { modelKwargs: { temperature: 0.2 }, apiBase: "https://gateway.example/v1" }, "python3");
  assert.deepEqual(same.changed, {});
  assert.equal(
    codeOf(() => applyProviderOptionChanges(current, { modelKwargs: { temperature: 0.3 } }, "python3")),
    "OPTION_NOT_LIVE",
  );
  assert.equal(
    codeOf(() => applyProviderOptionChanges(current, { python: null }, "launch-python")),
    "OPTION_NOT_LIVE",
  );
  const reset = applyProviderOptionChanges(validateProviderOptions({}, "launch-python"), { python: null }, "launch-python");
  assert.deepEqual(reset.changed, {});
  assert.equal(reset.values.python, "launch-python");
});

test("secret-shaped option keys are refused and never echoed", () => {
  const sentinel = "sk-super-secret-sentinel-999";
  for (const raw of [
    { apiKey: sentinel },
    { OPENAI_API_KEY: sentinel },
    { modelKwargs: { api_key: sentinel } },
    { modelKwargs: { nested: { access_token: sentinel } } },
  ]) {
    try {
      validateProviderOptions(raw);
      assert.fail(`expected rejection for ${JSON.stringify(Object.keys(raw))}`);
    } catch (error) {
      assert.equal(error.code, "INVALID_OPTION");
      assert.equal(error.message.includes(sentinel), false);
    }
  }
});

test("configure enforces live vs open-only, null defaults and atomic rejection", () => {
  const current = validateProviderOptions({ stepLimit: 5, costLimit: 10, apiBase: "http://gateway/v1" });
  const live = applyProviderOptionChanges(current, { stepLimit: "25", costLimit: 1, whitelist: ["^ls "], trajectoryPath: "/tmp/t.json" });
  assert.deepEqual(Object.keys(live.changed).sort(), ["costLimit", "stepLimit", "trajectoryPath", "whitelist"]);
  assert.equal(live.values.stepLimit, 25);
  assert.equal(codeOf(() => applyProviderOptionChanges(current, { stepLimit: 25, apiBase: "http://other/v1" })), "OPTION_NOT_LIVE");
  const sameOpenOnly = applyProviderOptionChanges(current, { apiBase: "http://gateway/v1" });
  assert.deepEqual(sameOpenOnly.changed, {});
  assert.equal(codeOf(() => applyProviderOptionChanges(current, { apiBase: null })), "OPTION_NOT_LIVE");
  const openOnlyNull = applyProviderOptionChanges(validateProviderOptions({}), { apiBase: null });
  assert.deepEqual(openOnlyNull.changed, {});
  assert.equal(openOnlyNull.values.apiBase, null);
  assert.equal(codeOf(() => applyProviderOptionChanges({ ...current, modelClass: "deterministic" }, { modelClass: null })), "OPTION_NOT_LIVE");
  const liveNull = applyProviderOptionChanges(current, { stepLimit: null, costLimit: null, whitelist: null, trajectoryPath: "" });
  assert.equal(liveNull.values.stepLimit, 0);
  assert.equal(liveNull.values.costLimit, 3);
  assert.deepEqual(liveNull.values.whitelist, []);
  assert.equal(liveNull.values.trajectoryPath, null);
  assert.equal(codeOf(() => applyProviderOptionChanges(current, { unknown: 1 })), "INVALID_OPTION");
  assert.deepEqual(LIVE_OPTION_KEYS, ["whitelist", "costLimit", "stepLimit", "wallTimeLimit", "commandTimeout", "trajectoryPath"]);
  assert.equal(OPEN_ONLY_OPTION_KEYS.length + LIVE_OPTION_KEYS.length, PROVIDER_OPTION_KEYS.length);
});

test("secret redaction covers env values and recursive event objects", () => {
  const env = {
    OPENAI_API_KEY: "sentinel-value-abc",
    GITHUB_TOKEN: "ghp-sentinel-token",
    MY_SECRET: "top-secret-value",
    DB_PASSWORD: "super-password",
    MAX_TOKENS: "1024",
    PATH: "/usr/bin",
  };
  const secrets = collectSecretValues(env);
  assert.equal(secrets.includes("1024"), false);
  assert.equal(secrets.length, 4);
  const text = redactText("failed with sentinel-value-abc and top-secret-value", secrets);
  assert.equal(text.includes("sentinel-value-abc"), false);
  assert.equal(text.includes("top-secret-value"), false);
  const object = redactValue({ message: "bad sentinel-value-abc", nested: ["ghp-sentinel-token", 42, null] }, secrets);
  assert.deepEqual(object, { message: "bad [redacted]", nested: ["[redacted]", 42, null] });
});

test("secret names cover PAT/pass/credential shapes without treating PATH or PWD as secrets", () => {
  const env = {
    GITHUB_PAT: "ghp-sentinel-pat-value",
    DB_PASS: "db-pass-sentinel",
    AWS_SECRET_ACCESS_KEY: "aws-secret-sentinel",
    GOOGLE_APPLICATION_CREDENTIALS: "/path/to/credential.json",
    OPENAI_API_KEY: "api-key-sentinel",
    MY_KEY: "my-key-sentinel",
    SIGNING_KEY: "signing-key-sentinel",
    MONKEY: "benign-monkey-value",
    PATH: "/usr/bin:/bin",
    PWD: "/work/directory",
    MAX_TOKENS: "1024",
  };
  const secrets = collectSecretValues(env);
  assert.equal(secrets.includes(env.GITHUB_PAT), true);
  assert.equal(secrets.includes(env.DB_PASS), true);
  assert.equal(secrets.includes(env.AWS_SECRET_ACCESS_KEY), true);
  assert.equal(secrets.includes(env.GOOGLE_APPLICATION_CREDENTIALS), true);
  assert.equal(secrets.includes(env.MY_KEY), true);
  assert.equal(secrets.includes(env.SIGNING_KEY), true);
  assert.equal(secrets.includes(env.MONKEY), false);
  assert.equal(secrets.includes(env.PATH), false);
  assert.equal(secrets.includes(env.PWD), false);
  assert.equal(secrets.includes(env.MAX_TOKENS), false);
});

test("redaction replaces longest overlapping secrets first", () => {
  assert.equal(redactText("abcdefgh", ["abcd", "abcdefgh"]), "[redacted]");
  assert.equal(redactText("abcdabcdefgh", ["abcd", "abcdefgh"]), "[redacted][redacted]");
  assert.equal(redactText("abcdabcdefgh", ["abcd", "abcdefgh"]).includes("efgh"), false);
  assert.equal(redactText("prefix sk-live-12345 suffix", ["sk-live", "sk-live-12345"]), "prefix [redacted] suffix");
});
