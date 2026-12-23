#!/usr/bin/env python3
"""mini-swe-agent Paseo bridge, protocol v2.

One JSON object per line on stdin (commands) and stdout (frames); diagnostics go to
stderr. The Paseo TypeScript host spawns one bridge per session and translates frames
into ProviderEvents.

CLI:
    python mini_bridge.py --selftest
    python mini_bridge.py --repo-map [dir]
"""

from __future__ import annotations

import copy
import json
import os
import platform
import queue
import re
import sys
import threading
import time
import traceback
import uuid
from typing import Any
from urllib.parse import urlparse

os.environ.setdefault("MSWEA_SILENT_STARTUP", "1")

PROTOCOL = 2
BRIDGE_VERSION = "1.0.0"

_out_lock = threading.Lock()


def emit(frame: dict[str, Any]) -> None:
    line = json.dumps(frame, ensure_ascii=False, default=str)
    with _out_lock:
        sys.stdout.write(line + "\n")
        sys.stdout.flush()


def _configured_model() -> str | None:
    value = os.getenv("MSWEA_MODEL_NAME")
    return value if value else None


def _base_url() -> str | None:
    raw = os.getenv("OPENAI_API_BASE") or os.getenv("OPENAI_BASE_URL")
    if not raw:
        return None
    try:
        parsed = urlparse(raw)
    except ValueError:
        return None
    if parsed.scheme not in ("http", "https") or not parsed.netloc:
        return None
    if parsed.username is not None or parsed.password is not None:
        return None
    if re.search(r"(key|token|secret|password)=", parsed.query, re.IGNORECASE):
        return None
    return raw


def selftest() -> int:
    info: dict[str, Any] = {
        "ok": False,
        "python": sys.executable,
        "executable": sys.executable,
        "pythonVersion": platform.python_version(),
        "protocol": PROTOCOL,
        "bridgeVersion": BRIDGE_VERSION,
        "modelClass": "unavailable",
    }
    try:
        import minisweagent

        info["version"] = getattr(minisweagent, "__version__", None) or minisweagent.version
        try:
            import litellm

            litellm.suppress_debug_info = True
            info["modelClass"] = "litellm"
        except ImportError:  # pragma: no cover - only on a stripped install
            info["warning"] = "litellm is not importable; live model calls will fail"
        configured = _configured_model()
        if configured:
            info["configuredModel"] = configured
        base_url = _base_url()
        if base_url:
            info["baseUrl"] = base_url
        info["ok"] = True
    except Exception as error:
        info["error"] = f"{type(error).__name__}: {error}"
    sys.stdout.write(json.dumps(info, ensure_ascii=False) + "\n")
    sys.stdout.flush()
    return 0 if info["ok"] else 1


def collect_secrets(env: Any) -> list[str]:
    secrets: list[str] = []
    if not isinstance(env, dict):
        return secrets
    for key, value in env.items():
        if (
            isinstance(value, str)
            and len(value) >= 4
            and re.search(r"(KEY|TOKEN|SECRET|PASSWORD)$", str(key), re.IGNORECASE)
        ):
            if value not in secrets:
                secrets.append(value)
    return secrets


def redact_text(text: str, secrets: list[str]) -> str:
    result = text
    for secret in secrets:
        if secret and secret in result:
            result = result.replace(secret, "[redacted]")
    return result


def redact_obj(value: Any, secrets: list[str]) -> Any:
    if not secrets:
        return value
    if isinstance(value, str):
        return redact_text(value, secrets)
    if isinstance(value, list):
        return [redact_obj(item, secrets) for item in value]
    if isinstance(value, dict):
        return {key: redact_obj(item, secrets) for key, item in value.items()}
    return value


