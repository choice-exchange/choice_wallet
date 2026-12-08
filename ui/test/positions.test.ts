// The Positions panes' figures: readable amounts, pool shares, totals that are whole or
// nothing, and a CLMM range in the pair's own terms.

import assert from "node:assert/strict";
import { test } from "node:test";

import { accountValue, clmmRange, lastTick, openPnl, poolShare, price, readable, total } from "../src/positions.ts";
import type { TokenInfo } from "../src/protocol.ts";

const token = (denom: string, symbol: string, decimals: number, priceUsd?: string, known = true): TokenInfo => ({ denom, symbol, name: symbol, decimals, known, ...(priceUsd ? { priceUsd } : {}) });

test("amounts are grouped, with fewer decimals the bigger they are", () => {
  assert.equal(readable("19999886323", 6), "19,999.88");
  assert.equal(readable("2156732139", 6), "2,156.73");
  assert.equal(readable("12345678", 6), "12.3456");
  assert.equal(readable("32166", 6), "0.032166");
  assert.equal(readable("1000000000000000000000000", 18), "1,000,000");
  assert.equal(readable("1", 18), "<0.000001");
  assert.equal(readable("0", 6), "0");
});

test("a pool share reads as a percentage, a tiny one as under 0.01%", () => {
  assert.equal(poolShare("936", "1000000000000"), "<0.01%");
  assert.equal(poolShare("123", "1000000"), "0.0123%");
  assert.equal(poolShare("1234", "10000"), "12.3%");
  assert.equal(poolShare("5", "5"), "100%");
  assert.equal(poolShare("0", "5"), "0%");
});

test("a total is whole or nothing", () => {
  assert.equal(total([1, 2.5]), 3.5);
  assert.equal(total([]), 0);
  assert.equal(total([1, null]), null);
});

test("a trading account's value: deposits plus each position's margin and PnL", () => {
  const tokens = { usdc: token("usdc", "USDC", 6, "1"), inj: token("inj", "INJ", 18, "10") };
  const s = {
    id: "0x",
    nonce: 0,
    deposits: [
      { denom: "usdc", available: "100000000", total: "150000000" },
      { denom: "inj", available: "0", total: "2000000000000000000" },
    ],
    positions: [{ marketId: "m", long: true, quantity: "2", entryPrice: "5", margin: "4", cumulativeFundingEntry: "0" }],
  };
  // 150 USDC + 2 INJ at $10 + margin 4 + PnL (6 − 5) × 2.
  assert.equal(accountValue(s, tokens, () => ({ markPrice: 6, maintenanceMarginRatio: 0.05 })), 150 + 20 + 4 + 2);
  assert.equal(accountValue(s, tokens, () => undefined), null);
  // An unpriced deposit is left out, not the whole total.
  assert.equal(accountValue(s, { usdc: tokens.usdc }, () => ({ markPrice: 6, maintenanceMarginRatio: 0.05 })), 150 + 4 + 2);
  assert.equal(accountValue({ ...s, positions: [] }, {}, () => undefined), null);
});

