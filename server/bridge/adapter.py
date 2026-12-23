"""mini-swe-agent 3.1 adapter: public-seam agent, model, environment and context wrappers."""

from __future__ import annotations

import copy
import json
import math
import os
import re
import signal
import subprocess
import sys
import tempfile
import threading
import time
import traceback
import uuid
from collections import deque
from typing import Any
from urllib.parse import parse_qsl, urlparse

# Must be set before importing mini-swe-agent, which otherwise prints a startup banner
# to stdout and would corrupt the NDJSON frame channel.
os.environ.setdefault("MSWEA_SILENT_STARTUP", "1")

from minisweagent import __version__ as MINI_VERSION  # noqa: E402
from minisweagent.agents.default import AgentConfig, DefaultAgent  # noqa: E402
from minisweagent.context import get_context_manager  # noqa: E402
from minisweagent.context._utils import estimate_context_tokens  # noqa: E402
from minisweagent.environments.local import LocalEnvironment, LocalEnvironmentConfig  # noqa: E402
from minisweagent.exceptions import (  # noqa: E402
    FormatError,
    LimitsExceeded,
    Submitted,
    TimeExceeded,
    UserInterruption,
)
from minisweagent.models.test_models import DeterministicToolcallModel  # noqa: E402

import prompts  # noqa: E402
from mini_bridge import is_secret_name  # noqa: E402
from repo_map import repo_map, repo_map_enabled  # noqa: E402

try:
    import litellm

    litellm.suppress_debug_info = True
    from minisweagent.models.litellm_model import LitellmModel
    from minisweagent.models.litellm_textbased_model import LitellmTextbasedModel

    class PaseoLitellmModel(LitellmModel):
        """LitellmModel that fails fast on an HTTP 400 instead of retrying for minutes."""

        abort_exceptions = [*LitellmModel.abort_exceptions, litellm.exceptions.BadRequestError]

    class PaseoLitellmTextbasedModel(LitellmTextbasedModel):
        abort_exceptions = [*LitellmModel.abort_exceptions, litellm.exceptions.BadRequestError]

except Exception:  # pragma: no cover - reported at construction when litellm is needed
    litellm = None
    LitellmModel = None
    LitellmTextbasedModel = None
    PaseoLitellmModel = None
    PaseoLitellmTextbasedModel = None


PRESERVED_MESSAGES = 2
PROTOCOL = 2
BRIDGE_VERSION = "1.0.0"
TOOL_OUTPUT_FRAME_LIMIT = 256_000
FRAME_OUTPUT_TRUNCATION_MARKER = "\n… (output truncated)"


def cap_frame_output(text: str, limit: int = TOOL_OUTPUT_FRAME_LIMIT) -> str:
    """Bound shell output placed in emitted frames; stored observations keep full output."""
    if len(text) <= limit:
        return text
    keep = max(0, limit - len(FRAME_OUTPUT_TRUNCATION_MARKER))
    return text[:keep] + FRAME_OUTPUT_TRUNCATION_MARKER


def cap_submission_message(message: dict[str, Any]) -> dict[str, Any]:
    capped = dict(message)
    if isinstance(capped.get("content"), str):
        capped["content"] = cap_frame_output(capped["content"])
    extra = capped.get("extra")
    if isinstance(extra, dict):
        new_extra = dict(extra)
        if isinstance(new_extra.get("submission"), str):
            new_extra["submission"] = cap_frame_output(new_extra["submission"])
        capped["extra"] = new_extra
    return capped


def _frame_with_turn(t: str, turn_id: str | None, **fields: Any) -> dict[str, Any]:
    """Build a frame, omitting turnId entirely when there is no current turn (never null)."""
    frame: dict[str, Any] = {"t": t}
    if turn_id is not None:
        frame["turnId"] = turn_id
    frame.update(fields)
    return frame


def _public_messages(messages: list[dict]) -> list[dict]:
    """Drop mini's internal terminal role=exit messages before calling the inner model."""
    return [message for message in messages if not (isinstance(message, dict) and message.get("role") == "exit")]


class BridgeError(Exception):
    def __init__(self, code: str, message: str, diagnostic: str | None = None):
        super().__init__(message)
        self.code = code
        self.message = message
        self.diagnostic = diagnostic


class _Aborted(Exception):
    def __init__(self, output: str = ""):
        self.output = output
        super().__init__("interrupted")


def _first_text(messages: tuple[dict, ...] | list[dict]) -> str:
    if not messages:
        return ""
    content = messages[0].get("content")
    if isinstance(content, str):
        return content
    if isinstance(content, list):
        return " ".join(str(p.get("text", "")) for p in content if isinstance(p, dict) and p.get("text"))
    return str(content or "")


def _content_text(content: Any) -> str:
    if isinstance(content, str):
        return content
    if isinstance(content, list):
        parts: list[str] = []
        for part in content:
            if isinstance(part, dict) and isinstance(part.get("text"), str):
                parts.append(part["text"])
        return "\n".join(parts)
    return ""


def assistant_text(message: dict[str, Any]) -> str:
    text = _content_text(message.get("content"))
    if not text and isinstance(message.get("output"), list):
        parts: list[str] = []
        for item in message["output"]:
            if isinstance(item, dict) and item.get("type") == "message":
                parts.append(_content_text(item.get("content")))
        text = "\n".join(p for p in parts if p)
    return text


def assistant_reasoning(message: dict[str, Any]) -> str:
    raw = message.get("reasoning_content")
    if raw is None:
        raw = message.get("reasoning")
    if isinstance(raw, str):
        return raw
    if isinstance(raw, list):
        return "\n".join(
            str(p.get("text", "")) for p in raw if isinstance(p, dict) and isinstance(p.get("text"), str)
        )
    if isinstance(message.get("output"), list):
        parts: list[str] = []
        for item in message["output"]:
            if isinstance(item, dict) and item.get("type") == "reasoning":
                if isinstance(item.get("summary"), list):
                    for entry in item["summary"]:
                        if isinstance(entry, dict) and isinstance(entry.get("text"), str):
                            parts.append(entry["text"])
                elif isinstance(item.get("text"), str):
                    parts.append(item["text"])
        return "\n".join(parts)
    return ""


def _num(value: Any) -> float | None:
    return float(value) if isinstance(value, (int, float)) and not isinstance(value, bool) and math.isfinite(value) else None


def extract_usage(message: dict[str, Any], context_window: int | None = None) -> dict[str, Any]:
    extra = message.get("extra") if isinstance(message.get("extra"), dict) else {}
    response = extra.get("response") if isinstance(extra, dict) else None
    usage: dict[str, Any] | None = None
    if isinstance(response, dict) and isinstance(response.get("usage"), dict):
        usage = response["usage"]
    elif isinstance(message.get("usage"), dict):
        usage = message["usage"]
    elif isinstance(extra.get("usage"), dict):
        usage = extra["usage"]
    result: dict[str, Any] = {}
    if isinstance(usage, dict):
        input_tokens = usage.get("prompt_tokens") if "prompt_tokens" in usage else usage.get("input_tokens")
        output_tokens = usage.get("completion_tokens") if "completion_tokens" in usage else usage.get("output_tokens")
        total_tokens = usage.get("total_tokens")
        cached: Any = None
        for key in ("prompt_tokens_details", "input_tokens_details"):
            details = usage.get(key)
            if isinstance(details, dict) and isinstance(details.get("cached_tokens"), (int, float)):
                cached = details.get("cached_tokens")
                break
        if cached is None:
            for key in ("cache_read_input_tokens", "cached_tokens"):
                if isinstance(usage.get(key), (int, float)):
                    cached = usage.get(key)
                    break
        i, o, t, c = _num(input_tokens), _num(output_tokens), _num(total_tokens), _num(cached)
        if i is not None:
            result["inputTokens"] = int(i)
        if o is not None:
            result["outputTokens"] = int(o)
        if c is not None:
            result["cachedInputTokens"] = int(c)
        if context_window is not None:
            result["contextWindowMaxTokens"] = int(context_window)
        used = t if t is not None else (i + o if i is not None and o is not None else None)
        if used is not None:
            result["contextWindowUsedTokens"] = int(used)
    cost = extra.get("cost") if isinstance(extra, dict) else None
    if isinstance(cost, (int, float)) and not isinstance(cost, bool) and math.isfinite(cost):
        result["totalCostUsd"] = float(cost)
    return result


