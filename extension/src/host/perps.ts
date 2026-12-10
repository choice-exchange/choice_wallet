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

import { cancelRefund, closePrice, riskModes, entryGuardProblem, fundingOwed, limit, marginRemovable, marketsWithOrders, NETWORKS, splitQuantity, fetchPerpActivity, fetchPerpStats, feeDiscount, formatUnits, maxLeverageOf, mostRemovable, openPerpOrders, openPerpTriggers, parseUnits, PERP_STATS, perpBook, perpMarkets, perpQuote, plainPrice, planClose, planLimit, planOpen, planStopLimit, planTrigger, READS_AT_ONCE, triggerKind, SUBACCOUNTS, subaccountId, subaccountPositions, subaccounts, toE18, type FeeDiscount, type OpenOrder, type Fetch, type NetworkId, type OrderPlan, type OrderProblem, type PerpActivity, type PerpBook, type PerpDay, type PerpMarket } from "@choice-wallet/chain";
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
/** How far past the book an order's worst price may go: 1% unless the user picks, 10% at most
 *  (room for a thin book; past 5% the picker says a limit order is the better tool). */
const SLIPPAGE = 0.01;
const SLIPPAGE_MAX = 0.1;
/** An order's review is signable this long: it was planned and graded against the mark price
 *  of that moment, and the chain checks its margin against the mark when it lands. */
const ORDER_TTL_MS = 30_000;
/** The most take-profit levels a position gets at once. */
const MAX_TAKES = 3;
/** Which trading accounts are in use and where each has orders (the chain's order counts, a
 *  large answer) are read again after this long; the orders in those markets, at every ask. */
const ORDER_COUNTS_TTL_MS = 60_000;

/** One order a review cancels: what it is, in words, and what it gives back (an amount with its
 *  token) when it held any. */
type CancelNote = { hash: string; what: string; back?: string };

/** `o` in words for its cancel card. `entry`: the position's entry price, if there's one here. */
function cancelNote(m: PerpMarket, o: OpenOrder, entry?: number): CancelNote {
  const size = `${o.exact?.quantity ?? String(o.quantity)} ${m.base}`;
  const price = o.exact?.price ?? plainPrice(o.price);
  let what: string;
  if (o.trigger === undefined) what = `${o.reduce ? "Reduce-only" : "Limit"} ${o.long ? "buy" : "sell"} of ${size} at ${price}`;
  else {
    const kind = triggerKind({ long: o.long, trigger: o.trigger }, m.markPrice, entry);
    // A buy that stops a loss, or a sell that takes profit, waits for the mark to rise.
    const when = `when the mark ${o.long === (kind === "stop") ? "rises" : "falls"} to ${plainPrice(o.trigger)}`;
    what = o.reduce ? `${kind === "take" ? "Take profit" : "Stop loss"}: ${o.long ? "buys" : "sells"} ${size} ${when}` : `Stop-limit ${o.long ? "buy" : "sell"} of ${size} at ${price}, ${when}`;
  }
  const refund = cancelRefund(m, o);
  return { hash: o.hash, what, ...(refund > 0n ? { back: `${formatUnits(refund, m.quoteDecimals)} ${perpQuote(m.ticker)}` } : {}) };
}

