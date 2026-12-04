#!/usr/bin/env bash
set -euo pipefail
test -f summarize.mjs
node summarize.mjs
test -f summary.json
node --input-type=module -e '
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
const s = JSON.parse(readFileSync("./summary.json", "utf8"));
assert.equal(s.total, 10);
assert.equal(s.errorCount, 3);
assert.ok(Math.abs(s.errorRate - 0.3) < 1e-6);
assert.ok(s.p50Ms >= 30 && s.p50Ms <= 40, "unexpected p50: " + s.p50Ms);
assert.ok(s.p95Ms >= 300 && s.p95Ms <= 400, "unexpected p95: " + s.p95Ms);
assert.deepEqual(s.topEndpoints, [
  { endpoint: "/api/items", count: 4 },
  { endpoint: "/api/auth", count: 2 },
  { endpoint: "/api/users", count: 2 },
]);
'
