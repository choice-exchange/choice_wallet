import assert from "node:assert/strict";
import { test } from "node:test";

import type { SwapToken } from "../src/protocol.ts";
import { byPopularity, byValue, byWorth, groupOf, routeStops } from "../src/swapList.ts";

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

test("swap picker order: the wallet's listed tokens first, then by dollar value, then symbol", () => {
  const listed = tok("USDT", { known: true, amount: "1000000", priceUsd: "1" });
  // An unlisted token whose pool says it is worth far more still comes after the listed one.
  const inflated = tok("FAKE", { onChoice: true, amount: "1000000000", priceUsd: "1000" });
  const small = tok("ALPHA", { onChoice: true, amount: "1", priceUsd: "1" });
  const unpriced = tok("BETA", { onChoice: true, amount: "1" });
  assert.deepEqual([unpriced, small, inflated, listed].sort(byWorth).map((t) => t.symbol), ["USDT", "FAKE", "ALPHA", "BETA"]);
});

test("swap to: most traded first, the wallet's listed tokens still before any other", () => {
  const usdt = tok("USDT", { known: true, volume24hUsd: 5_000_000 });
  const inj = tok("INJ", { known: true, volume24hUsd: 9_000_000 });
  const quiet = tok("ATOM", { known: true });
  // An unlisted token's turnover, however big, doesn't lift it over a listed one.
  const washed = tok("FAKE", { onChoice: true, volume24hUsd: 1e12 });
  const pip = tok("PIP", { onChoice: true, volume24hUsd: 10_000 });
  assert.deepEqual([pip, quiet, washed, usdt, inj].sort(byPopularity).map((t) => t.symbol), ["INJ", "USDT", "ATOM", "FAKE", "PIP"]);
});

test("your tokens: by dollar value alone, listed or not", () => {
  const usdc = tok("USDC", { known: true, amount: "1000000", usd: 1.05 });
  const pip = tok("PIP", { onChoice: true, amount: "1", usd: 432 });
  const dust = tok("DUST", { amount: "1" });
  assert.deepEqual([dust, usdc, pip].sort(byValue).map((t) => t.symbol), ["PIP", "USDC", "DUST"]);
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
