import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import {
  CONTROLS,
  MODES,
  THINKING_EFFORT,
  buildCatalog,
  catalogCacheKey,
  catalogDiagnostic,
  modelsOf,
  thinkingOptionsFor,
} from "../server/internal/catalog.ts";
import { PROVIDER_OPTION_KEYS } from "../server/internal/options.ts";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");

test("env list preserves order and prepends an unlisted configured model", () => {
  const models = modelsOf(
    { MINI_SWE_MODELS: "openai/one|One,openai/two|Two", MSWEA_MODEL_NAME: "openai/current" },
  );
  assert.deepEqual(models.map((m) => [m.id, m.label]), [
    ["openai/current", "openai/current"],
    ["openai/one", "One"],
    ["openai/two", "Two"],
  ]);
  assert.equal(models.filter((m) => m.isDefault).length, 1);
  assert.equal(models[0].isDefault, true);
});

test("configured default is the only model when no env list exists", () => {
  const fromEnv = modelsOf({ MSWEA_MODEL_NAME: "openai/env-model" });
  assert.deepEqual(fromEnv.map((m) => m.id), ["openai/env-model"]);
  assert.equal(fromEnv[0].label, "openai/env-model");
  const fromBridge = modelsOf({}, "openai/bridge-model");
  assert.deepEqual(fromBridge.map((m) => m.id), ["openai/bridge-model"]);
});

test("empty catalog is honest and diagnostic points to MINI_SWE_MODELS", () => {
  assert.deepEqual(modelsOf({}), []);
  const catalog = buildCatalog({ env: {} });
  assert.deepEqual(catalog.models, []);
  assert.equal(catalog.defaultModel, undefined);
  assert.match(catalogDiagnostic({}) ?? "", /MINI_SWE_MODELS/);
  assert.equal(catalogDiagnostic({ MSWEA_MODEL_NAME: "openai/something" }), undefined);
});

test("no retired hard-coded model id exists in the catalog or source", async () => {
  const source = await readFile(join(root, "server", "internal", "catalog.ts"), "utf8");
  assert.doesNotMatch(source, /glm-5\.3-flash/);
  const catalog = buildCatalog({ env: {} });
  assert.equal(JSON.stringify(catalog).includes("glm-5.3-flash"), false);
});

test("catalog cache key separates model-related environments", () => {
  const base = catalogCacheKey({ MINI_SWE_MODELS: "a", MSWEA_MODEL_NAME: "b", MINI_SWE_THINKING: "high" });
  assert.notEqual(base, catalogCacheKey({ MINI_SWE_MODELS: "x", MSWEA_MODEL_NAME: "b", MINI_SWE_THINKING: "high" }));
  assert.notEqual(base, catalogCacheKey({ MINI_SWE_MODELS: "a", MSWEA_MODEL_NAME: "y", MINI_SWE_THINKING: "high" }));
  assert.notEqual(base, catalogCacheKey({ MINI_SWE_MODELS: "a", MSWEA_MODEL_NAME: "b", MINI_SWE_THINKING: "low" }));
});

test("default thinking ladder is off/low/high/xhigh/max with high default and no medium", () => {
  const { options, defaultId } = thinkingOptionsFor({});
  assert.deepEqual(options.map((o) => o.id), ["off", "low", "high", "xhigh", "max"]);
  assert.equal(defaultId, "high");
  assert.equal(options.some((o) => o.id === "medium"), false);
  assert.equal(Object.hasOwn(THINKING_EFFORT, "off"), false);
  assert.equal(Object.hasOwn(THINKING_EFFORT, "medium"), false);
  assert.deepEqual(THINKING_EFFORT, { low: "low", high: "high", xhigh: "xhigh", max: "max" });
  assert.equal(options.filter((o) => o.isDefault).length, 1);
});

test("thinking env drops unknown ids and falls back to off when none are valid", () => {
  const custom = thinkingOptionsFor({ MINI_SWE_THINKING: "low,medium,max,bogus" });
  assert.deepEqual(custom.options.map((o) => o.id), ["low", "max"]);
  assert.equal(custom.defaultId, "low");
  const none = thinkingOptionsFor({ MINI_SWE_THINKING: "bogus,nope" });
  assert.deepEqual(none.options.map((o) => o.id), ["off"]);
  assert.equal(none.defaultId, "off");
  const off = thinkingOptionsFor({ MINI_SWE_THINKING: "off" });
  assert.equal(off.defaultId, "off");
});

test("modes expose explicit permission tiers and unattended flags", () => {
  const confirm = MODES.find((m) => m.id === "confirm");
  const yolo = MODES.find((m) => m.id === "yolo");
  assert.equal(confirm.permissionTier, "moderate");
  assert.equal(confirm.isUnattended, false);
  assert.equal(yolo.permissionTier, "dangerous");
  assert.equal(yolo.isUnattended, true);
});

test("controls cover exactly the four live select keys with string defaults", () => {
  assert.deepEqual(CONTROLS.map((c) => c.key), ["costLimit", "stepLimit", "commandTimeout", "wallTimeLimit"]);
  for (const control of CONTROLS) {
    assert.equal(control.type, "select");
    assert.equal(typeof control.defaultValue, "string");
    assert.ok(PROVIDER_OPTION_KEYS.includes(control.key));
    assert.ok(control.choices.some((choice) => choice.value === control.defaultValue));
  }
  assert.deepEqual(CONTROLS.find((c) => c.key === "costLimit").choices.map((c) => c.value), ["0", "1", "3", "10", "50"]);
  assert.deepEqual(CONTROLS.find((c) => c.key === "stepLimit").choices.map((c) => c.value), ["0", "25", "50", "250"]);
  assert.deepEqual(CONTROLS.find((c) => c.key === "commandTimeout").choices.map((c) => c.value), ["30", "120", "600"]);
  assert.deepEqual(CONTROLS.find((c) => c.key === "wallTimeLimit").choices.map((c) => c.value), ["0", "300", "900", "3600"]);
});
