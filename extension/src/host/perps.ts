// Perpetual futures on the INJ orderbook, read for display (`@choice-wallet/chain`'s perps.ts):
// the active markets, and one market's book, on the user's own endpoints; with USD values on,
// each market's past day from Injective's market-data service (the whole list in one ask).
// None of it is about the account: its positions come with the inventory.
//
// Orders: a market order from any of the account's trading accounts (nonce 0, the default,
// trades from the bank balance; another from what it has free), or closing a position in any
// of them. Each is worked out again here from the market as the chain gives it now
// (`planOpen`, `planClose`), built and graded by the vault with that market's mark price
// beside it, and reviewed like a send.

import { closePrice, NETWORKS, fetchPerpActivity, fetchPerpStats, PERP_STATS, perpBook, perpMarkets, perpQuote, planClose, planOpen, subaccountId, subaccountPositions, type Fetch, type NetworkId, type OrderPlan, type PerpActivity, type PerpBook, type PerpDay, type PerpMarket } from "@choice-wallet/chain";
import type { AccountInfo, Result, SendReview } from "@choice-wallet/ui/protocol";

import { freeIn, isTradingNonce } from "./inventory";
import type { createSender } from "./send";
import type { Store } from "./service";
import { fail } from "./util";
import { isLedger } from "./wallets";

type Sender = ReturnType<typeof createSender>;

/** Markets are read again after this long (mark prices move; the list rarely does). */
const MARKETS_TTL_MS = 15_000;
/** A kept list younger than this is answered at once while it's read again behind it (the
 *  markets call is ~650 KB and takes seconds); the screens ask again every 15 seconds. */
const MARKETS_STALE_MS = 5 * 60_000;
/** The past day is read again after this long; one that failed, after a minute. */
const STATS_TTL_MS = 5 * 60_000;
const STATS_RETRY_MS = 60_000;
/** Choice's counts of each market's day are read again after this long. */
const ACTIVITY_TTL_MS = 60_000;
/** The markets don't wait longer than this for it (a late answer is there next time). */
const STATS_WAIT_MS = 1_500;
/** How far past the book an order's worst price may go: 1% unless the user picks, 5% at most. */
const SLIPPAGE = 0.01;
const SLIPPAGE_MAX = 0.05;
/** An order's review is signable this long: it was planned and graded against the mark price
 *  of that moment, and the chain checks its margin against the mark when it lands. */
const ORDER_TTL_MS = 30_000;

