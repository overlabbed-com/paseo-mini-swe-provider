"""Fixture tests for the trajectory analyzer, offline evaluator and comparator."""

from __future__ import annotations

import json
import os
import subprocess
import sys
import tempfile
import unittest
from pathlib import Path

ROOT = Path(__file__).resolve().parents[2]
sys.path.insert(0, str(ROOT / "scripts"))

import compare_eval  # noqa: E402
import trajectory_analysis  # noqa: E402


class TrajectoryAnalysisTests(unittest.TestCase):
    def test_trajectory_fixture_reports_exact_measured_counts(self) -> None:
        result = trajectory_analysis.analyze_file(ROOT / "test" / "fixtures" / "trajectory_sample.json")
        self.assertEqual(
            result,
            {
                "source_format": "mini_trajectory",
                "turns": 1,
                "model_calls": 4,
                "tool_calls": 4,
                "read_only_commands": 1,
                "edit_commands": 1,
                "other_commands": 2,
                "bytes_read": 12,
                "bytes_written": 15,
                "failures": 1,
                "format_errors": 0,
                "compactions": 0,
                "duration_seconds": 4.0,
                "cost_usd": 0.75,
                "tokens": {"input": 430, "output": 75},
                "exit_status": "Submitted",
            },
        )

    def test_frames_fixture_reports_exact_measured_counts(self) -> None:
        result = trajectory_analysis.analyze_file(ROOT / "test" / "fixtures" / "frames_sample.json")
        self.assertEqual(
            result,
            {
                "source_format": "bridge_frames",
                "turns": 1,
                "model_calls": 3,
                "tool_calls": 3,
                "read_only_commands": 1,
                "edit_commands": 1,
                "other_commands": 1,
                "bytes_read": 12,
                "bytes_written": 13,
                "failures": 1,
                "format_errors": 0,
                "compactions": 1,
                "duration_seconds": 4.0,
                "cost_usd": 0.5,
                "tokens": {"input": 250, "output": 50, "cached": 5},
                "exit_status": "Submitted",
            },
        )

    def test_missing_usage_is_omitted_not_zero_filled(self) -> None:
        trajectory = {
            "messages": [
                {"role": "user", "content": "task"},
                {"role": "assistant", "content": "x", "extra": {"actions": []}},
            ]
        }
        result = trajectory_analysis.analyze_trajectory(trajectory)
        self.assertNotIn("tokens", result)
        self.assertNotIn("cost_usd", result)
        self.assertNotIn("duration_seconds", result)
        frames = {"frames": [{"t": "assistant", "turnId": "t1", "text": "x"}, {"t": "turn_end", "turnId": "t1", "state": "completed"}]}
        frame_result = trajectory_analysis.analyze_frames(frames)
        self.assertNotIn("tokens", frame_result)
        self.assertNotIn("cost_usd", frame_result)
        self.assertNotIn("duration_seconds", frame_result)
        self.assertEqual(frame_result["model_calls"], 1)

    def test_classification_and_deterministic_cli_output(self) -> None:
        self.assertEqual(trajectory_analysis.classify_command("sed -n '1,5p' a.py"), "read_only")
        self.assertEqual(trajectory_analysis.classify_command("cat > a.py <<'EOF'\nx\nEOF"), "edit")
        self.assertEqual(trajectory_analysis.classify_command("python3 test.py"), "other")
        command = [sys.executable, str(ROOT / "scripts" / "trajectory_analysis.py"), str(ROOT / "test" / "fixtures" / "frames_sample.json")]
        first = subprocess.run(command, capture_output=True, text=True, check=True).stdout
        second = subprocess.run(command, capture_output=True, text=True, check=True).stdout
        self.assertEqual(first, second)
        self.assertEqual(json.loads(first)["tool_calls"], 3)


