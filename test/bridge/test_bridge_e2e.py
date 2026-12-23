"""Deterministic end-to-end scenarios through the real bridge and mini 3.1.0."""

from __future__ import annotations

import json
import os
import signal
import sys
import tempfile
import time
import unittest

HERE = os.path.dirname(os.path.abspath(__file__))
sys.path.insert(0, HERE)

from harness import (  # noqa: E402
    BridgeClient,
    multi_action_output,
    open_frame,
    submit_command,
    tool_output,
)


def pid_alive(pid: int) -> bool:
    try:
        os.kill(pid, 0)
        return True
    except ProcessLookupError:
        return False
    except PermissionError:
        return True


def wait_pid_file(path: str, timeout: float = 3.0) -> int:
    end = time.monotonic() + timeout
    while time.monotonic() < end:
        if os.path.exists(path):
            text = open(path, encoding="utf-8").read().strip()
            if text.isdigit():
                return int(text)
        time.sleep(0.05)
    raise AssertionError(f"pid file {path} was not written")


def run_until_turn_end(client: BridgeClient, on_frame=None, timeout: float = 30.0) -> list[dict]:
    start = len(client.frames)
    end = time.monotonic() + timeout
    while time.monotonic() < end:
        frame = client.next_frame(timeout=max(0.1, end - time.monotonic()))
        if on_frame is not None:
            on_frame(frame)
        if frame.get("t") == "turn_end":
            return client.frames[start:]
    raise AssertionError("turn did not end")


