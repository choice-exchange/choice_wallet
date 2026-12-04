import assert from "node:assert/strict";
import { test } from "node:test";

import type { Lcd } from "../src/lcd.ts";
import { parseSpotMarket, perpMarket, spotMarket } from "../src/markets.ts";

// INJ/USDT on testnet as the chain gave it (2026-12-04), trimmed to what is read.
const ID = "0x0611780ba69656949525013d947713300f56c37b6175e02f26bffa495c3208fe";
const USDT = "peggy0x87aB3B4C8661e07D6372361211B96ed4Dc36B1B5";
const spot = (over: Record<string, unknown> = {}, tob: Record<string, unknown> = { best_buy_price: "4.703000000000000000", best_sell_price: "7.236000000000000000" }) => ({
  market: {
    market: { ticker: "INJ/USDT", base_denom: "inj", quote_denom: USDT, maker_fee_rate: "-0.000050000000000000", taker_fee_rate: "0.000500000000000000", market_id: ID, base_decimals: 18, quote_decimals: 6, ...over },
    mid_price_and_tob: tob,
  },
});

const lcdOf = (answers: Record<string, unknown>) => ({ get: async (path: string) => answers[path] }) as unknown as Lcd;

test("a spot market reads its tokens, decimals, fee and top of book", () => {
  assert.deepEqual(parseSpotMarket("testnet", spot()), {
    id: ID,
    ticker: "INJ/USDT",
    base: "INJ",
    quote: "USDT",
    baseDenom: "inj",
    quoteDenom: USDT,
    baseDecimals: 18,
    quoteDecimals: 6,
    bid: "4.703",
    ask: "7.236",
    takerFee: "0.0005",
  });
});

test("a spot market's ticker comes from the wallet's names, not its creator's", () => {
  const scam = "factory/inj1x/scam";
  const r = parseSpotMarket("testnet", spot({ ticker: "INJ/USDT", base_denom: scam }));
  assert.deepEqual([r?.ticker, r?.base], ["factory/inj1x/scam/USDT", scam]);
});

test("an empty side, a rebate fee, or a bad answer", () => {
  const r = parseSpotMarket("testnet", spot({ taker_fee_rate: "-0.0001" }, { best_buy_price: null, best_sell_price: "0.000000000000000000" }));
  assert.deepEqual([r?.bid, r?.ask, r?.takerFee], ["", "", "0"]);
  for (const bad of [{ market_id: "0x12" }, { base_decimals: "18" }, { quote_decimals: 40 }, { base_denom: "" }]) assert.equal(parseSpotMarket("testnet", spot(bad)), null, JSON.stringify(bad));
  assert.equal(parseSpotMarket("testnet", { market: null }), null);
});

test("each read asks for the one market named, and wants that market back", async () => {
  const path = `/injective/exchange/v2/spot/full_market/${ID}?with_mid_price_and_tob=true`;
  assert.equal((await spotMarket(lcdOf({ [path]: spot() }), "testnet", ID))?.id, ID);
  const other = `0x${"ab".repeat(32)}`;
  assert.equal(await spotMarket(lcdOf({ [`/injective/exchange/v2/spot/full_market/${other}?with_mid_price_and_tob=true`]: spot() }), "testnet", other), null);
  await assert.rejects(spotMarket(lcdOf({}), "testnet", "0x12"), RangeError);
  const perp = `0x${"cd".repeat(32)}`;
  const body = {
    market: {
      market: { ticker: "ETH/USDC PERP", quote_denom: "peggy0x", market_id: perp, initial_margin_ratio: "0.05", maintenance_margin_ratio: "0.02", taker_fee_rate: "0.0005", isPerpetual: true, quote_decimals: 6 },
      mark_price: "1546.144573364189587497",
    },
  };
  const m = await perpMarket(lcdOf({ [`/injective/exchange/v2/derivative/markets/${perp}`]: body }), perp, 0);
  assert.equal(m?.markPrice, 1546.144573364189587497);
  assert.equal(await perpMarket(lcdOf({ [`/injective/exchange/v2/derivative/markets/${other}`]: body }), other, 0), null);
});
