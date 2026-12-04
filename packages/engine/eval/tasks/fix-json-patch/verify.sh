#!/usr/bin/env bash
set -euo pipefail
node --input-type=module -e '
import assert from "node:assert/strict";
import { applyJsonPatch } from "./patch.mjs";
const orig = { list: ["a", "c"], meta: { "a/b": 1, "x~y": 2 }, oldKey: 9 };
const out = applyJsonPatch(orig, [
  { op: "add", path: "/list/1", value: "b" },
  { op: "add", path: "/list/-", value: "d" },
  { op: "replace", path: "/meta/a~1b", value: 10 },
  { op: "remove", path: "/meta/x~0y" },
  { op: "move", from: "/oldKey", path: "/newKey" },
]);
assert.deepEqual(out, { list: ["a", "b", "c", "d"], meta: { "a/b": 10 }, newKey: 9 });
assert.deepEqual(orig.list, ["a", "c"], "must not mutate input doc");
'
