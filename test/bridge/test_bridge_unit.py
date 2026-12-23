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

    def test_whitelist_requires_full_match_and_rejects_empty_patterns(self) -> None:
        import adapter
        import mini_bridge

        for bad in ("", "   "):
            with self.subTest(pattern=bad):
                with self.assertRaises(adapter.BridgeError) as ctx:
                    adapter._validate_option_value("whitelist", [bad])
                self.assertEqual(ctx.exception.code, "INVALID_WHITELIST")
                self.assertIn("must not be empty", ctx.exception.message)
        bridge = mini_bridge.Bridge()
        bridge.adapter = SimpleNamespace(mode="confirm", options={"whitelist": [""]})
        self.assertTrue(bridge.should_confirm("echo anything"))
        bridge.adapter = SimpleNamespace(mode="confirm", options={"whitelist": ["^echo "]})
        self.assertTrue(bridge.should_confirm("echo ok; touch pwned"))
        bridge.adapter = SimpleNamespace(mode="confirm", options={"whitelist": ["echo allowed"]})
        self.assertFalse(bridge.should_confirm("echo allowed"))
        self.assertTrue(bridge.should_confirm("echo allowed; touch pwned"))

    def test_credential_name_detector_and_longest_first_redaction(self) -> None:
        import mini_bridge

        env = {
            "GITHUB_PAT": "ghp-sentinel-pat-value",
            "DB_PASS": "db-pass-sentinel",
            "DB_PASSWD": "db-passwd-sentinel",
            "SSH_PASSPHRASE": "passphrase-sentinel",
            "AWS_SECRET_ACCESS_KEY": "aws-secret-sentinel",
            "AWS_ACCESS_KEY_ID": "access-key-id-sentinel",
            "SSH_PRIVATE_KEY": "private-key-sentinel",
            "GOOGLE_APPLICATION_CREDENTIALS": "/path/to/cred-sentinel.json",
            "OPENAI_API_KEY": "api-key-sentinel",
            "MY_KEY": "my-key-sentinel",
            "GITHUB_TOKEN": "ghp-token-sentinel",
            "DB_PWD": "db-pwd-sentinel",
            "PATH": "/usr/bin:/bin",
            "PWD": "/work/directory",
            "HOME": "/Users/example",
            "MONKEY": "banana",
            "MAX_TOKENS": "1024",
        }
        secrets = mini_bridge.collect_secrets(env)
        for key in (
            "GITHUB_PAT",
            "DB_PASS",
            "DB_PASSWD",
            "SSH_PASSPHRASE",
            "AWS_SECRET_ACCESS_KEY",
            "AWS_ACCESS_KEY_ID",
            "SSH_PRIVATE_KEY",
            "GOOGLE_APPLICATION_CREDENTIALS",
            "OPENAI_API_KEY",
            "MY_KEY",
            "GITHUB_TOKEN",
            "DB_PWD",
        ):
            self.assertIn(env[key], secrets, key)
        for key in ("PATH", "PWD", "HOME", "MONKEY", "MAX_TOKENS"):
            self.assertNotIn(env[key], secrets, key)
        self.assertEqual(
            mini_bridge.redact_text("abcdefgh", ["abcd", "abcdefgh"]),
            "[redacted]",
        )
        self.assertEqual(
            mini_bridge.redact_text("abcdabcdefgh", ["abcd", "abcdefgh"]),
            "[redacted][redacted]",
        )
        self.assertEqual(
            mini_bridge.redact_text("prefix sk-live-12345 suffix", ["sk-live", "sk-live-12345"]),
            "prefix [redacted] suffix",
        )

    def test_option_validation_rejects_nested_credentials_and_routing_overrides(self) -> None:
        import adapter

        bad_model_kwargs = [
            {"api_key": "x"},
            {"x-api-key": "x"},
            {"authorization": "Bearer x"},
            {"headers": {"x-api-key": "x"}},
            {"extra_headers": {"Authorization": "Bearer x"}},
            {"api_base": "http://127.0.0.1:9/v1"},
            {"base_url": "http://127.0.0.1:9/v1"},
            {"custom_llm_provider": "openai"},
            {"nested": {"aws_access_key_id": "AKIA-SENTINEL"}},
            {"nested": {"private_key": "PRIVATE-KEY-SENTINEL"}},
            {"nested": [{"password": "PASSWORD-SENTINEL"}]},
            {"outer": [{"inner": {"x-api-key": "x"}}]},
        ]
        for kwargs in bad_model_kwargs:
            with self.subTest(kwargs=kwargs):
                with self.assertRaises(adapter.BridgeError) as ctx:
                    adapter._validate_option_value("modelKwargs", kwargs)
                self.assertEqual(ctx.exception.code, "INVALID_OPTION")
        valid = {"temperature": 0.2, "max_tokens": 1024, "extra_body": {"foo": "bar"}}
        self.assertEqual(adapter._validate_option_value("modelKwargs", valid), valid)
        for bad_url in (
            "https://user:pass@example.com/v1",
            "https://gateway.example/v1?x-auth=secret",
            "https://gateway.example/v1?X-Amz-Signature=abc",
            "https://gateway.example/v1?xAuth=secret",
            "https://gateway.example/v1?xSignature=abc",
            "https://gateway.example/v1?authSignature=abc",
            "https://user@example.com/v1",
            "https://example.com/v1?api_key=abc",
            "https://example.com/v1?token=abc",
            "https://example.com/v1?auth=abc",
            "https://example.com/v1?signature=abc",
        ):
            with self.subTest(url=bad_url):
                with self.assertRaises(adapter.BridgeError) as ctx:
                    adapter._validate_option_value("apiBase", bad_url)
                self.assertEqual(ctx.exception.code, "INVALID_OPTION")
        self.assertEqual(
            adapter._validate_option_value("apiBase", "https://example.com/v1?foo=bar"),
            "https://example.com/v1?foo=bar",
        )
        with self.assertRaises(adapter.BridgeError) as ctx:
            adapter._validate_options({"MY_KEY": "x"}, for_open=True)
        self.assertEqual(ctx.exception.code, "INVALID_OPTION")

    def test_approval_requires_real_boolean_true(self) -> None:
        import mini_bridge

        for allow, expected in ((True, True), (False, False), ("false", False), ("true", False), (1, False), (None, False)):
            with self.subTest(allow=allow):
                bridge = mini_bridge.Bridge()
                bridge.pending_permission = {"id": "p1", "command": "echo hi"}
                bridge.handle({"t": "approval", "id": "p1", "allow": allow, "message": "x"})
                self.assertIsNotNone(bridge.permission_reply)
                self.assertIs(bridge.permission_reply["allow"], expected)

    def test_execute_spawn_error_returns_mini_error_shape(self) -> None:
        import adapter

        missing = os.path.join(tempfile.mkdtemp(prefix="bridge-spawn-"), "missing")
        env = adapter.ContainedEnvironment(abort=threading.Event(), cwd=missing, timeout=5)
        result = env.execute({"command": "echo never"})
        self.assertEqual(result["returncode"], -1)
        self.assertIn("An error occurred while executing the command", result["exception_info"])
        self.assertEqual(result["extra"]["exception_type"], "FileNotFoundError")
        self.assertIn("exception", result["extra"])

    def test_frame_output_cap_helper_bounds_large_output(self) -> None:
        import adapter

        long_text = "x" * (adapter.TOOL_OUTPUT_FRAME_LIMIT + 12345)
        capped = adapter.cap_frame_output(long_text)
        self.assertLessEqual(len(capped), adapter.TOOL_OUTPUT_FRAME_LIMIT)
        self.assertTrue(capped.endswith("(output truncated)"))
        self.assertTrue(capped.startswith("x" * 100))
        self.assertEqual(adapter.cap_frame_output("short"), "short")

    def test_recording_model_strips_exit_role_across_turns_and_keeps_tool_history(self) -> None:
        import adapter

        class FakeBridge:
            def __init__(self):
                self.abort = threading.Event()
                self.frames = []
                self.current_turn_id = None
                self.active_turn_id = None
                self.pending_turn_id = None
                self.adapter = None
                self.turn_ends = []

            def emit(self, frame):
                self.frames.append(frame)

            def should_confirm(self, command):
                return False

            def ask_permission(self, command, cwd):
                return {"allow": True}

            def redact_obj(self, value):
                return value

            def finish_turn(self, turn_id, state, exit_status, error, unapplied, metrics):
                self.active_turn_id = None
                self.current_turn_id = None
                self.turn_ends.append({"turnId": turn_id, "state": state, "exitStatus": exit_status})

        class NoExitInner:
            def __init__(self, inner):
                self.inner = inner
                self.seen = []

            def query(self, messages, **kwargs):
                self.seen.append(messages)
                assert all(not (isinstance(m, dict) and m.get("role") == "exit") for m in messages), "exit role leaked to query"
                return self.inner.query(messages, **kwargs)

            def query_text(self, messages):
                self.seen.append(messages)
                assert all(not (isinstance(m, dict) and m.get("role") == "exit") for m in messages), "exit role leaked to query_text"
                return self.inner.query_text(messages)

            def __getattr__(self, name):
                return getattr(self.inner, name)

        bridge = FakeBridge()
        adapter_state = adapter.Adapter(bridge)
        bridge.adapter = adapter_state
        cwd = tempfile.mkdtemp(prefix="bridge-model-exit-")
        outputs = [
            tool_output("echo one", 1),
            tool_output(submit_command("first done"), 2),
            tool_output("echo two", 3),
            tool_output(submit_command("second done"), 4),
        ]
        adapter_state.open(open_frame(cwd, outputs, options={"contextClass": "full", "repoMap": "off"}))
        inner = NoExitInner(adapter_state.agent.model.inner)
        adapter_state.agent.model.inner = inner
        adapter_state.agent.run_turn("first task", "t1")
        self.assertEqual(adapter_state.agent.messages[-1]["role"], "exit")
        adapter_state.agent.run_turn("second task", "t2")
        self.assertEqual(adapter_state.agent.messages[-1]["role"], "exit")
        exit_messages = [m for m in adapter_state.agent.messages if m.get("role") == "exit"]
        self.assertGreaterEqual(len(exit_messages), 2)
        self.assertEqual(len(bridge.turn_ends), 2)
        self.assertEqual([item["state"] for item in bridge.turn_ends], ["completed", "completed"])
        self.assertGreaterEqual(len(inner.seen), 4)
        tool_messages = [m for m in adapter_state.agent.messages if m.get("role") == "tool"]
        tool_ids = {m.get("tool_call_id") for m in tool_messages}
        for call_id in ("call_1", "call_2", "call_3", "call_4"):
            self.assertIn(call_id, tool_ids)
        for message in tool_messages:
            self.assertEqual((message.get("extra") or {}).get("returncode"), 0)
        second_turn_query = inner.seen[2]
        self.assertTrue(any(m.get("tool_call_id") == "call_2" for m in second_turn_query))
        self.assertFalse(any(m.get("role") == "exit" for m in second_turn_query))
        adapter_state.agent.model.query_text(
            [
                {"role": "exit", "content": "Done", "extra": {"exit_status": "Submitted"}},
                {"role": "user", "content": "summarize"},
            ]
        )
        self.assertEqual(len(inner.seen[-1]), 1)
        self.assertEqual(inner.seen[-1][0]["content"], "summarize")


if __name__ == "__main__":
    unittest.main()
