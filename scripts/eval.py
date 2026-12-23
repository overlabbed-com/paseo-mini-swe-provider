#!/usr/bin/env python3
"""Offline and opt-in live evaluation through the real bridge and mini loop."""

from __future__ import annotations

import argparse
import hashlib
import json
import os
import queue
import shutil
import subprocess
import sys
import tempfile
import threading
import time
from datetime import datetime, timezone
from pathlib import Path
from typing import Any

ROOT = Path(__file__).resolve().parent.parent
BRIDGE = ROOT / "server" / "bridge" / "mini_bridge.py"
DEFAULT_TASKS = ROOT / "evals" / "tasks"
DEFAULT_REPORT = ROOT / "evals" / "reports" / "offline.json"
SDK_VERSION = "0.22.3"


def now_iso() -> str:
    return datetime.now(timezone.utc).isoformat().replace("+00:00", "Z")


def find_python() -> str:
    override = os.environ.get("MINI_SWE_PYTHON")
    if override:
        return override
    for candidate in (ROOT / ".venv" / "bin" / "python", Path.home() / ".local" / "mini-swe" / "bin" / "python"):
        if candidate.exists():
            return str(candidate)
    return sys.executable


class BridgeSession:
    def __init__(self, python: str, env: dict[str, str]):
        self.proc = subprocess.Popen(
            [python, str(BRIDGE)],
            stdin=subprocess.PIPE,
            stdout=subprocess.PIPE,
            stderr=subprocess.PIPE,
            text=True,
            bufsize=1,
            env={**os.environ, "MSWEA_SILENT_STARTUP": "1", **env},
        )
        self.frames: list[dict[str, Any]] = []
        self._queue: queue.Queue[dict[str, Any]] = queue.Queue()
        self._stderr: list[str] = []
        threading.Thread(target=self._read_stdout, daemon=True).start()
        threading.Thread(target=self._read_stderr, daemon=True).start()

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
            self._stderr.append(line)

    def send(self, frame: dict[str, Any]) -> None:
        assert self.proc.stdin is not None
        self.proc.stdin.write(json.dumps(frame) + "\n")
        self.proc.stdin.flush()

    def next_frame(self, timeout: float) -> dict[str, Any]:
        try:
            frame = self._queue.get(timeout=timeout)
        except queue.Empty:
            raise TimeoutError(f"timed out waiting for bridge frame; stderr={''.join(self._stderr)[-1200:]}")
        self.frames.append(frame)
        return frame

    def wait_for(self, kind: str, timeout: float = 30.0, predicate=None) -> dict[str, Any]:
        end = time.monotonic() + timeout
        while time.monotonic() < end:
            frame = self.next_frame(timeout=max(0.1, end - time.monotonic()))
            if frame.get("t") == kind and (predicate is None or predicate(frame)):
                return frame
        raise TimeoutError(f"timed out waiting for {kind}; stderr={''.join(self._stderr)[-1200:]}")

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


def load_tasks(tasks_dir: Path) -> list[dict[str, Any]]:
    tasks: list[dict[str, Any]] = []
    for path in sorted(tasks_dir.glob("*.json")):
        data = json.loads(path.read_text(encoding="utf-8"))
        if not isinstance(data, dict) or not isinstance(data.get("name"), str):
            raise ValueError(f"Invalid task file: {path}")
        data["_path"] = str(path)
        tasks.append(data)
    if not tasks:
        raise ValueError(f"No task files found in {tasks_dir}")
    return tasks


def config_hash(tasks: list[dict[str, Any]], mode: str, model: str | None = None) -> str:
    canonical = {
        "mode": mode,
        "model": model,
        "tasks": [
            {key: value for key, value in sorted(task.items()) if key != "_path"}
            for task in sorted(tasks, key=lambda item: item["name"])
        ],
    }
    return hashlib.sha256(json.dumps(canonical, sort_keys=True, separators=(",", ":")).encode("utf-8")).hexdigest()


def run_check(check: dict[str, Any], workspace: Path) -> dict[str, Any]:
    kind = check.get("type")
    if kind == "command":
        command = check.get("command") or check.get("run")
        expected = int(check.get("expectExit", 0))
        completed = subprocess.run(command, shell=True, cwd=workspace, capture_output=True, text=True, timeout=30)
        passed = completed.returncode == expected
        detail = f"exit={completed.returncode}; stdout={completed.stdout[-300:]}; stderr={completed.stderr[-300:]}"
    elif kind == "fileContains":
        target = workspace / check["path"]
        passed = target.exists() and check.get("text", "") in target.read_text(encoding="utf-8")
        detail = f"{check['path']} contains {check.get('text', '')!r}"
    elif kind == "fileEquals":
        target = workspace / check["path"]
        if not target.exists():
            passed = False
            detail = f"{check['path']} does not exist"
        else:
            content = target.read_text(encoding="utf-8")
            if "equals" in check:
                passed = content == check["equals"]
                detail = f"{check['path']} equals expected content"
            elif "contains" in check:
                passed = check["contains"] in content
                detail = f"{check['path']} contains {check['contains']!r}"
            else:
                passed = True
                detail = f"{check['path']} exists"
    elif kind == "fileExists":
        passed = (workspace / check["path"]).exists()
        detail = f"{check['path']} exists"
    elif kind == "fileAbsent":
        passed = not (workspace / check["path"]).exists()
        detail = f"{check['path']} absent"
    else:
        passed = False
        detail = f"unknown check type {kind!r}"
    return {"type": kind, "passed": passed, "detail": detail}


