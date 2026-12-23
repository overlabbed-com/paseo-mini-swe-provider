#!/usr/bin/env python3
"""Compare an evaluation report with a checked-in baseline and fail on regressions."""

from __future__ import annotations

import argparse
import json
import sys
from pathlib import Path
from typing import Any

ROOT = Path(__file__).resolve().parent.parent


def compare(
    baseline: dict[str, Any],
    current: dict[str, Any],
    threshold: float = 0.2,
    ignore_duration: bool = False,
) -> dict[str, Any]:
    regressions: list[str] = []
    deltas: dict[str, Any] = {}
    base_pass = float(baseline.get("passRate", 0.0))
    cur_pass = float(current.get("passRate", 0.0))
    deltas["passRate"] = {"baseline": base_pass, "current": cur_pass, "delta": round(cur_pass - base_pass, 6)}
    if cur_pass < base_pass:
        regressions.append(f"passRate dropped: {base_pass} -> {cur_pass}")
    base_tasks = {task["name"]: task for task in baseline.get("tasks", []) if isinstance(task, dict) and "name" in task}
    cur_tasks = {task["name"]: task for task in current.get("tasks", []) if isinstance(task, dict) and "name" in task}
    for name, base_task in base_tasks.items():
        cur_task = cur_tasks.get(name)
        if cur_task is None:
            regressions.append(f"task {name} disappeared")
            continue
        if bool(base_task.get("passed")) and not bool(cur_task.get("passed")):
            regressions.append(f"task {name} failed")
        for metric in ("calls", "durationSeconds", "costUsd"):
            if metric == "durationSeconds" and ignore_duration:
                continue
            base_value = base_task.get(metric)
            cur_value = cur_task.get(metric)
            if not isinstance(base_value, (int, float)) or not isinstance(cur_value, (int, float)):
                continue
            allowed = base_value * (1.0 + threshold) if base_value >= 0 else base_value
            deltas[f"{name}.{metric}"] = {
                "baseline": base_value,
                "current": cur_value,
                "delta": round(cur_value - base_value, 6),
                "allowed": round(allowed, 6),
            }
            if cur_value > allowed + 1e-9:
                regressions.append(f"task {name} {metric} regressed: {base_value} -> {cur_value} (allowed {allowed})")
    return {
        "passed": not regressions,
        "regressions": regressions,
        "deltas": deltas,
        "threshold": threshold,
        "ignoreDuration": ignore_duration,
    }


def main() -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("baseline", help="baseline report JSON")
    parser.add_argument("current", nargs="?", default=str(ROOT / "evals" / "reports" / "offline.json"))
    parser.add_argument("--threshold", type=float, default=0.2, help="allowed relative regression for calls/duration/cost")
    parser.add_argument("--ignore-duration", action="store_true", help="exclude wall-clock durationSeconds from regressions (use for cross-host CI)")
    args = parser.parse_args()
    try:
        baseline = json.loads(Path(args.baseline).read_text(encoding="utf-8"))
        current = json.loads(Path(args.current).read_text(encoding="utf-8"))
    except (OSError, json.JSONDecodeError) as error:
        print(f"compare_eval: {error}", file=sys.stderr)
        return 2
    result = compare(baseline, current, args.threshold, args.ignore_duration)
    print(json.dumps(result, indent=2, sort_keys=True))
    for regression in result["regressions"]:
        print(f"REGRESSION: {regression}", file=sys.stderr)
    return 0 if result["passed"] else 1


if __name__ == "__main__":
    sys.exit(main())
