#!/usr/bin/env python3
"""Discover and run the Python bridge test suite with unittest."""

from __future__ import annotations

import os
import sys
import unittest
import subprocess

HERE = os.path.dirname(os.path.abspath(__file__))
ROOT = os.path.abspath(os.path.join(HERE, "..", ".."))
sys.path.insert(0, HERE)
sys.path.insert(0, os.path.join(ROOT, "server", "bridge"))


def main() -> int:
    selected = os.environ.get("MINI_SWE_PYTHON")
    if not selected:
        for candidate in (os.path.join(ROOT, ".venv", "bin", "python"), os.path.expanduser("~/.local/mini-swe/bin/python")):
            if os.path.exists(candidate):
                selected = candidate
                break
    if selected and os.path.abspath(selected) != os.path.abspath(sys.executable):
        env = {**os.environ, "MINI_SWE_PYTHON": selected}
        completed = subprocess.run([selected, os.path.abspath(__file__), *sys.argv[1:]], env=env)
        return completed.returncode
    suite = unittest.defaultTestLoader.discover(HERE, pattern="test_*.py", top_level_dir=HERE)
    result = unittest.TextTestRunner(verbosity=2).run(suite)
    return 0 if result.wasSuccessful() else 1


if __name__ == "__main__":
    sys.exit(main())
