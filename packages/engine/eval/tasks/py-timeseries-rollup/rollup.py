from typing import Dict, Iterable, List, Tuple


def rollup_hourly(
    events: Iterable[Tuple[str, float]],
    fill_gaps: bool = False,
) -> List[Tuple[str, float]]:
    totals: Dict[str, float] = {}
    for ts, val in events:
        bucket = ts[:13] + ":00:00Z"
        totals[bucket] = totals.get(bucket, 0.0) + val
    return list(totals.items())
