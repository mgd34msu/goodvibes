#!/usr/bin/env bash
set -euo pipefail
PYTHONDONTWRITEBYTECODE=1 python3 - <<'PY'
import asyncio
from coalescer import AsyncBatchCoalescer

async def main() -> None:
    calls: list[list[str]] = []
    fail_once = {"flag": True}

    async def loader(keys: list[str]) -> dict[str, str]:
        calls.append(sorted(keys))
        await asyncio.sleep(0)
        if "boom" in keys:
            raise RuntimeError("backend down")
        return {k: f"val:{k}:{len(calls)}" for k in keys if k != "missing"}

    c = AsyncBatchCoalescer(loader)

    # 1. Coalesce concurrent requests including duplicate keys
    res = await asyncio.gather(c.get("a"), c.get("b"), c.get("a"))
    assert res == ["val:a:1", "val:b:1", "val:a:1"], f"unexpected batch 1: {res}"
    assert calls == [["a", "b"]], f"expected 1 deduplicated batch, got {calls}"

    # 2. Subsequent call triggers a fresh batch (no stale future reuse)
    fresh = await c.get("a")
    assert fresh == "val:a:2", f"stale value reused: {fresh}"
    assert len(calls) == 2

    # 3. Missing key raises KeyError without hanging other keys in the same batch
    t_ok = asyncio.create_task(c.get("x"))
    t_miss = asyncio.create_task(c.get("missing"))
    assert await t_ok == "val:x:3"
    try:
        await asyncio.wait_for(t_miss, timeout=1.0)
        raise AssertionError("expected KeyError for missing key")
    except KeyError:
        pass

    # 4. Loader exception propagates cleanly and does not poison subsequent batches
    try:
        await asyncio.wait_for(c.get("boom"), timeout=1.0)
        raise AssertionError("expected RuntimeError")
    except RuntimeError as exc:
        assert "backend down" in str(exc)

    after = await asyncio.wait_for(c.get("z"), timeout=1.0)
    assert after == "val:z:5", f"coalescer poisoned after error: {after}"

asyncio.run(main())
PY
