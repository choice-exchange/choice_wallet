// Liquidations of the account's own perp positions. On Injective a liquidator closes an
// underwater position with `MsgLiquidatePosition` or `MsgBatchLiquidatePositions`, from its
// own account: none of the account's own transactions record it, and for a trading account other than the default one
// no coin moves in or out of its bank balance. So the chain's tx index, which Activity reads,
// doesn't list it under the account; the position just stops being there.
//
// Injective's indexer keeps each trading account's derivative trades, and marks the
// liquidated side of a liquidation with `isLiquidation: true` (checked on mainnet
// 2026-12-08: a market fill with no fee, `executionMargin` 0, a `pnl` and a `payout`). This
// reads those, asking only for the account's own trading accounts (`subaccountIds`, one
// request for all of them) and market fills only (`executionTypes=market`: a liquidation is
// one). The indexer only suggests: each liquidation is then looked for on the user's own LCD,
// as a transaction at that height that ran and liquidated that trading account's position in
// that market. One found is confirmed, and the row opens it; one that isn't is still shown,
// marked as the indexer's word alone.
//
// The same read gives the account's other market fills (`PerpFill`): a market order fills at
// the end of its block, so the order's own transaction shows none of what it did; Activity
// shows a perp order's fill and a close's PnL from these, as the indexer's word. Activity
// also asks for limit orders' fills (`limits`): a resting order (or a take profit or stop
// loss that fired) fills in someone else's transaction, at a later height, so it gets a row
// of its own (`fillActivity`), with its PnL; for the default trading account, the payout that
// transaction paid into the balance folds into it.
//
// - **Open or close.** A fill with `executionMargin` 0 only closed (checked on mainnet
//   2026-12-09: a close has margin 0 and a payout; an open, margin and no payout).
// - **Amounts.** `executionPrice`, `pnl` and `payout` are in the quote token's base units
//   (USDC's 6 decimals: "140019" is 0.140019); `executionQuantity` is a plain decimal of the
//   base asset.
// - **Margin lost.** `payout` is the margin left after the loss (`margin + pnl`), so the
//   margin the position held is `payout - pnl`. A liquidated account gets none of it back:
//   what's left goes to the liquidator and the insurance fund. So all of it counts as lost.
//   When the loss went past the margin (`payout` below zero), the chain also takes up to
//   `-payout` from the trading account's free balance (for the default one, the bank
//   balance): at most `-pnl` is lost then.
// - **Height.** A trade ID is `<block height>_<n>`.
// - **Which transaction.** A `MsgLiquidatePosition` fails when the position can't be
//   liquidated, so one that ran did it. A batch runs even when it liquidates nothing (seen on
//   mainnet 2026-12-09, next to a single one that did): one listing the position counts only
//   when no single liquidation at that height ran.
// - **What is trusted.** Every answer is read up to 1 MiB, only as many trades as were asked
//   for, each once, and only for the trading accounts asked about. A time more than a day
//   ahead is no time.

import type { Activity, LiquidationInfo, PerpOrder } from "./activity.ts";
import type { Coin, IndexedTx, Lcd } from "./lcd.ts";
import type { NetworkId } from "./networks.ts";
import { isObject, readAtMost, values, type Fetch } from "./pool.ts";
import type { PerpMarket } from "./perps.ts";
import { plainPrice } from "./perps.ts";

/** Injective's public indexer (the exchange API), per network. */
export const PERP_INDEXER: Record<NetworkId, string> = {
  mainnet: "https://sentry.exchange.grpc-web.injective.network",
  testnet: "https://testnet.sentry.exchange.grpc-web.injective.network",
};

/** Market fills read per page: as many as each of Activity's own lists holds. */
export const LIQUIDATION_PAGE = 50;
/** Each page also reads this many of the next one's: the indexer's replicas can order fills
 *  in one block differently, and `skip` would then pass over one at a page's edge. */
export const PAGE_OVERLAP = 10;
/** The most of an answer read. A page of 60 fills is about 30 KB. */
const MAX_ANSWER = 1024 * 1024;
/** The most JSON values an answer may parse into: a trade holds about 20, so 1 MiB of real
 *  trades has about 50,000; `[[],[],…]` would have 350,000. */
