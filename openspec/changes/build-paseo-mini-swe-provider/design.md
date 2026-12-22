# Design

## Context

See `proposal.md` for motivation. The evidence behind every claim here is in `artifacts/seams-analysis.md`. The concrete wire contract, persistence schema and host defaults are in `artifacts/bridge-protocol-v2.md`; the repository layout, planned test inventory, CI and eval seed are in `artifacts/implementation-blueprint.md`. The Director's checkpoint answers (2026-12-22 23:19 UTC / 3:19 PM Pacific) are recorded in `artifacts/director-checkpoint.md`.

**Existing version.** `/Volumes/StudioStorage/repos/mini-swe-provider` (branch `feat/paseo-provider`, 9 commits, no remote) is a Paseo provider plugin (id `mini-swe-provider`, provider `mini-swe`) with a TypeScript host and a 1,092-line Python bridge. Its four Node tests and six bridge scenarios pass against the installed mini-swe-agent 3.1.0 deterministic model, but they do not touch the live model path.

**The live path is broken on mini 3.1.0.** mini 3.0 introduced context management and 3.1 made `compact` the default. `DefaultAgent.query()` calls `self.model.query(self.context(self))`; `CompactContext` reads `agent.model.context_window`; for a gateway id absent from LiteLLM's price/metadata registry that property raises `ValueError("Please set `model.context_window`.")`. The bridge never sets `context_window`, so every real turn fails before the first HTTP request. The deterministic test model hides this because it carries `context_window = 1_000_000`.

**Other material findings.**

- The early bridge replaces `agent.query` and `agent.execute_actions` on the instance and re-implements parts of mini's loop; mini 3.1.0 has no hook registration API, but subclassing and public overrides are the documented extension seam.
- `_confirm` returns after the first allowed command, so later commands in a multi-action response skip approval. Paseo sends an approval card per tool action; mini's interactive agent asks once per whole batch.
- `context_window` and context state are not persisted; resume leaks uncompacted history and rewind leaves a stale context start.
- Rewind after resume has no revert tokens because replay omits them; replay also omits turn metrics and uses fresh ids.
- `prompt.command`, `prompt.image` tests, `session.archive/unarchive`, `permission` batch tests, `session.revert` tests, `applyConfig` invalid input, `install/update`, launch wrap cancellation and list/search are untested or missing.
- Catalog hard-codes `openai/glm-5.3-flash`, which the live gateway no longer serves (gateway `/models` lists `d3`, `deepseek-v4.1-flash`, `lfm25-harness`, `muse-glimmer-abliterated-nvfp4`, `nemotron-embed`, `nemotron-rerank`). The live config already overrides with `MINI_SWE_MODELS=openai/muse-glimmer-abliterated-nvfp4|...`.
- `icon.svg` is a hand-drawn terminal glyph. The official asset is `docs/assets/mini_square.svg` from `SWE-agent/mini-swe-agent` (theme logo and favicon in `mkdocs.yml`, SHA-256 pinned in the repo tests) with the wide `mini-swe-agent-banner.svg` as README hero.
- The early repo pins `@getpaseo/plugin` 0.20.1 while the installed Paseo daemon and CLI are 0.22.3. The provider contract is unchanged between them except optional MCP identity fields.

**Target environment.** Paseo daemon and CLI 0.22.3 on the Mac Studio, mini-swe-agent 3.1.0 in `~/.local/mini-swe`, the homelab OpenAI-compatible gateway at `http://192.168.20.240/v1`, Node 26.15.1, OpenSpec 2.3.0. The new repository is `/Users/tmiller/Documents/repos/paseo-mini-swe-provider` (initialized `main`, OpenSpec change `build-paseo-mini-swe-provider`), and the Director confirmed `overlabbed-com/paseo-mini-swe-provider` as its GitHub home and confirmed the product is a Paseo provider for mini-swe-agent. The Director's checkpoint decision is spec-only: this draft is finalized here and implementation is picked up in a new session.

## Goals / Non-Goals

**Goals:**

- One honest, complete implementation of every Paseo provider capability mini-swe-agent can actually back, with tests that fail when the behaviour regresses.
- Durable compatibility with mini-swe-agent 3.1.0 through its public seams, with a version gate and an upgrade-safe contract test.
- A reproducible path from source to installed Paseo plugin, and from observed sessions to measured improvements.

**Non-Goals (v1):**

