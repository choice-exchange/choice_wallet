// Perpetual futures on the INJ orderbook (the exchange module's derivative markets), read from
// the chain on the user's own endpoints: no indexer, nothing asked about the account but its
// own positions. Display only: nothing here reaches a transaction. (The one exception is the
// account's liquidations, which no query of the chain lists: ./liquidations.ts asks
// Injective's indexer for them, and confirms each on the user's endpoints.)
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
import { ChainError, isObject, readJson, type Fetch } from "./pool.ts";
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
  /** What a position must keep of margin when some is taken out (`reduce_margin_ratio`): of
   *  its entry value, and of its value at the mark with its PnL. The initial ratio when the
   *  chain didn't say. */
  reduceMarginRatio: number;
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
  /** Where its price comes from ("PythPro", "Provider"); null when the chain didn't say. */
  oracleType?: string | null;
};

/** The price feeds whose markets let margin come out of a position (injective-core
 *  `enabledOracleTypes`, msg_server_derivative.go): a market on another (a "Provider" one, as
 *  BRENT and WTI are) refuses `MsgDecreasePositionMargin`. */
const MARGIN_OUT_ORACLES = new Set(["Coinbase", "Razor", "Dia", "API3", "Uma", "Pyth", "PythPro", "Stork", "ChainlinkDataStreams", "SedaFast"]);

/** Whether the chain lets margin come out of a position on `m`, as far as its price feed says
 *  (a feed the chain didn't name isn't held against it). */
export function marginRemovable(m: Pick<PerpMarket, "oracleType">): boolean {
  return m.oracleType === undefined || m.oracleType === null || MARGIN_OUT_ORACLES.has(m.oracleType);
}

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
    reduceMarginRatio: num(k["reduce_margin_ratio"]) ?? imr,
    makerFee: num(k["maker_fee_rate"]) ?? 0,
    takerFee: num(k["taker_fee_rate"]) ?? 0,
    minPriceTick: num(k["min_price_tick_size"]) ?? 0,
    minQuantityTick: num(k["min_quantity_tick_size"]) ?? 0,
    minNotional: num(k["min_notional"]) ?? 0,
    funding: fundingEstimate(perpetual, nowSec),
    nextFunding: next,
    cumulativeFunding: typeof total === "string" && SIGNED_DEC.test(total) ? total : null,
    fundingCap: cap !== null && cap >= 0 ? cap : null,
    oracleType: typeof k["oracle_type"] === "string" && /^[A-Za-z0-9]{1,32}$/.test(k["oracle_type"]) ? k["oracle_type"] : null,
  };
}

/** The trading accounts (subaccount IDs) among `ids` the chain holds in cross margin, and
 *  those whose mode couldn't be read. The wallet models every position as isolated: in cross
 *  margin an order holds no margin of its own, and every position and deposit in its quote
 *  currency backs it, so the margin a review shows doesn't bound what it risks (run-8 NV5).
 *  The default account (nonce 0) can't be switched, so it isn't read; a node without the query
 *  has no cross margin. At most 8 are read. */