const MAX_ANSWER_VALUES = 100_000;
/** Transactions read at a liquidation's height (only liquidations that ran are asked for). */
const TX_LOOKUP = 20;
/** A trade time further ahead than this is no time. */
const AHEAD_MS = 24 * 3_600_000;
/** The liquidation messages, as the chain names them (their `message.action`). */
export const LIQUIDATE = "/injective.exchange.v2.MsgLiquidatePosition";
export const BATCH_LIQUIDATE = "/injective.exchange.v2.MsgBatchLiquidatePositions";

/** One of the account's positions, liquidated. */
export interface Liquidation {
  tradeId: string;
  height: bigint;
  /** ISO 8601. */
  time: string;
  subaccountId: string;
  marketId: string;
  /** The position's side (the trade closing it went the other way). */
  long: boolean;
  /** Its size, a plain decimal of the base asset. */
  quantity: string;
  /** Where it was closed, in the quote token's base units per whole base unit. */
  price: string;
  /** The margin it held, all lost, in the quote token's base units; null when the indexer's
   *  figures don't add up. */
  margin: bigint | null;
  /** When the loss went past the margin: the most the chain also took from the trading
   *  account's free balance (quote token, base units). Null otherwise. */
  shortfall: bigint | null;
}

/** One of the account's own fills, not a liquidation: what an order of its did. */
export interface PerpFill {
  tradeId: string;
  height: bigint;
  /** ISO 8601. */
  time: string;
  subaccountId: string;
  marketId: string;
  /** A plain decimal of the base asset. */
  quantity: string;
  /** Quote base units per whole base unit. */
  price: string;
  /** The order's side: a buy opens a long or closes a short. */
  buy: boolean;
  /** It only closed: it carried no margin. */
  close: boolean;
  /** The trading fee it paid, quote base units; null when the indexer gave none (or a rebate). */
  fee: bigint | null;
  /** How it filled: "market", or a limit order's "limitFill", "limitMatchNewOrder",
   *  "limitMatchRestingOrder" (a resting one fills in whoever's transaction met it). */
  type: string;
  /** What it made or lost (a close), in the quote token's base units, rounded toward zero;
   *  null when the indexer gave none. */
  pnl: bigint | null;
  /** What came back (margin and PnL, after the fee), quote base units; 0 on an open. */
  payout: bigint | null;
}

const SUBACCOUNT = /^0x[0-9a-f]{64}$/;
const MARKET = /^0x[0-9a-f]{64}$/;
/** A plain decimal: no leading zeros, at most 40 digits either side of the point. */
const DEC = /^-?(?:0|[1-9][0-9]{0,39})(?:\.[0-9]{1,40})?$/;
const TRADE_ID = /^([1-9][0-9]{0,17})_[0-9]{1,9}$/;

/** A decimal ("-284141.5") in 10^18 units; null when it isn't one. */
function e18(s: unknown): bigint | null {
  if (typeof s !== "string" || !DEC.test(s)) return null;
  const neg = s.startsWith("-");
  const [whole, frac = ""] = s.replace(/^-/, "").split(".");
  const v = BigInt(whole!) * 10n ** 18n + BigInt(frac.slice(0, 18).padEnd(18, "0"));
  return neg ? -v : v;
}

/** A trade's time (ms since 1970), when it is one: up to a day ahead of `now`. */
function tradeTime(v: unknown, now: number): number | null {
  const at = typeof v === "number" ? v : typeof v === "string" && /^[0-9]{1,16}$/.test(v) ? Number(v) : NaN;
  return Number.isSafeInteger(at) && at > 0 && at <= now + AHEAD_MS ? at : null;
}

/** The trades on an indexer page that belong to the trading accounts asked about (anything
 *  else in the answer is left out, and a trade ID given twice counts once): their heights,
 *  the liquidations among them, and the other fills. */
