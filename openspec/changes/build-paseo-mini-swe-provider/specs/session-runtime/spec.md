# Spec Delta

## Purpose

Defines the observable lifecycle of a Paseo session backed by mini-swe-agent: opening and resuming, prompting and steering, turns and cancellation, live configuration, history, archive, rewind, idle cleanup and failure behaviour.

## ADDED Requirements

### Requirement: Session open publishes committed state before ready

On `session.open` the provider SHALL start one isolated conversation runtime, emit `session.opened` with the negotiated capabilities, `restoration: "core"`, cwd, title and persistence when resuming, then emit `session.config` with the committed model, mode, thinking option, controls and provider options, and then emit `session.ready` for the request. A failed open MUST emit `request.failed` with a ProviderError and MUST leave no child process behind.

#### Scenario: Fresh session opens in order

- **WHEN** Paseo opens a new session with a valid model, mode and cwd
- **THEN** the provider emits `session.opened`, `session.config` and `session.ready`, and the lead process is the launched bridge interpreter

#### Scenario: Open fails and is cleaned up

- **WHEN** the interpreter cannot import mini-swe-agent or the cwd is unusable
- **THEN** the provider emits `request.failed` with a diagnostic, the session id is not retained, and the child process has exited

#### Scenario: Duplicate session id is rejected

- **WHEN** `session.open` arrives for a session id already open on the connection
- **THEN** the provider fails that request without disturbing the existing session

### Requirement: Persistence and faithful replay

The provider SHALL advertise `session.persistence`, emit opaque versioned persistence after each state change, and accept it on a later open. Resuming MUST restore messages, cost, call counts, exit status, submission and context state without model calls. With `history: "replay"`, the provider SHALL publish the retained timeline rows and each retained turn's completed event with metrics before `session.ready`, carrying the same revert points as live rows. `history: "skip"` publishes no rows.

#### Scenario: Resume restores the conversation without model calls

- **WHEN** a session with two turns is reopened with its emitted persistence and `history: "replay"`
- **THEN** the same user, assistant, tool and submission rows appear before `session.ready`, the bridge makes zero model calls during open, and a follow-up prompt continues the same history

#### Scenario: Context state survives resume

- **WHEN** the conversation had a compaction before it was persisted and is later resumed
- **THEN** the resumed runtime keeps the compacted window instead of resending messages that were already compacted

#### Scenario: Replay with skip publishes nothing

- **WHEN** a persisted session is opened with `history: "skip"`
- **THEN** the provider emits no timeline rows and no replayed turn events before `session.ready`

#### Scenario: Unknown or corrupt persistence is rejected safely

- **WHEN** `session.open` receives a persistence value with an unsupported version or malformed shape
- **THEN** the provider fails the open with a clear error and does not crash the connection or start a model call

### Requirement: Prompt admission, ordering and steering

Every message prompt SHALL receive exactly one `session.prompt_result`. An idle `auto` prompt starts one turn with a user row carrying `clientMessageId`, a `{type: "turn", turnId}` result, a started event and exactly one terminal state. A prompt arriving during a turn SHALL be queued in order and admitted after that turn ends. A `steer` during a turn SHALL be appended for the next step boundary with a `steer` result and user row, without starting a second turn; an idle steer starts a turn.

#### Scenario: Two turns run strictly in order

- **WHEN** two auto prompts are sent back to back while the first turn is running
- **THEN** the second turn starts only after the first turn's terminal event, and each prompt has exactly one prompt_result

#### Scenario: Steering is seen on the next step

- **WHEN** a steer prompt is sent while the agent is between steps of an active turn
- **THEN** the next model request contains the steer text, the prompt_result is `{type: "steer"}`, no second turn starts, and the user row carries the steer's `clientMessageId`

#### Scenario: Steering while idle starts a turn

- **WHEN** a prompt with `delivery: "steer"` arrives with no active turn
- **THEN** it is treated as a normal turn and completes normally

### Requirement: Turn termination and cancellation

Every started turn SHALL reach exactly one terminal event. `session.interrupt` MUST stop the bridge at the next safe point, kill the running command's process tree, discard remaining actions and emit `canceled`; the session stays usable for the next prompt. Interrupt while idle completes without error. A bridge crash MUST fail any active turn and emit `session.closed` with an error, rejecting pending open, configure and revert requests.

#### Scenario: Interrupt kills a running command

- **WHEN** the agent is running a long `sleep` and Paseo interrupts the turn
- **THEN** the command's process is gone within the cancellation grace period, the turn ends `canceled`, and the next prompt succeeds

#### Scenario: Interrupt while waiting for approval

- **WHEN** a permission card is pending and the turn is interrupted
- **THEN** the card is resolved as denied/dismissed, the turn ends `canceled`, and no command runs

#### Scenario: Bridge crash does not hang the turn

- **WHEN** the bridge process exits unexpectedly mid-turn
- **THEN** the provider emits a terminal `failed` turn and `session.closed` with the exit code, and later requests fail cleanly instead of hanging

### Requirement: Live configuration is atomic and truthful