class EvaluationToolTests(unittest.TestCase):
    def test_offline_eval_passes_and_writes_report(self) -> None:
        report_path = Path(tempfile.mkdtemp(prefix="eval-test-")) / "offline.json"
        env = {**os.environ, "MINI_SWE_PYTHON": sys.executable}
        completed = subprocess.run(
            [sys.executable, str(ROOT / "scripts" / "eval.py"), "offline", "--report", str(report_path), "--python", sys.executable],
            capture_output=True,
            text=True,
            env=env,
            timeout=90,
        )
        self.assertEqual(completed.returncode, 0, completed.stderr + completed.stdout)
        report = json.loads(report_path.read_text(encoding="utf-8"))
        self.assertEqual(report["mode"], "offline")
        self.assertEqual(report["status"], "passed")
        self.assertEqual(report["passed"], 5)
        self.assertEqual(report["total"], 5)
        self.assertEqual(report["miniVersion"], "3.1.0")
        self.assertEqual(report["bridgeProtocol"], 2)
        self.assertEqual(len(report["configHash"]), 64)
        self.assertEqual(sorted(task["name"] for task in report["tasks"]), [
            "bug-fix",
            "denied-command-recovery",
            "multi-file-edit",
            "timeout-recovery",
            "write-test",
        ])
        for task in report["tasks"]:
            self.assertTrue(task["passed"], task)
            self.assertTrue(all(check["passed"] for check in task["checks"]))
            self.assertGreater(task["calls"], 0)
            self.assertGreater(task["costUsd"], 0)
            self.assertNotIn("tokens", task)

    def test_failing_task_marks_report_failed_and_exits_nonzero(self) -> None:
        directory = Path(tempfile.mkdtemp(prefix="eval-failing-"))
        tasks = directory / "tasks"
        tasks.mkdir()
        task = {
            "name": "deliberately-failing",
            "description": "submit without creating the file",
            "files": {},
            "outputs": [
                {
                    "role": "assistant",
                    "content": "submit",
                    "tool_calls": [{"id": "c1", "type": "function", "function": {"name": "bash", "arguments": json.dumps({"command": "printf 'COMPLETE_TASK_AND_SUBMIT_FINAL_OUTPUT\\ndone\\n'"})}}],
                    "extra": {"actions": [{"command": "printf 'COMPLETE_TASK_AND_SUBMIT_FINAL_OUTPUT\\ndone\\n'", "tool_call_id": "c1"}], "cost": 1.0},
                }
            ],
            "checks": [{"type": "fileContains", "path": "missing.txt", "text": "nope"}],
        }
        (tasks / "fail.json").write_text(json.dumps(task), encoding="utf-8")
        report_path = directory / "report.json"
        completed = subprocess.run(
            [sys.executable, str(ROOT / "scripts" / "eval.py"), "offline", "--tasks", str(tasks), "--report", str(report_path), "--python", sys.executable],
            capture_output=True,
            text=True,
            timeout=60,
        )
        self.assertEqual(completed.returncode, 1, completed.stderr + completed.stdout)
        report = json.loads(report_path.read_text(encoding="utf-8"))
        self.assertEqual(report["status"], "failed")
        self.assertEqual(report["passed"], 0)
        self.assertFalse(report["tasks"][0]["passed"])
        self.assertTrue(report["tasks"][0]["checks"][0]["passed"] is False)

    def test_live_eval_refuses_without_opt_in(self) -> None:
        report_path = Path(tempfile.mkdtemp(prefix="eval-live-refuse-")) / "live.json"
        completed = subprocess.run(
            [sys.executable, str(ROOT / "scripts" / "eval.py"), "live", "--report", str(report_path)],
            capture_output=True,
            text=True,
            timeout=30,
        )
        self.assertEqual(completed.returncode, 2)
        self.assertIn("--opt-in", completed.stderr)
        self.assertFalse(report_path.exists())

    def test_comparator_passes_within_threshold_and_names_each_regression(self) -> None:
        baseline = {
            "passRate": 1.0,
            "tasks": [
                {"name": "one", "passed": True, "calls": 3, "durationSeconds": 10.0, "costUsd": 1.0},
                {"name": "two", "passed": True, "calls": 2, "durationSeconds": 5.0, "costUsd": 0.5},
            ],
        }
        within = {
            "passRate": 1.0,
            "tasks": [
                {"name": "one", "passed": True, "calls": 3, "durationSeconds": 11.0, "costUsd": 1.1},
                {"name": "two", "passed": True, "calls": 2, "durationSeconds": 5.5, "costUsd": 0.55},
            ],
        }
        result = compare_eval.compare(baseline, within, 0.2)
        self.assertTrue(result["passed"], result)
        for degrade, fragment in (
            ({"passRate": 0.5, "tasks": baseline["tasks"]}, "passRate dropped"),
            ({"passRate": 1.0, "tasks": [{**baseline["tasks"][0], "calls": 4}, baseline["tasks"][1]]}, "calls regressed"),
            ({"passRate": 1.0, "tasks": [{**baseline["tasks"][0], "durationSeconds": 13.0}, baseline["tasks"][1]]}, "durationSeconds regressed"),
            ({"passRate": 1.0, "tasks": [{**baseline["tasks"][0], "costUsd": 1.3}, baseline["tasks"][1]]}, "costUsd regressed"),
        ):
            failed = compare_eval.compare(baseline, degrade, 0.2)
            self.assertFalse(failed["passed"], fragment)
            self.assertTrue(any(fragment in regression for regression in failed["regressions"]), failed["regressions"])
        ignored = compare_eval.compare(
            baseline,
            {"passRate": 1.0, "tasks": [{**baseline["tasks"][0], "durationSeconds": 99.0}, baseline["tasks"][1]]},
            0.2,
            ignore_duration=True,
        )
        self.assertTrue(ignored["passed"], ignored)
        self.assertTrue(ignored["ignoreDuration"])
        still_calls = compare_eval.compare(
            baseline,
            {"passRate": 1.0, "tasks": [{**baseline["tasks"][0], "calls": 99}, baseline["tasks"][1]]},
            0.2,
            ignore_duration=True,
        )
        self.assertFalse(still_calls["passed"])


if __name__ == "__main__":
    unittest.main()
