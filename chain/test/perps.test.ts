import assert from "node:assert/strict";
import { test } from "node:test";

import type { Lcd } from "../src/lcd.ts";
import { cancelRefund, closePnl, fitToMargin, maxLeverageOf, mostMargin, quantityForMargin, closePrice, entryGuardProblem, fetchPerpStats, fillPrice, fillableWithin, fromE18, fundingEstimate, leftToFill, liquidationPrice, marginRemovable, openPerpOrders, openPerpTriggers, parseMarket, PERP_STATS, perpBase, perpBook, perpQuote, plainPrice, planClose, planLimit, planOpen, planStopLimit, planTrigger, plainChainLog, triggerPassed, positionAt, triggerAsTyped, toE18, triggerKind, mostRemovable, fundingOwed, splitQuantity, discountedFees, feeDiscount, marketsWithOrders } from "../src/perps.ts";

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

/** A market with 0.1 ticks, like ETH/USDC PERP's price tick and many markets' size tick. */
function market(over: Record<string, unknown>, mark: string, bid: string, ask: string) {
  return {
    market: { ...INJ.market, ticker: "ETH/USDC PERP", market_id: `0x${"ab".repeat(32)}`, min_price_tick_size: "0.100000000000000000", min_quantity_tick_size: "0.100000000000000000", ...over },
    perpetual_info: INJ.perpetual_info,
    mark_price: mark,
    mid_price_and_tob: { best_buy_price: bid, best_sell_price: ask },
  };
}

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

test("decimals in 10^18 units, written as the vault reads them", () => {
  assert.equal(toE18("1.5"), 1_500_000_000_000_000_000n);
  assert.equal(toE18(0.001), 1_000_000_000_000_000n);
  assert.equal(toE18("-1"), null);
  assert.equal(toE18("1e3"), null);
  assert.equal(fromE18(1_500_000_000_000_000_000n), "1.5");
  assert.equal(fromE18(0n), "0");
  assert.equal(fromE18(1n), "0.000000000000000001");
  assert.equal(perpQuote("INJ/USDC PERP"), "USDC");
});

test("a long: worst price on the tick past the ask, margin for the leverage, the fee on top", () => {
  const m = parseMarket(INJ, 1796270032)!;
  const plan = planOpen(m, { long: true, quantity: "10.006", leverage: 5, slippage: 0.01 });
  assert.ok(!("problem" in plan));
  assert.equal(plan.side, "buy");
  assert.equal(plan.quantity, "10"); // down to the 0.01 tick
  assert.equal(plan.price, "6.221"); // 6.1594 × 1.01 = 6.220994, up to the 0.0001 tick
  assert.equal(plan.margin, "12.442"); // 62.21 / 5
  assert.equal(plan.spend, 12_442_000n + 31_105n); // and 0.05% of 62.21
  assert.ok(Math.abs(plan.leverage - 4.95) < 0.01, `${plan.leverage}`);
  assert.ok(plan.liquidation! > 4.9 && plan.liquidation! < 5.0, `${plan.liquidation}`);
});

test("at the most leverage, margin covers what filling past the mark loses (the chain's rule), with the mark already moved half the slippage", () => {
  const m = parseMarket(INJ, 1796270032)!;
  const plan = planOpen(m, { long: true, quantity: "100", leverage: 30, slippage: 0.01 });
  assert.ok(!("problem" in plan));
  // The mark 0.5% lower: 6.151325… × 0.995 = 6.120568…; 100 × (0.033333 × 6.120568… +
  // (6.2210 − 6.120568…)) = 30.444799 (up to the 6th place), above 622.1 / 30 = 20.74.
  assert.equal(plan.margin, "30.444799");
  // The leverage the user gets is what that margin makes it.
  assert.ok(Math.abs(plan.leverage - 20.23) < 0.01, `${plan.leverage}`);
});

test("margin never under the initial ratio of the worst price's value, where 1 / ratio isn't whole", () => {
  // A book under the mark, so filling past the mark loses nothing and only the ratio binds:
  // 52× of 979.7 is 18.84038…, under 0.019231 × 979.7 = 18.8406107, which the chain refuses.
  const m = parseMarket(market({ initial_margin_ratio: "0.019231000000000000", min_price_tick_size: "0.010000000000000000" }, "100", "96.9", "97"), 0)!;
  const plan = planOpen(m, { long: true, quantity: "10", leverage: 52, slippage: 0.01 });
  assert.ok(!("problem" in plan));
  assert.equal(plan.price, "97.97");
  assert.equal(plan.margin, "18.840611");
});

test("ticks floats can't hold (0.1) are met exactly: orders land on them", () => {
  // ETH/USDC PERP's ticks on mainnet (2026-12-04): price 0.1, quantity 0.0001; and markets
  // with a 0.1 quantity tick. 0.1's float is 0.1000000000000000055…
  const m = parseMarket(market({}, "3000.15", "3000.1", "3000.3"), 0)!;
  const long = planOpen(m, { long: true, quantity: "5", leverage: 5, slippage: 0.01 });
  assert.ok(!("problem" in long));
  assert.deepEqual([long.quantity, long.price], ["5", "3030.4"]); // 3000.3 × 1.01 = 3030.303, up to the 0.1 tick
  const short = planOpen(m, { long: false, quantity: "0.36", leverage: 2, slippage: 0.01 });
  assert.ok(!("problem" in short));
  assert.deepEqual([short.quantity, short.price], ["0.3", "2970"]); // down to the 0.1 tick; 3000.1 × 0.99 = 2970.099
  for (const [v, want] of [[0.1, 10n ** 17n], [0.05, 5n * 10n ** 16n], [0.025, 25n * 10n ** 15n], [1e-7, 10n ** 11n], [2e21, 2000n * 10n ** 36n]] as const) assert.equal(toE18(v), want, `${v}`);
});

