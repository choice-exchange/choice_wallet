// The markets a site's request trades on, read from the vault's decoded display, and what the
// order rules weigh it against (crates/policy/src/orders.rs): each market as the user's own
// endpoint gives it now, never as the site says. A site can't pass context; this is the host's.

import { ChainError, knownToken, perpMarket, perpQuote, shortDenom, spotMarket, Unreachable, type Lcd, type NetworkId } from "@choice-wallet/chain";

type Obj = Record<string, unknown>;

const obj = (v: unknown): Obj | null => (typeof v === "object" && v !== null && !Array.isArray(v) ? (v as Obj) : null);
const MARKET = /^0x[0-9a-f]{64}$/;

/** At most this many markets are read for one review; any more are named by their IDs, and
 *  an order on one of those is unweighed (red). */
export const MAX_REVIEW_MARKETS = 8;

/** The markets a request names, its orders' first; and whether it places an order (its review
 *  is then weighed against prices that move). */
export type NamedMarkets = { perps: string[]; spots: string[]; orders: boolean; perpAccounts?: string[] };

type Found = { perps: Set<string>; spots: Set<string>; orders: boolean; perpAccounts: Set<string> };

/** A perp order's trading account, whose margin mode the review reads (run-8 NV5). */
function account(f: Found, id: unknown): void {
  if (typeof id === "string" && /^0x[0-9a-fA-F]{64}$/.test(id)) f.perpAccounts.add(id.toLowerCase());
}

function add(set: Set<string>, id: unknown): void {
  if (typeof id === "string" && MARKET.test(id)) set.add(id);
}

/** Exchange messages as the vault decodes them (crates/cosmos `Msg`), inside MsgExec too. */
function walk(messages: unknown, f: Found, ordersOnly: boolean, depth = 0): void {
  if (!Array.isArray(messages) || depth > 4) return;
  for (const raw of messages) {
    const m = obj(raw);
    if (!m) continue;
    const book = m["book"] === "spot" ? f.spots : f.perps;
    switch (m["type"]) {
      case "derivative_market_order":
        f.orders = true;
        add(f.perps, m["market_id"]);
        account(f, m["subaccount_id"]);
        break;
      case "exchange_order":
        f.orders = true;
        add(book, m["market_id"]);
        if (m["book"] !== "spot") account(f, m["subaccount_id"]);
        break;
      case "position_margin":
        add(f.perps, m["market_id"]);
        break;
      case "cancel_order":
        if (!ordersOnly) add(book, m["market_id"]);
        break;
      case "cancel_all_orders":
        if (ordersOnly) break;
        for (const id of Array.isArray(m["spot_market_ids"]) ? m["spot_market_ids"] : []) add(f.spots, id);
        for (const id of Array.isArray(m["derivative_market_ids"]) ? m["derivative_market_ids"] : []) add(f.perps, id);
        break;
      case "authz_exec":
        walk(m["msgs"], f, ordersOnly, depth + 1);
        break;
    }
  }
}

/** The markets a decoded request names: those it trades on or moves margin in first, then
 *  those it only cancels on (named in the review, not weighed). */
export function marketsOf(display: unknown): NamedMarkets {
  const d = obj(display);
  const messages = d && (d["kind"] === "cosmos_direct" || d["kind"] === "cosmos_amino") ? d["messages"] : d?.["kind"] === "evm_typed_data" ? obj(d["injective_tx"])?.["messages"] : null;
  const f: Found = { perps: new Set(), spots: new Set(), orders: false, perpAccounts: new Set() };
  walk(messages, f, true);
  walk(messages, f, false);
  return { perps: [...f.perps], spots: [...f.spots], orders: f.orders, perpAccounts: [...f.perpAccounts] };
}

/** A token's symbol where the wallet lists it, else its denom (shortened): a market's own
 *  names are its creator's. */
const symbolOf = (network: NetworkId, denom: string) => knownToken(network, denom)?.symbol ?? shortDenom(denom);

/** The facts the order rules weigh `named` against, as the vault's context takes them (crates
 *  policy `PerpMarketFacts`, `SpotMarketFacts`), with the quote and base tokens' symbols. A
 *  market the endpoint didn't give is left out: an order on it is unweighed (red). */
export async function marketFacts(lcd: Lcd, network: NetworkId, named: NamedMarkets, nowSec: number): Promise<{ perp_markets: Obj; spot_markets: Obj; symbols: Record<string, string> }> {
  const reads: (() => Promise<void>)[] = [];
  const perp_markets: Obj = {};
  const spot_markets: Obj = {};
  const symbols: Record<string, string> = {};
  const named_ = (denom: string) => {
    const s = symbolOf(network, denom);
    if (knownToken(network, denom)) symbols[denom] = s;
    return s;
  };
  // Read one at a time per market, at most MAX_REVIEW_MARKETS in all: the orders' markets
  // come first in each list.
  const budget = { left: MAX_REVIEW_MARKETS };
  const take = () => budget.left-- > 0;
  for (const id of named.perps) {
    if (!take()) break;
    reads.push(async () => {
      const m = await perpMarket(lcd, id, nowSec);
      if (!m) return;
      // The margin's token is the market's quote denom: named by the wallet's list where it
      // is on it; the ticker's own word otherwise (the trade screen's name).
      const quote = knownToken(network, m.quoteDenom) ? named_(m.quoteDenom) : perpQuote(m.ticker) || shortDenom(m.quoteDenom);
      perp_markets[id] = {
        ticker: m.ticker,
        mark: String(m.markPrice),
        quote,
        maintenance_margin_ratio: String(m.maintenanceMarginRatio),
        quote_denom: m.quoteDenom,
        quote_decimals: m.quoteDecimals,
        taker_fee: String(Math.max(0, m.takerFee)),
      };
    });
  }
  for (const id of named.spots) {
    if (!take()) break;
    reads.push(async () => {
      const m = await spotMarket(lcd, network, id);
      if (!m) return;
      named_(m.baseDenom);
      named_(m.quoteDenom);
      spot_markets[id] = {
        ticker: m.ticker,
        base: m.base,
        quote: m.quote,
        base_denom: m.baseDenom,
        base_decimals: m.baseDecimals,
        quote_denom: m.quoteDenom,
        quote_decimals: m.quoteDecimals,
        best_bid: m.bid,
        best_ask: m.ask,
        taker_fee: m.takerFee,
      };
    });
  }
  await Promise.all(
    reads.map((r) =>
      r().catch((e) => {
        if (!(e instanceof Unreachable || e instanceof ChainError)) throw e;
      }),
    ),
  );
  return { perp_markets, spot_markets, symbols };
}
