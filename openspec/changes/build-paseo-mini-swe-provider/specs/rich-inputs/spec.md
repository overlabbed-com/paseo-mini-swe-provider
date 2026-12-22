# Spec Delta

## Purpose

Defines how non-plain-text prompt content — images, text and forge/review attachments, uploaded files — and provider-owned slash commands reach the agent, and which Paseo prompt capabilities are deliberately not advertised.

## ADDED Requirements

### Requirement: Images reach the model as image content

The provider SHALL convert each Paseo image part into an OpenAI `image_url` content part using a data URL in the model user message, keeping text parts in order. The timeline row SHALL show the human text and a bounded image marker, never base64. An image-only prompt SHALL use a non-empty placeholder. Malformed images MUST fail with `INVALID_ATTACHMENT` before a turn starts.

#### Scenario: Image is attached to the user message

- **WHEN** a prompt contains text and one PNG image part
- **THEN** the message added to mini's history has a text part followed by an `image_url` part with a `data:image/png;base64,` URL, and the user timeline row shows the text plus an image marker without base64

#### Scenario: Image-only prompt works

- **WHEN** a prompt contains only an image
- **THEN** the model message has a text placeholder and the image part, and the turn completes

#### Scenario: Malformed image fails before the turn

- **WHEN** an image part has a non-image mime type or missing data
- **THEN** the prompt result is failed with code `INVALID_ATTACHMENT` and no turn starts

### Requirement: Every attachment type is either rendered or rejected

The provider SHALL render Paseo text, forge change request, forge issue, GitHub pull request, GitHub issue, review and uploaded-file attachments into deterministic text appended to the model prompt in arrival order. Forge and GitHub items include identifier, title, URL and body; reviews include path, line, side, comment and hunk context; uploaded files are referenced by path, name, mime type and size. Unknown types MUST fail with `INVALID_ATTACHMENT`.

#### Scenario: Text attachment is appended in order

- **WHEN** a prompt has text, a text attachment and another text part
- **THEN** the model message contains all three in that order separated by blank lines

#### Scenario: Forge PR and review attachments become readable context

- **WHEN** a prompt carries a GitHub pull request attachment and a review attachment with one comment
- **THEN** the model message contains the PR number, title, URL, body, and the comment's file path, line and text

#### Scenario: Uploaded file is referenced by path

- **WHEN** a prompt carries an uploaded-file attachment
- **THEN** the model message names the absolute path, file name, mime type and size, and does not claim to have read the file

#### Scenario: Unknown attachment is rejected

- **WHEN** a prompt contains an attachment type outside the Paseo union
- **THEN** the prompt fails with `INVALID_ATTACHMENT` naming the type and no model call is made

### Requirement: Provider commands are published and executed

The provider SHALL advertise `prompt.command`, publish its commands via `session.commands`, and implement `/compact` (force one manual compaction) and `/status` (report committed model, mode, options, calls, cost and context as a notice). Command prompts SHALL produce exactly one prompt result without starting a model turn unless documented. Unknown commands MUST fail with `UNKNOWN_COMMAND`.

#### Scenario: `/compact` forces manual compaction

- **WHEN** the user sends `/compact` in a session with context left to compact
- **THEN** compaction runs with trigger `manual`, a compaction timeline row completes, the prompt result is `completed`, and no new user turn starts

#### Scenario: `/status` reports committed state

- **WHEN** the user sends `/status`
- **THEN** a notice reports the current model, mode, calls, cost and context counters, and the prompt result is `completed`

#### Scenario: Unknown command is refused

- **WHEN** a command input names a command not in the published list
- **THEN** the prompt result is failed with `UNKNOWN_COMMAND` and nothing runs

#### Scenario: `/compact` with full context strategy explains itself

- **WHEN** `/compact` is run while `contextClass` is `full`
- **THEN** the provider reports that compaction is disabled by the current strategy and returns a failed prompt result without making a model call

### Requirement: Deliberately unadvertised prompt capabilities

The provider MUST NOT advertise `prompt.output_schema`, and MUST answer any prompt carrying an output schema with a failed prompt result naming the unsupported capability. It MUST NOT claim structured-output enforcement that mini does not perform.

#### Scenario: Output schema is refused honestly

- **WHEN** a prompt arrives with `outputSchema` set
- **THEN** the prompt result is failed with `UNSUPPORTED_PROMPT` and no turn starts
