# Offline verification evidence

Recorded for the implementation worktree on branch
`kanban/modularizing-mini-swe-agent-1d22ba` at base `66fdfbe`, 2026-12-23 00:01 UTC
(2026-12-22 4:01 PM Pacific). Live deployment, installed-daemon acceptance and live
model evaluation were deliberately not run in this session and remain pending operator
approval; the fleet target `paseo-mini-swe-provider` had an active change window when
this work started.

Environment:

- Node `v26.15.1`, npm `11.21.3`
- Python bridge interpreter `~/.local/mini-swe/bin/python` (Python `3.15.3`, mini-swe-agent `3.1.0`)
- System Python `3.15.3` (used to invoke runners that re-exec into the mini interpreter)
- Paseo CLI `0.22.3`, OpenSpec `2.3.0`, `@getpaseo/plugin@0.22.3`

## Offline commands and outputs

### `npm ci` — exit 0

```text
added 321 packages, and audited 322 packages in 3s
34 packages are looking for funding
5 moderate severity vulnerabilities
```

### `npm run typecheck` — exit 0

`tsc --noEmit` completed with no diagnostics.

### `npm test` — exit 0

Run directly and again inside `npm run check`:

```text
ℹ tests 94
ℹ suites 0
ℹ pass 94
ℹ fail 0
ℹ cancelled 0
ℹ skipped 0
ℹ todo 0
```

Coverage includes Node unit, contract, fake-bridge provider/session/commands/security
tests, store/replay/inputs/timeline, client RN audit, embedded-source drift, packaging,
docs, coverage-matrix mutation tests and mutation-runner selftest/suite lint.

### `npm run check` — exit 0

Aggregator output (typecheck, `npm test`, coverage, docs, gen check, mutation selftest and
mutation suite):

```text
ℹ tests 94
ℹ pass 94
ℹ fail 0
coverage matrix ok: 64 rows, all required entries mapped to existing tests
docs check ok: sections, options, capabilities, disclosures, attribution and claims verified
bridge-source.ts is up to date
mutation selftest passed: killed/survived/no-run/exact-once classifications verified
MUTANT capability-gating: killed (exit 1)
MUTANT per-action-permission: killed (exit 1)
MUTANT cancel-kill: killed (exit 1)
MUTANT context-window-handling: killed (exit 1)
MUTANT secret-redaction: killed (exit 1)
MUTANT store-path-safety: killed (exit 1)
MUTANT version-gate: killed (exit 1)
{"killed": 7, "total": 7, "minKilled": 5, "passed": true, ...}
```

### `MINI_SWE_PYTHON="$HOME/.local/mini-swe/bin/python" python3 test/bridge/run_all.py` — exit 0

Real bridge + mini-swe-agent 3.1.0 contract/unit/e2e suite plus improvement tool tests:

```text
Ran 46 tests in 69.376s
OK
```

This includes per-action approval allow/deny, interrupt process-group kill, shutdown
process-group kill, command timeout kill, step/wall limits, compact/truncate/full context
handling and resume, rewind after compaction, images, trajectory export, repo map,
gateway guard, secret redaction, version gate, trajectory analyzer fixtures, offline
evaluation pass/fail cases, live-eval refusal and comparator regressions.

### `MINI_SWE_PYTHON="$HOME/.local/mini-swe/bin/python" python3 scripts/eval.py offline --report evals/reports/offline.json` — exit 0

```text
offline eval: 5/5 passed; report: /Volumes/StudioStorage/homedirs/paseo-worktrees/0xu3vmdv/kanban-modularizing-mini-swe-agent-1d22ba/evals/reports/offline.json
```

The report was copied to `evals/baselines/offline.json`. It records mini-swe-agent
`3.1.0`, bridge protocol 2, SDK `0.22.3`, config hash
`a1b5be1d02e6a5025b277db5f24948d85999b7945da4bb37dcd6fb7a0efdca9a`, five tasks
(`bug-fix`, `multi-file-edit`, `write-test`, `denied-command-recovery`,
`timeout-recovery`), all passed. The denied-command task used confirm mode with
approvals `deny, allow, allow`; the timeout task used `commandTimeout: 1`.

### `python3 scripts/compare_eval.py evals/baselines/offline.json evals/reports/offline.json` — exit 0

```text
"passed": true,
"regressions": [],
"threshold": 0.2
```

### Live-gate refusals — exit 2 each (expected)

```text
$ node test/live/acceptance.mjs
Live acceptance is opt-in: set PASEO_LIVE_ACCEPTANCE=1 (and configure the installed daemon and gateway model).
Exit code: 2

$ python3 scripts/eval.py live
Live evaluation is opt-in and makes real model calls: pass --opt-in (and configure a model/gateway).
Exit code: 2
```

No report file was written by either refusal (`test/packaging.test.mjs` and
`test_improvement_tools.py` assert this). `test/live/acceptance.mjs --dry-run` validates
the plan/schema and exits 0 without probes or model calls.

### `openspec validate build-paseo-mini-swe-provider --strict` — exit 0

```text
Change 'build-paseo-mini-swe-provider' is valid
```

### `openspec status --change build-paseo-mini-swe-provider` — exit 0

```text
Progress: 4/4 artifacts complete
[x] proposal
[x] specs
[x] design
[x] tasks
All planning artifacts complete!
```

## Deliberately unrun live gates

These are not verified and must not be reported as deployed:

- `7.1` push to `overlabbed-com/paseo-mini-swe-provider` (`main`) with remote CI check.
- `7.2` tag `v1.0.0` on a green commit and tag CI verification.
- `7.3` installed-daemon deployment and live acceptance report
  (`PASEO_LIVE_ACCEPTANCE=1`); requires operator approval and a gateway model run.
- `7.4` rollback/redeploy execution against the live daemon; only the runbook is written
  and checked.
- `7.5` final deployed-fact confirmation in README/OVERVIEW after live verification.
- `8.3` live baseline eval against the configured gateway model;
  `evals/baselines/live.json` is an explicit `not_run` placeholder.
- `8.4` repoMap auto-vs-off live A/B experiment;
  `docs/experiments/0001-repo-map.md` records the plan and an explicit not-run verdict.
- `9.1` final coverage document's live lane remains pending the report in `7.3`.
- Spec sync/archive follows only after Director acceptance per the tasks workflow note.
