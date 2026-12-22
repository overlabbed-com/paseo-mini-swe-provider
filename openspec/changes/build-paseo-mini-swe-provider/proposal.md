# Proposal

## Why

The early `mini-swe-provider` works only on the happy path it was tested against. It was written against mini-swe-agent 2.4.6, while the installed and current release is 3.1.0; its bridge bypasses mini's loop, its permissions check only the first command in a multi-action message, and its seam matrix marks most Paseo surfaces "not addressable" without testing whether 3.x now exposes them. It has no remote, no official branding, no CI, and no live acceptance lane.

This repository replaces it with a provider that treats both sides as contracts: every Paseo provider capability is either implemented with a test or explicitly refused with a reason, and every mini-swe-agent seam is used through its public surface so a mini upgrade does not silently break the provider.

## What Changes

- **New repository at `overlabbed-com/paseo-mini-swe-provider`** (local path `~/Documents/repos/paseo-mini-swe-provider`), initialized with OpenSpec and based on public `mini-swe-agent` 3.1.0. The Director confirmed this home, name and the Paseo-provider scope at the checkpoint (2026-12-22 23:19 UTC / 3:19 PM Pacific); the planning draft is complete and implementation starts in the next session.
- **Breaking:** the bridge protocol moves to v2 and the persistence schema to v2; the provider keeps the runtime IDs `mini-swe` and `mini-swe-provider` so existing configs keep working.
- Replace the monkey-patched bridge with a thin adapter built on mini's public seams: a model wrapper, an abortable environment, an agent subclass using mini's own loop, and a context-manager wrapper.
- Implement the full Paseo provider surface that mini can honestly back, including steering, conversation rewind, archive/unarchive, session list/search, live configuration, metrics/usage, launch wrap and cancel. Refuse only what mini has no mechanism for (subagents, file snapshots, MCP tool policy, native shell commands, output-schema enforcement) and say so in the docs and catalog.
- Use the official mini-swe-agent square logo (`docs/assets/mini_square.svg` from `SWE-agent/mini-swe-agent`, SHA-256 `14f549e2a0d3be26c587f188d467ef6ff1419f38671af3ca0dd86dd27ac76d02`) as the provider icon with third-party attribution; `icon.svg` and `THIRD-PARTY-NOTICES.md` are already committed, with the wide banner under `docs/assets/` for the README hero.
- Make the model catalog configuration-driven and gateway-safe; remove the hard-coded retired `glm-5.3-flash` entry.
- Add a three-layer test system (unit/contract, bridge end-to-end against real mini with deterministic models, live acceptance against the Paseo daemon and homelab gateway), mutation checks, CI, release packaging and a deployment runbook.
- Add an improvement loop: trajectory export, an evaluation harness, baselines and A/B procedure for prompt/repo-map/context changes, with regression thresholds.

## Capabilities

### New Capabilities

- `provider-foundation`: identity and official branding, Paseo manifest and capability negotiation, models/modes/thinking catalog, launch, status, installation and update.
- `session-runtime`: session open/resume/replay, prompt and steering, turn lifecycle, live configure, persistence, session list/search, archive/unarchive, conversation rewind, idle runtime cleanup and crash handling.
- `timeline-and-permissions`: timeline items for messages, reasoning, shell tool cards, submissions, notices, errors and compaction; approval cards, denial and whitelist behaviour; usage and metrics.
- `agent-integration`: the mini-swe-agent 3.x contract — supported versions, model and environment construction, limits and timeouts, cancellation, context management and trajectory state.
- `rich-inputs`: images, text and forge/review/uploaded-file attachments, provider commands and output-schema policy.
- `security-and-privacy`: gateway-only routing guard, credential hygiene, safe session store paths, process containment and no silent capability downgrade.
- `delivery-pipeline`: repository packaging, test layers and coverage matrix, mutation checks, CI, release, install/upgrade/uninstall and live deployment verification.
- `improvement-loop`: trajectory export, evaluation harness, baseline metrics, A/B experiments and regression gates.

### Modified Capabilities

None — this is a new repository with no existing specs.

## Impact

- Replaces `/Volumes/StudioStorage/repos/mini-swe-provider` (branch `feat/paseo-provider`, no remote) as the source of truth.
- Requires Paseo `>=0.20.1` provider API (verified against CLI 0.22.3) and `mini-swe-agent` `>=3.1.0,<4` on a Python interpreter the daemon can run.
- Existing provider config keys (`command`, `options.apiBase`, `options.modelKwargs`, `options.costTracking`, `MINI_SWE_MODELS`) keep their meaning; the default models change.
- Touches the local Paseo daemon only during the deployment and live-acceptance phase, with a documented rollback to the early version.
- Concrete implementation details (wire frames, persistence schema, options/defaults/error codes, repository layout, planned test inventory, CI and eval tasks) are in `artifacts/bridge-protocol-v2.md` and `artifacts/implementation-blueprint.md`.
