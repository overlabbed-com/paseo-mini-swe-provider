# Implementation blueprint — repository layout, tests and handoff

Companion to `design.md` and `bridge-protocol-v2.md`. This is the concrete map a new session uses to start building without re-deriving the analysis.

## Repository layout (target)

```
paseo-mini-swe-provider/
  LICENSE                          MIT (provider code)
  THIRD-PARTY-NOTICES.md           official mini-swe logo + MIT text (already committed)
  icon.svg                         official docs/assets/mini_square.svg (already committed)
  docs/assets/mini-swe-agent-banner.svg  official README hero (already committed)
  README.md                        user + developer docs (see docs outline below)
  OVERVIEW.md                      registry overview (no install commands/badges/changelogs)
  paseo-plugin.json                {id:"mini-swe-provider", name:"mini-swe-agent", description, requirements:{paseo:">=0.20.1"}}
  package.json/package-lock.json   scripts: gen:bridge, typecheck, test, test:bridge, test:mutants, check:coverage, check:docs, check, eval:offline, eval:live
  tsconfig.json
  index.server.ts                  server.registerProvider(createMiniSweProvider()); cleanup
  index.client.tsx                 client.addTimelineRenderer({kind:"mini-submission", version:1, schema, Component: Submission})
  server/provider.ts               registration, status/installation, connect, capability negotiation, dispatch, request.cancel
  server/internal/catalog.ts       models, modes, thinking, controls, cache key
  server/internal/options.ts       provider option schema, validation, defaults, live-key set, redaction helpers
  server/internal/bridge.ts        embedded bridge materialisation, spawn with wrap, NDJSON framing, close/kill, stderr scrub
  server/internal/bridge-source.ts generated from server/bridge/mini_bridge.py (npm run gen:bridge)
  server/internal/session.ts       Session state machine, prompt queue, turn lifecycle, permission, configure, interrupt, close
  server/internal/replay.ts        timeline derivation from persistence turns+messages; tool-result pairing
  server/internal/store.ts         atomic v2 store, list/search, archive, v1 map, path-safe file names
  server/internal/inputs.ts        image/attachment validation + rendering into prompt text/parts, user-row text
  server/internal/commands.ts      /compact, /status parsing and execution
  server/internal/timeline.ts      frame/item mapping, output bound/truncation, metrics/usage formatting
  server/bridge/mini_bridge.py     protocol v2 entry, Bridge loop, stdin reader, handshake, selftest CLI
  server/bridge/adapter.py         PaseoAgent, RecordingModel/Litellm subclass, ContainedEnvironment, ObservedContext, snapshot/restore
  server/bridge/repo_map.py        bounded repository map (ported from early bridge)
  server/bridge/prompts.py         system prompt base + repository map block + submission command
  client/submission.tsx            React Native plugin item renderer
  shared/...                       plain values/Zod schemas usable both runtimes (optional; compilation rules apply)
  test/*.test.mjs                  Node unit/contract tests (list below)
  test/bridge/                     Python unittest + end-to-end deterministic suites (list below)
  test/live/acceptance.mjs         opt-in live acceptance harness
  scripts/gen-bridge-source.mjs    source embed generator + check
  scripts/check-coverage.mjs       coverage matrix gate
  scripts/check-docs.mjs           docs/packaging/claims gate
  scripts/mutation-check.py        fail-closed mutation runner + selftest
  scripts/tests/mutants/*.json     mutant suites
  scripts/trajectory_analysis.py   trajectory/frame analyzer
  scripts/eval.py                  offline/live evaluation runner
  scripts/compare_eval.py          baseline comparison gate
  evals/tasks/*.json               fixed task suite
  evals/baselines/{offline,live}.json
  docs/seams.md                    Paseo→provider and provider→mini seam map with test ids
  docs/coverage-matrix.md          every capability/feature/option/command/timeline kind → test id + command
  docs/deployment.md               install/upgrade/rollback/verification runbook
  docs/experiments/0001-repo-map.md
  docs/improvements.md             prioritized backlog + recorded verdicts
  .github/workflows/test.yml       offline CI
  openspec/...                     this change + synced specs after archive
```

Runtime-import rules: client code imports only `@getpaseo/plugin`, `/client`, `/client/ui`, react, react-native, tanstack query, zod; server code never imports client/React; no DOM/HTML/className in client; modules live in `client/`, `server/`, `shared/`, or the entry files (root code modules other than entries are compile errors).

