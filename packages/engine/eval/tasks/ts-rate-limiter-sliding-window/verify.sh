#!/usr/bin/env bash
set -euo pipefail
bun -e '
import assert from "node:assert/strict";
import { SlidingWindowLimiter } from "./limiter.ts";

const lim = new SlidingWindowLimiter(2, 1000);

// 1. Basic limit enforcement: max 2 per 1000ms
assert.deepEqual(lim.allow("u1", 1000), { allowed: true, remaining: 1, retryAfterMs: 0 });
assert.deepEqual(lim.allow("u1", 1200), { allowed: true, remaining: 0, retryAfterMs: 0 });
// 3rd request at t=1300 must be rejected, oldest hit at 1000 expires at 2000 -> retryAfterMs = 700
assert.deepEqual(lim.allow("u1", 1300), { allowed: false, remaining: 0, retryAfterMs: 700 });

// 2. Boundary expiration: at t=2000, hit at 1000 is expired (now - window = 1000, strictly > cutoff)
assert.deepEqual(lim.allow("u1", 2000), { allowed: true, remaining: 0, retryAfterMs: 0 });

// 3. Clock skew backwards (t=1500 < last seen 2000) must clamp to 2000 and still reject (hits at 1200, 2000)
const skewed = lim.allow("u1", 1500);
assert.equal(skewed.allowed, false);
assert.equal(skewed.retryAfterMs, 200);

// 4. Separate keys are isolated
assert.deepEqual(lim.allow("u2", 1300), { allowed: true, remaining: 1, retryAfterMs: 0 });
'
