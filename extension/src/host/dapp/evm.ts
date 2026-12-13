// Ethereum sites (EIP-1193, found through EIP-6963): accounts, the chain, reads passed to
// the user's own endpoints, and transactions and messages to sign.
//
// Each site is on one EVM chain at a time, its own (Injective's EVM side until it asks for
// another): any EVM chain the wallet lists on the network in use. Switching between them is
// the site's to make (nothing is signed by it, and every request names its chain in the
// approval window); moving the whole wallet between mainnet and the test networks asks first.

import { addedKey, boundErc20, Busy, chainByKey, chainCoin, ChainError, chainList, CHAINS, checkAddedChain, copiedChainName, chainUsdc, erc20Meta, evmDenom, increasedId, isObject, knownTokens, MIN_GAS_PRICE, NETWORKS, positionOwner, SEAPORT, siteBudget, TooLarge, Unconfirmed, Unreachable, type AnyChain, type EvmRpc, type NetworkId } from "@choice-wallet/chain";
import type { AccountInfo, NewChain, TokenInfo } from "@choice-wallet/ui/protocol";

import { cleanName } from "../addedchains";
import { MAX_DETAILS, PERMIT2, permitsOf } from "../permit2";
import { cancelAllState, seaportOrder, seaportTokenGives, unkept as seaportUnkept } from "../seaport";
import { CHAIN_DISCONNECTED, INVALID_PARAMS, MAX_ARBITRARY, MAX_TYPED, no, quantity, UNAUTHORIZED, UNRECOGNIZED_CHAIN, UNSUPPORTED, type DappReply, type Named, type SiteCore } from "./shared";

/** The least base-unit amount worth a dollar at `price` (USD per whole token, as a decimal
 *  string), rounded up; null without a usable price. */
export function dollar(price: string | undefined, decimals: number): string | null {
  if (typeof price !== "string") return null;
  let p = price.trim();
  if (/e/i.test(p)) {
    const n = Number(p);
    if (!Number.isFinite(n) || n <= 0) return null;
    p = n.toFixed(20);
  }
  const m = /^([0-9]{1,30})(?:\.([0-9]{1,40}))?$/.exec(p);
  if (!m || !Number.isInteger(decimals) || decimals < 0 || decimals > 36) return null;
  const frac = m[2] ?? "";
  const num = BigInt(m[1]! + frac);
  if (num === 0n) return null;
  const n = 10n ** BigInt(decimals) * 10n ** BigInt(frac.length);
  return ((n + num - 1n) / num).toString();
}

/** keccak256("Transfer(address,address,uint256)"): ERC20 and ERC-721 transfers. */
const TRANSFER_TOPIC = "0xddf252ad1be2c89b69c2b068fc378daa952ba7f163c4a11628f55a4df523b3ef";
/** The address eth_simulateV1's transfer tracing logs coin moves from. */
const NATIVE_MOVES = "0xeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeee";
/** Where Arc logs every move of its coin (USDC) as a Transfer at the coin's 18 decimals: a
 *  native send, a call's value, its ERC20 face's transfers, mints and burns (Arc's "USDC
 *  system events"). No contract can log from it. */
const COIN_EMITTER = "0xfffffffffffffffffffffffffffffffffffffffe";
/** keccak256("TransferSingle(address,address,address,uint256,uint256)"): ERC-1155. */
const TRANSFER_SINGLE = "0xc3d58168c5ae7397731d063d5bbf3d657854427343f4c083240f7aacaa2d0f62";
/** keccak256("TransferBatch(address,address,address,uint256[],uint256[])"): ERC-1155. */
const TRANSFER_BATCH = "0x4a39dc06d4c0dbc64b70af90fd698a233a518aa5d07e595d983b8c0526c8f7fb";
/** ERC-6909 `Transfer(address caller, address indexed sender, address indexed receiver,
 *  uint256 indexed id, uint256 amount)`: a multi-token's move (Uniswap v4's PoolManager
 *  claims, say). Read as an ERC-1155 move is (run-6: dropped, so the review said "No balance
 *  changes" while the account's tokens left). */
const ERC6909_TRANSFER = "0x1b3d7edb2e9c0b0e7c525b20aaaef0f5940d2ed71663c7d39266ecafac728859";
/** ERC-6909 `OperatorSet(owner, spender, approved)` and `Approval(owner, spender, id,
 *  amount)`: a standing permission the wallet doesn't read. One the account gives marks the
 *  simulation only partly read. */
const ERC6909_OPERATOR_SET = "0xceb576d9f15e4e200fdb5096d64d5dfd667e16def20c1eefd14256d8e3faa267";
const ERC6909_APPROVAL = "0xb3fd5071835887567a0671151121894ddccc2842f1d10bedad13e0d17cace9a7";
const MAX_SIMULATED_LOGS = 512;
/** The most moves read from one simulation (an ERC-1155 batch log holds up to 256): past it,
 *  the rest aren't read, and the simulation is only part of what it moves (run-5). */
const MAX_SIMULATED_MOVES = 4096;
export type EvmMove = { token: string; from: string; to: string; amount: string; nft: boolean; id?: string };
/** A simulation as read: its moves, and whether that is all of them; or why it didn't run
 *  (`reverted`: the call itself failed in it). */
/** `unread`: the simulation ran, or may have, and its answer couldn't be read (too large, garbled,
 *  or the node's error): a site's request can cause that, so it is graded as a call nothing shows. */
type Simulated = { moves: EvmMove[]; partial: boolean } | { failed: string; reverted: boolean; unread?: boolean };

/** The words of a log's data, or null when it isn't whole 32-byte words. */
function words(data: unknown): bigint[] | null {
  if (typeof data !== "string" || !/^0x([0-9a-fA-F]{64})*$/.test(data)) return null;
  const out: bigint[] = [];
  for (let i = 2; i < data.length; i += 64) out.push(BigInt(`0x${data.slice(i, i + 64)}`));
  return out;
}

/** TransferBatch's data, abi.encode(uint256[] ids, uint256[] values), as [id, value] pairs. */
function batchPairs(data: unknown): [bigint, bigint][] | null {
  const w = words(data);
  if (!w || w.length < 4) return null;
  const at = (offset: bigint) => (offset % 32n === 0n && offset / 32n < BigInt(w.length) ? Number(offset / 32n) : null);
  const [i, v] = [at(w[0]!), at(w[1]!)];
  if (i === null || v === null) return null;
  const [n, m] = [w[i]!, w[v]!];
  if (n !== m || n > 256n || i + 1 + Number(n) > w.length || v + 1 + Number(m) > w.length) return null;
  return Array.from({ length: Number(n) }, (_, k) => [w[i + 1 + k]!, w[v + 1 + k]!]);
}

/** An https URL that parses, with a host: a site's "https://" alone would leave the window
 *  that names its endpoints unable to draw. */
function isHttpsUrl(u: string): boolean {
  try {
    const url = new URL(u);
    return url.protocol === "https:" && url.hostname !== "";
  } catch {
    return false;
  }
}

