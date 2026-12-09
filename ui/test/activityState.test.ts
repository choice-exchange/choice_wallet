// How a page of activity joins what the tab already shows.

import assert from "node:assert/strict";
import { test } from "node:test";

import { liquidationValue, merge, rowSymbol } from "../src/activityState.ts";
import type { ActivityItem, ActivityPage } from "../src/protocol.ts";

const row = (height: number): ActivityItem => ({ hash: `H${height}`, height: String(height), time: "2026-11-09T08:00:00Z", ok: true, kind: "receive", signed: false, changes: [], fee: [] });
const page = (heights: number[], more: boolean, cutoff: number | null): ActivityPage => ({
  network: "mainnet",
  items: heights.map(row),
  tokens: {},
  more,
  cutoff: cutoff === null ? null : String(cutoff),
  filter: { all: false, hideSmall: false, shown: [], hidden: [] },
});
const heights = (s: { items: ActivityItem[] }) => s.items.map((a) => Number(a.height));

test("the first read, then the next page below it", () => {
  const one = merge(null, page([100, 90], true, 90), 1, 5);
  assert.deepEqual([heights(one), one.page, one.at], [[100, 90], 1, 5]);
  const two = merge(one, page([90, 80, 70], false, null), 2, 9);
  assert.deepEqual([heights(two), two.page, two.more, two.cutoff, two.at], [[100, 90, 80, 70], 2, false, null, 5]);
});

test("the first page read again goes on top of the pages already read", () => {
  const two = merge(merge(null, page([100, 90], true, 90), 1, 5), page([80, 70], false, null), 2, 6);
  const again = merge(two, page([120, 100], true, 100), 1, 50);
  assert.deepEqual([heights(again), again.page, again.more, again.cutoff, again.at], [[120, 100, 90, 80, 70], 2, false, null, 50]);
});

test("past a gap (more new rows than a page holds), it starts over", () => {
  const two = merge(merge(null, page([100, 90], true, 90), 1, 5), page([80, 70], false, null), 2, 6);
  const again = merge(two, page([300, 250], true, 250), 1, 50);
  assert.deepEqual([heights(again), again.page, again.more], [[300, 250], 1, true]);
});

// F19: an unlisted token with a listed token's symbol read as the listed one in Activity.
test("a row names an unlisted token named like a listed one with where it lives", () => {
  const usdt = "peggy0xdAC17F958D2ee523a2206206994597C13D831ec7";
  const copy = "factory/inj1qqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqe2hm49/usdt";
  assert.equal(rowSymbol(usdt, { symbol: "USDT", known: true }), "USDT");
  const unlisted = rowSymbol(copy, { symbol: "USDT", known: false });
  assert.notEqual(unlisted, "USDT");
  assert.match(unlisted, /^USDT · factory\//);
  assert.equal(rowSymbol(copy, { symbol: "", known: false }), rowSymbol(copy, undefined));
  // Spelled like it, or in another script's letters: still with where it lives.
  assert.match(rowSymbol(copy, { symbol: "U5DT", known: false }), /^U5DT · /);
  assert.match(rowSymbol(copy, { symbol: "USDТ", known: false }), /^USDТ · /);
});

test("a row names an unlisted token named like no listed one by its symbol alone", () => {
  assert.equal(rowSymbol("erc20:0x503f2A7bAc1E2ff2800Aa92EdB82abeF0bFA631E", { symbol: "SPROUT", known: false }), "SPROUT");
});

const TX = "6EA996409AD31757FF2BFA2C427FFBFC3ECD28ED8AAE6208FAF5D94DEDC6BE21";
const liquidation = (height: number, over: Partial<NonNullable<ActivityItem["liquidation"]>> = {}): ActivityItem => ({
  ...row(height),
  hash: `liquidation:${height}_1`,
  kind: "liquidation",
  liquidation: { marketId: `0x${"85".repeat(32)}`, market: "ZETA/USDC PERP", base: "ZETA", long: false, quantity: "120", price: "0.2841", margin: { denom: "usdc", amount: "6000000" }, account: 0, ...over },
});

test("a liquidation row stays between the rest by height", () => {
  const one = merge(null, { ...page([100, 90], true, 90), items: [row(100), liquidation(95), row(90)] }, 1, 5);
  assert.deepEqual([heights(one), one.liquidationsDown], [[100, 95, 90], false]);
});

test("the indexer's silence on any page still shown is said, until the first page starts over", () => {
  const one = merge(null, page([100, 90], true, 90), 1, 5);
  const two = merge(one, { ...page([80], true, 80), liquidationsDown: true }, 2, 6);
  assert.equal(two.liquidationsDown, true);
  // Page 3 answered: page 2's rows may still be missing one.
  const three = merge(two, page([70], false, null), 3, 7);
  assert.equal(three.liquidationsDown, true);
  // The first page read again on top: still shown with the pages below it.
  assert.equal(merge(three, page([110, 100], true, 100), 1, 8).liquidationsDown, true);
  // Started over: only what the new first page says.
  assert.equal(merge(null, page([100], true, 100), 1, 9).liquidationsDown, false);
});

test("a liquidation and the liquidator's transaction on different pages make one row, with what moved in the balance", () => {
  // The liquidation on page 1; the liquidator's transaction, in the account's own lists (the
  // default trading account settles through the balance), only on page 2.
  const one = merge(null, { ...page([100], true, 90), items: [row(100), liquidation(95, { tx: TX })] }, 1, 5);
  const own: ActivityItem = { ...row(95), hash: TX, changes: [{ denom: "usdc", amount: "-1000000" }] };
  const two = merge(one, { ...page([80], false, null), items: [own, row(80)] }, 2, 6);
  assert.deepEqual(
    two.items.map((a) => [a.hash, a.changes]),
    [
      ["H100", []],
      ["liquidation:95_1", [{ denom: "usdc", amount: "-1000000" }]],
      ["H80", []],
    ],
  );
  // And the other way round.
  const first = merge(null, { ...page([100], true, 90), items: [row(100), own] }, 1, 5);
  const second = merge(first, { ...page([80], false, null), items: [liquidation(95, { tx: TX }), row(80)] }, 2, 6);
  assert.deepEqual(second.items.map((a) => a.hash), ["H100", "liquidation:95_1", "H80"]);
  // Read again with the lookup failing this time: still one row (its key is the trade, not
  // the transaction).
  const again = merge(second, { ...page([100], true, 90), items: [row(100), liquidation(95)] }, 1, 7);
  assert.equal(again.items.filter((a) => a.kind === "liquidation").length, 1);
});

test("what a liquidation row says it cost", () => {
  // The margin, all lost.
  assert.deepEqual(liquidationValue(liquidation(95)), { lost: { denom: "usdc", amount: "6000000" }, label: "Margin lost" });
  // A loss past it: at most the margin and the shortfall.
  assert.deepEqual(liquidationValue(liquidation(95, { account: 2, shortfall: { denom: "usdc", amount: "500000" } })), { lost: { denom: "usdc", amount: "6500000" }, label: "Lost at most" });
  // The default account's balance moves on the row: exact.
  const taken = { ...liquidation(95, { shortfall: { denom: "usdc", amount: "500000" } }), changes: [{ denom: "usdc", amount: "-300000" }] };
  assert.deepEqual(liquidationValue(taken), { lost: { denom: "usdc", amount: "6300000" }, label: "Lost" });
  // No margin the figures gave.
  assert.deepEqual(liquidationValue(liquidation(95, { margin: undefined })), { lost: null, label: "Margin lost" });
});