## Implementation order for the new session

1. Read `proposal.md`, `design.md`, `artifacts/seams-analysis.md`, `artifacts/bridge-protocol-v2.md`, `artifacts/implementation-blueprint.md`, the eight specs and `tasks.md`.
2. Run `openspec instructions apply --change build-paseo-mini-swe-provider --json` and work `tasks.md` top to bottom.
3. Confirm environment: Node 26 (`node --version`), Python venv with `mini-swe-agent==3.1.0` (reuse `~/.local/mini-swe/bin/python` for local dev; CI creates `.venv`), `@getpaseo/plugin@0.22.3` (npm install), Paseo CLI 0.22.3 for live phase.
4. Checkpoint report: the Director has already confirmed the folder, GitHub repo name, scope (Paseo provider for mini-swe-agent), logo and v1 refusals; no further clarification is needed before building unless the environment contradicts the spec.

## Package metadata (exact)

- `package.json`: `"name": "paseo-mini-swe-provider"`, `"version": "1.0.0"`, `"private": true`, `"type": "module"`, `"license": "MIT"`, `"author": "overlabbed.com"`, repository `git+https://github.com/overlabbed-com/paseo-mini-swe-provider.git`, homepage, engines node `>=24`, scripts: `"typecheck": "tsc --noEmit"`, `"gen:bridge": "node scripts/gen-bridge-source.mjs"`, `"test": "node --test test/"`, `"test:bridge": "python3 test/bridge/run_all.py"`, `"check:coverage": "node scripts/check-coverage.mjs"`, `"check:docs": "node scripts/check-docs.mjs"`, `"check": "npm run typecheck && npm test && npm run check:coverage && npm run check:docs && npm run gen:bridge -- --check && python3 scripts/mutation-check.py --selftest && python3 scripts/mutation-check.py --suite scripts/tests/mutants/seams.json --min-killed 5"`, `"eval:offline": "python3 scripts/eval.py offline"`, `"eval:live": "python3 scripts/eval.py live --opt-in"`. `files`: `paseo-plugin.json`, `OVERVIEW.md`, `README.md`, `icon.svg`, `index.server.ts`, `index.client.tsx`, `client/`, `server/`, `shared/`. Dev deps: `@getpaseo/plugin` 0.22.3 (exact), `typescript` 5.9.x, `@types/node`, `@types/react`, `react`, `react-native`, `zod` 4.x, `@tanstack/react-query`. Lockfile committed.
- `paseo-plugin.json`: `{"id":"mini-swe-provider","name":"mini-swe-agent","description":"The bash-only coding agent from the SWE-bench team, as a Paseo provider","media":[],"requirements":{"paseo":">=0.20.1"}}`.
- Python for bridge tests: stdlib `unittest`; no new Python test dependency. Test runner `test/bridge/run_all.py` discovers `test/bridge/test_*.py`, passes `MINI_SWE_PYTHON` (default `~/.local/mini-swe/bin/python` if it imports mini, else `python3`).
- Node tests run TypeScript via Node 26 type stripping. Import `.ts` files with explicit `.ts` extension (Node resolves); keep `tsconfig` `allowImportingTsExtensions`/`noEmit`.

## Planned test inventory (use these ids in `docs/coverage-matrix.md`)

### Node unit/contract (`test/*.test.mjs`)

