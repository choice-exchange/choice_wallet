// Sites: what a web page may ask of the wallet, and the approvals it waits for. Chrome-free,
// so it runs under test; the service worker passes in how to open an approval window.
//
// - A site's origin comes from the browser (the content script's sender), never the page.
// - Connecting is a grant per origin, kept in local storage until the user disconnects.
//   A site that isn't connected sees no account; a locked wallet shows none to anyone.
// - Anything that signs or changes the wallet waits for an approval window. The window
//   shows the vault's decode of exactly what will be signed (prepared when the window asks,
//   so the nonce and fee are fresh), and approving names that decode's digest. A request
//   is answered once; closing the window rejects it.
// - Requests live in this worker's memory. If the worker stops, they fail, and the site
//   can ask again.
//
// Each chain's requests are handled in its own file (./evm.ts, ./cosmos.ts, ./solana.ts);
// this one keeps the grants, the requests waiting and the approval window's side.

import { boundErc20, chainByCaip2, ChainError, riskModes, evmAddress, evmDenom, isObject, knownToken, knownTokens, NETWORKS, Unreachable, valueLost, type Coin, type NetworkId } from "@choice-wallet/chain";
import type { AccountInfo, Connection, CosmosDisplay, DappRequest, DappReview, DeviceRequest, Result, Risk } from "@choice-wallet/ui/protocol";

import { permitsOf } from "../permit2";
import { displayDenoms } from "../send";
import { fail, randomId, turns, type Turn } from "../util";
import { createCosmosSite } from "./cosmos";
import { createEvmSite } from "./evm";
import { createMeter, Limited } from "./meter";
import { INTERNAL, INVALID_PARAMS, LIMIT_EXCEEDED, no, PENDING, UNAUTHORIZED, UNSUPPORTED, USER_REJECTED, type DappHost, type DappReply, type Grants, type Named, type Waiting } from "./shared";
import { createSolanaSite } from "./solana";
import { marketFacts, marketsOf } from "./markets";
import { recipientsOf } from "./recipients";

export type { DappHost, DappReply } from "./shared";

/** Requests waiting at once: in all, and per site. */
const MAX_WAITING = 10;
const MAX_PER_SITE = 3;
/** Tokens a site's review describes, at most: any more are shown by denom and base units. */
const MAX_REVIEW_TOKENS = 64;
/** The most positions at Choice's CLMM manager whose owner one review reads (run-9). */
const MAX_POSITION_READS = 8;
/** A position the CLMM manager says doesn't exist (`clmmOwners`). */
const ABSENT = Symbol("absent");
/** A review that weighed an order against the market lapses after this: the market moves,
 *  and the window reads it again (the wallet's own trade screen allows less). */
const ORDER_REVIEW_TTL_MS = 60_000;

