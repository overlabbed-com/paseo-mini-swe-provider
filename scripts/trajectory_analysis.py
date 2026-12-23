#!/usr/bin/env python3
"""Deterministic analysis of a mini-swe-agent trajectory or a bridge frame dump.

Only measured fields are emitted. Token and cost fields are omitted when the input
contains no usage information. Byte counts are UTF-8 text bytes: bytes_read is the
sum of outputs of read-only commands; bytes_written is the heredoc payload (or
redirected literal) for edit commands, falling back to the edit command length.
"""

from __future__ import annotations

import argparse
import json
import re
import sys
from datetime import datetime
from pathlib import Path
from typing import Any

READ_COMMANDS = re.compile(
    r"^(?:ls|cat|head|tail|sed\s+-n|grep|rg|find|pwd|wc|nl|tree|stat|file|git\s+(?:status|diff|log|show))\b"
)
EDIT_PATTERNS = [
    re.compile(r"\bsed\s+-i\b"),
    re.compile(r"\b(?:cat|printf|echo)\b[^\n]*>"),
    re.compile(r"(?<![<>=])>{1,2}\s*[^\s>]"),
    re.compile(r"\b(?:tee|rm|mv|cp|touch|mkdir|chmod|truncate)\b"),
    re.compile(r"write_text\(|open\([^\n]*['\"](?:w|a)['\"]"),
]
HEREDOC = re.compile(r"<<-?\s*['\"]?([A-Za-z_][A-Za-z0-9_]*)['\"]?\s*\n(.*?)\n\1(?:\n|$)", re.DOTALL)
REDIRECT_LITERAL = re.compile(r"(?:printf|echo)\s+(['\"])(.*?)\1", re.DOTALL)


def _number(value: Any) -> float | int | None:
    if isinstance(value, bool) or not isinstance(value, (int, float)):
        return None
    return value


def _int(value: Any) -> int | None:
    number = _number(value)
    return int(number) if number is not None else None


def _text(value: Any) -> str:
    if isinstance(value, str):
        return value
    if isinstance(value, list):
        return "\n".join(str(p.get("text", "")) for p in value if isinstance(p, dict) and p.get("text"))
    return ""


def classify_command(command: str) -> str:
    text = command.strip()
    if not text:
        return "other"
    # Ignore a leading `cd <dir> &&` so the actual command is classified.
    text = re.sub(r"^cd\s+[^&;]+\s*&&\s*", "", text)
    if any(pattern.search(text) for pattern in EDIT_PATTERNS):
        return "edit"
    if READ_COMMANDS.search(text):
        return "read_only"
    return "other"


def written_bytes(command: str) -> int:
    heredocs = [match.group(2) + "\n" for match in HEREDOC.finditer(command)]
    if heredocs:
        return sum(len(body.encode("utf-8")) for body in heredocs)
    if re.search(r"(?:printf|echo).*?>", command):
        match = REDIRECT_LITERAL.search(command)
        if match:
            return len(match.group(2).encode("utf-8"))
    return len(command.encode("utf-8"))


def _parse_iso(value: Any) -> float | None:
    if not isinstance(value, str) or not value:
        return None
    try:
        return datetime.fromisoformat(value.replace("Z", "+00:00")).timestamp()
    except ValueError:
        return None


def _duration_from_meta(meta: dict[str, Any], timestamps: list[float]) -> float | None:
    direct = _number(meta.get("durationSeconds") if "durationSeconds" in meta else meta.get("duration_seconds"))
    if direct is not None:
        return round(float(direct), 3)
    start = _parse_iso(meta.get("startedAt"))
    end = _parse_iso(meta.get("endedAt"))
    if start is not None and end is not None:
        return round(max(0.0, end - start), 3)
    if len(timestamps) >= 2:
        return round(max(0.0, max(timestamps) - min(timestamps)), 3)
    return None


def _add_usage(tokens: dict[str, int], measured: set[str], usage: Any) -> None:
    if not isinstance(usage, dict):
        return
    mapping = (
        ("input", ("prompt_tokens", "input_tokens", "inputTokens")),
        ("output", ("completion_tokens", "output_tokens", "outputTokens")),
        ("cached", ("cached_tokens", "cachedInputTokens", "cache_read_input_tokens")),
    )
    for target, keys in mapping:
        for key in keys:
            value = _int(usage.get(key))
            if value is not None:
                tokens[target] = tokens.get(target, 0) + value
                measured.add(target)
                break
    for details_key in ("prompt_tokens_details", "input_tokens_details"):
        details = usage.get(details_key)
        if isinstance(details, dict) and _int(details.get("cached_tokens")) is not None:
            if "cached" not in measured or target_missing_direct(usage):
                tokens["cached"] = tokens.get("cached", 0) + int(details["cached_tokens"])
                measured.add("cached")
            break


