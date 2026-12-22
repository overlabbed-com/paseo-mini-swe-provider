# Bridge protocol v2 — implementation reference

This is the concrete wire contract between `server/` (TypeScript host) and `server/bridge/mini_bridge.py` (Python). It implements the behaviour specified in `specs/` and the decisions in `design.md` (D2–D7). Both sides validate every frame; unknown `t` values are ignored, malformed known frames fail the affected request (or turn) and never crash the process.

## Transport and lifecycle

- One bridge process per Paseo session: `python <materialised mini_bridge.py>`. The script carries the source of truth in `server/bridge/mini_bridge.py`; `npm run gen:bridge` writes `server/internal/bridge-source.ts`, and a test fails on byte drift.
- At start, before importing `minisweagent`, set `MSWEA_SILENT_STARTUP=1` and optionally `MSWEA_GLOBAL_CONFIG_DIR` to a private scratch dir if the caller supplies one. Set `litellm.suppress_debug_info = True` after import. stdout is protocol only; every diagnostic goes to stderr with a `[mini-bridge]` prefix.
- Framing: one JSON object per line, UTF-8, flushed. Host reads partial lines until newline; a non-JSON stdout line is logged truncated and dropped without failing the session. Host kills the child process tree on close/reload after a 2 s grace period; stdin EOF makes the bridge abort the active turn, kill any running command group and exit 0.
- Version gate: bridge sends `hello` immediately; host compares `protocol === 2` and `3.1.0 <= miniVersion < 4.0.0` before sending `open`. Unsupported → close child, fail open with `UNSUPPORTED_MINI_VERSION` / `UNSUPPORTED_PROTOCOL`.

### Bridge → host

| `t` | Fields | Meaning |
|---|---|---|
| `hello` | `protocol: 2`, `bridgeVersion`, `miniVersion`, `python`, `executable`, `configuredModel?` (from env/dotenv, no secrets), `baseUrl?` (only if set and not containing credentials) | First frame after start. `configuredModel` feeds the catalog fallback when no env override exists. |
| `opened` | `cwd`, `model`, `contextClass`, `contextWindow?` | Agent constructed; mini state restored when `resume` was supplied. No replay rows are emitted by the bridge. |
| `ready` | — | Bridge is ready for prompts. Host emits Paseo replay rows before `session.ready` after receiving this. |
| `assistant` | `turnId`, `id` (host may ignore), `text`, `reasoning`, `msgIndex` | One per model response. `text` and `reasoning` may be empty but at least one is non-empty. |
| `tool_start` | `turnId`, `callId`, `command`, `cwd` | Emitted immediately before a command executes (after approval). |
| `tool_end` | `turnId`, `callId`, `status` (`completed`\|`failed`\|`canceled`), `output`, `exitCode` (`number`\|`null`), `error?` | After the command finishes or is killed. `output` is the raw merged observation text. |
| `permission` | `turnId`, `id`, `command`, `cwd` | Host must answer with `approval`; exactly one pending per session. |
| `compaction` | `turnId?`, `id`, `phase` (`loading`\|`completed`), `trigger` (`auto`\|`manual`), `preTokens?`, `postTokens?`, `replaced?` (`[start,end]`) | Auto/manual compaction or forced truncation. `loading` only for summary-producing compaction. |
| `notice` | `turnId?`, `severity` (`info`\|`warning`\|`error`), `title`, `description` | Declined command, repository-map pre-load, trajectory write failure, etc. |
| `error` | `turnId?`, `requestId?`, `code`, `message`, `diagnostic?` | Request-scoped error when `requestId` is present; otherwise a turn/timeline error. `diagnostic` is logged only. |
| `usage` | `turnId?`, `usage: {inputTokens?, cachedInputTokens?, outputTokens?, totalCostUsd?, contextWindowMaxTokens?, contextWindowUsedTokens?}` | Measured values only; omit fields the provider did not report. Sent after model calls and at turn end. |
| `state` | `mini: {messages, cost, nCalls, exitStatus, submission, context}` | Full mini snapshot for host persistence. Emitted at `turn_end` (before it), after `rewound`, after `compacted`, and after `configured` when context state is initialized. |
| `turn_end` | `turnId`, `state` (`completed`\|`failed`\|`canceled`), `exitStatus` (`Submitted`\|`LimitsExceeded`\|`TimeExceeded`\|`RepeatedFormatError`\|`UserInterruption`\|`""`), `error? {message, code, diagnostic?}`, `metrics: ProviderMetric[]`, `unappliedSteers?: [{text, images?}]` | Exactly one per turn. Bridge already emitted `state` and `usage`. |
| `configured` | `requestId`, `model`, `contextWindow?` | Reply to `configure`. |
| `rewound` | `requestId`, `mini` | Reply to `rewind`; same shape as `state.mini`. |
| `compacted` | `requestId`, `mini`, `preTokens?`, `postTokens?`, `summary?` | Reply to `compact` after the forced compaction/truncation succeeded. |
| `interrupted` | `requestId` | Reply to `interrupt`: abort flag is set, any running command group has been killed. The terminal `turn_end` follows when the driver loop unwinds. |