class BridgeE2ETests(unittest.TestCase):
    def open_ok(self, outputs: list[dict], **kwargs):
        cwd = kwargs.pop("cwd", tempfile.mkdtemp(prefix="bridge-e2e-"))
        client = BridgeClient()
        self.addCleanup(client.close)
        client.wait_for("hello")
        client.send(open_frame(cwd, outputs, **kwargs))
        client.wait_for("opened")
        client.wait_for("ready")
        return client, cwd

    def test_turn_tool_and_submission(self) -> None:
        outputs = [tool_output("echo hello-from-bridge", 1), tool_output(submit_command("final answer: done"), 2)]
        client, cwd = self.open_ok(outputs)
        client.send({"t": "prompt", "turnId": "t1", "text": "do the thing"})
        frames = run_until_turn_end(client)
        types = [frame["t"] for frame in frames]
        self.assertIn("assistant", types)
        self.assertIn("tool_start", types)
        starts = [frame for frame in frames if frame["t"] == "tool_start"]
        self.assertEqual(starts[0]["command"], "echo hello-from-bridge")
        self.assertEqual(starts[0]["cwd"], cwd)
        ends = [frame for frame in frames if frame["t"] == "tool_end"]
        self.assertEqual(ends[0]["status"], "completed")
        self.assertEqual(ends[0]["exitCode"], 0)
        self.assertIn("hello-from-bridge", ends[0]["output"])
        state = client.latest_state()
        self.assertEqual(state["exitStatus"], "Submitted")
        self.assertEqual(state["submission"].strip(), "final answer: done")
        turn = [frame for frame in frames if frame["t"] == "turn_end"][-1]
        self.assertEqual(turn["state"], "completed")
        self.assertEqual(turn["exitStatus"], "Submitted")
        self.assertGreaterEqual(len([f for f in frames if f["t"] == "usage"]), 2)
        self.assertIn("system", [message.get("role") for message in state["messages"]])

    def test_multi_turn_continues_history_and_seeds_system_once(self) -> None:
        outputs = [
            tool_output("echo one", 1),
            tool_output(submit_command("first done"), 2),
            tool_output("echo two", 3),
            tool_output(submit_command("second done"), 4),
        ]
        client, _ = self.open_ok(outputs)
        client.send({"t": "prompt", "turnId": "t1", "text": "first task"})
        run_until_turn_end(client)
        state1 = client.latest_state()
        self.assertEqual(state1["submission"].strip(), "first done")
        client.send({"t": "prompt", "turnId": "t2", "text": "second task"})
        frames2 = run_until_turn_end(client)
        self.assertEqual(client.latest_state()["submission"].strip(), "second done")
        self.assertEqual([f["state"] for f in frames2 if f["t"] == "turn_end"], ["completed"])
        messages = client.latest_state()["messages"]
        self.assertEqual(sum(1 for message in messages if message.get("role") == "system"), 1)
        user_messages = [message for message in messages if message.get("role") == "user" and message.get("content") == "second task"]
        self.assertEqual(len(user_messages), 1)
        self.assertTrue(any(message.get("content") == "first task" for message in messages))

    def test_steer_is_injected_at_next_step_boundary_and_idle_steer_starts_turn(self) -> None:
        outputs = [tool_output("sleep 0.5", 1), tool_output(submit_command("steered done"), 2)]
        client, _ = self.open_ok(outputs)
        client.send({"t": "prompt", "turnId": "ts", "text": "slow task"})
        sent_steer = False
        end = time.monotonic() + 10
        while time.monotonic() < end:
            frame = client.next_frame()
            if frame["t"] == "tool_start" and not sent_steer:
                client.send({"t": "steer", "turnId": "ts", "text": "steer thought"})
                sent_steer = True
            if frame["t"] == "turn_end":
                break
        self.assertTrue(sent_steer)
        messages = client.latest_state()["messages"]
        steer_indices = [i for i, message in enumerate(messages) if message.get("content") == "steer thought"]
        self.assertEqual(len(steer_indices), 1)
        self.assertTrue(messages[steer_indices[0]].get("extra", {}).get("steer"))
        assistant_indices = [i for i, message in enumerate(messages) if message.get("role") == "assistant"]
        self.assertTrue(any(i > steer_indices[0] for i in assistant_indices))
        self.assertEqual(sum(1 for frame in client.frames if frame["t"] == "turn_end"), 1)

        idle_client, _ = self.open_ok([tool_output(submit_command("idle steer done"), 1)])
        idle_client.send({"t": "steer", "turnId": "idle", "text": "idle steer task"})
        idle_frames = run_until_turn_end(idle_client)
        self.assertEqual(idle_frames[-1]["state"], "completed")
        self.assertTrue(any(m.get("role") == "user" and m.get("content") == "idle steer task" for m in idle_client.latest_state()["messages"]))

    def test_per_action_approval_allows_first_and_denies_second(self) -> None:
        outputs = [
            multi_action_output([("echo first-ok", "call_1"), ("touch should-not-exist", "call_2")], 1),
            tool_output("echo recovered", 2),
            tool_output(submit_command("recovered done"), 3),
        ]
        client, cwd = self.open_ok(outputs, mode="confirm")
        decisions: list[str] = []

        def answer(frame: dict) -> None:
            if frame["t"] == "permission":
                decisions.append(frame["command"])
                if frame["command"] == "touch should-not-exist":
                    client.send({"t": "approval", "id": frame["id"], "allow": False, "message": "nope not that"})
                else:
                    client.send({"t": "approval", "id": frame["id"], "allow": True})

        client.send({"t": "prompt", "turnId": "tp", "text": "run two"})
        frames = run_until_turn_end(client, on_frame=answer)
        self.assertEqual(decisions[0], "echo first-ok")
        self.assertEqual(decisions[1], "touch should-not-exist")
        self.assertFalse(os.path.exists(os.path.join(cwd, "should-not-exist")))
        starts = [frame for frame in frames if frame["t"] == "tool_start"]
        self.assertEqual(
            [frame["command"] for frame in starts],
            ["echo first-ok", "echo recovered", "printf 'COMPLETE_TASK_AND_SUBMIT_FINAL_OUTPUT\\nrecovered done\\n'"],
        )
        self.assertFalse(any("touch" in frame["command"] for frame in starts))
        tool_ends = [frame for frame in frames if frame["t"] == "tool_end"]
        self.assertEqual(tool_ends[0]["callId"], "call_1")
        self.assertEqual(tool_ends[0]["status"], "completed")
        notices = [frame for frame in frames if frame["t"] == "notice"]
        self.assertTrue(any(frame["title"] == "Command declined" and "nope not that" in frame["description"] for frame in notices))
        messages = client.latest_state()["messages"]
        self.assertTrue(any("nope not that" in str(message.get("content")) for message in messages))
        self.assertEqual(frames[-1]["state"], "completed")

    def test_whitelist_runs_without_cards_in_confirm_mode(self) -> None:
        outputs = [tool_output("echo allowed", 1), tool_output(submit_command("ok"), 2)]
        client, _ = self.open_ok(outputs, mode="confirm", options={"whitelist": ["^echo ", "^printf "]})
        client.send({"t": "prompt", "turnId": "tw", "text": "allowed"})
        frames = run_until_turn_end(client)
        self.assertFalse(any(frame["t"] == "permission" for frame in frames))
        self.assertEqual(frames[-1]["state"], "completed")

    def test_invalid_whitelist_change_and_open_only_option_are_refused(self) -> None:
        client, _ = self.open_ok([tool_output(submit_command("ok"), 1)])
        client.send({"t": "configure", "requestId": "c1", "changes": {"whitelist": ["["]}})
        error = client.wait_for("error")
        self.assertEqual(error["requestId"], "c1")
        self.assertEqual(error["code"], "INVALID_WHITELIST")
        client.send({"t": "configure", "requestId": "c2", "changes": {"apiBase": "http://127.0.0.1:9/v1"}})
        error = client.wait_for("error")
        self.assertEqual(error["requestId"], "c2")
        self.assertEqual(error["code"], "OPTION_NOT_LIVE")

    def test_interrupt_kills_process_group_and_next_prompt_works(self) -> None:
        cwd = tempfile.mkdtemp(prefix="bridge-int-")
        shell_pid = os.path.join(cwd, "shell.pid")
        child_pid = os.path.join(cwd, "child.pid")
        command = f"echo $$ > '{shell_pid}'; sleep 60 & echo $! > '{child_pid}'; wait"
        outputs = [tool_output(command, 1), tool_output(submit_command("after cancel"), 2)]
        client, _ = self.open_ok(outputs, cwd=cwd)
        client.send({"t": "prompt", "turnId": "ti", "text": "sleep forever"})
        client.wait_for("tool_start")
        shell = wait_pid_file(shell_pid)
        child = wait_pid_file(child_pid)
        try:
            client.send({"t": "interrupt", "requestId": "int-1"})
            frames = run_until_turn_end(client, timeout=8)
            self.assertTrue(any(frame["t"] == "interrupted" and frame.get("requestId") == "int-1" for frame in frames))
            ends = [frame for frame in frames if frame["t"] == "tool_end"]
            self.assertEqual(ends[0]["status"], "canceled")
            self.assertEqual(frames[-1]["state"], "canceled")
            deadline = time.monotonic() + 3
            while time.monotonic() < deadline and (pid_alive(shell) or pid_alive(child)):
                time.sleep(0.05)
            self.assertFalse(pid_alive(shell), "shell should be dead")
            self.assertFalse(pid_alive(child), "child sleep should be dead")
            client.send({"t": "prompt", "turnId": "ti2", "text": "continue"})
            later = run_until_turn_end(client)
            self.assertEqual(later[-1]["state"], "completed")
            self.assertEqual(client.latest_state()["submission"].strip(), "after cancel")
        finally:
            for pid in (shell, child):
                if pid_alive(pid):
                    try:
                        os.kill(pid, signal.SIGKILL)
                    except ProcessLookupError:
                        pass

    def test_interrupt_while_waiting_for_approval_runs_nothing(self) -> None:
        cwd = tempfile.mkdtemp(prefix="bridge-int-perm-")
        outputs = [tool_output("touch should-never-run", 1), tool_output(submit_command("ok"), 2)]
        client, _ = self.open_ok(outputs, mode="confirm", cwd=cwd)
        client.send({"t": "prompt", "turnId": "tip", "text": "ask me"})
        client.wait_for("permission")
        client.send({"t": "interrupt", "requestId": "int-perm"})
        frames = run_until_turn_end(client)
        self.assertEqual(frames[-1]["state"], "canceled")
        self.assertFalse(os.path.exists(os.path.join(cwd, "should-never-run")))
        self.assertFalse(any(frame["t"] == "tool_start" for frame in frames))

    def test_shutdown_while_command_runs_kills_child_process_group(self) -> None:
        cwd = tempfile.mkdtemp(prefix="bridge-shutdown-")
        shell_pid = os.path.join(cwd, "shell.pid")
        child_pid = os.path.join(cwd, "child.pid")
        command = f"echo $$ > '{shell_pid}'; sleep 60 & echo $! > '{child_pid}'; wait"
        client, _ = self.open_ok([tool_output(command, 1)], cwd=cwd)
        client.send({"t": "prompt", "turnId": "ts", "text": "sleep forever"})
        client.wait_for("tool_start")
        shell = wait_pid_file(shell_pid)
        child = wait_pid_file(child_pid)
        try:
            client.send({"t": "shutdown"})
            client.proc.wait(timeout=5)
            deadline = time.monotonic() + 3
            while time.monotonic() < deadline and (pid_alive(shell) or pid_alive(child)):
                time.sleep(0.05)
            self.assertFalse(pid_alive(shell), "shell should be dead after shutdown")
            self.assertFalse(pid_alive(child), "child sleep should be dead after shutdown")
        finally:
            for pid in (shell, child):
                if pid_alive(pid):
                    try:
                        os.kill(pid, signal.SIGKILL)
                    except ProcessLookupError:
                        pass

    def test_command_timeout_kills_child_and_turn_continues(self) -> None:
        cwd = tempfile.mkdtemp(prefix="bridge-timeout-")
        shell_pid = os.path.join(cwd, "shell.pid")
        child_pid = os.path.join(cwd, "child.pid")
        command = f"echo $$ > '{shell_pid}'; sleep 30 & echo $! > '{child_pid}'; wait"
        outputs = [tool_output(command, 1), tool_output(submit_command("timeout tolerated"), 2)]
        client, _ = self.open_ok(outputs, cwd=cwd, options={"commandTimeout": 1})
        client.send({"t": "prompt", "turnId": "tt", "text": "timeout please"})
        frames = run_until_turn_end(client)
        ends = [frame for frame in frames if frame["t"] == "tool_end"]
        self.assertEqual(ends[0]["status"], "failed")
        self.assertEqual(ends[0]["exitCode"], -1)
        self.assertIn("timed out", ends[0].get("error", ""))
        child = wait_pid_file(child_pid)
        deadline = time.monotonic() + 2
        while time.monotonic() < deadline and pid_alive(child):
            time.sleep(0.05)
        self.assertFalse(pid_alive(child))
        self.assertEqual(frames[-1]["state"], "completed")
        self.assertEqual(client.latest_state()["submission"].strip(), "timeout tolerated")

    def test_step_limit_stop_then_raise_and_continue(self) -> None:
        outputs = [tool_output("echo first-step", 1), tool_output(submit_command("continued"), 2)]
        client, _ = self.open_ok(outputs, options={"stepLimit": 1})
        client.send({"t": "prompt", "turnId": "tl", "text": "needs two calls"})
        frames = run_until_turn_end(client)
        self.assertEqual(frames[-1]["state"], "failed")
        self.assertEqual(frames[-1]["error"]["code"], "LIMITS")
        self.assertEqual(frames[-1]["exitStatus"], "LimitsExceeded")
        self.assertEqual(client.latest_state()["messages"][-1]["role"], "exit")
        client.send({"t": "configure", "requestId": "raise-limit", "changes": {"stepLimit": 50}})
        configured = client.wait_for("configured")
        self.assertEqual(configured["requestId"], "raise-limit")
        client.send({"t": "prompt", "turnId": "tl2", "text": "continue now"})
        later = run_until_turn_end(client)
        self.assertEqual(later[-1]["state"], "completed")
        self.assertEqual(client.latest_state()["submission"].strip(), "continued")

    def test_wall_time_limit_stops_with_time_exceeded(self) -> None:
        outputs = [tool_output("sleep 2", 1), tool_output(submit_command("never"), 2)]
        client, _ = self.open_ok(outputs, options={"wallTimeLimit": 1})
        client.send({"t": "prompt", "turnId": "twl", "text": "slow"})
        frames = run_until_turn_end(client, timeout=15)
        self.assertEqual(frames[-1]["state"], "failed")
        self.assertEqual(frames[-1]["error"]["code"], "LIMITS")
        self.assertEqual(frames[-1]["exitStatus"], "TimeExceeded")

    def test_compact_auto_and_resume_restores_context_state(self) -> None:
        usage = {"total_tokens": 5000, "prompt_tokens": 4000, "completion_tokens": 1000}
        outputs = [tool_output("echo one", 1, usage=usage), tool_output(submit_command("compacted done"), 2, usage={"total_tokens": 2500})]
        client, cwd = self.open_ok(outputs, cwd=tempfile.mkdtemp(prefix="bridge-compact-"), options={"contextWindow": 1000, "compactThreshold": 0.5, "contextClass": "compact"})
        client.send({"t": "prompt", "turnId": "tc", "text": "work"})
        frames = run_until_turn_end(client)
        compactions = [frame for frame in frames if frame["t"] == "compaction"]
        self.assertEqual([frame["phase"] for frame in compactions], ["loading", "completed"])
        self.assertEqual(compactions[0]["trigger"], "auto")
        self.assertGreater(compactions[0]["preTokens"], 0)
        state = client.latest_state()
        self.assertEqual(state["context"]["n_compactions"], 1)
        self.assertGreater(state["context"]["start"], 2)
        self.assertTrue(any(isinstance(m.get("extra"), dict) and m["extra"].get("compaction") for m in state["messages"]))
        self.assertEqual(state["submission"].strip(), "compacted done")

        resumed = BridgeClient()
        self.addCleanup(resumed.close)
        resumed.wait_for("hello")
        resumed.send(
            open_frame(
                cwd,
                [tool_output(submit_command("resumed done"), 1)],
                resume=state,
                options={"contextWindow": 100000, "compactThreshold": 0.9, "contextClass": "compact"},
            )
        )
        resumed.wait_for("ready")
        self.assertFalse(any(frame["t"] in ("assistant", "usage") for frame in resumed.frames))
        resumed.send({"t": "prompt", "turnId": "tr", "text": "continue"})
        later = run_until_turn_end(resumed)
        self.assertEqual(later[-1]["state"], "completed")
        resumed_state = resumed.latest_state()
        self.assertEqual(resumed_state["submission"].strip(), "resumed done")
        self.assertEqual(sum(1 for message in resumed_state["messages"] if message.get("role") == "system"), 1)
        self.assertEqual(sum(1 for message in resumed_state["messages"] if isinstance(message.get("extra"), dict) and message["extra"].get("compaction")), 1)
        self.assertEqual(resumed_state["context"]["n_compactions"], 1)
        self.assertEqual(resumed_state["context"]["start"], state["context"]["start"])

    def test_manual_compact_and_compaction_disabled_for_full(self) -> None:
        outputs = [tool_output("echo one", 1, usage={"total_tokens": 400}), tool_output(submit_command("ok"), 2, usage={"total_tokens": 400})]
        client, _ = self.open_ok(outputs, options={"contextWindow": 1000, "compactThreshold": 0.9, "contextClass": "compact"})
        client.send({"t": "prompt", "turnId": "tm", "text": "work"})
        run_until_turn_end(client)
        self.assertFalse(any(frame["t"] == "compaction" for frame in client.frames))
        client.send({"t": "compact", "requestId": "m1", "trigger": "manual"})
        compacted = client.wait_for("compacted")
        self.assertEqual(compacted["requestId"], "m1")
        manual = [frame for frame in client.frames if frame["t"] == "compaction"]
        self.assertEqual([frame["trigger"] for frame in manual], ["manual", "manual"])
        self.assertEqual(client.latest_state()["context"]["n_compactions"], 1)

        full_client, _ = self.open_ok(outputs, options={"contextClass": "full"})
        full_client.send({"t": "prompt", "turnId": "tf", "text": "work"})
        full_frames = run_until_turn_end(full_client)
        self.assertFalse(any(frame["t"] == "compaction" for frame in full_frames))
        full_client.send({"t": "compact", "requestId": "m2", "trigger": "manual"})
        error = full_client.wait_for("error")
        self.assertEqual(error["code"], "COMPACTION_DISABLED")

    def test_truncate_strategy_and_rewind_after_compaction(self) -> None:
        usage = {"total_tokens": 5000, "prompt_tokens": 4000, "completion_tokens": 1000}
        outputs = [
            tool_output("echo one", 1, usage=usage),
            tool_output("echo two", 2, usage=usage),
            tool_output(submit_command("truncated done"), 3, usage=usage),
        ]
        client, _ = self.open_ok(outputs, options={"contextWindow": 1000, "compactThreshold": 0.5, "contextClass": "truncate", "keepRatio": 0.05})
        client.send({"t": "prompt", "turnId": "ttr", "text": "work"})
        frames = run_until_turn_end(client)
        truncations = [frame for frame in frames if frame["t"] == "compaction"]
        self.assertEqual(len(truncations), 1)
        self.assertEqual(truncations[0]["phase"], "completed")
        self.assertEqual(truncations[0]["trigger"], "auto")
        state = client.latest_state()
        self.assertEqual(state["context"]["n_truncations"], 1)
        self.assertGreater(state["context"]["start"], 2)
        self.assertEqual(state["submission"].strip(), "truncated done")

        client.send({"t": "rewind", "requestId": "rw1", "keepIndex": 1})
        rewound = client.wait_for("rewound")
        mini = rewound["mini"]
        self.assertEqual(len(mini["messages"]), 1)
        self.assertEqual(mini["context"]["n_truncations"], 0)
        self.assertEqual(mini["context"]["start"], 2)
        self.assertEqual(mini["nCalls"], 0)
        self.assertEqual(mini["cost"], 0.0)

    def test_rewind_after_compaction_resets_compacted_window(self) -> None:
        usage = {"total_tokens": 5000}
        outputs = [tool_output("echo one", 1, usage=usage), tool_output(submit_command("ok"), 2, usage=usage)]
        client, _ = self.open_ok(outputs, options={"contextWindow": 1000, "compactThreshold": 0.5})
        client.send({"t": "prompt", "turnId": "trw", "text": "work"})
        run_until_turn_end(client)
        self.assertEqual(client.latest_state()["context"]["n_compactions"], 1)
        client.send({"t": "rewind", "requestId": "rw2", "keepIndex": 3})
        rewound = client.wait_for("rewound")
        mini = rewound["mini"]
        self.assertEqual(mini["context"]["n_compactions"], 0)
        self.assertEqual(len(mini["messages"]), 3)
        self.assertEqual(mini["nCalls"], 1)
        self.assertEqual(mini["cost"], 1.0)

    def test_trajectory_export_and_unwritable_warning(self) -> None:
        cwd = tempfile.mkdtemp(prefix="bridge-traj-")
        path = os.path.join(cwd, "trajectory.json")
        outputs = [tool_output("echo one", 1), tool_output(submit_command("traj done"), 2)]
        client, _ = self.open_ok(outputs, cwd=cwd, options={"trajectoryPath": path})
        client.send({"t": "prompt", "turnId": "tj", "text": "work"})
        run_until_turn_end(client)
        self.assertTrue(os.path.exists(path))
        data = json.load(open(path, encoding="utf-8"))
        self.assertEqual(data["trajectory_format"], "mini-swe-agent-1.1")
        self.assertEqual(data["info"]["exit_status"], "Submitted")
        self.assertEqual(data["info"]["submission"].strip(), "traj done")
        self.assertEqual(data["info"]["model_stats"]["api_calls"], 2)
        self.assertEqual(data["info"]["model_stats"]["instance_cost"], 2.0)
        self.assertIn("messages", data)

        blocker = os.path.join(cwd, "not-a-dir")
        open(blocker, "w", encoding="utf-8").write("x")
        bad_client, _ = self.open_ok([tool_output(submit_command("still ok"), 1)], cwd=cwd, options={"trajectoryPath": os.path.join(blocker, "out.json")})
        bad_client.send({"t": "prompt", "turnId": "tj2", "text": "work"})
        bad_frames = run_until_turn_end(bad_client)
        self.assertEqual(bad_frames[-1]["state"], "completed")
        warning = [frame for frame in bad_frames if frame["t"] == "notice" and frame["severity"] == "warning"]
        self.assertTrue(any(frame["title"] == "Trajectory write failed" for frame in warning))

    def test_images_reach_model_as_image_url_content_parts(self) -> None:
        client, _ = self.open_ok([tool_output(submit_command("looked"), 1)])
        client.send({"t": "prompt", "turnId": "ti", "text": "look at this", "images": [{"mimeType": "image/png", "data": "aGVsbG8="}]})
        run_until_turn_end(client)
        messages = client.latest_state()["messages"]
        user = [message for message in messages if message.get("role") == "user"][0]
        self.assertIsInstance(user["content"], list)
        self.assertEqual(user["content"][0], {"type": "text", "text": "look at this"})
        self.assertEqual(user["content"][1]["type"], "image_url")
        self.assertEqual(user["content"][1]["image_url"]["url"], "data:image/png;base64,aGVsbG8=")

    def test_repo_map_preloaded_first_turn_only_and_off(self) -> None:
        root = tempfile.mkdtemp(prefix="bridge-map-")
        for name in ("a.py", "b.py", "c.py"):
            with open(os.path.join(root, name), "w", encoding="utf-8") as handle:
                handle.write("def main():\n    return 1\n" * 40)
        outputs = [tool_output("echo one", 1), tool_output(submit_command("one"), 2), tool_output("echo two", 3), tool_output(submit_command("two"), 4)]
        client, _ = self.open_ok(outputs, cwd=root, options={"repoMap": "auto"})
        notices = [frame for frame in client.frames if frame["t"] == "notice"]
        self.assertTrue(any(frame["title"] == "Repository map pre-loaded" for frame in notices))
        client.send({"t": "prompt", "turnId": "tm1", "text": "first task"})
        run_until_turn_end(client)
        first_msgs = client.latest_state()["messages"]
        first_user = [m for m in first_msgs if m.get("role") == "user"][0]
        self.assertIn("## Repository map", first_user["content"])
        self.assertIn("\n---\n\nfirst task", first_user["content"])
        client.send({"t": "prompt", "turnId": "tm2", "text": "second task"})
        run_until_turn_end(client)
        second_user = [m for m in client.latest_state()["messages"] if m.get("role") == "user" and "second task" in str(m.get("content"))]
        self.assertEqual(len(second_user), 1)
        self.assertNotIn("## Repository map", second_user[0]["content"])
        self.assertEqual(sum(1 for frame in client.frames if frame["t"] == "notice" and frame["title"] == "Repository map pre-loaded"), 1)

        quiet, _ = self.open_ok([tool_output(submit_command("quiet"), 1)], cwd=root, options={"repoMap": "off"})
        self.assertFalse(any(frame["t"] == "notice" for frame in quiet.frames))
        quiet.send({"t": "prompt", "turnId": "tq", "text": "quiet task"})
        run_until_turn_end(quiet)
        user = [m for m in quiet.latest_state()["messages"] if m.get("role") == "user"][0]
        self.assertNotIn("## Repository map", user["content"])


if __name__ == "__main__":
    unittest.main()
