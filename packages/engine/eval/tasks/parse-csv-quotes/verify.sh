#!/usr/bin/env bash
set -euo pipefail
node --input-type=module -e '
import assert from "node:assert/strict";
import { parseCsv } from "./csv.mjs";
const input = "name,note,city\r\n\"Ada, \"\"Lovelace\"\"\",\"line1\nline2\",London\r\nGrace,simple,\"New York\"";
assert.deepEqual(parseCsv(input), [
  ["name", "note", "city"],
  ["Ada, \"Lovelace\"", "line1\nline2", "London"],
  ["Grace", "simple", "New York"],
]);
'
