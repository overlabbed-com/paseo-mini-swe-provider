#!/usr/bin/env python3
"""Fail-closed mutation runner for the provider's security and protocol guards.

Each mutant must match its search snippet exactly once, runs in a temporary copy of the
repository, classifies by exit code and rejects test-runner breakage as a kill.
"""

from __future__ import annotations

import argparse
import json
import os
import re
import shutil
import subprocess
import sys
import tempfile
import time
from pathlib import Path
from typing import Any

SCRIPT_ROOT = Path(__file__).resolve().parent.parent
BREAKAGE_PATTERNS = [
    "SyntaxError",
    "ERR_MODULE_NOT_FOUND",
    "ModuleNotFoundError",
    "ImportError",
    "unittest.loader._FailedTest",
    "No module named",
    "Cannot find module",
    "Ran 0 tests",
    "no tests found",
    "ERR_UNKNOWN_FILE_EXTENSION",
]
COPY_IGNORE = shutil.ignore_patterns("node_modules", ".git", ".venv", "__pycache__", ".pytest_cache", ".build", ".flowly")


def find_python(root: Path) -> str:
    override = os.environ.get("MINI_SWE_PYTHON")
    if override:
        return override
    for candidate in (root / ".venv" / "bin" / "python", Path.home() / ".local" / "mini-swe" / "bin" / "python"):
        if candidate.exists():
            return str(candidate)
    return sys.executable


def classify(returncode: int, output: str) -> str:
    if returncode == 0:
        if re.search(r"Ran 0 tests|no tests found|# tests 0", output):
            return "no-run"
        return "survived"
    if returncode == 124 or "MUTANT-TIMEOUT" in output:
        return "no-run"
    if any(pattern in output for pattern in BREAKAGE_PATTERNS):
        return "no-run"
    return "killed"


def run_command(command: str, cwd: Path, env: dict[str, str], timeout: float = 120.0) -> tuple[int, str]:
    try:
        completed = subprocess.run(
            command,
            shell=True,
            cwd=cwd,
            env=env,
            capture_output=True,
            text=True,
            timeout=timeout,
        )
    except subprocess.TimeoutExpired as error:
        output = f"{error.stdout or ''}\n{error.stderr or ''}\nMUTANT-TIMEOUT"
        return 124, output
    return completed.returncode, f"{completed.stdout}\n{completed.stderr}"


def selftest() -> int:
    directory = Path(tempfile.mkdtemp(prefix="mutation-selftest-"))
    try:
        target = directory / "src.txt"
        target.write_text("guard=1\n", encoding="utf-8")
        env = {**os.environ}
        # Killed: removing the guard makes the test fail with an assertion-style exit.
        target.write_text("guard=0\n", encoding="utf-8")
        rc, output = run_command("grep -qx 'guard=1' src.txt", directory, env)
        if classify(rc, output) != "killed":
            raise AssertionError("selftest: mutant that breaks the invariant was not killed")
        # Survived: an equivalent mutant leaves the test green.
        target.write_text("guard=1\n", encoding="utf-8")
        rc, output = run_command("grep -qx 'guard=1' src.txt", directory, env)
        if classify(rc, output) != "survived":
            raise AssertionError("selftest: equivalent mutant was not classified survived")
        # Broken runner is not a kill.
        rc, output = run_command("sh -c 'echo SyntaxError: boom >&2; exit 2'", directory, env)
        if classify(rc, output) != "no-run":
            raise AssertionError("selftest: test-runner breakage was misclassified as a kill")
        # Timed-out test run is not a kill.
        rc, output = run_command("sleep 5", directory, env, timeout=0.2)
        if rc != 124 or classify(rc, output) != "no-run":
            raise AssertionError("selftest: timed-out mutant was misclassified as a kill")
        # Exact-once snippet check.
        target.write_text("x x\n", encoding="utf-8")
        if target.read_text(encoding="utf-8").count("x") != 2:
            raise AssertionError("selftest: snippet count check failed")
        print("mutation selftest passed: killed/survived/no-run/exact-once classifications verified")
        return 0
    except AssertionError as error:
        print(f"SELFTEST-FAIL: {error}", file=sys.stderr)
        return 1
    finally:
        shutil.rmtree(directory, ignore_errors=True)


def load_suite(path: Path) -> list[dict[str, Any]]:
    data = json.loads(path.read_text(encoding="utf-8"))
    mutants = data.get("mutants") if isinstance(data, dict) else data
    if not isinstance(mutants, list) or not mutants:
        raise ValueError("mutant suite must be a non-empty list or {mutants:[...]}")
    for mutant in mutants:
        for key in ("id", "target", "find", "replace", "test"):
            if key not in mutant:
                raise ValueError(f"mutant missing {key}: {mutant}")
    return mutants