test("what the book in view fills of a close within the price protection", () => {
  const m = parseMarket(market({}, "3000.15", "3000.1", "3000.3"), 0)!;
  const book = {
    bids: [{ price: 3000.1, quantity: 0.25 }, { price: 2980, quantity: 1 }, { price: 2960, quantity: 9 }],
    asks: [{ price: 3000.3, quantity: 0.4 }, { price: 3100, quantity: 5 }],
  };
  // A long sells into the bids down to 3000.1 × 0.99 = 2970.099, on the tick 2970: 1.25, not the 2960 level.
  assert.deepEqual(fillableWithin(m, book, true, 0.01), { quantity: "1.2", worst: 2970 });
  // A short buys from the asks up to 3030.4: only the first level, down to the 0.1 step.
  assert.deepEqual(fillableWithin(m, book, false, 0.01), { quantity: "0.4", worst: 3030.4 });
  assert.deepEqual(fillableWithin(m, { bids: [], asks: [] }, true, 0.01), { quantity: "0", worst: 2970 });
});

test("a position an order can't close is named, not sent", () => {
  const m = parseMarket(market({ min_notional: "500.000000000000000000" }, "3000.15", "3000.1", "3000.3"), 0)!;
  const held = (quantity: string) => ({ long: true, quantity, entryPrice: "3000", margin: "3000", cumulativeFundingEntry: "0" });
  assert.deepEqual(planClose(m, held("1.25"), 0.01), { problem: "This position isn't a multiple of the market's size step (0.1 ETH), so an order can't close it." });
  assert.deepEqual(planClose(m, held("0.1"), 0.01), { problem: "This position is worth less than the market's smallest order (500 USDC), so an order can't close it." });
});

test("reduce only closes part of a position, on the market's steps, never more than it holds", () => {
  const m = parseMarket(INJ, 1796270032)!;
  const held = { long: true, quantity: "12.34", entryPrice: "6", margin: "74.04", cumulativeFundingEntry: "0" };
  const part = planClose(m, held, 0.01, "5");
  assert.ok(!("problem" in part));
  assert.deepEqual([part.side, part.quantity, part.margin, part.price], ["sell", "5", "0", "6.0901"]);
  assert.deepEqual(planClose(m, held, 0.01, "13"), { problem: "The position is 12.34 INJ: reduce by that much at most." });
  assert.deepEqual(planClose(m, held, 0.01, "0"), { problem: "Enter a size." });
  assert.deepEqual(planClose(m, held, 0.01, "1.005"), { problem: "Sizes go in steps of 0.01 INJ." });
  assert.deepEqual(planClose(m, held, 0.01, "0.1"), { problem: "The smallest order is worth 1 USDC." });
});

test("a limit order: on the market's ticks, margin for the leverage at its own price, the taker fee held", () => {
  const m = parseMarket(INJ, 1796270032)!;
  const plan = planLimit(m, { long: true, quantity: "10", price: "6", leverage: 5 });
  assert.ok(!("problem" in plan));
  assert.deepEqual([plan.side, plan.price, plan.quantity, plan.margin], ["buy", "6", "10", "12"]); // 60 / 5
  assert.equal(plan.spend, 12_000_000n + 30_000n); // and 0.05% of 60, held while it rests
  assert.deepEqual(planLimit(m, { long: true, quantity: "10", price: "6.00005", leverage: 5 }), { problem: "Prices go in steps of 0.0001." });
  assert.deepEqual(planLimit(m, { long: true, quantity: "10.005", price: "6", leverage: 5 }), { problem: "Sizes go in steps of 0.01 INJ." });
  assert.deepEqual(planLimit(m, { long: true, quantity: "0.1", price: "6", leverage: 5 }), { problem: "The smallest order is worth 1 USDC." });
  assert.deepEqual(planLimit(m, { long: true, quantity: "10", price: "", leverage: 5 }), { problem: "Enter a price." });
  assert.deepEqual(planLimit(m, { long: true, quantity: "10", price: "6", leverage: 99 }), { problem: "Leverage goes from 1× to 30×." });
});

test("post only: a limit that would fill at once is named, not sent", () => {
  const m = parseMarket(INJ, 1796270032)!;
  assert.match((planLimit(m, { long: true, quantity: "10", price: "6.1594", leverage: 2, postOnly: true }) as { problem: string }).problem, /under the best ask/);
  assert.ok(!("problem" in planLimit(m, { long: true, quantity: "10", price: "6.1593", leverage: 2, postOnly: true })));
  assert.match((planLimit(m, { long: false, quantity: "10", price: "6.1517", leverage: 2, postOnly: true }) as { problem: string }).problem, /over the best bid/);
  // Not post only: it may cross, and fills at once like a market order.
  assert.ok(!("problem" in planLimit(m, { long: true, quantity: "10", price: "6.2", leverage: 2 })));
});

