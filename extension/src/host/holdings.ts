// What an account holds and did, chrome-free so it runs under test: the network clients (on
// the user's endpoints), token descriptions (cached on disk), Choice's prices, every
// balance (bank, CW20 and EVM-only tokens, sorted), and Activity's pages. ./send.ts builds
// sends on top of it.

import {
  Busy,
  adapterCw20,
  adapterDenom,
  ChainError,
  cw20Address,
  cw20Denom,
  describeToken,
  EvmIndex,
  EvmRpc,
  evmAddress,
  EXCHANGE_MODULE,
  fetchLiquidations,
  fillActivity,
  fillSummary,
  foldLiquidations,
  limit,
  liquidationActivity,
  liquidates,
  liquidationTx,
  perpMarket,
  PERP_INDEXER,
  READS_AT_ONCE,
  SUBACCOUNTS,
  subaccountId,
  evmDenom,
  fetchJupiterPrices,
  fetchPrices,
  SOLANA_USDT,
  WRAPPED_SOL,
  isContractAddress,
  knownToken,
  listedDenomAt,
  Lcd,
  mergeActivity,
  NETWORKS,
  otherForm,
  priceAddress,
  summarize,
  Unreachable,
  usdValue,
  type Activity,
  type EvmView,
  type Fetch,
  type Limit,
  type Liquidation,
  type PerpFill,
  type PerpMarket,
  type IndexedTx,
  type NetworkId,
  type PriceList,
  type Token,
  plainChainLog,
} from "@choice-wallet/chain";
import type { AccountInfo, ActivityPage, Balance, Result, TokenInfo } from "@choice-wallet/ui/protocol";

import { bridgeLabel } from "./bridge";
import { diskCache } from "./cache";
import type { Store } from "./service";
import { fail } from "./util";

export interface HoldingsDeps {
  fetch: Fetch;
  /** Holds the disk caches and `choice_seen`: when Choice last priced each token (public
   *  data, no balances). */
  local: Store;
  /** The endpoints the user chose for a network (or the defaults): LCD and EVM JSON-RPC. */
  endpoints(network: NetworkId): Promise<readonly string[]>;
  evmEndpoints(network: NetworkId): Promise<readonly string[]>;
  /** Blockscout instances for EVM history; empty when the user turned it off. */
  evmIndexEndpoints(network: NetworkId): Promise<readonly string[]>;
  /** Whether to show USD values (the user can turn them off). */
  prices(): Promise<boolean>;
  /** Launchpad tokens' symbols and names from Choice's lists, by bank denom (host/logos.ts). */
  launchNames?(network: NetworkId): Promise<Record<string, { symbol: string; name: string }>>;
}

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;
/** Prices are fetched again after a minute; one up to 15 minutes old still shows while
 *  that happens. */
const PRICE_TTL_MS = MINUTE;
const PAIRS_TTL_MS = HOUR;
/** A token Choice priced this recently still counts as priced for the token filter, so a
 *  Choice outage doesn't make tokens vanish. */
const SEEN_MS = 7 * 24 * 3_600_000;
/** Wrapped SOL's mint, which Jupiter prices SOL by, and Tether's USDT on Solana. */

/** Index entries per query per page (the node's `limit`), and Blockscout transfers per page. */
const ACTIVITY_PAGE = 50;
/** Transactions found through Blockscout, looked up on the LCD at once. */
const LOOKUP_PARALLEL = 6;
/** Blocks (about an hour) below the newest known before a transfer the node's index
 *  doesn't hold is taken as out of its window. */
const UNINDEXED_BELOW = 5_000n;
/** Liquidations looked for on the LCD per page of Activity (each one small read); past these,
 *  a page's rows stay the indexer's word until a later read. */
const LIQUIDATIONS_CHECKED = 20;

/** CW20 balance queries in flight at once (one smart query per token). */
const CW20_PARALLEL = 6;
/** At most this many CW20s are asked about because their bank form has an ERC20 pair (2 of
 *  mainnet's 1,112 pairs on 2026-11-09), so a chain with many can't flood the endpoints.
 *  CW20s held in bank form or added by hand are always asked. */
const CW20_FROM_PAIRS = 50;