def run_task(
    task: dict[str, Any],
    *,
    python: str,
    live: bool,
    live_options: dict[str, Any] | None = None,
    model: str = "deterministic",
    timeout: float = 60.0,
) -> dict[str, Any]:
    started_at = now_iso()
    started = time.monotonic()
    workspace = Path(tempfile.mkdtemp(prefix=f"mini-eval-{task['name']}-"))
    bridge: BridgeSession | None = None
    task_result: dict[str, Any] = {"name": task["name"], "passed": False, "checks": [], "durationSeconds": 0.0}
    try:
        setup_files = (task.get("setup") or {}).get("files") if isinstance(task.get("setup"), dict) else None
        for relative, content in (setup_files or task.get("files") or {}).items():
            target = workspace / relative
            target.parent.mkdir(parents=True, exist_ok=True)
            target.write_text(str(content), encoding="utf-8")
        if live:
            options = {
                "modelClass": "litellm",
                "costTracking": "ignore_errors",
                "contextClass": "compact",
                "commandTimeout": 60,
                "stepLimit": 40,
                **(live_options or {}),
            }
            mode = str(task.get("mode") or "yolo")
        else:
            outputs = task.get("scriptedOutputs") or task.get("outputs") or []
            options = {
                "modelClass": "deterministic",
                "outputs": outputs,
                "costLimit": 50,
                "repoMap": "off",
                "contextClass": "compact",
                "compactThreshold": 0.9,
                "commandTimeout": 30,
                **(task.get("options") or {}),
            }
            mode = str(task.get("mode") or "yolo")
        bridge = BridgeSession(python, {"PATH": os.environ.get("PATH", ""), "TMPDIR": os.environ.get("TMPDIR", tempfile.gettempdir())})
        hello = bridge.wait_for("hello", timeout=15)
        task_result["miniVersion"] = hello.get("miniVersion")
        approvals = list(task.get("approvals") or [])
        bridge.send(
            {
                "t": "open",
                "requestId": "eval-open",
                "cwd": str(workspace),
                "env": {},
                "model": model,
                "mode": mode,
                "history": "skip",
                "capabilities": [],
                "catalog": [model],
                "options": options,
                "requestId": "eval-open",
            }
        )
        end = time.monotonic() + timeout
        ready = False
        while time.monotonic() < end:
            frame = bridge.next_frame(timeout=max(0.1, end - time.monotonic()))
            if frame.get("t") == "error":
                raise RuntimeError(f"bridge open failed [{frame.get('code')}]: {frame.get('message')}")
            if frame.get("t") == "ready":
                ready = True
                break
        if not ready:
            raise TimeoutError("bridge did not become ready")
        prompt_text = str(task.get("prompt") or task.get("description") or task["name"])
        bridge.send({"t": "prompt", "turnId": "eval-turn", "text": prompt_text})
        turn_end: dict[str, Any] | None = None
        while time.monotonic() < end:
            frame = bridge.next_frame(timeout=max(0.1, end - time.monotonic()))
            if frame.get("t") == "permission":
                decision = approvals.pop(0) if approvals else False
                allow = decision is True or decision == "allow"
                message = None if allow else ("denied by eval script" if decision is False else str(decision))
                reply: dict[str, Any] = {"t": "approval", "id": frame["id"], "allow": allow}
                if message is not None:
                    reply["message"] = message
                bridge.send(reply)
            if frame.get("t") == "turn_end":
                turn_end = frame
                break
        if turn_end is None:
            raise TimeoutError("turn did not end")
        state_frames = [frame for frame in bridge.frames if frame.get("t") == "state"]
        state = state_frames[-1]["mini"] if state_frames else {}
        usage_frames = [frame.get("usage", {}) for frame in bridge.frames if frame.get("t") == "usage"]
        tokens: dict[str, int] = {}
        measured = False
        for usage in usage_frames:
            if not isinstance(usage, dict):
                continue
            for target, key in (("input", "inputTokens"), ("output", "outputTokens"), ("cached", "cachedInputTokens")):
                value = usage.get(key)
                if isinstance(value, (int, float)) and not isinstance(value, bool):
                    tokens[target] = tokens.get(target, 0) + int(value)
                    measured = True
        exit_status = turn_end.get("exitStatus") or state.get("exitStatus") or ""
        checks: list[dict[str, Any]] = []
        for check in task.get("checks") or []:
            checks.append(run_check(check, workspace))
        expected_status = str(task.get("expectExitStatus") or "Submitted")
        passed = bool(
            turn_end.get("state") == "completed"
            and exit_status == expected_status
            and checks
            and all(check["passed"] for check in checks)
        )
        task_result.update(
            {
                "passed": passed,
                "checks": checks,
                "exitStatus": exit_status,
                "calls": int(state.get("nCalls") or 0),
                "costUsd": float(state.get("cost") or 0.0),
            }
        )
        if measured:
            task_result["tokens"] = tokens
        if turn_end.get("error"):
            task_result["error"] = turn_end["error"]
    except Exception as error:  # noqa: BLE001 - one task failure must not abort the suite
        task_result["passed"] = False
        task_result["error"] = {"message": f"{type(error).__name__}: {error}"}
    finally:
        if bridge is not None:
            bridge.close()
        shutil.rmtree(workspace, ignore_errors=True)
    task_result["startedAt"] = started_at
    task_result["endedAt"] = now_iso()
    task_result["durationSeconds"] = round(time.monotonic() - started, 3)
    return task_result


