#!/usr/bin/env bash
set -euo pipefail
bun -e '
import assert from "node:assert/strict";
import { TaggedCache } from "./cache.ts";
import { ItemRepository } from "./repo.ts";

// 1. Overwriting a key with new tags must clear old tag membership
const c = new TaggedCache<string>();
c.set("k1", "v1", ["old", "shared"]);
c.set("k1", "v2", ["new", "shared"]);
assert.equal(c.invalidateTag("old"), 0, "stale tag should no longer reference overwritten key");
assert.equal(c.get("k1"), "v2", "overwritten key must survive invalidation of removed tag");
assert.equal(c.invalidateTag("new"), 1);
assert.equal(c.get("k1"), undefined);
assert.equal(c.invalidateTag("shared"), 0, "evicted key must be removed from other tags too");

// 2. Repository category move must invalidate both old and new category lists
const repo = new ItemRepository([
  { id: "1", name: "Widget", category: "tools" },
  { id: "2", name: "Gadget", category: "electronics" },
]);
assert.equal(repo.listByCategory("tools").length, 1);
assert.equal(repo.listByCategory("electronics").length, 1);
assert.equal(repo.getById("1")?.category, "tools");

repo.update("1", { category: "electronics" });

assert.deepEqual(repo.listByCategory("tools").map((x) => x.id), [], "old category list returned stale item");
assert.deepEqual(repo.listByCategory("electronics").map((x) => x.id).sort(), ["1", "2"], "new category list missed moved item");
assert.equal(repo.getById("1")?.category, "electronics");
'
