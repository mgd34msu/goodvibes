#!/usr/bin/env bash
set -euo pipefail
node --input-type=module -e '
import assert from "node:assert/strict";
import { globMatch } from "./glob.mjs";
assert.equal(globMatch("src/*.ts", "src/index.ts"), true);
assert.equal(globMatch("src/*.ts", "src/a/index.ts"), false);
assert.equal(globMatch("src/**/*.ts", "src/index.ts"), true);
assert.equal(globMatch("src/**/*.ts", "src/a/b/index.ts"), true);
assert.equal(globMatch("file?.{js,ts}", "file1.ts"), true);
assert.equal(globMatch("file?.{js,ts}", "file1.py"), false);
assert.equal(globMatch("a+b(1).txt", "a+b(1).txt"), true);
assert.equal(globMatch("a+b(1).txt", "aaab1xtxt"), false);
'