def run_evaluation(
    tasks: list[dict[str, Any]],
    *,
    python: str,
    live: bool,
    model: str = "deterministic",
    live_options: dict[str, Any] | None = None,
    timeout: float = 60.0,
) -> dict[str, Any]:
    started_at = now_iso()
    results = [
        run_task(task, python=python, live=live, live_options=live_options, model=model, timeout=timeout)
        for task in tasks
    ]
    passed = sum(1 for result in results if result["passed"])
    report: dict[str, Any] = {
        "mode": "live" if live else "offline",
        "status": "passed" if passed == len(results) else "failed",
        "passed": passed,
        "total": len(results),
        "passRate": round(passed / len(results), 6) if results else 0.0,
        "startedAt": started_at,
        "endedAt": now_iso(),
        "bridgeProtocol": 2,
        "miniVersion": next((result.get("miniVersion") for result in results if result.get("miniVersion")), None),
        "sdkVersion": SDK_VERSION,
        "configHash": config_hash(tasks, "live" if live else "offline", model if live else None),
        "tasks": results,
    }
    if live:
        report["model"] = model
        report["providerOptions"] = live_options or {}
    return report


def write_report(report: dict[str, Any], path: Path) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    temporary = path.with_suffix(path.suffix + ".tmp")
    temporary.write_text(json.dumps(report, indent=2, sort_keys=False) + "\n", encoding="utf-8")
    temporary.replace(path)


def main() -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("mode", choices=["offline", "live"])
    parser.add_argument("--tasks", default=str(DEFAULT_TASKS))
    parser.add_argument("--report", default=None)
    parser.add_argument("--python", default=find_python())
    parser.add_argument("--opt-in", action="store_true")
    parser.add_argument("--model", default=None)
    parser.add_argument("--api-base", default=None)
    parser.add_argument("--context-window", type=int, default=None)
    args = parser.parse_args()
    live = args.mode == "live"
    if live and not args.opt_in:
        print("Live evaluation is opt-in and makes real model calls: pass --opt-in (and configure a model/gateway).", file=sys.stderr)
        return 2
    tasks_dir = Path(args.tasks).resolve()
    try:
        tasks = load_tasks(tasks_dir)
    except (OSError, ValueError, json.JSONDecodeError) as error:
        print(f"eval: {error}", file=sys.stderr)
        return 2
    model = "deterministic"
    live_options: dict[str, Any] = {}
    if live:
        model = args.model or os.environ.get("MSWEA_MODEL_NAME") or ""
        if not model:
            configured = os.environ.get("MINI_SWE_MODELS", "").split(",")[0].split("|")[0].strip()
            model = configured
        if not model:
            print("eval live: no model configured; pass --model or set MSWEA_MODEL_NAME/MINI_SWE_MODELS", file=sys.stderr)
            return 2
        context_class = os.environ.get("EVAL_CONTEXT_CLASS", "compact")
        live_options = {"modelClass": os.environ.get("EVAL_MODEL_CLASS", "litellm"), "contextClass": context_class, "costTracking": "ignore_errors", "commandTimeout": 60, "stepLimit": 40}
        window = args.context_window or (int(os.environ["EVAL_CONTEXT_WINDOW"]) if os.environ.get("EVAL_CONTEXT_WINDOW") else None)
        if window:
            live_options["contextWindow"] = window
        api_base = args.api_base or os.environ.get("EVAL_API_BASE")
        if api_base:
            live_options["apiBase"] = api_base
    report = run_evaluation(tasks, python=args.python, live=live, model=model, live_options=live_options, timeout=180.0 if live else 90.0)
    report_path = Path(args.report).resolve() if args.report else (ROOT / "evals" / "reports" / ("live.json" if live else "offline.json"))
    write_report(report, report_path)
    print(f"{report['mode']} eval: {report['passed']}/{report['total']} passed; report: {report_path}")
    return 0 if report["status"] == "passed" else 1


if __name__ == "__main__":
    sys.exit(main())
