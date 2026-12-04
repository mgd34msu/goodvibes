#!/usr/bin/env bash
set -euo pipefail
node --input-type=module <<'EOF'
import assert from "node:assert/strict";
import { buildUserQuery } from "./query.mjs";

const payload = "admin' OR 1=1 --";
const res = buildUserQuery({ role: payload, email: "a@b.com", sortBy: "email" });
assert.ok(!res.sql.includes(payload), "SQL must not interpolate values");
assert.ok(res.sql.includes("$1") && res.sql.includes("$2"), "expected positional placeholders");
assert.deepEqual(res.params, [payload, "a@b.com"]);
assert.throws(() => buildUserQuery({ sortBy: "id; DROP TABLE users" }));
EOF