export function createDapps(h: DappHost) {
  const waiting = new Map<string, Waiting>();
  /** Times every request was rejected at once (a lock, a reset). */
  let rejections = 0;

  async function grants(): Promise<Grants> {
    const { connections } = (await h.local.get(["connections"])) as { connections?: Grants };
    return connections ?? {};
  }

  /** Every change to the grants runs here, one at a time, on the map as it is in its turn,
   *  so no writer overwrites another's change (a user's disconnect, a site's revoke, a
   *  connect). `change` edits the map and says whether it changed it; only then is it saved. */
  /** Run `work` in the grants' turn: the host's records queue, which an added chain's removal
   *  shares too. A site's chain pick is saved and removed there, so none is saved for a site
   *  without a grant, nor outlives one (run-2 C9). */
  const inGrantTurn: Turn = h.turn ?? turns();
  function changeGrants(change: (all: Grants) => boolean): Promise<boolean> {
    return inGrantTurn(async () => {
      // No wallet (reset while a connect or a request was being approved): no grant is kept
      // or made, so the next wallet starts with no site connected.
      if (!(await h.local.get(["vault"]))["vault"]) return false;
      const all = await grants();
      if (!change(all)) return false;
      await h.local.set({ connections: all });
      return true;
    });
  }

  /** Drop a site's chain picks, in the grants' turn: when its grant goes, and when a new
   *  one starts (so a reconnect starts on Injective's EVM side). Writes nothing when it
   *  has none. */
  function forgetSiteChains(origin: string): Promise<void> {
    return inGrantTurn(async () => {
      const { site_chains } = (await h.local.get(["site_chains"])) as { site_chains?: Record<string, unknown> };
      if (!site_chains || !Object.hasOwn(site_chains, origin)) return;
      const rest = { ...site_chains };
      delete rest[origin];
      await h.local.set({ site_chains: rest });
    });
  }

  /** Whether a phishing blocklist names `origin`. */
  const onBlocklist = async (origin: string) => (await h.blocked?.(origin)) === true;

  /** A site with a grant that no phishing blocklist names. One listed after it connected is
   *  served as one that never did: no account, key, reads or windows but a Blocked connect
   *  (run-7). Its grant stays, for the user to see and remove. */
  async function isConnected(origin: string): Promise<boolean> {
    return (await grants())[origin] !== undefined && !(await onBlocklist(origin));
  }

  /** The origins served as connected, who hear "changed": grants no phishing blocklist names,
   *  as every request path decides (run-9: a site listed after it connected still heard every
   *  lock, unlock, account and network switch). */
  async function connectedOrigins(): Promise<string[]> {
    const origins = Object.keys(await grants());
    const listed = await Promise.all(origins.map((o) => onBlocklist(o)));
    return origins.filter((_, i) => !listed[i]);
  }

  /** Put a request in front of the user. Resolves when they answer or close the window. */
  async function ask(w: Omit<Waiting, "req" | "resolve">, req: Omit<DappRequest, "id">): Promise<DappReply> {
    const site = [...waiting.values()].filter((x) => x.req.origin === req.origin);
    if (waiting.size >= MAX_WAITING || site.length >= MAX_PER_SITE) return no(PENDING, "Too many requests are waiting. Answer them in the wallet first.");
    if (req.kind !== "sign" && site.some((x) => x.req.kind === req.kind)) return no(PENDING, "A request like this is already waiting in the wallet.");
    const id = randomId(16);
    return new Promise<DappReply>((resolve) => {
      const entry: Waiting = { ...w, req: { ...req, id }, resolve };
      // One window per site at a time: the next waits until this one is answered, so a site
      // can't stack windows that take the focus one after another.
      const behind = site.some((x) => x.shown);
      waiting.set(id, entry);
      if (!behind) show(entry);
    });
  }

  /** Windows closed that no request was known by yet: one closed before its ID came back. */
  const closedEarly: number[] = [];

  function show(entry: Waiting) {
    entry.shown = true;
    const failed = () => settle(entry.req.id, no(INTERNAL, "The wallet couldn't open its approval window."));
    // A request whose window can't be told apart is ended, never left holding the site's
    // queue: one with no window ID, or whose window already closed.
    h.openWindow(entry.req.id, entry.req.kind).then((windowId) => {
      if (windowId === undefined) return failed();
      if (closedEarly.includes(windowId)) return settle(entry.req.id, no(USER_REJECTED, "The user closed the request."));
      entry.windowId = windowId;
    }, failed);
  }

  /** A request leaves the queue (answered, rejected, or handed to its signer): the site's
   *  next one, if any, gets its window, unless everything is being rejected at once. */
  function leave(id: string, next = true) {
    const w = waiting.get(id);
    if (!w) return;
    waiting.delete(id);
    if (!next || !w.shown) return;
    const queued = [...waiting.values()].find((x) => x.req.origin === w.req.origin && !x.shown);
    if (queued) show(queued);
  }

  function settle(id: string, reply: DappReply, next = true) {
    const w = waiting.get(id);
    if (!w) return;
    leave(id, next);
    w.resolve(reply);
  }

  async function connect(origin: string, then: () => Promise<DappReply>): Promise<DappReply> {
    // A site on a blocklist isn't connected, nor answered as one: its window says why.
    const blocked = await onBlocklist(origin);
    if (!blocked && (await isConnected(origin)) && (await h.unlocked())) return then();
    return ask(
      {
        check: async () => ((await onBlocklist(origin)) ? fail("blocked", "This site is on a phishing blocklist. The wallet won't connect it.") : { ok: true, result: null }),
        approve: async () => {
          let fresh = false;
          await changeGrants((all) => {
            if (Object.hasOwn(all, origin)) return false;
            all[origin] = { since: Date.now() };
            fresh = true;
            return true;
          });
          if (fresh) await forgetSiteChains(origin);
          h.notify();
          return then();
        },
      },
      { origin, network: await h.network(), kind: "connect", ...(blocked ? { blocked: true as const } : {}) },
    );
  }

  /** A signature request: checked now, built and decoded when the window asks. */
  async function sign(
    origin: string,
    network: NetworkId,
    method: string,
    build: NonNullable<Waiting["build"]>,
    finish: NonNullable<Waiting["finish"]>,
    named?: Named,
  ): Promise<DappReply> {
    // The handler checked the wallet was unlocked, then awaited: a lock since then rejected
    // what was waiting before this joined it. Read the count before the last check, and queue
    // only if no lock came after it (nothing is awaited between that test and the queueing).
    const at = rejections;
    if (!(await isConnected(origin))) return no(UNAUTHORIZED, "Connect to Choice Wallet first.");
    if (named && !named.address) return no(UNAUTHORIZED, "Name the account to sign with.");
    if (!(await h.unlocked()) || rejections !== at) return no(UNAUTHORIZED, "Choice Wallet is locked, or this account can't sign. Unlock it, then ask again.");
    // The network the handler read and built the request for: a second read here could name
    // another one, and review checks only this against the wallet's network.
    return ask({ build, finish, ...(named ? { named } : {}) }, { origin, network, kind: "sign", method });
  }

  const metered = createMeter();
  const core = { h, isConnected, connect, ask, sign, disconnect, inGrantTurn, metered };
  const sites = [createEvmSite(core), createCosmosSite(core), createSolanaSite(core)];

  /** Handle one message from a page, at `origin`. */
  async function handle(origin: string, msg: unknown): Promise<DappReply> {
    if (!isObject(msg) || typeof msg["method"] !== "string") return no(INVALID_PARAMS, "Not a request.");
    const method = msg["method"];
    const params = msg["params"];
    try {
      for (const site of sites) {
        const reply = await site.handle(origin, method, params);
        if (reply) return reply;
      }
      return no(UNSUPPORTED, `${method} isn't supported.`);
    } catch (e) {
      if (e instanceof ChainError) return no(INTERNAL, e.message);
      if (e instanceof Limited) return no(LIMIT_EXCEEDED, e.message);
      if (e instanceof Unreachable) return no(INTERNAL, "Couldn't reach the network.");
      if (e instanceof RangeError) return no(INVALID_PARAMS, e.message);
      throw e;
    }
  }

  // -- The approval window's side --

  function request(id: unknown): Result<DappRequest> {
    const w = typeof id === "string" ? waiting.get(id) : undefined;
    return w ? { ok: true, result: w.req } : fail("not_found", "This request is no longer open.");
  }

  async function review(id: unknown): Promise<Result<DappReview>> {
    const w = typeof id === "string" ? waiting.get(id) : undefined;
    if (!w) return fail("not_found", "This request is no longer open.");
    if (!w.build) return fail("bad_request", "Nothing to review.");
    const u = await h.unlocked();
    if (!u) return fail("locked", "Unlock the wallet first.");
    // No touch: a site opens this window without the user, so it mustn't hold off auto-lock.
    // Only the account the site named answers it.
    if (w.named && w.named.of(u.account) !== w.named.address) return fail("wrong_account", "The account in use isn't the one this site asked to sign with. Switch back, or ask the site again.");
    const network = w.req.network;
    if (network !== (await h.network())) return fail("network", "The wallet changed network. Ask the site again.");
    try {
      const built = await w.build(u.account);
      const all = await grants();
      const known = (all[w.req.origin]?.approvals ?? 0) > 0;
      // Set last, so nothing a request's builder adds can clear it.
      const origin_blocked = await onBlocklist(w.req.origin);
      let context: Record<string, unknown> = {
        ...withExtra(
          built.context
            ? { origin: w.req.origin, origin_known: known, ...(await h.sender.riskFacts(network, null)), ...built.context }
            : await reviewContext(network, u.account, w.req.origin, known),
          built.extra,
        ),
        origin_blocked,
      };
      type Decoded = { digest: string; display: DappReview["display"]; risk: Risk };
      let d = await h.vault<Decoded>("decode", { request: built.request, context });
      if (!d.ok) return d;
      // Typed data the vault reads as an Injective transaction takes effect on Injective,
      // whichever chain asked: it is weighed against Injective's balances and contracts, not
      // the asking chain's (run-5). The signed bytes, and so the digest, are the same.
      if (built.context && isObject((d.result.display as Record<string, unknown>)["injective_tx"])) {
        context = { ...withExtra(await reviewContext(network, u.account, w.req.origin, known), built.extra), origin_blocked };
        d = await h.vault<Decoded>("decode", { request: built.request, context });
        if (!d.ok) return d;
      }
      // What the account holds of each CW20 the request sends, burns or lets someone take, so
      // the rules weigh it as they do bank coins (run-6: a site's review never carried it, so
      // an allowance over the balance read as capped).
      // Those past the cap or unanswered go to the vault as unread, so the site's order of
      // messages can't pick which balances are weighed (run-7).
      let reread = false;
      const spends = cw20sOf(d.result.display);
      if (spends.length > 0) {
        const held = await cw20Held(network, u.account, spends.slice(0, MAX_REVIEW_TOKENS));
        const unread = spends.filter((c) => held[c] === undefined);
        if (Object.keys(held).length > 0 || unread.length > 0) {
          context = withExtra(context, { balances: held, ...(unread.length > 0 ? { balances_unread: unread } : {}) });
          reread = true;
        }
      }
      // A second lock on the network: what was built must be for a chain of the network the
      // window names.
      const on = (d.result.display as { chain?: unknown }).chain;
      if (typeof on === "string" && !chainByCaip2(network, on)) return fail("network", "The wallet changed network. Ask the site again.");
      // Who it pays is known once it's read: then the exchange-memo facts for them, and the
      // rules again with those (the signed bytes, and so the digest, are the same).
      const more: Record<string, unknown> = {};
      const paid = recipientsOf(network, d.result.display);
      if (paid.length > 0) {
        const facts = await h.sender.riskFacts(network, paid);
        Object.assign(more, { memo_addresses: facts.memo_addresses, memo_unchecked: facts.memo_unchecked });
      }
      // Whose position a site's add at Choice's CLMM manager pays into: the manager lets anyone
      // the owner approved add, and what is added becomes the owner's (run-9; run-8 for EVM).
      // An owner not read here is said as unread. One the manager says doesn't exist yet goes
      // to whoever creates it first, and adds past the reads were never checked: the site's
      // order chose them, so both are weighed as another account's (run-10).
      const adds = clmmAddsOf(network, d.result.display);
      if (adds.length > 0) {
        const read = await clmmOwners(network, adds.slice(0, MAX_POSITION_READS));
        if (Object.keys(read.owners).length > 0) more["cl_position_owners"] = read.owners;
        if (read.absent.length > 0) more["cl_positions_absent"] = read.absent;
        const skipped = adds.slice(MAX_POSITION_READS);
        if (skipped.length > 0) more["cl_positions_skipped"] = skipped;
      }
      // A site's swap is weighed as the wallet's own are: its minimum against Choice's prices.
      // A sale through the swap precompile names only its market: the market's tokens come
      // from the user's LCD, for the window and the weighing (run-6).
      const sale = await orderbookSale(network, d.result.display);
      const swap = sale ?? siteSwap(d.result.display);
      if (swap) more["site_swap"] = { lost_bps: swap.to ? await lostBps(network, { ...swap, to: swap.to }) : null };
      // A site's orders are weighed as the wallet's own are: against each market they name as
      // the user's endpoint gives it now, never as the site says. A review that weighed an
      // order lapses (ORDER_REVIEW_TTL_MS).
      const named = marketsOf(d.result.display);
      let priced = false;
      if (named.perps.length + named.spots.length > 0) {
        try {
          const facts = await marketFacts(await h.sender.lcd(network), network, named, Date.now() / 1000);
          await spotReferences(network, facts.spot_markets);
          const symbols = isObject(context["symbols"]) ? context["symbols"] : {};
          Object.assign(more, { perp_markets: facts.perp_markets, spot_markets: facts.spot_markets, symbols: { ...symbols, ...facts.symbols } });
        } catch (e) {
          if (!(e instanceof Unreachable || e instanceof ChainError)) throw e;
        }
        // Which of its trading accounts are in cross margin, where the margin shown doesn't
        // bound what an order risks (run-8 NV5).
        if (named.perpAccounts?.length) {
          const modes = await riskModes(await h.sender.lcd(network), named.perpAccounts);
          if (modes.cross.length) more["cross_margin_subaccounts"] = modes.cross;
          if (modes.unread.length) more["risk_modes_unread"] = modes.unread;
        }
        priced = named.orders;
      }
      if (reread || Object.keys(more).length > 0) {
        d = await h.vault<Decoded>("decode", { request: built.request, context: { ...context, ...more } });
        if (!d.ok) return d;
      }
      const { digest, display, risk } = d.result;
      // The sale's tokens, for the window's swap card (the signed bytes are the request's).
      const call = (display as { call?: unknown }).call;
      if (sale && isObject(call)) Object.assign(call, { token_in_denom: sale.from, ...(sale.to ? { token_out_denom: sale.to } : {}) });
      // What a Ledger can't sign is said before the user reads the whole request.
      const kind = (display as { kind?: unknown }).kind;
      if (u.account.account.derivation === "ledger" && (kind === "cosmos_direct" || kind === "evm_typed_data" || kind === "solana_message")) {
        return fail(
          "device_unsupported",
          kind === "cosmos_direct"
            ? "This account is on a Ledger, which signs amino JSON only. The site must ask for an amino signature."
            : kind === "solana_message"
              ? "A Ledger account can't sign Solana messages in Choice Wallet."
              : "A Ledger account can't sign typed data in Choice Wallet yet.",
        );
      }
      w.prepared = { request: built.request, digest, confirm: risk.confirm ?? null, blocked: risk.level === "blocked", ...(priced ? { expiresAt: Date.now() + ORDER_REVIEW_TTL_MS } : {}) };
      // A device request was for what was reviewed before; a new review needs a new approval.
      delete w.device;
      const tokens = built.tokens ?? (await h.sender.tokensFor(network, reviewDenoms(network, display, built.simulation?.ok ? built.simulation.changes : []).slice(0, MAX_REVIEW_TOKENS)));
      return { ok: true, result: { digest, display, risk, tokens, checkedBy: built.checkedBy ?? "", ...(built.simulation ? { simulation: built.simulation } : {}) } };
    } catch (e) {
      if (e instanceof RangeError) return fail("bad_request", e.message);
      return h.sender.chainFailure(e);
    }
  }

  /** What a site's swap through Choice trades, as the vault read it. */
  function siteSwap(display: unknown): { from: string; to: string; amountIn: string; minimum: string } | null {
    const d = isObject(display) ? display : {};
    const call = isObject(d["call"]) ? d["call"] : {};
    const [a, b, n, m] = [call["token_in"], call["token_out"], call["amount_in"], call["minimum_out"]];
    if (d["kind"] !== "evm_transaction" || call["type"] !== "swap" || typeof a !== "string" || typeof b !== "string" || typeof n !== "string" || typeof m !== "string") return null;
    const denom = (x: string) => (/^0x0{40}$/i.test(x) ? "inj" : evmDenom(x));
    return { from: denom(a), to: denom(b), amountIn: n, minimum: m };
  }

  /** A sale through the swap precompile: its tokens as bank denoms (what it sells, and the
   *  market's other side, from the user's LCD). `to` is null when the market couldn't be read
   *  or doesn't trade what it sells. */
  async function orderbookSale(network: NetworkId, display: unknown): Promise<{ from: string; to: string | null; amountIn: string; minimum: string } | null> {
    const d = isObject(display) ? display : {};
    const call = isObject(d["call"]) ? d["call"] : null;
    if (d["kind"] !== "evm_transaction" || !call || call["type"] !== "orderbook_swap") return null;
    const [tokenIn, market, amountIn, minimum] = [call["token_in"], call["market"], call["amount_in"], call["minimum_out"]];
    if (typeof tokenIn !== "string" || typeof market !== "string" || typeof amountIn !== "string" || typeof minimum !== "string") return null;
    const a = tokenIn.toLowerCase();
    const from = /^0x0{40}$/.test(a) ? "inj" : (knownTokens(network).find((k) => boundErc20(network, k.denom)?.toLowerCase() === a)?.denom ?? null);
    let to: string | null = null;
    if (from && /^0x[0-9a-fA-F]{64}$/.test(market)) {
      try {
        const body = await (await h.sender.lcd(network)).get(`/injective/exchange/v2/spot/markets/${market}`);
        const m = isObject(body) && isObject(body["market"]) ? body["market"] : null;
        const [base, quote] = [m?.["base_denom"], m?.["quote_denom"]];
        if (typeof base === "string" && typeof quote === "string") to = base === from ? quote : quote === from ? base : null;
      } catch (e) {
        if (!(e instanceof Unreachable || e instanceof ChainError)) throw e;
      }
    }
    return from ? { from, to, amountIn, minimum } : { from: evmDenom(tokenIn), to: null, amountIn, minimum };
  }

  /** A swap token's decimals as the wallet pins them: native INJ, a token on the wallet's list
   *  by its bank denom, or one matched by its pinned ERC20 pair. Null for any other token: its
   *  decimals would come from an endpoint or the token itself, which may not decide whether a
   *  loss is shown (run-4). */
  function pinnedDecimals(network: NetworkId, denom: string): number | null {
    if (denom === "inj") return knownToken(network, "inj")?.decimals ?? null;
    const listed = knownTokens(network).find((k) => k.denom === denom);
    if (listed) return listed.decimals;
    const a = evmAddress(denom)?.toLowerCase();
    if (!a) return null;
    const t = knownTokens(network).find((k) => boundErc20(network, k.denom)?.toLowerCase() === a);
    return t ? t.decimals : null;
  }

  /** How much of a swap's input its minimum could lose, by Choice's prices, in basis points;
   *  null when either token can't be priced, or isn't one the wallet lists (unweighed: amber). */
  async function lostBps(network: NetworkId, s: { from: string; to: string; amountIn: string; minimum: string }): Promise<number | null> {
    const [df, dt] = [pinnedDecimals(network, s.from), pinnedDecimals(network, s.to)];
    if (df === null || dt === null) return null;
    try {
      const t = await h.sender.tokensFor(network, [s.from, s.to], true);
      const lost = t[s.from] && t[s.to] ? valueLost(s.amountIn, s.minimum, { ...t[s.from]!, decimals: df }, { ...t[s.to]!, decimals: dt }) : null;
      return lost === null || !Number.isFinite(lost) ? null : Math.max(-1_000_000, Math.min(10_000, Math.round(lost * 10_000)));
    } catch (e) {
      if (e instanceof Unreachable || e instanceof ChainError) return null;
      throw e;
    }
  }

  /** Each spot market's price by Choice: the base's USD price over the quote's. The book's
   *  top is whoever rests there, the requesting site included, so the vault weighs an order
   *  against this too (run-7). Left out where either token isn't priced. */
  async function spotReferences(network: NetworkId, markets: Record<string, unknown>): Promise<void> {
    const all = Object.values(markets).filter(isObject);
    const denoms = [...new Set(all.flatMap((m) => [m["base_denom"], m["quote_denom"]]).filter((d): d is string => typeof d === "string" && d !== ""))];
    if (denoms.length === 0) return;
    try {
      const t = await h.sender.tokensFor(network, denoms, true);
      for (const m of all) {
        const [b, q] = [Number(t[String(m["base_denom"])]?.priceUsd), Number(t[String(m["quote_denom"])]?.priceUsd)];
        if (b > 0 && q > 0 && Number.isFinite(b / q)) m["reference_price"] = String(b / q);
      }
    } catch (e) {
      if (!(e instanceof Unreachable || e instanceof ChainError)) throw e;
    }
  }

  /** What `account` holds of each CW20 contract, by contract, where the LCD answered. */
  async function cw20Held(network: NetworkId, account: AccountInfo, contracts: readonly string[]): Promise<Record<string, string>> {
    const me = account.addresses[NETWORKS[network].cosmos];
    const out: Record<string, string> = {};
    if (!me) return out;
    try {
      const lcd = await h.sender.lcd(network);
      const got = await Promise.all(contracts.map((c) => lcd.cw20Balance(c, me).catch(() => null)));
      contracts.forEach((c, i) => {
        const b = got[i];
        if (typeof b === "bigint") out[c] = b.toString();
      });
    } catch (e) {
      if (!(e instanceof Unreachable || e instanceof ChainError)) throw e;
    }
    return out;
  }

  /** Who holds each of these positions at Choice's CLMM manager, from the user's endpoint, and
   *  which the manager says don't exist. One it doesn't answer is in neither. An owner may be
   *  a 32-byte account (an interchain account, which Injective hosts with contract calls). */
  async function clmmOwners(network: NetworkId, ids: string[]): Promise<{ owners: Record<string, string>; absent: string[] }> {
    const owners: Record<string, string> = {};
    const absent: string[] = [];
    try {
      const lcd = await h.sender.lcd(network);
      const manager = encodeURIComponent(NETWORKS[network].choice.clmmManager);
      const ownerOf = (token_id: string) => `/cosmwasm/wasm/v1/contract/${manager}/smart/${encodeURIComponent(btoa(JSON.stringify({ owner_of: { token_id } })))}`;
      const got = await Promise.all(
        ids.map((token_id) =>
          lcd.get(ownerOf(token_id)).then(
            (body) => (isObject(body) && isObject(body["data"]) ? body["data"] : null),
            // The manager's own "no such token" (cw721's storage miss), not a node's failure
            // (out of gas, an outage): the position doesn't exist yet.
            (e: unknown) => (e instanceof ChainError && /\bnot found\b/i.test(e.message) ? ABSENT : null),
          ),
        ),
      );
      ids.forEach((id, i) => {
        const r = got[i];
        if (r === ABSENT) absent.push(id);
        else if (isObject(r) && typeof r["owner"] === "string" && /^inj1([02-9ac-hj-np-z]{38}|[02-9ac-hj-np-z]{58})$/.test(r["owner"])) owners[id] = r["owner"];
      });
    } catch (e) {
      if (!(e instanceof Unreachable || e instanceof ChainError)) throw e;
    }
    return { owners, absent };
  }

  async function reviewContext(network: NetworkId, account: AccountInfo, origin: string, known: boolean) {
    const net = NETWORKS[network];
    const balances: Record<string, string> = {};
    // Unread, the rules weigh every bank denom as unknown, not as nothing to weigh (run-8 NV12:
    // a site that could fail this read took most_of_balance and its kin off its review).
    let bank_unread = false;
    try {
      const me = account.addresses[net.cosmos]!;
      for (const c of await (await h.sender.lcd(network)).balances(me)) balances[c.denom] = c.amount;
      if (balances["inj"]) balances["native"] = balances["inj"];
    } catch (e) {
      if (!(e instanceof Unreachable || e instanceof ChainError)) throw e;
      bank_unread = true;
    }
    // The pinned CW20 adapter is the wallet's conversion; any other redeem-shaped contract is new.
    return { origin, origin_known: known, balances, ...(bank_unread ? { bank_unread } : {}), known_contracts: [net.cw20Adapter], symbols: { native: "INJ", inj: "INJ" }, ...(await h.sender.riskFacts(network, null)) };
  }

  /** Whether request `w` is still waiting: nothing has ended it since it was claimed. */
  const open = (w: Waiting) => waiting.get(w.req.id) === w;
  const gone = () => fail("not_found", "This request is no longer open.");

  /** One answer at a time per request: claimed at once, before anything is awaited. */
  async function claimed<T>(id: unknown, run: (w: Waiting) => Promise<Result<T>>): Promise<Result<T>> {
    const w = typeof id === "string" ? waiting.get(id) : undefined;
    if (!w) return fail("not_found", "This request is no longer open.");
    if (w.busy) return fail("busy", "This request is already being answered.");
    w.busy = true;
    try {
      return await run(w);
    } finally {
      w.busy = false;
    }
  }

  function answer(id: unknown, approve: unknown, digest: unknown, confirm: unknown): Promise<Result<{ done: true; hash?: string } | { device: DeviceRequest }>> {
    return claimed(id, (w) => answerOnce(w, approve, digest, confirm));
  }

  async function answerOnce(w: Waiting, approve: unknown, digest: unknown, confirm: unknown): Promise<Result<{ done: true; hash?: string } | { device: DeviceRequest }>> {
    if (approve !== true) {
      settle(w.req.id, no(USER_REJECTED, "The user rejected the request."));
      return { ok: true, result: { done: true } };
    }
    const u = await h.unlocked();
    if (!u) return fail("locked", "Unlock the wallet first.");
    await h.touch();
    // After every await: a lock, reset, disconnect or closed window may have ended the request
    // (rejecting it to the page), and then nothing more is done for it.
    if (!open(w)) return gone();
    if (w.approve) {
      const checked = w.check ? await w.check() : null;
      if (checked && !checked.ok) return checked;
      if (!open(w)) return gone();
      const reply = await w.approve();
      settle(w.req.id, reply);
      return { ok: true, result: { done: true } };
    }
    const p = w.prepared;
    if (!p || p.digest !== digest) return fail("not_approved", "This request changed. Review it again.");
    if (p.blocked) return fail("blocked", "The wallet won't sign this.");
    // Weighed against a market that has moved on since: the window reads it again.
    if (p.expiresAt !== undefined && Date.now() > p.expiresAt) return fail("expired", "Prices moved since this was checked. Check it again.");
    if (p.confirm && (typeof confirm === "string" ? confirm.trim() : "") !== p.confirm) return fail("confirm", `Type ${p.confirm} to continue.`);
    // A switch after the review: the request stays open for the account it names.
    if (w.named && w.named.of(u.account) !== w.named.address) return fail("wrong_account", "The account in use isn't the one this site asked to sign with. Switch back, or ask the site again.");
    if (u.account.account.derivation === "ledger") {
      // The device signs: it gets the vault's bytes; the request waits for its signature.
      const dev = await h.vault<Omit<DeviceRequest, "path">>("device_request", { request: p.request, digest: p.digest });
      if (!dev.ok) return dev;
      if (!open(w)) return gone();
      // A Solana request goes to the Solana app, with the key read from there.
      const sol = dev.result.app === "solana" ? u.account.ledger_solana : undefined;
      if (dev.result.app === "solana" && !sol) return fail("device_unsupported", "Add this account's Solana key from your Ledger first.");
      const request: DeviceRequest = { ...dev.result, path: sol?.path ?? u.account.account.path };
      w.device = { request, publicKey: sol?.public_key ?? u.account.public_key, digest: p.digest };
      return { ok: true, result: { device: request } };
    }
    // Answered once: from here the request is the page's, whatever happens.
    leave(w.req.id);
    let signed: Result<Record<string, unknown>>;
    try {
      signed = await h.vault<Record<string, unknown>>("sign", { secret: u.secret, wallet: u.wallet, unlock_key: u.key, account: u.account.account, request: p.request, digest: p.digest });
    } catch (e) {
      w.resolve(no(INTERNAL, "The wallet couldn't sign this."));
      throw e;
    }
    if (!signed.ok) {
      w.resolve(no(INTERNAL, signed.error.message));
      return signed;
    }
    return complete(w, signed.result);
  }

  /** A Ledger's signature for request `id`: the vault checks it against the account's key
   *  and the exact bytes before the page gets anything. A bad one leaves the request open. */
  function deviceSigned(id: unknown, digest: unknown, signature: unknown, format: unknown): Promise<Result<{ done: true; hash?: string }>> {
    return claimed(id, (w) => deviceSignedOnce(w, digest, signature, format));
  }

  async function deviceSignedOnce(w: Waiting, digest: unknown, signature: unknown, format: unknown): Promise<Result<{ done: true; hash?: string }>> {
    const p = w.prepared;
    if (!p || !w.device || p.digest !== digest || w.device.digest !== digest) return fail("not_approved", "This request changed. Review it again.");
    if (typeof signature !== "string" || (format !== "der" && format !== "rs")) return fail("bad_request", "Not a signature.");
    const signed = await h.vault<Record<string, unknown>>("device_sign", { request: p.request, digest: p.digest, public_key: w.device.publicKey, signature, format });
    if (!signed.ok) return signed;
    if (!open(w)) return gone();
    leave(w.req.id);
    return complete(w, signed.result);
  }

  /** Hand a signed request's result to the page (broadcasting first, for a transaction). */
  async function complete(w: Waiting, signed: Record<string, unknown>): Promise<Result<{ done: true; hash?: string }>> {
    try {
      const result = await w.finish!(signed);
      const origin = w.req.origin;
      await changeGrants((all) => {
        const g = Object.hasOwn(all, origin) ? all[origin] : undefined;
        if (g) all[origin] = { ...g, approvals: (g.approvals ?? 0) + 1 };
        return g !== undefined;
      });
      w.resolve({ result });
      return { ok: true, result: { done: true, ...(typeof result === "string" && result.startsWith("0x") && result.length === 66 ? { hash: result } : {}) } };
    } catch (e) {
      // A refusal at the last step (a Seaport listing the wallet couldn't keep, run-8) is said
      // as itself, to the window and the site.
      if (e instanceof RangeError) {
        w.resolve(no(INVALID_PARAMS, e.message));
        return fail("bad_request", e.message);
      }
      const r = e instanceof ChainError || e instanceof Unreachable ? h.sender.chainFailure(e) : fail("internal", String(e));
      w.resolve(no(INTERNAL, r.ok ? "failed" : r.error.message));
      return r;
    }
  }

  async function connections(): Promise<Result<Connection[]>> {
    const all = await grants();
    return { ok: true, result: Object.entries(all).map(([origin, g]) => ({ origin, since: g.since })).sort((a, b) => b.since - a.since) };
  }

  async function disconnect(origin: unknown): Promise<Result<Connection[]>> {
    if (typeof origin !== "string") return fail("bad_request", "Which site?");
    // A site without a grant changes nothing, and nobody is told.
    const changed = await changeGrants((all) => {
      if (!Object.hasOwn(all, origin)) return false;
      delete all[origin];
      return true;
    });
    if (changed) {
      // Its chain picks go with the grant they belong to.
      await forgetSiteChains(origin);
      // Its requests still waiting end with it.
      for (const w of [...waiting.values()]) if (w.req.origin === origin) settle(w.req.id, no(USER_REJECTED, "The site was disconnected."), false);
      // Its grant is gone: told by name, so it drops the account it shows.
      h.notify(origin);
    }
    return connections();
  }

  /** The window for a request closed: an unanswered request is rejected. */
  function windowClosed(windowId: number) {
    const ended = [...waiting.values()].filter((w) => w.windowId === windowId);
    for (const w of ended) settle(w.req.id, no(USER_REJECTED, "The user closed the request."));
    if (ended.length === 0) {
      closedEarly.push(windowId);
      if (closedEarly.length > 20) closedEarly.shift();
    }
  }

  /** The wallet locked or was reset: every request still waiting is rejected, so none is
   *  answered later by an account the user didn't review it for. */
  function rejectAll(message: string) {
    rejections++;
    for (const w of [...waiting.values()]) settle(w.req.id, no(USER_REJECTED, message), false);
  }

  return { handle, request, review, answer, deviceSigned, connections, connectedOrigins, onBlocklist, disconnect, windowClosed, rejectAll };
}