export function createPerps(d: { sender: Sender; fetch: Fetch; prices(): Promise<boolean>; now?: () => number; session?: Store }) {
  const now = d.now ?? Date.now;
  const kept = new Map<NetworkId, { at: number; markets: PerpMarket[] }>();
  // One read at a time per network: the Perps and Positions screens ask together.
  const reading = new Map<NetworkId, Promise<PerpMarket[]>>();
  const sessionKey = (network: NetworkId) => `perp_markets_${network}`;
  const stats = new Map<NetworkId, { at: number; ok: boolean; answer: Promise<Map<string, PerpDay> | null> }>();
  const activity = new Map<NetworkId, { at: number; ok: boolean; answer: Promise<Map<string, PerpActivity> | null> }>();
  // By network and owner: where each trading account in use has orders, as last read; and the
  // markets an order was just prepared on ("nonce:market", when), read too until the counts
  // are read again after it would have landed.
  const ordersKept = new Map<string, { at: number; where: { nonce: number; markets: string[] }[] }>();
  const touched = new Map<string, Map<string, number>>();
  const ownerKey = (network: NetworkId, account: AccountInfo) => `${network}:${(account.addresses[NETWORKS[network].evm] ?? "").toLowerCase()}`;
  function touch(network: NetworkId, account: AccountInfo, nonce: number, market: string) {
    const key = ownerKey(network, account);
    const t = touched.get(key) ?? new Map<string, number>();
    t.set(`${nonce}:${market.toLowerCase()}`, now());
    touched.set(key, t);
  }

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

  /** The account's fee tier and discount, and where it applies. */
  async function fees(network: NetworkId, account: AccountInfo): Promise<Result<FeeDiscount>> {
    const address = account.addresses[NETWORKS[network].cosmos];
    if (!address) return fail("nothing", "This account has no Injective address.");
    try {
      return { ok: true, result: await feeDiscount(await d.sender.lcd(network), address) };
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
  async function prepare(
    network: NetworkId,
    account: AccountInfo,
    m: PerpMarket,
    plan: OrderPlan,
    nonce: number,
    free?: bigint,
    close?: { entryPrice: number; expectedPrice: number },
    /** A limit order (resting at its price), post-only or not; a market order when absent. */
    resting?: { postOnly: boolean; trigger?: { kind: "take" | "stop"; price: string } },
    /** In the same transaction: `before` it (the order an edit replaces, named in `cancels`),
     *  and after it (its take profit and stop loss), with the position they're on. */
    extra?: { before?: Record<string, unknown>[]; messages?: Record<string, unknown>[]; position?: { entryPrice: number; quantity: number; long: boolean }; cancels?: CancelNote[] },
  ): Promise<Result<SendReview>> {
    const sub = subaccountId(account.addresses[NETWORKS[network].evm] ?? "", nonce);
    const order = resting?.trigger
      ? { type: "derivative_trigger_order", market_id: m.id, subaccount_id: sub, side: plan.side, kind: resting.trigger.kind, price: plan.price, quantity: plan.quantity, margin: plan.margin, trigger_price: resting.trigger.price, limit: true }
      : resting
      ? { type: "derivative_limit_order", market_id: m.id, subaccount_id: sub, side: plan.side, price: plan.price, quantity: plan.quantity, margin: plan.margin, post_only: resting.postOnly }
      : { type: "derivative_market_order", market_id: m.id, subaccount_id: sub, side: plan.side, price: plan.price, quantity: plan.quantity, margin: plan.margin };
    const facts = marketFacts(m);
    const { perp } = facts;
    // A trading account in cross margin backs the order with everything it holds in the quote
    // currency, not the margin shown (run-8 NV5).
    const modes = nonce > 0 ? await riskModes(await d.sender.lcd(network), [sub]) : { cross: [], unread: [] };
    const context = { ...facts.context, ...(modes.cross.length ? { cross_margin_subaccounts: modes.cross } : {}), ...(modes.unread.length ? { risk_modes_unread: modes.unread } : {}) };
    const r =
      plan.spend > 0n
        ? await d.sender.prepareCosmos(network, account, {
            denom: m.quoteDenom,
            amount: plan.spend.toString(),
            // From a trading account but the default, margin and fee come from what it has
            // free there, not from the balance (which pays only the network fee).
            ...(nonce > 0 && free !== undefined ? { source: { available: free, short: `trading account ${nonce} has free` } } : {}),
            messages: () => [...(extra?.before ?? []), order, ...(extra?.messages ?? [])],
            context,
            expiresMs: ORDER_TTL_MS,
          })
        : await d.sender.prepareCosmos(network, account, { denom: NETWORKS[network].feeDenom, amount: "0", noAmount: true, messages: () => [...(extra?.before ?? []), order, ...(extra?.messages ?? [])], context, expiresMs: ORDER_TTL_MS });
    // What waits on the book is listed across markets from now, not only after the counts.
    if (r.ok && (resting || extra?.messages?.length)) touch(network, account, nonce, m.id);
    return r.ok ? { ok: true, result: { ...r.result, perp: { ...perp, ...(close ? { close } : {}), ...(extra?.position ? { position: extra.position } : {}), ...(extra?.cancels?.length ? { cancels: extra.cancels } : {}) } } } : r;
  }

  function checks(account: AccountInfo, slippage: unknown): Result<number> {
    // Ledger's Cosmos app signs amino JSON, which the vault doesn't write for orders yet.
    if (isLedger(account)) return fail("ledger", "Trading from a Ledger account isn't supported yet.");
    const s = slippage === undefined ? SLIPPAGE : slippage;
    if (typeof s !== "number" || !(s > 0 && s <= SLIPPAGE_MAX)) return fail("bad_request", "Slippage goes up to 10%.");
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

  /** The position in `market` held in trading account `nonce`, closed at the market: all of
   *  it, or (`quantity`, a reduce-only order) that much of it. */
  async function prepareClose(network: NetworkId, account: AccountInfo, r: { market?: unknown; nonce?: unknown; slippage?: unknown; quantity?: unknown }): Promise<Result<SendReview>> {
    const s = checks(account, r.slippage);
    if (!s.ok) return s;
    if (r.quantity !== undefined && (typeof r.quantity !== "string" || !/^\s*\d{1,30}(\.\d{1,18})?\s*$/.test(r.quantity))) return fail("bad_request", "How much of the position?");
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
      const plan = planClose(m.result, position, s.result, r.quantity as string | undefined);
      if ("problem" in plan) return fail("invalid_amount", plan.problem);
      const close = { entryPrice: Number(position.entryPrice), expectedPrice: closePrice(m.result, book, position.long, Number(plan.quantity)) };
      return await prepare(network, account, m.result, plan, nonce, undefined, close);
    } catch (e) {
      return d.sender.chainFailure(e);
    }
  }

  /** A take profit (`take`) and/or stop loss (`stop`), each a trigger price, on the whole
   *  position in trading account `nonce`, firing as market orders no worse than `slippage`
   *  past the trigger. One already waiting of the same kind is replaced in the same
   *  transaction: the chain takes one of each per position. */
  async function prepareTrigger(network: NetworkId, account: AccountInfo, r: { market?: unknown; nonce?: unknown; take?: unknown; takes?: unknown; stop?: unknown; slippage?: unknown }): Promise<Result<SendReview>> {
    const s = checks(account, r.slippage);
    if (!s.ok) return s;
    const price = (v: unknown) => v === undefined || (typeof v === "string" && /^\s*\d{1,30}(\.\d{1,18})?\s*$/.test(v));
    // Several take-profit levels, each closing a share of the position: at most three.
    const levels = r.takes;
    const isLevels = (v: unknown): v is { price: string; percent: number }[] =>
      Array.isArray(v) && v.length >= 1 && v.length <= MAX_TAKES && v.every((l) => typeof l === "object" && l !== null && price((l as { price?: unknown }).price) && typeof (l as { price?: unknown }).price === "string" && typeof (l as { percent?: unknown }).percent === "number");
    if (levels !== undefined && (!isLevels(levels) || r.take !== undefined)) return fail("bad_request", "Which take-profit levels?");
    if (!price(r.take) || !price(r.stop) || (r.take === undefined && levels === undefined && r.stop === undefined)) return fail("bad_request", "Which prices?");
    const nonce = r.nonce;
    if (!isTradingNonce(nonce ?? -1)) return fail("bad_request", "Which trading account?");
    try {
      const m = await fresh(network, r.market);
      if (!m.ok) return m;
      const sub = subaccountId(account.addresses[NETWORKS[network].evm] ?? "", nonce as number);
      const lcd = await d.sender.lcd(network);
      const [held, waiting] = await Promise.all([subaccountPositions(lcd, sub), openPerpTriggers(lcd, m.result.id, sub)]);
      const position = held.find((p) => p.marketId === m.result.id);
      if (!position) return fail("nothing", "There's no position here to protect.");
      // Each order to place: one take profit closing all of it (a market order when it fires),
      // or several levels, each a share. The chain keeps one waiting market order per
      // direction, so the levels rest at their own prices once they fire.
      const asked: { take: boolean; trigger: string; quantity?: string; limit?: boolean }[] = [];
      const many = isLevels(levels) && !(levels.length === 1 && levels[0]!.percent === 100);
      if (isLevels(levels) && many) {
        const parts = splitQuantity(m.result, position.quantity, levels.map((l) => l.percent));
        if ("problem" in parts) return fail("invalid_amount", parts.problem);
        levels.forEach((l, i) => asked.push({ take: true, trigger: l.price, quantity: parts[i]!, limit: true }));
      } else if (isLevels(levels) || r.take !== undefined) asked.push({ take: true, trigger: isLevels(levels) ? levels[0]!.price : (r.take as string) });
      if (r.stop !== undefined) asked.push({ take: false, trigger: r.stop as string });
      const messages: Record<string, unknown>[] = [];
      const entry = Number(position.entryPrice);
      for (const kind of ["take", "stop"] as const) {
        if (!asked.some((a) => a.take === (kind === "take"))) continue;
        // Those of this kind already waiting go first, so the new ones take their place.
        for (const o of waiting) {
          if (o.trigger !== undefined && o.reduce && triggerKind({ long: o.long, trigger: o.trigger }, m.result.markPrice, entry) === kind) messages.push({ type: "cancel_derivative_order", market_id: m.result.id, subaccount_id: sub, order_hash: o.hash });
        }
      }
      for (const a of asked) {
        const plan = planTrigger(m.result, position, { take: a.take, trigger: a.trigger, slippage: s.result, ...(a.quantity ? { quantity: a.quantity } : {}), ...(a.limit ? { limit: true } : {}) });
        if ("problem" in plan) return fail("invalid_amount", plan.problem);
        messages.push({ type: "derivative_trigger_order", market_id: m.result.id, subaccount_id: sub, side: plan.side, kind: a.take ? "take" : "stop", price: plan.price, quantity: plan.quantity, margin: "0", trigger_price: plan.trigger, ...(a.limit ? { limit: true } : {}) });
      }
      const { context, perp } = marketFacts(m.result);
      const r2 = await d.sender.prepareCosmos(network, account, { denom: NETWORKS[network].feeDenom, amount: "0", noAmount: true, messages: () => messages, context, expiresMs: ORDER_TTL_MS });
      if (r2.ok) touch(network, account, nonce as number, m.result.id);
      return r2.ok ? { ok: true, result: { ...r2.result, perp: { ...perp, position: { entryPrice: entry, quantity: Number(position.quantity), long: position.long } } } } : r2;
    } catch (e) {
      return d.sender.chainFailure(e);
    }
  }

  /** A limit order at `price`, from trading account `nonce`: a new position (or more of one)
   *  at `leverage`, or with `reduce` a reduce-only order shrinking the position on the other
   *  side by `quantity`. */
  async function prepareLimit(
    network: NetworkId,
    account: AccountInfo,
    r: { market?: unknown; long?: unknown; quantity?: unknown; price?: unknown; leverage?: unknown; postOnly?: unknown; reduce?: unknown; nonce?: unknown; take?: unknown; stop?: unknown; slippage?: unknown; trigger?: unknown },
  ): Promise<Result<SendReview>> {
    const s = checks(account, r.slippage);
    if (!s.ok) return s;
    const decimal = (v: unknown) => typeof v === "string" && /^\s*\d{1,30}(\.\d{1,18})?\s*$/.test(v);
    // A stop-limit waits for the mark to reach `trigger`, then rests at its price. It opens a
    // position, so it's neither post-only nor reduce-only, and carries no take profit or stop
    // loss (the chain wants a position or an order on the book for those).
    if (r.trigger !== undefined && (!decimal(r.trigger) || r.postOnly === true || r.reduce === true || r.take !== undefined || r.stop !== undefined)) return fail("bad_request", "Which stop order?");
    // A take profit and stop loss go with an order that opens, not one that only reduces.
    if ((r.take !== undefined && !decimal(r.take)) || (r.stop !== undefined && !decimal(r.stop)) || (r.reduce === true && (r.take !== undefined || r.stop !== undefined))) return fail("bad_request", "Which take profit or stop loss?");
    if (typeof r.long !== "boolean" || !decimal(r.quantity) || !decimal(r.price) || (r.postOnly !== undefined && typeof r.postOnly !== "boolean") || (r.reduce !== undefined && typeof r.reduce !== "boolean")) return fail("bad_request", "Which order?");
    const reduce = r.reduce === true;
    if (!reduce && typeof r.leverage !== "number") return fail("bad_request", "Which order?");
    const nonce = r.nonce ?? 0;
    if (!isTradingNonce(nonce)) return fail("bad_request", "Which trading account?");
    const long = r.long;
    const take = r.take as string | undefined;
    const stop = r.stop as string | undefined;
    const guarded = take !== undefined || stop !== undefined;
    try {
      const m = await fresh(network, r.market);
      if (!m.ok) return m;
      const owner = account.addresses[NETWORKS[network].evm] ?? "";
      const lcd = await d.sender.lcd(network);
      const held = (await subaccountPositions(lcd, subaccountId(owner, nonce))).find((p) => p.marketId === m.result.id);
      const order = { long, quantity: r.quantity as string, price: r.price as string, leverage: reduce ? 1 : (r.leverage as number), postOnly: r.postOnly === true };
      let trigger: { kind: "take" | "stop"; price: string } | null = null;
      let plan: OrderPlan | OrderProblem;
      if (reduce) {
        // Reduce only shrinks the position on the other side: a long by selling.
        if (!held || held.long === long) return fail("nothing", `There's no ${long ? "short" : "long"} here to reduce.`);
        plan = planLimit(m.result, order, held);
      } else {
        // As a market order: against a position here the chain would net them.
        if (held && held.long !== long) return fail("opposite", `You hold a ${held.long ? "long" : "short"} here. Close it first, or reduce it.`);
        // These would be sized to this order, not to the position it adds to, and the chain
        // takes one waiting market order per direction: the position's own go there.
        if (guarded && held) return fail("position", `This trading account already holds a ${held.long ? "long" : "short"} here: set its TP / SL from the position.`);
        if (typeof r.trigger === "string") {
          // Which way the mark must move decides its type, and its margin is worked out where
          // it fires: at its trigger, with room for the mark to pass it.
          const stopLimit = planStopLimit(m.result, { long, quantity: order.quantity, price: order.price, leverage: order.leverage, trigger: r.trigger });
          if ("problem" in stopLimit) return fail("invalid_amount", stopLimit.problem);
          trigger = { kind: stopLimit.kind, price: stopLimit.trigger };
          plan = stopLimit;
        } else plan = planLimit(m.result, order);
      }
      if ("problem" in plan) return fail("invalid_amount", plan.problem);
      // Its take profit and stop loss, on the position it opens at its price, in the same
      // transaction (the order is on the book before they're read: what lets an order that
      // only reduces wait with no position yet). The chain fires them on the mark alone, so
      // they go on the far sides of the order's price as well as the mark's, and one reached
      // before the order fills finds nothing to close and is dropped. Cancelling the order
      // here cancels them with it (`prepareCancel`); the chain alone would leave them waiting.
      let extra: Parameters<typeof prepare>[8];
      if (guarded) {
        const wrong = entryGuardProblem({ long, entry: plan.price, take, stop });
        if (wrong) return fail("invalid_amount", wrong);
        const opened = { long, quantity: plan.quantity, entryPrice: plan.price, margin: plan.margin, cumulativeFundingEntry: m.result.cumulativeFunding ?? "0" };
        const sub = subaccountId(owner, nonce);
        const messages: Record<string, unknown>[] = [];
        for (const [isTake, at] of [[true, take], [false, stop]] as const) {
          if (at === undefined) continue;
          const t = planTrigger(m.result, opened, { take: isTake, trigger: at, slippage: s.result });
          if ("problem" in t) return fail("invalid_amount", t.problem);
          messages.push({ type: "derivative_trigger_order", market_id: m.result.id, subaccount_id: sub, side: t.side, kind: isTake ? "take" : "stop", price: t.price, quantity: t.quantity, margin: "0", trigger_price: t.trigger });
        }
        extra = { messages, position: { entryPrice: Number(plan.price), quantity: Number(plan.quantity), long } };
      }
      const free = nonce > 0 && !reduce ? await freeIn(lcd, owner, nonce, m.result.quoteDenom) : undefined;
      return await prepare(network, account, m.result, plan, nonce, free, undefined, { postOnly: order.postOnly, ...(trigger ? { trigger } : {}) }, extra);
    } catch (e) {
      return d.sender.chainFailure(e);
    }
  }

  /** The account's orders resting on `market`'s book, in each of its trading accounts that
   *  has any. */
  async function orders(network: NetworkId, account: AccountInfo, market: unknown): Promise<Result<{ nonce: number; orders: OpenOrder[] }[]>> {
    if (typeof market !== "string" || !/^0x[0-9a-f]{64}$/.test(market)) return fail("bad_request", "Which market?");
    try {
      const owner = account.addresses[NETWORKS[network].evm] ?? "";
      const lcd = await d.sender.lcd(network);
      const at = limit(READS_AT_ONCE);
      const each = await Promise.all(Array.from({ length: SUBACCOUNTS }, (_, nonce) => at(async () => {
            const sub = subaccountId(owner, nonce);
            const [resting, waiting] = await Promise.all([openPerpOrders(lcd, market, sub), openPerpTriggers(lcd, market, sub)]);
            return { nonce, orders: [...resting, ...waiting] };
          })));
      return { ok: true, result: each.filter((e) => e.orders.length > 0) };
    } catch (e) {
      return d.sender.chainFailure(e);
    }
  }

  /** Every order the account has on a perp market, resting or waiting, in the trading accounts
   *  it uses: the default, and any other holding something (an order's margin is held from a
   *  deposit there). Each one's order counts say which markets to read; they and the accounts
   *  in use are read again every `ORDER_COUNTS_TTL_MS`, and a market an order was just
   *  prepared on is read meanwhile. Perp markets are told from the kept list. */
  async function allOrders(network: NetworkId, account: AccountInfo): Promise<Result<{ nonce: number; market: string; orders: OpenOrder[] }[]>> {
    try {
      const owner = account.addresses[NETWORKS[network].evm] ?? "";
      const listed = await markets(network);
      if (!listed.ok) return listed;
      const perp = new Set(listed.result.map((m) => m.id));
      const lcd = await d.sender.lcd(network);
      const at = limit(READS_AT_ONCE);
      const key = ownerKey(network, account);
      let k = ordersKept.get(key);
      if (!k || now() - k.at >= ORDER_COUNTS_TTL_MS || now() < k.at) {
        const inUse = [0, ...(await subaccounts(lcd, owner, SUBACCOUNTS, at)).map((x) => x.nonce).filter((n) => n > 0)];
        const where = await Promise.all(inUse.map((nonce) => at(async () => ({ nonce, markets: await marketsWithOrders(lcd, subaccountId(owner, nonce)) }))));
        k = { at: now(), where };
        ordersKept.set(key, k);
      }
      const pairs = new Map<string, { nonce: number; market: string }>();
      for (const { nonce, markets: ids } of k.where) for (const id of ids) if (perp.has(id)) pairs.set(`${nonce}:${id}`, { nonce, market: id });
      const recent = touched.get(key);
      for (const [pair, t] of recent ?? []) {
        // Counts read well after the order would have landed list it, or it's gone.
        if (k.at - t > ORDER_TTL_MS + 15_000) {
          recent!.delete(pair);
          continue;
        }
        const [nonce, market] = pair.split(":") as [string, string];
        if (perp.has(market)) pairs.set(pair, { nonce: Number(nonce), market });
      }
      const each = await Promise.all(
        [...pairs.values()].map(({ nonce, market }) =>
          at(async () => {
            const sub = subaccountId(owner, nonce);
            const [resting, waiting] = await Promise.all([openPerpOrders(lcd, market, sub), openPerpTriggers(lcd, market, sub)]);
            return { nonce, market, orders: [...resting, ...waiting] };
          }),
        ),
      );
      return { ok: true, result: each.filter((e) => e.orders.length > 0) };
    } catch (e) {
      return d.sender.chainFailure(e);
    }
  }

  /** What a perp review names of its market, and what the vault grades it with. */
  function marketFacts(m: PerpMarket) {
    const quote = perpQuote(m.ticker);
    return {
      context: { perp_markets: { [m.id]: { ticker: m.ticker, mark: String(m.markPrice), quote, maintenance_margin_ratio: String(m.maintenanceMarginRatio), quote_denom: m.quoteDenom, quote_decimals: m.quoteDecimals, taker_fee: String(Math.max(0, m.takerFee)) } } },
      perp: { id: m.id, ticker: m.ticker, base: m.base, quote, quoteDecimals: m.quoteDecimals, takerFee: Math.max(0, m.takerFee), makerFee: m.makerFee, mark: m.markPrice },
    };
  }

  /** `amount` of margin into the position in trading account `nonce` (`add`: from that
   *  account, the default's from the balance) or out of it, back to the same account. Out:
   *  no more than the chain lets go (`mostRemovable`), and only where the chain lets any go. */
  async function prepareMargin(network: NetworkId, account: AccountInfo, r: { market?: unknown; nonce?: unknown; amount?: unknown; add?: unknown }): Promise<Result<SendReview>> {
    const s = checks(account, undefined);
    if (!s.ok) return s;
    if (typeof r.add !== "boolean" || typeof r.amount !== "string" || !/^\s*\d{1,30}(\.\d{1,18})?\s*$/.test(r.amount)) return fail("bad_request", "How much margin?");
    if (!isTradingNonce(r.nonce ?? -1)) return fail("bad_request", "Which trading account?");
    const nonce = r.nonce as number;
    try {
      const m = await fresh(network, r.market);
      if (!m.ok) return m;
      // The chain lets margin out only on markets whose price feed it trusts for that.
      if (!r.add && !marginRemovable(m.result)) return fail("unsupported", "This market's price feed doesn't let margin come out.");
      let units: bigint;
      try {
        units = parseUnits(r.amount.trim(), m.result.quoteDecimals);
      } catch {
        return fail("invalid_amount", `Amounts go to ${m.result.quoteDecimals} decimal places.`);
      }
      if (units <= 0n) return fail("invalid_amount", "Enter an amount.");
      const owner = account.addresses[NETWORKS[network].evm] ?? "";
      const sub = subaccountId(owner, nonce);
      const lcd = await d.sender.lcd(network);
      const position = (await subaccountPositions(lcd, sub)).find((p) => p.marketId === m.result.id);
      if (!position) return fail("nothing", "There's no position here.");
      const quote = perpQuote(m.result.ticker);
      if (!r.add) {
        const most = mostRemovable(m.result, position);
        if (units > most) return fail("invalid_amount", most === 0n ? "No margin can come out of this position now: it needs what it has." : `At most ${formatUnits(most.toString(), m.result.quoteDecimals)} ${quote} can come out now.`);
      }
      const amount = formatUnits(units.toString(), m.result.quoteDecimals);
      const message = { type: "position_margin", add: r.add, market_id: m.result.id, source_subaccount_id: sub, destination_subaccount_id: sub, amount };
      const { context, perp } = marketFacts(m.result);
      const free = r.add && nonce > 0 ? await freeIn(lcd, owner, nonce, m.result.quoteDenom) : undefined;
      const r2 = r.add
        ? await d.sender.prepareCosmos(network, account, {
            denom: m.result.quoteDenom,
            amount: units.toString(),
            ...(free !== undefined ? { source: { available: free, short: `trading account ${nonce} has free` } } : {}),
            messages: () => [message],
            context,
            expiresMs: ORDER_TTL_MS,
          })
        : await d.sender.prepareCosmos(network, account, { denom: NETWORKS[network].feeDenom, amount: "0", noAmount: true, messages: () => [message], context, expiresMs: ORDER_TTL_MS });
      const entry = { entryPrice: Number(position.entryPrice), quantity: Number(position.quantity), long: position.long };
      // The funding it owes comes out of its margin first, for the liquidation price.
      const margin = { before: Number(position.margin), maintenance: m.result.maintenanceMarginRatio, owed: fundingOwed(m.result, position) ?? 0 };
      return r2.ok ? { ok: true, result: { ...r2.result, perp: { ...perp, position: entry, margin } } } : r2;
    } catch (e) {
      return d.sender.chainFailure(e);
    }
  }

  /** A waiting or resting order of trading account `nonce`, replaced in one transaction: a
   *  take profit or stop loss at a new `trigger`; a limit order at a new `price` and
   *  `quantity`, at the leverage it had (or still only reducing), post-only or not. The order
   *  must be listed there now. */
  async function prepareEdit(
    network: NetworkId,
    account: AccountInfo,
    r: { market?: unknown; nonce?: unknown; hash?: unknown; price?: unknown; quantity?: unknown; trigger?: unknown; postOnly?: unknown; slippage?: unknown },
  ): Promise<Result<SendReview>> {
    const s = checks(account, r.slippage);
    if (!s.ok) return s;
    const decimal = (v: unknown) => typeof v === "string" && /^\s*\d{1,30}(\.\d{1,18})?\s*$/.test(v);
    if (!isTradingNonce(r.nonce ?? -1) || typeof r.hash !== "string" || !/^0x[0-9a-fA-F]{64}$/.test(r.hash)) return fail("bad_request", "Which order?");
    if ((r.trigger !== undefined && !decimal(r.trigger)) || (r.price !== undefined && !decimal(r.price)) || (r.quantity !== undefined && !decimal(r.quantity)) || (r.postOnly !== undefined && typeof r.postOnly !== "boolean")) return fail("bad_request", "Which change?");
    const nonce = r.nonce as number;
    try {
      const m = await fresh(network, r.market);
      if (!m.ok) return m;
      const owner = account.addresses[NETWORKS[network].evm] ?? "";
      const sub = subaccountId(owner, nonce);
      const lcd = await d.sender.lcd(network);
      const [resting, waiting, held] = await Promise.all([openPerpOrders(lcd, m.result.id, sub), openPerpTriggers(lcd, m.result.id, sub), subaccountPositions(lcd, sub)]);
      const hash = r.hash.toLowerCase();
      const old = [...resting, ...waiting].find((o) => o.hash.toLowerCase() === hash);
      if (!old) return fail("nothing", "That order isn't on the book any more: it filled or was cancelled.");
      const cancel = { type: "cancel_derivative_order", market_id: m.result.id, subaccount_id: sub, order_hash: old.hash };
      const position = held.find((p) => p.marketId === m.result.id);
      const entry = position ? Number(position.entryPrice) : undefined;
      const cancels = [cancelNote(m.result, old, entry)];
      if (old.trigger !== undefined) {
        if (typeof r.trigger !== "string") return fail("bad_request", "Which trigger price?");
        // One that opens a position holds margin worked out at its trigger: placed again, not edited.
        if (!old.reduce) return fail("bad_request", "Cancel this order and place it again.");
        if (!position) return fail("nothing", "There's no position here to protect.");
        const take = triggerKind({ long: old.long, trigger: old.trigger }, m.result.markPrice, entry) === "take";
        // A level of several keeps its size (what's left of the position at most), as the
        // chain wrote it.
        const size = old.exact?.quantity ?? String(old.quantity);
        const part = (toE18(size) ?? 0n) < (toE18(position.quantity) ?? 0n) ? { quantity: size } : {};
        const plan = planTrigger(m.result, position, { take, trigger: r.trigger, slippage: s.result, ...part, ...(old.limit ? { limit: true } : {}) });
        if ("problem" in plan) return fail("invalid_amount", plan.problem);
        const order = { type: "derivative_trigger_order", market_id: m.result.id, subaccount_id: sub, side: plan.side, kind: take ? "take" : "stop", price: plan.price, quantity: plan.quantity, margin: "0", trigger_price: plan.trigger, ...(old.limit ? { limit: true } : {}) };
        const { context, perp } = marketFacts(m.result);
        const r2 = await d.sender.prepareCosmos(network, account, { denom: NETWORKS[network].feeDenom, amount: "0", noAmount: true, messages: () => [cancel, order], context, expiresMs: ORDER_TTL_MS });
        return r2.ok ? { ok: true, result: { ...r2.result, perp: { ...perp, position: { entryPrice: Number(position.entryPrice), quantity: Number(position.quantity), long: position.long }, cancels } } } : r2;
      }
      if (typeof r.price !== "string" || typeof r.quantity !== "string") return fail("bad_request", "Which price and size?");
      const postOnly = r.postOnly === true;
      let plan;
      if (old.reduce) {
        if (!position || position.long === old.long) return fail("nothing", `There's no ${old.long ? "short" : "long"} here to reduce.`);
        plan = planLimit(m.result, { long: old.long, quantity: r.quantity, price: r.price, leverage: 1, postOnly }, position);
      } else {
        // As placing it: against a position on the other side the chain would net them.
        if (position && position.long !== old.long) return fail("opposite", `You hold a ${position.long ? "long" : "short"} here. Close it first, or reduce it.`);
        // The leverage it was placed at, from its own margin.
        const leverage = Math.min(maxLeverageOf(m.result), Math.max(1, Math.round(((old.price * old.quantity) / old.margin) * 10) / 10));
        plan = planLimit(m.result, { long: old.long, quantity: r.quantity, price: r.price, leverage, postOnly });
      }
      if ("problem" in plan) return fail("invalid_amount", plan.problem);
      // What cancelling the old order gives back (the chain's own sum, for what's left of it),
      // in the same transaction and before the new one: to the trading account it's in, or for
      // the default to the balance. The new one needs only the rest from there.
      const back = cancelRefund(m.result, old);
      const adjusted = { ...plan, spend: plan.spend > back ? plan.spend - back : 0n };
      const free = nonce > 0 && !old.reduce ? await freeIn(lcd, owner, nonce, m.result.quoteDenom) : undefined;
      return await prepare(network, account, m.result, adjusted, nonce, free, undefined, { postOnly }, { before: [cancel], cancels });
    } catch (e) {
      return d.sender.chainFailure(e);
    }
  }

  /** Every order resting or waiting on `market`, in every trading account: cancelled in one
   *  transaction. */
  async function prepareCancelAll(network: NetworkId, account: AccountInfo, market: unknown): Promise<Result<SendReview>> {
    const s = checks(account, undefined);
    if (!s.ok) return s;
    try {
      const m = await fresh(network, market);
      if (!m.ok) return m;
      const listed = await orders(network, account, m.result.id);
      if (!listed.ok) return listed;
      const owner = account.addresses[NETWORKS[network].evm] ?? "";
      const messages = listed.result.flatMap((x) => x.orders.map((o) => ({ type: "cancel_derivative_order", market_id: m.result.id, subaccount_id: subaccountId(owner, x.nonce), order_hash: o.hash })));
      if (messages.length === 0) return fail("nothing", "There are no orders here to cancel.");
      if (messages.length > 50) return fail("too_many", "That's more orders than one transaction cancels: cancel some one at a time first.");
      const { context, perp } = marketFacts(m.result);
      const r2 = await d.sender.prepareCosmos(network, account, { denom: NETWORKS[network].feeDenom, amount: "0", noAmount: true, messages: () => messages, context, expiresMs: ORDER_TTL_MS });
      return r2.ok ? { ok: true, result: { ...r2.result, perp: { ...perp, cancels: listed.result.flatMap((x) => x.orders.map((o) => cancelNote(m.result, o))) } } } : r2;
    } catch (e) {
      return d.sender.chainFailure(e);
    }
  }

  /** Cancel the order `hash` resting on `market` in trading account `nonce`. It must be one the
   *  chain lists there now. One that opens a position takes with it the take profits and stop
   *  losses waiting here, when nothing else would keep them: no position here, and no other
   *  order that opens. They only reduce, and the chain doesn't cancel them when the order they
   *  were set with goes (only when a position closes). */
  async function prepareCancel(network: NetworkId, account: AccountInfo, r: { market?: unknown; nonce?: unknown; hash?: unknown }): Promise<Result<SendReview>> {
    const s = checks(account, undefined);
    if (!s.ok) return s;
    if (!isTradingNonce(r.nonce ?? -1) || typeof r.hash !== "string" || !/^0x[0-9a-fA-F]{64}$/.test(r.hash)) return fail("bad_request", "Which order?");
    try {
      const m = await fresh(network, r.market);
      if (!m.ok) return m;
      const nonce = r.nonce as number;
      const sub = subaccountId(account.addresses[NETWORKS[network].evm] ?? "", nonce);
      const lcd = await d.sender.lcd(network);
      const hash = r.hash.toLowerCase();
      const [resting, waiting, held] = await Promise.all([openPerpOrders(lcd, m.result.id, sub), openPerpTriggers(lcd, m.result.id, sub), subaccountPositions(lcd, sub)]);
      const all = [...resting, ...waiting];
      const target = all.find((o) => o.hash.toLowerCase() === hash);
      if (!target) return fail("nothing", "That order isn't on the book any more: it filled or was cancelled.");
      const position = held.find((p) => p.marketId === m.result.id);
      const orphans = !position && !target.reduce && !all.some((o) => o !== target && !o.reduce) ? waiting.filter((o) => o.reduce) : [];
      const going = [target, ...orphans];
      const messages = going.map((o) => ({ type: "cancel_derivative_order", market_id: m.result.id, subaccount_id: sub, order_hash: o.hash }));
      const { context, perp } = marketFacts(m.result);
      const r2 = await d.sender.prepareCosmos(network, account, { denom: NETWORKS[network].feeDenom, amount: "0", noAmount: true, messages: () => messages, context, expiresMs: ORDER_TTL_MS });
      const entry = position ? Number(position.entryPrice) : undefined;
      return r2.ok ? { ok: true, result: { ...r2.result, perp: { ...perp, cancels: going.map((o) => cancelNote(m.result, o, entry)) } } } : r2;
    } catch (e) {
      return d.sender.chainFailure(e);
    }
  }

  return { markets, book, fees, prepareOrder, prepareClose, prepareLimit, prepareTrigger, prepareMargin, prepareEdit, prepareCancelAll, orders, allOrders, prepareCancel };
}
