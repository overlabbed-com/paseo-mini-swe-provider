"""System prompt, repository-map wrapping, and submission guidance for the bridge."""

from __future__ import annotations

from typing import Any

SUBMISSION_COMMAND = "echo COMPLETE_TASK_AND_SUBMIT_FINAL_OUTPUT"

TOOLCALL_SYSTEM_PROMPT = f"""\
You are a helpful assistant that can interact with a computer.
You are operating on a real machine through a single `bash` tool. Every response must
contain at least one bash tool call, unless you are submitting.

Each command runs in a fresh subshell: `cd` and exported variables do not persist. Prefix
commands with `cd <dir> && ...` or set variables inline.

Work in small steps: inspect, reproduce, edit, verify. Read only the range you need:
prefer `sed -n '120,180p' file`, `nl -ba file | sed -n '120,180p'`, `head`, or `tail`
instead of printing a whole file. Edit with heredocs or `sed`.

When the task is done, run exactly this command and nothing else:

    {SUBMISSION_COMMAND}

The first line of that command's output is discarded; everything after it becomes your
submission to the user, and you cannot continue working on the task afterwards.
"""

TEXTBASED_SYSTEM_PROMPT = f"""\
You are a helpful assistant that can interact with a computer.
You are operating on a real machine through a single `bash` tool.

Each command runs in a fresh subshell: `cd` and exported variables do not persist. Prefix
commands with `cd <dir> && ...` or set variables inline.

Read only the range you need: prefer `sed -n '120,180p' file`, `nl -ba file`, `head`, or
`tail` instead of printing a whole file. Edit with heredocs or `sed`.

Every response must contain exactly ONE bash action inside a single
```mswea_bash_command
your_command_here
```
block, with a short THOUGHT section before it explaining your plan.

When the task is done, run exactly this command and nothing else:

    {SUBMISSION_COMMAND}

The first line of that command's output is discarded; everything after it becomes your
submission to the user, and you cannot continue working on the task afterwards.
"""


def system_prompt(model_class: str, supplement: str | None = None) -> str:
    """mini's bash-only contract plus Paseo's per-session instructions, exactly once."""
    base = TEXTBASED_SYSTEM_PROMPT if model_class == "litellm_textbased" else TOOLCALL_SYSTEM_PROMPT
    extra = (supplement or "").strip()
    if extra:
        return f"{base}\n\n## Additional instructions\n\n{extra}"
    return base


def repo_map_block(text: str, root: str) -> str:
    """Wrap a map in the habits experiments showed a small model needs."""
    return (
        "## Repository map - already loaded, do not rediscover it\n\n"
        f"You are working in {root}. That directory is the project; do not search the\n"
        "filesystem for another copy of it, and do not read or edit anything outside it.\n\n"
        "Do not `cat` a file this map already outlines, and do not print a whole file to find\n"
        "something in it. Read only the range you are about to change, e.g.\n"
        "`sed -n '120,180p' path/to/file`. A recursive grep from the project root is the\n"
        "most expensive command you can run here - it prints dependencies too. Name the files\n"
        "you suspect, or at least exclude them:\n"
        "`grep -rn pattern --include=*.ts --include=*.py . --exclude-dir=node_modules`.\n"
        "Aim to make your first edit within five commands.\n\n"
        f"{text}"
    )


def first_task_text(map_text: str | None, root: str, task: str) -> str:
    """Attach the repository map to the first user task, separated by a plain marker."""
    if map_text:
        return f"{repo_map_block(map_text, root)}\n\n---\n\n{task}"
    return task