/** The tokens an approval screen names: what a Cosmos tx moves, what simulation says moves,
 *  the fee, and an EVM transfer's token. */
const balancesIn = (c: unknown): Record<string, string> => (isObject(c) && isObject(c["balances"]) ? (c["balances"] as Record<string, string>) : {});

/** A review context with a builder's extra facts added: its balances join the context's
 *  rather than replace them. */
function withExtra(base: Record<string, unknown>, extra: Record<string, unknown> | undefined): Record<string, unknown> {
  // What either couldn't read stays unread: the other's list doesn't replace it (run-8 NV12).
  const unread = [...new Set([base, extra ?? {}].flatMap((x) => (Array.isArray(x["balances_unread"]) ? x["balances_unread"].filter((t): t is string => typeof t === "string") : [])))];
  return { ...base, ...extra, balances: { ...balancesIn(base), ...balancesIn(extra) }, ...(unread.length > 0 ? { balances_unread: unread } : {}) };
}

/** CW20 calls that spend the signer's own tokens, or let someone else take them. */
const CW20_SPENDS: ReadonlySet<unknown> = new Set(["cw20_transfer", "cw20_send", "cw20_burn", "cw20_increase_allowance"]);

/** The CW20 contracts a decoded Cosmos request (or the Injective transaction typed data
 *  carries) spends from the signer: the tokens whose balance the rules weigh it against. A
 *  call inside MsgExec spends the granter's, not the signer's, so it isn't one. */
