// Price protection of your own: typed, bounded, and kept per market.

import assert from "node:assert/strict";
import { test } from "node:test";

import { parseSlippage, slippageText, storedSlippage, storeSlippage } from "../src/slippage.ts";

test("a typed price protection: a percentage from 0.1% to 10%, as basis points", () => {
  assert.deepEqual(parseSlippage("1.5"), { bps: 150 });
  assert.deepEqual(parseSlippage(" 0.25% "), { bps: 25 });
  assert.deepEqual(parseSlippage("5"), { bps: 500 });
  assert.deepEqual(parseSlippage("0.05"), { problem: "At least 0.1%: less rarely fills." });
  assert.deepEqual(parseSlippage("10"), { bps: 1000 });
  assert.deepEqual(parseSlippage("10.01"), { problem: "At most 10%." });
  assert.deepEqual(parseSlippage("10.0001"), { problem: "At most 10%." });
  assert.deepEqual(parseSlippage("1.234"), { problem: "Two decimals at most." });
  assert.deepEqual(parseSlippage(".5"), { bps: 50 });
  for (const bad of ["0.", ".", "1e-9", "1,5", "Infinity"]) assert.ok("problem" in parseSlippage(bad), bad);
  for (const bad of ["", "0", "abc", "1.234", "-1"]) assert.ok("problem" in parseSlippage(bad), bad);
  assert.equal(slippageText(150), "1.5%");
  assert.equal(slippageText(100), "1%");
});

test("kept per market, 1% when none or when what's kept is out of range", () => {
  const data = new Map<string, string>();
  (globalThis as { localStorage?: unknown }).localStorage = { getItem: (k: string) => data.get(k) ?? null, setItem: (k: string, v: string) => void data.set(k, v) };
  assert.equal(storedSlippage("0xaa"), 100);
  storeSlippage("0xaa", 300);
  assert.equal(storedSlippage("0xaa"), 300);
  assert.equal(storedSlippage("0xbb"), 100, "another market keeps its own");
  storeSlippage("0xaa", 100);
  assert.equal(data.get("choice_perp_slippage"), "{}", "the default is no entry");
  storeSlippage("0xaa", 9_999);
  assert.equal(storedSlippage("0xaa"), 100, "out of range isn't kept");
  data.set("choice_perp_slippage", JSON.stringify({ "0xaa": 2_000 }));
  assert.equal(storedSlippage("0xaa"), 100, "nor read back");
});