| Test id | Covers |
|---|---|
| `test/catalog.test.mjs` | model precedence (env list, MSWEA_MODEL_NAME only, hello configuredModel fallback, empty); no retired ids; one default; `MINI_SWE_MODEL` unknown handling; thinking default ladder, env override, unknown level → no hint, medium absent, one default; modes tiers; controls; cache key differences |
| `test/options.test.mjs` | every option valid/invalid/unknown; numeric strings; live vs open-only; null reset; controls string canonicalization; rejected secret keys; whitelist regex invalid; unknown `apiKey`/`modelKwargs.api_key`; error code names |
| `test/provider.test.mjs` | registration identity/icon/docsUrl/command/launchWrap; capability negotiation; protocol version refusal; malformed input; unnegotiated request refusal; outbound events parse with SDK `parseProviderEvent`; request.cancel aborts probe; status/installation callbacks with fake interpreter/HTTP; update abort kills child |
| `test/session.test.mjs` | open order opened→(replay)→config→ready; duplicate id; prompt FIFO ordering; exactly one prompt_result; turn states; steer live/idle; interrupt; configure atomicity/committed config; close/kill; bridge crash; can_stop_runtime conditions; permission answer/double answer/unknown; timeline mapping; tool card updates/truncation; usage/metrics; compaction frames; command dispatch |
| `test/store.test.mjs` | atomic write; traversal ids stay inside and do not collide; corrupt JSON skip; list order/cwd/query/limit; archive/unarchive persistence; v1 record mapping; 0600/0700 modes |
| `test/replay.test.mjs` | derivation from turns+messages: user token/clientMessageId, assistant/reasoning, tool results pairing (Chat tool role, text-based user observation, Responses items), submission card, compaction row, turn terminal metrics; skip emits nothing; after rewind; repository-map text never in user row |
| `test/inputs.test.mjs` | image content parts/data URL/mime validation/image-only placeholder/user-row marker/no base64; each attachment type template & order; unknown type rejection; empty prompt |
| `test/commands.test.mjs` | `/compact`, `/status`, unknown command, full context refusal; outputSchema refusal; command list published |
| `test/security.test.mjs` | gateway guard open/configure/catalog membership; secret redaction sentinel across events/logs/persistence; no secret echoed in errors; persistence version 99 refusal; malformed bridge frame keeps connection |
| `test/timeline.test.mjs` | output bound + marker; metrics string formatting; session.usage omitted tokens; cumulative totals; rewind/config effects |
| `test/client-submission.test.mjs` | renderer schema accepts valid, rejects bad; pure presentation helper for Submitted/other status/empty placeholder; RN audit (no DOM/HTML/className) over client/ |
| `test/embedded-source.test.mjs` | embedded bridge source equals `server/bridge/mini_bridge.py`; generation `--check` |
| `test/packaging.test.mjs` | manifest schema/values; declared files exist; package files list complete; icon SHA-256 equals `14f549e2a0d3be26c587f188d467ef6ff1419f38671af3ca0dd86dd27ac76d02` and byte size 10,762; THIRD-PARTY-NOTICES contains source + MIT; OVERVIEW forbidden phrases absent; LICENSE present |
| `test/docs.test.mjs` | README required sections: install, requirements, options table matches validator keys, controls, models/modes/thinking, supported/unsupported table equals capability set, host-execution/data/storage disclosures, dev/test commands, logo attribution; docs/seams.md and coverage-matrix present; quantified-claim citations present |
| `test/coverage.test.mjs` | every negotiated capability + timeline kind + control + command + option has a matrix row and the referenced test id exists (invokes `scripts/check-coverage.mjs` style checks); seeded missing row/renamed id fails |

### Python bridge (`test/bridge/`)