function cw20sOf(display: unknown): string[] {
  const d = isObject(display) ? display : {};
  const tx = d["injective_tx"];
  const messages = d["kind"] === "cosmos_direct" || d["kind"] === "cosmos_amino" ? d["messages"] : isObject(tx) ? tx["messages"] : null;
  const out = new Set<string>();
  for (const m of Array.isArray(messages) ? messages : []) {
    if (isObject(m) && m["type"] === "execute_contract" && typeof m["contract"] === "string" && isObject(m["call"]) && CW20_SPENDS.has(m["call"]["type"])) out.add(m["contract"]);
  }
  return [...out];
}

/** The positions a request adds to at Choice's CLMM manager on its network (run-9). */
function clmmAddsOf(network: NetworkId, display: unknown): string[] {
  const d = isObject(display) ? display : {};
  const tx = d["injective_tx"];
  const messages = d["kind"] === "cosmos_direct" || d["kind"] === "cosmos_amino" ? d["messages"] : isObject(tx) ? tx["messages"] : null;
  const manager = NETWORKS[network].choice.clmmManager.toLowerCase();
  const out = new Set<string>();
  for (const m of Array.isArray(messages) ? messages : []) {
    if (!isObject(m) || m["type"] !== "execute_contract" || typeof m["contract"] !== "string" || m["contract"].toLowerCase() !== manager || typeof m["json"] !== "string") continue;
    try {
      const j: unknown = JSON.parse(m["json"]);
      const add = isObject(j) ? j["increase_liquidity"] : null;
      if (isObject(add) && typeof add["token_id"] === "string") out.add(add["token_id"]);
    } catch {
      // Not JSON: the vault grades it as it reads it.
    }
  }
  return [...out];
}