def user_content(text: str, images: list[dict[str, str]] | None = None) -> Any:
    """Build model-facing user content; image_url parts use base64 data URLs."""
    if not images:
        return text or "(image)"
    parts: list[dict[str, Any]] = [{"type": "text", "text": text or "(image)"}]
    for image in images:
        mime = str(image.get("mimeType") or "image/png")
        data = str(image.get("data") or "")
        parts.append({"type": "image_url", "image_url": {"url": f"data:{mime};base64,{data}"}})
    return parts


def _normalise_images(raw: Any) -> list[dict[str, str]]:
    out: list[dict[str, str]] = []
    if not isinstance(raw, list):
        return out
    for entry in raw:
        if isinstance(entry, dict) and isinstance(entry.get("data"), str):
            out.append({"mimeType": str(entry.get("mimeType") or "image/png"), "data": entry["data"]})
        elif isinstance(entry, str) and entry:
            out.append({"mimeType": "image/png", "data": entry})
    return out


def _descendant_pids(root_pid: int) -> list[int]:
    """Snapshot descendants of root_pid via ps so setsid children can be killed too."""
    if os.name != "posix":
        return []
    try:
        completed = subprocess.run(
            ["ps", "-axo", "pid=,ppid="],
            capture_output=True,
            text=True,
            timeout=1,
        )
    except (OSError, subprocess.SubprocessError):
        return []
    children: dict[int, list[int]] = {}
    for line in completed.stdout.splitlines():
        parts = line.split()
        if len(parts) != 2:
            continue
        try:
            pid, ppid = int(parts[0]), int(parts[1])
        except ValueError:
            continue
        children.setdefault(ppid, []).append(pid)
    descendants: list[int] = []
    pending = [root_pid]
    seen = {root_pid}
    while pending:
        current = pending.pop()
        for child in children.get(current, []):
            if child in seen:
                continue
            seen.add(child)
            descendants.append(child)
            pending.append(child)
    return descendants


def _kill_group(process: subprocess.Popen[str]) -> None:
    try:
        if os.name == "posix":
            os.killpg(process.pid, signal.SIGKILL)
        else:  # pragma: no cover
            process.kill()
    except (ProcessLookupError, PermissionError):
        pass


def _tagged_processes(token: str) -> set[int]:
    """Find processes carrying this command's unique environment token (survives reparenting)."""
    marker = f"MINI_SWE_COMMAND_TOKEN={token}".encode()
    found: set[int] = set()
    own = os.getpid()
    if sys.platform.startswith("linux"):
        try:
            for entry in os.listdir("/proc"):
                if not entry.isdigit():
                    continue
                pid = int(entry)
                if pid == own:
                    continue
                try:
                    with open(f"/proc/{pid}/environ", "rb") as handle:
                        if marker in handle.read().split(b"\0"):
                            found.add(pid)
                except OSError:
                    continue
        except OSError:
            pass
        return found
    if sys.platform == "darwin":
        try:
            import ctypes
            import ctypes.util

            libc = ctypes.CDLL(ctypes.util.find_library("c"))
            mib = (ctypes.c_int * 3)(1, 49, 0)  # CTL_KERN, KERN_PROCARGS2
            listing = subprocess.run(["ps", "-axo", "pid="], capture_output=True, text=True, timeout=1)
            for line in listing.stdout.split():
                if not line.isdigit():
                    continue
                pid = int(line)
                if pid == own:
                    continue
                mib[2] = pid
                size = ctypes.c_size_t(0)
                if libc.sysctl(mib, 3, None, ctypes.byref(size), None, 0) != 0 or size.value == 0 or size.value > 32 * 1024 * 1024:
                    continue
                buffer = ctypes.create_string_buffer(size.value)
                if libc.sysctl(mib, 3, buffer, ctypes.byref(size), None, 0) != 0:
                    continue
                if marker in buffer.raw[: size.value]:
                    found.add(pid)
        except Exception:
            pass
        return found
    return found


def _terminate_tree(process: subprocess.Popen[str], extra_pids: Any = (), token: str | None = None) -> None:
    """Kill the process group, tracked descendants and any token-tagged escapees."""
    descendants = set(_descendant_pids(process.pid)) | {int(pid) for pid in extra_pids}
    if token:
        descendants |= _tagged_processes(token)
    _kill_group(process)
    for pid in descendants:
        if pid == process.pid or pid == os.getpid():
            continue
        try:
            os.kill(pid, signal.SIGKILL)
        except (ProcessLookupError, PermissionError, OSError):
            pass
    if token:
        for pid in _tagged_processes(token) - {os.getpid()}:
            try:
                os.kill(pid, signal.SIGKILL)
            except (ProcessLookupError, PermissionError, OSError):
                pass


def _drain_after_kill(process: subprocess.Popen[str], timeout: float = 2.0) -> str:
    """Bounded post-kill communicate; never wait indefinitely on a leaked pipe holder."""
    try:
        stdout, _ = process.communicate(timeout=timeout)
        return stdout or ""
    except subprocess.TimeoutExpired as error:
        partial = error.output or ""
        if isinstance(partial, bytes):
            partial = partial.decode("utf-8", errors="replace")
        try:
            if process.stdout is not None:
                process.stdout.close()
        except OSError:
            pass
        try:
            process.kill()
        except OSError:
            pass
        try:
            process.wait(timeout=1.0)
        except (subprocess.TimeoutExpired, OSError):
            pass
        return partial


class ContainedEnvironment(LocalEnvironment):
    """LocalEnvironment with cooperative abort and immediate process-group kill."""

    def __init__(self, *, abort: threading.Event, **kwargs: Any):
        super().__init__(config_class=LocalEnvironmentConfig, **kwargs)
        self.abort = abort
        self._active_lock = threading.Lock()
        self._active_process: subprocess.Popen[str] | None = None
        self._active_tracked: set[int] = set()
        self._active_token: str | None = None

    def kill_active(self) -> None:
        with self._active_lock:
            process = self._active_process
            tracked = list(self._active_tracked)
            token = self._active_token
        if process is not None and process.poll() is None:
            _terminate_tree(process, tracked, token)

    def execute(self, action: dict, cwd: str = "", *, timeout: int | None = None) -> dict[str, Any]:
        if self.abort.is_set():
            raise _Aborted("")
        command = str(action.get("command", ""))
        cwd = cwd or self.config.cwd or os.getcwd()
        timeout_value = int(timeout or self.config.timeout)
        token = uuid.uuid4().hex
        env = os.environ | self.config.env | {"MINI_SWE_COMMAND_TOKEN": token}
        process: subprocess.Popen[str] | None = None
        aborted: str | None = None
        output: dict[str, Any]
        tracked: set[int] = set()
        stop_tracking = threading.Event()
        tracker: threading.Thread | None = None
        try:
            if os.name == "posix":
                # Keep the shell alive while background jobs are running so a
                # setsid() child still belongs to a live tree we can terminate.
                script = f"{command}\n__mswa_status=$?\nwait\nexit $__mswa_status"
                argv: Any = ["/bin/sh", "-c", script]
                shell_enabled = False
            else:  # pragma: no cover
                argv = command
                shell_enabled = True
            process = subprocess.Popen(
                argv,
                shell=shell_enabled,
                text=True,
                cwd=cwd,
                env=env,
                encoding="utf-8",
                errors="replace",
                stdout=subprocess.PIPE,
                stderr=subprocess.STDOUT,
                start_new_session=os.name == "posix",
            )
            with self._active_lock:
                self._active_process = process
                self._active_tracked = tracked
                self._active_token = token

            def track_descendants() -> None:
                while not stop_tracking.is_set():
                    tracked.update(_descendant_pids(process.pid))
                    stop_tracking.wait(0.05)

            tracker = threading.Thread(target=track_descendants, name="mini-descendants", daemon=True)
            tracker.start()
            deadline = time.monotonic() + timeout_value
            while True:
                try:
                    stdout, _ = process.communicate(timeout=0.1)
                    output = {"output": stdout or "", "returncode": process.returncode, "exception_info": ""}
                    break
                except subprocess.TimeoutExpired:
                    if self.abort.is_set():
                        _terminate_tree(process, tracked, token)
                        aborted = _drain_after_kill(process)
                        output = {
                            "output": aborted,
                            "returncode": -1,
                            "exception_info": "The command was interrupted by the user.",
                        }
                        break
                    if time.monotonic() >= deadline:
                        _terminate_tree(process, tracked, token)
                        stdout = _drain_after_kill(process)
                        error = subprocess.TimeoutExpired(command, timeout_value, output=stdout)
                        output = {
                            "output": stdout or "",
                            "returncode": -1,
                            "exception_info": f"An error occurred while executing the command: {error}",
                            "extra": {"exception_type": "TimeoutExpired", "exception": str(error)},
                        }
                        break
        except Exception as error:  # mirrors LocalEnvironment's failure shape (including Popen errors)
            if process is not None and process.poll() is None:
                try:
                    _terminate_tree(process, tracked, token)
                except Exception:
                    pass
            raw = getattr(error, "output", None) or ""
            if isinstance(raw, bytes):
                raw = raw.decode("utf-8", errors="replace")
            output = {
                "output": raw,
                "returncode": -1,
                "exception_info": f"An error occurred while executing the command: {error}",
                "extra": {"exception_type": type(error).__name__, "exception": str(error)},
            }
        finally:
            stop_tracking.set()
            if tracker is not None:
                tracker.join(timeout=0.2)
            if process is not None:
                with self._active_lock:
                    if self._active_process is process:
                        self._active_process = None
                        self._active_tracked = set()
                        self._active_token = None
        if aborted is not None:
            try:
                self._check_finished(output)
            except Submitted:
                raise
            raise _Aborted(aborted)
        try:
            self._check_finished(output)
        except Submitted:
            raise
        if self.abort.is_set():
            # kill_active() can make communicate() return normally with returncode -9;
            # an abort that raced with command completion is still a cancellation.
            raise _Aborted(str(output.get("output") or ""))
        return output

    def serialize(self) -> dict:
        data = super().serialize()
        data["info"]["config"]["environment_type"] = "minisweagent.environments.local.LocalEnvironment"
        return data


