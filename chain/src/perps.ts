// Perpetual futures on the INJ orderbook (the exchange module's derivative markets), read from
// the chain on the user's own endpoints: no indexer, nothing asked about the account but its
// own positions. Display only: nothing here reaches a transaction.
//
// The exchange module's v2 queries give market prices and a position's quantity, entry price
// and margin as plain decimals ("6.1591" USDC, "350.16" INJ), not in base units. Trading
// account deposits are the exception: those come in base units with a decimal tail
// ("1827998061096233100000.0" is 1,828 INJ; see inventory.ts). Checked on mainnet 2026-12-03.
//
// - **Markets.** `derivative/markets?status=Active&with_mid_price_and_tob=true`: each market's
//   ticker, margin ratios, fees, tick sizes, mark price, best bid and ask, and its funding
//   state.
// - **Funding.** Through each funding interval the chain adds the book's premium over the
//   mark price, times the seconds it held, into `cumulative_price`; the rate charged at the
//   next funding is that average, spread over 24 hours, plus the hourly interest rate, within
//   the hourly cap. The estimate
//   here is that sum so far: the figure the next funding would charge if nothing moved.
// - **Orderbook.** `derivative/orderbook/{id}`: price levels, best first.
// - **The past day.** The chain keeps no history, so each market's 24 hours (open, high, low,
//   change, turnover) come from Injective's public market-data service: the whole list in one
//   ask, the same for every user, so it learns nothing about which markets anyone looks at.
//   Display only, like the USD prices, and off with them.
// - **A position.** Isolated margin: its profit or loss at the mark price, and the price at
//   which its margin falls to the maintenance requirement (where liquidation starts).

import type { Lcd } from "./lcd.ts";
import type { NetworkId } from "./networks.ts";
import { isObject, type Fetch } from "./pool.ts";

export type PerpMarket = {
  id: string;
  /** Its past 24 hours, when the market-data service answered (and USD values are on). */
  day?: PerpDay;
  /** "INJ/USDC PERP". */
  ticker: string;
  /** What it tracks: "INJ". */
  base: string;
  quoteDenom: string;
  quoteDecimals: number;
  markPrice: number;
  bid: number | null;
  ask: number | null;
  initialMarginRatio: number;
  maintenanceMarginRatio: number;
  makerFee: number;
  takerFee: number;
  minPriceTick: number;
  minQuantityTick: number;
  minNotional: number;
  /** The next funding's rate as things stand, per funding interval (an hour), as a fraction;
   *  null when the chain didn't say. Positive: longs pay shorts. */
  funding: number | null;
  /** Unix seconds. */
  nextFunding: number | null;
};

export type BookLevel = { price: number; quantity: number };
export type PerpBook = { bids: BookLevel[]; asks: BookLevel[] };

/** A chain decimal as a float, or null. Display only. */
function num(v: unknown): number | null {
  if (typeof v !== "string" && typeof v !== "number") return null;
  const n = Number(v);
  return Number.isFinite(n) ? n : null;
}

/** "INJ/USDC PERP" → "INJ"; "LIV-PERP" → "LIV". */
export function perpBase(ticker: string): string {
  return ticker.split(/[/ -]/)[0]?.trim() || ticker;
}

/** The next funding's estimated rate (see the top of the file). */
export function fundingEstimate(info: unknown, nowSec: number): number | null {
  if (!isObject(info)) return null;
  const market = isObject(info["market_info"]) ? info["market_info"] : null;
  const funding = isObject(info["funding_info"]) ? info["funding_info"] : null;
  if (!market || !funding) return null;
  const cap = num(market["hourly_funding_rate_cap"]);
  const interest = num(market["hourly_interest_rate"]) ?? 0;
  const cumulative = num(funding["cumulative_price"]);
  const next = num(market["next_funding_timestamp"]);
  const interval = num(market["funding_interval"]);
  if (cap === null || cumulative === null || next === null || !interval) return null;
  // Sampled since the interval began; `last_timestamp` is the last sample, not the start.
  const elapsed = nowSec - (next - interval);
  const premium = elapsed > 0 ? cumulative / elapsed / 24 : 0;
  return Math.max(-cap, Math.min(cap, premium + interest));
}

/** One market from the chain's answer, or null when it isn't one the wallet can show. */
export function parseMarket(m: unknown, nowSec: number): PerpMarket | null {
  if (!isObject(m) || !isObject(m["market"])) return null;
  const k = m["market"];
  const id = k["market_id"];
  const ticker = k["ticker"];
  const mark = num(m["mark_price"]);
  const imr = num(k["initial_margin_ratio"]);
  const mmr = num(k["maintenance_margin_ratio"]);
  if (typeof id !== "string" || !/^0x[0-9a-f]{64}$/.test(id) || typeof ticker !== "string" || k["isPerpetual"] !== true || mark === null || mark <= 0 || !imr || imr <= 0 || mmr === null) return null;
  const tob = isObject(m["mid_price_and_tob"]) ? m["mid_price_and_tob"] : {};
  const perpetual = isObject(m["perpetual_info"]) ? m["perpetual_info"] : null;
  const next = perpetual && isObject(perpetual["market_info"]) ? num(perpetual["market_info"]["next_funding_timestamp"]) : null;
  return {
    id,
    ticker,
    base: perpBase(ticker),
    quoteDenom: String(k["quote_denom"] ?? ""),
    quoteDecimals: num(k["quote_decimals"]) ?? 6,
    markPrice: mark,
    bid: num(tob["best_buy_price"]),
    ask: num(tob["best_sell_price"]),
    initialMarginRatio: imr,
    maintenanceMarginRatio: mmr,
    makerFee: num(k["maker_fee_rate"]) ?? 0,
    takerFee: num(k["taker_fee_rate"]) ?? 0,
    minPriceTick: num(k["min_price_tick_size"]) ?? 0,
    minQuantityTick: num(k["min_quantity_tick_size"]) ?? 0,
    minNotional: num(k["min_notional"]) ?? 0,
    funding: fundingEstimate(perpetual, nowSec),
    nextFunding: next,
  };
}