function reviewDenoms(network: NetworkId, display: DappReview["display"], changes: readonly Coin[]): string[] {
  // The fee's and the call's own tokens first, then what the simulation moves: the list is cut
  // at MAX_REVIEW_TOKENS, and a flood of moves mustn't leave those unnamed (run-5). An NFT is
  // drawn from its key and never looked up (its ID would go to the LCD for nothing).
  const out = new Set<string>();
  out.add(NETWORKS[network].feeDenom);
  const d = display as Record<string, unknown>;
  if (d["kind"] === "cosmos_direct" || d["kind"] === "cosmos_amino") for (const dn of displayDenoms(network, display as CosmosDisplay)) out.add(dn);
  if (d["kind"] === "evm_transaction" && isObject(d["call"]) && d["call"]["type"] === "erc20_transfer" && typeof d["to"] === "string") out.add(`evm:${d["to"].toLowerCase()}`);
  // A Choice swap's two tokens, and the token an approval is for, as the review keys them.
  if (d["kind"] === "evm_transaction" && isObject(d["call"])) {
    const c = d["call"];
    const key = (a: unknown) => (typeof a === "string" && /^0x[0-9a-fA-F]{40}$/.test(a) && !/^0x0{40}$/.test(a) ? `evm:${a.toLowerCase()}` : null);
    const keys = c["type"] === "swap" ? [key(c["token_in"]), key(c["token_out"])] : c["type"] === "approve" ? [key(d["to"])] : c["type"] === "permit2_approve" ? [key(c["token"])] : [];
    // A position's two tokens, for its card's floors or caps (INJ, the zero address, is the fee's).
    if (c["type"] === "cl_decrease" || c["type"] === "cl_increase") keys.push(key(c["currency0"]), key(c["currency1"]));
    for (const k of keys) if (k) out.add(k);
    // A precompile sale's tokens, as the host named them.
    if (c["type"] === "orderbook_swap") for (const k of [c["token_in_denom"], c["token_out_denom"]]) if (typeof k === "string") out.add(k);
  }
  // A Permit2 signature's tokens, for its card to name them.
  if (d["kind"] === "evm_typed_data" && !isObject(d["injective_tx"])) {
    const permits = permitsOf({ domain: d["domain"], primaryType: d["primary_type"], message: d["message"] });
    if (permits && permits !== "unreadable") for (const p of permits.permits) out.add(`evm:${p.token}`);
  }
  const injTx = d["injective_tx"];
  if (isObject(injTx) && Array.isArray(injTx["messages"])) {
    const fee = isObject(injTx["fee"]) && Array.isArray(injTx["fee"]["amount"]) ? (injTx["fee"]["amount"] as Coin[]) : [];
    for (const dn of displayDenoms(network, { kind: "", chain: "", signer: "", memo: "", fee: { amount: fee, gas_limit: "0", granter: null, payer: null }, messages: injTx["messages"] as CosmosDisplay["messages"] })) out.add(dn);
  }
  for (const c of changes) if (!c.denom.startsWith("nft:")) out.add(c.denom);
  return [...out];
}
