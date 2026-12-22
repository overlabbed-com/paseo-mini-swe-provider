# Spec Delta

## Purpose

Defines the measurement system that turns observed session behaviour into evidence-backed improvements: trajectory export, an evaluation harness with baselines and regression thresholds, and a recorded A/B loop for changing one seam at a time.

## ADDED Requirements

### Requirement: Trajectory analysis reports measured behaviour

The repository SHALL provide an analysis script that accepts a mini trajectory JSON file or a bridge frame dump and reports at least: turns, model calls, tool calls, read-only versus edit commands, bytes of file text read versus bytes written, command failures, format errors, compactions, wall-clock time, cost and token counts when present. It SHALL NOT guess fields that are absent. The script SHALL be deterministic on a fixed input and covered by fixture tests for both input formats.

#### Scenario: Mini trajectory is analysed

- **WHEN** the analyzer runs on a checked-in mini trajectory fixture
- **THEN** it prints or emits JSON with the expected counts for calls, read-only and edit commands, bytes and failures

#### Scenario: Missing usage is omitted

- **WHEN** the trajectory has no token usage
- **THEN** token fields are absent rather than zero-filled as if measured

### Requirement: Offline evaluation runs the real loop without a model

The repository SHALL provide an evaluation command that runs a fixed set of coding tasks through the real bridge and mini loop using deterministic scripted model outputs. Each task SHALL declare its setup, scripted actions or model outputs, and success check (files changed, command results, exit status). The command SHALL exit non-zero on any task failure and write a JSON report with task results, bridge and mini versions, and the configuration hash.

#### Scenario: Offline evaluation passes on a clean tree

- **WHEN** the offline evaluation runs in CI
- **THEN** every task passes, the JSON report is written, and the exit code is 0 with no network model call

#### Scenario: A failing task fails the command

- **WHEN** a scripted task's success check does not hold
- **THEN** the report marks that task failed and the command exits non-zero

### Requirement: Live evaluation is opt-in and reproducible

The repository SHALL provide a live evaluation mode that runs the same task suite against a configured mini model (gateway or other provider) through the bridge with real model calls. It SHALL require an explicit opt-in flag, record model id, provider options, mini version, Paseo SDK version, start/end timestamps and per-task metrics in the report, and SHALL NOT run in default CI or without credentials.

#### Scenario: Live eval refuses without opt-in

- **WHEN** the live evaluation is invoked without the opt-in flag
- **THEN** it exits with a clear message and makes no model calls

#### Scenario: Live eval report is complete

- **WHEN** the live evaluation runs against a configured model
- **THEN** the report contains the model id, versions, timestamps, per-task pass/fail and measured calls, tokens when reported, cost and duration

### Requirement: Baselines and regression thresholds gate improvement

The repository SHALL keep a checked-in offline baseline and a documented live baseline, each with the exact configuration that produced it. A comparison command SHALL compare a new report with a baseline and fail when success rate drops or when configured cost, call-count or duration thresholds are exceeded. Updating a baseline SHALL require the run report that produced it in the same change.

#### Scenario: Regression is detected

- **WHEN** a new offline report has a lower pass rate or exceeds the baseline call threshold
- **THEN** the comparison exits non-zero and names the regressed metric

#### Scenario: Within-threshold run passes

- **WHEN** the new report meets the pass rate and stays within thresholds
- **THEN** the comparison exits zero and prints the metric deltas

### Requirement: A/B loop changes one seam per experiment

The repository SHALL document an improvement procedure: state a hypothesis about one seam or option, run the evaluation with baseline and variant configurations, compare measured metrics, and record the verdict in a durable experiment log with task, model, versions, configurations, report paths and decision. Quantified documentation claims SHALL cite an experiment. The first required experiment is `repoMap` on versus off.

#### Scenario: First experiment is recorded

- **WHEN** the initial improvement pass completes
- **THEN** an experiment record exists comparing `repoMap: auto` and `repoMap: off` with at least one live model run each, metrics, and a verdict or explicit inconclusive result

#### Scenario: Unmeasured claims are rejected

- **WHEN** the docs check finds a quantified improvement claim without an experiment reference
- **THEN** the documentation gate fails naming the claim

### Requirement: Improvement backlog starts from seam findings

The repository SHALL keep a prioritized improvement backlog derived from the seam analysis, with each item naming the seam, the observable symptom, the proposed change and the metric that would show whether it helped. Completed experiments SHALL update the backlog item's status and evidence link.

#### Scenario: Backlog is traceable

- **WHEN** the improvement documentation is checked
- **THEN** every backlog item names a seam and a metric, and every closed item links to its experiment record
