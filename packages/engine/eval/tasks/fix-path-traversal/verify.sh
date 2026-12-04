#!/usr/bin/env bash
set -euo pipefail
node --input-type=module -e '
import assert from "node:assert/strict";
import { safeJoin } from "./safe-join.mjs";
assert.equal(safeJoin("/srv/app", "public/index.html"), "/srv/app/public/index.html");
assert.equal(safeJoin("/srv/app", "."), "/srv/app");
assert.throws(() => safeJoin("/srv/app", "../app-evil/secret.txt"));
assert.throws(() => safeJoin("/srv/app", "/etc/passwd"));
assert.throws(() => safeJoin("/srv/app", "a\0b"));
assert.throws(() => safeJoin("/srv/app", "a/../../etc/hosts"));
'
