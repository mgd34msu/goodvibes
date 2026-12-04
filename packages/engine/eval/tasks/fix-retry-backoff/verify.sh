#!/usr/bin/env bash
set -euo pipefail
node --input-type=module -e '
import assert from "node:assert/strict";
import { retryAsync } from "./retry.mjs";
let calls = 0;
await assert.rejects(() => retryAsync(async () => {
  calls++;
  const e = new Error("fatal"); e.retryable = false; throw e;
}, { maxAttempts: 4, baseDelayMs: 5 }));
assert.equal(calls, 1, "non-retryable error should not retry");

const ac = new AbortController();
setTimeout(() => ac.abort(new Error("cancelled")), 25);
const t0 = Date.now();
await assert.rejects(() => retryAsync(async () => {
  const e = new Error("wait"); e.retryAfterMs = 5000; throw e;
}, { maxAttempts: 3, baseDelayMs: 1000, maxDelayMs: 5000, signal: ac.signal }));
assert.ok(Date.now() - t0 < 500, "abort must interrupt backoff delay promptly");

let okCalls = 0;
const val = await retryAsync(async () => {
  okCalls++;
  if (okCalls < 3) throw new Error("temp");
  return "done";
}, { maxAttempts: 3, baseDelayMs: 5, maxDelayMs: 20 });
assert.equal(val, "done");
assert.equal(okCalls, 3);
'
