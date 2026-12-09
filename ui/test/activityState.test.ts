// How a page of activity joins what the tab already shows.

import assert from "node:assert/strict";
import { test } from "node:test";

import { merge, rowSymbol } from "../src/activityState.ts";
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

test("a liquidation row stays between the rest by height, and the indexer's silence is kept with the page", () => {
  const liq: ActivityItem = {
    ...row(95),
    hash: "liquidation:95_1",
    kind: "liquidation",
    liquidation: { marketId: `0x${"85".repeat(32)}`, market: "ZETA/USDC PERP", base: "ZETA", long: false, quantity: "120", price: "0.2841", margin: { denom: "usdc", amount: "6000000" }, account: 0, unknownTx: true },
  };
  const one = merge(null, { ...page([100, 90], true, 90), items: [row(100), liq, row(90)], liquidationsDown: undefined }, 1, 5);
  assert.deepEqual([heights(one), one.liquidationsDown], [[100, 95, 90], false]);
  // Read again while the indexer is down: the page as read, and the footnote says what may be missing.
  const again = merge(one, { ...page([100, 90], true, 90), liquidationsDown: true }, 1, 9);
  assert.deepEqual([heights(again), again.liquidationsDown], [[100, 90], true]);
});