class ObservedContext:
    """Transparent wrapper around mini's context manager that emits compaction frames."""

    def __init__(self, inner: Any, bridge: Any, context_class: str):
        self.inner = inner
        self.bridge = bridge
        self.context_class = context_class
        self._force = False
        self.last_pre_tokens: int | None = None
        self.last_post_tokens: int | None = None
        self.last_summary: str | None = None

    def __getattr__(self, name: str) -> Any:
        return getattr(self.inner, name)

    def serialize(self) -> dict:
        return self.inner.serialize()

    def _call(self, agent: "PaseoAgent") -> list[dict]:
        if self.context_class == "full":
            return self.inner(agent)
        forced = self._force
        self._force = False
        old_start = int(getattr(self.inner, "start", PRESERVED_MESSAGES))
        if self.context_class == "compact":
            old_count = int(getattr(self.inner, "n_compactions", 0))
            messages = agent.messages[:PRESERVED_MESSAGES] + agent.messages[old_start:]
            tokens = estimate_context_tokens(messages)
            window = _safe_context_window(agent.model)
            threshold = float(getattr(self.inner.config, "threshold", 0.9))
            should = tokens is not None and (
                forced or (window is not None and tokens >= threshold * window)
            )
            if not should:
                return self.inner(agent)
            comp_id = f"compaction:{uuid.uuid4().hex[:12]}"
            trigger = "manual" if forced else "auto"
            self.last_pre_tokens = tokens
            self.last_post_tokens = None
            self.last_summary = None
            self.bridge.emit(
                _frame_with_turn(
                    "compaction",
                    self.bridge.current_turn_id,
                    id=comp_id,
                    phase="loading",
                    trigger=trigger,
                    preTokens=tokens,
                )
            )
            old_threshold = self.inner.config.threshold
            if forced:
                self.inner.config.threshold = 0.0
            try:
                result = self.inner(agent)
            finally:
                self.inner.config.threshold = old_threshold
            if int(getattr(self.inner, "n_compactions", 0)) > old_count:
                new_messages = agent.messages[:PRESERVED_MESSAGES] + agent.messages[int(self.inner.start) :]
                post = estimate_context_tokens(new_messages)
                self.last_post_tokens = post
                summary = ""
                if agent.messages:
                    summary = _content_text(agent.messages[-1].get("content")).strip()
                self.last_summary = summary
                extra = agent.messages[-1].get("extra", {}) if agent.messages else {}
                compaction_extra = extra.get("compaction", {}) if isinstance(extra, dict) else {}
                replaced = compaction_extra.get("replaced_messages") if isinstance(compaction_extra, dict) else None
                event: dict[str, Any] = _frame_with_turn(
                    "compaction",
                    self.bridge.current_turn_id,
                    id=comp_id,
                    phase="completed",
                    trigger=trigger,
                    preTokens=tokens,
                )
                if post is not None:
                    event["postTokens"] = post
                if isinstance(replaced, list) and len(replaced) == 2:
                    event["replaced"] = [int(replaced[0]), int(replaced[1])]
                self.bridge.emit(event)
            return result
        if self.context_class == "truncate":
            old_truncations = int(getattr(self.inner, "n_truncations", 0))
            messages = agent.messages[:PRESERVED_MESSAGES] + agent.messages[old_start:]
            tokens = estimate_context_tokens(messages)
            old_threshold = self.inner.config.threshold
            if forced:
                self.inner.config.threshold = 0.0
            try:
                result = self.inner(agent)
            finally:
                self.inner.config.threshold = old_threshold
            if int(getattr(self.inner, "n_truncations", 0)) > old_truncations:
                new_start = int(getattr(self.inner, "start", old_start))
                new_messages = agent.messages[:PRESERVED_MESSAGES] + agent.messages[new_start:]
                post = estimate_context_tokens(new_messages)
                self.last_pre_tokens = tokens
                self.last_post_tokens = post
                event: dict[str, Any] = _frame_with_turn(
                    "compaction",
                    self.bridge.current_turn_id,
                    id=f"compaction:{uuid.uuid4().hex[:12]}",
                    phase="completed",
                    trigger="manual" if forced else "auto",
                    replaced=[old_start, new_start],
                )
                if tokens is not None:
                    event["preTokens"] = tokens
                if post is not None:
                    event["postTokens"] = post
                self.bridge.emit(event)
            return result
        return self.inner(agent)

    def __call__(self, agent: "PaseoAgent") -> list[dict]:
        return self._call(agent)


class RecordingModel:
    """Proxy around a constructed mini model; observes responses without mutating them."""

    def __init__(self, inner: Any, adapter: "Adapter"):
        self.inner = inner
        self.adapter = adapter

    @property
    def config(self) -> Any:
        return self.inner.config

    @property
    def context_window(self) -> int:
        return self.inner.context_window

    def query(self, messages: list[dict], **kwargs: Any) -> dict:
        # mini appends terminal role=exit messages to agent.messages; they stay stored for
        # replay/submission but must never be sent to the model API.
        message = self.inner.query(_public_messages(messages), **kwargs)
        self.adapter.on_model_response(message)
        return message

    def query_text(self, messages: list[dict]) -> dict:
        response = self.inner.query_text(_public_messages(messages))
        self.adapter.on_usage_only(response)
        return response

    def format_message(self, **kwargs: Any) -> dict:
        return self.inner.format_message(**kwargs)

    def format_observation_messages(self, message: dict, outputs: list[dict], template_vars: dict | None = None) -> list[dict]:
        return self.inner.format_observation_messages(message, outputs, template_vars)

    def get_template_vars(self, **kwargs: Any) -> dict[str, Any]:
        return self.inner.get_template_vars(**kwargs)

    def serialize(self) -> dict:
        return self.inner.serialize()

    def __getattr__(self, name: str) -> Any:
        return getattr(self.inner, name)


def _safe_context_window(model: Any) -> int | None:
    try:
        value = model.context_window
        if isinstance(value, (int, float)) and not isinstance(value, bool) and value > 0:
            return int(value)
    except Exception:
        pass
    return None


