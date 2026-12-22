# Spec Delta

## Purpose

Defines what a Paseo user sees in the conversation for a mini-swe-agent session — messages, reasoning, shell tool cards, submissions, notices, errors, compaction and metrics — and how command approval works in confirm mode.

## ADDED Requirements

### Requirement: Conversation rows mirror the model turn

The provider SHALL publish a `user_message` row for each admitted prompt with its `clientMessageId`, an `assistant_message` row for each assistant text (reusing the same item id if the text is updated), and a `reasoning` row when the model returns reasoning content. Empty text and empty reasoning MUST NOT produce rows. Every timeline item SHALL carry a stable unique id.

#### Scenario: Assistant text and reasoning become separate rows

- **WHEN** a model response contains reasoning content and assistant text
- **THEN** the timeline contains one reasoning row with that text and one assistant row with the text, each with a stable id

#### Scenario: Updated assistant text reuses the row id

- **WHEN** an assistant row is published more than once for the same step
- **THEN** the id is unchanged so Paseo replaces the row rather than duplicating it

### Requirement: One shell tool card per executed command

Each action mini executes SHALL produce one `tool_call` item named `bash` with shell detail carrying command and cwd while running, then output and exit code when finished, reusing the item id and call id. Non-zero exit marks it failed with output preserved; cancellation marks it canceled. Multiple actions each get a card in execution order. Timeline output SHALL be bounded with an explicit truncation marker while the model receives mini's normal observation.

#### Scenario: Successful command shows output and exit code

- **WHEN** the agent runs `echo hello-from-bridge`
- **THEN** one running card appears and is updated in place to completed with output containing `hello-from-bridge` and exit code 0

#### Scenario: Failing command is failed, not completed

- **WHEN** the agent runs a command that exits 7
- **THEN** the card's final state is failed with exitCode 7, the output is preserved, and the model receives the nonzero return code

#### Scenario: Large output is truncated for the timeline only

- **WHEN** a command prints more than the timeline output bound
- **THEN** the card output ends with a truncation marker and the observation delivered to the model still follows mini's own truncation rules

#### Scenario: Two actions produce two cards

- **WHEN** one assistant message contains two bash tool calls
- **THEN** two distinct tool cards are emitted in the order they execute

### Requirement: Submission card is a rendered plugin item

When the agent ends with a submission, the provider SHALL emit a `plugin` timeline item with `pluginId: "mini-swe-provider"`, `kind: "mini-submission"`, `version: 1` and data containing the submission text and exit status. The client SHALL register a matching renderer and schema for that kind and version. The renderer SHALL show a success heading for `Submitted`, the exit status otherwise, and a readable placeholder when the text is empty.

#### Scenario: Normal submission renders

- **WHEN** the agent finishes with `echo COMPLETE_TASK_AND_SUBMIT_FINAL_OUTPUT` and final output
- **THEN** the timeline contains one `mini-submission` item with status `Submitted` and the final text, and the renderer accepts it under its schema

#### Scenario: Empty submission still renders

- **WHEN** the submission text is empty
- **THEN** the card renders a non-empty placeholder and does not crash

#### Scenario: Non-submitted exit shows its status

- **WHEN** the run ends with `LimitsExceeded` or `RepeatedFormatError`
- **THEN** the submission item carries that exit status and the renderer styles it as a non-success state

### Requirement: Notices and errors are visible and accurate

The provider SHALL surface model format errors, limit stops, bridge failures, declined commands and pre-loaded repository-map notices as timeline `error` rows or session notices with matching severity. Raw tracebacks and diagnostics MUST stay out of user-facing text and belong only in logs.

#### Scenario: Repeated format errors end the turn visibly

- **WHEN** the model fails to produce a valid tool call more than the configured consecutive limit
- **THEN** the turn ends failed with code `REPEATED_FORMAT_ERROR` and an error row explains the cause

#### Scenario: Declined command is announced