`session.configure` SHALL apply model, mode, thinking and provider option changes to the running session, or fail the whole request leaving every value unchanged. `null` resets an option to its default. Unknown keys or invalid values MUST fail naming the key. The provider SHALL emit committed values in a new `session.config` before completing; changes apply at the next call or step. Controls exist only for live-applicable keys.

#### Scenario: Mid-session model and effort change takes effect

- **WHEN** Paseo changes the model and thinking option between turns
- **THEN** the next model request uses the new model id and mapped reasoning effort, and the emitted `session.config` reports those values

#### Scenario: Invalid option leaves state untouched

- **WHEN** a configure request contains one valid key and one invalid value
- **THEN** the provider emits `request.failed`, no key changed, and the previous `session.config` still describes what runs

#### Scenario: Null resets to the default

- **WHEN** a provider option is set to `null`
- **THEN** the session returns to the provider default for that key and reports the default in `session.config`

### Requirement: History listing and search

The provider SHALL answer `sessions` with stored summaries in reverse update order, filtered by exact `cwd` and case-insensitive title substring when supplied, and limited to the requested count. Each summary SHALL carry resumable persistence. Missing stores return an empty list, corrupt records are skipped, archived sessions are excluded, and titles derive from `config.title` or the first human prompt, never the repository map.

#### Scenario: Filter by workspace and query

- **WHEN** three sessions exist in two working directories and Paseo requests `sessions` for one cwd with a query
- **THEN** only matching sessions from that cwd are returned, newest first, each resumable

#### Scenario: Corrupt record does not break listing

- **WHEN** one stored session file contains invalid JSON
- **THEN** the request still succeeds and omits the corrupt record

#### Scenario: Title ignores the repository map

- **WHEN** the first prompt is prefixed with the repository map block
- **THEN** the listed title is the human's prompt text, not map content

### Requirement: Archive and unarchive

The provider SHALL advertise and implement `session.archive` and `session.unarchive`. Archiving SHALL persist the session as archived so it disappears from `sessions` results and stays hidden after a provider restart; unarchiving SHALL restore it.

#### Scenario: Archived session stays hidden

- **WHEN** Paseo archives a stored session and later lists sessions
- **THEN** the archived session is absent from the list, and it reappears after unarchive

### Requirement: Conversation rewind

The provider SHALL advertise `session.revert.conversation` only. With scope `conversation`, the token from a user row SHALL remove that prompt and every later message, reset context state to the retained history, emit updated persistence and complete. Reopening with that persistence SHALL show only retained rows. Rewind during a turn or with an invalid token MUST fail unchanged; `files` or `both` MUST fail as unsupported.

#### Scenario: Rewind removes a turn and everything after it

- **WHEN** a three-turn session is rewound to the second turn's user row
- **THEN** the reopened session contains the first turn only, its persistence matches, and a new prompt appends from there

#### Scenario: Rewind after a compaction is coherent

- **WHEN** a session that compacted context is rewound to a point before the compaction
- **THEN** the next model request is built from the truncated history without a stale compaction window

#### Scenario: File rewind is refused without side effects

- **WHEN** Paseo requests rewind with scope `files` or `both`
- **THEN** the provider answers `request.failed` with code `REVERT_FILES_UNSUPPORTED` and leaves conversation and files untouched

### Requirement: Idle runtime cleanup safety

The provider SHALL advertise `session.can_stop_runtime` and answer each query with `canStop: true` only when the session has no active turn, no pending permission, no running command, no queued prompt or steer and no in-flight configure, revert or revert-related persistence write. The query MUST NOT stop or mutate the session. A positive answer means the stored persistence can resume the same conversation with no lost work.

#### Scenario: Busy session vetoes cleanup

- **WHEN** `session.can_stop_runtime` arrives while a command is running or a permission is pending
- **THEN** the provider answers `canStop: false` and the session continues unchanged

#### Scenario: Idle session allows cleanup and resumes

- **WHEN** the session is idle and a restore-capable persistence exists
- **THEN** the provider answers `canStop: true`, and closing then reopening from persistence restores the conversation

### Requirement: Close and connection teardown

`session.close` SHALL stop the bridge gracefully (end stdin, terminate the process tree after a short grace period), release timers and listeners, and complete the request. Connection close SHALL do the same for every open session and MUST NOT leave orphan interpreter processes. A clean shutdown MUST NOT be reported as a runtime failure.

#### Scenario: Close kills the bridge

- **WHEN** Paseo closes a session
- **THEN** the bridge process exits, the request completes, and no process remains in the session's process group

#### Scenario: Connection close cleans every session

- **WHEN** the provider connection closes with three sessions open
- **THEN** all three bridge processes are gone when close resolves

### Requirement: Control messages are not blocked by work in flight

Permission answers, interrupts and status queries MUST be processed while a prompt or configure request is outstanding; a turn must never be unable to receive its own approval because the provider's input loop is waiting for that turn to finish.

#### Scenario: Approval is delivered during a blocked turn

- **WHEN** the bridge has emitted a permission request inside an active turn and Paseo sends `session.permission`
- **THEN** the provider forwards the answer immediately, the turn continues or ends as decided, and no request times out