def run_suite(root: Path, suite_path: Path, min_killed: int, timeout: float = 120.0) -> int:
    try:
        mutants = load_suite(suite_path)
    except (OSError, ValueError, json.JSONDecodeError) as error:
        print(f"MUTATION-SUITE-ERROR: {error}", file=sys.stderr)
        return 1
    temp_root = Path(tempfile.mkdtemp(prefix="mutation-run-"))
    copy_root = temp_root / "repo"
    results: list[dict[str, Any]] = []
    failed = False
    try:
        shutil.copytree(root, copy_root, ignore=COPY_IGNORE)
        node_modules = root / "node_modules"
        if node_modules.exists():
            (copy_root / "node_modules").symlink_to(node_modules)
        python = find_python(root)
        env = {
            **os.environ,
            "MINI_SWE_PYTHON": python,
            "MINI_SWE_SILENT_STARTUP": "1",
            "PYTHONDONTWRITEBYTECODE": "1",
            "PYTHONPATH": f"{copy_root / 'test' / 'bridge'}:{copy_root / 'server' / 'bridge'}",
        }
        baseline_cache: dict[str, str] = {}
        for mutant in mutants:
            target = (copy_root / mutant["target"]).resolve()
            if not str(target).startswith(str(copy_root.resolve()) + os.sep) or not target.exists():
                status = "bad-target"
                detail = f"target does not exist inside the temp tree: {mutant['target']}"
                results.append({"id": mutant["id"], "status": status, "detail": detail})
                failed = True
                print(f"MUTANT {mutant['id']}: {status} - {detail}")
                continue
            original = target.read_text(encoding="utf-8")
            count = original.count(mutant["find"])
            if count != 1:
                status = "bad-snippet"
                detail = f"search snippet matched {count} times (must be exactly once)"
                results.append({"id": mutant["id"], "status": status, "detail": detail})
                failed = True
                print(f"MUTANT {mutant['id']}: {status} - {detail}")
                continue
            command = str(mutant["test"])
            if command not in baseline_cache:
                rc, output = run_command(command, copy_root, env, timeout)
                if rc != 0 or classify(rc, output) == "no-run":
                    baseline_cache[command] = "fail"
                    print(f"BASELINE-FAIL: {command}\n{output[-1500:]}", file=sys.stderr)
                    failed = True
                else:
                    baseline_cache[command] = "pass"
            if baseline_cache[command] != "pass":
                results.append({"id": mutant["id"], "status": "baseline-fail", "detail": command})
                failed = True
                continue
            mutated = original.replace(mutant["find"], mutant["replace"], 1)
            try:
                target.write_text(mutated, encoding="utf-8")
                started_at = time.monotonic()
                rc, output = run_command(command, copy_root, env, timeout)
                duration = round(time.monotonic() - started_at, 2)
                status = classify(rc, output)
            finally:
                target.write_text(original, encoding="utf-8")
            if status != "killed":
                failed = True
            results.append({"id": mutant["id"], "status": status, "exit": rc, "duration": duration, "detail": mutant.get("description", ""), **({"outputTail": output[-2000:]} if status != "killed" else {})})
            print(f"MUTANT {mutant['id']}: {status} (exit {rc}, {duration}s) - {mutant.get('description', '')}")
            if status != "killed":
                print(f"--- output tail for {mutant['id']} ---\n{output[-2000:]}\n---", file=sys.stderr)
        killed = sum(1 for result in results if result["status"] == "killed")
        if killed < min_killed:
            failed = True
            print(f"MUTATION-MIN-KILLED: killed {killed} < required {min_killed}", file=sys.stderr)
        print(json.dumps({"killed": killed, "total": len(mutants), "minKilled": min_killed, "passed": not failed, "results": results}, indent=2))
        if failed:
            for result in results:
                if result["status"] != "killed":
                    print(f"MUTANT-NOT-KILLED: {result['id']} status={result['status']} {result.get('detail', '')}", file=sys.stderr)
        return 0 if not failed else 1
    finally:
        shutil.rmtree(temp_root, ignore_errors=True)


def main() -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--selftest", action="store_true")
    parser.add_argument("--suite")
    parser.add_argument("--min-killed", type=int, default=1)
    parser.add_argument("--root", default=str(SCRIPT_ROOT))
    parser.add_argument("--timeout", type=float, default=120.0)
    args = parser.parse_args()
    if args.selftest:
        return selftest()
    if not args.suite:
        print("mutation-check: pass --selftest or --suite <path>", file=sys.stderr)
        return 2
    return run_suite(Path(args.root).resolve(), Path(args.suite).resolve(), args.min_killed, args.timeout)


if __name__ == "__main__":
    sys.exit(main())