def target_missing_direct(usage: dict[str, Any]) -> bool:
    return not any(usage.get(k) is not None for k in ("cached_tokens", "cachedInputTokens", "cache_read_input_tokens"))


def _token_result(tokens: dict[str, int], measured: set[str]) -> dict[str, int] | None:
    if not measured:
        return None
    return {key: tokens[key] for key in ("input", "output", "cached") if key in measured and key in tokens}


def _message_actions(message: dict[str, Any]) -> list[dict[str, Any]]:
    extra = message.get("extra") if isinstance(message.get("extra"), dict) else {}
    actions = extra.get("actions") if isinstance(extra.get("actions"), list) else []
    result: list[dict[str, Any]] = []
    for action in actions:
        if isinstance(action, dict) and isinstance(action.get("command"), str):
            result.append(action)
    if result:
        return result
    if isinstance(message.get("tool_calls"), list):
        for call in message["tool_calls"]:
            if not isinstance(call, dict):
                continue
            fn = call.get("function") if isinstance(call.get("function"), dict) else {}
            try:
                args = json.loads(fn.get("arguments", "{}")) if isinstance(fn.get("arguments"), str) else fn.get("arguments")
            except (json.JSONDecodeError, TypeError):
                args = {}
            if isinstance(args, dict) and isinstance(args.get("command"), str):
                result.append({"command": args["command"], "tool_call_id": call.get("id")})
    if isinstance(message.get("output"), list):
        for item in message["output"]:
            if not isinstance(item, dict) or item.get("type") != "function_call":
                continue
            try:
                args = json.loads(item.get("arguments", "{}")) if isinstance(item.get("arguments"), str) else {}
            except (json.JSONDecodeError, TypeError):
                args = {}
            if isinstance(args, dict) and isinstance(args.get("command"), str):
                result.append({"command": args["command"], "tool_call_id": item.get("call_id") or item.get("id")})
    return result


def _observation(message: dict[str, Any]) -> dict[str, Any] | None:
    extra = message.get("extra") if isinstance(message.get("extra"), dict) else {}
    is_obs = (
        message.get("role") == "tool"
        or message.get("type") == "function_call_output"
        or (message.get("role") == "user" and ("raw_output" in extra or "returncode" in extra))
    )
    if not is_obs:
        return None
    output = extra.get("raw_output")
    if not isinstance(output, str):
        if isinstance(message.get("output"), str):
            output = message["output"]
        elif isinstance(message.get("content"), str):
            output = message["content"]
        else:
            output = _text(message.get("content"))
    returncode = _int(extra.get("returncode"))
    try:
        parsed = json.loads(output)
    except (json.JSONDecodeError, TypeError):
        parsed = None
    if returncode is None and isinstance(parsed, dict) and _int(parsed.get("returncode")) is not None:
        returncode = int(parsed["returncode"])
        if isinstance(parsed.get("output"), str):
            output = parsed["output"]
    call_id = message.get("tool_call_id") or message.get("call_id")
    return {"output": output, "returncode": returncode, "call_id": call_id}