class PaseoAgent(DefaultAgent):
    """Multi-turn agent that drives mini's own step/query/execute_actions seams."""

    def __init__(self, model: RecordingModel, env: ContainedEnvironment, *, bridge: Any, config_class: type = AgentConfig, **kwargs: Any):
        super().__init__(model, env, config_class=config_class, **kwargs)
        self.bridge = bridge
        self.steer_queue: deque[dict[str, Any]] = deque()
        self.steer_lock = threading.Lock()
        self._call_counter = 0

    def queue_steer(self, text: str, images: list[dict[str, str]] | None = None) -> None:
        with self.steer_lock:
            self.steer_queue.append({"text": text, "images": images or []})

    def take_steers(self) -> list[dict[str, Any]]:
        with self.steer_lock:
            items = list(self.steer_queue)
            self.steer_queue.clear()
            return items

    def _next_call_id(self) -> str:
        self._call_counter += 1
        return f"call-{self._call_counter}"

    def execute_actions(self, message: dict) -> list[dict]:
        extra = message.get("extra") if isinstance(message.get("extra"), dict) else {}
        actions = extra.get("actions", []) if isinstance(extra.get("actions", []), list) else []
        outputs: list[dict] = []
        not_executed_kind = "skipped"
        try:
            for action in actions:
                command = str(action.get("command", ""))
                if self.bridge.abort.is_set():
                    not_executed_kind = "canceled"
                    raise _Aborted("")
                if self.bridge.should_confirm(command):
                    decision = self.bridge.ask_permission(command, self.env.config.cwd or os.getcwd())
                    if not decision.get("allow"):
                        if self.bridge.abort.is_set():
                            not_executed_kind = "canceled"
                            raise _Aborted("")
                        note = str(decision.get("message") or "").strip()
                        detail = f" with the following message: {note}" if note else ""
                        not_executed_kind = "denied"
                        raise UserInterruption(
                            {
                                "role": "user",
                                "content": (
                                    "Commands not executed. The user rejected your commands"
                                    f"{detail}. Propose a different approach."
                                ),
                                "extra": {"interrupt_type": "UserRejection"},
                            }
                        )
                call_id = str(action.get("tool_call_id") or self._next_call_id())
                cwd = self.env.config.cwd or os.getcwd()
                self.bridge.emit(
                    _frame_with_turn(
                        "tool_start",
                        self.bridge.current_turn_id,
                        callId=call_id,
                        command=command,
                        cwd=cwd,
                    )
                )
                try:
                    output = self.env.execute(action)
                except Submitted as submitted:
                    submitted_output = cap_frame_output(_first_text(submitted.messages))
                    outputs.append({"output": submitted_output, "returncode": 0, "exception_info": ""})
                    self.bridge.emit(
                        _frame_with_turn(
                            "tool_end",
                            self.bridge.current_turn_id,
                            callId=call_id,
                            status="completed",
                            output=submitted_output,
                            exitCode=0,
                        )
                    )
                    raise
                except _Aborted as aborted:
                    not_executed_kind = "canceled"
                    self.bridge.emit(
                        _frame_with_turn(
                            "tool_end",
                            self.bridge.current_turn_id,
                            callId=call_id,
                            status="canceled",
                            output=cap_frame_output(aborted.output or ""),
                            exitCode=None,
                        )
                    )
                    raise
                except Exception as error:
                    not_executed_kind = "canceled"
                    self.bridge.emit(
                        _frame_with_turn(
                            "tool_end",
                            self.bridge.current_turn_id,
                            callId=call_id,
                            status="failed",
                            output="",
                            exitCode=None,
                            error=f"{type(error).__name__}: {error}",
                        )
                    )
                    raise
                output = {**output, "output": cap_frame_output(str(output.get("output") or ""))}
                outputs.append(output)
                code = output.get("returncode")
                exit_code = code if isinstance(code, int) and not isinstance(code, bool) else None
                status = "completed" if code == 0 else "failed"
                event: dict[str, Any] = _frame_with_turn(
                    "tool_end",
                    self.bridge.current_turn_id,
                    callId=call_id,
                    status=status,
                    output=str(output.get("output") or ""),
                    exitCode=exit_code,
                )
                if output.get("exception_info"):
                    event["error"] = str(output.get("exception_info"))
                self.bridge.emit(event)
        finally:
            # Every tool_call must receive a tool response before the next model call;
            # unexecuted actions get a neutral observation tagged with why they did not run.
            while len(outputs) < len(actions):
                if not_executed_kind == "denied":
                    info = "The user denied this command."
                    marker = {"denied": True}
                elif not_executed_kind == "canceled":
                    info = "The command was canceled."
                    marker = {"canceled": True}
                else:
                    info = "Action was not executed."
                    marker = {"skipped": True}
                outputs.append({"output": "", "returncode": -1, "exception_info": info, "extra": marker})
            observations = self.model.format_observation_messages(message, outputs, self.get_template_vars())
            self.add_messages(*observations)
        return observations

    def run_turn(self, task: str, turn_id: str, images: list[dict[str, str]] | None = None) -> None:
        adapter: Adapter = self.bridge.adapter
        adapter.begin_turn(turn_id)
        self.n_consecutive_format_errors = 0
        first_user = not any(m.get("role") == "user" for m in self.messages if isinstance(m, dict))
        task_for_model = task
        if first_user and adapter.repo_map_text:
            task_for_model = prompts.first_task_text(adapter.repo_map_text, adapter.cwd, task)
        rendered = (
            self._render_template(self.config.instance_template, task=task_for_model)
            if first_user
            else task_for_model
        )
        self.add_messages(
            self.model.format_message(
                role="user",
                content=user_content(rendered, images),
                extra={"turn_id": turn_id},
            )
        )
        state = "completed"
        error: dict[str, Any] | None = None
        stop = False
        while True:
            if self.bridge.abort.is_set():
                state = "canceled"
                break
            for steer in self.take_steers():
                self.add_messages(
                    self.model.format_message(
                        role="user",
                        content=user_content(str(steer.get("text") or ""), steer.get("images") or []),
                        extra={"steer": True},
                    )
                )
            if self.bridge.abort.is_set():
                state = "canceled"
                break
            try:
                self.step()
                self.n_consecutive_format_errors = 0
            except FormatError as format_error:
                cost = format_error.messages[0].get("extra", {}).get("cost", 0.0) if format_error.messages else 0.0
                if isinstance(cost, (int, float)) and not isinstance(cost, bool):
                    self.cost += float(cost)
                self.n_consecutive_format_errors += 1
                self.add_messages(*format_error.messages)
                self.bridge.emit(
                    {
                        "t": "error",
                        "turnId": turn_id,
                        "code": "FORMAT_ERROR",
                        "message": _first_text(format_error.messages) or "The model did not produce a valid bash action.",
                    }
                )
                if 0 < self.config.max_consecutive_format_errors <= self.n_consecutive_format_errors:
                    self.add_messages(
                        {
                            "role": "exit",
                            "content": "RepeatedFormatError",
                            "extra": {"exit_status": "RepeatedFormatError", "submission": ""},
                        }
                    )
                    state = "failed"
                    error = {
                        "message": "Repeated format errors: the model did not emit a valid bash tool call.",
                        "code": "REPEATED_FORMAT_ERROR",
                    }
                    stop = True
            except Submitted as submitted:
                self.add_messages(*(cap_submission_message(message) for message in submitted.messages))
                state = "completed"
                stop = True
            except TimeExceeded as limit:
                self.add_messages(*limit.messages)
                state = "failed"
                error = {"message": _first_text(limit.messages) or "Wall-time limit exceeded", "code": "LIMITS"}
                stop = True
            except LimitsExceeded as limit:
                self.add_messages(*limit.messages)
                state = "failed"
                error = {"message": _first_text(limit.messages) or "Limits exceeded", "code": "LIMITS"}
                stop = True
            except _Aborted:
                state = "canceled"
                stop = True
            except UserInterruption as interrupted:
                self.add_messages(*interrupted.messages)
                if self.bridge.abort.is_set():
                    state = "canceled"
                    stop = True
                else:
                    self.bridge.emit(
                        {
                            "t": "notice",
                            "turnId": turn_id,
                            "severity": "info",
                            "title": "Command declined",
                            "description": _first_text(interrupted.messages),
                        }
                    )
            except Exception as unexpected:  # noqa: BLE001 - report and keep the bridge usable
                state = "failed"
                error = {
                    "message": f"{type(unexpected).__name__}: {unexpected}",
                    "code": "BRIDGE_EXCEPTION",
                    "diagnostic": traceback.format_exc()[-4000:],
                }
                stop = True
            if stop or (self.messages and self.messages[-1].get("role") == "exit"):
                break
        adapter.finish_turn_snapshot(turn_id, state, error)

    def format_observation_messages(self, message: dict, outputs: list[dict], template_vars: dict | None = None) -> list[dict]:
        return self.model.format_observation_messages(message, outputs, template_vars)


