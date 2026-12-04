import assert from "node:assert/strict";
import { test } from "node:test";

import type { Lcd } from "../src/lcd.ts";
import { fetchPerpStats, fundingEstimate, parseMarket, PERP_STATS, perpBase, perpBook, positionAt } from "../src/perps.ts";

// INJ/USDC PERP on mainnet as the chain gave it (2026-12-03), trimmed to what is read.
const INJ = {
  market: {
    ticker: "INJ/USDC PERP",
    quote_denom: "erc20:0xa00C59fF5a080D2b954d0c75e46E22a0c371235a",
    market_id: "0x790aee464fbbd02cf4476444554c71d1225f7edfe15e6dc7f874c455fd883d31",
    initial_margin_ratio: "0.033333000000000000",
    maintenance_margin_ratio: "0.015000000000000000",
    maker_fee_rate: "-0.000050000000000000",
    taker_fee_rate: "0.000500000000000000",
    isPerpetual: true,
    status: "Active",
    min_price_tick_size: "0.000100000000000000",
    min_quantity_tick_size: "0.010000000000000000",
    min_notional: "1.000000000000000000",
    quote_decimals: 6,
  },
  perpetual_info: {
    market_info: { hourly_funding_rate_cap: "0.000625000000000000", hourly_interest_rate: "0.000004166660000000", next_funding_timestamp: "1796270400", funding_interval: "3600" },
    funding_info: { cumulative_price: "2.691945033670117192", last_timestamp: "1796270032" },
  },
  mark_price: "6.151325565645310000",
  mid_price_and_tob: { mid_price: "6.155550000000000000", best_buy_price: "6.151700000000000000", best_sell_price: "6.159400000000000000" },
};

test("a perpetual market from the chain: prices as decimals, the funding estimate, what it tracks", () => {
  const m = parseMarket(INJ, 1796270032);
  assert.ok(m);
  assert.equal(m.base, "INJ");
  assert.equal(m.markPrice, 6.15132556564531);
  assert.equal(m.bid, 6.1517);
  assert.equal(m.ask, 6.1594);
  assert.equal(Math.round(1 / m.initialMarginRatio), 30);
  assert.equal(m.nextFunding, 1796270400);
  // 3232 s into the hour: 2.6919 / 3232 / 24 + interest.
  assert.ok(Math.abs(m.funding! - (2.691945033670117 / 3232 / 24 + 0.00000416666)) < 1e-12);
});

test("funding stays within the hourly cap, and is unknown without the chain's numbers", () => {
  const info = { ...INJ.perpetual_info, funding_info: { cumulative_price: "1000", last_timestamp: "0" } };
  assert.equal(fundingEstimate(info, 1796266900), 0.000625);
  assert.equal(fundingEstimate({ ...info, funding_info: { cumulative_price: "-1000" } }, 1796266900), -0.000625);
  assert.equal(fundingEstimate({}, 1), null);
});

test("markets the wallet can't show are left out", () => {
  assert.equal(parseMarket({ ...INJ, market: { ...INJ.market, isPerpetual: false } }, 0), null);
  assert.equal(parseMarket({ ...INJ, mark_price: "0" }, 0), null);
  assert.equal(parseMarket({ ...INJ, market: { ...INJ.market, market_id: "inj1notamarket" } }, 0), null);
});

test("tickers name what they track", () => {
  assert.equal(perpBase("BTC/USDC PERP"), "BTC");
  assert.equal(perpBase("LIV-PERP"), "LIV");
});

test("the orderbook: best first each side, junk levels dropped", async () => {
  const lcd = {
    get: async () => ({
      buys_price_level: [{ p: "6.10", q: "5" }, { p: "6.15", q: "1" }, { p: "x", q: "1" }],
      sells_price_level: [{ p: "6.20", q: "2" }, { p: "6.16", q: "0" }, { p: "6.17", q: "3" }],
    }),
  } as unknown as Lcd;
  const book = await perpBook(lcd, INJ.market.market_id, 8);
  assert.deepEqual(book.bids, [{ price: 6.15, quantity: 1 }, { price: 6.1, quantity: 5 }]);
  assert.deepEqual(book.asks, [{ price: 6.17, quantity: 3 }, { price: 6.2, quantity: 2 }]);
});

test("a position at the mark price: profit or loss, leverage, where liquidation starts", () => {
  const long = positionAt({ long: true, quantity: 10, entryPrice: 6, margin: 12 }, 6.16, 0.05);
  assert.ok(Math.abs(long.pnl - 1.6) < 1e-9);
  assert.ok(Math.abs(long.liquidation! - 48 / 9.5) < 1e-9);
  const short = positionAt({ long: false, quantity: 10, entryPrice: 6, margin: 12 }, 6.16, 0.05);
  assert.ok(Math.abs(short.pnl + 1.6) < 1e-9);
  assert.ok(Math.abs(short.liquidation! - 72 / 10.5) < 1e-9);
  // Margin past the whole position: a long can't be liquidated.
  assert.equal(positionAt({ long: true, quantity: 1, entryPrice: 6, margin: 10 }, 6, 0.05).liquidation, null);
});

test("the past day from the market-data service: change as a fraction, junk and wild changes left out", async () => {
  let asked = "";
  const BTC = "0x0ee7ca44147bab6ec81ac293b5fe7915488e612af59964b2d663d6008d861dee";
  const fetch = (async (url: string) => {
    asked = url;
    return new Response(
      JSON.stringify([
        { marketId: BTC, open: 59465.64, high: 59578.55, low: 50783.96, volume: 1629342.24, price: 52612.43, change: -11.524649868722472 },
        { marketId: INJ.market.market_id, open: 6.13, high: 6.46, low: 5.71, volume: 220112.85, price: 6.24, change: 1000 },
        { marketId: "not a market", change: 1, volume: 1, high: 1, low: 1 },
        { marketId: "0x790aee464fbbd02cf4476444554c71d1225f7edfe15e6dc7f874c455fd883d32", change: "x", volume: 1, high: 1, low: 1 },
      ]),
    );
  }) as unknown as typeof globalThis.fetch;
  const got = await fetchPerpStats(fetch, PERP_STATS.mainnet);
  assert.equal(asked, PERP_STATS.mainnet);
  assert.deepEqual([...got.keys()], [BTC]);
  const btc = got.get(BTC)!;
  assert.ok(Math.abs(btc.change + 0.11524649868722472) < 1e-15);
  assert.equal(btc.volume, 1629342.24);
  assert.equal(btc.low, 50783.96);
});