test("a CLMM range is quoted in the pair's dollar token, and the price now is placed on the bar", () => {
  // token0 USDC (6), token1 SAI (18); ticks 298800..302000 are ~9.6 to ~13.3 SAI per USDC.
  const tokens = { usdc: token("usdc", "USDC", 6, "1"), sai: token("sai", "SAI", 18) };
  const sqrtAt = (tick: number) => BigInt(Math.round(Math.sqrt(Math.pow(1.0001, tick)) * 2 ** 96)).toString();
  const c = { token0: "usdc", token1: "sai", tickLower: 298800, tickUpper: 302000 };
  const r = clmmRange({ ...c, sqrtPrice: sqrtAt(300400) }, tokens)!;
  assert.deepEqual([r.base, r.quote], ["SAI", "USDC"]);
  assert.ok(Math.abs(r.low - 1 / (Math.pow(1.0001, 302000) * 1e-12)) / r.low < 1e-9, String(r.low));
  assert.ok(r.low < r.now! && r.now! < r.high);
  assert.ok(Math.abs(r.marker! - 50) < 0.01, String(r.marker));
  // Below the range: the marker sits left of the band; far below, at the bar's end.
  assert.ok(clmmRange({ ...c, sqrtPrice: sqrtAt(302500) }, tokens)!.marker! < 20);
  assert.equal(clmmRange({ ...c, sqrtPrice: sqrtAt(400000) }, tokens)!.marker, 2);
  // Neither token a quote: token1 per token0, as the pool keeps it.
  const plain = clmmRange({ token0: "a", token1: "b", tickLower: 0, tickUpper: 6932 }, { a: token("a", "AAA", 6), b: token("b", "BBB", 6) })!;
  assert.deepEqual([plain.base, plain.quote, plain.now, plain.marker], ["AAA", "BBB", null, null]);
  assert.ok(Math.abs(plain.high - 2) < 1e-3);
  // A token named USDC that isn't the wallet's doesn't take the quote.
  const fake = clmmRange({ token0: "x", token1: "b", tickLower: 0, tickUpper: 6932 }, { x: token("x", "USDC", 6, undefined, false), b: token("b", "BBB", 6) })!;
  assert.deepEqual([fake.base, fake.quote], ["USDC", "BBB"]);
  assert.equal(clmmRange(c, { usdc: tokens.usdc }), null);
});

test("a full-range position: 0 to ∞, the price now mid-bar", () => {
  // Choice's EVM WINJ/USDC #77: ticks ±887270 (spacing 10), about 5.35 USDC per WINJ.
  const tokens = { winj: token("winj", "WINJ", 18), usdc: token("usdc", "USDC", 6, "1") };
  const r = clmmRange({ token0: "winj", token1: "usdc", tickLower: -887270, tickUpper: 887270, sqrtPrice: "183209372818817701453509" }, tokens)!;
  assert.equal(r.full, true);
  assert.deepEqual([r.base, r.quote, r.marker], ["WINJ", "USDC", 50]);
  assert.ok(Math.abs(r.now! - 5.347) < 0.001, String(r.now));
  // Wide but not whole: a range like any other.
  assert.equal(clmmRange({ token0: "winj", token1: "usdc", tickLower: -800000, tickUpper: 887270 }, tokens)!.full, undefined);
  // The pool's spacing says where its range ends: ±887200 is whole at 200, not at 10.
  const at = (edge: number, tickSpacing?: number) => clmmRange({ token0: "winj", token1: "usdc", tickLower: -edge, tickUpper: edge, ...(tickSpacing === undefined ? {} : { tickSpacing }) }, tokens)!.full;
  assert.deepEqual([at(887200, 200), at(887200, 10), at(887270, 10), at(887272, 1), at(887271, 1)], [true, undefined, true, true, undefined]);
  assert.deepEqual([lastTick(10), lastTick(60), lastTick(200), lastTick(1)], [887270, 887220, 887200, 887272]);
  // Unknown (Choice's CosmWasm CLMM): past 887000, as any spacing up to 272 ends.
  assert.deepEqual([at(887200), at(886000)], [true, undefined]);
});

test("pool prices keep 4 significant digits", () => {
  assert.equal(price(0.10523), "0.1052");
  assert.equal(price(12345.6), "12,350");
  assert.equal(price(0.0000001234), "1.23e-7");
  assert.equal(price(0), "0");
});

test("open PnL: every position's at the mark, together; unknown until each market is", () => {
  const pos = (long: boolean, entryPrice: string) => ({ marketId: "m", long, quantity: "2", entryPrice, margin: "4", cumulativeFundingEntry: "0" });
  const subs = [
    { id: "0xa", nonce: 0, deposits: [], positions: [pos(true, "5")] },
    { id: "0xb", nonce: 1, deposits: [], positions: [pos(false, "7")] },
  ];
  const mark = () => ({ markPrice: 6, maintenanceMarginRatio: 0.05 });
  // (6 − 5) × 2 + (7 − 6) × 2.
  assert.equal(openPnl(subs, mark), 4);
  assert.equal(openPnl(subs, () => undefined), null);
  assert.equal(openPnl([{ id: "0xc", nonce: 2, deposits: [], positions: [] }], mark), null);
});
