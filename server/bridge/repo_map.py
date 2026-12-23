"""Bounded repository map built once per session before the first model token."""

from __future__ import annotations

import ast
import json
import os
import re
import stat
import time
from typing import Any

REPO_MAP_SKIP_DIRS = frozenset(
    {
        ".git", "node_modules", "dist", "build", "coverage", "vendor", "__pycache__",
        ".venv", "venv", ".next", ".turbo", ".svelte-kit", "target", ".mypy_cache",
        ".pytest_cache", ".ruff_cache", ".tox", ".dart_tool", "Pods",
    }
)
REPO_MAP_CODE_SUFFIXES = frozenset(
    {".py", ".ts", ".tsx", ".mts", ".cts", ".js", ".jsx", ".mjs", ".cjs", ".go", ".rs", ".rb", ".sh"}
)
REPO_MAP_MAX_BYTES = 400_000
REPO_MAP_NOT_METHODS = frozenset(
    {
        "return", "if", "for", "while", "switch", "catch", "typeof", "new", "await", "else",
        "do", "try", "function", "super", "throw", "delete", "void", "yield", "case",
    }
)
REPO_MAP_DECL = re.compile(
    r"^(export\s+)?(?:default\s+)?(?:declare\s+)?(?:abstract\s+)?(?:async\s+)?"
    r"(function|class|interface|type|enum|const|let|namespace)\s+([A-Za-z_$][\w$]*)"
)
REPO_MAP_METHOD = re.compile(
    r"^  (?:public\s+|private\s+|protected\s+|readonly\s+|static\s+|async\s+|get\s+|set\s+)*"
    r"([A-Za-z_$][\w$]*)\s*(?:<[^>]*>)?\s*\([^)]*\)\s*(?::\s*[^{=]+)?\{"
)
REPO_MAP_TEST_CALL = re.compile(r"^\s*(?:await\s+)?(?:test|it|describe)\s*\(\s*[\"'`]([^\"'`]{1,90})")


def repo_map_enabled(options: dict[str, Any]) -> bool:
    """`repoMap` is on unless the option explicitly disables it; `auto` and `on` are the same."""
    return str(options.get("repoMap") or "auto").strip().lower() not in {"off", "none", "false", "0", "no"}


def repo_map(
    root: str, *, budget: int = 12_000, seconds: float = 3.0, max_files: int = 2_000
) -> str:
    """A file-tree and API summary of `root`, capped in size and time. Never raises,
    never opens a body, and returns "" when the tree holds too little code to be useful."""
    deadline = time.monotonic() + seconds
    root = os.path.abspath(root)
    files: list[str] = []
    try:
        for directory, dirnames, filenames in os.walk(root, followlinks=False):
            kept_dirs: list[str] = []
            for name in sorted(dirnames):
                if name in REPO_MAP_SKIP_DIRS or name.startswith("."):
                    continue
                try:
                    info = os.lstat(os.path.join(directory, name))
                except OSError:
                    continue
                if stat.S_ISDIR(info.st_mode):
                    kept_dirs.append(name)
            dirnames[:] = kept_dirs
            for name in sorted(filenames):
                if name.startswith(".") or os.path.splitext(name)[1] not in REPO_MAP_CODE_SUFFIXES:
                    continue
                if time.monotonic() > deadline:
                    break
                path = os.path.join(directory, name)
                try:
                    info = os.lstat(path)
                except OSError:
                    continue
                # lstat regular files only: symlinks, FIFOs and devices are skipped.
                if not stat.S_ISREG(info.st_mode) or info.st_size > REPO_MAP_MAX_BYTES:
                    continue
                files.append(os.path.relpath(path, root))
                if len(files) >= max_files:
                    break
            if len(files) >= max_files or time.monotonic() > deadline:
                break
    except OSError:
        return ""

    tree: list[str] = []
    generated: list[str] = []
    tests: list[tuple[str, list[str]]] = []
    api: list[str] = []
    total_lines = 0
    for relative in files:
        if time.monotonic() > deadline:
            break
        text = _repo_map_read(os.path.join(root, relative), root=root, deadline=deadline)
        if time.monotonic() > deadline:
            break
        if text is None:
            continue
        line_count = text.count("\n") + 1
        total_lines += line_count
        tree.append(f"{relative}  {line_count}")
        suffix = os.path.splitext(relative)[1]
        symbols, test_names = _python_symbols(text) if suffix == ".py" else _script_symbols(text)
        if _repo_map_generated(text):
            generated.append(relative)
        if test_names:
            tests.append((relative, test_names))
        if symbols:
            api.append(relative)
            api.extend(symbols)

    if len(tree) < 3 or total_lines < 120:
        return ""

    parts = [
        f"Project root: {root} (this is your working directory)",
        f"{len(tree)} code files, {total_lines} lines.",
        "",
        "## Files (lines)",
    ]
    parts.extend(tree)
    if generated:
        parts += ["", "## Generated - regenerate, never hand-edit", ", ".join(generated)]
    scripts = _repo_map_scripts(root, deadline=deadline)
    if scripts:
        parts += ["", "## Commands that check work here", "; ".join(scripts)]
    if tests:
        parts += ["", "## Tests already declared"]
        parts.extend(f"{relative}: {', '.join(names)[:300]}" for relative, names in tests)
    parts += ["", "## API summary (line numbers are exact)"] + api

    text = "\n".join(parts)
    if len(text) > budget:
        text = text[:budget].rsplit("\n", 1)[0] + "\n… (map truncated)"
    return text


