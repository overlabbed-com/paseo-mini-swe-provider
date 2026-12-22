# Spec Delta

## Purpose

Defines the trust boundaries of a provider that runs a shell-capable agent on the Paseo daemon host: model routing restrictions, credential handling, filesystem safety, process containment and the limits users are told about.

## ADDED Requirements

### Requirement: Gateway routing guard refuses unconfigured destinations

When a gateway `apiBase` is configured, the provider SHALL accept only model ids with the `openai/` prefix that appear in the session's committed catalog, rejecting anything else before a model call. Catalog configuration, session open and live configure SHALL pass the same guard. Changing `apiBase` MUST revalidate the current model or be refused.

#### Scenario: Unprefixed id is refused at the boundary

- **WHEN** a session is asked to open with model `anthropic/claude-sonnet-4-5` or a bare `gpt-4o` while `apiBase` is set
- **THEN** the open fails with `MODEL_NOT_ALLOWED` before any HTTP request is made

#### Scenario: Live model switch is validated

- **WHEN** Paseo configures a model that is not in the catalog while `apiBase` is set
- **THEN** `session.configure` fails naming the model, the previous model stays committed, and no request is sent

#### Scenario: Only catalog ids are selectable

- **WHEN** a model id is not present in the session's committed catalog
- **THEN** it cannot be selected at open or by live configure, and an indirect attempt through `MSWEA_MODEL_NAME` is refused the same way

### Requirement: Credentials never leave the interpreter environment

Model credentials SHALL be read by mini/litellm from the launch environment and mini's own configuration file. The provider MUST NOT accept an API key in `providerOptions`, MUST NOT put credentials in command-line arguments, and MUST scrub configured secret values from frames, logs, timeline text, errors and persisted session data. Session listings SHALL include only titles, counts, cost and status, never message content beyond the derived title.

#### Scenario: Secret value never appears in output

- **WHEN** a session runs with a sentinel value in `OPENAI_API_KEY` and an error includes the environment
- **THEN** no emitted provider event, bridge frame, log line or persistence file contains the sentinel

#### Scenario: API key option is rejected

- **WHEN** provider options contain `apiKey`, `OPENAI_API_KEY` or a nested `modelKwargs.api_key`
- **THEN** the open or configure fails naming the key and the value is not echoed back

### Requirement: Session store is path-safe and crash-safe

Session records SHALL live under `<PASEO_HOME>/plugin-data/mini-swe-provider/sessions` (or the daemon-provided data directory) in a directory created with owner-only permissions. Session ids SHALL be mapped to filenames without traversal and without collisions between distinct ids. Record writes SHALL be atomic (temporary file in the same directory plus rename) so a crash never leaves a half-written record, and concurrent snapshots for the same session MUST resolve to the newest complete record.

#### Scenario: Traversal id stays inside the store

- **WHEN** a session id such as `../../etc/passwd` or `a/b` is used
- **THEN** the written path resolves inside the sessions directory and a distinct id `a_b` maps to a different file

#### Scenario: Temporary file never replaces the record

- **WHEN** the process is interrupted during a write
- **THEN** an existing valid record for the session remains readable and no `.tmp` file is listed as a session

### Requirement: Commands execute contained, not sandboxed, and this is disclosed

Commands SHALL run on the daemon host with the daemon user's privileges, in the session working directory, with the process group terminated on timeout, interrupt, close and reload. The working directory SHALL NOT be presented as a security sandbox. `README.md` and `OVERVIEW.md` SHALL state that commands run unsandboxed on the host, what environment and files they can reach, where model traffic goes, and that the provider stores session history under the plugin data directory.

#### Scenario: Reload leaves no orphan command

- **WHEN** the provider connection closes while a command is running
- **THEN** the command's process group is terminated and the interpreter exits

#### Scenario: Disclosure is present

- **WHEN** the documentation test runs
- **THEN** `README.md` and `OVERVIEW.md` both contain the host-execution, data-flow and stored-data disclosures

### Requirement: Approval path fails closed

Any error in the approval path — invalid pattern, malformed permission response, bridge disconnect while a decision is pending — SHALL result in the command not executing. A command may execute only after an explicit allow decision or an explicit whitelist match in confirm mode, or in an explicitly selected yolo mode. The provider MUST NOT change the session from confirm to yolo on its own.

#### Scenario: Invalid pattern denies rather than allows

- **WHEN** a configured whitelist regex fails to compile
- **THEN** configuration is rejected; if a corrupt value somehow reaches the runtime, the action is treated as requiring approval

#### Scenario: Disconnect during approval runs nothing

- **WHEN** the connection closes while a permission card is unanswered
- **THEN** the pending command never starts and the bridge is terminated

### Requirement: Fail-closed version and shape validation at every trust boundary

Inbound Paseo inputs, bridge frames, persistence snapshots and provider options SHALL be validated before use. Unknown bridge frame kinds from the Python process MUST be ignored without crashing, malformed frames MUST fail the affected request rather than being guessed, and unsupported persistence or protocol versions MUST be refused with explicit error codes.

#### Scenario: Garbage frame does not corrupt the session

- **WHEN** the bridge writes a non-JSON line to stdout
- **THEN** the provider logs a bounded diagnostic, keeps the session alive, and does not emit a timeline row for it

#### Scenario: Unsupported persistence version is refused

- **WHEN** persistence carries version 99
- **THEN** `session.open` fails with `UNSUPPORTED_PERSISTENCE` and starts no bridge
