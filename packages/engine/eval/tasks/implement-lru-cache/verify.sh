#!/usr/bin/env bash
set -euo pipefail
node --input-type=module -e '
import assert from "node:assert/strict";
import { LruCache } from "./lru.mjs";
const c = new LruCache(2);
c.set("a", 1);
c.set("b", 2);
assert.equal(c.get("a"), 1);
c.set("c", 3);
assert.equal(c.get("b"), undefined);
assert.equal(c.get("a"), 1);
assert.equal(c.get("c"), 3);
assert.equal(c.size, 2);
c.set("t", 99, 25);
await new Promise((r) => setTimeout(r, 40));
assert.equal(c.get("t"), undefined);
'
