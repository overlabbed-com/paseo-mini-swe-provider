# Spec Delta

## Purpose

Defines the contract between the provider and mini-swe-agent 3.x: which versions are supported, which public seams are used, how model and environment behaviour is configured, how limits and cancellation work, and how context management and trajectory state survive real use.

## ADDED Requirements

### Requirement: Version contract is explicit and gated

The provider SHALL support mini-swe-agent `>=3.1.0,<4.0.0`, pinned in CI to the exact tested release and checked at runtime by the bridge handshake. The handshake SHALL report the interpreter, mini version, Python version and bridge protocol version. A version outside the range MUST fail the open with an upgrade/downgrade instruction instead of attempting a run.

#### Scenario: Supported version handshakes

- **WHEN** the bridge starts under mini-swe-agent 3.1.0
- **THEN** the handshake reports version `3.1.0`, bridge protocol version and Python interpreter, and the session proceeds

#### Scenario: Versions outside the range are refused

- **WHEN** the handshake reports `2.4.6` or `4.0.0`
- **THEN** the open fails with code `UNSUPPORTED_MINI_VERSION` and the supported range in the message

#### Scenario: Mini API surface is checked

- **WHEN** the bridge test suite runs against the installed mini-swe-agent
- **THEN** every mini symbol, config field and method the adapter relies on is imported or called and a missing or changed signature fails the test

### Requirement: mini's own loop remains the agent

The bridge SHALL drive mini-swe-agent through its documented extension surface — an `Agent` subclass or official overrides of `query`/`execute_actions`/`step`, the `Model` protocol, the `Environment` protocol and the `ContextManager` protocol — and MUST NOT re-implement parsing, observation formatting, limit checks or exception handling that mini already provides. The bridge MUST NOT depend on mini private attributes or replace instance methods at runtime.

#### Scenario: Deterministic model runs through mini's loop

- **WHEN** the bridge e2e test selects the deterministic test model
- **THEN** the actions are parsed, executed and observed by mini's own loop and the emitted timeline matches the resulting messages

#### Scenario: Unsupported mini change fails the contract test

- **WHEN** a required mini symbol, config field or signature is removed or renamed
- **THEN** the bridge contract test fails against that mini version before a session is attempted

### Requirement: Model construction supports real engines

The provider SHALL construct the model through mini's public model classes for `litellm`, `litellm_textbased` and the deterministic test model, passing `model_name`, `model_kwargs`, `cost_tracking`, `context_window` and a model registry path when configured. It SHALL determine a context window for models absent from LiteLLM's registry from explicit configuration or metadata, and preserve reasoning, tool calls, usage and cost from the response.

#### Scenario: Local gateway model gets a context window

- **WHEN** a session uses an `openai/` gateway model absent from LiteLLM's registry with a configured context window
- **THEN** constructing the context manager succeeds and the first model request is sent instead of failing with "Please set model.context_window"

#### Scenario: Missing context window is a clear configuration error

- **WHEN** a model has no known or configured context window and the selected context strategy needs one
- **THEN** the session open or configuration fails with a message naming the `contextWindow` option rather than failing inside the first step

#### Scenario: Client errors are not retried for minutes

- **WHEN** the gateway answers HTTP 400 for an unsupported parameter
- **THEN** the model call fails on the first response and the turn reports the gateway message; transient 5xx or rate-limit errors still use mini's retry behaviour

#### Scenario: Text-based and tool-call engines both work

- **WHEN** the configured model class is `litellm` or `litellm_textbased`
- **THEN** the bridge constructs the corresponding mini model class with the same routing options and reports its output

### Requirement: Environment executes commands with containment

The bridge SHALL execute actions in the session working directory with the daemon and session environment using mini's local environment semantics: a fresh shell per command, merged stdout and stderr, and timeout. Timeout or interrupt SHALL terminate the whole command process group and leave no child alive. Credentials MUST NOT appear in timeline items, logs or persistence.

#### Scenario: Commands run in the session cwd

- **WHEN** a session opens in a temporary directory and the agent runs `pwd`
- **THEN** the command output is that directory

#### Scenario: Timeout kills the whole command tree

- **WHEN** a command spawns a child and exceeds the configured command timeout
- **THEN** both parent and child are gone, the observation records the timeout, and the turn continues or ends according to mini's error handling

#### Scenario: Interrupt kills a process group

- **WHEN** the turn is interrupted during a command that spawns children
- **THEN** the whole process group is terminated and the tool card ends canceled

### Requirement: Provider options are validated and live-applicable keys apply immediately

The provider SHALL validate a documented option set: `python`, `apiBase`, `modelKwargs`, `modelClass`, `costTracking`, `whitelist`, `repoMap`, `contextClass`, `contextWindow`, `compactThreshold`, `costLimit`, `stepLimit`, `wallTimeLimit`, `commandTimeout` and `trajectoryPath`. Unknown keys or wrong types MUST fail, naming the key. Composer controls SHALL cover live-applicable limits; changes apply at the next step boundary and are reported in committed config.