export async function riskModes(lcd: Lcd, ids: readonly string[]): Promise<{ cross: string[]; unread: string[] }> {
  const cross: string[] = [];
  const unread: string[] = [];
  const read = [...new Set(ids.map((i) => i.toLowerCase()))].filter((i) => /^0x[0-9a-f]{64}$/.test(i) && !/0{24}$/.test(i));
  await Promise.all(
    read.map(async (id, n) => {
      if (n >= 8) {
        unread.push(id);
        return;
      }
      try {
        const body = await lcd.get(`/injective/exchange/v2/exchange/subaccount_risk_profile/${id}`);
        const profile = isObject(body) && isObject(body["profile"]) ? body["profile"] : null;
        if (!profile) {
          unread.push(id);
          return;
        }
        const mode = profile["mode"];
        if (mode === "RISK_MODE_ISOLATED" || mode === "RISK_MODE_UNSPECIFIED" || mode === undefined) return;
        // Cross, and any mode this wallet doesn't know (portfolio, reserved): not isolated.
        cross.push(id);
      } catch (e) {
        // Not implemented (gRPC 12): a node without cross margin.
        if (e instanceof ChainError && e.code === 12) return;
        unread.push(id);
      }
    }),
  );
  return { cross: cross.sort(), unread: unread.sort() };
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
  const body: unknown = await readJson(r);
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
  const body: unknown = await readJson(r);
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

/** A price for a sentence, to `digits` significant digits (six unless asked) and never in
 *  exponent form: "5.2287", "64210.5", "0.00000095" (a PEPE perp's), where `toPrecision`
 *  writes "9.50000e-7". */
export function plainPrice(v: number, digits = 6): string {
  return Number.isFinite(v) && v > 0 ? plainDecimal(Number(v.toPrecision(digits))) : String(v);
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

/** `snapTo`: for a take profit or stop loss on the wrong side of the mark, or a stop
 *  liquidation would beat, the nearest trigger that isn't, a tick inside (what its field turns
 *  to); `above`, whether good ones are above it (else below). */
export type OrderProblem = { problem: string; snapTo?: string; above?: boolean };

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

/** How much of a market close of a `long` (or short) the book in view fills no worse than
 *  `slippage` past the expected price: the levels on the other side at or inside the worst
 *  price, down to the size step. The book is its top levels only, so this is at least what
 *  fills. Display only: the chain's simulation is what says. */
export function fillableWithin(m: PerpMarket, book: PerpBook, long: boolean, slippage: number): { quantity: string; worst: number } | null {
  const buy = !long;
  const w = worstPrice(m, buy, slippage);
  if (w === null) return null;
  const worst = Number(fromE18(w));
  const levels = buy ? book.asks : book.bids;
  const inside = levels.filter((l) => (buy ? l.price <= worst : l.price >= worst)).reduce((sum, l) => sum + Math.max(0, l.quantity), 0);
  const q = toE18(inside);
  if (q === null) return null;
  return { quantity: fromE18(down(q, toE18(m.minQuantityTick) ?? 0n)), worst };
}

/** The size an order puts about `margin` of the quote token into, at `leverage`: its value
 *  (margin × leverage) over the price, down to the market's size step. The price is the
 *  order's own for a limit (`price`), else a market order's worst for `slippage`, the one its
 *  margin is weighed at. "0" when that is under one step; null with no price. The plan for the
 *  size is what to show: where the chain asks more than the leverage does, its margin is more. */
export function quantityForMargin(m: PerpMarket, o: { long: boolean; margin: string; leverage: number; slippage: number; price?: string }): string | null {
  const margin = toE18(o.margin);
  if (margin === null || !(o.leverage >= 1)) return null;
  const p = o.price !== undefined ? toE18(o.price) : worstPrice(m, o.long, o.slippage);
  if (p === null || p === 0n) return null;
  const value = (margin * BigInt(Math.round(o.leverage * 1000))) / 1000n;
  return fromE18(down((value * E18) / p, toE18(m.minQuantityTick) ?? 0n));
}

/** `quantity`, whose plan asked `margin`, made smaller in proportion so the margin is `typed` at
 *  most (margin grows with the size, so this fits in one step), down to the size step: where
 *  the chain asks more margin than the leverage does, near the most leverage. `quantity` itself
 *  when it already fits. */
export function fitToMargin(m: PerpMarket, quantity: string, margin: string, typed: string): string | null {
  const [q, asked, want] = [toE18(quantity), toE18(margin), toE18(typed)];
  if (q === null || asked === null || want === null) return null;
  if (asked <= want || asked === 0n) return quantity;
  return fromE18(down((q * want) / asked, toE18(m.minQuantityTick) ?? 0n));
}

/** The most margin `free` (the quote token's base units) pays for at `leverage`, its taker fee
 *  on the value taken out too, in the quote token, down to a cent. */
export function mostMargin(m: PerpMarket, free: bigint, leverage: number): string {
  const units = 10n ** BigInt(m.quoteDecimals);
  // free / (1 + leverage × fee), in millionths.
  const per = 1_000_000n + BigInt(Math.ceil(Math.max(1, leverage) * Math.max(0, m.takerFee) * 1e6));
  const cents = (free * 100n * 1_000_000n) / (per * units);
  const whole = cents / 100n;
  const part = cents % 100n;
  return part === 0n ? whole.toString() : `${whole}.${part.toString().padStart(2, "0").replace(/0$/, "")}`;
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

/** A limit order: `quantity` at `price` exactly, resting on the book until it fills or is
 *  cancelled. With `reduce` (the position it shrinks, on the other side) it puts up no margin
 *  and only reduces, as a close does. Otherwise margin as `planOpen` works it out, at the
 *  limit price, with the mark as it is now moved `markBuffer` against the order (a quarter of
 *  a percent unless asked: in case it moves while the review is open). Its fee is held at the
 *  taker rate: it is a taker if it fills on arrival, and the chain gives back the difference
 *  if it rests. `postOnly`: it must rest, so a buy at or above the best ask (a sell at or
 *  below the best bid) is refused, as the chain would, and its fee is held at the maker rate
 *  (none for a rebate), as the chain holds it (`EnsureValidDerivativeOrder`'s `isMaker`). */
export function planLimit(
  m: PerpMarket,
  o: { long: boolean; quantity: string; price: string; leverage: number; postOnly?: boolean; markBuffer?: number },
  reduce?: ClosingPosition,
): OrderPlan | OrderProblem {
  const qTick = toE18(m.minQuantityTick) ?? 0n;
  const tick = toE18(m.minPriceTick) ?? 0n;
  const p = toE18(o.price.trim());
  if (p === null || p === 0n) return { problem: "Enter a price." };
  if (tick > 0n && p % tick !== 0n) return { problem: `Prices go in steps of ${m.minPriceTick}.` };
  const q = toE18(o.quantity.trim());
  if (q === null || q === 0n) return { problem: "Enter a size." };
  if (qTick > 0n && q % qTick !== 0n) return { problem: `Sizes go in steps of ${m.minQuantityTick} ${m.base}.` };
  const notionalE18 = (p * q) / E18;
  if (Number(fromE18(notionalE18)) < m.minNotional) return { problem: `The smallest order is worth ${m.minNotional} ${perpQuote(m.ticker)}.` };
  if (o.postOnly) {
    const across = o.long ? m.ask : m.bid;
    const at = across === null ? null : toE18(across);
    if (at !== null && (o.long ? p >= at : p <= at)) return { problem: `Post-only: the price must be ${o.long ? "under the best ask" : "over the best bid"} (${across}), or it would fill at once.` };
  }
  const unit = 10n ** BigInt(Math.max(0, 18 - m.quoteDecimals));
  const feeE18 = up((notionalE18 * (toE18(Math.max(0, o.postOnly ? m.makerFee : m.takerFee)) ?? 0n)) / E18, unit);
  const quantity = Number(fromE18(q));
  const price = Number(fromE18(p));
  if (reduce) {
    const full = toE18(reduce.quantity) ?? 0n;
    if (q > full) return { problem: `The position is ${reduce.quantity} ${m.base}: reduce by that much at most.` };
    // The chain holds a reducing order's price to what the position's margin allows.
    const limit = closingBound(m, reduce, full);
    if ("problem" in limit) return limit;
    if (limit.bound !== null && (reduce.long ? p < limit.bound : p > limit.bound)) {
      return { problem: `At that price closing would lose more than the position's margin: ${reduce.long ? "sell at" : "buy at"} ${reduce.long ? "least" : "most"} ${fromE18(reduce.long ? up(limit.bound, tick) : down(limit.bound, tick))}.` };
    }
    return { side: reduce.long ? "sell" : "buy", price: fromE18(p), quantity: fromE18(q), margin: "0", spend: 0n, notional: Number(fromE18(notionalE18)), fee: Number(fromE18(feeE18)), leverage: 0, liquidation: null };
  }
  const most = maxLeverageOf(m);
  if (!(o.leverage >= 1 && o.leverage <= most)) return { problem: `Leverage goes from 1× to ${most}×.` };
  const imr = toE18(m.initialMarginRatio) ?? 0n;
  const ppm = BigInt(Math.round(Math.min(0.5, Math.max(0, o.markBuffer ?? 0.0025)) * 1e6));
  const markNow = toE18(m.markPrice) ?? 0n;
  const mark = o.long ? (markNow * (1_000_000n - ppm)) / 1_000_000n : (markNow * (1_000_000n + ppm) + 999_999n) / 1_000_000n;
  const byLeverage = (notionalE18 * 1000n) / BigInt(Math.round(o.leverage * 1000));
  const byRatio = (imr * notionalE18 + E18 - 1n) / E18;
  const past = o.long ? p - mark : mark - p;
  const byMark = (q * ((imr * mark) / E18 + past) + E18 - 1n) / E18;
  const need = [byLeverage, byRatio, byMark].reduce((a, b) => (b > a ? b : a));
  const marginE18 = up(need, unit);
  const margin = Number(fromE18(marginE18));
  return {
    side: o.long ? "buy" : "sell",
    price: fromE18(p),
    quantity: fromE18(q),
    margin: fromE18(marginE18),
    spend: (marginE18 + feeE18) / unit,
    notional: Number(fromE18(notionalE18)),
    fee: Number(fromE18(feeE18)),
    leverage: (price * quantity) / margin,
    liquidation: positionAt({ long: o.long, quantity, entryPrice: price, margin }, m.markPrice, m.maintenanceMarginRatio).liquidation,
  };
}

/** How far past its trigger the mark may be when a stop-limit fires, for its margin: a take
 *  (a buy waiting for the mark to fall to it, a sell for it to rise) fires with the mark
 *  already past the trigger, against the order, and the chain checks the margin again then
 *  (`TriggerConditionalDerivativeLimitOrder`) and drops the order if it falls short; a stop
 *  fires with the mark past it the order's way. */
const STOP_LIMIT_PAST = { take: 0.01, stop: 0.0025 } as const;

/** A stop-limit: when the mark reaches `trigger`, a limit order of `quantity` at `price`. Its
 *  kind is which way the mark moves to it (a buy above the mark is a stop, below it a take; a
 *  sell the other way). Its margin is worked out as `planLimit` does with the mark at the
 *  trigger, moved past it against the order by `STOP_LIMIT_PAST`: what the chain holds when
 *  it's placed, and checks again when it fires. */
export function planStopLimit(m: PerpMarket, o: { long: boolean; quantity: string; price: string; leverage: number; trigger: string }): (OrderPlan & { kind: "take" | "stop"; trigger: string }) | OrderProblem {
  const tick = toE18(m.minPriceTick) ?? 0n;
  const t = toE18(o.trigger.trim());
  if (t === null || t === 0n) return { problem: "Enter a trigger price." };
  if (tick > 0n && t % tick !== 0n) return { problem: `Prices go in steps of ${m.minPriceTick}.` };
  if (t === toE18(m.markPrice)) return { problem: "The trigger is the mark price now: place a limit order instead." };
  const at = Number(fromE18(t));
  const kind = triggerKind({ long: o.long, trigger: at }, m.markPrice);
  const plan = planLimit({ ...m, markPrice: at, bid: null, ask: null }, { long: o.long, quantity: o.quantity, price: o.price, leverage: o.leverage, markBuffer: STOP_LIMIT_PAST[kind] });
  return "problem" in plan ? plan : { ...plan, kind, trigger: fromE18(t) };
}

/** A take profit and stop loss set with a limit order that opens a position: on the far sides
 *  of its price (a long's take above it, its stop below; a short's the other way). The chain
 *  fires them on the mark alone, filled or not, and one that fires before the order fills
 *  finds nothing to close and is dropped. Null when they're on the right sides. */
export function entryGuardProblem(o: { long: boolean; entry: string; take?: string | undefined; stop?: string | undefined }): string | null {
  const e = toE18(o.entry.trim());
  if (e === null || e === 0n) return null;
  const take = o.take === undefined ? null : toE18(o.take.trim());
  const stop = o.stop === undefined ? null : toE18(o.stop.trim());
  if (take !== null && (o.long ? take <= e : take >= e)) return `The take profit goes ${o.long ? "above" : "below"} the order's price, ${fromE18(e)}.`;
  if (stop !== null && (o.long ? stop >= e : stop <= e)) return `The stop loss goes ${o.long ? "below" : "above"} the order's price, ${fromE18(e)}.`;
  return null;
}

/** An order of the account's resting on a market's book, as the chain lists it. */
export type OpenOrder = {
  hash: string;
  long: boolean;
  price: number;
  quantity: number;
  filled: number;
  margin: number;
  reduce: boolean;
  /** A stop or take: the mark price it fires at. Waiting, it fills nothing. */
  trigger?: number;
  /** A stop or take that rests at `price` once it fires, rather than filling as a market
   *  order no worse than it. */
  limit?: boolean;
  /** The chain's own decimals, for what is worked out from them exactly (an edit's refund and
   *  sizes): its price, its whole size, what's left of it to fill, and its margin. */
  exact?: { price: string; quantity: string; fillable: string; margin: string };
};

/** A chain decimal ("4.000000000000000000") as the vault writes one ("4"); null if it isn't. */
function exactDec(v: unknown): string | null {
  if (typeof v !== "string") return null;
  const e = toE18(v);
  return e === null || !/^[0-9]+(\.[0-9]+)?$/.test(v.trim()) ? null : fromE18(e);
}

/** What cancelling `o` gives back to its trading account, in the quote token's base units
 *  (rounded down), as the chain works it out (`GetCancelRefundAmount`): the part of its
 *  margin for what's left to fill, and the fee held on that part, at the maker rate for an
 *  order resting on the book and the taker rate for a stop-limit still waiting. An order that
 *  only reduces holds nothing. */
export function cancelRefund(m: Pick<PerpMarket, "makerFee" | "takerFee" | "quoteDecimals">, o: OpenOrder): bigint {
  if (o.reduce || !o.exact) return 0n;
  const q = toE18(o.exact.quantity);
  const left = toE18(o.exact.fillable);
  const margin = toE18(o.exact.margin);
  const price = toE18(o.exact.price);
  if (q === null || q === 0n || left === null || margin === null || price === null) return 0n;
  const rate = toE18(Math.max(0, o.trigger === undefined ? m.makerFee : m.takerFee)) ?? 0n;
  const refund = (left * margin) / q + (((left * price) / E18) * rate) / E18;
  return refund / 10n ** BigInt(Math.max(0, 18 - m.quoteDecimals));
}

/** What's left of `o` to fill, as the chain wrote it: "0.3" of 1.1, where the floats give
 *  1.1 − 0.8 = 0.30000000000000004 (a size off the market's step). */
export function leftToFill(o: Pick<OpenOrder, "quantity" | "filled" | "exact">): string {
  return o.exact?.fillable ?? plainPrice(o.quantity - o.filled, 12);
}

/** The orders trading account `subaccountId` has resting on `marketId`'s book. */
export async function openPerpOrders(lcd: Lcd, marketId: string, subaccountId: string): Promise<OpenOrder[]> {
  const body = await lcd.get(`/injective/exchange/v2/derivative/orders/${marketId}/${subaccountId}`);
  const list = isObject(body) && Array.isArray(body["orders"]) ? body["orders"] : [];
  const out: OpenOrder[] = [];
  for (const o of list) {
    if (!isObject(o)) continue;
    const hash = typeof o["order_hash"] === "string" ? o["order_hash"] : "";
    const n = (v: unknown) => (typeof v === "string" && /^[0-9]+(\.[0-9]+)?$/.test(v) ? Number(v) : NaN);
    const price = n(o["price"]);
    const quantity = n(o["quantity"]);
    const fillable = n(o["fillable"]);
    const margin = n(o["margin"]);
    const buy = o["isBuy"] ?? o["is_buy"];
    if (!/^0x[0-9a-fA-F]{64}$/.test(hash) || typeof buy !== "boolean" || !(price > 0) || !(quantity > 0) || !(fillable >= 0) || !(margin >= 0)) continue;
    const exact = { price: exactDec(o["price"]), quantity: exactDec(o["quantity"]), fillable: exactDec(o["fillable"]), margin: exactDec(o["margin"]) };
    const whole = exact.price !== null && exact.quantity !== null && exact.fillable !== null && exact.margin !== null ? { exact: exact as Required<OpenOrder>["exact"] } : {};
    out.push({ hash, long: buy, price, quantity, filled: Math.max(0, quantity - fillable), margin, reduce: margin === 0, ...whole });
  }
  return out;
}

/** The stops and takes trading account `subaccountId` has waiting on `marketId`. */
export async function openPerpTriggers(lcd: Lcd, marketId: string, subaccountId: string): Promise<OpenOrder[]> {
  const body = await lcd.get(`/injective/exchange/v2/derivative/orders/conditional/${marketId}/${subaccountId}`);
  const list = isObject(body) && Array.isArray(body["orders"]) ? body["orders"] : [];
  const out: OpenOrder[] = [];
  const n = (v: unknown) => (typeof v === "string" && /^[0-9]+(\.[0-9]+)?$/.test(v) ? Number(v) : NaN);
  for (const o of list) {
    if (!isObject(o)) continue;
    const hash = typeof o["order_hash"] === "string" ? o["order_hash"] : "";
    const price = n(o["price"]);
    const quantity = n(o["quantity"]);
    const margin = n(o["margin"]);
    const trigger = n(o["triggerPrice"] ?? o["trigger_price"]);
    const buy = o["isBuy"] ?? o["is_buy"];
    if (!/^0x[0-9a-fA-F]{64}$/.test(hash) || typeof buy !== "boolean" || !(price > 0) || !(quantity > 0) || !(margin >= 0) || !(trigger > 0)) continue;
    const limit = o["isLimit"] ?? o["is_limit"];
    // Waiting, all of it is left to fill.
    const exact = { price: exactDec(o["price"]), quantity: exactDec(o["quantity"]), margin: exactDec(o["margin"]) };
    const whole = exact.price !== null && exact.quantity !== null && exact.margin !== null ? { exact: { price: exact.price, quantity: exact.quantity, fillable: exact.quantity, margin: exact.margin } } : {};
    out.push({ hash, long: buy, price, quantity, filled: 0, margin, reduce: margin === 0, trigger, ...(limit === true ? { limit: true } : {}), ...whole });
  }
  return out;
}

/** The markets where trading account `subaccountId` has any order, resting or waiting, from
 *  the chain's per-account order counts: one read instead of one per market. The chain lists
 *  every derivative and binary-options market in it (a few hundred, most with no orders, so
 *  it's a large answer: read it sparingly); the caller keeps the perpetual ones it knows. */
export async function marketsWithOrders(lcd: Lcd, subaccountId: string): Promise<string[]> {
  const body = await lcd.get(`/injective/exchange/v2/order_metadata/${subaccountId}`);
  const list = isObject(body) && Array.isArray(body["metadata"]) ? body["metadata"] : [];
  const out = new Set<string>();
  for (const e of list) {
    if (!isObject(e)) continue;
    const id = e["market_id"] ?? e["marketId"];
    const m = e["metadata"];
    if (typeof id !== "string" || !/^0x[0-9a-fA-F]{64}$/.test(id) || !isObject(m)) continue;
    const count = (k: string) => {
      const v = m[k];
      return typeof v === "number" ? v : typeof v === "string" && /^\d+$/.test(v) ? Number(v) : 0;
    };
    if (["vanilla_limit_order_count", "reduce_only_limit_order_count", "vanilla_conditional_order_count", "reduce_only_conditional_order_count"].some((k) => count(k) > 0)) out.add(id.toLowerCase());
  }
  return [...out];
}

/** A waiting order's kind, from which way it fires: a sell that fires as the mark rises (or
 *  a buy as it falls) takes profit; the others stop a loss. Untriggered, a rising one's
 *  trigger is above the mark. With the mark exactly at the trigger that says nothing, so an
 *  order closing a position (`entry`, its entry price) is a take when it closes in profit: a
 *  sell at or over the entry, a buy at or under it. */
export function triggerKind(o: { long: boolean; trigger: number }, mark: number, entry?: number): "take" | "stop" {
  if (o.trigger === mark && entry !== undefined && entry > 0) return (o.long ? o.trigger <= entry : o.trigger >= entry) ? "take" : "stop";
  const rising = o.trigger > mark;
  return o.long !== rising ? "take" : "stop";
}

const LOST = "At today's prices this position has lost more than its margin, so an order can't close it. Liquidation will.";

/** What closing needs of a position, as the chain lists it (inventory.ts). */
export type ClosingPosition = { long: boolean; quantity: string; entryPrice: string; margin: string; cumulativeFundingEntry: string };

/** Closing a position, all of it or (`quantity`, reduce-only) part: the other side, no margin
 *  (which the chain takes as reduce-only), the worst price `slippage` past the book but never
 *  past what the chain lets a close name (`closingBound`). */
export function planClose(m: PerpMarket, position: ClosingPosition, slippage: number, quantity?: string): OrderPlan | OrderProblem {
  const full = toE18(position.quantity);
  if (full === null || full === 0n) return { problem: "There's no position to close." };
  const part = quantity !== undefined;
  const q = part ? toE18(quantity.trim()) : full;
  if (q === null || q <= 0n) return { problem: "Enter a size." };
  if (q > full) return { problem: `The position is ${position.quantity} ${m.base}: reduce by that much at most.` };
  // The chain holds a closing order to the market's rules like any other, so a position off
  // today's quantity tick (the tick changed since it opened) or worth less than the smallest
  // order can't be closed with one. Say so rather than send what it refuses.
  const qTick = toE18(m.minQuantityTick) ?? 0n;
  if (qTick > 0n && q % qTick !== 0n)
    return { problem: part ? `Sizes go in steps of ${m.minQuantityTick} ${m.base}.` : `This position isn't a multiple of the market's size step (${m.minQuantityTick} ${m.base}), so an order can't close it.` };
  const buy = !position.long;
  let p = worstPrice(m, buy, slippage);
  if (p === null) return { problem: "The market has no price." };
  // The bound is per unit, from the whole position's margin and funding, whatever part closes.
  const limit = closingBound(m, position, full);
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
  if (Number(fromE18(notionalE18)) < m.minNotional)
    return { problem: part ? `The smallest order is worth ${m.minNotional} ${perpQuote(m.ticker)}.` : `This position is worth less than the market's smallest order (${m.minNotional} ${perpQuote(m.ticker)}), so an order can't close it.` };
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

/** A take profit or stop loss field as it's typed: on the wrong side of the mark, or past
 *  liquidation, it turns to `plan.snapTo` once no more digits could bring it back. Typing
 *  only makes a number larger, so one that must be lower turns at once; one that must be
 *  higher only once what's typed so far ends below `snapTo` however it goes on ("5.1" with
 *  liquidation near 5.23, never "5", which could become 5.3). */
export function triggerAsTyped(typed: string, plan: { snapTo?: string; above?: boolean } | null): string {
  if (!plan?.snapTo) return typed;
  if (!plan.above) return plan.snapTo;
  const v = typed.trim();
  const dot = v.indexOf(".");
  const k = dot < 0 ? -1 : v.length - dot - 1;
  const t = toE18(v);
  const s = toE18(plan.snapTo);
  if (k < 0 || k > 18 || t === null || s === null) return typed;
  return t + 10n ** BigInt(18 - k) <= s ? plan.snapTo : typed;
}

/** A take profit or stop loss on `position`, all of it or (`quantity`) part: when the mark
 *  reaches `trigger`, a market order on the other side at no worse than `slippage` past the
 *  trigger, and never past where the chain lets the position close (`closingBound`). A long
 *  takes profit above the mark and stops a loss below it; a short the other way. A stop the
 *  liquidation would beat is named, not sent. */
export function planTrigger(
  m: PerpMarket,
  position: ClosingPosition,
  o: { take: boolean; trigger: string; slippage: number; quantity?: string; limit?: boolean },
): (OrderPlan & { trigger: string }) | OrderProblem {
  const name = o.take ? "take profit" : "stop loss";
  const tick = toE18(m.minPriceTick) ?? 0n;
  const t = toE18(o.trigger.trim());
  if (t === null || t === 0n) return { problem: `Enter a ${name} price.` };
  if (tick > 0n && t % tick !== 0n) return { problem: `Prices go in steps of ${m.minPriceTick}.` };
  const mark = toE18(m.markPrice);
  if (mark === null || mark === 0n) return { problem: "The market has no price." };
  // A long's take profit fires above the mark, its stop below; a short's the other way.
  const above = position.long === o.take;
  if (above ? t <= mark : t >= mark) {
    const s = above ? (up(mark, tick) > mark ? up(mark, tick) : mark + (tick || 1n)) : down(mark, tick) < mark ? down(mark, tick) : mark - (tick || 1n);
    return { problem: `A ${name} on a ${position.long ? "long" : "short"} goes ${above ? "above" : "below"} the mark price, ${plainPrice(m.markPrice)}.`, ...(s > 0n ? { snapTo: fromE18(s), above } : {}) };
  }
  const full = toE18(position.quantity);
  if (full === null || full === 0n) return { problem: "There's no position to close." };
  const q = o.quantity === undefined ? full : toE18(o.quantity.trim());
  if (q === null || q <= 0n) return { problem: "Enter a size." };
  if (q > full) return { problem: `The position is ${position.quantity} ${m.base}: ${name} on that much at most.` };
  const qTick = toE18(m.minQuantityTick) ?? 0n;
  if (qTick > 0n && q % qTick !== 0n) return { problem: `This position isn't a multiple of the market's size step (${m.minQuantityTick} ${m.base}), so an order can't close it.` };
  const buy = !position.long;
  if (!o.take) {
    // Where liquidation starts as the chain counts it: with the funding the position owes.
    const liq = liquidationPrice(m, position);
    const at = Number(fromE18(t));
    if (liq !== null && (position.long ? at <= liq : at >= liq)) {
      const l = toE18(liq);
      const s = l === null ? null : position.long ? (up(l, tick) > l ? up(l, tick) : l + (tick || 1n)) : down(l, tick) < l ? down(l, tick) : l - (tick || 1n);
      // Only a stop still on its side of the mark: past it, there's no room for one.
      const fits = s !== null && s > 0n && (position.long ? s < mark : s > mark);
      return { problem: `Liquidation comes first, near ${plainPrice(liq)}: set the stop ${position.long ? "above" : "below"} it.`, ...(fits ? { snapTo: fromE18(s!), above: position.long } : {}) };
    }
  }
  const ppm = BigInt(Math.round(o.slippage * 1e6));
  if (ppm < 0n || ppm >= 1_000_000n) return { problem: "The price protection can't be read." };
  // A limit one rests at its trigger once it fires: never worse, but it may not fill.
  let p = o.limit ? t : buy ? up((t * (1_000_000n + ppm)) / 1_000_000n, tick) : down((t * (1_000_000n - ppm)) / 1_000_000n, tick);
  // When it fires it closes like any close: no worse than the position's margin allows.
  const limit = closingBound(m, position, full);
  if ("problem" in limit) return limit;
  if (limit.bound !== null) {
    const edge = buy ? down(limit.bound, tick) : up(limit.bound, tick);
    if (buy ? t >= edge : t <= edge) return { problem: `At that price the position has lost its margin: set the ${name} ${buy ? "below" : "above"} ${fromE18(edge)}.` };
    if (buy ? p > edge : p < edge) p = edge;
  }
  if (p <= 0n) return { problem: "The price protection is too wide for that price." };
  const notionalE18 = (p * q) / E18;
  if (Number(fromE18(notionalE18)) < m.minNotional) return { problem: `The smallest order is worth ${m.minNotional} ${perpQuote(m.ticker)}.` };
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
    trigger: fromE18(t),
  };
}

/** A position of `quantity` split into parts of `percents` of it, each on the market's size
 *  step: a part rounds down, and when the percents make 100 the last takes what's left, so
 *  the parts close all of it. */
export function splitQuantity(m: Pick<PerpMarket, "minQuantityTick" | "base">, quantity: string, percents: readonly number[]): string[] | OrderProblem {
  const full = toE18(quantity);
  if (full === null || full === 0n) return { problem: "There's no position to close." };
  if (percents.length === 0 || percents.some((p) => !Number.isInteger(p) || p < 1 || p > 100)) return { problem: "Each level closes 1% to 100% of the position." };
  const sum = percents.reduce((a, b) => a + b, 0);
  if (sum > 100) return { problem: `The levels add up to ${sum}%: at most 100%.` };
  const qTick = toE18(m.minQuantityTick) ?? 0n;
  const parts = percents.map((p) => down((full * BigInt(p)) / 100n, qTick));
  if (sum === 100) parts[parts.length - 1] = full - parts.slice(0, -1).reduce((a, b) => a + b, 0n);
  if (parts.some((q) => q <= 0n)) return { problem: `A level is smaller than the market's size step, ${m.minQuantityTick} ${m.base}.` };
  return parts.map(fromE18);
}

/** Funding the position owes since it last changed (when the chain settled what it owed
 *  into its margin), in the quote token: below zero, what it is owed. Null when the market
 *  didn't give its running total. */
export function fundingOwed(m: Pick<PerpMarket, "cumulativeFunding">, p: { long: boolean; quantity: string; cumulativeFundingEntry: string }): number | null {
  if (m.cumulativeFunding === null) return null;
  const total = signedE18(m.cumulativeFunding);
  const since = signedE18(p.cumulativeFundingEntry);
  const q = toE18(p.quantity);
  if (total === null || since === null || q === null) return null;
  const owed = (q * (total - since)) / E18;
  return Number(fromE18(owed < 0n ? -owed : owed)) * (owed < 0n === p.long ? -1 : 1);
}

/** Where liquidation starts for a position, as the chain works it out (`GetLiquidationPrice`):
 *  with its margin less the funding it owes (plus what it's owed). Every place the wallet
 *  shows or guards a liquidation price uses this one. Null when it can't be reached or
 *  worked out. `margin`: another margin than the position's (one being added or taken out). */
export function liquidationPrice(m: Pick<PerpMarket, "cumulativeFunding" | "maintenanceMarginRatio" | "markPrice">, p: { long: boolean; quantity: string; entryPrice: string; margin: string; cumulativeFundingEntry?: string | undefined }, margin?: number): number | null {
  const owed = p.cumulativeFundingEntry === undefined ? 0 : (fundingOwed(m, { long: p.long, quantity: p.quantity, cumulativeFundingEntry: p.cumulativeFundingEntry }) ?? 0);
  const left = (margin ?? Number(p.margin)) - owed;
  const q = Number(p.quantity);
  const entry = Number(p.entryPrice);
  if (!(q > 0) || !(entry > 0) || !Number.isFinite(left)) return null;
  return positionAt({ long: p.long, quantity: q, entryPrice: entry, margin: left }, m.markPrice, m.maintenanceMarginRatio).liquidation;
}

/** How near a position is to liquidation: where it starts (`liquidationPrice`), and how far
 *  the mark has to move there, as a fraction of the mark (0 or less: it's there). Null when
 *  it can't be worked out. */
export function liquidationDistance(m: PerpMarket, p: ClosingPosition): { liquidation: number; distance: number } | null {
  if (!(m.markPrice > 0)) return null;
  const liquidation = liquidationPrice(m, p);
  if (liquidation === null) return null;
  return { liquidation, distance: (p.long ? m.markPrice - liquidation : liquidation - m.markPrice) / m.markPrice };
}

/** The most margin that can come out of a position, in the quote token's base units, as the
 *  chain allows it (`DecreasePositionMargin`): after the funding it owes, what's left must be
 *  at least the reduce ratio of its entry value, and with its PnL at the mark, of its value
 *  there. The mark is taken half a percent against the position, in case it moves while the
 *  review is open. Zero when none can. */
export function mostRemovable(m: PerpMarket, p: ClosingPosition): bigint {
  const entry = toE18(p.entryPrice);
  const q = toE18(p.quantity);
  const margin = signedE18(p.margin);
  const rmr = toE18(m.reduceMarginRatio);
  const markNow = toE18(m.markPrice);
  if (entry === null || q === null || margin === null || rmr === null || markNow === null || q === 0n) return 0n;
  // Funding per unit since entry, which the chain settles into the margin first: a long pays
  // the rise, a short is paid it.
  const total = m.cumulativeFunding === null ? null : signedE18(m.cumulativeFunding);
  const since = signedE18(p.cumulativeFundingEntry);
  const rise = total !== null && since !== null ? (q * (total - since)) / E18 : 0n;
  const left = p.long ? margin - rise : margin + rise;
  const mark = p.long ? (markNow * 995n) / 1000n : (markNow * 1005n) / 1000n;
  const byEntry = left - (rmr * ((entry * q) / E18)) / E18;
  const pnl = p.long ? ((mark - entry) * q) / E18 : ((entry - mark) * q) / E18;
  const byMark = left + pnl - (rmr * ((mark * q) / E18)) / E18;
  const most = byEntry < byMark ? byEntry : byMark;
  const unit = 10n ** BigInt(Math.max(0, 18 - m.quoteDecimals));
  const units = most / unit - 1n; // a unit short, for rounding on the chain's side
  return units > 0n ? units : 0n;
}

/** The account's trading fee discount, as the chain applies it: its tier (0: none), the
 *  fractions off the maker and taker rates, and which markets they apply on (a market whose
 *  quote token the schedule lists, and that it doesn't disqualify). */
export type FeeDiscount = { tier: number; maker: number; taker: number; quoteDenoms: string[]; disqualified: string[] };

export async function feeDiscount(lcd: Lcd, account: string): Promise<FeeDiscount> {
  const [info, schedule] = await Promise.all([
    lcd.get(`/injective/exchange/v2/fee_discount_account_info/${account}`),
    lcd.get("/injective/exchange/v2/fee_discount_schedule"),
  ]);
  const a = isObject(info) && isObject(info["account_info"]) ? info["account_info"] : {};
  const s = isObject(schedule) && isObject(schedule["fee_discount_schedule"]) ? schedule["fee_discount_schedule"] : {};
  const rate = (v: unknown) => {
    const n = num(v);
    return n !== null && n >= 0 && n < 1 ? n : 0;
  };
  const tier = isObject(info) ? Number(info["tier_level"]) : 0;
  const strings = (v: unknown) => (Array.isArray(v) ? v.filter((x): x is string => typeof x === "string") : []);
  return {
    tier: Number.isInteger(tier) && tier >= 0 ? tier : 0,
    maker: rate(a["maker_discount_rate"]),
    taker: rate(a["taker_discount_rate"]),
    quoteDenoms: strings(s["quote_denoms"]),
    disqualified: strings(s["disqualified_market_ids"]).map((x) => x.toLowerCase()),
  };
}

/** A market's maker and taker rates after the account's discount: none on a market the
 *  discount doesn't cover, and none on a rebate (a negative rate), as the chain has it. */
export function discountedFees(m: Pick<PerpMarket, "id" | "quoteDenom" | "makerFee" | "takerFee">, d: FeeDiscount): { maker: number; taker: number; applies: boolean } {
  const applies = d.quoteDenoms.includes(m.quoteDenom) && !d.disqualified.includes(m.id.toLowerCase());
  const off = (rate: number, by: number) => (applies && rate > 0 ? rate * (1 - by) : rate);
  return { maker: off(m.makerFee, d.maker), taker: off(m.takerFee, d.taker), applies };
}

/** A failed transaction's log in a line the user can act on. The chain checks a trigger
 *  against the mark when the transaction lands, not when it was reviewed, so a trigger set
 *  close to the mark can end up on its wrong side meanwhile. */
/** Which kind of trigger order the chain refused because the mark had passed its price by
 *  the time it landed, if that's why it failed. */
export function triggerPassed(log: string): "take" | "stop" | null {
  const t = /order type (TAKE|STOP)_(BUY|SELL) incompatible with trigger price/i.exec(log);
  return t ? (t[1]!.toUpperCase() === "TAKE" ? "take" : "stop") : null;
}

export function plainChainLog(log: string): string {
  const why = log.replace(/^failed to execute message; message index: \d+:\s*/i, "");
  const t = /order type (TAKE|STOP)_(BUY|SELL) incompatible with trigger price ([\d.]+) and markPrice ([\d.]+)/i.exec(why);
  if (t) {
    const name = t[1]!.toUpperCase() === "TAKE" ? "take profit" : "stop loss";
    return `The mark moved to ${plainPrice(Number(t[4]))} before this landed, past your ${name} at ${plainPrice(Number(t[3]))}. Nothing changed: set it a little further from the mark.`;
  }
  if (/orderbook liquidity cannot satisfy/i.test(why)) return "The order book can't fill this within your price protection. Raise the protection, or trade a smaller size.";
  const line = why.length > 200 ? `${why.slice(0, 199)}…` : why;
  return line ? `${line[0]!.toUpperCase()}${line.slice(1)}` : "It failed on chain.";
}