### Host → bridge

| `t` | Fields | Meaning |
|---|---|---|
| `open` | `cwd`, `env`, `systemPrompt?`, `model`, `mode` (`confirm`\|`yolo`), `thinkingEffort?` (`string`\|`null`), `options` (validated provider options, see below), `capabilities: string[]`, `resumeMini?` (from persistence v2 `mini`), `history` (`replay`\|`skip`) | Builds model, environment, context manager and agent. `options` includes numeric `costLimit`, `stepLimit`, `wallTimeLimit`, `commandTimeout`, `contextWindow?`, `compactThreshold?`, `keepRatio?`, `contextClass`, `whitelist[]`, `repoMap`, `apiBase?`, `modelKwargs`, `modelClass`, `costTracking`, `trajectoryPath?`. |
| `prompt` | `turnId`, `text` (model-facing human prompt plus rendered attachments, never the repository map), `images?: [{mimeType,data}]` | Starts one turn. Bridge prepends the repository map to the first task when enabled and no messages exist. |
| `steer` | `turnId`, `text`, `images?` | Appended as a user message at the next step boundary of the active turn. Queued and drained by the agent thread (never mutate `messages` from the stdin reader). If the turn ends before a steer is applied, it is returned in `turn_end.unappliedSteers` and the host admits it as the next turn. |
| `approval` | `id`, `allow`, `message?` | Answer to the pending permission card. Unknown/duplicate id is ignored by the bridge; the host rejects the request. |
| `configure` | `requestId`, `changes: {model?, mode?, thinkingEffort?}` plus validated live `options` changes | Host already validated; bridge re-checks. Rejects open-only option changes with `OPTION_NOT_LIVE` when the value differs from the committed one. Replies `configured` or `error` with `requestId`. |
| `interrupt` | `requestId` | Sets the abort event, denies any pending permission, kills the running command group, replies `interrupted`. In-flight synchronous model calls finish before the turn can unwind (documented limitation). |
| `rewind` | `requestId`, `keepIndex` | Truncate `messages` to `keepIndex`, recompute context state (last `extra.compaction` message index ≥ 2 else start 2; count retained summaries; truncations reset to 0), emit `rewound`. Refused while a turn is active. |
| `compact` | `requestId`, `trigger` (`manual`) | Force compaction/truncation regardless of threshold. `full` → error `COMPACTION_DISABLED`; nothing to compact → `NO_COMPACTION`. Emits compaction frame(s), `state`, then `compacted`. |
| `shutdown` | — | Graceful exit; same as stdin EOF. |

## Mini adapter details