def analyze_trajectory(data: dict[str, Any]) -> dict[str, Any]:
    messages = data.get("messages") if isinstance(data.get("messages"), list) else []
    counts = {"turns": 0, "model_calls": 0, "tool_calls": 0, "read_only_commands": 0, "edit_commands": 0, "other_commands": 0}
    failures = 0
    format_errors = 0
    compactions = 0
    bytes_read = 0
    bytes_written = 0
    pending: list[dict[str, Any]] = []
    timestamps: list[float] = []
    tokens: dict[str, int] = {}
    token_measured: set[str] = set()
    cost_total: float | None = None

    for message in messages:
        if not isinstance(message, dict):
            continue
        extra = message.get("extra") if isinstance(message.get("extra"), dict) else {}
        timestamp = _number(extra.get("timestamp"))
        if timestamp is not None:
            timestamps.append(float(timestamp))
        role = message.get("role")
        if role == "user" and not extra.get("steer") and not extra.get("compaction") and "raw_output" not in extra and "returncode" not in extra and "interrupt_type" not in extra:
            counts["turns"] += 1
        if extra.get("interrupt_type") == "FormatError":
            format_errors += 1
        if isinstance(extra.get("compaction"), dict):
            compactions += 1
            response = extra["compaction"].get("response")
            if isinstance(response, dict):
                _add_usage(tokens, token_measured, (response.get("extra", {}) if isinstance(response.get("extra"), dict) else {}).get("response", {}).get("usage") if isinstance((response.get("extra", {}) if isinstance(response.get("extra"), dict) else {}).get("response"), dict) else None)
                cost = _number((response.get("extra") if isinstance(response.get("extra"), dict) else {}).get("cost"))
                if cost is not None:
                    cost_total = (cost_total or 0.0) + float(cost)
        is_assistant = role == "assistant" or message.get("object") == "response"
        if is_assistant:
            counts["model_calls"] += 1
            response = extra.get("response")
            if isinstance(response, dict):
                _add_usage(tokens, token_measured, response.get("usage"))
            elif isinstance(message.get("usage"), dict):
                _add_usage(tokens, token_measured, message["usage"])
            cost = _number(extra.get("cost"))
            if cost is not None:
                cost_total = (cost_total or 0.0) + float(cost)
            for action in _message_actions(message):
                command = str(action.get("command", ""))
                kind = classify_command(command)
                counts["tool_calls"] += 1
                counts[f"{kind}_commands"] += 1
                pending.append({"call_id": action.get("tool_call_id") or action.get("call_id"), "command": command, "kind": kind})
            continue
        observation = _observation(message)
        if observation is not None:
            index = 0
            if observation["call_id"] is not None:
                for i, action in enumerate(pending):
                    if action["call_id"] == observation["call_id"]:
                        index = i
                        break
            action = pending.pop(index) if pending else None
            if observation["returncode"] is not None and observation["returncode"] != 0:
                failures += 1
            if action is not None:
                if action["kind"] == "read_only":
                    bytes_read += len(observation["output"].encode("utf-8"))
                elif action["kind"] == "edit":
                    bytes_written += written_bytes(action["command"])

    info = data.get("info") if isinstance(data.get("info"), dict) else {}
    stats = info.get("model_stats") if isinstance(info.get("model_stats"), dict) else {}
    stated_cost = _number(stats.get("instance_cost"))
    if stated_cost is not None:
        cost_total = float(stated_cost)
    result: dict[str, Any] = {
        **counts,
        "bytes_read": bytes_read,
        "bytes_written": bytes_written,
        "failures": failures,
        "format_errors": format_errors,
        "compactions": compactions,
    }
    duration = _duration_from_meta(data, timestamps)
    if duration is not None:
        result["duration_seconds"] = duration
    if cost_total is not None:
        result["cost_usd"] = round(cost_total, 6)
    token_result = _token_result(tokens, token_measured)
    if token_result is not None:
        result["tokens"] = token_result
    if isinstance(info.get("exit_status"), str) and info["exit_status"]:
        result["exit_status"] = info["exit_status"]
    result["source_format"] = "mini_trajectory"
    return result


