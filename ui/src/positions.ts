// What the Positions panes show, worked out apart from how they draw it:
// - amounts that read at a glance;
// - a pool share;
// - a CLMM position's price range in the pair's own terms;
// - values in USD where Choice prices every part.

import { formatShort, formatUnits, positionAt, usdValue } from "@choice-wallet/chain";

import type { InventoryView, TokenInfo } from "./protocol";

type Tokens = Record<string, TokenInfo>;
type Market = { markPrice: number; maintenanceMarginRatio: number };
type Clmm = InventoryView["clmm"][number];

const group = (whole: string) => whole.replace(/\B(?=(\d{3})+(?!\d))/g, ",");

/** `19,999.89`: grouped, with fewer decimals the bigger the amount (2 from 1,000, 4 from 1,
 *  else 6). */
export function readable(base: string | bigint, decimals: number): string {
  const whole = formatUnits(base, decimals).split(".")[0] ?? "0";
  const places = whole.replace("-", "").length >= 4 ? 2 : whole === "0" || whole === "-0" ? 6 : 4;
  const short = formatShort(base, decimals, places);
  const [w = "0", f] = short.split(".");
  return f === undefined ? group(w) : `${group(w)}.${f}`;
}

/** An amount with its token's symbol; a token the wallet couldn't describe shows its base
 *  units and denom. */
export function readableOf(tokens: Tokens, denom: string, base: string, fallbackName: string): string {
  const t = tokens[denom];
  return t ? `${readable(base, t.decimals)} ${t.symbol}` : `${base} ${fallbackName}`;
}

/** USD value of `base` of `denom`, or null without a price. */
export function usdOf(tokens: Tokens, denom: string, base: string): number | null {
  const t = tokens[denom];
  return t?.priceUsd ? usdValue(base, t.decimals, t.priceUsd) : null;
}

/** The sum, or null when any part is unpriced (a partial total would read as the whole). */
export function total(parts: readonly (number | null)[]): number | null {
  let sum = 0;
  for (const p of parts) {
    if (p === null || !Number.isFinite(p)) return null;
    sum += p;
  }
  return sum;
}

const SHARE = new Intl.NumberFormat("en-US", { maximumSignificantDigits: 3 });

/** `0.0123%`, `12.3%`; under 0.01% as `<0.01%`. */
export function poolShare(amount: string, totalShare: string): string {
  const pct = (Number(amount) / Number(totalShare)) * 100;
  if (!(pct > 0) || !Number.isFinite(pct)) return "0%";
  if (pct < 0.01) return "<0.01%";
  return `${SHARE.format(Math.min(pct, 100))}%`;
}

/** A trading account's value: its priced deposits (open orders' included) and each position's
 *  margin plus PnL, in USD. A deposit Choice doesn't price is left out (its line shows the
 *  amount); null when nothing is priced, or a position's market isn't known yet. Margin and PnL
 *  are in the market's quote token, taken at a dollar (as the position card shows). */
export function accountValue(s: InventoryView["subaccounts"][number], tokens: Tokens, marketOf: (id: string) => Market | undefined): number | null {
  const deposits = s.deposits.map((d) => usdOf(tokens, d.denom, d.total)).filter((v) => v !== null);
  if (deposits.length === 0 && s.positions.length === 0) return null;
  const positions = s.positions.map((p) => {
    const m = marketOf(p.marketId);
    if (!m) return null;
    const margin = Number(p.margin);
    return margin + positionAt({ long: p.long, quantity: Number(p.quantity), entryPrice: Number(p.entryPrice), margin }, m.markPrice, m.maintenanceMarginRatio).pnl;
  });
  return total([...deposits, ...positions]);
}

/** Every open position's PnL at the mark, together, in USD (quote tokens at a dollar, as the
 *  cards show). Null when there are none, or a position's market isn't known yet. */
export function openPnl(subs: InventoryView["subaccounts"], marketOf: (id: string) => Market | undefined): number | null {
  const parts = subs.flatMap((s) =>
    s.positions.map((p) => {
      const m = marketOf(p.marketId);
      return m ? positionAt({ long: p.long, quantity: Number(p.quantity), entryPrice: Number(p.entryPrice), margin: Number(p.margin) }, m.markPrice, m.maintenanceMarginRatio).pnl : null;
    }),
  );
  return parts.length === 0 ? null : total(parts);
}