DEFAULTS: dict[str, Any] = {
    "python": "python3",
    "apiBase": None,
    "modelKwargs": {},
    "modelClass": "litellm",
    "costTracking": "ignore_errors",
    "whitelist": [],
    "repoMap": "auto",
    "contextClass": "compact",
    "contextWindow": None,
    "compactThreshold": 0.9,
    "keepRatio": 0.5,
    "costLimit": 3.0,
    "stepLimit": 0,
    "wallTimeLimit": 0,
    "commandTimeout": 120,
    "trajectoryPath": None,
}

OPEN_ONLY = {
    "python", "apiBase", "modelKwargs", "modelClass", "costTracking", "repoMap",
    "contextClass", "contextWindow", "compactThreshold", "keepRatio",
}
LIVE_OPTIONS = {
    "whitelist", "costLimit", "stepLimit", "wallTimeLimit", "commandTimeout", "trajectoryPath",
}
INTERNAL_OPTIONS = {"outputs", "litellmModelRegistry"}
ALL_OPTIONS = set(DEFAULTS) | INTERNAL_OPTIONS
# Mirror of isRoutingOverrideKey in server/internal/options.ts.
ROUTING_OVERRIDE_KEYS = frozenset({"apibase", "baseurl", "apiurl", "customllmprovider", "extraheaders", "headers"})


def is_routing_override_key(key: str) -> bool:
    return re.sub(r"[^a-z0-9]", "", str(key).lower()) in ROUTING_OVERRIDE_KEYS


def _check_no_secret_keys(value: Any, path: str) -> None:
    """Recursively reject credential-shaped and routing/header override keys (mirrors host)."""
    if isinstance(value, list):
        for index, entry in enumerate(value):
            _check_no_secret_keys(entry, f"{path}[{index}]")
        return
    if not isinstance(value, dict):
        return
    for key, entry in value.items():
        if is_secret_name(str(key)) or is_routing_override_key(str(key)):
            raise BridgeError(
                "INVALID_OPTION",
                f"Invalid option {path}.{key}: credentials and routing/header overrides are not accepted in options",
            )
        _check_no_secret_keys(entry, f"{path}.{key}")


def _option_error(name: str, message: str) -> BridgeError:
    return BridgeError("INVALID_OPTION", f"Invalid option {name}: {message}")


def _normalized_query_name(name: str) -> str:
    normalized = re.sub(r"([a-z0-9])([A-Z])", r"\1_\2", name)
    normalized = re.sub(r"([A-Z]+)([A-Z][a-z])", r"\1_\2", normalized)
    return re.sub(r"[^a-z0-9]+", "_", normalized.lower())


def _validate_option_value(name: str, value: Any) -> Any:
    if name == "python":
        if not isinstance(value, str):
            raise _option_error(name, "must be a string")
        return value
    if name == "apiBase":
        if value is None or value == "":
            return None
        if not isinstance(value, str):
            raise _option_error(name, "must be an http(s) URL string")
        parsed = urlparse(value)
        if parsed.scheme not in ("http", "https") or not parsed.netloc:
            raise _option_error(name, "must be an http(s) URL")
        if parsed.username is not None or parsed.password is not None:
            raise _option_error(name, "must not include credentials in the URL")
        for query_name, _ in parse_qsl(parsed.query, keep_blank_values=True):
            normalized_query = _normalized_query_name(query_name)
            if is_secret_name(query_name) or re.search(r"(^|_)(?:sig|signature|auth)$", normalized_query):
                raise _option_error(name, "must not include credentials in the query string")
        return value
    if name == "modelKwargs":
        if not isinstance(value, dict):
            raise _option_error(name, "must be an object")
        _check_no_secret_keys(value, name)
        return copy.deepcopy(value)
    if name == "modelClass":
        if value not in ("litellm", "litellm_textbased", "deterministic"):
            raise _option_error(name, "must be litellm, litellm_textbased or deterministic")
        return value
    if name == "costTracking":
        if value not in ("default", "ignore_errors"):
            raise _option_error(name, "must be default or ignore_errors")
        return value
    if name == "whitelist":
        if not isinstance(value, list) or not all(isinstance(v, str) for v in value):
            raise _option_error(name, "must be an array of regex strings")
        for pattern in value:
            if not pattern.strip():
                raise BridgeError("INVALID_WHITELIST", f"Invalid whitelist pattern {pattern!r}: pattern must not be empty")
            try:
                re.compile(pattern)
            except re.error as error:
                raise BridgeError("INVALID_WHITELIST", f"Invalid whitelist pattern {pattern!r}: {error}")
        return list(value)
    if name == "repoMap":
        if value not in ("auto", "on", "off"):
            raise _option_error(name, "must be auto or off")
        return "auto" if value == "on" else value
    if name == "contextClass":
        if value not in ("compact", "truncate", "full"):
            raise _option_error(name, "must be compact, truncate or full")
        return value
    if name == "contextWindow":
        if value is None:
            return None
        if isinstance(value, bool) or not isinstance(value, int) or value <= 0:
            raise _option_error(name, "must be a positive integer")
        return value
    if name == "compactThreshold":
        number = _validated_number(name, value)
        if not 0 < number < 1:
            raise _option_error(name, "must be between 0 and 1")
        return number
    if name == "keepRatio":
        number = _validated_number(name, value)
        if not 0 < number <= 1:
            raise _option_error(name, "must be > 0 and <= 1")
        return number
    if name == "costLimit":
        number = _validated_number(name, value)
        if number < 0:
            raise _option_error(name, "must be >= 0")
        return number
    if name == "stepLimit":
        number = _validated_number(name, value)
        if number < 0 or int(number) != number:
            raise _option_error(name, "must be an integer >= 0")
        return int(number)
    if name == "wallTimeLimit":
        number = _validated_number(name, value)
        if number < 0 or int(number) != number:
            raise _option_error(name, "must be an integer >= 0")
        return int(number)
    if name == "commandTimeout":
        number = _validated_number(name, value)
        if number < 1 or int(number) != number:
            raise _option_error(name, "must be an integer >= 1")
        return int(number)
    if name == "trajectoryPath":
        if value is None or value == "":
            return None
        if not isinstance(value, str):
            raise _option_error(name, "must be a string path")
        return value
    if name == "outputs":
        if not isinstance(value, list):
            raise _option_error(name, "must be an array of scripted outputs")
        return value
    if name == "litellmModelRegistry":
        if value is not None and not isinstance(value, str):
            raise _option_error(name, "must be a path string")
        return value
    raise _option_error(name, "unknown option")


def _validated_number(name: str, value: Any) -> float:
    if isinstance(value, bool):
        raise _option_error(name, "must be a number")
    if isinstance(value, (int, float)):
        number = float(value)
    elif isinstance(value, str):
        try:
            number = float(value)
        except ValueError:
            raise _option_error(name, "must be a number")
    else:
        raise _option_error(name, "must be a number")
    if not math.isfinite(number):
        raise _option_error(name, "must be finite")
    return number


def _validate_options(raw: Any, *, for_open: bool = True) -> dict[str, Any]:
    if not isinstance(raw, dict):
        raise BridgeError("INVALID_OPTION", "provider options must be an object")
    result: dict[str, Any] = dict(DEFAULTS) if for_open else {}
    for key, value in raw.items():
        if is_secret_name(key):
            raise BridgeError("INVALID_OPTION", f"Invalid option {key}: credentials are not accepted in options")
        if key not in ALL_OPTIONS:
            raise _option_error(str(key), "unknown option")
        result[key] = _validate_option_value(key, value)
    if for_open:
        result["modelKwargs"] = dict(result.get("modelKwargs") or {})
        result["whitelist"] = list(result.get("whitelist") or [])
        if result["contextClass"] == "full" and result.get("contextWindow") is None:
            pass
        if not isinstance(result.get("outputs", []), list):
            raise _option_error("outputs", "must be an array of scripted outputs")
    return result