- File snapshots or `session.revert.files` / `session.revert.both`; mini runs arbitrary shell commands and has no snapshot mechanism. A future opt-in git-snapshot mode can add it.
- Subagents / subsessions, MCP servers and `permission.tool_policy`, todo lists, and output-schema enforcement; mini has no mechanism for these and the provider will not simulate them.
- Sandboxed execution. Docker, Singularity, bubblewrap, Contree and SWE-ReX exist in mini but are out of scope for the local provider; the docs will say plainly that commands run on the daemon host.
- Being an ACP agent or wrapping the `mini` TUI; the bridge embeds the Python library directly.
- Cross-provider model registry discovery; models come from operator configuration in v1.

## Decisions

### D1 — New repository, stable IDs, official icon

Start clean at `~/Documents/repos/paseo-mini-swe-provider`, NOT by adding commits to the early repo. Keep plugin id `mini-swe-provider` and provider id `mini-swe` so existing `~/.paseo/config.json` provider blocks keep working; keep the early option names (`apiBase`, `modelKwargs`, `costTracking`, `python`, `whitelist`, `repoMap`) and `MINI_SWE_MODELS`. `icon.svg` is the upstream `docs/assets/mini_square.svg` at `SWE-agent/mini-swe-agent@eea7bc9f9c5eed05a176203c4eb8734c95d26e1e` (10,762 bytes, SHA-256 `14f549e2a0d3be26c587f188d467ef6ff1419f38671af3ca0dd86dd27ac76d02`), attribution + MIT text in `THIRD-PARTY-NOTICES.md`; both files and the wide banner `docs/assets/mini-swe-agent-banner.svg` are already committed. The README uses the banner hero for presentation; the provider icon is the square mark. License: MIT.

### D2 — TypeScript provider host plus one Python bridge process per session

Paseo compiles the server entry into its own bundle, where the plugin directory is not reliably readable. The bridge therefore travels inside the bundle as generated `server/internal/bridge-source.ts` from the single hand-edited source `server/bridge/mini_bridge.py`; `npm run gen:bridge` regenerates it and a test fails on any byte drift. At runtime the source is written to a private temp directory (`mkdtemp`, mode 0700) and executed by the chosen interpreter.

Transport is newline-delimited JSON on stdin/stdout, protocol version 2:

- stdout is reserved for frames; the bridge sets `MSWEA_SILENT_STARTUP` before importing mini, forces `litellm.suppress_debug_info`, and routes all diagnostics to stderr, which the host logs with a `[mini-swe]` prefix.
- Handshake `hello` carries protocol version, bridge version, mini version, Python version and executable; host answers `open`; bridge answers `opened`/`ready`. Every request carries an id where the flow needs correlation (permission id, turn id, frame seq).
- Every frame is validated on both sides: Zod schemas in TypeScript, explicit validation in Python. Unknown frame kinds are ignored; malformed known frames fail the affected request, never the process.
- Process lifecycle: `spawnProcess` with the Paseo launch environment and optional wrap; graceful close sends `shutdown`, ends stdin, waits 2 s, then `terminateProcess` kills the tree; stdin EOF (plugin reload) makes the bridge abort its agent and exit; running commands get their process group killed.

Alternatives: scraping the `mini` TUI (brittle output, no structured approvals); porting mini to TypeScript (loses upstream fixes and behaviour parity); a long-lived HTTP bridge (more attack surface, no gain for one session per process).

### D3 — Adapter built on mini's public seams, not a second agent loop

`PaseoAgent(DefaultAgent)` is the agent. It uses mini's `query()`, `step()`, `execute_actions()` semantics and exception classes (`Submitted`, `LimitsExceeded`, `TimeExceeded`, `FormatError`, `UserInterruption`) and mini's `ContextManager` through `self.context(self)`.