export function parseTrades(trades: readonly unknown[], subaccountIds: readonly string[], now = Date.now()): { liquidations: Liquidation[]; fills: PerpFill[]; heights: bigint[] } {
  const mine = new Set(subaccountIds.map((s) => s.toLowerCase()));
  const seen = new Set<string>();
  const liquidations: Liquidation[] = [];
  const fills: PerpFill[] = [];
  const heights: bigint[] = [];
  for (const t of trades) {
    if (!isObject(t)) continue;
    const sub = typeof t["subaccountId"] === "string" ? t["subaccountId"].toLowerCase() : "";
    const tradeId = typeof t["tradeId"] === "string" ? t["tradeId"] : "";
    const height = TRADE_ID.exec(tradeId)?.[1];
    const at = tradeTime(t["executedAt"], now);
    if (!SUBACCOUNT.test(sub) || !mine.has(sub) || !height || at === null || seen.has(tradeId)) continue;
    seen.add(tradeId);
    heights.push(BigInt(height));
    const market = typeof t["marketId"] === "string" ? t["marketId"].toLowerCase() : "";
    const d = isObject(t["positionDelta"]) ? t["positionDelta"] : null;
    if (!MARKET.test(market) || !d) continue;
    const direction = d["tradeDirection"];
    const quantity = d["executionQuantity"];
    const price = d["executionPrice"];
    if ((direction !== "buy" && direction !== "sell") || typeof quantity !== "string" || !DEC.test(quantity) || quantity.startsWith("-")) continue;
    if (typeof price !== "string" || !DEC.test(price) || price.startsWith("-")) continue;
    const payout = e18(t["payout"]);
    const pnl = e18(t["pnl"]);
    if (t["isLiquidation"] !== true) {
      const margin = d["executionMargin"];
      const fee = e18(t["fee"]);
      fills.push({
        tradeId,
        height: BigInt(height),
        time: new Date(at).toISOString(),
        subaccountId: sub,
        marketId: market,
        quantity,
        price,
        buy: direction === "buy",
        close: typeof margin === "string" && /^0+(?:\.0+)?$/.test(margin),
        fee: fee !== null && fee > 0n ? fee / 10n ** 18n : null,
        type: typeof t["tradeExecutionType"] === "string" ? t["tradeExecutionType"] : "",
        pnl: pnl === null ? null : pnl / 10n ** 18n,
        payout: payout === null ? null : payout / 10n ** 18n,
      });
      continue;
    }
    const held = payout !== null && pnl !== null ? (payout - pnl) / 10n ** 18n : null;
    const short = payout !== null && payout < 0n ? -payout / 10n ** 18n : null;
    liquidations.push({
      tradeId,
      height: BigInt(height),
      time: new Date(at).toISOString(),
      subaccountId: sub,
      marketId: market,
      long: direction === "sell",
      quantity,
      price,
      margin: held !== null && held > 0n ? held : null,
      shortfall: held !== null && held > 0n && short !== null && short > 0n ? short : null,
    });
  }
  return { liquidations, fills, heights };
}

/** The liquidations among an indexer answer's trades, for the trading accounts asked about. */
export function parseLiquidations(body: unknown, subaccountIds: readonly string[], now = Date.now()): Liquidation[] {
  return parseTrades(isObject(body) && Array.isArray(body["trades"]) ? body["trades"] : [], subaccountIds, now).liquidations;
}

/** The other fills among an indexer answer's trades, for the trading accounts asked about. */
export function parseFills(body: unknown, subaccountIds: readonly string[], now = Date.now()): PerpFill[] {
  return parseTrades(isObject(body) && Array.isArray(body["trades"]) ? body["trades"] : [], subaccountIds, now).fills;
}

/** An answer's trades. The indexer leaves `trades` out when none match (an account that
 *  never traded perps, or a page past the last trade): an answer with its `paging` and no
 *  trades is an empty page. An error (`{"name":"internal","message":…}`) or anything else
 *  is no answer. */
function tradesOf(text: string): unknown[] {
  if (values(text) > MAX_ANSWER_VALUES) throw new Error("indexer: answer too large");
  let body: unknown;
  try {
    body = JSON.parse(text);
  } catch {
    throw new Error("indexer: unexpected response");
  }
  if (!isObject(body)) throw new Error("indexer: unexpected response");
  if (Array.isArray(body["trades"])) return body["trades"];
  if ((body["trades"] === undefined || body["trades"] === null) && isObject(body["paging"])) return [];
  throw new Error("indexer: unexpected response");
}