/** Read-only JSON-RPC methods passed to the user's own EVM endpoints. */
const READS = new Set([
  "eth_blockNumber",
  "eth_call",
  "eth_estimateGas",
  "eth_feeHistory",
  "eth_gasPrice",
  "eth_getBalance",
  "eth_getBlockByHash",
  "eth_getBlockByNumber",
  "eth_getCode",
  "eth_getLogs",
  "eth_getStorageAt",
  "eth_getTransactionByHash",
  "eth_getTransactionCount",
  "eth_getTransactionReceipt",
  "eth_maxPriorityFeePerGas",
  "eth_syncing",
  "web3_clientVersion",
]);

/** Methods that would sign something the wallet can't show (raw hashes, old typed data). */
const REFUSED: Record<string, string> = {
  eth_sign: "eth_sign signs a raw hash, which can't be shown. Use personal_sign or eth_signTypedData_v4.",
  eth_signTransaction: "Signing without sending isn't supported. Use eth_sendTransaction.",
  eth_signTypedData: "Use eth_signTypedData_v4.",
  eth_signTypedData_v1: "Use eth_signTypedData_v4.",
  eth_signTypedData_v3: "Use eth_signTypedData_v4.",
};

/** The spender an approve-family call names (approve, increaseAllowance, increaseApproval,
 *  approveAndCall), lowercase, or null for any other call. */
function approvedSpender(data: string): string | null {
  if (!["0x095ea7b3", "0x39509351", "0xd73dd623", "0x3177029f", "0xcae9ca51"].includes(data.slice(0, 10)) || data.length < 10 + 128) return null;
  const w = data.slice(10, 74);
  return /^0{24}[0-9a-f]{40}$/.test(w) ? `0x${w.slice(24)}` : null;
}

/** Fungible-token calls the rules weigh against what the account holds of the token: the
 *  approve family, transfer, transferFrom and their ERC-677 / ERC-1363 forms. */
const FUNGIBLE_CALLS: ReadonlySet<string> = new Set(["0x095ea7b3", "0x39509351", "0xd73dd623", "0x3177029f", "0xcae9ca51", "0xa9059cbb", "0x23b872dd", "0x1296ee62", "0x4000aea0", "0xd8fbe994", "0xc1d34b89"]);

/** Gas a dapp's EVM transaction may use, at most (Injective charges the whole limit). */
const EVM_MAX_GAS = 10_000_000n;

/** A simulation's moves with a USDC-gas chain's coin (Arc's) as the one balance it is. The
 *  simulation names it three ways: the system emitter's Transfer logs, its ERC20 face's
 *  (0x3600…, 6 decimals) and eth_simulateV1's transfer tracing. Netted apart, one move could
 *  count twice, or a drain pulled through the face and passed on as the coin not be seen as
 *  passed on (run-8's deferred Arc unit). Each emitter log is one move of the coin; a face log
 *  or a traced move that twins one (same from, to and amount at the coin's decimals) is that
 *  move again, and one without a twin is a move of its own, at the coin's decimals. Other
 *  chains' moves are as read. */
export function oneCoin(moves: readonly EvmMove[], chain: AnyChain): EvmMove[] {
  if (chain.added || !chain.gasIsUsdc || !chain.usdc) return [...moves];
  const face = chain.usdc.toLowerCase();
  const scale = 10n ** BigInt(chain.native.decimals - 6);
  const key = (m: EvmMove, amount: bigint) => `${m.from} ${m.to} ${amount}`;
  const logged = new Map<string, number>();
  for (const m of moves) if (m.token === COIN_EMITTER && !m.nft) logged.set(key(m, BigInt(m.amount)), (logged.get(key(m, BigInt(m.amount))) ?? 0) + 1);
  // A face log and a traced move may each twin the same emitter log.
  const [faceLeft, tracedLeft] = [new Map(logged), new Map(logged)];
  const twin = (left: Map<string, number>, k: string) => {
    const n = left.get(k) ?? 0;
    if (n > 0) left.set(k, n - 1);
    return n > 0;
  };
  return moves.flatMap((m): EvmMove[] => {
    if (m.nft) return [m];
    if (m.token === COIN_EMITTER) return [{ ...m, token: "native" }];
    if (m.token === face) {
      const amount = BigInt(m.amount) * scale;
      return twin(faceLeft, key(m, amount)) ? [] : [{ ...m, token: "native", amount: amount.toString() }];
    }
    if (m.token === "native") return twin(tracedLeft, key(m, BigInt(m.amount))) ? [] : [m];
    return [m];
  });
}

/** The dollar floors of an EVM chain other than Injective's, from the wallet's prices by key:
 *  its coin (`native`) and, on a built-in chain, its USDC. On a chain whose coin is USDC
 *  (Arc) the coin is priced as the USDC it is, at the coin's decimals (run-8: it had no price,
 *  so a sliver of it back kept a drain amber). */
export function chainFloors(chain: AnyChain, prices: ReadonlyMap<string, string>): Record<string, string> {
  const out: Record<string, string> = {};
  const usdcPrice = prices.get(chainUsdc(chain.caip2));
  const coin = dollar(chain.gasIsUsdc ? usdcPrice : prices.get(chainCoin(chain.caip2)), chain.native.decimals);
  if (coin) out["native"] = coin;
  if (!chain.added && chain.usdc) {
    const usdc = dollar(usdcPrice, 6);
    if (usdc) out[chain.usdc.toLowerCase()] = usdc;
  }
  return out;
}

/** The most tokens of a Seaport order checked for being NFT collections (`nftCollections`). */
const MAX_NFT_CHECKS = 16;
/** How long a price floor read before stands in while prices can't be read (`priceFloors`):
 *  a dollar's worth, which a week's price moves barely shift. */
const FLOORS_KEPT_MS = 7 * 24 * 3_600_000;
/** A floor read again unchanged is written back at most this often. */
const FLOORS_WRITE_MS = 3_600_000;

