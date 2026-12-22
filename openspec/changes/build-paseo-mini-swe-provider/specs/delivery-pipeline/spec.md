# Spec Delta

## Purpose

Defines how the provider is packaged, tested, released, installed, upgraded and verified in Paseo, including the evidence required before claiming a release works.

## ADDED Requirements

### Requirement: Repository package is complete and installable

The repository SHALL contain MIT `LICENSE`, `README.md`, `OVERVIEW.md`, `THIRD-PARTY-NOTICES.md`, `paseo-plugin.json`, `package.json` with a complete `files` list, the official `icon.svg`, sources, bridge, tests, scripts and CI workflow. The manifest SHALL declare id `mini-swe-provider`, name `mini-swe-agent`, a description and a `requirements.paseo` range matching the SDK APIs used. `OVERVIEW.md` SHALL follow registry rules with no installation commands, badges or changelogs.

#### Scenario: Packaging checks pass

- **WHEN** the packaging test runs against the repository
- **THEN** every file named in `paseo-plugin.json`, `package.json.files` and the `files` list exists, the manifest parses against the expected schema, and `OVERVIEW.md` contains none of the forbidden phrases

#### Scenario: Clean install builds and typechecks

- **WHEN** a fresh clone runs `npm ci`, `npm run typecheck` and `npm test`
- **THEN** all three succeed with the lockfile unchanged

### Requirement: Four test layers cover every advertised surface

The repository SHALL ship and document four test layers: unit and contract tests; bridge end-to-end tests against the pinned mini-swe-agent with deterministic models; a live acceptance suite against the running daemon and gateway; and mutation checks. Default CI MUST run the first, second and fourth offline. Live acceptance MUST be opt-in and recorded with evidence before a release is called deployed.

#### Scenario: Default test command runs offline layers

- **WHEN** `npm test` runs in CI without network access to a model
- **THEN** layers 1, 2 and 4 execute and pass, and no test calls a paid or gateway model

#### Scenario: Live layer is gated and recorded

- **WHEN** the live acceptance suite runs against the daemon
- **THEN** it requires an explicit opt-in environment flag, writes a machine-readable result with the Paseo version, mini version, model ids and timestamps, and fails when any capability scenario fails

### Requirement: Coverage matrix maps every feature to a test

A checked-in coverage matrix SHALL list every negotiated Paseo capability, every provider feature/option, every published command and every timeline item type, each mapped to the test identifier(s) and command that exercise it. A machine check SHALL fail when a negotiated capability, control, command or timeline kind has no mapped test, or when a mapped test id does not exist in the suite.

#### Scenario: Missing coverage fails the gate

- **WHEN** a capability is added to the negotiated list without a matrix row or test
- **THEN** the coverage check exits non-zero and names the capability

#### Scenario: Matrix matches the real test ids

- **WHEN** a test is renamed or deleted while still named in the matrix
- **THEN** the coverage check fails

### Requirement: Mutation checks prove the guards can fail

The repository SHALL include a mutation runner that copies files to a temporary tree, requires each search snippet to match exactly once, classifies by exit code, rejects test-runner breakage as a kill, and requires a minimum number of killed mutants. The mutant suite SHALL cover at least: capability gating, per-action permission checks, cancellation of running commands, context-window handling, secret redaction, store path safety and version gating.

#### Scenario: Surviving mutant fails the gate

- **WHEN** a mutant removes one of the covered guards and the related test still passes
- **THEN** the mutation gate exits non-zero naming the surviving mutant

#### Scenario: Broken test command is not a kill

- **WHEN** the mutant test command fails because the test runner cannot collect tests
- **THEN** the runner reports MUTANT-NO-RUN and the gate fails

### Requirement: CI runs on every push and pull request

A GitHub Actions workflow SHALL run on pushes and pull requests to `main` with read-only contents permission, install dependencies with `npm ci`, set up Node and Python, install the pinned mini-swe-agent version in a virtual environment, and run typecheck, unit/contract tests, bridge e2e tests, packaging/coverage checks and the mutation gate. CI failures SHALL block merge by normal branch protection.

#### Scenario: Workflow definition is valid and complete

- **WHEN** the workflow file is linted by the repository test
- **THEN** it contains the typecheck, unit, bridge, coverage and mutation steps and does not reference secrets

#### Scenario: Pull request runs the same commands as local

- **WHEN** a pull request is opened
- **THEN** the workflow runs the documented local commands with the pinned versions and reports each step separately

### Requirement: Release and deployment are versioned and verified from the live system

A release SHALL be a tagged commit on `main` whose package version and tag agree and whose CI is green. Deployment verification SHALL read back plugin status, provider diagnostic and one real prompt from a live session. The runbook SHALL document Git install, the stable `mini-swe-provider` runtime id, upgrade from the early directory install, and rollback.

#### Scenario: Release tag matches package and CI

- **WHEN** a release is prepared
- **THEN** `package.json` version equals the tag, CI is green on the tagged commit, and the commit is an ancestor of `origin/main`

#### Scenario: Deployed plugin reads back as running

- **WHEN** deployment completes
- **THEN** `paseo plugin ls` shows `mini-swe-provider` running from the published source, `paseo provider diagnostic mini-swe` reports Ready with mini version 3.1.0, and a live prompt completes with a visible submission

#### Scenario: Rollback is documented and executable

- **WHEN** the new release misbehaves
- **THEN** the runbook's rollback restores the previous install (directory or tag), reloads it, and verifies a minimal prompt without deleting user history

### Requirement: Documentation matches behaviour

`README.md` SHALL document installation, requirements, every provider option and control, models/modes/thinking configuration, supported and unsupported Paseo capabilities with reasons, security/data disclosures, development and test commands, and logo attribution. `docs/seams.md` SHALL list the Paseo contract surface and the mini seams with their covering tests. Documentation claims SHALL be updated in the same change as the behaviour they describe.

#### Scenario: Docs test anchors required sections

- **WHEN** the docs check runs
- **THEN** the required sections, option names and attribution are present and every option documented exists in the validator

#### Scenario: Unsupported list matches the unadvertised set

- **WHEN** the advertised capability list is compared with the documentation
- **THEN** every Paseo capability not advertised is listed as unsupported with its reason, and nothing advertised appears as unsupported
