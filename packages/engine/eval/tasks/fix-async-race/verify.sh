#!/usr/bin/env bash
set -euo pipefail
node --input-type=module -e "
import assert from 'node:assert/strict';
import { runBounded } from './queue.mjs';
let active = 0, maxActive = 0;
const delays = [40, 5, 30, 10, 20, 1];
const out = await runBounded(delays, 2, async (ms) => {
  active++;
  maxActive = Math.max(maxActive, active);
  await new Promise((r) => setTimeout(r, ms));
  active--;
  return ms * 2;
});
assert.deepEqual(out, delays.map((d) => d * 2));
assert.ok(maxActive <= 2, 'concurrency limit violated: ' + maxActive);
assert.deepEqual(await runBounded([], 3, async (x) => x), []);
let failed = false;
try {
  await runBounded([1, 2, 3], 2, async (x) => { if (x === 2) throw new Error('boom'); return x; });
} catch (e) {
  failed = e.message === 'boom';
}
assert.ok(failed, 'expected worker error to reject');
"