def _registry_window(path: str | None, model_name: str) -> int | None:
    if not path:
        return None
    try:
        with open(path, encoding="utf-8") as handle:
            payload = json.load(handle)
    except (OSError, ValueError):
        return None
    if not isinstance(payload, dict):
        return None
    candidates = [model_name, model_name.split("/", 1)[-1], model_name.split("/")[-1]]
    models = payload.get("models") if isinstance(payload.get("models"), dict) else None
    for key in candidates:
        entry = payload.get(key)
        if entry is None and models is not None:
            entry = models.get(key)
        if not isinstance(entry, dict):
            continue
        for field_name in ("max_input_tokens", "context_window", "max_tokens", "contextWindow"):
            value = entry.get(field_name)
            if isinstance(value, (int, float)) and not isinstance(value, bool) and value > 0:
                return int(value)
    return None


def _metadata_window(model_name: str) -> int | None:
    if litellm is None:
        return None
    try:
        info = litellm.get_model_info(model_name)
    except Exception:
        return None
    if not isinstance(info, dict):
        return None
    for field_name in ("max_input_tokens", "max_tokens", "context_window"):
        value = info.get(field_name)
        if isinstance(value, (int, float)) and not isinstance(value, bool) and value > 0:
            return int(value)
    return None


def _catalog_ids(frame: dict[str, Any]) -> list[str]:
    raw = frame.get("catalog")
    if isinstance(raw, list):
        return [str(x) for x in raw if isinstance(x, str) and x]
    env = frame.get("env") if isinstance(frame.get("env"), dict) else os.environ
    ids: list[str] = []
    configured = str(env.get("MINI_SWE_MODELS") or "")
    if configured.strip():
        for entry in configured.split(","):
            model_id = entry.split("|", 1)[0].strip()
            if model_id and model_id not in ids:
                ids.append(model_id)
    current = str(env.get("MSWEA_MODEL_NAME") or os.getenv("MSWEA_MODEL_NAME") or "")
    if current and current not in ids:
        ids.insert(0, current)
    return ids


def guard_model(model: str, options: dict[str, Any], catalog: list[str]) -> None:
    if not isinstance(model, str) or not model.strip():
        raise _option_error("model", "must be a non-empty string")
    api_base = options.get("apiBase")
    if api_base:
        if not model.startswith("openai/"):
            raise BridgeError(
                "MODEL_NOT_ALLOWED",
                f"Model {model!r} is not allowed with a gateway apiBase; use an openai/<id> from the committed catalog.",
            )
        if model not in catalog:
            raise BridgeError("UNKNOWN_MODEL", f"Model {model!r} is not in the committed catalog for this gateway session.")