export function createHoldings(d: HoldingsDeps) {
  const clients = new Map<string, Lcd>();
  const tokenCache = new Map<string, Promise<Token>>();
  // On disk (./cache.ts): token descriptions change rarely (a token's admin can rename it),
  // ERC20 metadata almost never, pairs when governance adds one.
  const tokensDisk = diskCache<Token>(d.local, "cache_tokens", { fresh: DAY, stale: 30 * DAY, max: 3000 });
  const erc20Disk = diskCache<Token | null>(d.local, "cache_erc20", { fresh: 7 * DAY, stale: 90 * DAY, max: 1000 });
  const pairsDisk = diskCache<[string, string][]>(d.local, "cache_pairs", { fresh: PAIRS_TTL_MS, stale: 7 * DAY, max: 6 });
  // EVM transactions Blockscout knows of that this node's index doesn't hold (it keeps its
  // own window of history): not asked again for a while.
  // In memory only (run-3): its keys are transaction hashes from the account's history, which
  // Reset and account removal must not leave on disk, and a worker's copy outlived Reset.
  const unindexed = diskCache<true>(d.local, "cache_unindexed", { fresh: 6 * HOUR, stale: 6 * HOUR, max: 2000, memoryOnly: true });
  const pricesDisk = diskCache<{ observedAt: string; prices: [string, string][]; pooled?: string[] }>(d.local, "cache_prices", { fresh: PRICE_TTL_MS, stale: 15 * MINUTE, fallback: 15 * MINUTE, max: 1 });

  // A perp market's ticker and quote token (for a liquidation, or a perp order's row) don't
  // change: read once while the service worker lives, a market the wallet doesn't read as a
  // perp too (null). A read that failed is asked again.
  const liqMarkets = new Map<string, Promise<PerpMarket | null>>();
  // The liquidator's transaction behind each liquidation, by endpoints and trade ID, in
  // memory only like `unindexed`: a node that has none such isn't asked again for 6 hours
  // once the liquidation is an hour old (a newer one may not be indexed yet).
  const liqTxs = diskCache<{ tx: string | null }>(d.local, "cache_liquidation_tx", { fresh: 6 * HOUR, stale: 6 * HOUR, max: 2000, memoryOnly: true });

  async function lcd(network: NetworkId): Promise<Lcd> {
    const urls = await d.endpoints(network);
    const key = `${network} ${urls.join(" ")}`;
    let c = clients.get(key);
    if (!c) {
      c = new Lcd(NETWORKS[network], urls, d.fetch);
      clients.set(key, c);
    }
    return c;
  }

  /** The last price list read, and when Choice was last seen pricing each token written
   *  for it, so neither is redone while the list is the same. */
  let priceMemo: { from: unknown; list: PriceList } | null = null;
  let seenWritten: PriceList | null = null;
  /** Choice's price list: from disk while it is fresh enough (./cache.ts), or asked. */
  async function priceList(): Promise<PriceList | null> {
    try {
      const raw = await pricesDisk.get("mainnet", async () => {
        const l = await fetchPrices(d.fetch);
        return { observedAt: l.observedAt, prices: [...l.prices], pooled: [...l.pooled] };
      });
      // A list kept before `pooled` was (or a garbled one): no token counts as pooled.
      const pooled = Array.isArray(raw.pooled) ? raw.pooled.filter((a): a is string => typeof a === "string") : [];
      if (priceMemo?.from !== raw) priceMemo = { from: raw, list: { observedAt: raw.observedAt, prices: new Map(raw.prices), pooled: new Set(pooled) } };
      return priceMemo.list;
    } catch {
      return null;
    }
  }
  /** Per LCD client, so per network and endpoint set: new endpoints are asked afresh. */
  const pairCache = new Map<Lcd, { at: number; pairs: Promise<Map<string, string>> }>();

  /** The erc20 module's token pairs (bank denom → ERC20 address), cached an hour. */
  function pairsEntry(client: Lcd): Promise<Map<string, string>> {
    const now = Date.now();
    let pc = pairCache.get(client);
    if (!pc || now - pc.at > PAIRS_TTL_MS) {
      const key = `${client.network.chainId} ${client.pool.urls.join(" ")}`;
      const entry = { at: now, pairs: pairsDisk.get(key, async () => [...(await client.tokenPairs())]).then((list) => new Map(list)) };
      pairCache.set(client, entry);
      entry.pairs.catch(() => {
        if (pairCache.get(client) === entry) pairCache.delete(client);
      });
      pc = entry;
    }
    return pc.pairs;
  }
  /** The pairs, empty when the node can't say. */
  function pairsFor(_network: NetworkId, client: Lcd): Promise<Map<string, string>> {
    return pairsEntry(client).catch(() => new Map<string, string>());
  }

  type ChoiceView = {
    prices: Map<string, string>;
    onChoice: Set<string>;
    /** Every address Choice priced within `SEEN_MS`. */
    seen: Set<string>;
    /** Choice's price for an address, now. */
    priceOf(address: string): string | undefined;
  };

  /** Choice's view of these denoms (mainnet only): the price to show, where it has one
   *  now, and whether it priced the token within `SEEN_MS` (for the token filter). Never
   *  an error: with no prices the wallet shows amounts alone. With USD values off, Choice
   *  isn't asked, and only what it said before counts; the same with `ask` false (the
   *  background watcher, which never asks Choice). */
  async function choiceFor(network: NetworkId, client: Lcd, denoms: Iterable<string>, askChoice = true, evenWithoutUsd = false): Promise<ChoiceView> {
    const out: ChoiceView = { prices: new Map(), onChoice: new Set(), seen: new Set(), priceOf: () => undefined };
    if (network !== "mainnet") return out;
    const now = Date.now();
    const ask = askChoice && (evenWithoutUsd || (await d.prices()));
    // When Choice last priced each address, kept a week.
    const stored = ((await d.local.get(["choice_seen"]))["choice_seen"] ?? {}) as Record<string, number>;
    const seen: Record<string, number> = {};
    for (const [a, t] of Object.entries(stored)) if (typeof t === "number" && now - t < SEEN_MS) seen[a] = t;
    if (!ask && Object.keys(seen).length === 0) return out;

    const [list, pairs] = await Promise.all([ask ? priceList() : null, pairsFor(network, client)]);
    if (list) {
      for (const a of list.prices.keys()) seen[a] = now;
      if (seenWritten !== list) {
        seenWritten = list;
        await d.local.set({ choice_seen: seen });
      }
    }
    const bankForm = (dn: string) => {
      const c = cw20Address(dn);
      return c ? adapterDenom(network, c) : null;
    };
    // WINJ is the account's own coin wrapped one to one: INJ's price when Choice's list has none
    // of its own, as the rules' floors take it (run-8 NV10), so a site's swap with a WINJ leg is
    // weighed like its INJ twin (run-10; Choice prices WINJ itself, checked 2026-12-13).
    const winj = NETWORKS[network].choice.wrappedInj.toLowerCase();
    const priceOf = (a: string) => list?.prices.get(a) ?? (a === winj ? list?.prices.get(priceAddress("inj", pairs)!) : undefined);
    for (const dn of denoms) {
      const a = priceAddress(dn, pairs, bankForm);
      if (a === undefined) continue;
      const p = priceOf(a);
      if (p) out.prices.set(dn, p);
      if (p || seen[a] !== undefined) out.onChoice.add(dn);
    }
    out.seen = new Set(Object.keys(seen));
    out.priceOf = (a) => priceOf(a.toLowerCase());
    return out;
  }

  /** The addresses Choice prices now, lowercase (mainnet only), and those it prices from an
   *  EVM pool, which its EVM swap routes (`PriceList.pooled`). Asked with USD values off too,
   *  as the swap screen asks Choice anyway (its quotes are weighed by these prices); the whole
   *  list, so Choice learns nothing of what this account holds. Empty when it can't be read. */
  async function choiceTokens(network: NetworkId): Promise<{ priced: Set<string>; pooled: Set<string> }> {
    if (network !== "mainnet") return { priced: new Set(), pooled: new Set() };
    const list = await priceList();
    return { priced: new Set(list ? list.prices.keys() : []), pooled: new Set(list ? list.pooled : []) };
  }

  const solanaPriceCache = { at: 0, prices: Promise.resolve(new Map<string, string>()) };
  /** The last prices Jupiter gave, shown for up to 15 minutes while it doesn't answer. */
  const solanaPriceGood = { at: 0, prices: new Map<string, string>() };
  /** USD prices for Solana's tokens, by their denoms there (mainnet, with USD values on), from
   *  Jupiter, where Solana's tokens trade: SOL, and Circle's and Tether's dollars. The same
   *  three for everyone. Never an error. */
  async function solanaPrices(network: NetworkId): Promise<Map<string, string>> {
    if (network !== "mainnet" || !(await d.prices())) return new Map();
    if (Date.now() - solanaPriceCache.at < PRICE_TTL_MS) return solanaPriceCache.prices;
    const denoms: Record<string, string> = { [WRAPPED_SOL]: "sol", [NETWORKS[network].solana.usdcMint]: `spl:${NETWORKS[network].solana.usdcMint}`, [SOLANA_USDT]: `spl:${SOLANA_USDT}` };
    solanaPriceCache.at = Date.now();
    solanaPriceCache.prices = fetchJupiterPrices(d.fetch, Object.keys(denoms)).then(
      (got) => {
        const prices = new Map([...got].map(([mint, p]) => [denoms[mint]!, p]));
        Object.assign(solanaPriceGood, { at: Date.now(), prices });
        return prices;
      },
      () => {
        solanaPriceCache.at = 0;
        return Date.now() - solanaPriceGood.at < 15 * MINUTE ? solanaPriceGood.prices : new Map<string, string>();
      },
    );
    return solanaPriceCache.prices;
  }

  const evmClients = new Map<string, EvmRpc>();
  async function evm(network: NetworkId): Promise<EvmRpc> {
    const urls = await d.evmEndpoints(network);
    const key = `${network} ${urls.join(" ")}`;
    let c = evmClients.get(key);
    if (!c) {
      c = new EvmRpc(NETWORKS[network], urls, d.fetch);
      evmClients.set(key, c);
    }
    return c;
  }

  /** A client for a chain USDC comes from, on the bridge registry's public endpoints. */
  function sourceRpc(s: { chainId: number; rpcUrls: readonly string[] }): EvmRpc {
    const key = `${s.chainId} ${s.rpcUrls.join(" ")}`;
    let c = evmClients.get(key);
    if (!c) {
      c = new EvmRpc({ evmChainId: s.chainId }, s.rpcUrls, d.fetch);
      evmClients.set(key, c);
    }
    return c;
  }

  const indexClients = new Map<string, EvmIndex>();
  /** Blockscout for this network, or null when the user turned it off. */
  async function evmIndex(network: NetworkId): Promise<EvmIndex | null> {
    const urls = await d.evmIndexEndpoints(network);
    if (urls.length === 0) return null;
    const key = `${network} ${urls.join(" ")}`;
    let c = indexClients.get(key);
    if (!c) {
      c = new EvmIndex(urls, d.fetch);
      indexClients.set(key, c);
    }
    return c;
  }

  const erc20Cache = new Map<string, Promise<Token | null>>();
  /** An EVM-only token's description, from its contract (cached; null if not an ERC20). */
  function erc20Token(network: NetworkId, rpc: EvmRpc, address: string): Promise<Token | null> {
    const denom = evmDenom(address);
    const key = `${network} ${denom}`;
    let t = erc20Cache.get(key);
    if (!t) {
      t = erc20Disk.get(key, () => rpc.erc20Metadata(address).then((m) => (m ? { denom, ...m, known: false } : null)));
      erc20Cache.set(key, t);
      t.catch(() => erc20Cache.delete(key));
    }
    return t;
  }

  /** Tokens the user added by contract: ERC20s (0x…) and CW20s (inj1…). */
  async function customTokens(network: NetworkId): Promise<string[]> {
    const { custom_tokens } = (await d.local.get(["custom_tokens"])) as { custom_tokens?: Partial<Record<NetworkId, unknown>> };
    const list = custom_tokens?.[network];
    return Array.isArray(list) ? list.filter((a): a is string => typeof a === "string" && (/^0x[0-9a-f]{40}$/.test(a) || isContractAddress(a))) : [];
  }

  /** CW20 balances. A CW20 lives in its contract, which no bank query sees, so the wallet
   *  asks each candidate: the CW20 behind every adapter bank denom that has an ERC20 pair
   *  (the CW20s that matter on Injective today), behind every adapter denom this account
   *  holds, and the user's own additions (shown even at zero). Prices come later. */
  async function cw20Holdings(network: NetworkId, client: Lcd, account: AccountInfo, bank: readonly Balance[]): Promise<Balance[]> {
    const custom = (await customTokens(network)).filter(isContractAddress);
    const candidates = new Set(custom);
    const paired = [...(await pairsFor(network, client)).keys()].map((dn) => adapterCw20(network, dn)).filter((c): c is string => c !== null);
    for (const c of paired.slice(0, CW20_FROM_PAIRS)) candidates.add(c);
    for (const b of bank) {
      const c = adapterCw20(network, b.denom);
      if (c) candidates.add(c);
    }
    const holder = cosmosAddress(network, account);
    const list = [...candidates];
    const amounts: (bigint | null)[] = new Array(list.length).fill(null);
    let next = 0;
    await Promise.all(
      Array.from({ length: Math.min(CW20_PARALLEL, list.length) }, async () => {
        while (next < list.length) {
          const i = next++;
          amounts[i] = await client.cw20Balance(list[i]!, holder);
        }
      }),
    );
    const out: Balance[] = [];
    await Promise.all(
      list.map(async (c, i) => {
        const amount = amounts[i];
        if (amount === null || amount === undefined || (amount === 0n && !custom.includes(c))) return;
        out.push({ ...(await token(network, client, cw20Denom(c))), amount: amount.toString() });
      }),
    );
    return out;
  }

  /** ERC20s with no bank denom that this account holds (or added by hand). Candidates are
   *  what Choice priced this week and the user's own additions; anything a bank denom
   *  already covers (an `erc20:` denom or a token pair) is left to the bank list, so no
   *  token shows twice. */
  async function evmOnly(network: NetworkId, client: Lcd, account: AccountInfo, bank: readonly Balance[], choice: ChoiceView): Promise<Balance[]> {
    const custom = (await customTokens(network)).filter((a) => a.startsWith("0x"));
    const candidates = new Set([...choice.seen, ...custom].map((a) => a.toLowerCase()));
    candidates.delete("0x0000000000000000000000000000000000000000");
    if (candidates.size === 0) return [];
    const covered = new Set([...(await pairsFor(network, client)).values()].map((a) => a.toLowerCase()));
    for (const b of bank) if (b.denom.startsWith("erc20:")) covered.add(b.denom.slice(6).toLowerCase());
    const tokens = [...candidates].filter((a) => !covered.has(a));
    if (tokens.length === 0) return [];
    const rpc = await evm(network);
    const holder = account.addresses[NETWORKS[network].evm];
    if (!holder) return [];
    const amounts = await rpc.erc20Balances(tokens, holder);
    const out: Balance[] = [];
    await Promise.all(
      tokens.map(async (a, i) => {
        const amount = amounts[i];
        const mine = custom.includes(a);
        if (amount === null || amount === undefined || (amount === 0n && !mine)) return;
        const t = await erc20Token(network, rpc, a);
        if (!t) return;
        const p = choice.priceOf(a);
        const base: Balance = { ...t, amount: amount.toString(), ...(choice.seen.has(a) || p ? { onChoice: true } : {}) };
        out.push(p ? { ...base, priceUsd: p, usd: usdValue(base.amount, base.decimals, p) } : base);
      }),
    );
    return out;
  }

  /** What a contract address is, for "add a token": the bank denom that already covers it,
   *  or the EVM-only token it is. */
  async function inspectToken(network: NetworkId, address: unknown): Promise<Result<{ denom: string; symbol: string }>> {
    const entered = typeof address === "string" ? address.trim() : "";
    if (isContractAddress(entered.toLowerCase())) {
      // A CW20, by its contract on the Cosmos side.
      const c = entered.toLowerCase();
      const client = await lcd(network);
      try {
        const info = await client.cw20Info(c);
        if (!info) return fail("not_a_token", "That address isn't a CW20 token.");
        return { ok: true, result: { denom: cw20Denom(c), symbol: (await token(network, client, cw20Denom(c))).symbol } };
      } catch (e) {
        return chainFailure(e);
      }
    }
    if (!/^0x[0-9a-fA-F]{40}$/.test(entered)) return fail("invalid_address", "Enter a token contract address (0x… or inj1…).");
    const a = entered.toLowerCase();
    if (a === "0x0000000000000000000000000000000000000000") return fail("invalid_address", "That's native INJ, already in your list.");
    const client = await lcd(network);
    try {
      for (const [denom, pair] of await pairsFor(network, client)) {
        if (pair.toLowerCase() === a) return { ok: true, result: { denom, symbol: (await token(network, client, denom)).symbol } };
      }
      const t = await erc20Token(network, await evm(network), a);
      if (!t) return fail("not_a_token", "That address isn't an ERC20 token.");
      return { ok: true, result: { denom: t.denom, symbol: t.symbol } };
    } catch (e) {
      return chainFailure(e);
    }
  }

  function token(network: NetworkId, client: Lcd, denom: string): Promise<Token> {
    const key = `${network} ${denom}`;
    let t = tokenCache.get(key);
    if (!t) {
      const known = knownToken(network, denom);
      t = known ? Promise.resolve(known) : tokensDisk.get(key, () => describeToken(client, network, denom));
      tokenCache.set(key, t);
      t.catch(() => tokenCache.delete(key));
    }
    return knownToken(network, denom) ? t : t.then((x) => launchNamed(network, denom, x));
  }

  /** A launchpad token the chain names only by its denom (Sprout's first launchpad set no
   *  metadata: `factory/…/shroom_11_…` reads SHROOM_11_…) gets the launch's symbol and name,
   *  as Choice lists them. Any other token keeps the chain's. */
  async function launchNamed(network: NetworkId, denom: string, t: Token): Promise<Token> {
    const sub = /^factory\/inj1[02-9ac-hj-np-z]{38,58}\/([^/]+)$/.exec(denom)?.[1];
    if (!sub || !d.launchNames || (t.name !== "" && t.name.toLowerCase() !== sub.toLowerCase())) return t;
    const n = (await d.launchNames(network).catch(() => ({}) as Record<string, { symbol: string; name: string }>))[denom];
    return n ? { ...t, symbol: n.symbol, name: n.name } : t;
  }

  /** How to show each denom, with Choice's price where it has one. An `evm:` key is read
   *  from its contract (and left out if it isn't an ERC20). */
  /** `evenWithoutUsd`: priced while USD values are off too (a swap's quote is weighed by
   *  them; the list is the same for everyone, and the swap asks Choice anyway). `bestEffort`:
   *  a token that can't be read is left out rather than failing the rest (a list to pick
   *  from, never a review). */
  async function tokensFor(network: NetworkId, denoms: Iterable<string>, evenWithoutUsd = false, bestEffort = false): Promise<Record<string, TokenInfo>> {
    const client = await lcd(network);
    const list = [...new Set(denoms)];
    const px = (await choiceFor(network, client, list, true, evenWithoutUsd)).prices;
    const described = await Promise.all(
      list.map(async (dn) => {
        const a = evmAddress(dn);
        // A contract the wallet lists (by its `erc20:` denom, or a bank denom pinned to it) is
        // that listed token, named and known, whichever form a site or review gave it in.
        const listed = a ? listedDenomAt(network, a) : undefined;
        const own = listed ? knownToken(network, listed) : null;
        const read = async () => (own ? { ...own, denom: dn } : a ? erc20Token(network, await evm(network), a) : token(network, client, dn));
        const t = bestEffort ? await read().catch(() => null) : await read();
        const p = px.get(dn);
        return t ? ([dn, p ? { ...t, priceUsd: p } : t] as const) : null;
      }),
    );
    return Object.fromEntries(described.filter((x) => x !== null));
  }

  /** How to show each denom in a list of what happened (Activity's rows, the watcher's
   *  notices): its token, and whether Choice priced it this week (for the token filter). An
   *  EVM-only token is read from its contract; one that can't be is left out. */
  async function labels(network: NetworkId, denoms: Iterable<string>, askChoice = true): Promise<Record<string, Token & { onChoice?: true }>> {
    const client = await lcd(network);
    const list = [...new Set(denoms)];
    const choice = await choiceFor(network, client, list, askChoice);
    const described = await Promise.all(
      list.map(async (dn) => {
        const a = evmAddress(dn);
        const t = a ? await erc20Token(network, await evm(network), a).catch(() => null) : await token(network, client, dn);
        return t ? ([dn, { ...t, ...(choice.onChoice.has(dn) ? { onChoice: true as const } : {}) }] as const) : null;
      }),
    );
    return Object.fromEntries(described.filter((x) => x !== null));
  }

  /** Turn chain and network failures into one short line for the UI. */
  function chainFailure(e: unknown): Result<never> {
    if (e instanceof Busy) return fail("unreachable", "The wallet is reading too much at once. Try again in a moment.");
    if (e instanceof Unreachable) return fail("unreachable", "Couldn't reach the network. Check your connection or endpoints.");
    if (e instanceof ChainError) {
      if (/insufficient (funds|fee)/i.test(e.message)) return fail("insufficient", "Not enough funds for this send and its fee.");
      // A market order the book can't fill before its worst price (the price protection).
      if (/orderbook liquidity cannot satisfy/i.test(e.message)) return fail("no_liquidity", "The order book can't fill this within your price protection. Raise the protection, or trade a smaller size.");
      // The chain's wrapper says nothing to the user: what follows it is the reason.
      return fail("chain", plainChainLog(e.message));
    }
    throw e;
  }

  /** Every balance, sorted: INJ, the wallet's known tokens, then by USD value, then the rest
   *  by symbol. INJ is there even at zero (the bank lists only what's held), as SOL is on
   *  Solana, so an empty account is priced like any other. The UI filters. */
  async function balances(network: NetworkId, account: AccountInfo, opts: { askChoice?: boolean } = {}): Promise<Result<{ network: NetworkId; balances: Balance[]; evmDown?: true }>> {
    const client = await lcd(network);
    const ask = opts.askChoice ?? true;
    try {
      // Prices and pairs don't depend on the balances: they are asked beside them.
      const prices = choiceFor(network, client, [], ask);
      const [coins] = await Promise.all([client.balances(cosmosAddress(network, account)), pairsFor(network, client)]);
      const fee = NETWORKS[network].feeDenom;
      const held = coins.some((c) => c.denom === fee) ? coins : [{ denom: fee, amount: "0" }, ...coins];
      const bank: Balance[] = await Promise.all(held.map(async (c) => ({ ...(await token(network, client, c.denom)), amount: c.amount })));
      // EVM-only tokens, beside the CW20s: a failure here leaves the rest standing.
      const evmSide = (async () => {
        try {
          return { list: await evmOnly(network, client, account, bank, await prices), down: false };
        } catch (e) {
          if (!(e instanceof Unreachable || e instanceof ChainError)) throw e;
          return { list: [] as Balance[], down: true };
        }
      })();
      evmSide.catch(() => {}); // awaited below; this only keeps an early failure from going unhandled
      const list = [...bank, ...(await cw20Holdings(network, client, account, bank))];
      const choice = await choiceFor(network, client, list.map((b) => b.denom), ask);
      const out: Balance[] = list.map((b) => {
        const p = choice.prices.get(b.denom);
        const seen = choice.onChoice.has(b.denom) ? { onChoice: true } : {};
        const other = otherForm(network, b.denom);
        const more = { ...seen, ...(other ? { convertsTo: other } : {}) };
        return p ? { ...b, ...more, priceUsd: p, usd: usdValue(b.amount, b.decimals, p) } : { ...b, ...more };
      });
      const evmOut = await evmSide;
      out.push(...evmOut.list);
      const evmDown = evmOut.down;
      out.sort((a, b) => rank(network, a) - rank(network, b) || (b.usd ?? -1) - (a.usd ?? -1) || a.symbol.localeCompare(b.symbol));
      return { ok: true, result: { network, balances: out, ...(evmDown ? { evmDown: true as const } : {}) } };
    } catch (e) {
      return chainFailure(e);
    }
  }

  /** A perp market's ticker and quote token, through `at` (see `liqMarkets`): null when the
   *  wallet doesn't read it as a perp, or the read failed. */
  function perpMarketOf(network: NetworkId, client: Lcd, id: string, at: Limit): Promise<PerpMarket | null> {
    const key = `${network} ${id}`;
    let m = liqMarkets.get(key);
    if (!m) {
      m = at(() => perpMarket(client, id, Date.now() / 1000));
      liqMarkets.set(key, m);
      m.catch(() => liqMarkets.delete(key));
    }
    return m.catch(() => null);
  }

  /** Page `page` of the account's perp liquidations, as Activity rows: Injective's indexer
   *  for its own trading accounts' market fills (a liquidator's transaction is not the
   *  account's, so the tx index doesn't list one under it), then each one's market and the
   *  liquidator's transaction on the user's LCD, through `at`. `fills`: the page's other
   *  fills, for its perp orders. `stream`: the heights the fills reach and whether they ran
   *  out, for the page's cutoff; null when the indexer didn't answer. */
  async function liquidations(network: NetworkId, client: Lcd, owner0x: string, page: number, at: Limit): Promise<{ items: Activity[]; fills: PerpFill[]; stream: { heights: bigint[]; done: boolean } | null }> {
    const ids = Array.from({ length: SUBACCOUNTS }, (_, nonce) => subaccountId(owner0x, nonce));
    let found: Awaited<ReturnType<typeof fetchLiquidations>>;
    try {
      found = await fetchLiquidations(d.fetch, PERP_INDEXER[network], ids, { page, limits: true });
    } catch {
      return { items: [], fills: [], stream: null };
    }
    const endpoints = client.pool.urls.join(" ");
    let lookups = 0;
    /** The confirmed transaction, or null: none such on this node, or not asked this time. */
    async function confirmed(l: Liquidation): Promise<string | null> {
      const key = `${endpoints} ${l.tradeId}`;
      const known = await liqTxs.peek(key);
      if (known && (known.v.tx !== null || known.age < 6 * HOUR)) return known.v.tx;
      if (lookups >= LIQUIDATIONS_CHECKED) return null;
      lookups++;
      try {
        const tx = (await at(() => liquidationTx(client, l)))?.hash ?? null;
        if (tx !== null || Date.now() - Date.parse(l.time) > HOUR) await liqTxs.put(key, { tx });
        return tx;
      } catch (e) {
        if (!(e instanceof Unreachable || e instanceof ChainError || e instanceof Busy)) throw e;
        return null;
      }
    }
    const items = await Promise.all(
      found.liquidations.map(async (l): Promise<Activity | null> => {
        const [m, tx] = await Promise.all([perpMarketOf(network, client, l.marketId, at), confirmed(l)]);
        return m ? liquidationActivity(l, m, ids.indexOf(l.subaccountId), tx) : null;
      }),
    );
    return { items: items.filter((a): a is Activity => a !== null), fills: found.fills, stream: { heights: found.heights, done: found.done } };
  }

  /** A page of activity, merged from what the account signed, spent and received in the
   *  tx index (a reverted EVM transaction has no signer event, only its fee spent), and the
   *  ERC20 transfers Blockscout knows of. Each of those is looked up on the user's LCD and
   *  read like the rest; one that changed nothing here (a zero-value transfer, as address
   *  poisoning sends) is left out. */
  async function activity(network: NetworkId, account: AccountInfo, page: unknown): Promise<Result<Omit<ActivityPage, "filter">>> {
    if (typeof page !== "number" || !Number.isInteger(page) || page < 1 || page > 1000) return fail("bad_request", "Not a page number.");
    const client = await lcd(network);
    const me = cosmosAddress(network, account);
    const me0x = account.addresses[NETWORKS[network].evm];
    try {
      const index = me0x ? await evmIndex(network) : null;
      let indexDown = false;
      // Liquidations beside the rest; their LCD reads, and the markets of the page's perp
      // orders, a few at a time.
      const at = limit(READS_AT_ONCE);
      const liquidated = me0x ? liquidations(network, client, me0x, page, at) : Promise.resolve(null);
      liquidated.catch(() => {}); // awaited below; this only keeps an early failure from going unhandled
      const [pages, found, pairs] = await Promise.all([
        Promise.all([`message.sender='${me}'`, `coin_spent.spender='${me}'`, `coin_received.receiver='${me}'`].map((q) => client.searchTxs(q, page, ACTIVITY_PAGE))),
        index && me0x
          ? index.transfers(me0x, page, ACTIVITY_PAGE).catch((e: unknown) => {
              if (!(e instanceof Unreachable || e instanceof ChainError)) throw e;
              indexDown = true;
              return null;
            })
          : null,
        pairsEntry(client).then(
          (m) => new Map([...m].map(([denom, erc20]) => [erc20.toLowerCase(), denom])),
          () => null,
        ),
      ]);
      const view: EvmView | undefined = me0x ? { address: me0x, pairs } : undefined;
      const lists = pages.map((p) => p.txs.map((tx) => summarize(tx, me, view)));
      // Each list goes on past its last item unless it's done: below the highest of those
      // last heights, a next page could still hold rows newer than what's shown.
      const streams = pages.map((p) => ({ heights: p.txs.map((t) => t.height), done: p.done }));
      if (found) {
        const have = new Map(lists.flat().flatMap((a) => (a.evmHash ? [[a.evmHash, BigInt(a.height)] as const] : [])));
        const missing = found.txs.filter((t) => !have.has(t.hash));
        const got: (IndexedTx | null)[] = new Array(missing.length).fill(null);
        // A miss counts as the node's history running out only well below the newest block
        // either source has: a transfer Blockscout saw seconds ago may not be indexed yet.
        const newest = [...pages.flatMap((p) => p.txs.map((t) => t.height)), ...found.txs.map((t) => t.height)].reduce((a, b) => (b > a ? b : a), 0n);
        let next = 0;
        await Promise.all(
          Array.from({ length: Math.min(LOOKUP_PARALLEL, missing.length) }, async () => {
            while (next < missing.length) {
              const i = next++;
              const key = `${client.pool.urls.join(" ")} ${missing[i]!.hash}`;
              const known = await unindexed.peek(key);
              if (known && known.age < 6 * HOUR) continue;
              try {
                got[i] = await client.txByEvmHash(missing[i]!.hash);
                if (got[i] === null && newest - missing[i]!.height > UNINDEXED_BELOW) await unindexed.put(key, true);
              } catch (e) {
                if (!(e instanceof Unreachable || e instanceof ChainError)) throw e;
              }
            }
          }),
        );
        const confirmed = got.filter((tx): tx is IndexedTx => tx !== null);
        lists.push(confirmed.map((tx) => summarize(tx, me, view)).filter((a) => a.signed || a.changes.length > 0));
        // Only heights the LCD confirmed count toward the cutoff: hashes Blockscout made up
        // can't hold back rows the node did confirm.
        const already = found.txs.flatMap((t) => (have.has(t.hash) ? [have.get(t.hash)!] : []));
        streams.push({ heights: [...already, ...confirmed.map((tx) => tx.height)], done: found.done });
      }
      // The indexer's market fills are a list like the rest: rows show only down to where
      // they reach too, so a liquidation older than the fills read can't be missing above it.
      const liq = await liquidated;
      // The indexer's heights are its word alone: they bound only its own rows, never those the
      // node confirmed (run-8: fills listed far above the chain's height hid every row). Its
      // rows below where its page reaches come with a later page.
      const liqLow = liq?.stream && !liq.stream.done && liq.stream.heights.length > 0 ? liq.stream.heights.reduce((m, h) => (h < m ? h : m)) : null;
      if (liq) lists.push(liqLow === null ? liq.items : liq.items.filter((a) => BigInt(a.height) >= liqLow));
      const open = streams.filter((st) => !st.done && st.heights.length > 0);
      const lows = open.map((st) => st.heights.reduce((m, h) => (h < m ? h : m)));
      const cutoff = lows.length > 0 ? lows.reduce((a, b) => (a > b ? a : b)).toString() : null;
      // A default trading account's liquidation the node didn't name here (past this page's
      // lookups, or one that failed): its liquidator's transaction settled through the bank
      // balance, so the account's own lists hold it, at that height. It folds in below.
      // Only a transaction of the account's own at that height that liquidated its default
      // trading account in that market (run-8: not any liquidation at that height).
      const raw = pages.flatMap((p) => p.txs);
      for (const l of liq?.items ?? []) {
        if (l.liquidation!.tx || l.liquidation!.account !== 0 || !me0x) continue;
        const tx = raw.find((t) => t.height.toString() === l.height && liquidates(t, { subaccountId: subaccountId(me0x, 0), marketId: l.liquidation!.marketId }));
        if (tx) l.liquidation!.tx = tx.hash;
      }
      let items = foldLiquidations(mergeActivity(lists)).map((a) => (a.bridge ? { ...a, bridge: { ...a.bridge, ...bridgeLabel(network, a.bridge.domain, a.bridge.mintRecipient) } } : a));
      // Perp orders by their market ("ZETA short"), and what each did, as Injective's indexer
      // says: its fills at its own block (a market order fills at the block's end), in its
      // market and trading account.
      const fills = liq?.fills ?? [];
      /** Fills an order row of the account's own accounts for. */
      const used = new Set<string>();
      await Promise.all(
        items.map(async (a) => {
          if (!a.perp) return;
          const p = a.perp;
          const m = await perpMarketOf(network, client, p.marketId, at);
          if (!m) return;
          p.base = m.base;
          const mine = fills.filter((f) => f.height.toString() === a.height && f.marketId === p.marketId && f.subaccountId === p.subaccountId);
          for (const f of mine) used.add(f.tradeId);
          const fill = fillSummary(mine, m);
          if (fill) p.fill = fill;
        }),
      );
      // The rest filled in someone else's transaction: a resting order the book met, or a take
      // profit or stop loss that fired. Each order's fills in a block are a row of their own.
      // For the default trading account that transaction paid a close's payout into the
      // balance, which the account's lists hold as a receive from the exchange module at that
      // height: it folds in. Anyone else's transfer there stays a row of its own.
      if (me0x) {
        const groups = new Map<string, PerpFill[]>();
        for (const f of fills) {
          if (used.has(f.tradeId)) continue;
          const key = `${f.height} ${f.marketId} ${f.subaccountId} ${f.buy} ${f.close}`;
          groups.set(key, [...(groups.get(key) ?? []), f]);
        }
        const own = Array.from({ length: SUBACCOUNTS }, (_, nonce) => subaccountId(me0x, nonce).toLowerCase());
        const rows = (
          await Promise.all(
            [...groups.values()].map(async (g) => {
              const m = await perpMarketOf(network, client, g[0]!.marketId, at);
              const nonce = own.indexOf(g[0]!.subaccountId);
              return m && nonce >= 0 ? fillActivity(g, m, nonce) : null;
            }),
          )
        ).filter((a): a is Activity => a !== null);
        // Bound to the fill (run-9: any exchange-module receive at that height took the fill's
        // place, so another payout, or a deposit's return, read as this fill confirmed): a
        // receive folds in only when it is one coin of the payout's denom paying exactly the
        // payout, and only one default-account close at that height pays in that denom. The
        // chain banks only the integer part of a default deposit, so an honest fill can stay
        // Unconfirmed: that fails closed.
        const folded = new Set<string>();
        const closes = rows.filter((r) => r.perp!.resting?.account === 0 && r.perp!.close && r.perp!.fill?.payout);
        const slot = (r: Activity) => `${r.height} ${r.perp!.fill!.payout!.denom}`;
        const shared = new Set(closes.map(slot).filter((k, i, all) => all.indexOf(k) !== i));
        for (const r of closes) {
          if (shared.has(slot(r))) continue;
          const want = r.perp!.fill!.payout!;
          const paid = items.find((a) => !folded.has(a.hash) && a.height === r.height && a.kind === "receive" && !a.signed && a.counterparty === EXCHANGE_MODULE && a.changes.length === 1 && a.changes[0]!.denom === want.denom && a.changes[0]!.amount === want.amount);
          if (!paid) continue;
          folded.add(paid.hash);
          r.changes = paid.changes;
          r.hash = paid.hash;
          if (paid.evmHash) r.evmHash = paid.evmHash;
        }
        if (rows.length > 0) items = mergeActivity([rows, items.filter((a) => !folded.has(a.hash))]);
      }
      const denoms = new Set(items.flatMap((a) => [...a.changes, ...a.fee, ...(a.moved ?? []), ...(a.liquidation?.margin ? [a.liquidation.margin] : []), ...(a.perp?.fill?.pnl ? [a.perp.fill.pnl] : []), ...(a.perp?.fill?.fee ? [a.perp.fill.fee] : []), ...(a.moves ?? [])].map((c) => c.denom).concat(a.approval ? [a.approval.denom] : [])));
      const tokens = await labels(network, denoms);
      const liquidationsDown = liq !== null && liq.stream === null;
      return {
        ok: true,
        result: { network, items, tokens, more: streams.some((st) => !st.done) || (liq?.stream ? !liq.stream.done : false), cutoff, ...(indexDown ? { evmIndexDown: true as const } : {}), ...(liquidationsDown ? { liquidationsDown: true as const } : {}) },
      };
    } catch (e) {
      return chainFailure(e);
    }
  }

  return { lcd, evm, sourceRpc, evmIndex, erc20Token, token, tokensFor, labels, choiceTokens, pairsEntry, pairsFor, choiceFor, solanaPrices, inspectToken, chainFailure, balances, activity };
}

/** The account's address on the network's Cosmos side. */
export function cosmosAddress(network: NetworkId, account: AccountInfo): string {
  const a = account.addresses[NETWORKS[network].cosmos];
  if (!a) throw new Error(`no ${network} address for this account`);
  return a;
}

function rank(network: NetworkId, t: Token): number {
  return t.denom === NETWORKS[network].feeDenom ? 0 : t.known ? 1 : 2;
}