/** A page of the trading accounts' market fills, newest first, from the indexer at `base`:
 *  the liquidations among them, the other fills, and the heights they reach. `done` when no older fill is left
 *  to read. `since` (ms): only fills from then on. */
export async function fetchLiquidations(
  fetch: Fetch,
  base: string,
  subaccountIds: readonly string[],
  /** `limits`: limit orders' fills too (Activity's rows), not only market ones (enough for
   *  liquidations, which the background check looks for). */
  opts: { page?: number; size?: number; since?: number; now?: number; limits?: boolean } = {},
): Promise<{ liquidations: Liquidation[]; fills: PerpFill[]; heights: bigint[]; done: boolean }> {
  const page = opts.page ?? 1;
  const size = opts.size ?? LIQUIDATION_PAGE;
  const now = opts.now ?? Date.now();
  const ids = subaccountIds.map((s) => s.toLowerCase());
  if (ids.length === 0) return { liquidations: [], fills: [], heights: [], done: true };
  if (!ids.every((s) => SUBACCOUNT.test(s))) throw new RangeError("subaccount");
  if (!Number.isInteger(page) || page < 1 || !Number.isInteger(size) || size < 1) throw new RangeError("page");
  // Activity's pages overlap (a `since` read is one page, from a time on).
  const asked = opts.since === undefined ? size + PAGE_OVERLAP : size;
  const q = [
    ...ids.map((s) => `subaccountIds=${s}`),
    // Repeated: the indexer reads no comma-separated list (it answers none).
    ...(opts.limits ? ["market", "limitFill", "limitMatchNewOrder", "limitMatchRestingOrder"] : ["market"]).map((x) => `executionTypes=${x}`),
    ...(opts.since !== undefined ? [`startTime=${Math.max(0, Math.floor(opts.since))}`] : []),
    `limit=${asked}`,
    `skip=${(page - 1) * size}`,
  ].join("&");
  const r = await fetch(`${base}/api/exchange/derivative/v2/trades?${q}`, { signal: AbortSignal.timeout(8000) });
  if (!r.ok) {
    void r.body?.cancel().catch(() => {});
    throw new Error(`indexer: HTTP ${r.status}`);
  }
  const all = tradesOf(await readAtMost(r, MAX_ANSWER));
  // Only as many as were asked for: an answer can hold any number.
  const trades = all.slice(0, asked);
  const { liquidations, fills, heights } = parseTrades(trades, ids, now);
  return { liquidations, fills, heights, done: all.length < asked };
}

/** The liquidator's transaction behind `l`, confirmed on the user's LCD: one at its height that
 *  ran (code 0) and holds a `MsgLiquidatePosition` for its trading account and market, or
 *  else a `MsgBatchLiquidatePositions` listing it (a batch runs even when it liquidates
 *  nothing, so a single one comes first). Only transactions with those messages are asked
 *  for (a block can hold many liquidators racing for one position, the losers' failed). Null
 *  when the node has none such. */
export async function liquidationTx(lcd: Lcd, l: Pick<Liquidation, "height" | "subaccountId" | "marketId">): Promise<{ hash: string; time: number } | null> {
  for (const action of [LIQUIDATE, BATCH_LIQUIDATE]) {
    const { txs } = await lcd.searchTxs(`tx.height=${l.height} AND message.action='${action}'`, 1, TX_LOOKUP);
    const tx = txs.find((t) => t.height === l.height && liquidates(t, l, action));
    if (tx) return { hash: tx.hash, time: Date.parse(tx.time) };
  }
  return null;
}

/** Whether `tx` ran (code 0) and liquidated `l`'s trading account in its market: a
 *  `MsgLiquidatePosition` for it, or a `MsgBatchLiquidatePositions` listing it (only that
 *  `action`, if given). */
