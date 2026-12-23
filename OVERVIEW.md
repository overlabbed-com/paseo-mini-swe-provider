# mini-swe-agent

Runs mini-swe-agent as a Paseo provider, so a Paseo workspace can drive it like any other
coding agent.

mini-swe-agent is a deliberately small coding agent: one bash tool, a flat message
history, and no other tools. It is a Python library with an interactive terminal UI, not a
protocol server, so this plugin starts one Python bridge per session, based on mini's
public agent, model, environment and context-manager seams, and reports what happened to
Paseo.

## Setup

Paseo 0.20.1 or newer and mini-swe-agent 3.1.x (below 4.0.0) are required. Configure the
provider in Paseo with a Python interpreter that can import `minisweagent`; `python3` on
the daemon host is the default. Model ids come from `MINI_SWE_MODELS` (`id|Label,...`) or
`MSWEA_MODEL_NAME`; no retired ids are built in. Model credentials live in the daemon
environment or mini's own `.env` file, never in provider options.

## Capabilities

- Models and modes: operator-configured catalog; `confirm` asks before each command unless
  a whitelist regex matches the whole command via full match (a command-string check, not a
  shell sandbox), and `yolo` runs commands without asking.
- Thinking levels: `off`, `low`, `high`, `xhigh`, `max`; default `high`, no `medium`.
- Composer controls: cost limit, step limit, command timeout and wall-time limit.
- Timeline: messages, reasoning, one bash card per command, error/notice rows, compaction
  rows and a dedicated `mini-submission` card.
- Sessions: live configuration, conversation resume and replay, conversation rewind,
  persistence, listing/search, archive/unarchive, launch wrap, cancel and usage metrics.
- Repository map: a bounded tree and API outline is attached once to the first task when
  `repoMap` is `auto`; `off` disables it.
- Provider commands: `/compact` and `/status`.

mini-swe-agent has no structured-output validator, MCP client, subagents, file snapshots
or native provider tool policy. Those Paseo surfaces are refused explicitly rather than
approximated.

## Host execution, data flow and storage disclosures

Commands run unsandboxed on the Paseo daemon host with the daemon user's privileges, in
the session working directory. They can read and write files that user can reach, read the
daemon environment, and open network connections. The working directory is not a sandbox.

Model traffic goes to the configured provider or OpenAI-compatible gateway (`apiBase`).
With `apiBase` set, only `openai/<id>` models from the committed catalog are accepted.
Credentials are read by mini/LiteLLM from the environment or mini's `.env`; they are never
accepted in provider options, and configured secret values are scrubbed from events, logs,
errors and persistence.

Session history is stored under the Paseo plugin data directory
`<PASEO_HOME or ~/.paseo>/plugin-data/mini-swe-provider/sessions` in owner-only files
(directory `0700`, file `0600`) with path-safe names and atomic writes. Session listings
include a resumable v2 persistence snapshot containing the full message history, prompts,
tool calls, tool outputs and submission, alongside summary fields (title, message count,
cost and status). Archiving hides a record from listings without deleting the stored
record.
