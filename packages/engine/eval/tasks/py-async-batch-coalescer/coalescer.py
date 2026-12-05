import asyncio
from typing import Awaitable, Callable, Dict, List, TypeVar

T = TypeVar("T")


class AsyncBatchCoalescer:
    def __init__(self, loader: Callable[[List[str]], Awaitable[Dict[str, T]]]) -> None:
        self._loader = loader
        self._pending: Dict[str, asyncio.Future[T]] = {}
        self._scheduled = False

    async def get(self, key: str) -> T:
        if key not in self._pending:
            loop = asyncio.get_running_loop()
            self._pending[key] = loop.create_future()
        if not self._scheduled:
            self._scheduled = True
            asyncio.get_running_loop().call_soon(lambda: asyncio.create_task(self._flush()))
        return await self._pending[key]

    async def _flush(self) -> None:
        keys = list(self._pending.keys())
        results = await self._loader(keys)
        for k, v in results.items():
            if k in self._pending and not self._pending[k].done():
                self._pending[k].set_result(v)