- **WHEN** the user denies a command in confirm mode and the turn continues
- **THEN** a notice says the command was declined and includes the user's message, with no command executed

### Requirement: Context compaction is surfaced

When mini's context management compacts the conversation, the provider SHALL emit a `compaction` timeline item with `status: "loading"` when compaction starts and update it to `status: "completed"` with the trigger (`auto` or `manual`) and the pre-compaction token estimate when it finishes. Manual compaction requested through the provider command SHALL use trigger `manual`. No compaction rows may be emitted when no compaction occurred.

#### Scenario: Compaction produces one completed row

- **WHEN** the conversation crosses the model's compaction threshold and the model returns a summary
- **THEN** one `compaction` item goes from loading to completed with trigger `auto` and a positive preTokens value, and the next request uses the summary window

#### Scenario: Manual compaction is marked manual

- **WHEN** the user runs the `/compact` provider command
- **THEN** a compaction row with trigger `manual` is emitted and the context window is reduced once the summary succeeds

### Requirement: Usage and metrics report only measured values

The provider SHALL emit `session.usage` with measured tokens and cost after model calls, and negotiated `session.metrics` with cumulative totals such as turns, calls, cost, tokens and context use. Completed turns SHALL carry footer metrics. Fields the model did not report MUST be omitted; zero cost under `ignore_errors` is shown as zero. Metrics MUST reflect rewinds and configuration changes.

#### Scenario: Usage from an OpenAI-compatible response is reported

- **WHEN** a model response includes prompt, completion and cached token counts
- **THEN** `session.usage` reports input, output and cached tokens and the turn footer shows formatted counts

#### Scenario: No usage reported does not invent tokens

- **WHEN** the model response contains no usage block
- **THEN** token fields are absent from usage and metrics, while calls, elapsed time and cost (possibly zero) are still reported

#### Scenario: Metrics are cumulative across turns

- **WHEN** two turns each made two model calls
- **THEN** the session metrics report four calls and the summed measured cost

### Requirement: Confirm mode gates every non-whitelisted action

In `confirm` mode, before each action whose command does not match the whitelist, the provider SHALL emit a permission request for that command and wait for Paseo's answer. Every action in a multi-action response MUST be checked. Allow executes that action; deny MUST NOT execute it or later actions and SHALL deliver the denial message to the model while the turn continues. Invalid whitelist patterns MUST be rejected at configuration.

#### Scenario: Every action in a batch is approved separately

- **WHEN** one model response proposes two non-whitelisted commands and Paseo allows the first and denies the second
- **THEN** the first runs and the second does not, and the denial is visible in the model's next observation

#### Scenario: Whitelisted command runs without a card

- **WHEN** the command matches a configured whitelist pattern in confirm mode
- **THEN** no permission request is emitted and the command executes

#### Scenario: Yolo mode asks nothing

- **WHEN** the session mode is `yolo`
- **THEN** commands execute immediately and no `session.permission` event is emitted

#### Scenario: Invalid whitelist pattern is refused

- **WHEN** provider options contain a whitelist pattern that is not a valid regular expression
- **THEN** opening or configuring the session fails with an error naming the pattern and no command runs

### Requirement: Permission lifecycle is consistent

At most one approval card SHALL be pending per session. The provider SHALL emit `session.permission_resolved` when the answer is applied or the card is dismissed by interrupt or shutdown. An answer for an unknown or already-resolved permission id MUST fail that request without running a command. The answer's deny message, when present, SHALL be passed to the model verbatim.

#### Scenario: Double answer is rejected

- **WHEN** Paseo answers the same permission id twice
- **THEN** the second answer fails with `UNKNOWN_PERMISSION` and does not execute or deny anything again

#### Scenario: Shutdown resolves a pending card

- **WHEN** the session closes while an approval card is pending
- **THEN** the provider emits permission_resolved, runs no command, and terminates the bridge