- **Multi-turn driver.** `DefaultAgent.run()` clears `messages` on every call and returns only the final exit dict, so it cannot continue a conversation. `PaseoAgent` overrides the public `run`/turn entry with `run_turn(task)` that appends the user message and loops over `self.step()` with the same exception handling as mini's `run()` (including the format-error counter and exit-message rules). A fresh session seeds the system message once from the configured system template; follow-ups append user messages only. The drift risk is bounded by contract tests that assert mini's exit statuses, format-error threshold, limit stops and observation formatting against deterministic models.
- **Observation, not reimplementation.** A `RecordingModel` proxy wraps the constructed mini model and forwards `query`, `query_text`, `format_message`, `format_observation_messages`, `get_template_vars`, `serialize` and `context_window`. It emits model-call boundaries and extracts reasoning text, assistant text, usage and cost from the raw response while leaving mini's message untouched. A `ContainedEnvironment` subclass of `LocalEnvironment` wraps `execute`: it asks for approval, emits running/finished tool events, and implements cooperative abort with process-group kill. Because both are at mini's official component boundaries, tool-call parsing, observation templates, context compaction and cost accounting stay inside mini.
- **Approval per action.** Paseo's contract models one approval per tool command. `PaseoAgent.execute_actions` follows `InteractiveAgent`'s public override pattern (check actions before execution, preserve partial outputs in `finally` via `format_observation_messages`) but asks Paseo once per non-whitelisted action. A denial raises `UserInterruption` with mini's rejection message and `itype: "UserRejection"`; `format_observation_messages` fills `not executed` results for the unexecuted actions, and `run_turn` appends the rejection so the model sees both. If the bridge asks and the host closes or interrupts, the decision defaults to deny.
- **Model construction.** Build via mini's model class for `litellm` (default), `litellm_textbased`, or the deterministic test model; pass `model_name`, `model_kwargs`, `cost_tracking`, `context_window` and optional `litellm_model_registry`. Use a thin `LitellmModel` subclass to add `BadRequestError` to `abort_exceptions` (single-response 400 instead of ten retries) and to resolve a missing context window from provider options/registry before the first step. `apiBase` becomes `api_base` + `custom_llm_provider: "openai"`.
- **Context.** Configure mini's context manager: `contextClass` `compact` (default), `truncate` or `full`, with `compactThreshold`/`keepRatio` mapped to mini's config. Resolve `contextWindow` from `contextWindow` option, a configured litellm registry, or LiteLLM metadata; fail open with a clear configuration error if a window-requiring strategy has none. Wrap the context manager to emit `compaction` timeline events (`loading` before a summary call, `completed` after; truncation emits `completed` with the new start). Persist `context.serialize()` in the snapshot and restore it on resume; on rewind recompute the start from the retained messages.
- **Usage.** Extract token usage from `extra.response.usage` (Chat) and top-level `usage` (Responses) without altering mini's response; usage stays omitted when absent. Cost comes from mini's `extra.cost`.
- **Containment.** The environment runs `shell=True` in the session cwd with `os.environ | config.env`; on abort the poll loop kills the process group; on timeout mini's shell semantics apply. The provider never claims sandboxing.

### D4 — Session state machine, prompt queue, and out-of-band control

Per connection, a session map. Per session: `opening → idle → running → (waiting_permission) → running → idle`, with `closed`. Paseo inputs are handled without head-of-line blocking: lifecycle/configure/revert/open requests are serialized per session; prompts go into a FIFO admission queue (one active turn at a time); permissions, interrupts and `can_stop_runtime` are forwarded immediately. A steer is queued into the bridge and injected as a user message at the next step boundary by the agent loop (never mutating the message list from the stdin reader thread); if idle it becomes a normal turn. Every started turn emits exactly one terminal `session.turn`. Interrupt sets the abort flag, denies any pending card, kills the running command's group, and the loop ends with `canceled`; the abort flag is cleared after the turn so the next prompt works.

**Persistence v2.** Provider persistence is opaque to Paseo and carries:

```
{ v: 2, sessionId, cwd, title, archived, mini: { messages, cost, nCalls, context: {...},
  exitStatus, submission }, turns: [{ turnId, userIndex, endIndex, state, metrics,
  startedAt, endedAt, clientMessageId, exitStatus }], updatedAt }
```

Messages stay in mini's native shapes (Chat tool calls/observations, Responses items, exit messages). Timeline replay is derived deterministically from messages + turns: user rows at `userIndex` with the stored `userText` (never the repository-map prefix), assistant text and reasoning from message fields, one shell card per action with its observation output/returncode, submission card from exit message, compaction rows from messages carrying `extra.compaction`, and per-turn terminal events with the stored state and metrics before `session.ready`. Each replayed user row carries revert token `{msgIndex: userIndex}`; the live driver uses the same token form. Rewind to a user row truncates messages to `userIndex`, drops turns at/after it, resets context start from remaining summary messages, emits new persistence, and lets Paseo reopen with replay. Rewind is refused while a turn is active. Archive/unarchive locate the store record by `sessionId` from the persistence blob. The store uses owner-only dirs, a collision-free filename encoding of the session id (hex of SHA-256 plus a short readable prefix), and atomic temp+rename writes.

