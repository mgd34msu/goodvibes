from typing import Dict, List, Sequence


class CycleError(ValueError):
    def __init__(self, cycle: List[str]) -> None:
        self.cycle = cycle
        super().__init__(f"Cycle detected: {' -> '.join(cycle)}")


def resolve_order(deps: Dict[str, Sequence[str]]) -> List[str]:
    visited = set()
    order: List[str] = []

    def dfs(node: str) -> None:
        if node in visited:
            return
        visited.add(node)
        for req in deps.get(node, ()):
            dfs(req)
        order.append(node)

    for n in deps:
        dfs(n)
    return order
