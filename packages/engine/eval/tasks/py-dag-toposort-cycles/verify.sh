#!/usr/bin/env bash
set -euo pipefail
PYTHONDONTWRITEBYTECODE=1 python3 - <<'PY'
from graph import CycleError, resolve_order

# 1. Implicit leaf prereq + lexicographically smallest tie-breaking
deps = {
    "app": ["ui", "api"],
    "ui": ["core"],
    "api": ["core", "db"],
    "lint": [],
}
order = resolve_order(deps)
assert order == ["core", "db", "api", "lint", "ui", "app"], f"unexpected order: {order}"

# 2. Cycle detection with exact closed cycle path
cyclic = {
    "a": ["b"],
    "b": ["c"],
    "c": ["a"],
    "d": ["a"],
}
try:
    resolve_order(cyclic)
    raise AssertionError("expected CycleError")
except CycleError as err:
    cyc = err.cycle
    assert len(cyc) >= 4 and cyc[0] == cyc[-1], f"invalid cycle path: {cyc}"
    assert set(cyc[:-1]) == {"a", "b", "c"}, f"wrong cycle members: {cyc}"

# 3. Self-loop detection
try:
    resolve_order({"self": ["self"]})
    raise AssertionError("expected CycleError for self-loop")
except CycleError as err:
    assert err.cycle == ["self", "self"], f"bad self-loop cycle: {err.cycle}"
PY