def analyze_frames(data: Any) -> dict[str, Any]:
    if isinstance(data, dict):
        frames = data.get("frames") if isinstance(data.get("frames"), list) else []
        meta = data
    elif isinstance(data, list):
        frames = data
        meta = {}
    else:
        frames, meta = [], {}
    counts = {"turns": 0, "model_calls": 0, "tool_calls": 0, "read_only_commands": 0, "edit_commands": 0, "other_commands": 0}
    turn_ids: set[str] = set()
    assistant_calls = 0
    compactions = 0
    failures = 0
    format_errors = 0
    bytes_read = 0
    bytes_written = 0
    starts: dict[str, dict[str, Any]] = {}
    tokens: dict[str, int] = {}
    token_measured: set[str] = set()
    usage_cost = 0.0
    usage_cost_seen = False
    last_state: dict[str, Any] | None = None
    timestamps: list[float] = []
    turn_end_count = 0

    for frame in frames:
        if not isinstance(frame, dict):
            continue
        kind = frame.get("t")
        timestamp = _number(frame.get("timestamp") if "timestamp" in frame else frame.get("ts"))
        if timestamp is not None:
            timestamps.append(float(timestamp))
        if kind == "assistant":
            assistant_calls += 1
            if isinstance(frame.get("turnId"), str):
                turn_ids.add(frame["turnId"])
        elif kind == "tool_start":
            call_id = str(frame.get("callId") or "")
            command = str(frame.get("command") or "")
            starts[call_id] = {"command": command, "kind": classify_command(command), "ended": False}
            counts["tool_calls"] += 1
            counts[f"{classify_command(command)}_commands"] += 1
        elif kind == "tool_end":
            call_id = str(frame.get("callId") or "")
            action = starts.get(call_id)
            if action is None:
                command = str(frame.get("command") or "")
                action = {"command": command, "kind": classify_command(command), "ended": False}
                starts[call_id] = action
                counts["tool_calls"] += 1
                counts[f"{action['kind']}_commands"] += 1
            if not action["ended"]:
                action["ended"] = True
                status = frame.get("status")
                exit_code = frame.get("exitCode")
                if status == "failed" or (isinstance(exit_code, (int, float)) and not isinstance(exit_code, bool) and exit_code != 0):
                    failures += 1
                output = frame.get("output") if isinstance(frame.get("output"), str) else ""
                if action["kind"] == "read_only":
                    bytes_read += len(output.encode("utf-8"))
                elif action["kind"] == "edit":
                    bytes_written += written_bytes(action["command"])
        elif kind == "error":
            code = str(frame.get("code") or "")
            message = str(frame.get("message") or "")
            if code == "FORMAT_ERROR" or "format error" in message.lower():
                format_errors += 1
        elif kind == "compaction" and frame.get("phase") == "completed":
            compactions += 1
        elif kind == "usage":
            usage = frame.get("usage") if isinstance(frame.get("usage"), dict) else {}
            _add_usage(tokens, token_measured, usage)
            cost = _number(usage.get("totalCostUsd"))
            if cost is not None:
                usage_cost += float(cost)
                usage_cost_seen = True
        elif kind == "state" and isinstance(frame.get("mini"), dict):
            last_state = frame["mini"]
        elif kind == "turn_end":
            turn_end_count += 1
            if isinstance(frame.get("turnId"), str):
                turn_ids.add(frame["turnId"])
    counts["turns"] = turn_end_count if turn_end_count > 0 else len(turn_ids)
    if last_state is not None:
        counts["model_calls"] = _int(last_state.get("nCalls")) or assistant_calls + compactions
    else:
        counts["model_calls"] = assistant_calls + compactions
    result: dict[str, Any] = {
        **counts,
        "bytes_read": bytes_read,
        "bytes_written": bytes_written,
        "failures": failures,
        "format_errors": format_errors,
        "compactions": compactions,
    }
    duration = _duration_from_meta(meta, timestamps)
    if duration is not None:
        result["duration_seconds"] = duration
    if last_state is not None and _number(last_state.get("cost")) is not None:
        result["cost_usd"] = round(float(last_state["cost"]), 6)
    elif usage_cost_seen:
        result["cost_usd"] = round(usage_cost, 6)
    token_result = _token_result(tokens, token_measured)
    if token_result is not None:
        result["tokens"] = token_result
    if last_state is not None and isinstance(last_state.get("exitStatus"), str) and last_state["exitStatus"]:
        result["exit_status"] = last_state["exitStatus"]
    result["source_format"] = "bridge_frames"
    return result


def analyze_file(path: str | Path, source_format: str | None = None) -> dict[str, Any]:
    data = json.loads(Path(path).read_text(encoding="utf-8"))
    fmt = source_format
    if fmt is None:
        if isinstance(data, list) or (isinstance(data, dict) and isinstance(data.get("frames"), list)):
            fmt = "frames"
        elif isinstance(data, dict) and isinstance(data.get("messages"), list):
            fmt = "trajectory"
        else:
            raise ValueError("Could not identify input as a mini trajectory or a bridge frame dump")
    if fmt in ("trajectory", "mini"):
        return analyze_trajectory(data)
    if fmt == "frames":
        return analyze_frames(data)
    raise ValueError(f"Unknown format: {fmt}")


def main() -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("input", help="mini trajectory JSON or bridge frame dump")
    parser.add_argument("--format", choices=["trajectory", "mini", "frames"], default=None)
    parser.add_argument("--output", help="also write the JSON report to this path")
    args = parser.parse_args()
    try:
        result = analyze_file(args.input, args.format)
    except (OSError, ValueError, json.JSONDecodeError) as error:
        print(f"trajectory_analysis: {error}", file=sys.stderr)
        return 2
    text = json.dumps(result, indent=2, sort_keys=True)
    sys.stdout.write(text + "\n")
    if args.output:
        Path(args.output).write_text(text + "\n", encoding="utf-8")
    return 0


if __name__ == "__main__":
    sys.exit(main())
