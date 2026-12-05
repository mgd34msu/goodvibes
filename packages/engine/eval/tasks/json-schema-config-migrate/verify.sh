#!/usr/bin/env bash
set -euo pipefail
bun -e '
import assert from "node:assert/strict";
import { migrateConfig } from "./migrate.ts";

// 1. v1 -> v3 full upgrade + preserve unknown extensions + immutability
const v1 = Object.freeze({
  version: 1,
  host: "api.example.test",
  port: 9000,
  timeoutSec: 15,
  retries: 4,
  logLevel: "WARN",
  x_region: "us-east",
});
const m1 = migrateConfig(v1);
assert.deepEqual(m1, {
  version: 3,
  server: { host: "api.example.test", port: 9000 },
  timeoutMs: 15000,
  retry: { maxAttempts: 4, backoffMs: 250 },
  logLevel: "warn",
  x_region: "us-east",
});

// 2. v2 -> v3 upgrade with default port/logLevel and preserved extension
const v2 = {
  version: 2,
  server: { host: "localhost", port: 3000 },
  timeoutMs: 5000,
  retries: 2,
  logLevel: "DEBUG",
  x_feature: { enabled: true },
};
const m2 = migrateConfig(v2);
assert.deepEqual(m2, {
  version: 3,
  server: { host: "localhost", port: 3000 },
  timeoutMs: 5000,
  retry: { maxAttempts: 2, backoffMs: 250 },
  logLevel: "debug",
  x_feature: { enabled: true },
});
// Verify non-mutation of input
assert.equal(v2.version, 2);

// 3. v3 passthrough returns a shallow/deep copy normalized without mutating input
const v3 = {
  version: 3,
  server: { host: "0.0.0.0", port: 443 },
  timeoutMs: 1000,
  retry: { maxAttempts: 3, backoffMs: 100 },
  logLevel: "INFO",
};
const m3 = migrateConfig(v3);
assert.equal(m3.logLevel, "info");
assert.notEqual(m3, v3);

// 4. Reject invalid version / port / timeout
assert.throws(() => migrateConfig({ version: 99 }));
assert.throws(() => migrateConfig({ version: 1, host: "x", port: 70000, timeoutSec: 5 }));
assert.throws(() => migrateConfig({ version: 1, host: "x", port: 80, timeoutSec: -1 }));
'
