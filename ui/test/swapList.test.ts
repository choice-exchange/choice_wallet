import assert from "node:assert/strict";
import { test } from "node:test";

import type { SwapToken } from "../src/protocol.ts";
import { byWorth, groupOf, routeStops, rowAmount, rowFlags } from "../src/swapList.ts";

const tok = (symbol: string, extra: Partial<SwapToken> = {}): SwapToken => ({ denom: symbol.toLowerCase(), symbol, name: symbol, decimals: 6, known: false, ...extra });

test("swap picker groups: held (listed, On Choice or shown), listed, shown, On Choice, the rest folded", () => {
  assert.equal(groupOf(tok("INJ", { known: true, amount: "5" })), "held");
  assert.equal(groupOf(tok("PIP", { onChoice: true, amount: "5" })), "held");
  assert.equal(groupOf(tok("MINE", { shown: true, amount: "5" })), "held");
  // Held but unlisted, not On Choice and not shown by the user: folded.
  assert.equal(groupOf(tok("JUNK", { amount: "5" })), "other");
  assert.equal(groupOf(tok("USDC", { known: true })), "listed");
  // A token the user added never folds, held or not.
  assert.equal(groupOf(tok("ADDED", { shown: true })), "shown");
  assert.equal(groupOf(tok("LUMA", { onChoice: true })), "choice");
  assert.equal(groupOf(tok("JUNK")), "other");
  // Nothing held counts as not held.
  assert.equal(groupOf(tok("ZERO", { amount: "0" })), "other");
});

// Review of 00f442a: "Unlisted" is on every row off the wallet's list, On Choice or not.
test("swap picker rows: an unlisted token says so, and On Choice beside it when Choice trades it", () => {
  assert.deepEqual(rowFlags(tok("USDT", { known: true, onChoice: true })), []);
  assert.deepEqual(rowFlags(tok("JUNK", { amount: "5" })), [{ text: "Unlisted", quiet: false }]);
  assert.deepEqual(rowFlags(tok("LUMA", { onChoice: true })), [
    { text: "Unlisted", quiet: false },
    { text: "On Choice", quiet: true },
  ]);
  assert.deepEqual(rowFlags(tok("ADDED", { shown: true })), [{ text: "Unlisted", quiet: false }]);
});

test("swap picker order: the wallet's listed tokens first, then by dollar value, then symbol", () => {
  const listed = tok("USDT", { known: true, amount: "1000000", priceUsd: "1" });
  // An unlisted token whose pool says it is worth far more still comes after the listed one.
  const inflated = tok("FAKE", { onChoice: true, amount: "1000000000", priceUsd: "1000" });
  const small = tok("ALPHA", { onChoice: true, amount: "1", priceUsd: "1" });
  const unpriced = tok("BETA", { onChoice: true, amount: "1" });
  assert.deepEqual([unpriced, small, inflated, listed].sort(byWorth).map((t) => t.symbol), ["USDT", "FAKE", "ALPHA", "BETA"]);
});

test("swap picker amounts are cut, never rounded up", () => {
  assert.equal(rowAmount("1999960", 6), "1.9999");
  assert.equal(rowAmount("999999999000000", 6), "999.99M");
  assert.equal(rowAmount("15146812000000", 6), "15.14M");
  assert.equal(rowAmount("77945621666", 6), "77,945.6216");
  assert.equal(rowAmount("7289999", 9), "0.007289");
  // A float would round 1.9999999999999999999 up to 2: the exact string never is.
  assert.equal(rowAmount("1999999999999999999", 18), "1.9999");
  assert.equal(rowAmount("1", 18), "<0.000001");
});

test("the route: a venue named once for legs in a row, its share when split", () => {
  assert.deepEqual(routeStops([{ venue: "orderbook", portionBps: 10_000 }, { venue: "orderbook", portionBps: 10_000 }]), [{ name: "INJ orderbook", legs: 2, share: null }]);
  assert.deepEqual(routeStops([{ venue: "pumex-v2", portionBps: 6_000 }, { venue: "helix", portionBps: 4_000 }]), [
    { name: "Pumex V2", legs: 1, share: "60%" },
    { name: "INJ orderbook", legs: 1, share: "40%" },
  ]);
  assert.deepEqual(routeStops([{ venue: "new-dex", portionBps: 10_000 }]), [{ name: "New dex", legs: 1, share: null }]);
  assert.deepEqual(routeStops([]), []);
});
