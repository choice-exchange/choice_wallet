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
import { cleanText } from "./tokens.ts";

export type PerpMarket = {
  id: string;
  /** Its past 24 hours, when the market-data service answered (and USD values are on). */
  day?: PerpDay;
  /** Its past 24 hours as Choice's indexer counts them, when Choice answered. */
  activity?: PerpActivity;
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
  /** The chain's running total of funding per unit (`cumulative_funding`), as it gave it: a
   *  position owes its quantity times this less its own entry's. Null when the chain didn't
   *  say. */
  cumulativeFunding: string | null;
  /** The most one funding can charge, as a fraction of the mark price; null when unknown. */
  fundingCap: number | null;
};

/** A signed chain decimal, as the funding totals are. */
const SIGNED_DEC = /^-?[0-9]{1,40}(\.[0-9]{1,18})?$/;

export type BookLevel = { price: number; quantity: number };
export type PerpBook = { bids: BookLevel[]; asks: BookLevel[] };

/** A chain decimal as a float, or null. Display only. */
function num(v: unknown): number | null {
  if (typeof v !== "string" && typeof v !== "number") return null;
  const n = Number(v);
  return Number.isFinite(n) ? n : null;
}

/** "INJ/USDC PERP" → "USDC"; "" when the ticker doesn't say. */
export function perpQuote(ticker: string): string {
  return /^[^/]+\/([A-Za-z0-9.]+)/.exec(ticker)?.[1] ?? "";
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
  // The market's creator wrote it (the chain caps it at 40 characters, nothing more), so it is
  // cleaned like a token's name before anything shows it or the risk rules name it.
  const ticker = typeof k["ticker"] === "string" ? cleanText(k["ticker"], 40) : null;
  const mark = num(m["mark_price"]);
  const imr = num(k["initial_margin_ratio"]);
  const mmr = num(k["maintenance_margin_ratio"]);
  if (typeof id !== "string" || !/^0x[0-9a-f]{64}$/.test(id) || !ticker || k["isPerpetual"] !== true || mark === null || mark <= 0 || !imr || imr <= 0 || mmr === null) return null;
  const tob = isObject(m["mid_price_and_tob"]) ? m["mid_price_and_tob"] : {};
  const perpetual = isObject(m["perpetual_info"]) ? m["perpetual_info"] : null;
  const info = perpetual && isObject(perpetual["market_info"]) ? perpetual["market_info"] : null;
  const next = info ? num(info["next_funding_timestamp"]) : null;
  const total = perpetual && isObject(perpetual["funding_info"]) ? perpetual["funding_info"]["cumulative_funding"] : null;
  const cap = info ? num(info["hourly_funding_rate_cap"]) : null;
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
    cumulativeFunding: typeof total === "string" && SIGNED_DEC.test(total) ? total : null,
    fundingCap: cap !== null && cap >= 0 ? cap : null,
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

/** Closing a position at `price`: what it makes (or loses, below zero) after the taker fee on
 *  the close, in the quote token. Funding settled at the close isn't in it, as on the position
 *  card. */
export function closePnl(p: { long: boolean; quantity: number; entryPrice: number }, price: number, takerFee: number): number {
  return (p.long ? price - p.entryPrice : p.entryPrice - price) * p.quantity - price * p.quantity * Math.max(0, takerFee);
}

/** The average price `quantity` fills at against `levels` (best first). What the levels don't
 *  hold is taken at the last one's price (the book read is a few levels deep); null without
 *  any level. */
export function fillPrice(levels: readonly BookLevel[], quantity: number): number | null {
  const last = levels[levels.length - 1];
  if (!last || !(quantity > 0)) return null;
  let left = quantity;
  let cost = 0;
  for (const l of levels) {
    const take = Math.min(left, Math.max(0, l.quantity));
    cost += take * l.price;
    left -= take;
    if (left <= 0) break;
  }
  if (left > 0) cost += left * last.price;
  return cost / quantity;
}

/** Where closing a position now is expected to fill: through the book's side a close takes (a
 *  long sells to the bids), else at its best price, else at the mark. */
export function closePrice(m: Pick<PerpMarket, "bid" | "ask" | "markPrice">, book: PerpBook | null, long: boolean, quantity: number): number {
  return (book ? fillPrice(long ? book.bids : book.asks, quantity) : null) ?? (long ? m.bid : m.ask) ?? m.markPrice;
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
/** A market's past 24 hours as Choice's indexer counts them: its fills, their dollar
 *  turnover, and the accounts that traded. */
export type PerpActivity = { trades: number; volumeUsd: number; traders: number };

/** Every perpetual market's past day from Choice (`/markets?kind=perp`, the whole list). */
export async function fetchPerpActivity(fetch: Fetch, api: string): Promise<Map<string, PerpActivity>> {
  const r = await fetch(`${api}/markets?kind=perp`, { signal: AbortSignal.timeout(8000) });
  if (!r.ok) throw new Error(`Choice markets: HTTP ${r.status}`);
  const body: unknown = await r.json();
  const list = Array.isArray(body) ? body : isObject(body) && Array.isArray(body["markets"]) ? body["markets"] : [];
  const out = new Map<string, PerpActivity>();
  for (const x of list) {
    if (!isObject(x) || typeof x["id"] !== "string" || !/^0x[0-9a-f]{64}$/.test(x["id"]) || !isObject(x["day"])) continue;
    const trades = Number(x["day"]["trades"]);
    const volumeUsd = Number(x["day"]["volumeUsd"]);
    const traders = Number(x["day"]["traders"]);
    if (!Number.isInteger(trades) || trades < 0 || !Number.isFinite(volumeUsd) || volumeUsd < 0) continue;
    out.set(x["id"], { trades, volumeUsd, traders: Number.isInteger(traders) && traders >= 0 ? traders : 0 });
  }
  return out;
}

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

// Orders. A market order names its worst price, a quantity and the margin put up, all plain
// decimals the vault writes as the chain's `LegacyDec`s (`dec_to_wire`: at most 18 places, no
// trailing zero). They are worked out here in 10^18 units so each lands on the market's ticks
// exactly; floats only for what is shown.

const E18 = 10n ** 18n;

/** A float as the shortest decimal that reads back as it, the exponent written out: 0.1 is
 *  "0.1", where `toFixed(18)` gives "0.100000000000000006" (0.1's binary error), which lands
 *  an order off a 0.1 tick. A chain decimal with up to 15 significant digits, as every tick
 *  size and margin ratio is, comes back exactly. */
function plainDecimal(v: number): string {
  const s = String(v);
  const m = /^([0-9]+)(?:\.([0-9]+))?e([+-][0-9]+)$/.exec(s);
  if (!m) return s;
  const digits = m[1]! + (m[2] ?? "");
  const point = m[1]!.length + Number(m[3]);
  if (point <= 0) return `0.${"0".repeat(-point)}${digits}`;
  if (point >= digits.length) return digits + "0".repeat(point - digits.length);
  return `${digits.slice(0, point)}.${digits.slice(point)}`;
}

/** A decimal (a float or "1.5") in 10^18 units, truncated past 18 places; null when it isn't
 *  one or is negative. */
export function toE18(v: number | string): bigint | null {
  const s = typeof v === "number" ? (Number.isFinite(v) && v >= 0 ? plainDecimal(v) : "") : v.trim();
  const m = /^([0-9]+)(?:\.([0-9]*))?$/.exec(s);
  if (!m) return null;
  return BigInt(m[1]!) * E18 + BigInt((m[2] ?? "").slice(0, 18).padEnd(18, "0"));
}

/** A signed chain decimal ("-0.47") in 10^18 units; null when it isn't one. */
function signedE18(s: string): bigint | null {
  if (!SIGNED_DEC.test(s)) return null;
  const v = toE18(s.replace(/^-/, ""));
  return v === null ? null : s.startsWith("-") ? -v : v;
}

/** 10^18 units as the vault's plain decimal: "1.5", "0", no trailing zero. */
export function fromE18(v: bigint): string {
  const int = v / E18;
  const frac = (v % E18).toString().padStart(18, "0").replace(/0+$/, "");
  return frac ? `${int}.${frac}` : `${int}`;
}

const down = (v: bigint, tick: bigint) => (tick > 0n ? (v / tick) * tick : v);
const up = (v: bigint, tick: bigint) => (tick > 0n ? ((v + tick - 1n) / tick) * tick : v);

/** What a market order sends, and what the screen shows of it. */
export type OrderPlan = {
  side: "buy" | "sell";
  /** The worst price it fills at, on the market's tick. */
  price: string;
  /** On the market's quantity tick. */
  quantity: string;
  /** "0" for a close (it only reduces). */
  margin: string;
  /** Margin plus the most the taker fee could be, in the quote token's base units: what the
   *  balance must hold. */
  spend: bigint;
  /** At the worst price. */
  notional: number;
  /** The most the taker fee could be. */
  fee: number;
  /** Notional over margin, at the price expected (the book's best). */
  leverage: number;
  /** Where liquidation starts, at the price expected. */
  liquidation: number | null;
};

export type OrderProblem = { problem: string };

/** The largest leverage the market allows, a whole number: 1 / 0.019231 is 51.9997, and the
 *  chain rounds its ratios, so near a whole number counts as it. */
export function maxLeverageOf(m: Pick<PerpMarket, "initialMarginRatio">): number {
  return Math.max(1, Math.floor(1 / m.initialMarginRatio + 0.01));
}

/** The price a buy (or sell) expects to fill at first: the best ask (bid), else the mark. */
function expected(m: PerpMarket, buy: boolean): number {
  return (buy ? m.ask : m.bid) ?? m.markPrice;
}

/** The worst price for `slippage` (0.01 is 1%) past the expected one, on the tick: up for a
 *  buy, down for a sell. */
function worstPrice(m: PerpMarket, buy: boolean, slippage: number): bigint | null {
  const tick = toE18(m.minPriceTick) ?? 0n;
  const from = toE18(expected(m, buy));
  // In parts per million, in integers: 6.01 × 1.01 as floats is a hair over 6.0701, which
  // would round up a whole tick.
  const ppm = BigInt(Math.round(slippage * 1e6));
  if (from === null || ppm < 0n || ppm >= 1_000_000n) return null;
  const at = (from * (buy ? 1_000_000n + ppm : 1_000_000n - ppm)) / 1_000_000n;
  const p = buy ? up(at, tick) : down(at, tick);
  return p > 0n ? p : null;
}

/** A new position (or more of one): `quantity` of the base at `leverage`, its worst price
 *  `slippage` past the book. Margin is what the leverage asks of the worst price's value, or
 *  more where the chain asks more. The chain asks two things (injective-core
 *  `CheckMarginAndGetMarginHold`): margin of at least the initial ratio of the worst price's
 *  value, and margin that covers the initial ratio at the mark price plus what filling past
 *  the mark would already lose. It checks the second again at the mark when the transaction
 *  lands, so that one is worked out with the mark already moved half of `slippage` against
 *  the order: a mark that moves that far while the review is open (30 seconds at most, see
 *  host/perps.ts) doesn't fail an order the user has signed. */
export function planOpen(m: PerpMarket, o: { long: boolean; quantity: string; leverage: number; slippage: number }): OrderPlan | OrderProblem {
  const qTick = toE18(m.minQuantityTick) ?? 0n;
  const wanted = toE18(o.quantity);
  if (wanted === null || wanted === 0n) return { problem: "Enter a size." };
  const q = down(wanted, qTick);
  if (q === 0n) return { problem: `The smallest size is ${m.minQuantityTick} ${m.base}.` };
  const most = maxLeverageOf(m);
  if (!(o.leverage >= 1 && o.leverage <= most)) return { problem: `Leverage goes from 1× to ${most}×.` };
  const p = worstPrice(m, o.long, o.slippage);
  if (p === null) return { problem: "The market has no price." };
  const notionalE18 = (p * q) / E18;
  if (Number(fromE18(notionalE18)) < m.minNotional) return { problem: `The smallest order is worth ${m.minNotional} ${perpQuote(m.ticker)}.` };
  const imr = toE18(m.initialMarginRatio) ?? 0n;
  // Half the slippage: the host keeps an order's review signable for 30 seconds only.
  const ppm = BigInt(Math.round((o.slippage * 1e6) / 2));
  const markNow = toE18(m.markPrice) ?? 0n;
  // A long fails the mark check when the mark falls, a short when it rises.
  const mark = o.long ? (markNow * (1_000_000n - ppm)) / 1_000_000n : (markNow * (1_000_000n + ppm) + 999_999n) / 1_000_000n;
  const byLeverage = (notionalE18 * 1000n) / BigInt(Math.round(o.leverage * 1000));
  const byRatio = (imr * notionalE18 + E18 - 1n) / E18;
  const past = o.long ? p - mark : mark - p;
  const byMark = (q * ((imr * mark) / E18 + past) + E18 - 1n) / E18;
  const need = [byLeverage, byRatio, byMark].reduce((a, b) => (b > a ? b : a));
  // To the quote token's smallest unit, up.
  const unit = 10n ** BigInt(Math.max(0, 18 - m.quoteDecimals));
  const marginE18 = up(need, unit);
  const feeE18 = up((notionalE18 * (toE18(Math.max(0, m.takerFee)) ?? 0n)) / E18, unit);
  const margin = Number(fromE18(marginE18));
  const quantity = Number(fromE18(q));
  const entry = expected(m, o.long);
  const notional = Number(fromE18(notionalE18));
  return {
    side: o.long ? "buy" : "sell",
    price: fromE18(p),
    quantity: fromE18(q),
    margin: fromE18(marginE18),
    spend: (marginE18 + feeE18) / unit,
    notional,
    fee: Number(fromE18(feeE18)),
    leverage: (entry * quantity) / margin,
    liquidation: positionAt({ long: o.long, quantity, entryPrice: entry, margin }, m.markPrice, m.maintenanceMarginRatio).liquidation,
  };
}

/** The furthest price an order closing `position` may name (injective-core
 *  `checkValidClosingPrice`): past it, closing would lose more than the position's margin
 *  holds. A long's sell must be at least its bankruptcy price over (1 − the taker fee), a
 *  short's buy at most its bankruptcy price over (1 + the taker fee). The bankruptcy price
 *  is the entry price less (for a short, plus) the margin per unit, after the funding the
 *  position owes; one more funding at the cap counts as owed too, in case one falls due
 *  while the review is open. In 10^18 units; null when nothing bounds it (a long whose
 *  margin covers its entry price). */
function closingBound(m: PerpMarket, position: ClosingPosition, q: bigint): { bound: bigint | null } | OrderProblem {
  const entry = toE18(position.entryPrice);
  const margin = signedE18(position.margin);
  if (entry === null || margin === null) return { problem: "The chain's answer for this position can't be read." };
  const total = m.cumulativeFunding === null ? null : signedE18(m.cumulativeFunding);
  const since = signedE18(position.cumulativeFundingEntry);
  // Per unit since it last settled: a long pays the rise, a short is paid it.
  const owed = total !== null && since !== null ? (q * (total - since)) / E18 : 0n;
  const next = ((((toE18(m.fundingCap ?? 0) ?? 0n) * (toE18(m.markPrice) ?? 0n)) / E18) * q + E18 - 1n) / E18;
  const left = (position.long ? margin - owed : margin + owed) - next;
  const unit = (left * E18) / q;
  const fee = toE18(Math.max(0, m.takerFee)) ?? 0n;
  if (fee >= E18) return { problem: "The market's fee can't be read." };
  if (position.long) {
    const bankrupt = entry - unit;
    return { bound: bankrupt > 0n ? (bankrupt * E18 + (E18 - fee) - 1n) / (E18 - fee) : null };
  }
  const bankrupt = entry + unit;
  return bankrupt > 0n ? { bound: (bankrupt * E18) / (E18 + fee) } : { problem: LOST };
}

const LOST = "At today's prices this position has lost more than its margin, so an order can't close it. Liquidation will.";

/** What closing needs of a position, as the chain lists it (inventory.ts). */
export type ClosingPosition = { long: boolean; quantity: string; entryPrice: string; margin: string; cumulativeFundingEntry: string };

/** Closing all of a position: the other side, its whole quantity, no margin (which the chain
 *  takes as reduce-only), the worst price `slippage` past the book but never past what the
 *  chain lets a close name (`closingBound`). */
export function planClose(m: PerpMarket, position: ClosingPosition, slippage: number): OrderPlan | OrderProblem {
  const q = toE18(position.quantity);
  if (q === null || q === 0n) return { problem: "There's no position to close." };
  // The chain holds a closing order to the market's rules like any other, so a position off
  // today's quantity tick (the tick changed since it opened) or worth less than the smallest
  // order can't be closed with one. Say so rather than send what it refuses.
  const qTick = toE18(m.minQuantityTick) ?? 0n;
  if (qTick > 0n && q % qTick !== 0n) return { problem: `This position isn't a multiple of the market's size step (${m.minQuantityTick} ${m.base}), so an order can't close it.` };
  const buy = !position.long;
  let p = worstPrice(m, buy, slippage);
  if (p === null) return { problem: "The market has no price." };
  const limit = closingBound(m, position, q);
  if ("problem" in limit) return limit;
  if (limit.bound !== null) {
    const tick = toE18(m.minPriceTick) ?? 0n;
    const best = toE18(expected(m, buy)) ?? 0n;
    // A long sells no lower than its bound, a short buys no higher; when the book's best is
    // already past it, no fill is allowed at all.
    const edge = buy ? down(limit.bound, tick) : up(limit.bound, tick);
    if (buy ? edge < best || edge <= 0n : edge > best) return { problem: LOST };
    if (buy ? p > edge : p < edge) p = edge;
  }
  const notionalE18 = (p * q) / E18;
  if (Number(fromE18(notionalE18)) < m.minNotional) return { problem: `This position is worth less than the market's smallest order (${m.minNotional} ${perpQuote(m.ticker)}), so an order can't close it.` };
  const unit = 10n ** BigInt(Math.max(0, 18 - m.quoteDecimals));
  const feeE18 = up((notionalE18 * (toE18(Math.max(0, m.takerFee)) ?? 0n)) / E18, unit);
  return {
    side: buy ? "buy" : "sell",
    price: fromE18(p),
    quantity: fromE18(q),
    margin: "0",
    spend: 0n,
    notional: Number(fromE18(notionalE18)),
    fee: Number(fromE18(feeE18)),
    leverage: 0,
    liquidation: null,
  };
}
