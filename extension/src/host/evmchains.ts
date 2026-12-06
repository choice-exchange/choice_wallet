// The EVM chains beside Injective (chain/src/chains.ts): each one's endpoints (the user's,
// or the defaults), what the account holds there (its coin and USDC; the same 0x address on
// every chain), and their USD prices from DefiLlama on mainnet.
//
// Every chain is asked about the account's address, so each endpoint learns it, as any
// wallet's would. The prices list is the same for everyone: every chain's coin and USDC.

import {
  chainByKey,
  chainCoin,
  chainList,
  chainUsdc,
  ChainError,
  Down,
  erc20Meta,
  EvmIndex,
  EvmRpc,
  fetchLlamaPrices,
  NETWORKS,
  readEvmTxs,
  summarizeEvmTx,
  Unreachable,
  siteBudget,
  twinValues,
  usdValue,
  word,
  type AnyChain,
  type Fetch,
  type NetworkId,
} from "@choice-wallet/chain";
import type { AccountInfo, ActivityItem, Balance, ChainHoldings, Result, TokenInfo } from "@choice-wallet/ui/protocol";

import type { Store } from "./service";
import { fail, ownTurn, type Turn } from "./util";

/** A chain's endpoints as the user set them, per network and chain key. */
export type ChainEndpoints = Partial<Record<NetworkId, Record<string, string[]>>>;


export interface EvmChainsDeps {
  fetch: Fetch;
  local: Store;
  /** Whether to show USD values. */
  prices(): Promise<boolean>;
  /** "Show conversion on test networks": test coins at their mainnet twins' prices. */
  testnetPrices?(): Promise<boolean>;
  now?: () => number;
  /** Whether an account on the list still holds an address (run-2 C14). */
  owned?(address: string): Promise<boolean>;
  /** The queue every writer of the account records shares. */
  turn?: Turn;
}

/** Holdings on the chains Home isn't showing are read again after this long. */
const HELD_TTL_MS = 60_000;
/** Prices are asked again after a minute; the last ones show for 15 while the source is down. */
const PRICE_TTL_MS = 60_000;
const STALE_MS = 15 * 60_000;
const ZERO = "0x0000000000000000000000000000000000000000";
/** Rows per Activity page. */
const PAGE = 25;
/** Transactions the wallet sent on each chain, kept for its history there. */
const MAX_SENT = 100;

/** The EVM chains other than Injective's own EVM side on a network, the added ones last. */
export function evmChains(network: NetworkId): AnyChain[] {
  return chainList(network).filter((c) => c.kind === "evm");
}

