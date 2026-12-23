"""Contract checks against the installed mini-swe-agent 3.1.0."""

from __future__ import annotations

import inspect
import os
import re
import unittest

os.environ.setdefault("MSWEA_SILENT_STARTUP", "1")

import minisweagent
from minisweagent.agents.default import AgentConfig, DefaultAgent
from minisweagent.context import get_context_manager
from minisweagent.context._utils import estimate_context_tokens
from minisweagent.context.compact import CompactContext
from minisweagent.context.full import FullContext
from minisweagent.context.truncate import TruncateContext
from minisweagent.environments.local import LocalEnvironment, LocalEnvironmentConfig
from minisweagent.exceptions import FormatError, LimitsExceeded, Submitted, TimeExceeded, UserInterruption
from minisweagent.models.litellm_model import LitellmModel
from minisweagent.models.litellm_textbased_model import LitellmTextbasedModel
from minisweagent.models.test_models import DeterministicToolcallModel
from minisweagent.models.utils.content_string import get_content_string

ROOT = os.path.abspath(os.path.join(os.path.dirname(__file__), "..", ".."))
ADAPTER = os.path.join(ROOT, "server", "bridge", "adapter.py")


class MiniContractTests(unittest.TestCase):
    def test_version_is_pinned_release(self) -> None:
        self.assertEqual(minisweagent.__version__, "3.1.0")

    def test_agent_config_fields_exist(self) -> None:
        fields = set(AgentConfig.model_fields)
        for expected in (
            "system_template",
            "instance_template",
            "step_limit",
            "cost_limit",
            "wall_time_limit_seconds",
            "max_consecutive_format_errors",
            "context",
        ):
            self.assertIn(expected, fields)
        for method in ("query", "step", "execute_actions", "serialize", "save", "run"):
            self.assertTrue(callable(getattr(DefaultAgent, method, None)), method)
        sig = inspect.signature(DefaultAgent.__init__)
        self.assertIn("model", sig.parameters)
        self.assertIn("env", sig.parameters)
        self.assertIn("config_class", sig.parameters)

    def test_exceptions_and_environment_symbols(self) -> None:
        for cls in (Submitted, LimitsExceeded, TimeExceeded, FormatError, UserInterruption):
            self.assertTrue(issubclass(cls, Exception), cls.__name__)
        for field in ("cwd", "env", "timeout"):
            self.assertIn(field, LocalEnvironmentConfig.model_fields)
        self.assertTrue(callable(LocalEnvironment.execute))
        self.assertTrue(callable(LocalEnvironment._check_finished))

    def test_context_and_model_symbols(self) -> None:
        compact = get_context_manager({"context_class": "compact", "threshold": 0.8})
        truncate = get_context_manager({"context_class": "truncate", "threshold": 0.8, "keep_ratio": 0.5})
        full = get_context_manager({"context_class": "full"})
        self.assertIsInstance(compact, CompactContext)
        self.assertIsInstance(truncate, TruncateContext)
        self.assertIsInstance(full, FullContext)
        self.assertIsNone(estimate_context_tokens([]))
        self.assertEqual(get_content_string({"role": "assistant", "content": "hello"}), "hello")
        for cls in (LitellmModel, LitellmTextbasedModel, DeterministicToolcallModel):
            for method in ("query", "query_text", "format_message", "format_observation_messages", "get_template_vars", "serialize"):
                self.assertTrue(callable(getattr(cls, method, None)), f"{cls.__name__}.{method}")

    def test_adapter_does_not_monkey_patch_loop_methods(self) -> None:
        with open(ADAPTER, encoding="utf-8") as handle:
            source = handle.read()
        for pattern in (
            r"\bagent\.query\s*=",
            r"\bagent\.execute_actions\s*=",
            r"\bagent\.step\s*=",
            r"\bagent\.run\s*=",
            r"\bagent\.add_messages\s*=",
        ):
            self.assertIsNone(re.search(pattern, source), f"instance method assignment found: {pattern}")
        self.assertIn("class PaseoAgent(DefaultAgent)", source)
        self.assertIn("class ContainedEnvironment(LocalEnvironment)", source)
        self.assertIn("class RecordingModel", source)
        self.assertIn("class ObservedContext", source)
        # No private attribute writes on mini objects.
        self.assertIsNone(re.search(r"\b(agent|model|env|inner)\._[A-Za-z][A-Za-z0-9_]*\s*=", source))

    def test_litellm_subclass_fails_fast_on_bad_request(self) -> None:
        import adapter
        import litellm

        self.assertIn(litellm.exceptions.BadRequestError, adapter.PaseoLitellmModel.abort_exceptions)
        self.assertIn(litellm.exceptions.BadRequestError, adapter.PaseoLitellmTextbasedModel.abort_exceptions)
        self.assertTrue(adapter.PaseoLitellmModel is not LitellmModel)

    def test_context_window_explicit_and_missing(self) -> None:
        import adapter

        model = adapter.PaseoLitellmModel(
            model_name="openai/gateway-only-model-xyz",
            model_kwargs={"api_base": "http://127.0.0.1:9/v1"},
            cost_tracking="ignore_errors",
            context_window=4096,
        )
        self.assertEqual(model.context_window, 4096)
        self.assertIsNone(adapter._metadata_window("openai/gateway-only-model-xyz"))
        deterministic = DeterministicToolcallModel(outputs=[], context_window=1234)
        self.assertEqual(deterministic.context_window, 1234)


if __name__ == "__main__":
    unittest.main()