**Compatibility with early stored snapshots.** The early store wrote `{version: 1, cwd, title, updatedAt, exitStatus, submission, messages, cost, data}` records. The new store reads them for listing via a one-time in-memory v1→v2 map (derive turns from user message indices); records it cannot map are skipped. It never writes v1 records.

### D5 — Capability matrix

Every Paseo provider capability is accounted for:

| Capability | v1 | Why / mechanism |
|---|---|---|
| `prompt.message` | yes | text + attachments composed into mini user message |
| `prompt.command` | yes | provider-owned `/compact`, `/status` |
| `prompt.image` | yes | OpenAI `image_url` content parts passed through mini's model layer |
| `prompt.steer` | yes | next-step-boundary injection into the active turn |
| `prompt.output_schema` | no | mini has no structured-output validator; refused with `UNSUPPORTED_PROMPT` |
| `session.can_stop_runtime` | yes | veto while turn/command/permission/queue/configure in flight |
| `session.archive` | yes | archived flag in store + persistence v2 |
| `session.unarchive` | yes | clears the flag |
| `session.configure` | yes | atomic live model/mode/thinking/options |
| `session.launch_wrap` | yes | spawn bridge under `config.wrap` |
| `session.list` | yes | store summaries, cwd/query filters, resumable persistence |
| `session.metrics` | yes | negotiated, cumulative measured metrics |
| `session.persistence` | yes | v2 persistence, replay before ready, metrics and revert tokens restored |
| `session.revert.conversation` | yes | token `{msgIndex}` truncation + context reset |
| `session.revert.files` / `session.revert.both` | no | no workspace snapshots in mini |
| `session.subsession` | no | no subagents in mini |
| `permission` | yes | per-action approval cards, deny reaches the model |
| `permission.tool_policy` | no | MCP-only policy; mini has no MCP client |
| `request.cancel` | yes | aborts probes and pending request work by request id |
| `timeline.plugin` | yes | `mini-submission` card + client renderer |

Timeline types used: `user_message`, `assistant_message`, `reasoning`, `tool_call` (shell detail), `error`, `notification`, `compaction`, `plugin`. No `todo` (mini has none).

### D6 — Model catalog, thinking ladder, and routing guard