/** An account a move or an order uses: null is the balance, 0 the default trading account
 *  (which trades from the balance), else trading account `n`. */
export function tradingName(n: number | null): string {
  return n === null ? "Your balance" : n === 0 ? "Default trading account" : `Trading account ${n}`;
}

/** Tokens a pair is priced in, best first: a dollar token, then INJ. Only tokens on the
 *  wallet's own list count (a token's own symbol is whatever its creator chose). */
const QUOTES = ["USDT", "USDC", "AUSD", "USDE", "INJ"];
const quoteRank = (t: TokenInfo | undefined) => (t?.known ? QUOTES.indexOf(t.symbol.toUpperCase()) : -1);

export type ClmmRange = {
  /** Prices are in `quote` per one `base`. */
  base: string;
  quote: string;
  low: number;
  high: number;
  /** The pool's price now, or null if not given. */
  now: number | null;
  /** Over every price the pool allows: shown as 0 to ∞, the price now mid-bar. */
  full?: true;
  /** Where `now` sits on a bar whose range spans 20% to 80% (log scale), 2% to 98%. */
  marker: number | null;
};

/** Uniswap v3's ticks end at ±887272: a pool's whole range ends at the last tick its spacing
 *  allows (±887270 at 10, ±887200 at 200). */
const MAX_TICK = 887_272;
/** Where the pool's spacing isn't known (Choice's CosmWasm CLMM gives none): a range past
 *  this tick is whole, as it is for any spacing up to 272. */
const FULL_TICK = 887_000;
/** The highest tick a pool with `spacing` allows (its lowest is the same, negative). */
export const lastTick = (spacing?: number): number => (spacing !== undefined && Number.isInteger(spacing) && spacing > 0 ? Math.floor(MAX_TICK / spacing) * spacing : FULL_TICK);

/** A CLMM position's range and the pool's price in whole tokens, quoted in the pair's dollar
 *  token or INJ when it has one, else in token1. Null when either token is undescribed. */
export function clmmRange(c: Pick<Clmm, "token0" | "token1" | "tickLower" | "tickUpper" | "tickSpacing"> & { sqrtPrice?: string }, tokens: Tokens): ClmmRange | null {
  const t0 = tokens[c.token0];
  const t1 = tokens[c.token1];
  if (!t0 || !t1) return null;
  // token1 per token0, in whole tokens.
  const scale = 10 ** (t0.decimals - t1.decimals);
  const at = (tick: number) => Math.pow(1.0001, tick) * scale;
  const sqrt = c.sqrtPrice && /^[0-9]{1,80}$/.test(c.sqrtPrice) ? Number(c.sqrtPrice) / 2 ** 96 : null;
  let low = at(c.tickLower);
  let high = at(c.tickUpper);
  let now = sqrt === null ? null : sqrt * sqrt * scale;
  let base = t0.symbol;
  let quote = t1.symbol;
  const r0 = quoteRank(t0);
  const r1 = quoteRank(t1);
  if (r0 >= 0 && (r1 < 0 || r0 < r1)) {
    [low, high] = [1 / high, 1 / low];
    now = now === null ? null : 1 / now;
    [base, quote] = [quote, base];
  }
  if (![low, high].every((v) => Number.isFinite(v) && v > 0) || !(high > low)) return null;
  // A full-range position sits on the first and last ticks its pool's spacing allows.
  const edge = lastTick(c.tickSpacing);
  const full = c.tickLower <= -edge && c.tickUpper >= edge;
  let marker: number | null = null;
  if (full) {
    if (now === null || !Number.isFinite(now) || !(now > 0)) now = null;
    return { base, quote, low, high, now, marker: now === null ? null : 50, full: true };
  }
  if (now !== null && Number.isFinite(now) && now > 0) {
    const f = (Math.log(now) - Math.log(low)) / (Math.log(high) - Math.log(low));
    marker = Math.min(98, Math.max(2, 20 + f * 60));
  } else now = null;
  return { base, quote, low, high, now, marker };
}

const PRICE = new Intl.NumberFormat("en-US", { maximumSignificantDigits: 4 });

/** A pool price: 4 significant digits, grouped; tiny or huge ones in exponent form. */
export function price(v: number): string {
  if (!Number.isFinite(v) || v <= 0) return "0";
  if (v < 1e-6 || v >= 1e12) return v.toExponential(2);
  return PRICE.format(v);
}
