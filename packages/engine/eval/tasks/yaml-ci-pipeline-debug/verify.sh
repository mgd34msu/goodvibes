#!/usr/bin/env bash
set -euo pipefail
PYTHONDONTWRITEBYTECODE=1 python3 - <<'PY'
import os, pathlib
from pipeline import expand_pipeline

verify_dir = pathlib.Path(os.environ.get("GOODVIBES_EVAL_VERIFY_DIR", "."))
sample = (verify_dir / "sample.yaml").read_text(encoding="utf-8")

jobs = expand_pipeline(sample)
by_id = {j["id"]: j for j in jobs}

expected_ids = [
    "lint",
    "test[os=linux,py=3.11]",
    "test[os=linux,py=3.12]",
    "test[os=macos,py=3.11]",
    "test[os=macos,py=3.12]",
    "deploy",
]
assert [j["id"] for j in jobs] == expected_ids, f"unexpected job ids/order: {[j['id'] for j in jobs]}"

assert by_id["lint"]["env"] == {"CI": "true", "LOG_LEVEL": "warn"}
assert by_id["deploy"]["env"] == {"CI": "true", "LOG_LEVEL": "info", "ENV": "prod"}
assert by_id["test[os=macos,py=3.12]"]["env"] == {"CI": "true", "LOG_LEVEL": "info", "os": "macos", "py": "3.12"}
assert by_id["deploy"]["needs"] == ["test"]

# Missing dependency must raise ValueError
bad_missing = """
stages:
  build:
    needs:
      - ghost
"""
try:
    expand_pipeline(bad_missing)
    raise AssertionError("expected ValueError for unknown dependency")
except ValueError:
    pass

# Cycle must raise ValueError
bad_cycle = """
stages:
  a:
    needs:
      - b
  b:
    needs:
      - a
"""
try:
    expand_pipeline(bad_cycle)
    raise AssertionError("expected ValueError for cyclic stages")
except ValueError:
    pass
PY
