# Improvement backlog

Derived from `openspec/changes/build-paseo-mini-swe-provider/artifacts/seams-analysis.md`.
Each item names the seam it changes, the observable symptom, the proposed change and the
metric that would show whether it helped. Unmeasured ideas are not claims of improvement.

## Backlog

| # | Seam | Symptom | Proposed change | Metric | Status |
| --- | --- | --- | --- | --- | --- |
| 1 | Bridge repository-map pre-load | Small models may spend early steps rediscovering files. | Compare `repoMap: auto` with `repoMap: off` under the live eval suite. | First-edit step count, calls per task, pass rate, cost per task. | Experiment 1 pending: [0001-repo-map.md](experiments/0001-repo-map.md) |
| 2 | Context manager threshold | Compaction timing is a single fraction for every model and task length. | Sweep `compactThreshold` values and record pass rate against calls/cost. | Pass rate, model calls, cost per task, token counts when reported. | Backlog |
| 3 | Observation template / output bounding | Large command outputs can crowd the model context before compaction. | Compare mini's default observation template with a smaller retained-output strategy. | Context window used tokens, compactions per task, pass rate. | Backlog |
| 4 | Model context metadata registry | Gateway-only ids may lack LiteLLM metadata and prices. | Add checked-in registry entries (context window and pricing) for deployed gateway models. | `CONTEXT_WINDOW_REQUIRED` errors, cost accuracy, configured-token errors. | Backlog |
| 5 | Model construction | `litellm_response`, OpenRouter and Portkey classes are not first-class `modelClass` choices. | Widen the option validator and add contract tests for those model classes. | Task pass rate, latency, token counts, cost per task. | Backlog |
| 6 | Rewind capability | `session.revert.files` and `session.revert.both` are refused because mini has no snapshots. | Add an opt-in git-snapshot mode around the session working directory. | Rewind correctness checks, file restoration success rate. | Backlog |
| 7 | Prompt contract | `prompt.output_schema` is refused because mini does not validate structured output. | Add a validated post-submission schema check if mini exposes a submission hook. | Schema rejection rate on seeded invalid outputs, pass rate. | Backlog |

## Experiment procedure

1. State one hypothesis about one seam or option.
2. Run `scripts/eval.py` with the same task suite and model for baseline and variant
   configurations; record model id, versions, configuration hash, report paths, timestamps
   and per-task metrics.
3. Run `scripts/compare_eval.py baseline current --threshold 0.2`. A pass-rate drop or a
   calls/duration/cost regression beyond the threshold fails the gate.
4. Record the verdict, including an explicit inconclusive or not-run result, in
   `docs/experiments/`. Any quantified statement in documentation must cite its experiment
   record; `scripts/check-doc-claims.mjs` enforces this.
5. Update the backlog row's status and evidence link. Updating a baseline requires the
   report that produced it in the same change.

Offline baseline: `evals/baselines/offline.json` (deterministic, no network model).
Live baseline: `evals/baselines/live.json` is a `not_run` placeholder until the operator
runs the live lane; do not present it as measured.
