#!/usr/bin/env bash
set -euo pipefail
node --input-type=module -e '
import assert from "node:assert/strict";
import { normalizeUser } from "./types.mjs";
import { formatDisplayName } from "./format.mjs";
import { createUserPayload } from "./api.mjs";
assert.deepEqual(normalizeUser({ id: 1, fullName: "Ada Lovelace" }), { id: 1, firstName: "Ada", lastName: "Lovelace" });
assert.deepEqual(normalizeUser({ id: 2, firstName: "Grace", lastName: "Hopper" }), { id: 2, firstName: "Grace", lastName: "Hopper" });
assert.equal(formatDisplayName({ firstName: "Alan", lastName: "Turing" }), "Alan Turing");
assert.deepEqual(createUserPayload({ id: 3, fullName: "Linus Torvalds" }), { id: 3, firstName: "Linus", lastName: "Torvalds", display: "Linus Torvalds" });
'