export function createPerps(d: { sender: Sender; fetch: Fetch; prices(): Promise<boolean>; now?: () => number; session?: Store }) {
  const now = d.now ?? Date.now;
  const kept = new Map<NetworkId, { at: number; markets: PerpMarket[] }>();
  // One read at a time per network: the Perps and Positions screens ask together.
  const reading = new Map<NetworkId, Promise<PerpMarket[]>>();
  const sessionKey = (network: NetworkId) => `perp_markets_${network}`;
  const stats = new Map<NetworkId, { at: number; ok: boolean; answer: Promise<Map<string, PerpDay> | null> }>();
  const activity = new Map<NetworkId, { at: number; ok: boolean; answer: Promise<Map<string, PerpActivity> | null> }>();

  /** Each market's fills and turnover from Choice, or nothing: never an error, never long. */
  async function activityOf(network: NetworkId): Promise<Map<string, PerpActivity> | null> {
    if (!(await d.prices())) return null;
    const s = activity.get(network);
    if (!s || now() - s.at >= (s.ok ? ACTIVITY_TTL_MS : STATS_RETRY_MS)) {
      const entry = { at: now(), ok: true, answer: Promise.resolve<Map<string, PerpActivity> | null>(null) };
      entry.answer = fetchPerpActivity(d.fetch, NETWORKS[network].choice.api).catch(() => {
        entry.ok = false;
        return null;
      });
      activity.set(network, entry);
    }
    let timer: ReturnType<typeof setTimeout>;
    const late = new Promise<null>((r) => (timer = setTimeout(() => r(null), STATS_WAIT_MS)));
    return Promise.race([activity.get(network)!.answer, late]).finally(() => clearTimeout(timer));
  }

  /** Each market's past day, or nothing: never an error, never long. */
  async function days(network: NetworkId): Promise<Map<string, PerpDay> | null> {
    if (!(await d.prices())) return null;
    const s = stats.get(network);
    if (!s || now() - s.at >= (s.ok ? STATS_TTL_MS : STATS_RETRY_MS)) {
      const entry = { at: now(), ok: true, answer: Promise.resolve<Map<string, PerpDay> | null>(null) };
      entry.answer = fetchPerpStats(d.fetch, PERP_STATS[network]).catch(() => {
        entry.ok = false;
        return null;
      });
      stats.set(network, entry);
    }
    let timer: ReturnType<typeof setTimeout>;
    const late = new Promise<null>((r) => (timer = setTimeout(() => r(null), STATS_WAIT_MS)));
    return Promise.race([stats.get(network)!.answer, late]).finally(() => clearTimeout(timer));
  }

  function read(network: NetworkId): Promise<PerpMarket[]> {
    let r = reading.get(network);
    if (!r) {
      r = (async () => {
        const lcd = await d.sender.lcd(network);
        const [list, day, act] = await Promise.all([perpMarkets(lcd, now() / 1000), days(network), activityOf(network)]);
        const withDay = list.map((m) => ({ ...m, ...(day?.has(m.id) ? { day: day.get(m.id)! } : {}), ...(act?.has(m.id) ? { activity: act.get(m.id)! } : {}) }));
        const k = { at: now(), markets: withDay };
        kept.set(network, k);
        // Kept for the browser session too: the worker sleeps between popups.
        await d.session?.set({ [sessionKey(network)]: k }).catch(() => undefined);
        return withDay;
      })().finally(() => reading.delete(network));
      reading.set(network, r);
    }
    return r;
  }

  /** The list the worker or the session keeps, if any. */
  async function keptList(network: NetworkId): Promise<{ at: number; markets: PerpMarket[] } | undefined> {
    const k = kept.get(network);
    if (k || !d.session) return k;
    const s = (await d.session.get([sessionKey(network)]).catch(() => ({}) as Record<string, unknown>))[sessionKey(network)];
    if (typeof s !== "object" || s === null || typeof (s as { at?: unknown }).at !== "number" || !Array.isArray((s as { markets?: unknown }).markets)) return undefined;
    const found = s as { at: number; markets: PerpMarket[] };
    kept.set(network, found);
    return found;
  }

  async function markets(network: NetworkId): Promise<Result<PerpMarket[]>> {
    const k = await keptList(network);
    const age = k ? now() - k.at : Infinity;
    if (k && age >= 0 && age < MARKETS_TTL_MS) return { ok: true, result: k.markets };
    if (k && age >= 0 && age < MARKETS_STALE_MS) {
      void read(network).catch(() => undefined);
      return { ok: true, result: k.markets };
    }
    try {
      return { ok: true, result: await read(network) };
    } catch (e) {
      return d.sender.chainFailure(e);
    }
  }

  async function book(network: NetworkId, market: unknown): Promise<Result<PerpBook>> {
    if (typeof market !== "string" || !/^0x[0-9a-f]{64}$/.test(market)) return fail("bad_request", "Which market?");
    try {
      return { ok: true, result: await perpBook(await d.sender.lcd(network), market) };
    } catch (e) {
      return d.sender.chainFailure(e);
    }
  }

  /** The market as the chain gives it now (not the list kept for the screens). */
  async function fresh(network: NetworkId, market: unknown): Promise<Result<PerpMarket>> {
    if (typeof market !== "string" || !/^0x[0-9a-f]{64}$/.test(market)) return fail("bad_request", "Which market?");
    const m = (await perpMarkets(await d.sender.lcd(network), now() / 1000)).find((x) => x.id === market);
    return m ? { ok: true, result: m } : fail("no_market", "That market isn't trading now.");
  }

  /** The order through the vault: built, simulated, graded with the market's mark price and
   *  its margin and fee weighed against the balance. The review names the market as read
   *  here, the read the order was graded against, not the screen's list. */
  async function prepare(network: NetworkId, account: AccountInfo, m: PerpMarket, plan: OrderPlan, nonce: number, free?: bigint, close?: { entryPrice: number; expectedPrice: number }): Promise<Result<SendReview>> {
    const sub = subaccountId(account.addresses[NETWORKS[network].evm] ?? "", nonce);
    const order = { type: "derivative_market_order", market_id: m.id, subaccount_id: sub, side: plan.side, price: plan.price, quantity: plan.quantity, margin: plan.margin };
    const quote = perpQuote(m.ticker);
    const context = {
      perp_markets: {
        [m.id]: { ticker: m.ticker, mark: String(m.markPrice), quote, maintenance_margin_ratio: String(m.maintenanceMarginRatio), quote_denom: m.quoteDenom, quote_decimals: m.quoteDecimals, taker_fee: String(Math.max(0, m.takerFee)) },
      },
    };
    const r =
      plan.spend > 0n
        ? await d.sender.prepareCosmos(network, account, {
            denom: m.quoteDenom,
            amount: plan.spend.toString(),
            // From a trading account but the default, margin and fee come from what it has
            // free there, not from the balance (which pays only the network fee).
            ...(nonce > 0 && free !== undefined ? { source: { available: free, short: `trading account ${nonce} has free` } } : {}),
            messages: () => [order],
            context,
            expiresMs: ORDER_TTL_MS,
          })
        : await d.sender.prepareCosmos(network, account, { denom: NETWORKS[network].feeDenom, amount: "0", noAmount: true, messages: () => [order], context, expiresMs: ORDER_TTL_MS });
    return r.ok ? { ok: true, result: { ...r.result, perp: { id: m.id, ticker: m.ticker, base: m.base, quote, quoteDecimals: m.quoteDecimals, takerFee: Math.max(0, m.takerFee), ...(close ? { close } : {}) } } } : r;
  }

  function checks(account: AccountInfo, slippage: unknown): Result<number> {
    // Ledger's Cosmos app signs amino JSON, which the vault doesn't write for orders yet.
    if (isLedger(account)) return fail("ledger", "Trading from a Ledger account isn't supported yet.");
    const s = slippage === undefined ? SLIPPAGE : slippage;
    if (typeof s !== "number" || !(s > 0 && s <= SLIPPAGE_MAX)) return fail("bad_request", "Slippage goes up to 5%.");
    return { ok: true, result: s };
  }

  /** A long or short of `quantity` at `leverage`, from trading account `nonce` (the default
   *  when absent). */
  async function prepareOrder(network: NetworkId, account: AccountInfo, r: { market?: unknown; long?: unknown; quantity?: unknown; leverage?: unknown; slippage?: unknown; nonce?: unknown }): Promise<Result<SendReview>> {
    const s = checks(account, r.slippage);
    if (!s.ok) return s;
    if (typeof r.long !== "boolean" || typeof r.quantity !== "string" || typeof r.leverage !== "number") return fail("bad_request", "Which order?");
    const nonce = r.nonce ?? 0;
    if (!isTradingNonce(nonce)) return fail("bad_request", "Which trading account?");
    try {
      const m = await fresh(network, r.market);
      if (!m.ok) return m;
      // An order against a position held here closes that first (the chain nets them), so its
      // margin and leverage wouldn't be what the review says. Closing is its own action.
      const owner = account.addresses[NETWORKS[network].evm] ?? "";
      const lcd = await d.sender.lcd(network);
      const held = (await subaccountPositions(lcd, subaccountId(owner, nonce))).find((p) => p.marketId === m.result.id);
      if (held && held.long !== r.long) return fail("opposite", `You hold a ${held.long ? "long" : "short"} here. Close it first.`);
      const plan = planOpen(m.result, { long: r.long, quantity: r.quantity, leverage: r.leverage, slippage: s.result });
      if ("problem" in plan) return fail("invalid_amount", plan.problem);
      const free = nonce > 0 ? await freeIn(lcd, owner, nonce, m.result.quoteDenom) : undefined;
      return await prepare(network, account, m.result, plan, nonce, free);
    } catch (e) {
      return d.sender.chainFailure(e);
    }
  }

  /** All of the position in `market` held in trading account `nonce`, closed at the market. */
  async function prepareClose(network: NetworkId, account: AccountInfo, r: { market?: unknown; nonce?: unknown; slippage?: unknown }): Promise<Result<SendReview>> {
    const s = checks(account, r.slippage);
    if (!s.ok) return s;
    const nonce = r.nonce;
    if (typeof nonce !== "number" || !Number.isInteger(nonce) || nonce < 0 || nonce > 255) return fail("bad_request", "Which trading account?");
    try {
      const m = await fresh(network, r.market);
      if (!m.ok) return m;
      const owner = account.addresses[NETWORKS[network].evm] ?? "";
      const lcd = await d.sender.lcd(network);
      // The book beside the position, for the review's expected profit or loss.
      const [held, book] = await Promise.all([subaccountPositions(lcd, subaccountId(owner, nonce)), perpBook(lcd, m.result.id).catch(() => null)]);
      const position = held.find((p) => p.marketId === m.result.id);
      if (!position) return fail("nothing", "There's no position here to close.");
      const plan = planClose(m.result, position, s.result);
      if ("problem" in plan) return fail("invalid_amount", plan.problem);
      const close = { entryPrice: Number(position.entryPrice), expectedPrice: closePrice(m.result, book, position.long, Number(position.quantity)) };
      return await prepare(network, account, m.result, plan, nonce, undefined, close);
    } catch (e) {
      return d.sender.chainFailure(e);
    }
  }

  return { markets, book, prepareOrder, prepareClose };
}