/** Every active perpetual market. */
export async function perpMarkets(lcd: Lcd, nowSec: number): Promise<PerpMarket[]> {
  const body = await lcd.get("/injective/exchange/v2/derivative/markets?status=Active&with_mid_price_and_tob=true");
  const list = isObject(body) && Array.isArray(body["markets"]) ? body["markets"] : [];
  return list.flatMap((m: unknown) => {
    const p = parseMarket(m, nowSec);
    return p ? [p] : [];
  });
}

function levels(v: unknown): BookLevel[] {
  if (!Array.isArray(v)) return [];
  return v.flatMap((l: unknown) => {
    const price = isObject(l) ? num(l["p"]) : null;
    const quantity = isObject(l) ? num(l["q"]) : null;
    return price !== null && quantity !== null && price > 0 && quantity > 0 ? [{ price, quantity }] : [];
  });
}

/** The top `limit` price levels each side, best first. */
export async function perpBook(lcd: Lcd, marketId: string, limit = 8): Promise<PerpBook> {
  if (!/^0x[0-9a-f]{64}$/.test(marketId)) throw new RangeError("market");
  const body = await lcd.get(`/injective/exchange/v2/derivative/orderbook/${marketId}?limit=${limit}`);
  const bids = levels(isObject(body) ? body["buys_price_level"] : null).sort((a, b) => b.price - a.price);
  const asks = levels(isObject(body) ? body["sells_price_level"] : null).sort((a, b) => a.price - b.price);
  return { bids: bids.slice(0, limit), asks: asks.slice(0, limit) };
}

/** A position at the mark price: what it's worth, its profit or loss (on its margin), its
 *  effective leverage, and where liquidation starts (null when it can't be reached). */
export function positionAt(p: { long: boolean; quantity: number; entryPrice: number; margin: number }, mark: number, maintenanceMarginRatio: number) {
  const { long, quantity: q, entryPrice: entry, margin } = p;
  const pnl = (long ? mark - entry : entry - mark) * q;
  const notional = mark * q;
  // Margin + PnL(price) = maintenance ratio × price × quantity, solved for the price.
  const liquidation = long ? (entry * q - margin) / (q * (1 - maintenanceMarginRatio)) : (entry * q + margin) / (q * (1 + maintenanceMarginRatio));
  return {
    pnl,
    pnlOnMargin: margin > 0 ? pnl / margin : 0,
    notional,
    leverage: margin + pnl > 0 ? notional / (margin + pnl) : null,
    liquidation: Number.isFinite(liquidation) && liquidation > 0 ? liquidation : null,
  };
}

/** Injective's public market-data service, per network: each market's past 24 hours. */
export const PERP_STATS: Record<NetworkId, string> = {
  mainnet: "https://sentry.exchange.grpc-web.injective.network/api/chronos/v1/derivative/market_summary_all?resolution=24h",
  testnet: "https://testnet.sentry.exchange.grpc-web.injective.network/api/chronos/v1/derivative/market_summary_all?resolution=24h",
};

/** A market's past 24 hours. `change` is a fraction (0.05 is up 5%); `volume` is the dollar
 *  turnover. */
export type PerpDay = { change: number; volume: number; high: number; low: number };

/** Every market's past 24 hours, by market ID. A market the service doesn't answer for, or
 *  answers for oddly, is absent. */
export async function fetchPerpStats(fetch: Fetch, url: string): Promise<Map<string, PerpDay>> {
  const r = await fetch(url, { signal: AbortSignal.timeout(8000) });
  if (!r.ok) throw new Error(`market data: HTTP ${r.status}`);
  const body: unknown = await r.json();
  if (!Array.isArray(body)) throw new Error("market data: unexpected response");
  const out = new Map<string, PerpDay>();
  for (const x of body) {
    if (!isObject(x) || typeof x["marketId"] !== "string" || !/^0x[0-9a-f]{64}$/.test(x["marketId"])) continue;
    const change = num(x["change"]);
    const volume = num(x["volume"]);
    const high = num(x["high"]);
    const low = num(x["low"]);
    // A percent; past tenfold in a day, the source is wrong more often than right.
    if (change === null || change <= -100 || change > 900 || volume === null || volume < 0 || high === null || low === null) continue;
    out.set(x["marketId"], { change: change / 100, volume, high, low });
  }
  return out;
}
