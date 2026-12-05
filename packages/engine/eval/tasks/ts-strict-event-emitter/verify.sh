#!/usr/bin/env bash
set -euo pipefail
bun -e '
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { TypedEmitter } from "./emitter.ts";

const src = readFileSync("./emitter.ts", "utf-8");
const stripped = src.replace(
  /"(?:\\.|[^"\\])*"|\x27(?:\\.|[^\x27\\])*\x27|\/\*[\s\S]*?\*\/|\/\/[^\n]*/g,
  (m) => (m.startsWith("//") || m.startsWith("/*")) ? " " : "\"\"",
);
assert.ok(
  !/(?:(?::|=>|=|\bas\b|\bsatisfies\b|[<|&,(\[])\s*any\b|\bany\s*(?:\[|>))/.test(stripped),
  "emitter.ts must not use any",
);

type Ev = { ping: number; msg: string };
const bus = new TypedEmitter<Ev>();

// 1. Re-entrant once() must only fire once
let onceCalls = 0;
bus.once("ping", (n) => {
  onceCalls += 1;
  if (n === 1) bus.emit("ping", 2);
});
bus.emit("ping", 1);
assert.equal(onceCalls, 1, "once listener fired more than once on re-entrant emit");
assert.equal(bus.listenerCount("ping"), 0, "once listener count should be 0 after firing");

// 2. Removing self during emit must not skip subsequent listeners
const seen: string[] = [];
const unsubA = bus.on("msg", (m) => {
  seen.push("A:" + m);
  unsubA();
});
bus.on("msg", (m) => {
  seen.push("B:" + m);
});
bus.on("msg", (m) => {
  seen.push("C:" + m);
});
bus.emit("msg", "hi");
assert.deepEqual(seen, ["A:hi", "B:hi", "C:hi"], "removing A skipped B");
assert.equal(bus.listenerCount("msg"), 2);

// 3. Removing a later listener during emit prevents it from firing in the same cycle
const seen2: string[] = [];
let unsubLater: (() => void) | undefined;
bus.on("ping", () => {
  seen2.push("first");
  unsubLater?.();
});
unsubLater = bus.on("ping", () => {
  seen2.push("removed");
});
bus.on("ping", () => {
  seen2.push("last");
});
bus.emit("ping", 9);
assert.deepEqual(seen2, ["first", "last"], "removed listener should not fire later in same emit");
'
