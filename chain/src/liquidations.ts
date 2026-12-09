// Liquidations of the account's own perp positions. On Injective a liquidator closes an
// underwater position with `MsgLiquidatePosition`, from its own account: none of the
// account's own transactions record it, and no coin moves in or out of its bank balance (the
// margin was in a trading account). So the chain's tx index, which Activity reads, never
// shows it; the position just stops being there.
//
// Injective's indexer keeps each trading account's derivative trades, and marks the
// liquidated side of a liquidation with `isLiquidation: true` (checked on mainnet
// 2026-12-08: a market fill with no fee, `executionMargin` 0, a `pnl` and a `payout`). This
// reads those, asking only for the account's own trading accounts (`subaccountIds`, one
// request for all of them), and finds the liquidator's transaction at that height on the
// user's own LCD, so the row can open it.
//
// - **Amounts.** `executionPrice`, `pnl` and `payout` are in the quote token's base units
//   (USDC's 6 decimals: "140019" is 0.140019); `executionQuantity` is a plain decimal of the
//   base asset.
// - **Margin lost.** `payout` is the margin left after the loss (`margin + pnl`), so the
//   margin the position held is `payout - pnl`. A liquidated account gets none of it back:
//   what's left goes to the liquidator and the insurance fund. So all of it counts as lost.
// - **Height.** A trade ID is `<block height>_<n>`.

import type { Activity } from "./activity.ts";
import type { Lcd } from "./lcd.ts";
import type { NetworkId } from "./networks.ts";
import { isObject, type Fetch } from "./pool.ts";
import type { PerpMarket } from "./perps.ts";
import { plainPrice } from "./perps.ts";

/** Injective's public indexer (the exchange API), per network. */
export const PERP_INDEXER: Record<NetworkId, string> = {
  mainnet: "https://sentry.exchange.grpc-web.injective.network",
  testnet: "https://testnet.sentry.exchange.grpc-web.injective.network",
};

/** Trades read per page. */
export const LIQUIDATION_PAGE = 100;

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
}

/** One of the account's own fills, not a liquidation: what an order of its did. Market
 *  orders fill at the end of the block they're in, so the order's own transaction shows none
 *  of it (no margin back, no PnL); this is where those are. */
export interface PerpFill {
  height: bigint;
  subaccountId: string;
  marketId: string;
  /** A plain decimal of the base asset. */
  quantity: string;
  /** Quote base units per whole base unit. */
  price: string;
  /** What it made or lost (a close), in the quote token's base units; null when the indexer
   *  gave none. */
  pnl: bigint | null;
  /** What came back (margin and PnL, after the fee), quote base units; 0 on an open. */
  payout: bigint | null;
}

const SUBACCOUNT = /^0x[0-9a-f]{64}$/;
const MARKET = /^0x[0-9a-f]{64}$/;
const DEC = /^-?[0-9]+(?:\.[0-9]+)?$/;

/** A decimal ("-284141.5") in 10^18 units; null when it isn't one. */
function e18(s: unknown): bigint | null {
  if (typeof s !== "string" || !DEC.test(s)) return null;
  const neg = s.startsWith("-");
  const [whole, frac = ""] = s.replace(/^-/, "").split(".");
  const v = BigInt(whole!) * 10n ** 18n + BigInt(frac.slice(0, 18).padEnd(18, "0"));
  return neg ? -v : v;
}

/** The fills among an indexer page of trades that aren't liquidations, for the trading
 *  accounts asked about only. */
export function parseFills(body: unknown, subaccountIds: readonly string[]): PerpFill[] {
  const mine = new Set(subaccountIds.map((s) => s.toLowerCase()));
  const trades = isObject(body) && Array.isArray(body["trades"]) ? body["trades"] : [];
  const out: PerpFill[] = [];
  for (const t of trades) {
    if (!isObject(t) || t["isLiquidation"] === true) continue;
    const sub = typeof t["subaccountId"] === "string" ? t["subaccountId"].toLowerCase() : "";
    const market = typeof t["marketId"] === "string" ? t["marketId"].toLowerCase() : "";
    const height = /^([0-9]{1,18})_[0-9]+$/.exec(typeof t["tradeId"] === "string" ? t["tradeId"] : "")?.[1];
    const d = isObject(t["positionDelta"]) ? t["positionDelta"] : null;
    if (!SUBACCOUNT.test(sub) || !mine.has(sub) || !MARKET.test(market) || !height || !d) continue;
    const quantity = d["executionQuantity"];
    const price = d["executionPrice"];
    if (typeof quantity !== "string" || !DEC.test(quantity) || quantity.startsWith("-")) continue;
    if (typeof price !== "string" || !DEC.test(price) || price.startsWith("-")) continue;
    const pnl = e18(t["pnl"]);
    const payout = e18(t["payout"]);
    out.push({ height: BigInt(height), subaccountId: sub, marketId: market, quantity, price, pnl: pnl === null ? null : pnl / 10n ** 18n, payout: payout === null ? null : payout / 10n ** 18n });
  }
  return out;
}

/** The liquidations among an indexer page of trades, for the trading accounts asked about
 *  only (anything else in the answer is left out). */
