// The markets a site's orders name, read from the user's own endpoint for the review: what the
// risk rules weigh an order against (a derivative order's mark price, a spot order's book),
// never what the site says. One market per read, so the endpoint learns only the markets the
// request already names (it sees the transaction itself when it is sent).
//
// - **Derivative.** `derivative/markets/{id}`: the market, its mark price and funding, as
//   perps.ts reads the whole list.
// - **Spot.** `spot/full_market/{id}?with_mid_price_and_tob=true`: the market (its tokens,
//   their decimals, its fees) and the best bid and ask, plain decimals in the quote token
//   (checked on testnet 2026-12-04).

import type { Lcd } from "./lcd.ts";
import type { NetworkId } from "./networks.ts";
import { parseMarket, type PerpMarket } from "./perps.ts";
import { isObject } from "./pool.ts";
import { knownToken, shortDenom } from "./tokens.ts";

const MARKET_ID = /^0x[0-9a-f]{64}$/;
/** A plain decimal as the chain writes one ("4.703000000000000000"). */
const PLAIN_DEC = /^[0-9]{1,40}(\.[0-9]{1,18})?$/;

/** A spot market as the rules weigh an order on it. */
export type SpotMarketRead = {
  id: string;
  /** "INJ/USDT", from the wallet's names for its two tokens (a market's own ticker is its
   *  creator's, who could name any tokens). */
  ticker: string;
  base: string;
  quote: string;
  baseDenom: string;
  quoteDenom: string;
  baseDecimals: number;
  quoteDecimals: number;
  /** The best bid and ask as the chain gave them, plain decimals; "" when that side is empty. */
  bid: string;
  ask: string;
  /** The taker fee rate, a plain decimal; "0" when the chain gave none or a rebate. */
  takerFee: string;
};

/** A token's name in a market's ticker: the wallet's symbol for a token on its list, else the
 *  denom (shortened). */
function symbolOf(network: NetworkId, denom: string): string {
  return knownToken(network, denom)?.symbol ?? shortDenom(denom);
}

/** A trimmed plain decimal, or "" for anything else. */
function plain(v: unknown): string {
  if (typeof v !== "string" || !PLAIN_DEC.test(v)) return "";
  const t = v.includes(".") ? v.replace(/0+$/, "").replace(/\.$/, "") : v;
  return t === "" ? "0" : t;
}

/** One spot market from the chain's answer, or null when it isn't one the rules can weigh
 *  against. */
export function parseSpotMarket(network: NetworkId, body: unknown): SpotMarketRead | null {
  const full = isObject(body) && isObject(body["market"]) ? body["market"] : null;
  const m = full && isObject(full["market"]) ? full["market"] : null;
  if (!m) return null;
  const [id, base, quote] = [m["market_id"], m["base_denom"], m["quote_denom"]];
  const [bd, qd] = [m["base_decimals"], m["quote_decimals"]];
  if (typeof id !== "string" || !MARKET_ID.test(id) || typeof base !== "string" || !base || typeof quote !== "string" || !quote) return null;
  if (typeof bd !== "number" || typeof qd !== "number" || !Number.isInteger(bd) || !Number.isInteger(qd) || bd < 0 || bd > 36 || qd < 0 || qd > 36) return null;
  const tob = isObject(full!["mid_price_and_tob"]) ? full!["mid_price_and_tob"] : {};
  const side = (v: unknown) => {
    const p = plain(v);
    return p && Number(p) > 0 ? p : "";
  };
  const fee = typeof m["taker_fee_rate"] === "string" ? plain(m["taker_fee_rate"]) : "";
  const [b, q] = [symbolOf(network, base), symbolOf(network, quote)];
  return {
    id,
    ticker: `${b}/${q}`,
    base: b,
    quote: q,
    baseDenom: base,
    quoteDenom: quote,
    baseDecimals: bd,
    quoteDecimals: qd,
    bid: side(tob["best_buy_price"]),
    ask: side(tob["best_sell_price"]),
    takerFee: fee || "0",
  };
}

/** A spot market and the top of its book, now; null when the chain doesn't have it. */
export async function spotMarket(lcd: Lcd, network: NetworkId, marketId: string): Promise<SpotMarketRead | null> {
  if (!MARKET_ID.test(marketId)) throw new RangeError("market");
  const r = parseSpotMarket(network, await lcd.get(`/injective/exchange/v2/spot/full_market/${marketId}?with_mid_price_and_tob=true`));
  return r && r.id === marketId ? r : null;
}

/** A perpetual market and its mark price, now; null when the chain doesn't have it (or it
 *  isn't a perpetual). */
export async function perpMarket(lcd: Lcd, marketId: string, nowSec: number): Promise<PerpMarket | null> {
  if (!MARKET_ID.test(marketId)) throw new RangeError("market");
  const body = await lcd.get(`/injective/exchange/v2/derivative/markets/${marketId}`);
  const r = parseMarket(isObject(body) ? body["market"] : null, nowSec);
  return r && r.id === marketId ? r : null;
}