export function createEvmChains(d: EvmChainsDeps) {
  const now = d.now ?? Date.now;
  const clients = new Map<string, EvmRpc>();

  /** The user's endpoints for a chain, or its defaults. */
  async function endpoints(network: NetworkId, key: string): Promise<readonly string[]> {
    const { chain_endpoints } = (await d.local.get(["chain_endpoints"])) as { chain_endpoints?: ChainEndpoints };
    const own = chain_endpoints?.[network]?.[key];
    return own && own.length > 0 ? own : (chainByKey(network, key)?.rpc ?? []);
  }

  /** The site whose endpoints a chain is read through (one it added that chainlist.org
   *  didn't list), while the user hasn't set endpoints of their own; else null. */
  async function endpointFrom(network: NetworkId, key: string): Promise<string | null> {
    const c = chainByKey(network, key);
    if (!c || !c.added || !c.rpcFrom) return null;
    const { chain_endpoints } = (await d.local.get(["chain_endpoints"])) as { chain_endpoints?: ChainEndpoints };
    return (chain_endpoints?.[network]?.[key]?.length ?? 0) > 0 ? null : c.rpcFrom;
  }

  /** A client for an EVM chain, on the user's endpoints: each must serve that chain's ID. */
  async function rpc(network: NetworkId, key: string): Promise<EvmRpc> {
    const c = chainByKey(network, key);
    if (!c || c.kind !== "evm" || c.chainId === undefined) throw new RangeError(`not an EVM chain: ${key}`);
    const urls = await endpoints(network, key);
    // Endpoints a site gave count their answers against that site's budget, not the wallet's:
    // a site holding its own server's answers can't fail the wallet's reads (run-5).
    const from = await endpointFrom(network, key);
    const id = `${c.chainId} ${urls.join(" ")} ${from ?? ""}`;
    let client = clients.get(id);
    if (!client) {
      client = new EvmRpc({ evmChainId: c.chainId }, urls, d.fetch, undefined, from ? siteBudget(from) : undefined);
      clients.set(id, client);
    }
    return client;
  }

  /** By network and the coins asked about: a chain just added is priced at once. */
  const priceCache = new Map<string, { at: number; prices: Promise<Map<string, string>> }>();
  /** The last prices DefiLlama gave, shown for up to 15 minutes while it doesn't answer. */
  let lastGood = { at: 0, prices: new Map<string, string>() };
  /** USD prices of every EVM chain's coin and USDC, by wallet key (mainnet, USD values on).
   *  Never an error: a chain without a price shows amounts alone. */
  async function prices(network: NetworkId): Promise<Map<string, string>> {
    if (network !== "mainnet" || !(await d.prices())) return new Map();
    const chains = evmChains(network).filter((c) => c.llama);
    const keys = new Map<string, string>();
    for (const c of chains) {
      if (!c.added) keys.set(`${c.llama}:${c.usdc}`, chainUsdc(c.caip2));
      if (!c.gasIsUsdc) keys.set(`${c.llama}:${ZERO}`, chainCoin(c.caip2));
    }
    const id = `${network} ${[...keys.keys()].join(",")}`;
    const hit = priceCache.get(id);
    if (hit && now() - hit.at < PRICE_TTL_MS) return hit.prices;
    const p = fetchLlamaPrices(d.fetch, [...keys.keys()]).then(
      (got) => {
        const prices = new Map([...got].map(([k, v]) => [keys.get(k)!, v]));
        lastGood = { at: now(), prices };
        return prices;
      },
      () => {
        priceCache.delete(id);
        return now() - lastGood.at < STALE_MS ? lastGood.prices : new Map<string, string>();
      },
    );
    priceCache.clear();
    priceCache.set(id, { at: now(), prices: p });
    return p;
  }

  /** The account's coin and USDC on one chain, in one batch. On Arc the coin is the USDC
   *  itself (at 18 decimals), so only the token is listed; on a chain the user added there
   *  is only the coin. */
  async function holdings(network: NetworkId, account: AccountInfo, key: string): Promise<ChainHoldings | null> {
    const c = chainByKey(network, key);
    const address = c ? account.addresses[c.caip2] : undefined;
    if (!c || c.kind !== "evm" || !address) return null;
    const coin: Balance = { denom: chainCoin(c.caip2), symbol: c.native.symbol, name: c.native.symbol, decimals: c.native.decimals, known: true, chain: c.caip2, amount: "0" };
    const usdc: Balance = { denom: chainUsdc(c.caip2), symbol: "USDC", name: "USD Coin", decimals: 6, known: true, chain: c.caip2, amount: "0" };
    try {
      const client = await rpc(network, key);
      const [native, held] = await client.batch([
        { method: "eth_getBalance", params: [address, "latest"] },
        ...(c.added ? [] : [{ method: "eth_call", params: [{ to: c.usdc, data: `0x70a08231${word(address)}` }, "latest"] }]),
      ]);
      const amount = (v: unknown) => {
        if (v instanceof ChainError || typeof v !== "string" || !/^0x[0-9a-fA-F]{1,64}$/.test(v)) throw new Error("no number");
        return BigInt(v).toString();
      };
      const list = c.added ? [{ ...coin, amount: amount(native) }] : c.gasIsUsdc ? [{ ...usdc, amount: amount(held) }] : [{ ...coin, amount: amount(native) }, { ...usdc, amount: amount(held) }];
      // On a test network with its conversion on, each at its mainnet twin's price (shown only:
      // `prices` itself, which a site's review weighs with, stays mainnet's).
      const p = network !== "mainnet" && (await d.testnetPrices?.()) ? twinValues(network, list.map((b) => b.denom), await prices("mainnet")) : await prices(network);
      return { chain: key, address, balances: list.map((b) => priced(b, p)) };
    } catch {
      return { chain: key, address, balances: c.added ? [coin] : c.gasIsUsdc ? [usdc] : [coin, usdc], down: true };
    }
  }

  const heldCache = new Map<string, { at: number; value: Promise<ChainHoldings | null> }>();
  /** Every EVM chain's holdings for the account. The chain Home shows (`fresh`) is read
   *  every time; the others at most once a minute, so a refresh doesn't ask sixteen chains. */
  async function all(network: NetworkId, account: AccountInfo, fresh?: string): Promise<ChainHoldings[]> {
    const out = await Promise.all(
      evmChains(network).map((c) => {
        const id = `${network} ${c.key} ${account.addresses[c.caip2] ?? ""}`;
        const hit = heldCache.get(id);
        if (hit && c.key !== fresh && now() - hit.at < HELD_TTL_MS) return hit.value;
        const value = holdings(network, account, c.key);
        heldCache.set(id, { at: now(), value });
        return value;
      }),
    );
    return out.filter((h): h is ChainHoldings => h !== null);
  }

  /** A transaction landed on a chain: its holdings are read again, not shown from the minute's copy. */
  function landed(network: NetworkId, key: string): void {
    for (const id of heldCache.keys()) if (id.startsWith(`${network} ${key} `)) heldCache.delete(id);
  }

  /** The user's history indexes for a chain (empty: off), or its defaults. */
  async function historyEndpoints(network: NetworkId, key: string): Promise<readonly string[]> {
    const { chain_history } = (await d.local.get(["chain_history"])) as { chain_history?: ChainEndpoints };
    return chain_history?.[network]?.[key] ?? chainByKey(network, key)?.history ?? [];
  }

  /** What the wallet sent on a chain, newest first, for its history there. */
  type Sent = Partial<Record<string, string[]>>;
  const sentKey = (network: NetworkId, key: string, address: string) => `${network} ${key} ${address.toLowerCase()}`;
  /** A send this account made on another chain, in the records' turn, while the account is
   *  still on the list. */
  function recordSent(network: NetworkId, key: string, address: string, hash: string): Promise<void> {
    return (d.turn ?? ownTurn)(async () => {
      if (d.owned && !(await d.owned(address))) return;
      const { chain_sent } = (await d.local.get(["chain_sent"])) as { chain_sent?: Sent };
      const id = sentKey(network, key, address);
      const list = [hash.toLowerCase(), ...(chain_sent?.[id] ?? []).filter((h) => h !== hash.toLowerCase())].slice(0, MAX_SENT);
      await d.local.set({ chain_sent: { ...(chain_sent ?? {}), [id]: list } });
    });
  }

  const metaCache = new Map<string, Promise<{ symbol: string; decimals: number } | null>>();
  /** A page of the account's history on an EVM chain: what its index finds (where it has
   *  one) and what the wallet sent there, each read from the chain itself. */
  async function activity(
    network: NetworkId,
    account: AccountInfo,
    key: string,
    page: number,
  ): Promise<Result<{ items: ActivityItem[]; tokens: Record<string, TokenInfo>; next: number | null; indexed: boolean; indexDown?: true }>> {
    const c = chainByKey(network, key);
    const me = c ? account.addresses[c.caip2] : undefined;
    if (!c || c.kind !== "evm" || !me) return fail("bad_request", "Not a chain this account is on.");
    if (!Number.isSafeInteger(page) || page < 1 || page > 100) return fail("bad_request", "No such page.");
    const urls = await historyEndpoints(network, key);
    let found: string[] = [];
    let done = true;
    let indexDown = false;
    if (urls.length > 0) {
      try {
        const h = await new EvmIndex(urls, d.fetch).history(me, page, PAGE);
        found = h.hashes;
        done = h.done;
      } catch (e) {
        if (!(e instanceof Down || e instanceof ChainError || e instanceof Unreachable || e instanceof RangeError)) throw e;
        indexDown = true;
      }
    }
    const { chain_sent } = (await d.local.get(["chain_sent"])) as { chain_sent?: Sent };
    const own = page === 1 ? (chain_sent?.[sentKey(network, key, me)] ?? []) : [];
    const hashes = [...new Set([...own, ...found])];
    let client: EvmRpc;
    try {
      client = await rpc(network, key);
    } catch {
      return fail("unreachable", `Couldn't reach ${c.name}.`);
    }
    let records;
    try {
      records = await readEvmTxs(client, hashes);
    } catch {
      return fail("unreachable", `Couldn't reach ${c.name}. Try again.`);
    }
    const usdc = c.added ? undefined : c.usdc.toLowerCase();
    const keys = {
      coin: chainCoin(c.caip2),
      token: (a: string) => (a.toLowerCase() === usdc ? chainUsdc(c.caip2) : `token:${c.caip2}:${a.toLowerCase()}`),
      tokenMessenger: NETWORKS[network].cctp.tokenMessenger,
      messageTransmitter: NETWORKS[network].cctp.messageTransmitter,
    };
    const all = records.map((r) => summarizeEvmTx(r, me, c.caip2, keys)).sort((a, b) => (BigInt(b.height) > BigInt(a.height) ? 1 : BigInt(b.height) < BigInt(a.height) ? -1 : 0));
    const tokens: Record<string, TokenInfo> = {
      [keys.coin]: { denom: keys.coin, symbol: c.native.symbol, name: c.native.symbol, decimals: c.native.decimals, known: true, chain: c.caip2 },
      ...(c.added ? {} : { [chainUsdc(c.caip2)]: { denom: chainUsdc(c.caip2), symbol: "USDC", name: "USD Coin", decimals: 6, known: true, chain: c.caip2 } }),
    };
    const others = [...new Set(all.flatMap((a) => a.changes.map((x) => x.denom)).filter((x) => x.startsWith("token:")))];
    await Promise.all(
      others.map(async (denom) => {
        const address = denom.split(":").pop()!;
        const id = `${c.caip2} ${address}`;
        let m = metaCache.get(id);
        if (!m) {
          m = erc20Meta(client, address).catch(() => null);
          metaCache.set(id, m);
        }
        const meta = await m;
        tokens[denom] = { denom, symbol: meta?.symbol ?? address.slice(0, 8), name: meta?.symbol ?? address, decimals: meta?.decimals ?? 0, known: false, chain: c.caip2 };
      }),
    );
    // Tokens nobody asked for, sent by someone else and only of unlisted kinds, are spam
    // more often than not: left out. So is what someone else sent that changed nothing for
    // the account: a zero-value "transfer" from or to a look-alike is address poisoning.
    const items = all.filter((a) => a.signed || a.changes.some((x) => tokens[x.denom]?.known));
    return { ok: true, result: { items: items as ActivityItem[], tokens, next: done ? null : page + 1, indexed: urls.length > 0, ...(indexDown ? { indexDown: true as const } : {}) } };
  }

  return { endpoints, endpointFrom, rpc, prices, holdings, all, landed, historyEndpoints, recordSent, activity };
}

function priced(b: Balance, prices: Map<string, string>): Balance {
  const p = prices.get(b.denom);
  return p ? { ...b, priceUsd: p, usd: usdValue(b.amount, b.decimals, p) } : b;
}