#### Scenario: Unknown option is rejected

- **WHEN** provider options contain `stepLimt` or a string where a number is required
- **THEN** the open or configure fails naming the key and no session runs with the bad value

#### Scenario: Live limit change is enforced

- **WHEN** `costLimit`, `stepLimit`, `wallTimeLimit` or `commandTimeout` is changed mid-session
- **THEN** the next step or command uses the new value and the emitted config reports it

#### Scenario: Whitelist change is live

- **WHEN** the whitelist is changed during a turn
- **THEN** the next action's approval decision uses the new list

### Requirement: Limits end the turn with a truthful status

When mini raises a step, cost or wall-time limit stop, the provider SHALL end the turn failed with code `LIMITS`, message taken from mini's exit message, and the submission card SHALL show the actual exit status (`LimitsExceeded`, `TimeExceeded`, `RepeatedFormatError`). The session SHALL remain open so the user can raise a limit and send another prompt.

#### Scenario: Step limit stop is visible and recoverable

- **WHEN** a session with step limit 1 needs two calls
- **THEN** the turn ends failed with `LIMITS` and exit status from mini, and after raising the limit a new prompt completes

#### Scenario: Wall time limit stop

- **WHEN** the configured wall-time limit elapses during a turn
- **THEN** the turn stops, the active command is terminated, and the exit status is `TimeExceeded`

### Requirement: Context management uses mini 3.x strategies

The bridge SHALL configure mini's context manager for `compact` (default), `truncate` or `full`, pass its threshold or ratio options and persist its state. The model wrapper SHALL supply the context window. Compaction summary calls SHALL count toward calls and cost. After resume or rewind, context state SHALL match the retained history.

#### Scenario: Default strategy compacts at the threshold

- **WHEN** the estimated context crosses the configured threshold and the model returns a summary
- **THEN** the next request contains the preserved system/task messages plus the summary, calls and cost include the summary call, and the compaction is persisted

#### Scenario: Full strategy keeps every message

- **WHEN** `contextClass` is `full`
- **THEN** no compaction call is made and the model receives the complete history

#### Scenario: Truncate strategy drops oldest turns at the threshold

- **WHEN** `contextClass` is `truncate` and the threshold is crossed
- **THEN** the oldest turns needed to fit the keep ratio are omitted from the next request and the persisted state records the new start index

### Requirement: Multi-turn continuation keeps one conversation

A fresh session SHALL start with mini's system message and the first task. Each follow-up prompt SHALL append a user message to the same conversation rather than re-rendering the first-turn template or resetting messages. The system prompt supplement from Paseo (`config.systemPrompt`) SHALL be included for the session's lifetime and MUST NOT be duplicated on resume.

#### Scenario: Second prompt continues the same history

- **WHEN** a session completes a first turn and receives a second prompt
- **THEN** the model request contains the system message, the first task and observations, and the second prompt as a new user message, with no duplicate system or first-task message

#### Scenario: System prompt supplement survives resume

- **WHEN** a session opened with `systemPrompt` is resumed from persistence
- **THEN** the model still receives the supplement exactly once in the system message

### Requirement: Repository map pre-load is bounded and optional

With `repoMap` `auto` (default) or `on`, the provider SHALL build a map of the session directory once: code files with line counts, declarations with line numbers, tests, generated-file warnings and verification commands, never file bodies. The map SHALL be bounded to 12,000 characters, 2,000 files and 3 seconds, omitted for trees under 3 code files or 120 lines, and attached to the first task only. `repoMap: off` disables it; user rows and titles SHALL show only the human prompt.

#### Scenario: Map is attached to the first task only

- **WHEN** a session opens in a multi-file code directory and the first prompt is sent
- **THEN** the first model request contains the map block and the human prompt, the user row carries only the human prompt, and the second turn's request adds no second map

#### Scenario: Map stays bounded

- **WHEN** the directory is large or has long files
- **THEN** the map is at most the character budget, completes within its time budget, and contains no file body lines

#### Scenario: Small or disabled trees get no map

- **WHEN** the directory has fewer than the minimum code size or `repoMap` is `off`
- **THEN** no map notice is emitted and the first request has no map block

### Requirement: Trajectory export is available for improvement

When `trajectoryPath` is configured, the provider SHALL write the session's trajectory as mini-compatible JSON containing messages, model and environment info, context info, exit status, submission and cost/call counts. Writes SHALL be atomic and MUST NOT block or fail the turn on a write error; the failure SHALL be reported as a notice.

#### Scenario: Trajectory file is written after a turn

- **WHEN** a session configured with a trajectory path completes a turn
- **THEN** the file exists, parses as JSON, and contains the messages, exit status, cost and call count

#### Scenario: Unwritable path warns instead of failing

- **WHEN** the trajectory path is not writable
- **THEN** the turn still completes, a warning notice is emitted, and the session continues
