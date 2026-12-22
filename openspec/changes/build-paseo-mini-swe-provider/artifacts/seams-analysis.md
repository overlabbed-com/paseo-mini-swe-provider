# Seams and agent analysis — checkpoint artifact

Analyzed 2026-12-22 UTC (2026-12-21 Pacific) on the Mac Studio for the OpenSpec change `build-paseo-mini-swe-provider`. Every claim below names its instrument. Paths:

- `EARLY` = `/Volumes/StudioStorage/repos/mini-swe-provider` (early provider, branch `feat/paseo-provider` at `f06f364`, no remote)
- `MINI` = `/Users/tmiller/.local/mini-swe/lib/python3.15/site-packages/minisweagent` (installed mini-swe-agent 3.1.0)
- `SDK` = `@getpaseo/plugin` 0.22.3 types (unpacked from npm to `/tmp/paseo-sdk-0.22.3/package/dist/server/provider.d.ts`; early repo ships 0.20.1 in `node_modules`)
- `NEW` = `/Users/tmiller/Documents/repos/paseo-mini-swe-provider` (this repository)

## 1. Versions and current deployment

| Fact | Evidence |
|---|---|
| Installed mini-swe-agent is 3.1.0; PyPI latest is 3.1.0; upstream tag `v3.1.0` is commit `eea7bc9f9c5eed05a176203c4eb8734c95d26e1e` (2026-12-18T22:49:01Z) | `~/.local/mini-swe/bin/python -c "import importlib.metadata..."` → 3.1.0; `curl https://pypi.org/pypi/mini-swe-agent/json` → info.version 3.1.0; `gh api repos/SWE-agent/mini-swe-agent/commits/main` |
| Upstream installed files match tag `v3.1.0` (only four README files absent from the wheel) | `diff -rq` installed package vs tag clone `/tmp/mini-swe-upstream-v3.1.0-audit` |
| Paseo CLI and daemon are 0.22.3; early repo pins plugin SDK 0.20.1 | `paseo --version` → 0.22.3; `paseo daemon status --json` → daemonVersion 0.22.3; `EARLY/node_modules/@getpaseo/plugin/package.json` version 0.20.1 |
| SDK 0.20.1 → 0.22.3 adds only optional `mcp` identity fields on permission/tool-call types; the 21 capability names and protocol version 1 are unchanged | `diff -u EARLY/node_modules/@getpaseo/plugin/dist/server/provider.d.ts /tmp/paseo-sdk-0.22.3/package/dist/server/provider.d.ts` |
| Early plugin is installed from directory `/Users/tmiller/repos/mini-swe-provider` and running | `paseo plugin ls` row `mini-swe-provider running yes /Users/tmiller/repos/mini-swe-provider` |
| Live provider config: `command: ["/Users/tmiller/.local/mini-swe/bin/python"]`, options `apiBase: http://192.168.20.240/v1`, `modelKwargs.max_tokens: 32768`, `costTracking: ignore_errors`, env `MINI_SWE_MODELS=openai/muse-glimmer-abliterated-nvfp4|Muse Glimmer 1.5 30B Abliterated NVFP4 (local)`, `MSWEA_MODEL_NAME=openai/muse-glimmer-abliterated-nvfp4` | redacted read of `~/.paseo/config.json` `agents.providers.mini-swe` |
| Gateway `/models` currently returns `d3`, `deepseek-v4.1-flash`, `lfm25-harness`, `muse-glimmer-abliterated-nvfp4`, `nemotron-embed`, `nemotron-rerank`; `glm-5.3-flash` is absent | `curl -H "Authorization: Bearer $OPENAI_API_KEY" http://192.168.20.240/v1/models` (token read from mini's `.env`, never printed) |
| Paseo provider diagnostic reports Ready and `Models: 1` (the env override) | `paseo provider diagnostic mini-swe` |
| Node 26.15.1, OpenSpec 2.3.0, git user Todd Miller, plugins enabled on the daemon | `node --version`, `openspec --version`, `~/.paseo/config.json` `pluginsEnabled: true` |

## 2. mini-swe-agent 3.1.0 — the seams the agent exposes

### 2.1 Object graph and loop

- `AgentConfig` fields (`MINI/agents/default.py:20-38`): `system_template`, `instance_template`, `step_limit` (0), `cost_limit` (3.0), `wall_time_limit_seconds` (0), `max_consecutive_format_errors` (3), `output_path` (None), `context` (`{}` → **compact**).
- `DefaultAgent(model, env, *, config_class=AgentConfig, **kwargs)` (`MINI/agents/default.py:42-54`) builds a context manager at construction: `get_context_manager(self.config.context)` → `CompactContext` by default (`MINI/context/__init__.py:8-28`).
- `step()` = `execute_actions(query())` (`MINI/agents/default.py:130-132`).
- `run(task)` (`MINI/agents/default.py:92-128`) **clears `self.messages = []` on every call** (`:95`), renders system/user templates, loops `step()`, catches flow exceptions, saves in `finally`, and returns only the final message's `extra`. It cannot be called per turn twice on one conversation.
- `query()` (`MINI/agents/default.py:134-156`): checks step/cost limits (`LimitsExceeded`), wall time (`TimeExceeded`), increments `n_calls`, calls **`self.model.query(self.context(self))`** (`:153`), adds cost, appends the message.
- `execute_actions()` (`MINI/agents/default.py:158-161`): list comprehension over `message["extra"]["actions"]` calling `env.execute(action)`, then formats observations through the model. A raised flow exception stops remaining actions and skips observation formatting for completed ones.
- `add_messages`, `get_template_vars`, `handle_uncaught_exception`, `serialize`, `save` are public and overridable (`:73-90`, `:163-196`).
- **No hook registration API** exists (`grep` for `on_step_start|on_step_end|on_action|hooks` returned nothing). `query()`'s docstring says "Override to add hooks" (`:135`). Official extension style is subclassing/overriding public methods (`upstream docs/advanced/control_flow.md:59-123`, `cookbook.md:124-149,225-287`) or setting `model_class`/`agent_class`/`environment_class` to a full import path.
- Exceptions (`MINI/exceptions.py`): `InterruptAgentFlow`, `Submitted`, `LimitsExceeded`, `TimeExceeded` (subclass of Limits), `UserInterruption`, `FormatError`. There are no `CostLimitExceeded`/`StepLimitExceeded`/`TimeoutError` symbols.
- Exit statuses come from role-`exit` messages: `Submitted`, `LimitsExceeded`, `TimeExceeded`, `RepeatedFormatError`, or an uncaught exception's class name (`MINI/agents/default.py:104-123`).

### 2.2 Model layer

- `Model` protocol (`MINI/__init__.py:43-61`): `config`, `context_window` property, `query`, `format_message`, `format_observation_messages`, `get_template_vars`, `serialize`. `query_text` is not in the protocol but **required by `CompactContext`** (`MINI/context/compact.py:64`).
- Built-in aliases (`MINI/models/__init__.py:78-89`): `litellm` (default), `litellm_textbased`, `litellm_response`, `openrouter*`, `portkey*`, `requesty`, `deterministic`. Without explicit `model_class`, `get_model()` always returns `LitellmModel` (`:110-113`).
- `LitellmModelConfig` (`MINI/models/litellm_model.py:27-48`): `model_name`, `model_kwargs` (`api_base`, `reasoning_effort`, `max_tokens` pass straight into `litellm.completion`), `context_window`, `cost_tracking` (`default` | `ignore_errors`), `litellm_model_registry` (path registered with litellm at init), observation templates, `multimodal_regex`.
- **Context-window trap.** `LitellmModel.context_window` returns `config.context_window` or `litellm.get_model_info(model_name)["max_input_tokens"]`; failure raises `ValueError("Please set `model.context_window`.")` (`MINI/models/litellm_model.py:68-74`). Measured: constructing `LitellmModel(model_name="openai/muse-glimmer-abliterated-nvfp4", cost_tracking="ignore_errors")` then reading `.context_window` raises that ValueError. With the default `CompactContext`, the first `query()` reaches `self.context(self)` → `.context_window` → raises **before any HTTP request**. This is the primary live-path breakage of the early version.
- Successful `query()` returns `response.choices[0].message.model_dump()` plus `extra = {actions, response (raw dump), cost, timestamp}` (`MINI/models/litellm_model.py:111-117`). `actions` is a list `{command, tool_call_id}`; multiple bash calls in one response are supported (`MINI/models/utils/actions_toolcall.py:53-76`). Text-based mode requires exactly one regex-extracted command (`MINI/models/utils/actions_text.py:15-40`).
- Token usage lives in `message.extra.response.usage` for Chat models; cost in `extra.cost`; reasoning text in the message's `reasoning_content`/`reasoning` (inspector reads `reasoning_content`, `MINI/run/utilities/inspector.py:213-219`). Usage is not normalized by mini.
- **Retry trap.** `LitellmModel.abort_exceptions` does not include `BadRequestError` (`MINI/models/litellm_model.py:52-59`); Tenacity retries 10 times with 4–60 s backoff (`MINI/models/utils/retry.py:9-25`), so one HTTP 400 (bad `reasoning_effort`, unknown parameter) costs minutes. A subclass adding `BadRequestError` to `abort_exceptions` fixes it without touching mini.
- Cost: `litellm.completion_cost`; zero/unknown cost under `ignore_errors` becomes 0.0 (`MINI/models/litellm_model.py:133-151`). With gateway ids unpriced, `cost_limit` never fires; step/wall limits are the real brakes.
- Multimodal: `expand_multimodal_content` extracts `<MSWEA_MULTIMODAL_CONTENT>` tagged URLs/data URLs when `multimodal_regex` is set (`MINI/models/utils/openai_multimodal.py:7-50`). With the regex empty, `format_message` passes a `content` list through unchanged, so a user message can carry OpenAI `image_url` parts directly. The Responses API path is incomplete for images.
- `query_text()` performs a plain-text call (used by compaction), keeps tools declared with `tool_choice: none`, and charges cost (`MINI/models/litellm_model.py:120-131`).

### 2.3 Environment layer

- `LocalEnvironmentConfig`: `cwd`, `env`, `timeout=30` (`MINI/environments/local.py:13-16`). `execute(action, cwd="", timeout=None)` runs `subprocess.Popen(command, shell=True, start_new_session=posix, stdout/stderr merged)`, merges `os.environ | config.env`, returns `{output, returncode, exception_info}`; on timeout or exception it returns `returncode: -1` with `exception_info` (it does not raise) (`:24-43`, `:72-92`).
- Submission: a command whose first output line is `COMPLETE_TASK_AND_SUBMIT_FINAL_OUTPUT` with returncode 0 raises `Submitted`, whose exit message carries the rest of the output as `submission` (`MINI/environments/local.py:45-56`).
- Confirmation lives in `InteractiveAgent`, not `DefaultAgent` or `LocalEnvironment` (`MINI/agents/interactive.py:24-30,124-182`). `mode` is `confirm|yolo|human`, `whitelist_actions` regexes match from the start via `re.match`, `confirm_exit` defaults true. The built-in confirmation asks **once for the whole batch** of commands; a rejection raises `UserInterruption` and the `finally` block formats synthetic "action was not executed" observations for all proposed actions while preserving outputs already collected (`:124-139`).
- No cancellation token, async task, or signal handler exists; only the timeout path kills the process group. Model calls are synchronous blocking.
- Other environments (docker, singularity, bubblewrap, contree, swerex) exist but are out of scope for this local provider (`MINI/environments/__init__.py:8-16`).

### 2.4 Context management (new in 3.x; default on in 3.1)

- `full` returns all messages; `truncate` keeps system+task plus recent assistant turn boundaries when tokens reach `threshold * context_window` (default 0.9; `keep_ratio` 0.5); `compact` asks the model to summarize and replaces messages after the first two with a summary user message (`MINI/context/full.py`, `truncate.py:32-63`, `compact.py:36-88`).
- **Token estimate requires reported `total_tokens`.** `estimate_context_tokens` reads the latest assistant's raw response usage (`total_tokens`) and returns `None` if unavailable (`MINI/context/_utils.py:29-35`). If `None`, both compact and truncate silently do nothing. The raw response must be preserved so `usage.total_tokens` survives.
- `CompactContext` appends a summary message with `extra.compaction = {replaced_messages, request, response}`, sets `start` to that message's index, increments `n_compactions`, and charges `n_calls`/cost for the summary call (`MINI/context/compact.py:62-88`). These summary calls bypass `model.query`; only a model wrapper that also wraps `query_text` (and the agent's counters) sees them.
- `TruncateContext` leaves `agent.messages` intact; only the sent slice changes, recorded in `serialize()` as `info.context.{start, n_truncations}` (`MINI/context/truncate.py:57-63`). Compaction state is `{start, n_compactions}` (`compact.py:87-88`). `DefaultAgent.save()` merges `context.serialize()` into `info.context` (`MINI/agents/default.py:181-186`).
- No callbacks; compaction is observable via the summary message and via `serialize()` counters. `full` restores the old "send everything" behaviour.