No network discovery in v1. Catalog precedence: `MINI_SWE_MODELS` (env, `id|Label` comma list) if non-empty; otherwise the configured default model (`MSWEA_MODEL_NAME` from launch env or mini's global `.env`, reported by the selftest without secrets) as a single entry; otherwise an empty catalog with a diagnostic in `status`. When a list exists and `MSWEA_MODEL_NAME` is unlisted it is prepended. No hard-coded model ids. Thinking ladder from `MINI_SWE_THINKING` (comma list of ids; default `off,low,high,xhigh,max` mapped to no hint/`low`/`high`/`xhigh`/`max`; default `high`; `medium` never offered by default because the DeepSeek lane rejects it). `MINI_SWE_THINKING` unknown ids are dropped, and with no valid entries the default is "off". Cache key includes `MINI_SWE_MODELS`, `MSWEA_MODEL_NAME`, `MINI_SWE_THINKING`.

When an `apiBase` option is in effect, the bridge and host enforce: model id starts with `openai/` and appears in the session's committed catalog. If no `apiBase`, ids from the catalog are passed to LiteLLM as configured. Credentials are never accepted via options; `apiKey`/`OPENAI_API_KEY`/`modelKwargs.api_key` are rejected and env values are redacted from logs/errors.

### D7 — Provider options and controls

Validated option schema (unknown key or wrong type fails the request naming the key): `python` (string, default launch command), `apiBase` (http(s) URL string, unset), `modelKwargs` (object, `{}`), `modelClass` (`litellm` | `litellm_textbased` | `deterministic`, default `litellm`), `costTracking` (`default` | `ignore_errors`, default `ignore_errors`), `whitelist` (array of valid regex strings, `[]`), `repoMap` (`auto` | `off`, default `auto`), `contextClass` (`compact` | `truncate` | `full`, default `compact`), `contextWindow` (positive integer, unset), `compactThreshold` (0< x <1, default 0.9), `keepRatio` (0< x <=1, default 0.5), `costLimit` (>=0 number, default 3), `stepLimit` (>=0 int, default 0), `wallTimeLimit` (>=0 int seconds, default 0), `commandTimeout` (>=1 int seconds, default 120), `trajectoryPath` (string path, unset). **Live-appliable keys**: `model`, `mode`, `thinkingOption`, `whitelist`, `costLimit`, `stepLimit`, `wallTimeLimit`, `commandTimeout`, `trajectoryPath`. **Open-only keys**: `python`, `apiBase`, `modelKwargs`, `modelClass`, `costTracking`, `repoMap`, `contextClass`, `contextWindow`, `compactThreshold`, `keepRatio`; a `session.configure` that changes an open-only value fails the whole request with `OPTION_NOT_LIVE` and leaves state unchanged. Composer `select` controls (live keys only): `costLimit` (0,1,3,10,50; default "3"), `stepLimit` (0,25,50,250; default "0"), `commandTimeout` (30,120,600; default "120"), `wallTimeLimit` (0,300,900,3600; default "0"); validator accepts number or numeric string, control keys are reported as strings in committed `providerOptions`. `whitelist` patterns are compiled at open/configure; invalid fails. Option `python` only affects the bridge interpreter for sessions; status/installation still use the Paseo launch command and say so.

`repoMap` stays a provider feature (a compact pre-loaded file tree + declarations + tests + verification commands, ≤12,000 chars/2,000 files/3 s, omitted for <3 code files or <120 lines, first task only, never in timeline/title), moved from the bridge into `server/bridge/repo_map.py` with its existing unit scenarios and the A/B evaluation.

### D8 — Testing and tooling

Node 26 built-in test runner for TS/JS (no new test dependency), type stripping enabled; `tsc --noEmit` for types; Zod for runtime schemas (already a devDependency, also allowed in the plugin runtime bundle). Python bridge tests use `unittest` with the pinned mini-swe-agent 3.1.0 virtualenv; deterministic test models avoid network. Layers:

1. **Unit/contract (`test/*.test.mjs` + `test/bridge_*.py`)**: catalog precedence/thinking; option validation; frame schema; provider capability gating with SDK `negotiateProviderCapabilities` and `parseProviderEvent`; store path safety/atomic writes/v1 map; session state machine against a fake bridge; tool card mapping; replay derivation; redaction; docs/packaging/coverage matrix checks.
2. **Bridge e2e (`test/bridge_e2e.py` + `test/bridge_scenarios.py`)**: spawn the real bridge with the pinned mini and deterministic model script: turn/submission, multi-turn, steer, per-action approve/deny, whitelist/yolo, interrupt kills process group, timeout, step/limit stops, context compact/truncate/full, resume/replay/revert, images/attachments, live configure, trajectory export, version gate. Also a contract test importing every mini symbol/field used.
3. **Live acceptance (`scripts/live_acceptance.py` or `test/live/*.mjs`, opt-in)**: against the running Paseo daemon/CLI 0.22.3 and gateway model; verifies icon/models/modes/controls in Paseo listing, real session turn, reasoning/tool cards/submission, permission allow/deny, steer, interrupt, live configure, persistence across reload, list/search, archive/unarchive, rewind, image input, metrics; writes a JSON report with versions/timestamps; runbook in `docs/deployment.md`.
4. **Mutation (`scripts/mutation-check.py` + `scripts/tests/mutants/*.json`)**: adapted from the sibling provider's fail-closed runner; suite covers capability gating, per-action permission, cancel kill, context-window resolution, redaction, path safety, version gate; `--selftest` and `--min-killed`.

`docs/coverage-matrix.md` is machine-checked: every negotiated capability, control, command, timeline kind, and option has a mapped test id that exists in the suites. `docs/seams.md` is the prose map of Paseo→provider and provider→mini seams with test references.

### D9 — Delivery, deployment, rollback

Repository `overlabbed-com/paseo-mini-swe-provider`, default branch `main`, MIT. `paseo-plugin.json` keeps `id: mini-swe-provider`, name `mini-swe-agent`, requirement `>=0.20.1` (all APIs used exist in 0.20.1; devDependency pinned to 0.22.3 and CI tests against it; raise the manifest floor if a newer API is adopted). `package.json` version `1.0.0`, files list includes `paseo-plugin.json`, `OVERVIEW.md`, `icon.svg`, entries, `client/`, `server/`, `shared/`. CI `.github/workflows/test.yml`: ubuntu-latest, Node 26, `npm ci`, typecheck, `npm test`, Python 3.13 venv with `pip install mini-swe-agent==3.1.0`, bridge e2e, coverage/packaging checks, mutation gate. Live acceptance is opt-in and recorded.

Deployment runbook: the Director confirmed `overlabbed-com/paseo-mini-swe-provider`; push `main` + tag `v1.0.0`, wait for green CI on the tagged commit, install `paseo plugin install git:https://github.com/overlabbed-com/paseo-mini-swe-provider.git` (runtime id `mini-swe-provider`, replacing the early directory install at `/Users/tmiller/repos/mini-swe-provider` only after the new plugin is proven from a scratch test install or the local folder; keep the early directory untouched as rollback), verify `paseo plugin ls`, `paseo provider diagnostic mini-swe`, live prompt readback. Rollback: install the early directory path again (id kept) or previous tag and reload; user history stays in `~/.paseo/plugin-data/mini-swe-provider/sessions` (v1 records preserved).

### D10 — Improvement loop

`scripts/trajectory_analysis.py` (frames and mini trajectory input), `scripts/eval.py` with `offline` (deterministic, in CI) and `live` (opt-in, gateway) modes over a fixed task suite (`evals/tasks/*.json`: bug fix, multi-file edit, test writing, timeout/denial resilience), `scripts/compare_eval.py` with thresholds, baselines in `evals/baselines/`, experiment records in `docs/experiments/` and `docs/improvements.md` backlog. First experiment after deployment: `repoMap: auto` vs `off` on the live model with per-task metrics (calls, tokens, cost, duration, read:edit ratio), verdict recorded. README quantified claims must cite an experiment.

## Risks / Trade-offs

- [mini 3.1.0 is recent and its docs lag the code] → pin 3.1.0 in CI, contract test imports every used symbol and signature, version gate `>=3.1.0,<4`, written upgrade checklist.
- [The multi-turn driver is an override of `run`] → reuse mini's `step`, exceptions and observation formatter; contract tests against deterministic fixtures assert exit statuses and counters; keep the driver small.
- [Gateway model ids lack LiteLLM price/context metadata] → require/derive `contextWindow`; document that cost is 0 under `cost_tracking: ignore_errors` so step/wall limits are the real brakes; registry file option.
- [Compaction token estimation returns None without a reported `total_tokens`] → wrapper preserves raw response so usage.total_tokens is available; test a response with and without usage; strategy `full` is an escape hatch.
- [Store/persistence schema change could orphan early sessions] → v1→v2 in-memory mapping, atomic writes, tests with corruption and traversal ids; early records left on disk.
- [Running commands unsandboxed on the daemon host] → default `confirm`, explicit `yolo`, per-action approval, output disclosure, no claims of sandboxing.
- [Live acceptance depends on gateway/model availability] → opt-in lane with recorded versions, local deterministic layers carry CI, live lane runs before release and experiment begins.
- [Replacing the live plugin could interrupt running agents] → do it at a chosen checkpoint, keep rollback directory, verify readback and one prompt.

## Migration Plan

1. Initialize repo, OpenSpec, official icon/notices, packaging, docs skeleton (this change's draft is the first commit).
2. Build the provider and bridge, land each layer with its tests; local directory install for development (`paseo plugin install <path> --id mini-swe-provider` on a test daemon or reload the existing directory after pointing it at the new folder).
3. Create/confirm the GitHub repository, push `main`, tag `v1.0.0`, wait for CI green on the tag.
4. Install from GitHub on the Paseo daemon, verify readback (`paseo plugin ls`, `paseo provider diagnostic mini-swe`, live prompt), record live acceptance report. Keep the early directory as rollback.
5. Run the live baseline eval and the repoMap A/B experiment, record results; update the backlog.
6. Sync specs and archive the change after verification.

Rollback: reinstall the early directory plugin (`paseo plugin install /Users/tmiller/repos/mini-swe-provider --id mini-swe-provider`), reload, confirm running and one prompt; or checkout the previous tag of the new repo and install that. No session history is deleted.

## Open Questions (deferrable)

- Whether to add mini's Responses-API model class (`litellm_response`) and OpenRouter/Portkey classes as first-class `modelClass` choices after v1; the option validator can widen without a spec change.
- Whether an opt-in git-snapshot mode is worth adding `session.revert.files` later; not required to satisfy the current capability contract.