test("a reduce-only limit adds no margin, reduces no more than is held, and stays where the chain lets it close", () => {
  const m = parseMarket(INJ, 1796270032)!;
  const held = { long: true, quantity: "12.34", entryPrice: "6", margin: "7.404", cumulativeFundingEntry: "0" };
  const plan = planLimit(m, { long: false, quantity: "5", price: "6.5", leverage: 1 }, held);
  assert.ok(!("problem" in plan));
  assert.deepEqual([plan.side, plan.margin, plan.spend], ["sell", "0", 0n]);
  assert.deepEqual(planLimit(m, { long: false, quantity: "13", price: "6.5", leverage: 1 }, held), { problem: "The position is 12.34 INJ: reduce by that much at most." });
  // 7.404 of margin on 12.34 at 6 covers a loss of 0.6 a unit: a sell at 1 would lose more.
  assert.match((planLimit(m, { long: false, quantity: "5", price: "1", leverage: 1 }, held) as { problem: string }).problem, /would lose more than the position's margin/);
});

test("a market's ticker is cleaned before anything shows it", () => {
  const m = parseMarket(market({ ticker: "ETH/USDC\u202e PERP\u200b" }, "3000.15", "3000.1", "3000.3"), 0)!;
  assert.equal(m.ticker, "ETH/USDC PERP");
});

test("a short's worst price is below the bid; sizes and leverage out of range are named", () => {
  const m = parseMarket(INJ, 1796270032)!;
  const plan = planOpen(m, { long: false, quantity: "1", leverage: 2, slippage: 0.01 });
  assert.ok(!("problem" in plan));
  assert.equal(plan.side, "sell");
  assert.equal(plan.price, "6.0901"); // 6.1517 × 0.99 = 6.090183, down to the tick
  assert.deepEqual(planOpen(m, { long: true, quantity: "0.004", leverage: 2, slippage: 0.01 }), { problem: "The smallest size is 0.01 INJ." });
  assert.deepEqual(planOpen(m, { long: true, quantity: "0.1", leverage: 2, slippage: 0.01 }), { problem: "The smallest order is worth 1 USDC." });
  assert.deepEqual(planOpen(m, { long: true, quantity: "1", leverage: 31, slippage: 0.01 }), { problem: "Leverage goes from 1× to 30×." });
  assert.deepEqual(planOpen(m, { long: true, quantity: "", leverage: 2, slippage: 0.01 }), { problem: "Enter a size." });
});

test("closing a long sells all of it with no margin", () => {
  const m = parseMarket(INJ, 1796270032)!;
  // At 1×, the margin covers the entry price: nothing bounds the close.
  const plan = planClose(m, { long: true, quantity: "12.34", entryPrice: "6", margin: "74.04", cumulativeFundingEntry: "0" }, 0.01);
  assert.ok(!("problem" in plan));
  assert.deepEqual([plan.side, plan.quantity, plan.margin, plan.price], ["sell", "12.34", "0", "6.0901"]);
});

test("a close never names a price past the position's bankruptcy price", () => {
  // The chain's running funding total is 0.5; these positions last settled at 0.45, so a long
  // owes 0.05 a unit and a short is owed it. One more funding at the 0.0625% cap is counted
  // as owed too: 0.000625 × 6.1513 × 10 = 0.0384 of margin.
  const withFunding = { ...INJ, perpetual_info: { ...INJ.perpetual_info, funding_info: { ...INJ.perpetual_info.funding_info, cumulative_funding: "0.500000000000000000" } } };
  const m = parseMarket(withFunding, 1796270032)!;
  assert.equal(m.cumulativeFunding, "0.500000000000000000");
  assert.equal(m.fundingCap, 0.000625);
  const at = (long: boolean, entryPrice: string, margin: string) => ({ long, quantity: "10", entryPrice, margin, cumulativeFundingEntry: "0.45" });
  // A long at 6.5 on 6.5 of margin: 6.5 − (6.5 − 0.5 − 0.0384) / 10 = 5.9038 is bankrupt, over
  // (1 − 0.05% fee) 5.906798, up to the tick: its sell can't go below 5.9068, though 5% under
  // the bid would be 5.8441.
  const long = planClose(m, at(true, "6.5", "6.5"), 0.05);
  assert.ok(!("problem" in long));
  assert.equal(long.price, "5.9068");
  // A short at 5.9 on 3: (5.9 + (3 + 0.5 − 0.0384) / 10) / 1.0005 = 6.243034, down to the
  // tick: its buy goes no higher than 6.243, not 6.4674.
  const short = planClose(m, at(false, "5.9", "3"), 0.05);
  assert.ok(!("problem" in short));
  assert.equal(short.price, "6.243");
  // Past it already at the book's best: no close can fill, so none is sent.
  const lost = { problem: "At today's prices this position has lost more than its margin, so an order can't close it. Liquidation will." };
  assert.deepEqual(planClose(m, at(true, "7", "0.5"), 0.01), lost); // 7.0074 > the 6.1517 bid
  assert.deepEqual(planClose(m, at(false, "5.9", "1"), 0.01), lost); // 6.0431 < the 6.1594 ask
  // Funding counts: owing nothing, the same long's bound is 0.05 lower.
  const settled = planClose(m, { ...at(true, "6.5", "6.5"), cumulativeFundingEntry: "0.5" }, 0.05);
  assert.ok(!("problem" in settled));
  assert.equal(settled.price, "5.8568");
  // Within the bound, the slippage picked stands: 1% under the bid.
  const near = planClose(m, at(true, "6.5", "6.5"), 0.01);
  assert.ok(!("problem" in near));
  assert.equal(near.price, "6.0901");
  assert.deepEqual(planClose(m, { ...at(true, "6.5", "x"), cumulativeFundingEntry: "0.5" }, 0.01), { problem: "The chain's answer for this position can't be read." });
});

test("closing: the PnL after the taker fee, at a fill walked through the book", () => {
  // A long of 2 from 10, closed at 12 with a 0.1% fee: +4 less 0.024.
  assert.ok(Math.abs(closePnl({ long: true, quantity: 2, entryPrice: 10 }, 12, 0.001) - 3.976) < 1e-9);
  // A short of 2 from 10, closed at 12: -4 less 0.024.
  assert.ok(Math.abs(closePnl({ long: false, quantity: 2, entryPrice: 10 }, 12, 0.001) + 4.024) < 1e-9);
  const bids = [
    { price: 11, quantity: 1 },
    { price: 10, quantity: 1 },
  ];
  assert.equal(fillPrice(bids, 1), 11);
  assert.equal(fillPrice(bids, 2), 10.5);
  // Past the levels read, the rest at the last one.
  assert.equal(fillPrice(bids, 4), (11 + 10 + 20) / 4);
  assert.equal(fillPrice([], 1), null);
  const m = { bid: 9, ask: 13, markPrice: 11 };
  // A long sells to the bids, a short buys from the asks; without a book, the best price; without that, the mark.
  assert.equal(closePrice(m, { bids, asks: [{ price: 12, quantity: 5 }] }, true, 2), 10.5);
  assert.equal(closePrice(m, { bids, asks: [{ price: 12, quantity: 5 }] }, false, 2), 12);
  assert.equal(closePrice(m, null, true, 2), 9);
  assert.equal(closePrice({ bid: null, ask: null, markPrice: 11 }, { bids: [], asks: [] }, false, 2), 11);
});

test("take profit and stop loss: the right side of the mark, the worst price past the trigger, liquidation named", () => {
  const m = parseMarket(INJ, 1796270032)!; // mark 6.1513…
  const long = { long: true, quantity: "10", entryPrice: "6", margin: "20", cumulativeFundingEntry: "0" };
  const tp = planTrigger(m, long, { take: true, trigger: "7", slippage: 0.01 });
  assert.ok(!("problem" in tp));
  assert.deepEqual([tp.side, tp.trigger, tp.price, tp.quantity, tp.margin], ["sell", "7", "6.93", "10", "0"]);
  const sl = planTrigger(m, long, { take: false, trigger: "5", slippage: 0.01 });
  assert.ok(!("problem" in sl));
  assert.deepEqual([sl.side, sl.price], ["sell", "4.95"]);
  assert.deepEqual(planTrigger(m, long, { take: true, trigger: "6", slippage: 0.01 }), { problem: "A take profit on a long goes above the mark price, 6.15133.", snapTo: "6.1514", above: true });
  assert.deepEqual(planTrigger(m, long, { take: false, trigger: "6.2", slippage: 0.01 }), { problem: "A stop loss on a long goes below the mark price, 6.15133.", snapTo: "6.1513", above: false });
  assert.deepEqual(planTrigger(m, long, { take: false, trigger: "5.00005", slippage: 0.01 }), { problem: "Prices go in steps of 0.0001." });
  // 20 of margin on 10 at 6 is liquidated near 4.0609: a stop under it never fires first.
  assert.match((planTrigger(m, long, { take: false, trigger: "4", slippage: 0.01 }) as { problem: string }).problem, /^Liquidation comes first, near 4\.0609/);
  // A short the other way round: profit below the mark, the stop above, buying back.
  const short = { ...long, long: false };
  const stp = planTrigger(m, short, { take: true, trigger: "5", slippage: 0.01 });
  assert.ok(!("problem" in stp));
  assert.deepEqual([stp.side, stp.price], ["buy", "5.05"]);
  assert.match((planTrigger(m, short, { take: true, trigger: "7", slippage: 0.01 }) as { problem: string }).problem, /goes below the mark price/);
});

test("a stop's worst price stays where the chain lets the position close", () => {
  const m = parseMarket(INJ, 1796270032)!;
  // 10 of margin on 10 at 6: bankrupt near 5, liquidated near 5.076.
  const thin = { long: true, quantity: "10", entryPrice: "6", margin: "10", cumulativeFundingEntry: "0" };
  const sl = planTrigger(m, thin, { take: false, trigger: "5.1", slippage: 0.05 });
  assert.ok(!("problem" in sl));
  // 5.1 × 0.95 = 4.845 would be past the bound: held at it instead.
  assert.ok(Number(sl.price) > 5 && Number(sl.price) < 5.1, sl.price);
});

test("take-profit levels: a limit one rests at its trigger, a level closes its share, the shares split on the size step", () => {
  const m = parseMarket(INJ, 1796270032)!;
  const long = { long: true, quantity: "10", entryPrice: "6", margin: "20", cumulativeFundingEntry: "0" };
  const tp = planTrigger(m, long, { take: true, trigger: "7", slippage: 0.01, quantity: "4", limit: true });
  assert.ok(!("problem" in tp));
  assert.deepEqual([tp.side, tp.price, tp.quantity, tp.trigger], ["sell", "7", "4", "7"]);
  // 10 at a 0.01 step: 33% is 3.3, and the last takes what's left so all of it closes.
  assert.deepEqual(splitQuantity(m, "10", [33, 33, 34]), ["3.3", "3.3", "3.4"]);
  assert.deepEqual(splitQuantity(m, "10.07", [50, 50]), ["5.03", "5.04"]);
  // Under 100%: each rounds down, and some is left for the stop.
  assert.deepEqual(splitQuantity(m, "10", [25, 25]), ["2.5", "2.5"]);
  assert.deepEqual(splitQuantity(m, "10", [60, 50]), { problem: "The levels add up to 110%: at most 100%." });
  assert.deepEqual(splitQuantity(m, "0.02", [10, 90]), { problem: "A level is smaller than the market's size step, 0.01 INJ." });
  assert.deepEqual(splitQuantity(m, "10", [0, 100]), { problem: "Each level closes 1% to 100% of the position." });
});

test("the fee discount: the account's tier and rates, on the markets it covers, never on a rebate", async () => {
  const lcd = {
    get: async (path: string) =>
      path.includes("fee_discount_account_info")
        ? { tier_level: "2", account_info: { maker_discount_rate: "0.2", taker_discount_rate: "0.15", staked_amount: "0", volume: "0" } }
        : { fee_discount_schedule: { quote_denoms: [INJ.market.quote_denom], disqualified_market_ids: ["0xDEAD"] } },
  } as unknown as Lcd;
  const d = await feeDiscount(lcd, "inj1test");
  assert.deepEqual(d, { tier: 2, maker: 0.2, taker: 0.15, quoteDenoms: [INJ.market.quote_denom], disqualified: ["0xdead"] });
  const m = parseMarket(INJ, 1796270032)!; // maker -0.005%, taker 0.05%
  const f = discountedFees(m, d);
  assert.equal(f.applies, true);
  assert.equal(f.maker, m.makerFee); // a rebate stays as it is
  assert.ok(Math.abs(f.taker - 0.0005 * 0.85) < 1e-12);
  assert.deepEqual(discountedFees({ ...m, quoteDenom: "peggy0xother" }, d), { maker: m.makerFee, taker: m.takerFee, applies: false });
});

test("the markets with orders, from an account's order counts", async () => {
  const a = `0x${"aa".repeat(32)}`;
  const b = `0x${"BB".repeat(32)}`;
  const zeros = { vanilla_limit_order_count: 0, reduce_only_limit_order_count: 0, vanilla_conditional_order_count: 0, reduce_only_conditional_order_count: 0 };
  const lcd = {
    get: async () => ({
      metadata: [
        { metadata: { ...zeros, reduce_only_conditional_order_count: 2 }, market_id: a, isBuy: false },
        { metadata: { ...zeros, vanilla_limit_order_count: "1" }, market_id: b, isBuy: true },
        { metadata: zeros, market_id: `0x${"cc".repeat(32)}`, isBuy: true },
        { metadata: { ...zeros, vanilla_limit_order_count: 1 }, market_id: "junk", isBuy: true },
      ],
    }),
  } as unknown as Lcd;
  assert.deepEqual(await marketsWithOrders(lcd, `0x${"11".repeat(32)}`), [a, b.toLowerCase()]);
});

test("a waiting order's kind comes from which side of the mark it waits on", () => {
  assert.equal(triggerKind({ long: false, trigger: 7 }, 6), "take"); // a long's take profit
  assert.equal(triggerKind({ long: false, trigger: 5 }, 6), "stop");
  assert.equal(triggerKind({ long: true, trigger: 5 }, 6), "take"); // a short's
  assert.equal(triggerKind({ long: true, trigger: 7 }, 6), "stop");
});

test("margin out of a position: no more than the reduce ratio leaves, at entry and at the mark", () => {
  // INJ: mark 6.1513…, reduce ratio 0.1 (as mainnet's INJ/USDT, 2026-12-05).
  const m = { ...parseMarket(INJ, 1796270032)!, reduceMarginRatio: 0.1, cumulativeFunding: "0" };
  const long = { long: true, quantity: "10", entryPrice: "6", margin: "20", cumulativeFundingEntry: "0" };
  // By entry: 20 − 0.1 × 60 = 14. By the mark (6.1513… × 0.995 = 6.1205…): 20 + 1.205… − 6.1205… = 15.08…
  assert.equal(mostRemovable(m, long), 14_000_000n - 1n);
  // A short at a loss: the mark binds. 20 + (6 − 6.1820…) × 10 − 0.1 × 61.820… = 11.99… (mark 0.5% higher).
  const short = { ...long, long: false };
  const most = Number(mostRemovable(m, short)) / 1e6;
  assert.ok(most > 11.9 && most < 12.1, String(most));
  // Funding owed comes out first: a long owing 0.05 a unit has 0.5 less to take.
  assert.equal(mostRemovable({ ...m, cumulativeFunding: "0.05" }, long), 13_500_000n - 1n);
  assert.equal(fundingOwed({ ...m, cumulativeFunding: "0.05" }, long), 0.5);
  assert.equal(fundingOwed({ ...m, cumulativeFunding: "0.05" }, short), -0.5);
  // Thin margin: nothing can come out.
  assert.equal(mostRemovable(m, { ...long, margin: "5" }), 0n);
});

test("liquidation comes first counts the funding the position owes, as the chain does", () => {
  // Maintenance 2%: 100 long at 5.30 with 26.5 of margin, owing 8.91 of funding (0.0891 a unit).
  const m = { ...parseMarket(INJ, 1796270032)!, maintenanceMarginRatio: 0.02, cumulativeFunding: "0.0891" };
  const long = { long: true, quantity: "100", entryPrice: "5.3", margin: "26.5", cumulativeFundingEntry: "0" };
  // (26.5 − 8.91 + 100 (p − 5.3)) = 0.02 × 100 p at 5.2287; with the margin alone, 5.1378.
  assert.ok(Math.abs(liquidationPrice(m, long)! - 5.2287) < 1e-4);
  assert.ok(Math.abs(liquidationPrice({ ...m, cumulativeFunding: "0" }, long)! - 5.1378) < 1e-4);
  assert.ok(Math.abs(liquidationPrice(m, long, 30)! - (30 - 8.91 - 530) / -98) < 1e-9, "another margin, less the funding");
  // The field turns to the nearest stop liquidation doesn't beat, a tick above it, and that one plans.
  assert.deepEqual(planTrigger(m, long, { take: false, trigger: "5.18", slippage: 0.01 }), { problem: "Liquidation comes first, near 5.22867: set the stop above it.", snapTo: "5.2287", above: true });
  assert.ok(!("problem" in planTrigger(m, long, { take: false, trigger: "5.2287", slippage: 0.01 })));
  // A short's goes a tick below; none when the mark is past where it would go.
  const short = { long: false, quantity: "100", entryPrice: "5.3", margin: "26.5", cumulativeFundingEntry: "0" };
  const ms = { ...m, cumulativeFunding: "0", markPrice: 5.3 };
  const sl = planTrigger(ms, short, { take: false, trigger: "9", slippage: 0.01 }) as { problem: string; snapTo?: string };
  assert.ok(sl.snapTo !== undefined && Number(sl.snapTo) < liquidationPrice(ms, short)!);
  assert.ok(!("problem" in planTrigger(ms, short, { take: false, trigger: sl.snapTo!, slippage: 0.01 })));
  assert.equal((planTrigger({ ...m, markPrice: 5.2 }, long, { take: false, trigger: "5.1", slippage: 0.01 }) as { snapTo?: string }).snapTo, undefined);
  assert.ok(!("problem" in planTrigger(m, long, { take: false, trigger: "5.24", slippage: 0.01 })));
});

test("a trigger as it's typed turns to the nearest one liquidation doesn't beat once no digits could save it", () => {
  const plan = { snapTo: "5.2287", above: true };
  // A long: "5" could become 5.3, "5.2" 5.25, "5.228" 5.2289; "5.1" and "5.2286" can't.
  for (const v of ["5", "5.", "5.2", "5.22", "5.228"]) assert.equal(triggerAsTyped(v, plan), v);
  for (const v of ["5.1", "4.9", "5.2286"]) assert.equal(triggerAsTyped(v, plan), "5.2287");
  // A short's only grows as it's typed: at once.
  assert.equal(triggerAsTyped("0.2", { snapTo: "0.130025", above: false }), "0.130025");
  // Nothing to turn to: as typed.
  assert.equal(triggerAsTyped("5.1", {}), "5.1");
  assert.equal(triggerAsTyped("5.1", null), "5.1");
});

test("prices in sentences are plain decimals, never exponents", () => {
  assert.equal(plainPrice(9.5e-7), "0.00000095");
  assert.equal(plainPrice(5.228673469387755, 5), "5.2287");
  assert.equal(plainPrice(64210.5), "64210.5");
});

test("a stop-limit's margin holds at its trigger with the mark past it: a take's by 1%, a stop's by a quarter", () => {
  const m = parseMarket(INJ, 1796270032)!; // mark 6.1513…, initial ratio 0.033333
  // A buy waiting for the mark to fall to 5.1444, then resting there, at 30×.
  const plan = planStopLimit(m, { long: true, quantity: "10", price: "5.1444", leverage: 30, trigger: "5.1444" });
  assert.ok(!("problem" in plan));
  assert.deepEqual([plan.kind, plan.trigger, plan.side, plan.price], ["take", "5.1444", "buy", "5.1444"]);
  // The chain's check when it fires (`TriggerConditionalDerivativeLimitOrder`), for a buy:
  // margin ≥ q × (ratio × mark + price − mark).
  const needs = (mark: number) => 10 * (0.033333 * mark + 5.1444 - mark);
  assert.ok(Number(plan.margin) >= needs(5.1444 * (1 - 0.0099)), plan.margin);
  // With a quarter percent, the mark 0.30% past the trigger would drop it.
  const old = planLimit({ ...m, markPrice: 5.1444, bid: null, ask: null }, { long: true, quantity: "10", price: "5.1444", leverage: 30, markBuffer: 0.0025 });
  assert.ok(!("problem" in old));
  assert.ok(Number(old.margin) < needs(5.1444 * (1 - 0.003)), old.margin);
  // A buy above the mark is a stop: it fires with the mark rising past it, the order's way.
  const stop = planStopLimit(m, { long: true, quantity: "10", price: "6.3", leverage: 5, trigger: "6.25" });
  assert.ok(!("problem" in stop));
  assert.equal(stop.kind, "stop");
  assert.deepEqual(planStopLimit(m, { long: true, quantity: "10", price: "6", leverage: 5, trigger: "6.00005" }), { problem: "Prices go in steps of 0.0001." });
  assert.deepEqual(planStopLimit({ ...m, markPrice: 6 }, { long: true, quantity: "10", price: "6", leverage: 5, trigger: "6" }), { problem: "The trigger is the mark price now: place a limit order instead." });
});

test("post only holds the maker fee, none for a rebate", () => {
  const m = parseMarket(INJ, 1796270032)!; // maker −0.005%, taker 0.05%
  const plan = planLimit(m, { long: true, quantity: "10", price: "6", leverage: 5, postOnly: true });
  assert.ok(!("problem" in plan));
  assert.deepEqual([plan.margin, plan.spend, plan.fee], ["12", 12_000_000n, 0]);
  const paid = planLimit({ ...m, makerFee: 0.0002 }, { long: true, quantity: "10", price: "6", leverage: 5, postOnly: true });
  assert.ok(!("problem" in paid));
  assert.equal(paid.spend, 12_000_000n + 12_000n); // 0.02% of 60
});

test("a limit's take profit and stop loss go on the far sides of its price", () => {
  assert.equal(entryGuardProblem({ long: true, entry: "5.5", take: "6", stop: "5" }), null);
  assert.equal(entryGuardProblem({ long: true, entry: "5.5", take: "5.4" }), "The take profit goes above the order's price, 5.5.");
  assert.equal(entryGuardProblem({ long: true, entry: "5.5", stop: "5.5" }), "The stop loss goes below the order's price, 5.5.");
  assert.equal(entryGuardProblem({ long: false, entry: "5.5", take: "5", stop: "6" }), null);
  assert.equal(entryGuardProblem({ long: false, entry: "5.50", take: "5.6" }), "The take profit goes below the order's price, 5.5.");
  assert.equal(entryGuardProblem({ long: false, entry: "5.5", stop: "5.2" }), "The stop loss goes above the order's price, 5.5.");
});

test("with the mark exactly at a waiting order's trigger, its kind comes from the position's entry", () => {
  // A long's close (a sell) at 6 with the mark at 6: profit over an entry of 5, a loss under 7.
  assert.equal(triggerKind({ long: false, trigger: 6 }, 6, 5), "take");
  assert.equal(triggerKind({ long: false, trigger: 6 }, 6, 7), "stop");
  // A short's (a buy) the other way.
  assert.equal(triggerKind({ long: true, trigger: 6 }, 6, 7), "take");
  assert.equal(triggerKind({ long: true, trigger: 6 }, 6, 5), "stop");
  // Away from the mark the entry doesn't matter.
  assert.equal(triggerKind({ long: false, trigger: 5 }, 6, 4), "stop");
});

test("margin comes out only on markets whose price feed the chain lets it", () => {
  const withOracle = (t: string | undefined) => parseMarket({ ...INJ, market: { ...INJ.market, ...(t ? { oracle_type: t } : {}) } }, 1796270032)!;
  assert.equal(withOracle("PythPro").oracleType, "PythPro");
  assert.equal(marginRemovable(withOracle("PythPro")), true);
  assert.equal(marginRemovable(withOracle("Provider")), false);
  assert.equal(marginRemovable(withOracle(undefined)), true, "not said: the chain decides");
  assert.equal(withOracle("<b>x</b>").oracleType, null);
});

const ORDER = `0x${"cd".repeat(32)}`;
const book = (orders: unknown[]) => ({ get: async () => ({ orders }) }) as unknown as Lcd;

test("an order as the chain lists it keeps its exact decimals: what's left to fill, never a float's", async () => {
  const [a, b] = await openPerpOrders(
    book([
      { order_hash: ORDER, isBuy: true, price: "5.200000000000000000", quantity: "1.100000000000000000", fillable: "0.300000000000000000", margin: "1.144000000000000000" },
      { order_hash: ORDER, isBuy: false, price: "5.2", quantity: "0.23", fillable: "0.01", margin: "0" },
    ]),
    "m",
    "s",
  );
  assert.deepEqual(a!.exact, { price: "5.2", quantity: "1.1", fillable: "0.3", margin: "1.144" });
  assert.equal(leftToFill(a!), "0.3");
  assert.equal(leftToFill(b!), "0.01");
  // Without the chain's decimals, the floats are put back on a sensible digit.
  assert.equal(leftToFill({ quantity: 1.1, filled: 0.8 }), "0.3");
  assert.equal(leftToFill({ quantity: 0.23, filled: 0.22 }), "0.01");
  const [t] = await openPerpTriggers(book([{ order_hash: ORDER, isBuy: false, price: "8", quantity: "10", margin: "0", triggerPrice: "8" }]), "m", "s");
  assert.deepEqual(t!.exact, { price: "8", quantity: "10", fillable: "10", margin: "0" });
});

test("a cancel's refund is the chain's sum: margin for what's left, and the fee held on it", async () => {
  const m = parseMarket(INJ, 1796270032)!; // maker −0.005% (holds none), taker 0.05%
  // 100 at 5.20 with 52 of margin, 60 filled: 40 × 52 / 100 back, no fee held at a rebate.
  const [partly] = await openPerpOrders(book([{ order_hash: ORDER, isBuy: true, price: "5.2", quantity: "100", fillable: "40", margin: "52" }]), "m", "s");
  assert.equal(cancelRefund(m, partly!), 20_800_000n);
  // A maker fee held on the 40 left: 40 × 5.2 × 0.02%.
  assert.equal(cancelRefund({ ...m, makerFee: 0.0002 }, partly!), 20_841_600n);
  // A stop-limit still waiting held the taker fee on all of it.
  const [waiting] = await openPerpTriggers(book([{ order_hash: ORDER, isBuy: true, price: "5.2", quantity: "100", margin: "52", triggerPrice: "5.1" }]), "m", "s");
  assert.equal(cancelRefund(m, waiting!), 52_260_000n);
  // One that only reduces held nothing.
  const [reduce] = await openPerpOrders(book([{ order_hash: ORDER, isBuy: false, price: "5.2", quantity: "10", fillable: "10", margin: "0" }]), "m", "s");
  assert.equal(cancelRefund(m, reduce!), 0n);
});

test("sized by margin: its value at the worst (or limit) price, down to the size step; the most a balance pays for, fee and all", () => {
  const m = parseMarket(INJ, 1796270032)!;
  // 12.442 × 5 = 62.21 at 6.221: 10 INJ, as planOpen's own example.
  assert.equal(quantityForMargin(m, { long: true, margin: "12.442", leverage: 5, slippage: 0.01 }), "10");
  // Down to the 0.01 step; at a limit price of its own.
  assert.equal(quantityForMargin(m, { long: true, margin: "10", leverage: 3, slippage: 0.01, price: "6" }), "5");
  assert.equal(quantityForMargin(m, { long: true, margin: "0.001", leverage: 1, slippage: 0.01 }), "0");
  assert.equal(quantityForMargin(m, { long: true, margin: "10", leverage: 3, slippage: 0.01, price: "0" }), null);
  // 12.473105 USDC pays 12.442 of margin and 0.05% of five times it: to the cent, 12.44.
  assert.equal(mostMargin(m, 12_473_105n, 5), "12.44");
  assert.equal(mostMargin(m, 0n, 5), "0");
  assert.equal(mostMargin({ ...m, takerFee: 0 }, 5_000_000n, 2), "5");
});

test("sized by margin near the most leverage: made smaller so the plan's margin is what was typed, never more", () => {
  const m = parseMarket(INJ, 1796270032)!;
  const most = maxLeverageOf(m);
  let trimmed = 0;
  // At the most leverage the chain asks more margin than the leverage does: the first size's
  // plan asks more than typed, the fitted one at most what was typed, and at most one size
  // step under it.
  for (const typed of ["99", "97.56", "12.44", "1000"]) {
    const first = quantityForMargin(m, { long: true, margin: typed, leverage: most, slippage: 0.01 })!;
    const p1 = planOpen(m, { long: true, quantity: first, leverage: most, slippage: 0.01 });
    assert.ok(!("problem" in p1), typed);
    const fitted = fitToMargin(m, first, p1.margin, typed)!;
    if (fitted !== first) trimmed++;
    const p2 = planOpen(m, { long: true, quantity: fitted, leverage: most, slippage: 0.01 });
    assert.ok(!("problem" in p2), typed);
    assert.ok(Number(p2.margin) <= Number(typed) + 1e-9, `${typed}: ${p2.margin}`);
    const step = Number(m.minQuantityTick);
    const next = planOpen(m, { long: true, quantity: String(Number(fitted) + step), leverage: most, slippage: 0.01 });
    assert.ok(!("problem" in next) && Number(next.margin) > Number(typed) - 1e-9 || Number(p1.margin) <= Number(typed), `${typed}: not the biggest that fits`);
  }
  assert.ok(trimmed > 0, "no size was trimmed");
  // Already within what was typed: the same size.
  assert.equal(fitToMargin(m, "10", "12.442", "12.442"), "10");
  assert.equal(fitToMargin(m, "10", "x", "12"), null);
});

test("a trigger the mark passed before it landed reads as that", () => {
  const log = "failed to execute message; message index: 1: order type TAKE_BUY incompatible with trigger price 0.094752000000000000 and markPrice 0.094632032840420907: invalid trigger price";
  assert.equal(plainChainLog(log), "The mark moved to 0.094632 before this landed, past your take profit at 0.094752. Nothing changed: set it a little further from the mark.");
  assert.equal(plainChainLog("failed to execute message; message index: 0: out of gas"), "Out of gas");
});

test("a refused trigger names which kind the mark passed", () => {
  assert.equal(triggerPassed("failed to execute message; message index: 1: order type TAKE_BUY incompatible with trigger price 0.0947 and markPrice 0.0946: invalid trigger price"), "take");
  assert.equal(triggerPassed("order type STOP_SELL incompatible with trigger price 5 and markPrice 4.9"), "stop");
  assert.equal(triggerPassed("out of gas"), null);
});
