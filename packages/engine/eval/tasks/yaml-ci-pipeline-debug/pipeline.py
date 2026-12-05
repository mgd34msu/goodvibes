from typing import Any, Dict, List


def expand_pipeline(yaml_text: str) -> List[Dict[str, Any]]:
    # Buggy stub parser that fails to handle nesting, matrix expansion, or validation.
    jobs: List[Dict[str, Any]] = []
    for line in yaml_text.splitlines():
        stripped = line.strip()
        if stripped.endswith(":") and stripped[:-1] not in ("defaults", "env", "stages", "needs", "matrix"):
            jobs.append({"id": stripped[:-1], "stage": stripped[:-1], "env": {}, "needs": []})
    return jobs
