"""Test harness: spawn the real bridge and exchange NDJSON frames."""

from __future__ import annotations

import json
import os
import queue
import subprocess
import sys
import threading
import time
from typing import Any, Callable

HERE = os.path.dirname(os.path.abspath(__file__))
ROOT = os.path.abspath(os.path.join(HERE, "..", ".."))
BRIDGE = os.path.join(ROOT, "server", "bridge", "mini_bridge.py")


def default_python() -> str:
    override = os.environ.get("MINI_SWE_PYTHON")
    if override:
        return override
    candidate = os.path.expanduser("~/.local/mini-swe/bin/python")
    if os.path.exists(candidate):
        return candidate
    return sys.executable


def tool_output(command: str, index: int, *, cost: float = 1.0, usage: dict[str, Any] | None = None) -> dict[str, Any]:
    extra: dict[str, Any] = {
        "actions": [{"command": command, "tool_call_id": f"call_{index}"}],
        "cost": cost,
    }
    if usage is not None:
        extra["response"] = {"usage": usage}
    return {
        "role": "assistant",
        "content": f"step {index}",
        "tool_calls": [
            {
                "id": f"call_{index}",
                "type": "function",
                "function": {"name": "bash", "arguments": json.dumps({"command": command})},
            }
        ],
        "extra": extra,
    }


def multi_action_output(commands: list[tuple[str, str]], index: int, *, content: str = "batch") -> dict[str, Any]:
    actions = [{"command": command, "tool_call_id": call_id} for command, call_id in commands]
    return {
        "role": "assistant",
        "content": content,
        "tool_calls": [
            {
                "id": call_id,
                "type": "function",
                "function": {"name": "bash", "arguments": json.dumps({"command": command})},
            }
            for command, call_id in commands
        ],
        "extra": {"actions": actions, "cost": 1.0},
    }


def submit_command(output: str) -> str:
    escaped = output.replace("'", "'\\''")
    return f"printf 'COMPLETE_TASK_AND_SUBMIT_FINAL_OUTPUT\\n{escaped}\\n'"


def open_frame(
    cwd: str,
    outputs: list[dict[str, Any]],
    *,
    mode: str = "yolo",
    options: dict[str, Any] | None = None,
    model: str = "deterministic",
    catalog: list[str] | None = None,
    env: dict[str, str] | None = None,
    resume: dict[str, Any] | None = None,
    history: str = "skip",
    request_id: str = "open-1",
) -> dict[str, Any]:
    merged: dict[str, Any] = {
        "modelClass": "deterministic",
        "outputs": outputs,
        "costLimit": 50,
        "repoMap": "off",
        "contextClass": "compact",
        "compactThreshold": 0.5,
    }
    if options:
        merged.update(options)
    frame: dict[str, Any] = {
        "t": "open",
        "requestId": request_id,
        "cwd": cwd,
        "env": env or {},
        "model": model,
        "mode": mode,
        "history": history,
        "capabilities": ["session.metrics"],
        "catalog": catalog if catalog is not None else [],
        "options": merged,
    }
    if resume is not None:
        frame["resumeMini"] = resume
    return frame


class BridgeClient:
    def __init__(self, cwd: str | None = None, env: dict[str, str] | None = None, python: str | None = None):
        self.python = python or default_python()
        self.frames: list[dict[str, Any]] = []
        self.stderr_lines: list[str] = []
        self._queue: queue.Queue[dict[str, Any]] = queue.Queue()
        self._stderr_queue: queue.Queue[str] = queue.Queue()
        proc_env = {**os.environ, "MSWEA_SILENT_STARTUP": "1", **(env or {})}
        self.proc = subprocess.Popen(
            [self.python, BRIDGE],
            stdin=subprocess.PIPE,
            stdout=subprocess.PIPE,
            stderr=subprocess.PIPE,
            text=True,
            bufsize=1,
            env=proc_env,
            cwd=cwd,
        )
        threading.Thread(target=self._read_stdout, name="bridge-stdout", daemon=True).start()
        threading.Thread(target=self._read_stderr, name="bridge-stderr", daemon=True).start()

    def _read_stdout(self) -> None:
        assert self.proc.stdout is not None
        for line in self.proc.stdout:
            line = line.strip()
            if not line:
                continue
            try:
                frame = json.loads(line)
            except json.JSONDecodeError:
                continue
            if isinstance(frame, dict):
                self._queue.put(frame)

    def _read_stderr(self) -> None:
        assert self.proc.stderr is not None
        for line in self.proc.stderr:
            self.stderr_lines.append(line)
            self._stderr_queue.put(line)

    def send(self, frame: dict[str, Any]) -> None:
        assert self.proc.stdin is not None
        self.proc.stdin.write(json.dumps(frame) + "\n")
        self.proc.stdin.flush()

    def send_raw(self, line: str) -> None:
        assert self.proc.stdin is not None
        self.proc.stdin.write(line + "\n")
        self.proc.stdin.flush()

    def next_frame(self, timeout: float = 20.0) -> dict[str, Any]:
        try:
            frame = self._queue.get(timeout=timeout)
        except queue.Empty:
            raise AssertionError(
                f"timed out waiting for a bridge frame ({[f.get('t') for f in self.frames]}); "
                f"stderr={''.join(self.stderr_lines)[-1500:]}"
            )
        self.frames.append(frame)
        return frame

    def wait_for(
        self,
        kind: str,
        *,
        timeout: float = 20.0,
        predicate: Callable[[dict[str, Any]], bool] | None = None,
    ) -> dict[str, Any]:
        end = time.monotonic() + timeout
        while True:
            remaining = end - time.monotonic()
            if remaining <= 0:
                raise AssertionError(
                    f"timed out waiting for {kind} ({[f.get('t') for f in self.frames]}); "
                    f"stderr={''.join(self.stderr_lines)[-1500:]}"
                )
            frame = self.next_frame(timeout=remaining)
            if frame.get("t") == kind and (predicate is None or predicate(frame)):
                return frame

    def ping_ready(self, timeout: float = 20.0) -> dict[str, Any]:
        return self.wait_for("ready", timeout=timeout)

    def latest_state(self) -> dict[str, Any]:
        states = [frame for frame in self.frames if frame.get("t") == "state"]
        if not states:
            raise AssertionError("no state frame received")
        return states[-1]["mini"]

    def close(self) -> None:
        if self.proc.poll() is None:
            try:
                self.send({"t": "shutdown"})
                if self.proc.stdin:
                    self.proc.stdin.close()
            except Exception:
                pass
            try:
                self.proc.wait(timeout=5)
            except subprocess.TimeoutExpired:
                self.proc.kill()
                self.proc.wait(timeout=5)
        for stream in (self.proc.stdout, self.proc.stderr):
            try:
                if stream:
                    stream.close()
            except Exception:
                pass

    def __enter__(self) -> "BridgeClient":
        return self

    def __exit__(self, *args: Any) -> None:
        self.close()