### 2.5 Tools, CLI, trajectory

- Still one bash tool, no MCP client, no todo list, no subagents, no output-schema enforcement, no general slash commands (`grep` over installed package; `BASH_TOOL` at `MINI/models/utils/actions_toolcall.py:11-27`). Multiple tool calls per message are supported. Interactive's `/y`, `/c`, `/u` are terminal prompts, not a command framework.
- `mini` CLI flags: `-m/--model`, `--model-class`, `--agent-class`, `--environment-class`, `-t/--task`, `-y/--yolo`, `-l/--cost-limit`, `-c/--config`, `-o/--output`, `--exit-immediately` (`MINI/run/mini.py:54-105`). No resume/replay flag. `mini-extra` provides `config`, `inspect`, `swebench`, `programbench`.
- Trajectory: `trajectory_format: "mini-swe-agent-1.1"`, `info.model_stats.{instance_cost, api_calls}`, `info.config.{agent, model, environment}`, `info.mini_version`, `info.exit_status`, `info.submission`, `messages` (includes compacted-out messages and summary messages) (`MINI/agents/default.py:163-196`). `save(path)` writes pretty JSON overwriting each step; `output_path=None` writes nothing. No loader/resume API exists; resuming is an embedder responsibility.
- Message shapes vary by model: Chat tool messages `role:"tool"` with `tool_call_id`; text-based observations `role:"user"`; Responses items `object:"response"`/`type:"function_call_output"`; exit messages `role:"exit"`; denial/format messages `role:"user"` with `extra.interrupt_type`; compaction summary `role:"user"` with `extra.compaction`.