export function liquidates(tx: IndexedTx, l: Pick<Liquidation, "subaccountId" | "marketId">, action?: string): boolean {
  const sub = l.subaccountId.toLowerCase();
  const market = l.marketId.toLowerCase();
  const it = (x: unknown) => isObject(x) && String(x["subaccount_id"]).toLowerCase() === sub && String(x["market_id"]).toLowerCase() === market;
  return (
    tx.code === 0 &&
    tx.messages.some((m) => (action === undefined || m["@type"] === action) && ((m["@type"] === LIQUIDATE && it(m)) || (m["@type"] === BATCH_LIQUIDATE && Array.isArray(m["liquidations"]) && m["liquidations"].some(it))))
  );
}

/** One liquidated position as the node confirmed it: its transaction, trading account and
 *  market. The indexer can list one under any number of trade IDs, at any time; this is
 *  what a liquidation is said and shown once by (run-8). */
export function liquidationOnce(hash: string, l: Pick<Liquidation, "subaccountId" | "marketId">): string {
  return `${hash.toUpperCase()}|${l.subaccountId.toLowerCase()}|${l.marketId.toLowerCase()}`;
}

/** A liquidation's row key: one per liquidated position, whatever transaction did it. */
export function liquidationKey(l: Pick<Liquidation, "tradeId">): string {
  return `liquidation:${l.tradeId}`;
}

/** `l` as an Activity row, keyed `liquidationKey(l)`. `nonce`: which of the account's trading
 *  accounts held it. `tx`: the liquidator's transaction, when the user's LCD confirmed it. */
export function liquidationActivity(l: Liquidation, m: Pick<PerpMarket, "ticker" | "base" | "quoteDenom" | "quoteDecimals">, nonce: number, tx: string | null): Activity {
  const price = Number(l.price) / 10 ** m.quoteDecimals;
  return {
    hash: liquidationKey(l),
    height: l.height.toString(),
    time: l.time,
    ok: true,
    kind: "liquidation",
    signed: false,
    changes: [],
    fee: [],
    liquidation: {
      marketId: l.marketId,
      market: m.ticker,
      base: m.base,
      long: l.long,
      quantity: l.quantity,
      price: plainPrice(price),
      ...(l.margin !== null ? { margin: { denom: m.quoteDenom, amount: l.margin.toString() } } : {}),
      ...(l.shortfall !== null ? { shortfall: { denom: m.quoteDenom, amount: l.shortfall.toString() } } : {}),
      account: nonce,
      ...(tx ? { tx } : {}),
    },
  };
}

/** The exchange module's account (the first 20 bytes of sha256("exchange"), on every
 *  network): it pays a default trading account's close into the bank balance. */
export const EXCHANGE_MODULE = "inj14vnmw2wee3xtrsqfvpcqg35jg9v7j2vdpzx0kk";

/** A fill's row key: one per resting order filled in a block. */
export function fillKey(f: Pick<PerpFill, "tradeId">): string {
  return `fill:${f.tradeId}`;
}

/** What fills of one order did together, in its market's quote token: size, average price,
 *  and a close's PnL, fee and payout. Null when they filled nothing. */
export function fillSummary(fills: readonly PerpFill[], m: Pick<PerpMarket, "quoteDenom" | "quoteDecimals">): NonNullable<PerpOrder["fill"]> | null {
  const quantity = fills.reduce((t, f) => t + Number(f.quantity), 0);
  if (!(quantity > 0)) return null;
  const price = fills.reduce((t, f) => t + Number(f.quantity) * Number(f.price), 0) / quantity / 10 ** m.quoteDecimals;
  const sum = (k: "pnl" | "fee" | "payout") => (fills.some((f) => f[k] !== null) ? fills.reduce((t, f) => t + (f[k] ?? 0n), 0n) : null);
  const coin = (v: bigint | null) => (v === null ? undefined : { denom: m.quoteDenom, amount: v.toString() });
  const close = fills.every((f) => f.close);
  const pnl = close ? coin(sum("pnl")) : undefined;
  const fee = coin(sum("fee"));
  const payout = close ? coin(sum("payout")) : undefined;
  return { quantity: plainPrice(quantity), price: plainPrice(price), ...(pnl ? { pnl } : {}), ...(fee ? { fee } : {}), ...(payout ? { payout } : {}) };
}