- **Agent class**: `PaseoAgent(DefaultAgent)` overrides public `run`/driver methods. It seeds the system message once (from `systemPrompt` base text + Paseo `config.systemPrompt` supplement, rendered through mini's `format_message`), appends each turn's user message (first turn uses `instance_template="{{task}}"` with task = map block + prompt when enabled; later turns use plain user messages), and loops `self.step()` with mini's exception semantics:
  - `Submitted` → append messages, emit `submitted`/exit, state `completed`, exitStatus `Submitted`.
  - `LimitsExceeded` / `TimeExceeded` → append exit messages, state `failed`, code `LIMITS`, exitStatus from exit message.
  - `FormatError` → credit cost from `messages[0].extra.cost`, increment consecutive counter, append messages, emit `error` row; at `max_consecutive_format_errors` append mini's exit message (`RepeatedFormatError`), state `failed`, code `REPEATED_FORMAT_ERROR`.
  - `UserInterruption` → append messages; if abort set → state `canceled`; else emit notice "Command declined" and continue the loop.
  - `_Aborted` from environment abort → state `canceled`.
  - Other exceptions → state `failed`, code `BRIDGE_EXCEPTION` with diagnostic; then bridge stays usable for the next prompt.
  - Clear the abort flag after the turn ends, not at start, so an early interrupt still cancels.
- **System prompt base**: mini's `mini.yaml` wording for a single bash tool on a real machine, the fresh-subshell rule, read-small/file-edit guidance, and the exact submission command (`echo COMPLETE_TASK_AND_SUBMIT_FINAL_OUTPUT`); keep it in `server/bridge/prompts.py` or a single string in the bridge. The Paseo `config.systemPrompt` supplement is appended once under "Additional instructions". The repository map block is prepended to the first *user* message, never the system message (measurement in the early provider showed the map is followed when it rides with the task).
- **Model**: choose `LitellmModel`, `LitellmTextbasedModel` or `DeterministicToolcallModel` by `modelClass`. Pass `model_name`, `model_kwargs` (merged with `api_base` and `custom_llm_provider: "openai"` when `apiBase` is set), `cost_tracking`, `context_window`, and `litellm_model_registry` when configured. Wrap in `RecordingModel` that proxies all protocol methods plus `query_text`, emits `usage`/assistant extraction (content, reasoning_content/reasoning, actions, `extra.response.usage`), and leaves the message dict untouched. Use a `LitellmModel` subclass adding `BadRequestError` to `abort_exceptions`. Resolve context window: explicit option → registry entry for model → `litellm.get_model_info` → fail open with `CONTEXT_WINDOW_REQUIRED` when the strategy is `compact`/`truncate`; `full` needs none.
- **Environment**: subclass `LocalEnvironment` with `abort` event and a poll loop around `Popen` (start_new_session on POSIX) so abort kills the process group immediately; timeout follows mini's `TimeoutExpired` → `returncode:-1` observation. Before executing an action, if mode is `confirm` and the command matches no `whitelist` regex, ask the host; a deny raises `UserInterruption` with mini's `UserRejection` wording. `execute_actions` override follows `InteractiveAgent` (`try/finally` around the loop, format observations for outputs collected so far) and asks per action. Each executed action emits `tool_start`/`tool_end`.
- **Context**: construct `get_context_manager({context_class, threshold?, keep_ratio?})`; wrap in `ObservedContext` that emits `compaction` frames: on `CompactContext`, emit `loading` before calling mini's context, then after it appends a summary message emit `completed` with `preTokens` from the `estimate_context_tokens` input and `replaced`; for `TruncateContext`, compare `start` before/after and emit `completed` when it advances; manual `/compact` sets a one-shot force flag. Restore persisted `start`/counters after construction (clamp to message length); persist via `serialize()`. Summary calls go through `RecordingModel.query_text` and count in `agent.n_calls`/`agent.cost` as mini does.
- **Repository map**: port the early `repo_map` logic to `server/bridge/repo_map.py` unchanged in behaviour (budgets 12,000 chars, 2,000 files, 3 s, minimum 3 files/120 lines, skip dirs/suffixes, declaration regexes, Python AST). The bridge writes the map into the first model message only when `repoMap` is `auto`/`on` and the conversation has no messages; emits a `notice` "Repository map pre-loaded". The host keeps the human prompt and title separate from the model-facing prefix.
- **Snapshot**: `mini = {messages, cost, nCalls, exitStatus, submission, context: context.serialize()}`; `exitStatus`/`submission` read from the last role-`exit` message's `extra`. Restore `messages`, `cost`, `nCalls`, context state; never reset messages on resume.
- **Trajectory**: on request or at turn end when `trajectoryPath` is set, write atomically (`tmp` then rename) the JSON from `agent.serialize()` (mini-swe-agent-1.1 format); on OSError emit a warning notice, never fail the turn.

## Persistence v2 and replay derivation (host)

```json
{
  "v": 2,
  "sessionId": "paseo-session-id",
  "cwd": "/abs/workspace",
  "title": "first human prompt or config.title",
  "archived": false,
  "updatedAt": "2026-12-22T23:00:00.000Z",
  "mini": { "messages": [], "cost": 0, "nCalls": 0, "exitStatus": "", "submission": "", "context": { "contextClass": "compact", "start": 2, "n_compactions": 0 } },
  "turns": [
    { "turnId": "uuid", "clientMessageId": "paseo-id", "userIndex": 2, "userText": "human prompt",
      "state": "completed", "exitStatus": "Submitted", "startedAt": "iso", "endedAt": "iso",
      "metrics": [{ "label": "Model", "value": "openai/..." }, { "label": "Elapsed", "value": "12.4s" }] }
  ]
}
```

- The bridge owns `mini`; the host owns `v`, `sessionId`, `cwd`, `title`, `archived`, `updatedAt`, `turns`. On `open` with persistence, the host sends `persistence.mini` to the bridge as `resumeMini`.
- **Live timeline tokens**: when the host admits a prompt it computes `userIndex = mini.messages.length` from the last snapshot, emits the user row with `revertToken: { msgIndex: userIndex }` and `clientMessageId`, and records the turn. (If a compaction appended a summary inside a previous turn, the turn-end snapshot already includes it.)
- **Replay** (`history: "replay"`): after `opened`/`ready` from the bridge, before `session.config`/`session.ready`, iterate `turns` in order and `mini.messages.slice(userIndex, nextUserIndex)`. Emit `user_message {id: "user:"+turnId, text: turn.userText, clientMessageId?, revertToken: {msgIndex: userIndex}}`. Then normalize each message:
  - assistant: emit `reasoning` if `reasoning_content`/`reasoning` non-empty, `assistant_message` if text non-empty; remember actions in order with call ids; content may be a string or list of text parts.
  - tool observation (role `tool` with `tool_call_id`, or a `role:"user"` message whose `extra` carries `raw_output`/`returncode`, or Responses `function_call_output`): match the next action by call id (or in order for text-based); emit the final tool card snapshot `completed`/`failed` with output and exitCode.
  - compaction summary (`extra.compaction`): emit `compaction {status:"completed", trigger:"auto", preTokens?}`.
  - exit message (`role:"exit"`): emit `plugin` item `mini-submission {text, exitStatus}`.
  - format-error / rejection `role:"user"` messages: emit an `error` or `notification` summary row where the live session emitted one (keep replay proportional; never emit them as user_message).
  - after the turn's rows emit `session.turn {turnId, state, metrics}` from the stored turn.
  - `history: "skip"` emits none of the above.
- **Rewind**: `session.revert` token `{msgIndex}` → refuse while busy; ask bridge `rewind keepIndex=msgIndex`; on `rewound` set `mini = frame.mini`, drop turns with `userIndex >= msgIndex`, emit `session.persistence`, complete. Paseo closes and reopens with the new persistence; replay shows only retained rows.
- **Archive/unarchive**: input carries only persistence; find the stored record by `persistence.data.sessionId`, set `archived` true/false, write atomically, emit `request.completed`. Store listing excludes archived records.
- **Store**: `<PASEO_HOME or ~/.paseo>/plugin-data/mini-swe-provider/sessions/<prefix>-<sha256(sessionId)>.json` where prefix is the first 24 safe chars; directory mode 0700, file mode 0600; write `.<tmp>` in same dir then `rename`; list reads `*.json` only, skips corrupt, sorts `updatedAt` desc, applies cwd exact filter, case-insensitive title query, limit default 50. v1 early records (`version: 1`) map in memory to v2 with turns derived from user message indices; unmappable records are skipped, never rewritten.

## Host-side defaults and errors

- **Provider identity**: id `mini-swe`, label `mini-swe-agent`, description "The bash-only coding agent from the SWE-bench team, as a Paseo provider", docs URL `https://mini-swe-agent.com/latest/`, icon `icon.svg`, command `["python3"]`, `launchWrap: true`, protocol version 1.
- **Capabilities (16)**: `prompt.message`, `prompt.command`, `prompt.image`, `prompt.steer`, `session.can_stop_runtime`, `session.archive`, `session.configure`, `session.launch_wrap`, `session.list`, `session.metrics`, `session.persistence`, `session.revert.conversation`, `session.unarchive`, `permission`, `request.cancel`, `timeline.plugin`. Refused/unadvertised: `prompt.output_schema`, `session.revert.files`, `session.revert.both`, `session.subsession`, `permission.tool_policy`.
- **Model catalog precedence**: `MINI_SWE_MODELS` non-empty → parse `id|Label` entries; else `MSWEA_MODEL_NAME` (launch env) or bridge `hello.configuredModel` → single entry; else empty. If a list exists and `MSWEA_MODEL_NAME` is not present, prepend `[model, model]`. First entry is default. Cache key: JSON of `[MINI_SWE_MODELS, MSWEA_MODEL_NAME, MINI_SWE_THINKING]` from launch env. No network discovery.
- **Thinking**: `MINI_SWE_THINKING` comma list; allowed ids `off|low|high|xhigh|max`; default list all five; map `off`→no hint (not in `THINKING_EFFORT`), `low|high|xhigh|max`→same string; default `high` if offered else first; unknown option → send no hint and report committed value truthfully.
- **Provider options** (validated; live keys marked): `python` (open-only, string, default launch command), `apiBase` (open-only, http(s) URL, default unset), `modelKwargs` (open-only object, default `{}`), `modelClass` (open-only `litellm|litellm_textbased|deterministic`, default `litellm`), `costTracking` (open-only `default|ignore_errors`, default `ignore_errors`), `repoMap` (open-only `auto|off`, default `auto`), `contextClass` (open-only `compact|truncate|full`, default `compact`), `contextWindow` (open-only positive int, default unset), `compactThreshold` (open-only 0<x<1, default 0.9), `keepRatio` (open-only 0<x<=1, default 0.5), `trajectoryPath` (live string, default unset), `whitelist` (live string[] of regexes, default `[]`), `costLimit` (live number>=0, default 3), `stepLimit` (live int>=0, default 0), `wallTimeLimit` (live int>=0, default 0), `commandTimeout` (live int>=1, default 120). `providerOptions` on open may also include a `models` field? No: models come from env only in v1. Rejected keys/values: `apiKey`, `OPENAI_API_KEY`, `api_key` inside `modelKwargs`; any unknown top-level key → `INVALID_OPTION` naming it. Configure: known open-only key with a different value → `OPTION_NOT_LIVE`, whole request fails; `null` on a live key resets to default; `null` on open-only key resets if equal? treat as `OPTION_NOT_LIVE` unless already default.
- **Controls**: selects for `costLimit` (choices 0,1,3,10,50 default "3"), `stepLimit` (0,25,50,250 default "0"), `commandTimeout` (30,120,600 default "120"), `wallTimeLimit` (0,300,900,3600 default "0"). Stored/emitted providerOptions present control values as strings, numeric options as numbers; validator accepts number or numeric string for numeric keys.
- **Gateway guard**: when `apiBase` is set/committed, every model selected at open/configure must start with `openai/` and be in the session's committed catalog; else `MODEL_NOT_ALLOWED` / `UNKNOWN_MODEL` before any HTTP. Catalog env value `MSWEA_MODEL_NAME` must also satisfy the guard or be omitted from catalog with a notice. No API keys in options.
- **Images**: allowed mime `image/png`, `image/jpeg`, `image/webp`, `image/gif`; non-empty base64 data; model message content = `[{type:"text", text}, ...{type:"image_url", image_url:{url:"data:<mime>;base64,<data>"}}]`; timeline user row text = human text plus `\n[image: <mime>]` per image; image-only → placeholder text `(image)` for the model and row.
- **Attachments rendering** (host, before sending prompt; ordered; separated by blank line):
  - text: its `text` verbatim.
  - forge change request / GitHub PR: `## Pull request #<number>: <title>\nURL: <url>` plus `Base: <baseRefName>` / `Head: <headRefName>` when present, then blank line and `body ?? "(no body)"`.
  - forge issue / GitHub issue: `## Issue #<number>: <title>\nURL: <url>\n\n<body ?? "(no body)">`.
  - review: `## Code review (<mode>, base: <baseRef ?? "current">)` then per comment a bullet with `filePath:lineNumber (side)`, `Comment: <body>`, and `Context:` lines prefixed with the hunk header and each line as `+content` / `-content` / ` content`.
  - uploaded_file: `[uploaded file] <fileName> (<mimeType>, <size> bytes) at <path>`.
  - empty human text with no images/attachments → failed prompt result `EMPTY_PROMPT`; unknown attachment type or image shape → `INVALID_ATTACHMENT`.
- **Commands**: `/compact` (no args; manual compaction; `full` → failed `COMPACTION_DISABLED`; no messages/compaction possible → `NO_COMPACTION`), `/status` (emits an info notice with committed model/mode/options, calls, cost, context window used/max, compactions). `session.commands` publishes both with descriptions. Command prompt → exactly one `session.prompt_result` (`completed` or `failed`), no turn unless documented. Output schema present → failed `UNSUPPORTED_PROMPT`.
- **Timeline limits**: tool output kept to first 32,000 characters plus `\n… [output truncated: <total> characters total]` when longer (model still gets mini's normal observation); assistant/reasoning text not truncated; item ids: user `user:<turnId>`, assistant `assistant:<turnId>:<msgIndex>`, reasoning `reasoning:<turnId>:<msgIndex>`, tool `tool:<callId>`, submission `submission:<turnId>`, compaction `compaction:<id>`, error `error:<id>`, notice id random.
- **Metrics strings**: turn footer metrics: `Model` (raw model id), `Elapsed` (`12.4s`), `Calls` (`int`), `Tokens` (`18.9K ↑ · 2.3K ↓` only when usage measured), `Cost` (`$0.0000` or measured). Session metrics: `Turns`, `Calls`, `Cost`, `Tokens` (when measured), `Context` (`<used>/<max>` when both known), `Compactions` (when >0). `session.usage` event uses numeric fields.
- **Error codes** (stable strings for tests): `UNSUPPORTED_PROTOCOL`, `NO_LAUNCH`, `SESSION_EXISTS`, `UNKNOWN_SESSION`, `UNSUPPORTED_OPERATION`, `UNSUPPORTED_PROMPT`, `INVALID_ATTACHMENT`, `EMPTY_PROMPT`, `MODEL_NOT_ALLOWED`, `UNKNOWN_MODEL`, `INVALID_OPTION`, `OPTION_NOT_LIVE`, `INVALID_WHITELIST`, `UNSUPPORTED_MINI_VERSION`, `MINI_IMPORT_FAILED`, `CONTEXT_WINDOW_REQUIRED`, `BRIDGE_OPEN_FAILED`, `BRIDGE_EXITED`, `UNKNOWN_PERMISSION`, `NO_REVERT_TOKEN`, `REVERT_BUSY`, `REVERT_FILES_UNSUPPORTED`, `UNSUPPORTED_PERSISTENCE`, `UNSUPPORTED_COMMAND`, `COMPACTION_DISABLED`, `NO_COMPACTION`, `LIMITS`, `REPEATED_FORMAT_ERROR`, `BRIDGE_EXCEPTION`, `CONNECTION_CLOSED`.
- **Redaction**: reject secret-named option keys (`apiKey`, `api_key`, `OPENAI_API_KEY`, any key matching `/(api[-_]?key|token|secret|password)/i` inside options/modelKwargs? At least `api_key`); scrub values of launch env keys matching `/(KEY|TOKEN|SECRET|PASSWORD)$/i` from bridge stderr/log lines/errors before logging/emitting/persisting. Never emit environment values.
- **Status/installation**: selftest runs `python <bridge> --selftest` with 20 s timeout and parses the last JSON line; returns `{ok, python, executable, version, protocol, modelClass, configuredModel?}` (no secrets). `launch.resolved === false` → `inspect` returns `not_installed` without spawning. `checkForUpdates` GET `https://pypi.org/pypi/mini-swe-agent/json` with 10 s timeout; compare `info.version` to installed version; failures → `unknown`. `update`: spawn interpreter `-m pip install -U mini-swe-agent==<latest? or unpinned>`; stream stdout/stderr to `report`; abort kills child tree; non-zero → failed.