### 2.6 What this unlocks for the provider (priority order)

1. Surface 3.1 compaction as `compaction` timeline items and let users choose `contextClass` (`compact`/`truncate`/`full`) with a known `contextWindow`.
2. Subclass `DefaultAgent` and override public `run`/`query`/`execute_actions`/`add_messages` to emit real-time events without monkey-patching instances.
3. Wrap mini's Model and Environment interfaces for telemetry, approval and cancellation while keeping parsing/observations/compaction inside mini.
4. Per-action approval over Paseo permission cards (stricter than InteractiveAgent's batch prompt) while reusing mini's rejection messages and partial-output observation formatting.
5. Live controls for step/cost/wall-time/command timeout and context strategy; truthful exit statuses.
6. Persisted context state + trajectory export as the improvement-loop data source.
7. Images as `image_url` content parts; reasoning text; measured token usage from raw responses.

## 3. Paseo provider surface (SDK 0.22.3)

- Registration (`SDK` `ProviderRegistration`): `id`, `label`, `description`, `icon` (plugin-relative self-contained SVG), `docsUrl`, `command`, `launchWrap`, `requiresConfiguration`, `catalogRefresh`, `getCatalogCacheKey`, `status`, `installation` (`inspect`, `checkForUpdates`, `update`), `connect`.
- Protocol version 1; connection offers `send`/`onEvent`/`close`; `negotiateProviderCapabilities(request.capabilities, supported)`; `requireProviderCapabilities`; `parseProviderInput`; `parseProviderEvent`.
- **21 capabilities**: `prompt.message`, `prompt.command`, `prompt.image`, `prompt.output_schema`, `prompt.steer`, `session.can_stop_runtime`, `session.archive`, `session.configure`, `session.launch_wrap`, `session.list`, `session.metrics`, `session.persistence`, `session.revert.both`, `session.revert.conversation`, `session.revert.files`, `session.subsession`, `session.unarchive`, `permission`, `permission.tool_policy`, `request.cancel`, `timeline.plugin`.
- Inputs: `catalog`, `sessions`, `session.open`, `session.prompt`, `session.interrupt`, `session.permission`, `session.configure`, `session.revert`, `session.archive`, `session.unarchive`, `session.can_stop_runtime`, `session.close`, `request.cancel`.
- Events: `catalog`, `sessions`, `request.completed`, `request.failed`, `session.opened`, `session.ready`, `session.closed`, `session.runtime_failed`, `session.persistence`, `session.prompt_result`, `session.turn`, `session.usage`, `session.metrics`, `session.config`, `session.commands`, `session.permission`, `session.permission_resolved`, `session.notice`, `timeline.item`, `session.can_stop_runtime`.
- Timeline items: `user_message`, `assistant_message`, `reasoning`, `tool_call` (detail types shell/read/edit/write/search/fetch/etc.), `todo`, `error`, `notification`, `compaction`, `plugin` (renderer registered by kind+version in client).
- Rules that shape the design (from `https://paseo.sh/docs/plugins/providers.md` fetched 2026-12-22): complete snapshots reused by item id; exactly one `prompt_result` per `clientMessageId`; every started turn exactly one terminal state; replay old turns' `completed` events with metrics before `session.ready`; conversation rewind requires core restoration + persistence; `session.configure` is all-or-nothing, `null` resets, committed values come back in `session.config`; controls only for live-applicable keys; `can_stop_runtime` must not mutate and returns true only when runtime release loses no work; `request.cancel` aborts work by request id; installation callbacks must respect `launch.resolved === false`; publish/verify with real agent; custom renderer must work on mobile/desktop React Native primitives.

**Not addressable by mini (v1 refuses, does not advertise):** `prompt.output_schema` (no structured-output validation), `session.revert.files` / `session.revert.both` (no workspace snapshot), `session.subsession` (no subagents), `permission.tool_policy` (MCP-only; no MCP client). Everything else (16 capabilities) is implementable — see design D5.

## 4. Early version teardown

### 4.1 What exists and what passed today

- `server/provider.ts` 376 lines (registration, probe/installation, connection dispatch), `server/internal/session.ts` 594 (session state machine, frame→timeline mapping), `server/internal/catalog.ts` 173 (models/modes/thinking/controls), `server/internal/bridge.ts` 177 (spawn/materialise/NDJSON/terminate), `server/internal/store.ts` 111 (JSON snapshots/list), `server/bridge/mini_bridge.py` 1,092 (bridge driving mini), `client/submission.tsx` 46 (plugin timeline card), tests 304 lines (`node --test`, one Python e2e script).
- Ran in `EARLY` on 2026-12-22: `npm test` → 4 tests pass (embedded-source drift, three thinking-ladder checks); `npm run typecheck` → clean; `/Users/tmiller/.local/mini-swe/bin/python server/bridge/mini_bridge.py --selftest` → `{"ok": true, ..., "version": "3.1.0", "modelClass": "litellm"}`; `MSWEA_SILENT_STARTUP=1 python3 test/bridge_e2e.py --python <venv>` → all 6 scenarios pass (turn/submission, confirm-card emitted, replay, interrupt canceled, repo map, map pre-load on small tree). So the deterministic paths work on 3.1.0.
- Paseo daemon currently reports the plugin running with diagnostic Ready, version 3.1.0, Models 1. The README admits rewind, `session.list`, launch wrap and image input were "implemented but not exercised from the app UI".

### 4.2 Confirmed defects and gaps (evidence)

| # | Finding | Evidence |
|---|---|---|
| 1 | **Live model calls fail on mini 3.1.0 for gateway ids**: bridge creates `AgentConfig` without `context` and `LitellmModel` without `context_window`; default CompactContext reads `.context_window`, which raises `ValueError("Please set `model.context_window`.")` before HTTP. Deterministic test model masks it (`context_window = 1_000_000`). | `EARLY/server/bridge/mini_bridge.py:281-290` (agent config has no `context`), `:259-265` (LitellmModel without context_window); `MINI/agents/default.py:153`, `MINI/models/litellm_model.py:68-74`; measured direct `.context_window` raises |
| 2 | **The bridge replaces the agent loop instead of extending it**: it assigns `agent.query` / `agent.execute_actions` on the instance and hand-rolls `run_turn` exception handling; it will drift from mini and misses `query_text`/context hooks. | `mini_bridge.py:298-349`, `:376-497` |
| 3 | **Batch approval hole**: `_confirm` returns after the first allowed command, so later non-whitelisted commands in the same assistant message execute without approval. InteractiveAgent's own semantics ask once for the whole batch; Paseo expects per-action decisions. | `mini_bridge.py:351-359`; `MINI/agents/interactive.py:162-182` |
| 4 | **Partial outputs lost on denial**: outputs from actions executed before a denial are collected but never added to the model's observations when `UserInterruption` propagates. | `mini_bridge.py:310-349`, `:439-445`; compare `MINI/agents/interactive.py:124-139` |
| 5 | **Context state is neither saved, restored nor reset**: persistence holds only messages/cost/nCalls/exitStatus/submission. Resume resets `CompactContext.start` to 2 (resends compacted-out history); rewind truncates messages but leaves `context.start` pointing past the new end. No compaction can ever be surfaced. | `mini_bridge.py:285-296`, `:485-494`, `:1014-1021`; `MINI/context/compact.py:50-54,87-88` |
| 6 | **Replay is lossy**: replayed user rows have no `revertToken` and no `clientMessageId`; replayed tool calls get fresh random ids; no reasoning, per-turn completed events or metrics are replayed; replay shows the repository-map prefix in the user row; a tool observation with role `user` (text-based mode) is mis-rendered as a human message. | `mini_bridge.py:951-982`; `EARLY/server/internal/session.ts:433-453`; Paseo replay rules in §3 |
| 7 | **Attachments are silently dropped**: `contentOf` only reads `.text`; forge change request, forge issue, GitHub PR/issue, review and uploaded-file attachments have no `.text` and vanish. Unknown types vanish too. Image parts only work for OpenAI-style content and are untested. | `EARLY/server/internal/session.ts:577-594` |
| 8 | **Live model switch bypasses the gateway guard**: the guard only runs in `build()` for the initial model; `configure` assigns `agent.model.config.model_name` directly with any string. Also `modelClass`, `apiBase`, `modelKwargs` are passed through without schema/type validation, and unknown option keys are ignored rather than rejected. | `mini_bridge.py:231-239`, `:1009-1010`, `:983-1012`; `EARLY/server/internal/session.ts:179-220` |
| 9 | **`session.configure`/`providerOptions` are not atomic or validated**: options merged blindly; no unknown-key/type errors; a change to context/model does not update context window; only 3 controls (cost/step/command timeout) exist; no wall time, context strategy, whitelist validation. | `EARLY/server/internal/session.ts:179-220`; `EARLY/server/internal/catalog.ts:95-173` |
| 10 | **Missing capabilities**: no `prompt.command`, no `session.archive`/`session.unarchive` (fall through to "Unsupported operation"), no per-prompt output-schema refusal, no session search beyond title substring, no `wall_time_limit` control. README's seam matrix calls `session.archive/unarchive` and `prompt.command` "not addressable" without testing whether Paseo-side commands could be provider-owned. | `EARLY/server/provider.ts:27-41` (capability list), `:224-315` (dispatch); `README.md` seam matrix |
| 11 | **Graceful close reported as a runtime failure**: `onExit` always emits `session.closed` with `BRIDGE_EXITED`, including exit code 0 after `close()`. | `EARLY/server/internal/session.ts:457-473`; `close()` `:252-258` |
| 12 | **`canStopRuntime` is too optimistic**: returns true when `!busy && !pendingPermission` only; ignores pending configure/revert, queued steers/prompts, and a dead bridge. | `EARLY/server/internal/session.ts:239-245` |
| 13 | **Store is collision-prone and non-atomic**: filename = sessionId with non-alphanumerics replaced by `_` (`a/b` and `a_b` collide), plain `writeFile` can leave partial JSON, no owner-only directory mode, no archive flag, hard 50-row cap, v1 shape only. Title derivation strips the repo-map separator correctly. | `EARLY/server/internal/store.ts:46-56`, `:59-90` |
| 14 | **Stale/unsafe catalog**: hard-codes `openai/glm-5.3-flash` (retired from gateway) and a cloud fallback id `anthropic/claude-sonnet-4-5-20250929` in `modelName()`; thinking ladder hard-coded from an old probe; no env-configurable thinking. | `EARLY/server/internal/catalog.ts:21-25`; `EARLY/server/internal/session.ts:520-524`; gateway `/models` probe |
| 15 | **Usage incomplete**: only `totalCostUsd` is sent; token counts, cached tokens, footer metrics and context metrics are absent even though mini's raw responses carry usage. `session.metrics` exists but only shows cost/calls/limit. | `EARLY/server/internal/session.ts:375-394`; `mini_bridge.py:840-866` |
| 16 | **Unofficial icon, no remote, no CI**: `icon.svg` is a hand-drawn terminal glyph, not the official mark; repo has no remote, no workflow, no coverage matrix, no mutation gate, no live acceptance harness. | `EARLY/icon.svg`; `git -C EARLY remote -v` empty; directory listing |
| 17 | **Imagined/duplicated source risk**: bridge source is embedded as `bridge-source.ts` and materialised to `/tmp/mini-swe-provider-<pid>/mini_bridge.py`; drift test exists, but temp directory permissions are default and the materialised copy is never cleaned up. | `EARLY/server/internal/bridge.ts:36-60`; `test/embedded-source.test.mjs` |

### 4.3 Test coverage of the early version

- Node tests (4): embedded source equality; three checks on the thinking ladder constants only. No provider/connection/session/store/client tests.
- Python bridge e2e (6 scenarios): prompt→bash→submit; confirm card emitted for a single command (stops before the answer, so the denial path is not actually verified); resume replays two plain messages (no tools/tokens/metrics/context); interrupt cancels a `sleep 30` (asserts canceled status only, not that the process died); repo map output; repo map pre-load on/off notice. No tests for multi-action approval, yolo/whitelist, configure, model switch, context compaction/truncation, context state resume, rewind, images/attachments, commands, archive/list, trajectory, version gate, 400 fast-fail, usage tokens, close behavior or cancellation of probes.
- Live verification claimed in README: catalog, session, prompt/turn, bash cards, submission card, approval card, cost metrics, two-turn resume. Not exercised from UI: rewind, list, launch wrap, image; never exercised: archive/unarchive (not implemented), compaction (not implemented), steer from UI.

## 5. What we keep, what changes

- Keep: provider ids (`mini-swe` / `mini-swe-provider`), config keys (`command`, `options.apiBase`, `modelKwargs`, `costTracking`, `python`, `whitelist`, `repoMap`, `MINI_SWE_MODELS`), repository-map feature (bounded, opt-out, measured), deterministic test-model e2e approach, embedded-bridge drift check, RN submission renderer.
- Replace: bridge adapter internals (public subclass/wrapper seams, context management, model wrapper, approved-per-action environment), protocol v2 with validation, persistence v2 with replay/revert integrity, store, catalog, option schema, provider registration/status/installation, official icon, docs and tests.
- Refuse honestly (do not advertise): output schema, file/both rewind, subsessions, MCP tool policy.

## 6. Checkpoint outcome — confirmed by the Director (2026-12-22 23:19 UTC / 3:19 PM Pacific)

1. **Target folder/repository — confirmed.** This session's worktree is `security-tuned-model` (wrong project). The new repository is `~/Documents/repos/paseo-mini-swe-provider`, and the GitHub repository is `overlabbed-com/paseo-mini-swe-provider` (the org had no mini-swe repo before this).
2. **Scope — confirmed.** The product is a Paseo provider for mini-swe-agent (like the early version), not a DeepSeek Harness-side plugin.
3. **Logo — confirmed.** The official mark is `docs/assets/mini_square.svg` (theme logo + favicon in upstream `mkdocs.yml`, 10,762 bytes, SHA-256 `14f549e2a0d3be26c587f188d467ef6ff1419f38671af3ca0dd86dd27ac76d02`), shipped as `icon.svg` with MIT attribution in `THIRD-PARTY-NOTICES.md`; `mini-swe-agent-banner.svg` is the wide README hero. Both assets and the notice are already committed.
4. **Non-addressable surfaces — confirmed for v1.** The provider refuses `prompt.output_schema`, `session.revert.files/both`, `session.subsession`, `permission.tool_policy` rather than simulating them; file snapshots via git can be a later opt-in.
5. **Proceed — spec only.** The Director asked to finalize the spec with all details and pick up the remaining work in a new session, with a link to the spec. The draft is complete and committed; implementation tasks remain unchecked.

See `artifacts/director-checkpoint.md` for the recorded answers.