class Adapter:
    """Owns one constructed mini agent and the session-level adapter state."""

    def __init__(self, bridge: Any):
        self.bridge = bridge
        self.agent: PaseoAgent | None = None
        self.context: ObservedContext | None = None
        self.options: dict[str, Any] = dict(DEFAULTS)
        self.mode = "confirm"
        self.cwd = os.getcwd()
        self.model_class = "litellm"
        self.model_name = ""
        self.context_class = "compact"
        self.context_window: int | None = None
        self.catalog: list[str] = []
        self.repo_map_text = ""
        self.trajectory_path: str | None = None
        self.current_turn_id: str | None = None
        self.pending_notices: list[dict[str, Any]] = []
        self.turn_started = 0.0
        self.turn_start_calls = 0
        self.turn_start_cost = 0.0
        self.turn_usage: dict[str, Any] = {}

    # -- construction -------------------------------------------------------

    def open(self, frame: dict[str, Any]) -> None:
        options = _validate_options(frame.get("options") or {}, for_open=True)
        self.options = options
        self.mode = str(frame.get("mode") or "confirm")
        if self.mode not in ("confirm", "yolo"):
            raise _option_error("mode", "must be confirm or yolo")
        self.cwd = str(frame.get("cwd") or os.getcwd())
        self.model_name = str(frame.get("model") or "")
        self.model_class = str(options["modelClass"])
        self.context_class = str(options["contextClass"])
        self.catalog = _catalog_ids(frame)
        guard_model(self.model_name, options, self.catalog)
        thinking = frame.get("thinkingEffort", "__absent__")
        model_kwargs = dict(options.get("modelKwargs") or {})
        if thinking != "__absent__":
            if thinking is None:
                model_kwargs.pop("reasoning_effort", None)
            else:
                model_kwargs["reasoning_effort"] = str(thinking)
        api_base = options.get("apiBase")
        if api_base:
            model_kwargs["api_base"] = str(api_base)
            model_kwargs.setdefault("custom_llm_provider", "openai")
        registry_path = options.get("litellmModelRegistry") or model_kwargs.pop("litellm_model_registry", None) or os.getenv("LITELLM_MODEL_REGISTRY_PATH")
        explicit_window = options.get("contextWindow")
        if self.model_class == "deterministic":
            window = int(explicit_window or 1_000_000)
            inner_model: Any = DeterministicToolcallModel(
                outputs=list(options.get("outputs") or []),
                context_window=window,
            )
        else:
            if PaseoLitellmModel is None or PaseoLitellmTextbasedModel is None:
                raise BridgeError("MINI_IMPORT_FAILED", "litellm is not importable by this Python interpreter")
            window = explicit_window or _registry_window(registry_path, self.model_name) or _metadata_window(self.model_name)
            if self.context_class in ("compact", "truncate") and window is None:
                raise BridgeError(
                    "CONTEXT_WINDOW_REQUIRED",
                    f"Model {self.model_name!r} has no known context window for strategy {self.context_class!r}; "
                    "set providerOptions.contextWindow or contextClass 'full'.",
                )
            cls = PaseoLitellmTextbasedModel if self.model_class == "litellm_textbased" else PaseoLitellmModel
            try:
                inner_model = cls(
                    model_name=self.model_name,
                    model_kwargs=model_kwargs,
                    cost_tracking=str(options.get("costTracking") or "ignore_errors"),
                    context_window=window,
                    litellm_model_registry=registry_path or None,
                )
            except Exception as error:
                raise BridgeError("BRIDGE_OPEN_FAILED", f"Could not construct the model: {error}")
        self.context_window = window
        model = RecordingModel(inner_model, self)
        abort = self.bridge.abort
        env = ContainedEnvironment(
            abort=abort,
            cwd=self.cwd,
            timeout=int(options["commandTimeout"]),
            env=dict(frame.get("env") or {}),
        )
        context_config: dict[str, Any] = {"context_class": self.context_class}
        if self.context_class in ("compact", "truncate"):
            context_config["threshold"] = float(options["compactThreshold"])
        if self.context_class == "truncate":
            context_config["keep_ratio"] = float(options["keepRatio"])
        try:
            inner_context = get_context_manager(context_config)
        except Exception as error:
            raise BridgeError("BRIDGE_OPEN_FAILED", f"Could not construct the context manager: {error}")
        self.context = ObservedContext(inner_context, self.bridge, self.context_class)
        agent_config = AgentConfig(
            system_template=prompts.system_prompt(self.model_class, frame.get("systemPrompt")),
            instance_template="{{task}}",
            step_limit=int(options["stepLimit"]),
            cost_limit=float(options["costLimit"]),
            wall_time_limit_seconds=int(options["wallTimeLimit"]),
            max_consecutive_format_errors=3,
        )
        self.agent = PaseoAgent(model, env, bridge=self.bridge, config_class=AgentConfig, **agent_config.model_dump())
        # PaseoAgent uses our ObservedContext instance; mini's DefaultAgent created its own
        # context manager from config, so replace it with the observed wrapper explicitly.
        self.agent.context = self.context
        self.trajectory_path = options.get("trajectoryPath")
        resume = frame.get("resumeMini") if isinstance(frame.get("resumeMini"), dict) else frame.get("resume")
        resume_messages = resume.get("messages") if isinstance(resume, dict) else None
        if not resume_messages:
            self.agent.add_messages(
                self.agent.model.format_message(role="system", content=self.agent.config.system_template)
            )
        else:
            self.restore(resume)
        if repo_map_enabled(options) and not (isinstance(resume, dict) and resume_messages):
            self.repo_map_text = repo_map(self.cwd)
            if self.repo_map_text:
                self.pending_notices.append(
                    {
                        "t": "notice",
                        "severity": "info",
                        "title": "Repository map pre-loaded",
                        "description": (
                            f"{len(self.repo_map_text)} characters of file tree and API summary were handed "
                            "to the agent with its task, so it can read only what it edits."
                        ),
                    }
                )

    def restore(self, resume: dict[str, Any]) -> None:
        agent = self.agent
        if agent is None:
            return
        messages = resume.get("messages")
        agent.messages = [m for m in messages if isinstance(m, dict)] if isinstance(messages, list) else []
        try:
            agent.cost = float(resume.get("cost") or 0.0)
        except (TypeError, ValueError):
            agent.cost = 0.0
        try:
            agent.n_calls = int(resume.get("nCalls") or 0)
        except (TypeError, ValueError):
            agent.n_calls = 0
        agent.n_consecutive_format_errors = 0
        self._restore_context(resume.get("context") or {})

    def _restore_context(self, data: Any) -> None:
        context = self.context
        agent = self.agent
        if context is None or agent is None or not isinstance(data, dict):
            return
        inner = context.inner
        nested = data.get("info", {}).get("context") if isinstance(data.get("info"), dict) else None
        src = nested if isinstance(nested, dict) else data
        if hasattr(inner, "start") and isinstance(src.get("start"), (int, float)):
            context.inner.start = max(PRESERVED_MESSAGES, min(int(src["start"]), len(agent.messages)))
        if hasattr(inner, "n_compactions") and isinstance(src.get("n_compactions"), (int, float)):
            inner.n_compactions = max(0, int(src["n_compactions"]))
        if hasattr(inner, "n_truncations") and isinstance(src.get("n_truncations"), (int, float)):
            inner.n_truncations = max(0, int(src["n_truncations"]))

    def _context_state(self) -> dict[str, Any]:
        context = self.context
        inner = context.inner if context is not None else None
        state: dict[str, Any] = {"contextClass": self.context_class}
        if inner is not None and hasattr(inner, "start"):
            state["start"] = int(inner.start)
        if inner is not None and hasattr(inner, "n_compactions"):
            state["n_compactions"] = int(inner.n_compactions)
        if inner is not None and hasattr(inner, "n_truncations"):
            state["n_truncations"] = int(inner.n_truncations)
        return state

    def snapshot(self) -> dict[str, Any]:
        agent = self.agent
        if agent is None:
            return {"messages": [], "cost": 0.0, "nCalls": 0, "exitStatus": "", "submission": "", "context": self._context_state()}
        last = agent.messages[-1] if agent.messages else {}
        extra = last.get("extra", {}) if isinstance(last, dict) else {}
        if not isinstance(extra, dict) or last.get("role") != "exit":
            exit_status = ""
            submission = ""
        else:
            exit_status = str(extra.get("exit_status") or "")
            submission = str(extra.get("submission") or "")
        return {
            "messages": agent.messages,
            "cost": agent.cost,
            "nCalls": agent.n_calls,
            "exitStatus": exit_status,
            "submission": submission,
            "context": self._context_state(),
        }

    # -- turn observation ---------------------------------------------------

    def begin_turn(self, turn_id: str) -> None:
        self.current_turn_id = turn_id
        self.turn_started = time.monotonic()
        agent = self.agent
        self.turn_start_calls = agent.n_calls if agent else 0
        self.turn_start_cost = agent.cost if agent else 0.0
        self.turn_usage = {"input": 0, "output": 0, "cached": 0, "has_input": False, "has_output": False, "has_cached": False}

    def _accumulate_usage(self, usage: dict[str, Any]) -> None:
        for key, out_key, flag in (
            ("inputTokens", "input", "has_input"),
            ("outputTokens", "output", "has_output"),
            ("cachedInputTokens", "cached", "has_cached"),
        ):
            value = usage.get(key)
            if isinstance(value, (int, float)):
                self.turn_usage[out_key] = self.turn_usage.get(out_key, 0) + value
                self.turn_usage[flag] = True

    def on_model_response(self, message: dict[str, Any]) -> None:
        agent = self.agent
        if agent is None:
            return
        text = assistant_text(message)
        reasoning = assistant_reasoning(message)
        if text or reasoning:
            msg_index = len(agent.messages)
            turn_id = self.current_turn_id or self.bridge.current_turn_id
            self.bridge.emit(
                _frame_with_turn(
                    "assistant",
                    turn_id,
                    id=f"assistant:{turn_id or ''}:{msg_index}",
                    text=text,
                    reasoning=reasoning,
                    msgIndex=msg_index,
                )
            )
        usage = extract_usage(message, self.context_window)
        self._accumulate_usage(usage)
        if usage:
            self.bridge.emit(
                _frame_with_turn(
                    "usage",
                    self.current_turn_id or self.bridge.current_turn_id,
                    usage=usage,
                )
            )

    def on_usage_only(self, response: dict[str, Any]) -> None:
        usage = extract_usage(response, self.context_window)
        self._accumulate_usage(usage)
        if usage:
            self.bridge.emit(
                _frame_with_turn(
                    "usage",
                    self.current_turn_id or self.bridge.current_turn_id,
                    usage=usage,
                )
            )

    def _turn_metrics(self, started: float) -> list[dict[str, str]]:
        agent = self.agent
        if agent is None:
            return []
        elapsed = max(0.0, time.monotonic() - started)
        metrics: list[dict[str, str]] = [
            {"label": "Model", "value": self.model_name},
            {"label": "Elapsed", "value": f"{elapsed:.1f}s"},
            {"label": "Calls", "value": str(max(0, agent.n_calls - self.turn_start_calls))},
        ]
        used = self.turn_usage
        if used.get("has_input") or used.get("has_output"):
            parts: list[str] = []
            if used.get("has_input"):
                parts.append(f"{_fmt_compact(used.get('input', 0))} ↑")
            if used.get("has_output"):
                parts.append(f"{_fmt_compact(used.get('output', 0))} ↓")
            metrics.append({"label": "Tokens", "value": " · ".join(parts)})
        turn_cost = max(0.0, float(agent.cost) - float(self.turn_start_cost))
        metrics.append({"label": "Cost", "value": f"${turn_cost:.4f}"})
        return metrics

    def finish_turn_snapshot(self, turn_id: str, state: str, error: dict[str, Any] | None) -> None:
        agent = self.agent
        if agent is None:
            return
        snapshot = self.snapshot()
        exit_status = snapshot.get("exitStatus") or ""
        self.bridge.emit(
            _frame_with_turn(
                "usage",
                turn_id,
                usage={"totalCostUsd": round(float(agent.cost), 6)},
            )
        )
        if self.trajectory_path:
            self.write_trajectory(turn_id)
        self.bridge.emit({"t": "state", "mini": snapshot})
        metrics = self._turn_metrics(self.turn_started)
        unapplied = [
            {"text": item.get("text", ""), "images": item.get("images", [])} if item.get("images") else {"text": item.get("text", "")}
            for item in agent.take_steers()
        ]
        self.bridge.finish_turn(turn_id, state, exit_status, error, unapplied, metrics)
        self.current_turn_id = None

    # -- trajectory ---------------------------------------------------------

    def write_trajectory(self, turn_id: str | None = None) -> None:
        if not self.trajectory_path or self.agent is None:
            return
        try:
            data = self.agent.serialize()
            data = self.bridge.redact_obj(data)
            path = os.path.abspath(self.trajectory_path)
            parent = os.path.dirname(path) or "."
            os.makedirs(parent, exist_ok=True)
            fd, temp_path = tempfile.mkstemp(prefix=".trajectory-", dir=parent)
            try:
                with os.fdopen(fd, "w", encoding="utf-8") as handle:
                    json.dump(data, handle, indent=2, ensure_ascii=False, default=str)
                    handle.flush()
                    os.fsync(handle.fileno())
                os.replace(temp_path, path)
            except Exception:
                try:
                    os.unlink(temp_path)
                except OSError:
                    pass
                raise
        except Exception as error:
            self.bridge.emit(
                _frame_with_turn(
                    "notice",
                    turn_id,
                    severity="warning",
                    title="Trajectory write failed",
                    description=f"Could not write trajectory to {self.trajectory_path}: {error}",
                )
            )

    # -- live configuration -------------------------------------------------

    def configure(self, changes: dict[str, Any]) -> dict[str, Any]:
        agent = self.agent
        if agent is None:
            raise BridgeError("BRIDGE_OPEN_FAILED", "Session is not open")
        raw = dict(changes)
        nested = raw.pop("options", None)
        if nested is not None:
            if not isinstance(nested, dict):
                raise BridgeError("INVALID_OPTION", "changes.options must be an object")
            merged = {**nested, **raw}
            raw = merged
        live: dict[str, Any] = {}
        model = raw.pop("model", "__absent__")
        mode = raw.pop("mode", "__absent__")
        thinking_present = "thinkingEffort" in raw
        thinking = raw.pop("thinkingEffort", "__absent__")
        for key, value in raw.items():
            if is_secret_name(key):
                raise BridgeError("INVALID_OPTION", f"Invalid option {key}: credentials are not accepted in options")
            if key in OPEN_ONLY:
                if value is None:
                    value = DEFAULTS.get(key)
                validated = _validate_option_value(key, value)
                if validated != self.options.get(key):
                    raise BridgeError("OPTION_NOT_LIVE", f"Option {key} can only be changed when opening a session")
                continue
            if key in INTERNAL_OPTIONS or key not in LIVE_OPTIONS:
                raise BridgeError("INVALID_OPTION", f"Invalid option {key}: unknown or not live")
            if value is None:
                value = [] if key == "whitelist" else DEFAULTS.get(key)
            live[key] = _validate_option_value(key, value)
        new_model = self.model_name
        new_window = self.context_window
        if model != "__absent__":
            if not isinstance(model, str) or not model.strip():
                raise _option_error("model", "must be a non-empty string")
            guard_model(model, self.options, self.catalog)
            if model != self.model_name:
                if self.model_class == "deterministic":
                    new_window = int(self.options.get("contextWindow") or self.context_window or 1_000_000)
                else:
                    registry_path = self.options.get("litellmModelRegistry") or os.getenv("LITELLM_MODEL_REGISTRY_PATH")
                    new_window = (
                        self.options.get("contextWindow")
                        or _registry_window(registry_path, model)
                        or _metadata_window(model)
                    )
                    if self.context_class in ("compact", "truncate") and new_window is None:
                        raise BridgeError(
                            "CONTEXT_WINDOW_REQUIRED",
                            f"Model {model!r} has no known context window; set providerOptions.contextWindow or contextClass 'full'.",
                        )
                new_model = model
        if mode != "__absent__" and mode not in ("confirm", "yolo"):
            raise _option_error("mode", "must be confirm or yolo")
        # All validation above happened before any mutation (atomic).
        if model != "__absent__" and new_model != self.model_name:
            agent.model.config.model_name = new_model
            if hasattr(agent.model.config, "context_window"):
                agent.model.config.context_window = new_window
            self.model_name = new_model
            self.context_window = new_window
        if mode != "__absent__":
            self.mode = str(mode)
        if thinking_present:
            kw = getattr(agent.model.config, "model_kwargs", None)
            if isinstance(kw, dict):
                if thinking is None:
                    kw.pop("reasoning_effort", None)
                else:
                    kw["reasoning_effort"] = str(thinking)
        for key, value in live.items():
            if key == "whitelist":
                self.options["whitelist"] = list(value)
            elif key == "costLimit":
                agent.config.cost_limit = float(value)
                self.options["costLimit"] = float(value)
            elif key == "stepLimit":
                agent.config.step_limit = int(value)
                self.options["stepLimit"] = int(value)
            elif key == "wallTimeLimit":
                agent.config.wall_time_limit_seconds = int(value)
                self.options["wallTimeLimit"] = int(value)
            elif key == "commandTimeout":
                agent.env.config.timeout = int(value)
                self.options["commandTimeout"] = int(value)
            elif key == "trajectoryPath":
                self.trajectory_path = value
                self.options["trajectoryPath"] = value
        reply: dict[str, Any] = {"model": self.model_name}
        if self.context_window is not None:
            reply["contextWindow"] = self.context_window
        return reply

    # -- rewind / compaction ------------------------------------------------

    def _reset_context(self) -> None:
        context = self.context
        agent = self.agent
        if context is None or agent is None:
            return
        inner = context.inner
        if self.context_class == "compact":
            start = PRESERVED_MESSAGES
            count = 0
            for index, message in enumerate(agent.messages):
                extra = message.get("extra") if isinstance(message, dict) else None
                if index >= PRESERVED_MESSAGES and isinstance(extra, dict) and isinstance(extra.get("compaction"), dict):
                    start = index
                    count += 1
            inner.start = max(PRESERVED_MESSAGES, min(start, len(agent.messages)))
            inner.n_compactions = count
        elif self.context_class == "truncate":
            inner.start = PRESERVED_MESSAGES
            inner.n_truncations = 0

    def rewind(self, keep_index: int) -> dict[str, Any]:
        agent = self.agent
        if agent is None:
            raise BridgeError("BRIDGE_OPEN_FAILED", "Session is not open")
        if self.bridge.active_turn_id is not None or getattr(self.bridge, "pending_turn_id", None) is not None:
            raise BridgeError("REVERT_BUSY", "Cannot rewind while a turn is active")
        keep = max(0, min(int(keep_index), len(agent.messages)))
        agent.messages = agent.messages[:keep]
        _recompute_accounting(agent)
        self._reset_context()
        return self.snapshot()

    def compact(self) -> dict[str, Any]:
        agent = self.agent
        context = self.context
        if agent is None or context is None:
            raise BridgeError("BRIDGE_OPEN_FAILED", "Session is not open")
        if self.context_class == "full":
            raise BridgeError("COMPACTION_DISABLED", "Context compaction is disabled by contextClass 'full'.")
        if self.context_class == "compact":
            messages = agent.messages[:PRESERVED_MESSAGES] + agent.messages[int(getattr(context.inner, "start", PRESERVED_MESSAGES)) :]
            if estimate_context_tokens(messages) is None:
                raise BridgeError("NO_COMPACTION", "No token usage is available to compact the context.")
        before_start = int(getattr(context.inner, "start", PRESERVED_MESSAGES))
        before_compactions = int(getattr(context.inner, "n_compactions", 0))
        before_truncations = int(getattr(context.inner, "n_truncations", 0))
        context._force = True
        try:
            agent.context(agent)
        finally:
            context._force = False
        after_compactions = int(getattr(context.inner, "n_compactions", 0))
        after_truncations = int(getattr(context.inner, "n_truncations", 0))
        after_start = int(getattr(context.inner, "start", PRESERVED_MESSAGES))
        if after_compactions == before_compactions and after_truncations == before_truncations and after_start == before_start:
            raise BridgeError("NO_COMPACTION", "There is nothing to compact in the current conversation.")
        result: dict[str, Any] = {"mini": self.snapshot()}
        if context.last_pre_tokens is not None:
            result["preTokens"] = context.last_pre_tokens
        if context.last_post_tokens is not None:
            result["postTokens"] = context.last_post_tokens
        if context.last_summary:
            result["summary"] = context.last_summary
        return result


