# paseo-mini-swe-provider

![mini-swe-agent banner](docs/assets/mini-swe-agent-banner.svg)

A Paseo provider for [mini-swe-agent](https://github.com/SWE-agent/mini-swe-agent), the
bash-only coding agent from the SWE-bench team. It registers the Paseo provider
`mini-swe` and the plugin `mini-swe-provider`. The plugin starts one Python bridge per
session and drives mini-swe-agent 3.1.x through its public agent, model, environment and
context-manager seams.

## Install

Install the provider from its Git repository with Paseo 0.20.1 or newer:

```sh
paseo plugin install git:https://github.com/overlabbed-com/paseo-mini-swe-provider.git
```

Enable **mini-swe-agent** in Paseo's plugins settings, then choose the `mini-swe` provider
when creating a workspace session. Keep the runtime id `mini-swe-provider` when upgrading
from the early directory install. See [docs/deployment.md](docs/deployment.md) for the
install, upgrade, verification-readback and rollback runbook. Release deployment and live
acceptance are separate operator-run gates.

## Requirements

- Paseo `>=0.20.1` (the plugin API is pinned to `@getpaseo/plugin@0.22.3` for
  development and verified against Paseo CLI `0.22.3`).
- `mini-swe-agent >=3.1.0,<4.0.0`, pinned to `mini-swe-agent==3.1.0` in CI.
- A Python interpreter on the daemon host that can import `minisweagent` and `litellm`
  (`python3` by default; set the `python` provider option to another interpreter).
- Node.js 24 or newer is needed only for development and tests.
- Supported platforms: macOS and Linux; Windows is untested and best effort.

## Configuration

Provider options are validated before a session starts. Unknown keys, wrong types and
secret-shaped keys are refused with `INVALID_OPTION`; invalid whitelist expressions are
refused with `INVALID_WHITELIST`. Numeric options accept numbers or numeric strings.
Provider-facing values are reported in `session.config.providerOptions`.

| Option | Default | Live change? | Meaning |
| --- | --- | --- | --- |
| `python` | launch command (`python3`) | open only | Interpreter that can import `minisweagent`. |
| `apiBase` | unset | open only | OpenAI-compatible gateway URL. When set, only `openai/<id>` models from the committed catalog are accepted. |
| `modelKwargs` | `{}` | open only | Extra arguments passed through to the model constructor/LiteLLM. Secret-shaped keys are rejected. |
| `modelClass` | `litellm` | open only | `litellm`, `litellm_textbased` or `deterministic` (tests). |
| `costTracking` | `ignore_errors` | open only | `default` or `ignore_errors`, matching mini's cost tracking modes. |
| `whitelist` | `[]` | yes | Regex strings matched via full match against the whole command (not a shell sandbox; shell syntax inside an approved command still runs). Applies only in `confirm` mode: a whole-command match runs without an approval card. Invalid or empty patterns are rejected. |
| `repoMap` | `auto` | open only | `auto` pre-loads a bounded repository map with the first task; `off` disables it. |
| `contextClass` | `compact` | open only | Context strategy: `compact`, `truncate` or `full`. |
| `contextWindow` | unset | open only | Positive token ceiling for gateway models absent from LiteLLM's metadata registry. |
| `compactThreshold` | `0.9` | open only | Fraction of the context window that triggers compaction or truncation (`0 < x < 1`). |
| `keepRatio` | `0.5` | open only | Fraction retained by `truncate` (`0 < x <= 1`). |
| `costLimit` | `3` | yes | Dollar ceiling before mini stops the turn (`0` = unlimited); a composer control reported as a string. |
| `stepLimit` | `0` | yes | Maximum model calls before mini stops (`0` = unlimited); a composer control reported as a string. |
| `wallTimeLimit` | `0` | yes | Wall-clock seconds before mini stops (`0` = unlimited); a composer control reported as a string. |
| `commandTimeout` | `120` | yes | Seconds a single bash command may run before its process group is killed; a composer control reported as a string. |
| `trajectoryPath` | unset | yes | When set, each finished turn atomically writes mini-compatible trajectory JSON there. |

### Controls

The composer exposes four select controls, with the committed value reported as a string:

| Control | Default | Choices |
| --- | --- | --- |
| `costLimit` | `3` | `0`, `1`, `3`, `10`, `50` |
| `stepLimit` | `0` | `0`, `25`, `50`, `250` |
| `commandTimeout` | `120` | `30`, `120`, `600` |
| `wallTimeLimit` | `0` | `0`, `300`, `900`, `3600` |

In `session.configure`, `null` resets a live option to its default and reports the
default. An open-only option may be included only when its resolved value equals the
current committed value; otherwise the request fails with `OPTION_NOT_LIVE` and no state
changes. Configuration is atomic: a validation or bridge failure leaves the previous
committed config in place.

## Models, modes and thinking

mini-swe-agent has no model registry of its own, so the catalog lists only operator
configuration. Precedence is:

1. `MINI_SWE_MODELS` (`id|Label,id|Label`) in the daemon environment, preserving order and labels.
2. Otherwise `MSWEA_MODEL_NAME`, or the configured model reported by the bridge selftest (mini's `.env`), as a single entry.
3. Otherwise the catalog is empty and the status diagnostic points to `MINI_SWE_MODELS`.

If a list exists and the current `MSWEA_MODEL_NAME` is not listed, it is prepended with
its id as label. There are no hard-coded retired model ids. The catalog cache key includes
`MINI_SWE_MODELS`, `MSWEA_MODEL_NAME` and `MINI_SWE_THINKING`.

Modes:

| Mode | Permission tier | Behaviour |
| --- | --- | --- |
| `confirm` (default) | moderate | Every command is approved per action unless its whole command string matches a `whitelist` regex; a denial is returned to the model verbatim. The whitelist is a pattern check on the command string, not a shell sandbox. |
| `yolo` | dangerous | Commands run without approval cards. |

Thinking uses `reasoning_effort` where the engine accepts it. `MINI_SWE_THINKING` is a
comma list drawn from `off,low,high,xhigh,max`; default ladder is
`off,low,high,xhigh,max` with default `high`, and `medium` is never offered. Unknown ids
are dropped; with no valid entries the only option is `off` (default `off`). `off` sends
no effort hint. An unrecognized configured thinking option sends no hint and is reported
truthfully in `session.config`; the hint map is `low`, `high`, `xhigh`, `max`.

## Capabilities

The provider advertises only the intersection of Paseo's offered capabilities and its own
fixed list; it never emits an event whose capability was not negotiated.

### Supported capabilities

| Capability | What it does |
| --- | --- |
| `prompt.message` | Text and attachment prompts start turns. |
| `prompt.command` | Publishes and runs `/compact` and `/status`. |
| `prompt.image` | Sends image parts as OpenAI image content. |
| `prompt.steer` | Injects a user message at the next step boundary, or starts a turn when idle. |
| `session.can_stop_runtime` | Reports whether the session can be released safely. |
| `session.archive` | Archives a stored session without deleting history. |
| `session.configure` | Applies validated live configuration atomically. |
| `session.launch_wrap` | Starts the bridge through Paseo's launch wrap. |
| `session.list` | Lists, searches and filters stored session summaries. |
| `session.metrics` | Emits cumulative turns, calls, cost, tokens and context metrics. |
| `session.persistence` | Emits version 2 opaque snapshots after state changes. |
| `session.revert.conversation` | Rewinds messages, turns and context state to a user-row token. |
| `session.unarchive` | Restores an archived session to listings. |
| `permission` | Approval cards in confirm mode, resolved on answer, interrupt and shutdown. |
| `request.cancel` | Cancels in-flight catalog probes by request id. |
| `timeline.plugin` | Renders the provider-owned submission card. |

### Unsupported capabilities

These are deliberately not advertised; requests fail with an explicit error instead of a
silent downgrade:

| Capability | Reason |
| --- | --- |
| `prompt.output_schema` | mini-swe-agent has no structured-output validator; a prompt carrying outputSchema fails with UNSUPPORTED_PROMPT. |
| `session.revert.files` | mini-swe-agent has no workspace snapshot mechanism; only conversation rewind is offered. |
| `session.revert.both` | file snapshots do not exist, so combined conversation and file rewind would be dishonest. |
| `session.subsession` | mini-swe-agent has no subagents or child sessions. |
| `permission.tool_policy` | the policy surface is MCP-only and mini-swe-agent has no MCP client. |

## Host execution, data flow and storage disclosures

- **Host execution:** Commands run unsandboxed on the Paseo daemon host with the daemon
  user's privileges, in the session working directory. They can read and write files the
  daemon user can reach, read its environment, and open network connections. The working
  directory is not a security sandbox.
- **Data flow:** Model traffic goes to the configured provider/gateway (for example the
  OpenAI-compatible `apiBase` gateway). With `apiBase` set, the routing guard accepts only
  `openai/<id>` models in the committed catalog. Model credentials are read by
  mini/LiteLLM from the launch environment or mini's own `.env` configuration; the
  provider never accepts `apiKey`, `OPENAI_API_KEY` or `modelKwargs.api_key` in options.
  Configured secret values are scrubbed from frames, events, logs, errors and persistence.
- **Stored data:** Session history is stored under the Paseo plugin data directory
  `<PASEO_HOME or ~/.paseo>/plugin-data/mini-swe-provider/sessions` in owner-only files
  (directory `0700`, file `0600`) using path-safe names and atomic temporary-file renames.
  Session listings include a resumable v2 persistence snapshot — the full message history,
  prompts, tool calls, tool outputs and submission — plus summary fields (title, message
  count, cost and exit status). Archiving hides a session from listings without deleting
  the stored record.
- **Capability limits:** image-only prompts use the `(image)` placeholder; attachment
  content is rendered as text; `/compact` is unavailable under `contextClass: full`;
  conversation rewind cannot restore workspace files.

## Development and tests

```sh
npm ci
npm run typecheck
npm test
python3 -m venv .venv
.venv/bin/pip install mini-swe-agent==3.1.0
MINI_SWE_PYTHON=$PWD/.venv/bin/python python3 test/bridge/run_all.py
npm run check
npm run eval:offline
python3 scripts/compare_eval.py evals/baselines/offline.json evals/reports/offline.json
```

`npm test` runs Node unit, contract, provider/session, security, packaging and doc/coverage
checks offline against a scriptable fake bridge. `test/bridge/run_all.py` runs Python unit,
contract and deterministic end-to-end tests through the real bridge and mini-swe-agent
3.1.0 (no model network calls). `npm run check` also runs the coverage and docs gates,
the embedded-source drift check and the mutation selftest/suite. `npm run eval:offline`
runs the fixed task suite through the real bridge/loop with deterministic outputs. Live
acceptance and live evaluation are opt-in and not part of default tests:

```sh
MINI_SWE_PYTHON=$PWD/.venv/bin/python PASEO_LIVE_ACCEPTANCE=1 node test/live/acceptance.mjs
MINI_SWE_PYTHON=$PWD/.venv/bin/python python3 scripts/eval.py live --opt-in
```

See [docs/seams.md](docs/seams.md) for the Paseo and mini seam tables and
[docs/coverage-matrix.md](docs/coverage-matrix.md) for every capability, timeline kind,
control, command and option mapped to its tests and commands.

## Logo attribution

`icon.svg` is the official upstream `docs/assets/mini_square.svg` from
`SWE-agent/mini-swe-agent` at pinned revision
`eea7bc9f9c5eed05a176203c4eb8734c95d26e1e` (SHA-256
`14f549e2a0d3be26c587f188d467ef6ff1419f38671af3ca0dd86dd27ac76d02`), used under the
upstream MIT license. `docs/assets/mini-swe-agent-banner.svg` is the official README hero.
Source and license text are recorded in [THIRD-PARTY-NOTICES.md](THIRD-PARTY-NOTICES.md).

## More documentation

- [docs/deployment.md](docs/deployment.md) — install, upgrade, verification and rollback.
- [docs/seams.md](docs/seams.md) — Paseo contract and mini-swe-agent seam map.
- [docs/coverage-matrix.md](docs/coverage-matrix.md) — machine-checked coverage matrix.
- [docs/improvements.md](docs/improvements.md) — improvement backlog and experiment log.
- [THIRD-PARTY-NOTICES.md](THIRD-PARTY-NOTICES.md) — logo attribution and MIT text.