class Bridge:
    def __init__(self) -> None:
        self.adapter: Any = None
        self.commands: queue.Queue[dict[str, Any]] = queue.Queue()
        self.abort = threading.Event()
        self.active_turn_id: str | None = None
        self.current_turn_id: str | None = None
        self.closed = False
        self.config: dict[str, Any] = {}
        self.capabilities: list[str] = []
        self.secrets: list[str] = []
        self.pending_permission: dict[str, Any] = {}
        self.permission_reply: dict[str, Any] | None = None
        self.permission_lock = threading.Lock()
        self._log_lock = threading.Lock()

    # -- outbound -----------------------------------------------------------

    def emit(self, frame: dict[str, Any]) -> None:
        if self.closed:
            return
        safe = redact_obj(frame, self.secrets)
        emit(safe)

    def redact_obj(self, value: Any) -> Any:
        return redact_obj(value, self.secrets)

    def log(self, message: str) -> None:
        text = redact_text(str(message), self.secrets)
        with self._log_lock:
            sys.stderr.write(f"[mini-bridge] {text}\n")
            sys.stderr.flush()

    # -- inbound ------------------------------------------------------------

    def handle(self, frame: dict[str, Any]) -> None:
        kind = frame.get("t")
        if kind == "open":
            self.open(frame)
        elif kind == "prompt":
            self.commands.put(frame)
        elif kind == "steer":
            if self.active_turn_id is not None and self.adapter is not None:
                self.adapter.agent.queue_steer(str(frame.get("text") or ""), _normalise_images(frame.get("images")))
            else:
                self.commands.put(frame)
        elif kind in ("approval", "permission"):
            with self.permission_lock:
                if (
                    self.pending_permission.get("id") == frame.get("id")
                    and self.permission_reply is None
                ):
                    self.permission_reply = {
                        "allow": bool(frame.get("allow")),
                        "message": frame.get("message"),
                    }
        elif kind == "configure":
            self.configure(frame)
        elif kind == "interrupt":
            request_id = frame.get("requestId")
            if self.active_turn_id is not None:
                self.abort.set()
                with self.permission_lock:
                    if self.pending_permission:
                        self.permission_reply = {"allow": False, "message": "The user interrupted the session."}
                if self.adapter is not None and self.adapter.agent is not None:
                    try:
                        self.adapter.agent.env.kill_active()
                    except Exception:
                        pass
            self.emit({"t": "interrupted", "requestId": request_id})
        elif kind == "rewind":
            self.rewind(frame)
        elif kind == "compact":
            self.compact(frame)
        elif kind == "shutdown":
            self.shutdown()
        elif kind in ("ping", "noop"):
            return
        # Unknown frame kinds are ignored by design.

    def open(self, frame: dict[str, Any]) -> None:
        self.config = frame
        self.capabilities = [str(c) for c in (frame.get("capabilities") or [])]
        env = frame.get("env") if isinstance(frame.get("env"), dict) else {}
        self.secrets = collect_secrets(env)
        request_id = frame.get("requestId")
        try:
            self.adapter.open(frame)
        except Exception as error:
            code = getattr(error, "code", "BRIDGE_OPEN_FAILED")
            message = getattr(error, "message", str(error))
            diagnostic = getattr(error, "diagnostic", None)
            if code == "BRIDGE_OPEN_FAILED" and not isinstance(getattr(error, "code", None), str):
                diagnostic = traceback.format_exc()[-4000:]
            self.log(f"open failed [{code}]: {message}")
            failure: dict[str, Any] = {"t": "error", "code": code, "message": message}
            if request_id is not None:
                failure["requestId"] = request_id
            if diagnostic:
                failure["diagnostic"] = diagnostic
            self.emit(failure)
            return
        opened: dict[str, Any] = {
            "t": "opened",
            "cwd": self.adapter.cwd,
            "model": self.adapter.model_name,
            "contextClass": self.adapter.context_class,
        }
        if self.adapter.context_window is not None:
            opened["contextWindow"] = self.adapter.context_window
        self.emit(opened)
        for notice in self.adapter.pending_notices:
            self.emit(notice)
        self.adapter.pending_notices.clear()
        self.emit({"t": "ready"})

    def configure(self, frame: dict[str, Any]) -> None:
        request_id = frame.get("requestId")
        changes = frame.get("changes")
        if not isinstance(changes, dict):
            self.emit({"t": "error", "requestId": request_id, "code": "INVALID_OPTION", "message": "configure requires a changes object"})
            return
        try:
            reply = self.adapter.configure(changes)
        except Exception as error:
            code = getattr(error, "code", "BRIDGE_EXCEPTION")
            message = getattr(error, "message", str(error))
            failure: dict[str, Any] = {"t": "error", "requestId": request_id, "code": code, "message": message}
            diagnostic = getattr(error, "diagnostic", None)
            if diagnostic:
                failure["diagnostic"] = diagnostic
            elif code == "BRIDGE_EXCEPTION":
                failure["diagnostic"] = traceback.format_exc()[-3000:]
            self.emit(failure)
            return
        self.emit({"t": "configured", "requestId": request_id, **reply})
        self.emit({"t": "state", "mini": self.adapter.snapshot()})

    def rewind(self, frame: dict[str, Any]) -> None:
        request_id = frame.get("requestId")
        keep = frame.get("keepIndex")
        if not isinstance(keep, int) or isinstance(keep, bool) or keep < 0:
            self.emit({"t": "error", "requestId": request_id, "code": "NO_REVERT_TOKEN", "message": "rewind requires a non-negative keepIndex"})
            return
        try:
            mini = self.adapter.rewind(keep)
        except Exception as error:
            code = getattr(error, "code", "REVERT_BUSY")
            self.emit({"t": "error", "requestId": request_id, "code": code, "message": getattr(error, "message", str(error))})
            return
        self.emit({"t": "rewound", "requestId": request_id, "mini": mini})

    def compact(self, frame: dict[str, Any]) -> None:
        request_id = frame.get("requestId")
        try:
            result = self.adapter.compact()
        except Exception as error:
            code = getattr(error, "code", "NO_COMPACTION")
            self.emit({"t": "error", "requestId": request_id, "code": code, "message": getattr(error, "message", str(error))})
            return
        mini = result.pop("mini")
        self.emit({"t": "state", "mini": mini})
        self.emit({"t": "compacted", "requestId": request_id, "mini": mini, **result})

    def shutdown(self) -> None:
        self.closed = True
        self.abort.set()
        with self.permission_lock:
            if self.pending_permission:
                self.permission_reply = {"allow": False, "message": "The session is closing."}
        if self.adapter is not None and getattr(self.adapter, "agent", None) is not None:
            try:
                self.adapter.agent.env.kill_active()
            except Exception:
                pass

    # -- permissions --------------------------------------------------------

    def should_confirm(self, command: str) -> bool:
        if self.adapter is None or self.adapter.mode != "confirm":
            return False
        for pattern in self.adapter.options.get("whitelist") or []:
            try:
                if re.match(str(pattern), command):
                    return False
            except re.error:
                # Fail closed: a corrupt pattern forces an approval rather than bypassing it.
                continue
        return True

    def ask_permission(self, command: str, cwd: str) -> dict[str, Any]:
        permission_id = f"perm:{uuid.uuid4().hex[:12]}"
        with self.permission_lock:
            self.permission_reply = None
            self.pending_permission = {"id": permission_id, "command": command}
        self.emit(
            {
                "t": "permission",
                "turnId": self.current_turn_id,
                "id": permission_id,
                "command": command,
                "cwd": cwd,
            }
        )
        while not self.closed:
            with self.permission_lock:
                if self.permission_reply is not None:
                    reply = self.permission_reply
                    self.permission_reply = None
                    self.pending_permission = {}
                    return reply if isinstance(reply, dict) else {"allow": bool(reply)}
            if self.abort.is_set():
                with self.permission_lock:
                    self.pending_permission = {}
                return {"allow": False, "message": "The user interrupted the session."}
            time.sleep(0.02)
        with self.permission_lock:
            self.pending_permission = {}
        return {"allow": False, "message": "The session closed while waiting for approval."}

    # -- turn lifecycle -----------------------------------------------------

    def finish_turn(
        self,
        turn_id: str,
        state: str,
        exit_status: str,
        error: dict[str, Any] | None,
        unapplied: list[dict[str, Any]],
        metrics: list[dict[str, str]],
    ) -> None:
        self.active_turn_id = None
        self.current_turn_id = None
        frame: dict[str, Any] = {
            "t": "turn_end",
            "turnId": turn_id,
            "state": state,
            "exitStatus": exit_status,
            "metrics": metrics,
        }
        if error:
            frame["error"] = {key: value for key, value in error.items() if value is not None}
        if unapplied:
            frame["unappliedSteers"] = unapplied
        self.emit(frame)
        self.abort.clear()

    def process_prompt(self, frame: dict[str, Any]) -> None:
        turn_id = str(frame.get("turnId") or f"turn-{uuid.uuid4().hex[:10]}")
        text = str(frame.get("text") or "")
        images = _normalise_images(frame.get("images"))
        self.active_turn_id = turn_id
        self.current_turn_id = turn_id
        if self.adapter is not None:
            self.adapter.current_turn_id = turn_id
            try:
                self.adapter.agent.run_turn(text, turn_id, images)
            except Exception as unexpected:  # noqa: BLE001 - protocol must not hang a turn
                self.log(f"turn loop failed: {type(unexpected).__name__}: {unexpected}")
                self.log(traceback.format_exc()[-4000:])
                try:
                    snapshot = self.adapter.snapshot()
                    self.emit({"t": "state", "mini": snapshot})
                    self.finish_turn(
                        turn_id,
                        "failed",
                        "",
                        {"message": f"{type(unexpected).__name__}: {unexpected}", "code": "BRIDGE_EXCEPTION", "diagnostic": traceback.format_exc()[-4000:]},
                        [],
                        [],
                    )
                except Exception:
                    self.active_turn_id = None
                    self.current_turn_id = None
        else:
            self.emit({"t": "error", "turnId": turn_id, "code": "BRIDGE_OPEN_FAILED", "message": "Bridge is not open"})
            self.finish_turn(turn_id, "failed", "", {"message": "Bridge is not open", "code": "BRIDGE_OPEN_FAILED"}, [], [])

    # -- main loop ----------------------------------------------------------

    def run(self) -> int:
        try:
            import minisweagent
        except Exception as error:
            self.log(f"minisweagent import failed: {type(error).__name__}: {error}")
            return 1
        mini_version = getattr(minisweagent, "__version__", "0.0.0")
        hello: dict[str, Any] = {
            "t": "hello",
            "protocol": PROTOCOL,
            "bridgeVersion": BRIDGE_VERSION,
            "miniVersion": mini_version,
            "python": platform.python_version(),
            "executable": sys.executable,
        }
        configured = _configured_model()
        if configured:
            hello["configuredModel"] = configured
        base_url = _base_url()
        if base_url:
            hello["baseUrl"] = base_url
        emit(hello)
        try:
            import adapter as adapter_module

            self.adapter = adapter_module.Adapter(self)
        except Exception as error:
            self.log(f"adapter import failed: {type(error).__name__}: {error}")
            self.emit(
                {
                    "t": "error",
                    "code": "MINI_IMPORT_FAILED",
                    "message": f"Could not load the mini-swe-agent adapter: {type(error).__name__}: {error}",
                    "diagnostic": traceback.format_exc()[-4000:],
                }
            )
            return 1
        reader = threading.Thread(target=self._read_stdin, name="stdin", daemon=True)
        reader.start()
        try:
            while not self.closed:
                try:
                    frame = self.commands.get(timeout=0.1)
                except queue.Empty:
                    continue
                if self.closed:
                    break
                if frame.get("t") in ("prompt", "steer"):
                    self.process_prompt(frame)
        except KeyboardInterrupt:
            pass
        finally:
            self.shutdown()
        return 0

    def _read_stdin(self) -> None:
        try:
            for line in sys.stdin:
                line = line.strip()
                if not line:
                    continue
                try:
                    frame = json.loads(line)
                except json.JSONDecodeError as error:
                    self.log(f"bad frame JSON: {error}")
                    continue
                if not isinstance(frame, dict):
                    continue
                try:
                    self.handle(frame)
                except Exception:  # noqa: BLE001 - a bad frame must not kill the bridge
                    self.log(f"bridge command failed:\n{traceback.format_exc()[-3000:]}")
                    self.emit(
                        {
                            "t": "error",
                            "requestId": frame.get("requestId"),
                            "code": "BRIDGE_EXCEPTION",
                            "message": "bridge command failed",
                            "diagnostic": traceback.format_exc()[-2000:],
                        }
                    )
                if self.closed:
                    return
        except (ValueError, OSError):
            pass
        self.shutdown()


def _normalise_images(raw: Any) -> list[dict[str, str]]:
    images: list[dict[str, str]] = []
    if not isinstance(raw, list):
        return images
    for item in raw:
        if isinstance(item, dict) and isinstance(item.get("data"), str):
            images.append({"mimeType": str(item.get("mimeType") or "image/png"), "data": item["data"]})
        elif isinstance(item, str) and item.startswith("data:"):
            header, _, data = item.partition(",")
            mime = header[5:].split(";", 1)[0] or "image/png"
            if data:
                images.append({"mimeType": mime, "data": data})
    return images


def main() -> int:
    if "--selftest" in sys.argv:
        return selftest()
    if "--repo-map" in sys.argv:
        from repo_map import repo_map

        index = sys.argv.index("--repo-map")
        root = sys.argv[index + 1] if len(sys.argv) > index + 1 else os.getcwd()
        text = repo_map(root)
        sys.stdout.write((text or "(too little code here for a map)") + "\n")
        return 0
    return Bridge().run()


if __name__ == "__main__":
    sys.exit(main())