def _fmt_compact(value: Any) -> str:
    try:
        number = float(value)
    except (TypeError, ValueError):
        return str(value)
    if abs(number) >= 1000:
        return f"{number / 1000:.1f}K"
    return str(int(number)) if number == int(number) else f"{number:.1f}"


def _recompute_accounting(agent: Any) -> None:
    """After a rewind, retained cost and call counts come from the retained messages."""
    cost = 0.0
    calls = 0
    for message in agent.messages:
        if not isinstance(message, dict):
            continue
        extra = message.get("extra") if isinstance(message.get("extra"), dict) else {}
        value = extra.get("cost")
        if isinstance(value, (int, float)) and not isinstance(value, bool):
            cost += float(value)
        if message.get("role") == "assistant" or message.get("object") == "response":
            calls += 1
        if message.get("role") == "user" and extra.get("interrupt_type") == "FormatError" and isinstance(extra.get("response"), (dict, str)):
            calls += 1
        compaction = extra.get("compaction")
        if isinstance(compaction, dict):
            response = compaction.get("response")
            if isinstance(response, dict):
                calls += 1
                resp_extra = response.get("extra") if isinstance(response.get("extra"), dict) else {}
                resp_cost = resp_extra.get("cost")
                if isinstance(resp_cost, (int, float)) and not isinstance(resp_cost, bool):
                    cost += float(resp_cost)
    agent.cost = round(cost, 12)
    agent.n_calls = calls