export function createEvmSite(core: SiteCore) {
  const { h, isConnected, connect, ask, sign, disconnect, inGrantTurn, metered } = core;

  /** The EVM chain a site is on, on this network: a connected site's own pick, Injective's
   *  EVM side otherwise. The pick is part of the grant: a site without one is served as one
   *  that never connected (run-2 C9), and so is one listed on a phishing blocklist since it
   *  connected (run-8: its pick waits with its grant, in case the listing ends). */
  async function siteChain(origin: string, network: NetworkId): Promise<AnyChain> {
    const injective = chainByKey(network, "injective")!;
    // One read for both: the grant and the pick.
    const { connections, site_chains } = (await h.local.get(["connections", "site_chains"])) as { connections?: Record<string, unknown>; site_chains?: Record<string, Partial<Record<NetworkId, string>>> };
    if (!connections || !Object.hasOwn(connections, origin)) return injective;
    if (!(await isConnected(origin))) return injective;
    const c = chainByKey(network, site_chains?.[origin]?.[network]);
    return c && c.kind !== "solana" ? c : injective;
  }

  /** Picks are saved in the grants' turn, one at a time, each on the map as it is then (two
   *  sites switching at once both keep theirs), and only while the site still has its
   *  grant: a switch that passed the check before a disconnect saves nothing after it. */
  function setSiteChain(origin: string, network: NetworkId, key: string): Promise<void> {
    return inGrantTurn(async () => {
      if (!(await isConnected(origin))) return;
      const { site_chains } = (await h.local.get(["site_chains"])) as { site_chains?: Record<string, Partial<Record<NetworkId, string>>> };
      await h.local.set({ site_chains: { ...(site_chains ?? {}), [origin]: { ...(site_chains?.[origin] ?? {}), [network]: key } } });
    });
  }

  /** A client for a site's chain, on the user's endpoints. */
  const rpcFor = (network: NetworkId, c: AnyChain): Promise<EvmRpc> => (c.kind === "injective" ? h.sender.evm(network) : h.sender.chainRpc(network, c.key));

  /** The client a site's own reads go through: the same endpoints, with what they answer
   *  counted against that site's budget, so a site holding many answers can't fail the
   *  wallet's own reads or drop a review's simulation (run-5). */
  const readers = new Map<string, EvmRpc>();
  async function readerFor(origin: string, network: NetworkId, c: AnyChain): Promise<EvmRpc> {
    const base = await rpcFor(network, c);
    const key = `${origin} ${base.network.evmChainId} ${base.pool.urls.join(" ")}`;
    let r = readers.get(key);
    if (!r) {
      if (readers.size >= 64) readers.delete(readers.keys().next().value!);
      r = base.withBudget(siteBudget(origin));
      readers.set(key, r);
    }
    return r;
  }

  /** The EVM accounts a site sees: the account while connected and unlocked, else none. */
  async function evmAccounts(origin: string): Promise<string[]> {
    if (!(await isConnected(origin))) return [];
    const u = await h.unlocked();
    const network = await h.network();
    const a = u?.account.addresses[(await siteChain(origin, network)).caip2];
    return a ? [a.toLowerCase()] : [];
  }

  /** The wallet's chain (and network) a chain ID names, if it's one of its EVM chains. */
  function chainOfId(chainId: unknown): { network: NetworkId; chain: AnyChain } | null {
    if (typeof chainId !== "string" || !/^0x[0-9a-fA-F]{1,16}$/.test(chainId)) return null;
    const n = Number(BigInt(chainId));
    for (const network of ["mainnet", "testnet"] as NetworkId[]) {
      const c = chainList(network).find((x) => x.kind !== "solana" && x.chainId === n);
      if (c) return { network, chain: c };
    }
    return null;
  }

  async function switchTo(origin: string, chainId: unknown): Promise<DappReply> {
    // A site without a grant hears only that, whatever chain it names: which chains the user
    // added is the wallet's state, as the account is.
    if (!(await isConnected(origin))) return no(UNAUTHORIZED, "Connect first.");
    const to = chainOfId(chainId);
    if (!to) {
      // The built-in chains only: the ones the user added name the apps they use.
      const names = CHAINS.mainnet.filter((c) => c.kind !== "solana").map((c) => `${c.name} (${c.chainId})`);
      return no(UNRECOGNIZED_CHAIN, `Choice Wallet doesn't know that chain. It has ${names.join(", ")}, and their test networks.`);
    }
    const net = await h.network();
    if (to.network === net) {
      await setSiteChain(origin, net, to.chain.key);
      h.notify();
      return { result: null };
    }
    return ask(
      {
        approve: async () => {
          await h.setNetwork(to.network);
          await setSiteChain(origin, to.network, to.chain.key);
          h.notify();
          return { result: null };
        },
      },
      { origin, network: net, kind: "switch", to: to.network, toChain: to.chain.key },
    );
  }

  /** A site asks to add a chain the wallet doesn't have (EIP-3085). The user sees it as it
   *  would be added: chainlist.org's details where the list has the chain (the site's name
   *  shown beside them if it differs), the site's otherwise, on the network in use. Approved,
   *  it joins the list once its endpoints answer as its chain ID, and the site moves to it.
   *  The site's icon is never used. */
  async function addChain(origin: string, p: Record<string, unknown>): Promise<DappReply> {
    if (!(await isConnected(origin))) return no(UNAUTHORIZED, "Connect first.");
    const id = p["chainId"];
    if (typeof id !== "string" || !/^0x[0-9a-fA-F]{1,16}$/.test(id)) return no(INVALID_PARAMS, "chainId must be a hex number.");
    const chainId = Number(BigInt(id));
    const coin = isObject(p["nativeCurrency"]) ? p["nativeCurrency"] : {};
    // The vault reads amounts at 18 decimals on an added chain: another count would show
    // the wrong amounts.
    if (coin["decimals"] !== 18) return no(INVALID_PARAMS, "Choice Wallet adds chains whose coin has 18 decimals.");
    const strings = (v: unknown) => (Array.isArray(v) ? v.filter((u): u is string => typeof u === "string") : []);
    const siteName = typeof p["chainName"] === "string" ? cleanName(p["chainName"]) : "";
    const listed = await h.chains.listed(chainId);
    if (listed && listed.decimals !== 18) return no(INVALID_PARAMS, "Choice Wallet adds chains whose coin has 18 decimals.");
    const net = await h.network();
    const siteExplorer = strings(p["blockExplorerUrls"]).find(isHttpsUrl);
    const chain: NewChain = listed
      ? { chainId, name: listed.name, symbol: listed.symbol, rpc: listed.rpc.slice(0, 4), ...(listed.explorer ? { explorer: listed.explorer } : {}), testnet: listed.testnet }
      : {
          chainId,
          name: siteName,
          symbol: typeof coin["symbol"] === "string" ? coin["symbol"] : "",
          rpc: strings(p["rpcUrls"]).filter(isHttpsUrl).slice(0, 4),
          ...(siteExplorer ? { explorer: siteExplorer } : {}),
          testnet: net === "testnet",
        };
    const why = checkAddedChain(chain);
    if (why) return no(INVALID_PARAMS, why);
    if (chain.rpc.length === 0) return no(INVALID_PARAMS, "rpcUrls needs an https endpoint.");
    if (!listed) {
      // The site names a chain the list doesn't have: never after one of the wallet's own
      // (an "Ethereum" with its own chain ID), and in plain letters, so no look-alike.
      const copied = copiedChainName(chain.name);
      if (copied) return no(INVALID_PARAMS, `${copied} is on the wallet's list already, with its own chain ID.`);
      if (!/^[A-Za-z0-9 .()'_-]+$/.test(chain.name)) return no(INVALID_PARAMS, "chainName must be plain letters and numbers.");
    }
    const to: NetworkId = chain.testnet ? "testnet" : "mainnet";
    return ask(
      {
        check: async () => {
          // Endpoints the site gave are remembered as its: every review through them says so.
          const r = await h.chains.add(listed ? chain : { ...chain, rpcFrom: origin });
          return r.ok || r.error.code === "exists" ? { ok: true, result: null } : r;
        },
        approve: async () => {
          if (to !== net) await h.setNetwork(to);
          await setSiteChain(origin, to, addedKey(chainId));
          h.notify();
          return { result: null };
        },
      },
      { origin, network: net, kind: "add_chain", chain, ...(listed ? { listed } : {}), ...(listed && siteName && siteName.toLowerCase() !== listed.name.toLowerCase() ? { siteName } : {}) },
    );
  }

  /** The dapp's transaction with the wallet's own nonce, gas and fees. Injective charges
   *  gas limit × max fee per gas, so the wallet sets both and ignores the dapp's. An
   *  estimate that fails stops the request: a failing tx on Injective still pays its whole
   *  gas limit. */
  async function fillEvmTx(network: NetworkId, chain: AnyChain, from: string, tx: Record<string, unknown>) {
    const rpc = await rpcFor(network, chain);
    const hexOr = (v: unknown, what: string, fallback: string) => {
      if (v === undefined || v === null) return fallback;
      if (typeof v !== "string" || !/^0x[0-9a-fA-F]*$/.test(v)) throw new RangeError(`${what} must be hex`);
      return v;
    };
    const v = hexOr(tx["value"], "value", "0x0");
    const value = BigInt(v === "0x" ? "0x0" : v);
    const data = hexOr(tx["data"] ?? tx["input"], "data", "0x").toLowerCase();
    if (data.length % 2 !== 0) throw new RangeError("data must be whole bytes");
    if (typeof tx["to"] !== "string") throw new RangeError("contract creation isn't supported");
    const to = tx["to"].toLowerCase();
    const [nonce, block, tip, held] = await rpc.batch([
      { method: "eth_getTransactionCount", params: [from, "pending"] },
      { method: "eth_getBlockByNumber", params: ["latest", false] },
      { method: "eth_maxPriorityFeePerGas", params: [] },
      { method: "eth_getBalance", params: [from, "latest"] },
    ]);
    const q = (v: unknown, what: string): bigint => {
      if (typeof v !== "string" || !/^0x[0-9a-fA-F]{1,64}$/.test(v)) throw new ChainError(-1, `the node returned no ${what}`);
      return BigInt(v);
    };
    const tipped = typeof tip === "string" ? q(tip, "tip") : 0n;
    let maxFee: bigint;
    let priority: bigint;
    if (chain.kind === "injective") {
      // Injective charges gas limit × max fee per gas: the price is kept near the floor.
      const base = isObject(block) ? q(block["baseFeePerGas"], "base fee") : MIN_GAS_PRICE;
      const baseFee = base < MIN_GAS_PRICE ? MIN_GAS_PRICE : base > MIN_GAS_PRICE * 1000n ? MIN_GAS_PRICE * 1000n : base;
      priority = tipped > baseFee ? baseFee : tipped;
      maxFee = baseFee + priority;
    } else {
      // Elsewhere what is used is paid: room for the base fee to double, plus the tip.
      const base = isObject(block) ? q(block["baseFeePerGas"], "base fee") : 0n;
      priority = tipped;
      maxFee = base * 2n + priority;
    }
    const call = { from, to, value: quantity(value), data };
    const used = q(await rpc.call("eth_estimateGas", [call]), "gas estimate");
    let gas = (used * 12n) / 10n + 1n;
    if (gas < 21_000n) gas = 21_000n;
    if (gas > EVM_MAX_GAS) throw new ChainError(-1, "The gas estimate looks wrong. Try another endpoint.");
    return {
      tx: {
        type: "0x2",
        chainId: quantity(BigInt(chain.chainId!)),
        from,
        to,
        value: quantity(value),
        data,
        nonce: quantity(q(nonce, "nonce")),
        gas: quantity(gas),
        maxFeePerGas: quantity(maxFee),
        maxPriorityFeePerGas: quantity(priority),
      },
      held: typeof held === "string" ? q(held, "balance") : null,
      checkedBy: new URL(rpc.pool.current).host,
    };
  }

  /** What a site's transaction would move, from the user's own node: eth_simulateV1 with
   *  transfer tracing gives every ERC20, ERC-721 and ERC-1155 transfer log and every coin move.
   *  Null only when the node doesn't simulate at all (no eth_simulateV1): the review then says
   *  nothing about it. A call that fails in it, a node that can't be reached or an answer that
   *  can't be read is a failed simulation, shown as one (run-5). Partial when there were more
   *  logs than are read, or a transfer log naming the account didn't parse: the moves are then
   *  not all it does, and are never shown as all (run-4). */
  async function simulateMoves(rpc: EvmRpc, tx: { from: string; to: string; value: string; data: string }): Promise<Simulated | null> {
    const unreadable = { failed: "The node's simulation couldn't be read.", reverted: false, unread: true };
    try {
      // The node giving up on it (a time limit, -32603) is an unread simulation, as any other
      // node error a site's call can cause: not the network down (run-8 NV11).
      const out = await rpc.call("eth_simulateV1", [{ blockStateCalls: [{ calls: [{ from: tx.from, to: tx.to, value: tx.value, data: tx.data }] }], traceTransfers: true }, "latest"], { nodeErrors: true });
      const block = Array.isArray(out) && isObject(out[0]) ? out[0] : null;
      const call = block && Array.isArray(block["calls"]) && isObject(block["calls"][0]) ? block["calls"][0] : null;
      if (!call) return unreadable;
      if (call["status"] === "0x0") {
        const why = isObject(call["error"]) && typeof call["error"]["message"] === "string" ? call["error"]["message"].slice(0, 160) : "";
        return { failed: why ? `It fails: ${why}` : "It fails.", reverted: true };
      }
      if (call["status"] !== "0x1" || !Array.isArray(call["logs"])) return unreadable;
      const address = (t: unknown) => (typeof t === "string" && /^0x0{24}[0-9a-fA-F]{40}$/.test(t) ? `0x${t.slice(26).toLowerCase()}` : null);
      const me = `0x${"0".repeat(24)}${tx.from.slice(2).toLowerCase()}`;
      const moves: EvmMove[] = [];
      let partial = call["logs"].length > MAX_SIMULATED_LOGS;
      for (const log of call["logs"].slice(0, MAX_SIMULATED_LOGS)) {
        if (!isObject(log) || !Array.isArray(log["topics"])) continue;
        const topics = log["topics"].map((t) => String(t).toLowerCase());
        const kind = topics[0];
        if (kind === ERC6909_OPERATOR_SET || kind === ERC6909_APPROVAL) {
          // Its data is the approval or the amount: a revoke (0) gives nothing.
          const w = words(log["data"]);
          if (topics[1] === me && !(w && w.length === 1 && w[0] === 0n)) partial = true;
          continue;
        }
        if (kind !== TRANSFER_TOPIC && kind !== TRANSFER_SINGLE && kind !== TRANSFER_BATCH && kind !== ERC6909_TRANSFER) continue;
        // A transfer log that names the account but can't be read means the moves aren't all:
        // in a topic, or in its data (run-8: a Transfer with nothing indexed puts from and to
        // there, and was dropped as if it moved nothing). Only Transfer-family logs get here,
        // so a router's event naming the recipient doesn't mark every swap.
        const unread = () => {
          if (topics.slice(1).includes(me) || (words(log["data"]) ?? []).some((w) => w === BigInt(me))) partial = true;
        };
        const token = typeof log["address"] === "string" && /^0x[0-9a-fA-F]{40}$/.test(log["address"]) ? log["address"].toLowerCase() : null;
        if (!token) {
          unread();
          continue;
        }
        if (kind === TRANSFER_TOPIC) {
          const [from, to] = [address(topics[1]), address(topics[2])];
          const nft = topics.length === 4;
          const data = log["data"];
          if (!from || !to || (!nft && !(typeof data === "string" && /^0x[0-9a-fA-F]{1,64}$/.test(data))) || (nft && !/^0x[0-9a-f]{64}$/.test(topics[3]!))) {
            unread();
            continue;
          }
          moves.push({ token: token === NATIVE_MOVES ? "native" : token, from, to, amount: nft ? "1" : BigInt(data as string).toString(), nft, ...(nft ? { id: BigInt(topics[3]!).toString() } : {}) });
          continue;
        }
        // ERC-6909: topics are [kind, sender, receiver, id]; the data is [caller, amount].
        if (kind === ERC6909_TRANSFER) {
          const [from, to] = [address(topics[1]), address(topics[2])];
          const w = words(log["data"]);
          if (!from || !to || topics.length !== 4 || !/^0x[0-9a-f]{64}$/.test(topics[3]!) || !w || w.length !== 2) {
            unread();
            continue;
          }
          moves.push({ token, from, to, amount: w[1]!.toString(), nft: true, id: BigInt(topics[3]!).toString() });
          continue;
        }
        // ERC-1155: topics are [kind, operator, from, to].
        const [from, to] = [address(topics[2]), address(topics[3])];
        const pairs = kind === TRANSFER_SINGLE ? (([w]) => (w && w.length === 2 ? [[w[0]!, w[1]!] as [bigint, bigint]] : null))([words(log["data"])]) : batchPairs(log["data"]);
        if (!from || !to || topics.length !== 4 || !pairs) {
          unread();
          continue;
        }
        for (const [id, amount] of pairs) moves.push({ token, from, to, amount: amount.toString(), nft: true, id: id.toString() });
      }
      if (moves.length > MAX_SIMULATED_MOVES) return { moves: moves.slice(0, MAX_SIMULATED_MOVES), partial: true };
      return { moves, partial };
    } catch (e) {
      // A node without the method answers so; any other refusal is the simulation failing.
      if (e instanceof ChainError && (e.code === -32601 || (/eth_simulateV1/i.test(e.message) && /does not exist|not (found|supported|available)/i.test(e.message)))) return null;
      // Bad parameters are the wallet's request, not the site's; any other node error (a
      // time limit, say) a site's call can cause (run-6).
      if (e instanceof ChainError) return { failed: "The node couldn't simulate it.", reverted: false, ...(e.code === -32602 ? {} : { unread: true }) };
      if (e instanceof TooLarge) return { failed: "The simulation moves more than the wallet can read.", reverted: false, unread: true };
      // The site's own read budget full: its requests did that, not the network.
      if (e instanceof Busy) return { failed: "The site is asking the wallet to read too much at once.", reverted: false, unread: true };
      // An endpoint that refused it (a rate limit, whatever its answer's form) is the request's
      // doing, which the site's own requests can cause, as with -32005: unread (run-10).
      if (e instanceof Unreachable) return e.refused ? { failed: "The node refused to simulate it.", reverted: false, unread: true } : { failed: "Couldn't reach the network to simulate it.", reverted: false };
      if (e instanceof SyntaxError || e instanceof RangeError) return unreadable;
      throw e;
    }
  }

  /** What the account gains and loses, by token, and each NFT it gives or gets, for the
   *  review's simulation block (`nft:<collection>:<id>` for an NFT). */
  function changesOf(moves: readonly EvmMove[], me: string, coin: string): { denom: string; amount: string }[] {
    const net = new Map<string, bigint>();
    for (const m of moves) {
      if (m.from === m.to) continue;
      const denom = m.nft ? `nft:${m.token}:${m.id ?? "?"}` : m.token === "native" ? coin : evmDenom(m.token);
      if (m.to === me) net.set(denom, (net.get(denom) ?? 0n) + BigInt(m.amount));
      if (m.from === me) net.set(denom, (net.get(denom) ?? 0n) - BigInt(m.amount));
    }
    return [...net].filter(([, a]) => a !== 0n).map(([denom, a]) => ({ denom, amount: a.toString() }));
  }

  /** On another EVM chain than Injective's: what the review shows amounts in (its coin, its
   *  USDC, the token a call is to) and what the rules weigh them against. */
  async function elsewhere(network: NetworkId, chain: AnyChain, rpc: EvmRpc, to: string | null, held: bigint | null) {
    const coin = `native:${chain.caip2}`;
    const usdc = `usdc:${chain.caip2}`;
    const tokens: Record<string, TokenInfo> = {
      [coin]: { denom: coin, symbol: chain.native.symbol, name: chain.native.symbol, decimals: chain.native.decimals, known: true, chain: chain.caip2 },
      ...(chain.added ? {} : { [usdc]: { denom: usdc, symbol: "USDC", name: "USD Coin", decimals: 6, known: true, chain: chain.caip2 } }),
    };
    if (to && (chain.added || to.toLowerCase() !== chain.usdc.toLowerCase())) {
      const meta = await erc20Meta(rpc, to).catch(() => null);
      if (meta) tokens[evmDenom(to)] = { denom: evmDenom(to), symbol: meta.symbol, name: meta.symbol, decimals: meta.decimals, known: false, chain: chain.caip2 };
    }
    const from = chain.added ? await h.sender.endpointFrom(network, chain.key) : null;
    const usdcKnown = !chain.added && chain.usdc ? chain.usdc.toLowerCase() : null;
    return {
      tokens,
      context: {
        balances: held === null ? {} : { native: held.toString() },
        // Unread, weighed as unknown (run-8 NV12).
        ...(held === null ? { balances_unread: ["native"] } : {}),
        symbols: { native: chain.native.symbol, ...(usdcKnown ? { [usdcKnown]: "USDC" } : {}) },
        ...(usdcKnown ? { decimals: { [usdcKnown]: 6 } } : {}),
        ...(from ? { endpoint_from: from } : {}),
      },
    };
  }

  /** What a signature review names amounts in, for the chain the signature is bound to: its
   *  coin, and the ERC20s the wallet lists there, by address. A token not named is unlisted, so
   *  a Seaport order paying it counts as nothing. On another chain than Injective's, Injective's
   *  coin and balances say nothing about the signature (run-4). */
  function signatureContext(network: NetworkId, chain: AnyChain): { context?: Record<string, unknown>; extra?: Record<string, unknown> } {
    const symbols: Record<string, string> = { native: chain.native.symbol };
    // And their decimals, so a price reads in whole tokens (run-5).
    const decimals: Record<string, number> = {};
    if (chain.kind === "injective") {
      for (const t of knownTokens(network)) {
        const a = boundErc20(network, t.denom);
        if (a && !/^0x0{40}$/i.test(a)) {
          symbols[a.toLowerCase()] = t.symbol;
          decimals[a.toLowerCase()] = t.decimals;
        }
      }
      return { extra: { symbols: { ...symbols, inj: "INJ" }, decimals } };
    }
    if (!chain.added && chain.usdc) {
      symbols[chain.usdc.toLowerCase()] = "USDC";
      decimals[chain.usdc.toLowerCase()] = 6;
    }
    return { context: { balances: {}, symbols, decimals } };
  }

  /** Which of `tokens` say they are ERC-721 collections (ERC-165) on the user's node; one it
   *  doesn't answer for is left out. */
  async function nftCollections(network: NetworkId, chain: AnyChain, tokens: string[]): Promise<string[]> {
    if (tokens.length === 0) return [];
    try {
      const rpc = await rpcFor(network, chain);
      // supportsInterface(0x80ac58cd), ERC-721's interface ID.
      const data = `0x01ffc9a7${"80ac58cd".padEnd(64, "0")}`;
      const got = await rpc.batch(tokens.map((to) => ({ method: "eth_call", params: [{ to, data }, "latest"] })));
      return tokens.filter((_, i) => typeof got[i] === "string" && /^0x0*1$/.test(got[i] as string));
    } catch (e) {
      if (!(e instanceof Unreachable || e instanceof ChainError)) throw e;
      return [];
    }
  }

  /** The least amount of the chain's coin and each listed token that is a dollar's worth at
   *  the price the wallet has (Choice's on Injective, DefiLlama's elsewhere), by the keys
   *  `symbols` uses: under it a Seaport order's payment counts as nothing (run-5). A token
   *  without a price has no floor here; the rules still count a millionth of one as nothing.
   *  A floor read before stands for up to `FLOORS_KEPT_MS` while its price can't be read now:
   *  a site whose own requests make the price source refuse the user would otherwise take the
   *  floors off its own review (run-10). */
  async function priceFloors(network: NetworkId, chain: AnyChain): Promise<Record<string, string>> {
    return keptFloors(`${network} ${chain.caip2}`, await freshFloors(network, chain));
  }

  /** `fresh` with each floor it lacks taken from those kept for `id`; what it has is kept. */
  async function keptFloors(id: string, fresh: Record<string, string>): Promise<Record<string, string>> {
    const now = Date.now();
    try {
      const all = ((await h.local.get(["cache_price_floors"]))["cache_price_floors"] ?? {}) as Record<string, Record<string, [string, number]>>;
      const kept = isObject(all[id]) ? all[id] : {};
      const out: Record<string, string> = {};
      const next: Record<string, [string, number]> = {};
      for (const [key, v] of Object.entries(kept)) {
        if (Array.isArray(v) && typeof v[0] === "string" && /^[0-9]{1,80}$/.test(v[0]) && typeof v[1] === "number" && now - v[1] < FLOORS_KEPT_MS) {
          out[key] = v[0];
          next[key] = v;
        }
      }
      let changed = false;
      for (const [key, floor] of Object.entries(fresh)) {
        out[key] = floor;
        if (next[key]?.[0] !== floor || now - next[key]![1] > FLOORS_WRITE_MS) changed = true;
        next[key] = [floor, now];
      }
      if (changed) await h.local.set({ cache_price_floors: { ...all, [id]: next } });
      return out;
    } catch {
      return fresh;
    }
  }

  async function freshFloors(network: NetworkId, chain: AnyChain): Promise<Record<string, string>> {
    const out: Record<string, string> = {};
    try {
      if (chain.kind === "injective") {
        const listed = knownTokens(network).flatMap((t) => {
          const a = boundErc20(network, t.denom);
          return a && !/^0x0{40}$/i.test(a) ? [{ denom: t.denom, key: a.toLowerCase(), decimals: t.decimals }] : [];
        });
        const net = NETWORKS[network];
        const priced = await h.sender.tokensFor(network, [net.feeDenom, ...listed.map((t) => t.denom)], true);
        const coin = dollar(priced[net.feeDenom]?.priceUsd, chain.native.decimals);
        if (coin) out["native"] = coin;
        for (const t of listed) {
          const f = dollar(priced[t.denom]?.priceUsd, t.decimals);
          if (f) out[t.key] = f;
        }
        // WINJ is the account's own coin wrapped (sameCoin): INJ's price when Choice's list has
        // none of its own, so it isn't unpriced past a millionth (run-8 NV10).
        const winj = net.choice.wrappedInj.toLowerCase();
        if (coin && !out[winj]) out[winj] = coin;
      } else if (h.chainPrices) {
        // Read whatever the USD display says, as Injective's are (run-8: with it off, every
        // other chain lost its floors).
        Object.assign(out, chainFloors(chain, await h.chainPrices(network)));
      }
    } catch {
      // No prices: the rules' own floor stands.
    }
    return out;
  }

  async function evmSign(origin: string, method: string, params: unknown): Promise<DappReply> {
    const network = await h.network();
    const net = NETWORKS[network];
    const chain = await siteChain(origin, network);
    const list = Array.isArray(params) ? params : [];
    // Locked (or watch-only): one answer for every signature request, before any address is
    // compared, so a site can't test a guess at the account while it is locked.
    // A site that isn't connected hears only that, first: before the lock is checked, so it
    // can't watch the wallet lock, unlock or switch accounts (as Cosmos does).
    if (!(await isConnected(origin))) return no(UNAUTHORIZED, "Connect to Choice Wallet first.");
    if (!(await h.unlocked())) return no(UNAUTHORIZED, "Choice Wallet is locked, or this account can't sign. Unlock it, then ask again.");
    const me = async () => (await h.unlocked())?.account.addresses[chain.caip2] ?? "";
    /** The account the site named: only it signs, whichever account is in use at review. */
    const named = (a: unknown): Named => ({ address: String(a).toLowerCase(), of: (acc) => (acc.addresses[chain.caip2] ?? acc.addresses[net.evm])?.toLowerCase() });
    const mine = async (a: unknown) => typeof a === "string" && a !== "" && (await isConnected(origin)) && a.toLowerCase() === (await evmAccountsAny()).toLowerCase();
    // The account in use's address, from storage, for checks made while locked. A
    // watch-only account has nothing to sign with, so it matches nothing.
    async function evmAccountsAny(): Promise<string> {
      const { accounts, active_account } = (await h.local.get(["accounts", "active_account"])) as { accounts?: AccountInfo[]; active_account?: number };
      const a = accounts?.[typeof active_account === "number" ? active_account : 0] ?? accounts?.[0];
      return a && a.account.derivation !== "watch" ? (a.addresses[chain.caip2] ?? a.addresses[net.evm] ?? "") : "";
    }

    if (method === "eth_sendTransaction") {
      const tx = list[0];
      if (!isObject(tx)) return no(INVALID_PARAMS, "eth_sendTransaction takes a transaction object.");
      if (!(await mine(tx["from"]))) return no(UNAUTHORIZED, "The transaction's from isn't this wallet's connected account.");
      if (tx["chainId"] !== undefined && chainOfId(tx["chainId"])?.chain.caip2 !== chain.caip2) return no(CHAIN_DISCONNECTED, `This site is on ${chain.name}. Switch chains first.`);
      if (typeof tx["to"] !== "string") return no(INVALID_PARAMS, "Contract creation isn't supported.");
      return sign(
        origin,
        network,
        "evm_transaction",
        async () => {
          const filled = await fillEvmTx(network, chain, await me(), tx);
          const request = { evm_transaction: { chain: chain.caip2, tx: filled.tx } };
          const rpc = await rpcFor(network, chain);
          const read = await simulateMoves(rpc, filled.tx);
          const moves = read && "moves" in read ? { ...read, moves: oneCoin(read.moves, chain) } : read;
          const from = filled.tx.from.toLowerCase();
          const coin = chain.kind === "injective" ? "inj" : `native:${chain.caip2}`;
          const sim: { extra?: Record<string, unknown>; simulation?: { ok: true; changes: { denom: string; amount: string }[]; partial?: boolean } | { ok: false; error: string } } = !moves
            ? {}
            : "failed" in moves
              ? { simulation: { ok: false, error: moves.failed }, ...(moves.reverted ? { extra: { evm_simulation_reverted: true } } : moves.unread ? { extra: { evm_simulation_unread: true } } : {}) }
              : {
                  extra: { evm_transfers: moves.moves, ...(moves.partial ? { evm_transfers_partial: true } : {}) },
                  simulation: { ok: true, changes: changesOf(moves.moves, from, coin), ...(moves.partial ? { partial: true } : {}) },
                };
          // An approval to Permit2 funds whoever Permit2 already lets spend the token, as the
          // wallet's own swap checks before its approve step (run-5): named for the rules.
          let funded: Record<string, unknown> = {};
          if (approvedSpender(filled.tx.data) === PERMIT2) {
            const index = h.evmIndexFor ? await h.evmIndexFor(network, chain.key).catch(() => null) : null;
            const o = h.permit2 ? await h.permit2.others(chain.caip2, from, filled.tx.to, [], index, rpc).catch(() => ({ spenders: [], unchecked: true })) : { spenders: [], unchecked: true };
            funded = { ...(o.spenders.length > 0 ? { permit2_spenders: o.spenders } : {}), ...(o.unchecked ? { permit2_unchecked: true } : {}) };
          }
          // Seaport's cancel-all cancels nothing where its counter doesn't move (Injective's
          // EVM): the rules say so rather than "cancels every listing" (run-5).
          if (filled.tx.to.toLowerCase() === SEAPORT.toLowerCase() && filled.tx.data.toLowerCase() === "0x5b34b966") {
            const state = await cancelAllState(rpc, from, chain.caip2);
            if (state === "stuck") funded = { ...funded, seaport_counter_stuck: true };
            if (state === "unknown") funded = { ...funded, seaport_counter_unknown: true };
          }
          // Whose position a site's add pays into: the manager lets anyone the owner approved
          // add, and what is added becomes the owner's (run-8). Unread, the rules say so.
          const pm = chain.kind === "injective" ? net.choice.clPositionManager : undefined;
          const added = pm && filled.tx.to.toLowerCase() === pm.toLowerCase() ? increasedId(filled.tx.data) : null;
          if (pm && added !== null) {
            const owner = await positionOwner(rpc, pm, added).catch(() => null);
            if (owner) funded = { ...funded, cl_position_owners: { [added]: owner } };
          }
          // What comes back is weighed against what leaves at the wallet's prices, and dust of
          // a listed token is nothing (review-3 left this open).
          if (moves && !("failed" in moves) && moves.moves.length > 0) {
            const floors = await priceFloors(network, chain);
            if (Object.keys(floors).length > 0) funded = { ...funded, price_floors: floors };
          }
          // What the account holds of the token an approval or transfer is for, by its address,
          // so the rules weigh the amount against it as they do the wallet's own (run-6: a site's
          // review never carried it, so an approval over the balance read as capped).
          // Permit2's approve(token, spender, amount, expiration) names its token in calldata,
          // read in its exact form only (run-8: a site's over the balance read as capped).
          const held: Record<string, string> = {};
          // A balance the read didn't answer is weighed as unknown (run-8 NV12).
          const unread: string[] = [];
          const sel = filled.tx.data.slice(0, 10).toLowerCase();
          const arg0 = filled.tx.data.slice(10, 74);
          const permit2Token = sel === "0x87517c45" && /^0x[0-9a-fA-F]{264}$/.test(filled.tx.data) && /^0{24}/.test(arg0) ? `0x${arg0.slice(24)}` : null;
          const token = FUNGIBLE_CALLS.has(sel) ? filled.tx.to : permit2Token;
          if (token) {
            const [b] = await rpc.erc20Balances([token], from).catch(() => [null]);
            if (typeof b === "bigint") held[token.toLowerCase()] = b.toString();
            else unread.push(token.toLowerCase());
          }
          const unreadCtx = unread.length > 0 ? { balances_unread: unread } : {};
          // What comes back counts only in a token the wallet lists here: name them for the rules.
          if (chain.kind === "injective") return { request, checkedBy: filled.checkedBy, ...sim, extra: { ...sim.extra, ...signatureContext(network, chain).extra, ...funded, balances: held, ...unreadCtx } };
          const extra = await elsewhere(network, chain, rpc, filled.tx.to, filled.held);
          Object.assign(extra.context, funded, { balances: { ...extra.context.balances, ...held } });
          const unreadAll = [...(extra.context.balances_unread ?? []), ...unread];
          if (unreadAll.length > 0) Object.assign(extra.context, { balances_unread: unreadAll });
          // The tokens the simulation moves, named (a few: each is a read of the token).
          for (const c of sim.simulation?.ok ? sim.simulation.changes : []) {
            if (!c.denom.startsWith("evm:") || extra.tokens[c.denom] || Object.keys(extra.tokens).length >= 8) continue;
            const meta = await erc20Meta(rpc, c.denom.slice(4)).catch(() => null);
            if (meta) extra.tokens[c.denom] = { denom: c.denom, symbol: meta.symbol, name: meta.symbol, decimals: meta.decimals, known: false, chain: chain.caip2 };
          }
          return { request, checkedBy: filled.checkedBy, tokens: extra.tokens, context: extra.context, ...sim };
        },
        async (signed) => {
          const hash = String(signed["hash"]).toLowerCase();
          try {
            await (await rpcFor(network, chain)).call("eth_sendRawTransaction", [signed["raw"]]);
          } catch (e) {
            // Sent, and its answer lost (run-5): it may land, so it is followed and the site gets
            // its hash. Called a failure, it would be asked for again and paid twice.
            if (!(e instanceof Unconfirmed) && !(e instanceof ChainError && /already known|already imported|known transaction/i.test(e.message))) throw e;
          }
          if (chain.kind === "injective") h.sender.broadcasted(network, hash, (await h.unlocked())?.account.addresses[net.cosmos] ?? "");
          else await h.sender.chainSent(network, chain.key, await me(), hash);
          return hash;
        },
        named(tx["from"]),
      );
    }
    if (method === "personal_sign") {
      const [message, address] = list;
      if (typeof message !== "string") return no(INVALID_PARAMS, "personal_sign takes [message, address].");
      if (message.length > 2 * MAX_ARBITRARY + 2) return no(INVALID_PARAMS, `personal_sign takes at most ${MAX_ARBITRARY} bytes.`);
      if (!(await mine(address))) return no(UNAUTHORIZED, "personal_sign: that address isn't this wallet's connected account.");
      return sign(
        origin,
        network,
        "evm_personal_sign",
        async () => ({ request: { evm_personal_sign: { chain: chain.caip2, signer: await me(), message } }, ...signatureContext(network, chain) }),
        async (signed) => signed["signature"],
        named(address),
      );
    }
    // eth_signTypedData_v4
    const [address, typed] = list;
    if (!(await mine(address))) return no(UNAUTHORIZED, "eth_signTypedData_v4: that address isn't this wallet's connected account.");
    if (typeof typed !== "string" && !isObject(typed)) return no(INVALID_PARAMS, "eth_signTypedData_v4 takes [address, typed data].");
    if ((typeof typed === "string" ? typed : JSON.stringify(typed)).length > MAX_TYPED) return no(INVALID_PARAMS, `Typed data is limited to ${MAX_TYPED / 1024} KiB.`);
    return sign(
      origin,
      network,
      "evm_typed_data",
      async () => {
        // A Permit2 permit is kept once signed (below); one the wallet can't read exactly isn't
        // signed, or it would go unseen by the swap and approval checks (run-5).
        if (permitsOf(typed) === "unreadable") throw new RangeError(`The wallet can't read this Permit2 permit exactly (at most ${MAX_DETAILS} tokens, every field a whole number), so it won't sign it.`);
        // Likewise a Seaport listing it couldn't keep to cancel later.
        // A bulk signature lists every order in its tree, so each must be one it can keep (run-6).
        if (seaportUnkept(typed, await me())) throw new RangeError("The wallet can't keep this Seaport listing to cancel it later (at most 100 orders and 100 items each, every field in range), so it won't sign it.");
        // Nor one whose keeping would drop a listing signed before that is still open (run-7).
        if (await h.seaport?.crowds(await me(), typed)) throw new RangeError("The wallet keeps at most 100 Seaport listings to cancel. This one would push out a listing you signed before that hasn't ended, so it won't sign it.");
        const named = signatureContext(network, chain);
        // A Seaport order's payment is weighed against a dollar's worth (run-5), at whichever
        // Seaport address it names (run-6).
        const floors = seaportOrder(typed) ? await priceFloors(network, chain) : {};
        // And an NFT collection it gives as an ERC20 is said as the NFT that moves (run-10).
        const listed = { ...(named.context?.["symbols"] as object | undefined), ...(named.extra?.["symbols"] as object | undefined) };
        const nfts = seaportOrder(typed) ? await nftCollections(network, chain, seaportTokenGives(typed, MAX_NFT_CHECKS).filter((a) => !(a in listed))) : [];
        const add = { ...(Object.keys(floors).length > 0 ? { price_floors: floors } : {}), ...(nfts.length > 0 ? { nft_collections: nfts } : {}) };
        return {
          request: { evm_typed_data: { chain: chain.caip2, signer: await me(), typed_data: typed } },
          ...(named.extra ? { extra: { ...named.extra, ...add } } : {}),
          ...(named.context ? { context: { ...named.context, ...add } } : {}),
        };
      },
      async (signed) => {
        // A Permit2 permit leaves no trace on chain until used: kept, so the swap and a later
        // approval to Permit2 know who holds one (run-5).
        // A Seaport listing likewise: on Injective's EVM only its own cancel ends it (run-5).
        // Kept before the signature leaves: a keep that fails, or would push out an open
        // listing, throws, and the site is answered with an error instead (run-8).
        await h.permit2?.record(await me(), typed);
        await h.seaport?.record(await me(), typed);
        return signed["signature"];
      },
      named(address),
    );
  }

  /** An EVM method's answer, or null when it isn't one. */
  async function handle(origin: string, method: string, params: unknown): Promise<DappReply | null> {
    const network = await h.network();
    switch (method) {
      case "eth_chainId":
        return { result: quantity(BigInt((await siteChain(origin, network)).chainId!)) };
      case "net_version":
        return { result: String((await siteChain(origin, network)).chainId) };
      case "eth_accounts":
        return { result: await evmAccounts(origin) };
      case "eth_requestAccounts":
        return connect(origin, async () => ({ result: await evmAccounts(origin) }));
      case "wallet_requestPermissions":
        return connect(origin, async () => ({ result: [{ parentCapability: "eth_accounts", invoker: origin }] }));
      case "wallet_getPermissions": {
        const accounts = await evmAccounts(origin);
        return { result: accounts.length ? [{ parentCapability: "eth_accounts", invoker: origin, caveats: [{ type: "restrictReturnedAccounts", value: accounts }] }] : [] };
      }
      case "wallet_revokePermissions":
        await disconnect(origin);
        return { result: null };
      case "wallet_switchEthereumChain":
      case "wallet_addEthereumChain": {
        const p = Array.isArray(params) && isObject(params[0]) ? params[0] : {};
        // A chain the wallet has (built in or added) is a switch; another is added first.
        if (method === "wallet_addEthereumChain" && !chainOfId(p["chainId"])) return addChain(origin, p);
        return switchTo(origin, p["chainId"]);
      }
      case "eth_sendTransaction":
      case "personal_sign":
      case "eth_signTypedData_v4":
        return evmSign(origin, method, params);
    }
    if (REFUSED[method]) return no(UNSUPPORTED, REFUSED[method]);
    if (READS.has(method)) {
      const args = Array.isArray(params) ? params : [];
      // Counted before the chain is read: an over-share read costs nothing (run-8 NV9).
      return { result: await metered(origin, JSON.stringify(args).length, async () => (await readerFor(origin, network, await siteChain(origin, network))).call(method, args)) };
    }
    return null;
  }

  return { handle };
}