| Test id | Covers |
|---|---|
| `test_bridge_unit.py` | frame validation/dispatch; selftest JSON; stdout discipline (garbage line ignored); hello fields; version gate; options validation mirror; whitelist regex invalid; snapshot/restore context state; compaction/truncate state reset; redaction helpers; repo map unit cases |
| `test_mini_contract.py` | every mini symbol/config field/method the adapter relies on imports/calls with expected signature on installed 3.1.0: `DefaultAgent`, `AGENT_CONFIG` fields (`system_template`, `instance_template`, `step_limit`, `cost_limit`, `wall_time_limit_seconds`, `max_consecutive_format_errors`, `context`), `AgentConfig`, exceptions, `LocalEnvironment`, `LocalEnvironmentConfig`, `LitellmModel`/`LitellmTextbasedModel`/`DeterministicToolcallModel`, `get_context_manager`, context classes, `estimate_context_tokens`, `get_content_string`, model protocol methods; also asserts the adapter source contains no runtime instance-method assignment (`agent.query =` etc.) and no `_private` attribute writes (a small allowlist for `mini`'s own internals) |
| `test_bridge_e2e.py` | real bridge + real mini 3.1.0 + deterministic model: turn→bash→submission; multi-turn continues history/system once; steer applied next step; idle steer; per-action approve/deny batch (first runs, second denied, observations for partial); whitelist/yolo; interrupt kills `sleep` child process group (assert pid gone), turn canceled, next prompt works; command timeout observation; step limit stop then raise limit & continue; wall-time limit; repeated format errors exit; compact/truncate/full strategies with deterministic usage.total_tokens; resume with compacted state; rewind resets context; images content parts; trajectory export + unwritable warning; configure model/mode/effort/limits/whitelist live; version gate rejected/unsupported (fake hello); concurrent stdin steer/approval delivered while turn running |
| `test_repo_map.py` | existing early repo-map scenarios: lists files/declarations/tests/generated/scripts, ≤12k, no bodies, small tree omitted, repoMap off, first-turn only, notice, human prompt separate |
| `test/live/acceptance.mjs` | opt-in (`PASEO_LIVE_ACCEPTANCE=1`), refuses otherwise; uses installed Paseo daemon/CLI + gateway model; verifies plugin row running/source, provider diagnostic Ready + version 3.1.0, catalog models (from env) / modes / thinking / controls via provider API or CLI, real session prompt with tool card + submission, permission allow + deny, steer, interrupt, live configure, reload persistence replay, session list/search, archive/unarchive, rewind, image input, compaction/metrics if triggered; writes `live-acceptance.json` with versions/timestamps/results |

### Gates and improvement scripts

| Script | Covers |
|---|---|
| `scripts/check-coverage.mjs` | reads `docs/coverage-matrix.md`, negotiated capability list from source, controls/commands/timeline kinds and options from source; fails on uncovered item or nonexistent test id; test with seeded omissions |
| `scripts/mutation-check.py` + `scripts/tests/mutants/seams.json` | fail-closed runner selftest; mutants: drop capability gating, allow first batch action without per-action approval, skip process-group kill on cancel, omit context_window resolution, skip redaction, weak store filename encoding, skip version gate; `--min-killed` at least 5; surviving mutant fails |
| `scripts/trajectory_analysis.py` | fixtures under `test/fixtures/` (mini trajectory JSON + bridge frame dump): turns, model calls, tool calls, read-only vs edit command classification, bytes read/written, failures, format errors, compactions, duration, cost/tokens omission when absent |
| `scripts/eval.py` + `scripts/compare_eval.py` | `evals/tasks/`: `bug-fix`, `multi-file-edit`, `write-test`, `denied-command-recovery`, `timeout-recovery` (deterministic outputs for offline; same tasks run live); offline report deterministic; failing task exits non-zero; comparator thresholds (`passRate` must not drop, `calls`/`durationSeconds` max ratio configurable, default +20%); live requires `--opt-in` and credentials; reports include model id, versions, timestamps |
| `test/fixtures/` | deterministic model outputs (`outputs` arrays for DeterministicToolcallModel), fake Paseo permission responses, trajectory samples, expected reports |

## CI workflow (`.github/workflows/test.yml`)

```yaml
name: test
on:
  push: { branches: [main] }
  pull_request: { branches: [main] }
permissions: { contents: read }
jobs:
  test:
    runs-on: ubuntu-latest
    steps:
      - uses: actions/checkout@v4
      - uses: actions/setup-node@v4
        with: { node-version: 26, cache: npm }
      - uses: actions/setup-python@v5
        with: { python-version: "3.13" }
      - run: npm ci
      - run: npm run typecheck
      - run: npm test
      - run: python3 -m venv .venv && .venv/bin/pip install mini-swe-agent==3.1.0
      - run: MINI_SWE_PYTHON=$PWD/.venv/bin/python python3 test/bridge/run_all.py
      - run: npm run check:coverage
      - run: npm run check:docs
      - run: npm run gen:bridge -- --check
      - run: python3 scripts/mutation-check.py --selftest
      - run: python3 scripts/mutation-check.py --suite scripts/tests/mutants/seams.json --min-killed 5
```

Live acceptance and live evals are never in CI. Pin Python to 3.13 (mini requires >=3.10; local venv is 3.15).

## Deployment and live verification steps (after CI green)

1. Confirm/keep repo `overlabbed-com/paseo-mini-swe-provider` public, `main`, MIT. Push; create tag `v1.0.0`; wait `gh run view` success on the tag commit; verify `git merge-base --is-ancestor v1.0.0 origin/main`.
2. Keep early directory plugin `/Users/tmiller/repos/mini-swe-provider` as rollback. Install the new provider from Git (runtime id `mini-swe-provider`): `paseo plugin install git:https://github.com/overlabbed-com/paseo-mini-swe-provider.git`. If the existing directory install must be replaced first, `paseo plugin remove mini-swe-provider`, then install; the `agents.providers.mini-swe` config in `~/.paseo/config.json` stays (env `MINI_SWE_MODELS`, `MSWEA_MODEL_NAME`, options apiBase/modelKwargs/costTracking, command venv python) and must be verified unchanged after reinstall.
3. Readback: `paseo plugin ls` (running, source git, revision), `paseo provider diagnostic mini-swe` (Ready, mini 3.1.0, Models 1), `paseo plugin logs mini-swe-provider` (no startup errors). Run `PASEO_LIVE_ACCEPTANCE=1 ... test/live/acceptance.mjs` against the configured model `openai/muse-glimmer-abliterated-nvfp4` (verify current env/API availability first); save report under `openspec/changes/build-paseo-mini-swe-provider/artifacts/live-acceptance.json`.
4. Rollback: `paseo plugin remove mini-swe-provider && paseo plugin install /Users/tmiller/repos/mini-swe-provider --id mini-swe-provider && paseo plugin reload mini-swe-provider`; readback + one prompt. Early stored sessions remain under `~/.paseo/plugin-data/mini-swe-provider/sessions`.
5. Run live baseline eval (three runs or one documented run for baseline; record model/versions) and the repoMap auto/off A/B experiment; save reports under `docs/experiments/` and `evals/baselines/live.json`; update `docs/improvements.md`.

## Eval task definitions (seed)

Each `evals/tasks/<name>.json`:

```json
{ "name": "bug-fix", "description": "Fix a subtraction bug in calc.py",
  "setup": { "files": { "calc.py": "def add(a, b):\n    return a - b\n", "test_calc.py": "from calc import add\nassert add(2,3)==5\n" } },
  "scriptedOutputs": [ { "role": "assistant", "content": "", "tool_calls": [...bash command...], "extra": {"actions": [{"command": "..."}]} } ],
  "checks": [{"type": "command", "run": "python3 test_calc.py", "expectExit": 0}, {"type": "fileEquals", "path": "calc.py", "contains": "a + b"}] }
```

- Offline mode uses `DeterministicToolcallModel(outputs=scriptedOutputs)` per task in a fresh temp workspace through the real bridge; success requires final exit status `Submitted` and all checks.
- Live mode gives the same task text to the real configured model with the same checks; report includes calls/cost/tokens/duration; no scripted outputs used.
- Comparator: fail if `passRate` decreases or any per-task metric exceeds baseline by threshold; print deltas. Baselines include exact config and versions.

## Docs outline

- `README.md` (after implementation): title + official banner hero; badges omitted unless desired; what it is; requirements (Paseo >=0.20.1, mini-swe-agent >=3.1.0 <4, Python); install (`paseo plugin install git:https://github.com/overlabbed-com/paseo-mini-swe-provider.git`, enable in Settings→Plugins); configuration table (options/defaults/live), controls, models/thinking env vars, modes; capabilities table (16 yes / 5 unsupported with reasons); security & data disclosures (commands run unsandboxed on host as daemon user; model traffic goes to configured provider/gateway; session history stored under `~/.paseo/plugin-data/mini-swe-provider/sessions`; credentials from environment/mini's `.env`, never options); supported platforms (macOS/Linux; Windows untested/best effort); development (`npm ci`, venv + `pip install mini-swe-agent==3.1.0`, `npm test`, bridge tests, `npm run check`); logo attribution; link to docs/coverage-matrix.md and docs/deployment.md.
- `OVERVIEW.md`: what it does → how it works (Python bridge on mini's own loop) → setup → capabilities/settings/data → limits. No install commands, badges, changelogs. (Registry validator rejects `paseo plugin add`, `npm install`, `npm i` text.)
- `docs/seams.md`: tables for Paseo→provider (inputs/events/capabilities), provider→mini (public symbols/config fields/context/model/env), each row with code location + test id.
- `docs/coverage-matrix.md`: machine-readable table `| Kind | Name | Test id(s) | Command |` for capabilities, timeline kinds, controls, commands, options, provider features (auth, redaction, store, installation, wrap, cancel, replay, rewind, archive, compaction, images, attachments, trajectory, eval, mutation, CI, docs, live acceptance).
- `docs/improvements.md`: backlog from seams analysis: (1) repoMap on/off (first experiment), (2) compaction threshold tuning, (3) command output bounding strategy in prompts, (4) local model context window registry entries/pricing accuracy, (5) supporting litellm_response/OpenRouter model classes, (6) optional git-snapshot file rewind, (7) output-schema enforcement. Each: seam, symptom, proposed change, metric.
