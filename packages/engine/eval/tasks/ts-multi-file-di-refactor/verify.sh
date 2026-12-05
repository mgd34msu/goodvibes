#!/usr/bin/env bash
set -euo pipefail
bun -e '
import assert from "node:assert/strict";
import { MemoryAccountStore, type AccountStore } from "./store.ts";
import { AccountService } from "./service.ts";

const store = new MemoryAccountStore({ alice: 1000, bob: 250 });
const svc = new AccountService(store);

// Invalid amount
for (const bad of [0, -50, 12.5, Number.NaN]) {
  const r = svc.transfer("alice", "bob", bad);
  assert.equal(r.ok, false);
  if (!r.ok) assert.equal(r.error.code, "INVALID_AMOUNT");
}

// Same account
const same = svc.transfer("alice", "alice", 100);
assert.equal(same.ok, false);
if (!same.ok) assert.equal(same.error.code, "SAME_ACCOUNT");

// Missing account
const missing = svc.transfer("alice", "charlie", 100);
assert.equal(missing.ok, false);
if (!missing.ok) assert.equal(missing.error.code, "NOT_FOUND");

// Insufficient funds
const broke = svc.transfer("bob", "alice", 500);
assert.equal(broke.ok, false);
if (!broke.ok) assert.equal(broke.error.code, "INSUFFICIENT_FUNDS");

// Valid transfer
const ok = svc.transfer("alice", "bob", 400);
assert.equal(ok.ok, true);
if (ok.ok) {
  assert.deepEqual(ok.value, {
    fromId: "alice",
    toId: "bob",
    amountCents: 400,
    fromBalanceCents: 600,
    toBalanceCents: 650,
  });
}

// Atomic rollback if second write throws
const base = new MemoryAccountStore({ a: 500, b: 100 });
const flaky: AccountStore = {
  getBalance: (id) => base.getBalance(id),
  setBalance: (id, cents) => {
    if (id === "b") throw new Error("disk full");
    base.setBalance(id, cents);
  },
};
const flakySvc = new AccountService(flaky);
const failed = flakySvc.transfer("a", "b", 200);
assert.equal(failed.ok, false);
if (!failed.ok) assert.equal(failed.error.code, "STORAGE_ERROR");
assert.equal(base.getBalance("a"), 500, "debit must be rolled back when credit throws");
assert.equal(base.getBalance("b"), 100);
'