/** A resting order's fills in one block, in someone else's transaction (a limit order the book
 *  met, or a take profit or stop loss that fired), as an Activity row keyed by its first fill.
 *  `nonce`: the trading account. Null when they filled nothing. */
export function fillActivity(fills: readonly PerpFill[], m: Pick<PerpMarket, "base" | "quoteDenom" | "quoteDecimals">, nonce: number): Activity | null {
  const f = fills[0];
  const fill = f ? fillSummary(fills, m) : null;
  if (!f || !fill) return null;
  return {
    hash: fillKey(f),
    height: f.height.toString(),
    time: f.time,
    ok: true,
    kind: "orderbook",
    signed: false,
    changes: [],
    fee: [],
    perp: { marketId: f.marketId, subaccountId: f.subaccountId, long: f.buy, close: fills.every((x) => x.close), base: m.base, resting: { tradeId: f.tradeId, account: nonce }, fill },
  };
}

type Row = { hash: string; changes: readonly Coin[]; liquidation?: Pick<LiquidationInfo, "tx" | "account"> & { marketId?: string } };

/** Rows with the liquidator's transaction folded in. For the default trading account the
 *  chain settles a liquidation through the bank balance inside the liquidator's transaction,
 *  so the account's own lists hold that transaction too: its row goes, and what it moved in
 *  the balance goes onto the liquidation's (the default account's, when one transaction
 *  liquidated several positions; else the first). */
export function foldLiquidations<T extends Row>(all: readonly T[]): T[] {
  // One row per confirmed liquidation (transaction, trading account, market), however many
  // trade IDs the indexer listed it under (run-8).
  const once = new Set<string>();
  const items = all.filter((a) => {
    const l = a.liquidation;
    if (!l?.tx) return true;
    const k = `${l.tx.toUpperCase()}|${l.account}|${l.marketId ?? ""}`;
    if (once.has(k)) return false;
    once.add(k);
    return true;
  });
  const takes = new Map<string, T>();
  for (const a of items) {
    const tx = a.liquidation?.tx?.toUpperCase();
    if (!tx) continue;
    const had = takes.get(tx);
    if (!had || (had.liquidation!.account !== 0 && a.liquidation!.account === 0)) takes.set(tx, a);
  }
  if (takes.size === 0) return [...items];
  const own = new Map<string, T>();
  for (const a of items) if (!a.liquidation && takes.has(a.hash.toUpperCase())) own.set(a.hash.toUpperCase(), a);
  return items
    .filter((a) => a.liquidation || !takes.has(a.hash.toUpperCase()))
    .map((a) => {
      const tx = a.liquidation?.tx?.toUpperCase();
      const o = tx && takes.get(tx) === a ? own.get(tx) : undefined;
      return o && a.changes.length === 0 ? { ...a, changes: o.changes } : a;
    });
}

/** What a liquidation cost the account, in its quote token: its margin, less what came back to
 *  the bank balance or plus what was taken from it (for the default trading account, whose
 *  balance moves are on the row), or, past the margin, at most its margin and shortfall
 *  (`atMost`). Null when the indexer's figures didn't give a margin. */
export function liquidationLoss(a: { changes: readonly Coin[]; liquidation?: Pick<LiquidationInfo, "margin" | "shortfall" | "account"> }): { lost: Coin; atMost: boolean } | null {
  const l = a.liquidation;
  if (!l?.margin || !/^[0-9]+$/.test(l.margin.amount)) return null;
  const denom = l.margin.denom;
  const margin = BigInt(l.margin.amount);
  const moved = l.account === 0 ? a.changes.filter((c) => c.denom === denom && /^-?[0-9]+$/.test(c.amount)) : [];
  if (moved.length > 0) {
    const lost = margin - moved.reduce((s, c) => s + BigInt(c.amount), 0n);
    return { lost: { denom, amount: (lost > 0n ? lost : 0n).toString() }, atMost: false };
  }
  if (l.shortfall && l.shortfall.denom === denom && /^[0-9]+$/.test(l.shortfall.amount)) {
    return { lost: { denom, amount: (margin + BigInt(l.shortfall.amount)).toString() }, atMost: true };
  }
  return { lost: { denom, amount: margin.toString() }, atMost: false };
}
