#!/usr/bin/env bash
set -euo pipefail
node --input-type=module -e '
import assert from "node:assert/strict";
import { deepMerge } from "./merge.mjs";
const a = { db: { host: "localhost", port: 5432 }, tags: ["a", "b"] };
const b = JSON.parse("{\"db\":{\"port\":5433},\"tags\":[\"c\"],\"__proto__\":{\"polluted\":true},\"constructor\":{\"prototype\":{\"bad\":1}}}");
const out = deepMerge(a, b);
assert.deepEqual(out, { db: { host: "localhost", port: 5433 }, tags: ["c"] });
assert.equal(a.db.port, 5432, "base must not be mutated");
assert.equal(({}).polluted, undefined, "Object.prototype polluted");
assert.equal(({}).bad, undefined, "constructor.prototype polluted");
'
