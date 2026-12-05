#!/usr/bin/env bash
set -euo pipefail
PYTHONDONTWRITEBYTECODE=1 python3 - <<'PY'
import math
from rollup import rollup_hourly

events = [
    ("2026-03-01T14:15:00+02:00", 10.0),  # 12:15Z -> 12:00Z
    ("2026-03-01T12:45:00Z", 5.5),        # 12:45Z -> 12:00Z
    ("2026-03-01T10:30:00-04:00", 7.0),   # 14:30Z -> 14:00Z
    ("2026-03-01T12:50:00Z", float("nan")),
    ("2026-03-01T12:55:00Z", float("inf")),
]

no_gaps = rollup_hourly(events, fill_gaps=False)
assert no_gaps == [
    ("2026-03-01T12:00:00Z", 15.5),
    ("2026-03-01T14:00:00Z", 7.0),
], f"unexpected no_gaps: {no_gaps}"

with_gaps = rollup_hourly(events, fill_gaps=True)
assert with_gaps == [
    ("2026-03-01T12:00:00Z", 15.5),
    ("2026-03-01T13:00:00Z", 0.0),
    ("2026-03-01T14:00:00Z", 7.0),
], f"unexpected with_gaps: {with_gaps}"

assert rollup_hourly([], fill_gaps=True) == []
PY