def _repo_map_read(
    path: str,
    *,
    root: str | None = None,
    deadline: float | None = None,
) -> str | None:
    """Bounded read of a regular file inside root; never follows symlinks or blocks on FIFOs."""
    if deadline is not None and time.monotonic() > deadline:
        return None
    flags = os.O_RDONLY
    if hasattr(os, "O_NOFOLLOW"):
        flags |= os.O_NOFOLLOW
    if hasattr(os, "O_NONBLOCK"):
        flags |= os.O_NONBLOCK
    try:
        if root is not None:
            real_root = os.path.realpath(root)
            real_path = os.path.realpath(path)
            try:
                if os.path.commonpath([real_root, real_path]) != real_root:
                    return None
            except ValueError:
                return None
            info = os.lstat(path)
            if not stat.S_ISREG(info.st_mode) or info.st_size > REPO_MAP_MAX_BYTES:
                return None
        fd = os.open(path, flags)
    except OSError:
        return None
    try:
        try:
            info = os.fstat(fd)
        except OSError:
            return None
        if not stat.S_ISREG(info.st_mode):
            return None
        chunks: list[bytes] = []
        total = 0
        while total < REPO_MAP_MAX_BYTES:
            if deadline is not None and time.monotonic() > deadline:
                return None
            try:
                chunk = os.read(fd, min(65536, REPO_MAP_MAX_BYTES - total))
            except OSError:
                return None
            if not chunk:
                break
            chunks.append(chunk)
            total += len(chunk)
        if deadline is not None and time.monotonic() > deadline:
            return None
        return b"".join(chunks).decode("utf-8", errors="replace")
    finally:
        try:
            os.close(fd)
        except OSError:
            pass


def _repo_map_generated(text: str) -> bool:
    head = "\n".join(text.splitlines()[:3]).lower()
    return "generated by" in head or ("generated" in head and "do not edit" in head)


def _repo_map_scripts(root: str, deadline: float | None = None) -> list[str]:
    package = _repo_map_read(os.path.join(root, "package.json"), root=root, deadline=deadline)
    if package is None:
        return []
    try:
        scripts = json.loads(package).get("scripts") or {}
    except (ValueError, AttributeError):
        return []
    return [f"npm run {name}" for name in sorted(scripts) if isinstance(name, str)]


def _python_symbols(text: str) -> tuple[list[str], list[str]]:
    try:
        tree = ast.parse(text)
    except SyntaxError:
        return [], []
    symbols: list[str] = []
    tests: list[str] = []
    docstring = ast.get_docstring(tree)
    if docstring:
        symbols.append(f"  doc: {docstring.strip().splitlines()[0][:110]}")
    for node in tree.body:
        if isinstance(node, (ast.FunctionDef, ast.AsyncFunctionDef)):
            arguments = ", ".join(argument.arg for argument in node.args.args)
            symbols.append(f"  L{node.lineno} def {node.name}({arguments})")
            if node.name.startswith("test_"):
                tests.append(node.name)
        elif isinstance(node, ast.ClassDef):
            symbols.append(f"  L{node.lineno} class {node.name}")
            for child in node.body:
                if isinstance(child, (ast.FunctionDef, ast.AsyncFunctionDef)):
                    arguments = ", ".join(argument.arg for argument in child.args.args)
                    symbols.append(f"    L{child.lineno} {child.name}({arguments})")
        elif isinstance(node, ast.Assign):
            names = [target.id for target in node.targets if isinstance(target, ast.Name)]
            if names and all(name.isupper() for name in names):
                symbols.append(f"  L{node.lineno} {', '.join(names)} = …")
    return symbols, tests


def _script_symbols(text: str) -> tuple[list[str], list[str]]:
    symbols: list[str] = []
    tests: list[str] = []
    for number, line in enumerate(text.splitlines(), 1):
        match = REPO_MAP_DECL.match(line)
        if match:
            exported = "export " if match.group(1) else ""
            symbols.append(f"  L{number} {exported}{match.group(2)} {match.group(3)}")
            continue
        method = REPO_MAP_METHOD.match(line)
        if method and method.group(1) not in REPO_MAP_NOT_METHODS:
            symbols.append(f"    L{number} {method.group(1)}()")
        called = REPO_MAP_TEST_CALL.match(line)
        if called:
            tests.append(called.group(1))
    return symbols, tests
