#!/usr/bin/env bash
set -euo pipefail
node --input-type=module -e '
import assert from "node:assert/strict";
import { dedupeNdjson } from "./dedupe.mjs";
const input = [
  JSON.stringify({ id: "a", v: 1, label: "café" }),
  "",
  JSON.stringify({ id: "b", v: 2, label: "🚀" }),
  JSON.stringify({ id: "a", v: 99, label: "dup" }),
  JSON.stringify({ id: "c", v: 3, label: "日本語" }),
].join("\n");
const out = dedupeNdjson(input, "id");
assert.ok(out.endsWith("\n"));
const rows = out.trim().split("\n").map((l) => JSON.parse(l));
assert.deepEqual(rows, [
  { id: "a", v: 1, label: "café" },
  { id: "b", v: 2, label: "🚀" },
  { id: "c", v: 3, label: "日本語" },
]);
'