export function parseLiquidations(body: unknown, subaccountIds: readonly string[]): Liquidation[] {
  const mine = new Set(subaccountIds.map((s) => s.toLowerCase()));
  const trades = isObject(body) && Array.isArray(body["trades"]) ? body["trades"] : [];
  const out: Liquidation[] = [];
  for (const t of trades) {
    if (!isObject(t) || t["isLiquidation"] !== true) continue;
    const sub = typeof t["subaccountId"] === "string" ? t["subaccountId"].toLowerCase() : "";
    const market = typeof t["marketId"] === "string" ? t["marketId"].toLowerCase() : "";
    const tradeId = typeof t["tradeId"] === "string" ? t["tradeId"] : "";
    const at = Number(t["executedAt"]);
    const d = isObject(t["positionDelta"]) ? t["positionDelta"] : null;
    const height = /^([0-9]{1,18})_[0-9]+$/.exec(tradeId)?.[1];
    if (!SUBACCOUNT.test(sub) || !mine.has(sub) || !MARKET.test(market) || !height || !d || !Number.isSafeInteger(at) || at <= 0) continue;
    const direction = d["tradeDirection"];
    const quantity = d["executionQuantity"];
    const price = d["executionPrice"];
    if ((direction !== "buy" && direction !== "sell") || typeof quantity !== "string" || !DEC.test(quantity) || quantity.startsWith("-")) continue;
    if (typeof price !== "string" || !DEC.test(price) || price.startsWith("-")) continue;
    const payout = e18(t["payout"]);
    const pnl = e18(t["pnl"]);
    const held = payout !== null && pnl !== null ? (payout - pnl) / 10n ** 18n : null;
    out.push({
      tradeId,
      height: BigInt(height),
      time: new Date(at).toISOString(),
      subaccountId: sub,
      marketId: market,
      long: direction === "sell",
      quantity,
      price,
      margin: held !== null && held > 0n ? held : null,
    });
  }
  return out;
}

/** A page of the trading accounts' liquidations (and their other fills), newest first, from the indexer at `base`.
 *  `done` when no older trade is left to read. */
export async function fetchLiquidations(fetch: Fetch, base: string, subaccountIds: readonly string[], page = 1, size = LIQUIDATION_PAGE): Promise<{ liquidations: Liquidation[]; fills: PerpFill[]; done: boolean }> {
  const ids = subaccountIds.map((s) => s.toLowerCase());
  if (ids.length === 0) return { liquidations: [], fills: [], done: true };
  if (!ids.every((s) => SUBACCOUNT.test(s))) throw new RangeError("subaccount");
  const q = [...ids.map((s) => `subaccountIds=${s}`), `limit=${size}`, `skip=${(page - 1) * size}`].join("&");
  const r = await fetch(`${base}/api/exchange/derivative/v2/trades?${q}`, { signal: AbortSignal.timeout(8000) });
  if (!r.ok) throw new Error(`indexer: HTTP ${r.status}`);
  const body: unknown = await r.json();
  if (!isObject(body) || !Array.isArray(body["trades"])) throw new Error("indexer: unexpected response");
  const total = isObject(body["paging"]) ? Number(body["paging"]["total"]) : NaN;
  const read = (page - 1) * size + body["trades"].length;
  return { liquidations: parseLiquidations(body, ids), fills: parseFills(body, ids), done: body["trades"].length < size || (Number.isFinite(total) && read >= total) };
}

/** The liquidator's transaction behind `l`, from the user's LCD: the `MsgLiquidatePosition`
 *  at its height for its trading account and market, or a `MsgBatchLiquidatePositions` that
 *  lists it (exchange v2; what liquidators on mainnet send, checked 2026-12-08). Null when
 *  the node doesn't have it. */
export async function liquidationTx(lcd: Lcd, l: Pick<Liquidation, "height" | "subaccountId" | "marketId">): Promise<string | null> {
  const { txs } = await lcd.searchTxs(`tx.height=${l.height}`, 1, 100);
  const it = (x: unknown) => isObject(x) && String(x["subaccount_id"]).toLowerCase() === l.subaccountId && String(x["market_id"]).toLowerCase() === l.marketId;
  for (const tx of txs) {
    for (const m of tx.messages) {
      const type = m["@type"];
      if (typeof type !== "string") continue;
      if (type.endsWith(".MsgLiquidatePosition") && it(m)) return tx.hash;
      if (type.endsWith(".MsgBatchLiquidatePositions") && Array.isArray(m["liquidations"]) && m["liquidations"].some(it)) return tx.hash;
    }
  }
  return null;
}

/** A row's key when the liquidator's transaction isn't known. */
export function liquidationKey(l: Pick<Liquidation, "tradeId">): string {
  return `liquidation:${l.tradeId}`;
}

/** `l` as an Activity row: `hash` is the liquidator's transaction, or `liquidationKey(l)`.
 *  `nonce`: which of the account's trading accounts held it. */
export function liquidationActivity(l: Liquidation, m: Pick<PerpMarket, "ticker" | "base" | "quoteDenom" | "quoteDecimals">, nonce: number, hash: string | null): Activity {
  const price = Number(l.price) / 10 ** m.quoteDecimals;
  return {
    hash: hash ?? liquidationKey(l),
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
      account: nonce,
      ...(hash ? {} : { unknownTx: true as const }),
    },
  };
}
