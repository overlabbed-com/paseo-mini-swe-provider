# Spec Delta

## Purpose

Defines how the mini-swe-agent provider identifies itself to Paseo, advertises only capabilities it implements, presents a truthful model and mode catalog, and handles installation, launch, cancellation and diagnostics.

## ADDED Requirements

### Requirement: Official identity and branding

The provider SHALL register with id `mini-swe`, label `mini-swe-agent`, a plain-language description and the official documentation URL. Its `icon.svg` SHALL be the upstream `docs/assets/mini_square.svg` from `SWE-agent/mini-swe-agent`, byte-identical to the pinned upstream revision, with the upstream MIT notice recorded in `THIRD-PARTY-NOTICES.md`. A hand-drawn substitute icon MUST NOT be shipped.

#### Scenario: Icon provenance is checked

- **WHEN** the repository test suite runs
- **THEN** it compares `icon.svg` byte-for-byte with the pinned upstream asset hash and fails if the file differs or the notice is missing

#### Scenario: Provider registration exposes official identity

- **WHEN** the provider registration is created
- **THEN** its id, label, description, docs URL and `icon.svg` path match the manifest and the icon is a self-contained SVG

### Requirement: Capability negotiation is honest and enforced

The provider SHALL advertise a fixed set of Paseo provider capabilities and SHALL negotiate the intersection with the capabilities Paseo offers for the connection. It MUST NOT emit an event whose capability was not negotiated, MUST validate every inbound input and outbound event against the Paseo plugin SDK schemas, and MUST reject a protocol version it does not implement.

#### Scenario: Older Paseo lacks session metrics

- **WHEN** Paseo does not offer `session.metrics`
- **THEN** the provider completes sessions normally and never emits `session.metrics`; session usage still reports what Paseo accepts

#### Scenario: Unknown protocol version

- **WHEN** Paseo connects offering only protocol versions other than 1
- **THEN** the connection fails with a clear `UNSUPPORTED_PROTOCOL` error and starts no bridge process

#### Scenario: Malformed inbound input or unnegotiated request

- **WHEN** an input fails SDK validation or requires a capability that was not negotiated
- **THEN** the provider answers with `request.failed` (or a failed prompt result for prompts) naming the problem and keeps the connection usable

### Requirement: Truthful model catalog

The catalog SHALL list only models the operator configured or that mini reports as its configured default, preserving configured order and labels. It MUST NOT contain hard-coded retired model ids. `MINI_SWE_MODELS` (`id|Label,id|Label`) and `MSWEA_MODEL_NAME` SHALL remain supported, and the catalog cache key SHALL include every environment value that changes the model list.

#### Scenario: Operator override defines the list

- **WHEN** `MINI_SWE_MODELS` is set to two entries and `MSWEA_MODEL_NAME` names an unlisted model
- **THEN** the catalog lists the two entries in order, prepends the current model with its id as label, and marks exactly one default

#### Scenario: Configured default is the only model

- **WHEN** only `MSWEA_MODEL_NAME` is set
- **THEN** the catalog contains that single model as the default

#### Scenario: Unconfigured catalog is honestly empty

- **WHEN** no model override and no configured default are available
- **THEN** the catalog lists no models, the provider reports a diagnostic pointing to `MINI_SWE_MODELS`, and no retired id such as `glm-5.3-flash` appears

#### Scenario: Catalog cache key separates configurations

- **WHEN** two connections differ in model-related environment or provider options
- **THEN** their catalog cache keys differ

### Requirement: Modes and thinking levels match what the engine accepts

The provider SHALL expose `confirm` and `yolo` modes with explicit `permissionTier` and `isUnattended`. The default thinking ladder SHALL be `off`, `low`, `high`, `xhigh`, `max`, overridable from the environment; each level maps to `reasoning_effort`, the default is accepted, and `off` sends no hint. A level outside the ladder MUST send no hint; committed config SHALL report what was sent.

#### Scenario: Mode metadata is safe

- **WHEN** the catalog returns modes
- **THEN** `confirm` is unattended `false` with tier `moderate`, and `yolo` is unattended `true` with tier `dangerous`

#### Scenario: Refused thinking level is never offered by default

- **WHEN** the default thinking ladder is built
- **THEN** `medium` is absent because the DeepSeek lane answers it with HTTP 400, and the regression test fails if it is added back

#### Scenario: Unknown level falls back without invalid input

- **WHEN** a session is configured with a thinking option the provider does not recognize
- **THEN** no `reasoning_effort` is sent to the model and `session.config` reports the committed option truthfully

### Requirement: Launch, status and compatibility gate

The provider SHALL declare the interpreter command (`python3` by default, overridable by provider configuration and by the `python` agent option), SHALL report availability and a diagnostic from the running bridge selftest, and SHALL fail closed when mini-swe-agent is missing or outside the supported version range `>=3.1.0,<4.0.0`. Diagnostics MUST name the interpreter tried and the fix.

#### Scenario: Installed interpreter is ready

- **WHEN** the configured interpreter imports mini-swe-agent 3.1.0
- **THEN** status reports available with the version and interpreter path

#### Scenario: Interpreter lacks mini-swe-agent

- **WHEN** the probe interpreter cannot import mini-swe-agent
- **THEN** status reports unavailable with an install hint and the interpreter path, and no session is opened

#### Scenario: Unsupported mini version

- **WHEN** the importable mini-swe-agent version is below 3.1.0 or at 4.0.0 or later
- **THEN** status is unavailable and names the supported range instead of attempting a run

### Requirement: Installation, update and cancellation

The provider SHALL report installation via Paseo's `installation` callbacks: `inspect` returns the selftest version or `not_installed` without spawning when unresolved; `checkForUpdates` queries PyPI for `current`, `available` or `unknown`; `update` streams pip output and kills the child on abort. Async requests SHALL be abortable via `request.cancel`.

#### Scenario: Update check finds a newer release

- **WHEN** PyPI reports a version different from the installed one
- **THEN** `checkForUpdates` returns `available` with that version

#### Scenario: Update check cannot reach PyPI

- **WHEN** the PyPI request fails or times out
- **THEN** `checkForUpdates` returns `unknown` with a message and does not throw

#### Scenario: Aborted update stops the child

- **WHEN** the abort signal fires during an update
- **THEN** the provider terminates the pip process tree and returns a failed result without leaving a running child

#### Scenario: Cancelled catalog probe releases work

- **WHEN** Paseo cancels an in-flight catalog request
- **THEN** the provider aborts the probe process and emits no catalog event for that request id

### Requirement: Launch wrap support

The provider SHALL declare `launchWrap: true`, negotiate `session.launch_wrap`, and start the session's bridge process under the wrap prefix when Paseo supplies one, and directly when it does not.

#### Scenario: Wrapped session starts through the wrapper

- **WHEN** a session opens with `config.wrap` naming a wrapper executable and its arguments
- **THEN** the bridge runs as `[...wrap, command, ...args]`, observed from the wrapper's invocation record

#### Scenario: Unwrapped session starts directly

- **WHEN** a session opens without a wrap
- **THEN** the bridge process is started from the interpreter command without a wrapper prefix
