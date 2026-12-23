"""Protocol v2 bridge unit and safety checks."""

from __future__ import annotations

import json
import os
import subprocess
import sys
import tempfile
import threading
import unittest
from types import SimpleNamespace

HERE = os.path.dirname(os.path.abspath(__file__))
ROOT = os.path.abspath(os.path.join(HERE, "..", ".."))
sys.path.insert(0, HERE)
sys.path.insert(0, os.path.join(ROOT, "server", "bridge"))
os.environ.setdefault("MSWEA_SILENT_STARTUP", "1")

from harness import BRIDGE, BridgeClient, default_python, open_frame, submit_command, tool_output  # noqa: E402


class BridgeUnitTests(unittest.TestCase):
    def test_selftest_reports_version_and_hides_secrets(self) -> None:
        env = {**os.environ, "MSWEA_SILENT_STARTUP": "1", "OPENAI_API_KEY": "selftest-sentinel-xyz"}
        output = subprocess.run([default_python(), BRIDGE, "--selftest"], capture_output=True, text=True, env=env, timeout=30)
        self.assertEqual(output.returncode, 0, output.stderr)
        self.assertNotIn("selftest-sentinel-xyz", output.stdout + output.stderr)
        lines = [line for line in output.stdout.splitlines() if line.strip()]
        self.assertEqual(len(lines), 1)
        payload = json.loads(lines[0])
        self.assertTrue(payload["ok"])
        self.assertEqual(payload["protocol"], 2)
        self.assertEqual(payload["version"], "3.1.0")
        self.assertEqual(payload["modelClass"], "litellm")
        self.assertEqual(payload["python"], sys.executable if False else payload["executable"])

    def test_unknown_and_malformed_frames_do_not_kill_bridge(self) -> None:
        cwd = tempfile.mkdtemp(prefix="bridge-unknown-")
        client = BridgeClient()
        try:
            hello = client.wait_for("hello")
            self.assertEqual(hello["protocol"], 2)
            client.send({"t": "mystery-frame", "x": 1})
            client.send_raw("{not json")
            client.send_raw(json.dumps(["not", "an", "object"]))
            client.send(open_frame(cwd, [tool_output(submit_command("ok"), 1)]))
            client.wait_for("opened")
            client.wait_for("ready")
            client.send({"t": "prompt", "turnId": "t1", "text": "go"})
            turn = client.wait_for("turn_end")
            self.assertEqual(turn["state"], "completed")
        finally:
            client.close()

    def test_invalid_whitelist_is_refused_at_open(self) -> None:
        cwd = tempfile.mkdtemp(prefix="bridge-whitelist-")
        client = BridgeClient()
        try:
            client.wait_for("hello")
            client.send(open_frame(cwd, [], mode="confirm", options={"whitelist": ["("]}))
            error = client.wait_for("error")
            self.assertEqual(error["code"], "INVALID_WHITELIST")
            self.assertIn("(", error["message"])
        finally:
            client.close()

    def test_gateway_model_missing_context_window_is_a_clear_error(self) -> None:
        cwd = tempfile.mkdtemp(prefix="bridge-window-")
        client = BridgeClient()
        try:
            client.wait_for("hello")
            client.send(
                open_frame(
                    cwd,
                    [],
                    model="openai/definitely-not-a-real-gateway-model-xyz",
                    catalog=["openai/definitely-not-a-real-gateway-model-xyz"],
                    options={
                        "modelClass": "litellm",
                        "apiBase": "http://127.0.0.1:9/v1",
                        "contextClass": "compact",
                        "outputs": [],
                    },
                )
            )
            error = client.wait_for("error")
            self.assertEqual(error["code"], "CONTEXT_WINDOW_REQUIRED")
            self.assertIn("contextWindow", error["message"])
        finally:
            client.close()

    def test_gateway_model_with_configured_window_opens_without_http(self) -> None:
        cwd = tempfile.mkdtemp(prefix="bridge-window-ok-")
        client = BridgeClient()
        try:
            client.wait_for("hello")
            client.send(
                open_frame(
                    cwd,
                    [],
                    model="openai/definitely-not-a-real-gateway-model-xyz",
                    catalog=["openai/definitely-not-a-real-gateway-model-xyz"],
                    options={
                        "modelClass": "litellm",
                        "apiBase": "http://127.0.0.1:9/v1",
                        "contextWindow": 4096,
                        "contextClass": "compact",
                        "outputs": [],
                    },
                )
            )
            opened = client.wait_for("opened")
            self.assertEqual(opened["contextWindow"], 4096)
            self.assertEqual(opened["model"], "openai/definitely-not-a-real-gateway-model-xyz")
            client.wait_for("ready")
        finally:
            client.close()

    def test_gateway_guard_refuses_unprefixed_and_unknown_models(self) -> None:
        cwd = tempfile.mkdtemp(prefix="bridge-guard-")
        for model, catalog, expected in (
            ("anthropic/claude-sonnet-4-5", ["anthropic/claude-sonnet-4-5"], "MODEL_NOT_ALLOWED"),
            ("gpt-4o", ["gpt-4o"], "MODEL_NOT_ALLOWED"),
            ("openai/not-in-catalog", ["openai/allowed"], "UNKNOWN_MODEL"),
        ):
            with self.subTest(model=model):
                client = BridgeClient()
                try:
                    client.wait_for("hello")
                    client.send(
                        open_frame(
                            cwd,
                            [],
                            model=model,
                            catalog=catalog,
                            options={"apiBase": "http://127.0.0.1:9/v1", "contextWindow": 1000},
                        )
                    )
                    error = client.wait_for("error")
                    self.assertEqual(error["code"], expected)
                finally:
                    client.close()

    def test_env_secret_is_redacted_from_frames(self) -> None:
        cwd = tempfile.mkdtemp(prefix="bridge-secret-")
        sentinel = "SENTINEL-SECRET-VALUE-12345"
        client = BridgeClient()
        try:
            client.wait_for("hello")
            outputs = [
                tool_output("printf '%s\\n' \"$OPENAI_API_KEY\"", 1),
                tool_output(submit_command("done"), 2),
            ]
            client.send(open_frame(cwd, outputs, env={"OPENAI_API_KEY": sentinel, "PATH": os.environ.get("PATH", "")}))
            client.wait_for("ready")
            client.send({"t": "prompt", "turnId": "t-secret", "text": "print env"})
            client.wait_for("turn_end")
            serialized = json.dumps(client.frames, ensure_ascii=False)
            self.assertNotIn(sentinel, serialized)
            tool_ends = [frame for frame in client.frames if frame.get("t") == "tool_end"]
            self.assertTrue(any("[redacted]" in frame.get("output", "") for frame in tool_ends))
        finally:
            client.close()

    def test_format_error_driver_reaches_repeated_format_error(self) -> None:
        import adapter
        from minisweagent.exceptions import FormatError

        class FakeModel:
            def __init__(self):
                self.config = SimpleNamespace(model_kwargs={})
            def format_message(self, **kwargs):
                return {"role": kwargs.get("role", "user"), "content": kwargs.get("content", ""), "extra": kwargs.get("extra") or {}}
            def format_observation_messages(self, message, outputs, template_vars=None):
                return []
            def get_template_vars(self, **kwargs):
                return {}
            def serialize(self):
                return {}
            def query(self, messages, **kwargs):
                raise FormatError({"role": "user", "content": "format error: no bash call", "extra": {"interrupt_type": "FormatError", "cost": 1.0, "response": {}}})
            def query_text(self, messages):
                return {"role": "assistant", "content": "", "extra": {}}

        class FakeEnv:
            def __init__(self):
                self.config = SimpleNamespace(cwd=tempfile.mkdtemp(prefix="fake-env-"), timeout=30)
            def execute(self, action):
                return {"output": "", "returncode": 0, "exception_info": ""}
            def get_template_vars(self, **kwargs):
                return {"cwd": self.config.cwd, "timeout": self.config.timeout}
            def serialize(self):
                return {}
        frames = []
        finished = {}
        adapter_state = SimpleNamespace(
            begin_turn=lambda turn_id: None,
            repo_map_text="",
            cwd="/tmp",
            finish_turn_snapshot=lambda turn_id, state, error: finished.update({"turn_id": turn_id, "state": state, "error": error}),
        )
        bridge = SimpleNamespace(
            abort=threading.Event(),
            current_turn_id="tf",
            adapter=adapter_state,
            emit=frames.append,
            should_confirm=lambda command: False,
            ask_permission=lambda command, cwd: {"allow": True},
        )
        config = adapter.AgentConfig(
            system_template="system",
            instance_template="{{task}}",
            max_consecutive_format_errors=3,
        )
        agent = adapter.PaseoAgent(FakeModel(), FakeEnv(), bridge=bridge, config_class=adapter.AgentConfig, **config.model_dump())
        agent.context = adapter.ObservedContext(adapter.get_context_manager({"context_class": "full"}), bridge, "full")
        agent.add_messages(agent.model.format_message(role="system", content="system"))
        agent.run_turn("task", "tf")
        self.assertEqual(finished["state"], "failed")
        self.assertEqual(finished["error"]["code"], "REPEATED_FORMAT_ERROR")
        self.assertEqual(sum(1 for frame in frames if frame.get("t") == "error"), 3)
        self.assertEqual(agent.messages[-1]["role"], "exit")
        self.assertEqual(agent.messages[-1]["extra"]["exit_status"], "RepeatedFormatError")


if __name__ == "__main__":
    unittest.main()
