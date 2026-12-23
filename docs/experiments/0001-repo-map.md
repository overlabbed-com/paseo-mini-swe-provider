# Experiment 0001 — repository map on versus off

**Status:** not run in the offline implementation session; pending the live model lane.
This record is a plan, not a measured result. No performance claim is made here.

## Hypothesis

Attaching the bounded repository map to the first task reduces early rediscovery commands
and model calls on repository-level tasks without lowering the task pass rate.

## Task and configurations

- Task suite: `evals/tasks/` (fixed five-task offline suite; use the same suite with the
  configured live model for the experiment).
- Baseline: `repoMap: off`, `contextClass: compact`, `contextWindow` configured for the
  model, `commandTimeout: 120`, `stepLimit: 40`.
- Variant: `repoMap: auto` with every other option identical.
- Model id: to be recorded from the configured gateway when run.
- Versions: mini-swe-agent `3.1.0`; Paseo SDK `0.22.3`; Paseo CLI `0.22.3`.
- Report paths: create `evals/reports/0001-repo-map-off.json` and
  `evals/reports/0001-repo-map-auto.json` from the two runs.

## Metrics

Record pass rate, calls per task, cost per task, first-edit step count (from trajectory
analysis) and token counts only when reported. Use
`python3 scripts/trajectory_analysis.py <trajectory.json>` for per-run analysis and
`python3 scripts/compare_eval.py <baseline> <variant>` for regression checks.

## Verdict

**Not run.** Run the live lane against the configured gateway model, fill in the two
report paths and measured metrics, then replace this section with a verdict or an explicit
inconclusive result. Until then the backlog item stays pending.
