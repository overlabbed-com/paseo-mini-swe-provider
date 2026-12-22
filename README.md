# paseo-mini-swe-provider

[![mini-swe-agent](docs/assets/mini-swe-agent-banner.svg)](https://mini-swe-agent.com/latest/)

A Paseo provider for [mini-swe-agent](https://github.com/SWE-agent/mini-swe-agent), the
bash-only coding agent from the SWE-bench team. The official mini-swe-agent logo and
banner are used under the upstream MIT license; see [THIRD-PARTY-NOTICES.md](THIRD-PARTY-NOTICES.md).

**Status: planning complete, implementation not started.** This repository currently
holds the OpenSpec change and seam analysis for the rebuild; the provider code named in
the tasks is written in the follow-up session.

## The spec

The full design-to-deployment-to-improvement plan is the OpenSpec change
[`build-paseo-mini-swe-provider`](openspec/changes/build-paseo-mini-swe-provider/):

- [Proposal](openspec/changes/build-paseo-mini-swe-provider/proposal.md) — why the early provider is replaced and what changes.
- [Design](openspec/changes/build-paseo-mini-swe-provider/design.md) — architecture, capability matrix, options, deployment and improvement loop.
- [Tasks](openspec/changes/build-paseo-mini-swe-provider/tasks.md) — ordered implementation groups with verification for every task.
- [Seams analysis](openspec/changes/build-paseo-mini-swe-provider/artifacts/seams-analysis.md) — the evidence-backed teardown of the early provider and of mini-swe-agent 3.1.0's public seams.
- [Bridge protocol v2](openspec/changes/build-paseo-mini-swe-provider/artifacts/bridge-protocol-v2.md) — concrete frames, persistence v2, replay, options, defaults and error codes.
- [Implementation blueprint](openspec/changes/build-paseo-mini-swe-provider/artifacts/implementation-blueprint.md) — repository layout, planned test inventory, CI, deployment runbook and eval tasks.
- [Checkpoint record](openspec/changes/build-paseo-mini-swe-provider/artifacts/director-checkpoint.md) — the confirmed scope, home and name decisions.
- Capability specs under [`specs/`](openspec/changes/build-paseo-mini-swe-provider/specs/): provider foundation, session runtime, timeline and permissions, agent integration, rich inputs, security and privacy, delivery pipeline, and the improvement loop.

## Start here in the next session

```sh
cd ~/Documents/repos/paseo-mini-swe-provider
openspec instructions apply --change build-paseo-mini-swe-provider --json
```

Then work through [`tasks.md`](openspec/changes/build-paseo-mini-swe-provider/tasks.md) from the top. The Director's checkpoint answers are recorded: the home is this folder, the GitHub repository is `overlabbed-com/paseo-mini-swe-provider`, the scope is a Paseo provider for mini-swe-agent, and the v1 refusals stand.
