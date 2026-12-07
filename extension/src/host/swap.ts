// Swaps through Choice, on Injective's EVM side.
//
// 1. Quote: Choice's routing API answers with a route and its calldata (`chain/src/swap.ts`
//    checks the answer against the question). The quote waits in session storage.
// 2. Steps, each reviewed and confirmed like a send:
//    - an ERC20 input is pulled through Permit2, so the token must allow Permit2 the amount
//      (`approve`), and Permit2 must allow Choice's contract the amount for a while
//      (`permit2`). Both are for this swap's amount exactly, never unlimited;
//    - the swap: the API's calldata, which the vault reads and builds only if it pays this
//      account, with a minimum, any fee to Choice's treasury and no unknown adapter.
//    INJ in needs no approval: it is sent with the swap.
// After each step lands, the UI asks for the next one.

import { boundErc20, cw20Address, evmDenom, fetchRoute, isContractAddress, knownTokens, NATIVE, NETWORKS, RouteError, valueLost, type Fetch, type NetworkId, type Route } from "@choice-wallet/chain";
import { INJ_RESERVE } from "@choice-wallet/ui/amount";
import type { AccountInfo, Result, SendReview, SwapQuote, SwapStep, SwapStepInfo, SwapToken } from "@choice-wallet/ui/protocol";

import type { Permit2Records } from "./permit2";
import type { createSender, EvmDisplayLike } from "./send";
import type { Store } from "./service";
import { fail, randomId } from "./util";

type Sender = ReturnType<typeof createSender>;

/** A quote older than this is asked for again: prices move. */
export const QUOTE_TTL_MS = 120_000;
/** How long a Permit2 allowance for one swap lasts. */
const PERMIT2_FOR_S = 30 * 60;
/** INJ kept back on "max", for this swap's fee and later ones. */
export const SWAP_RESERVE = INJ_RESERVE;

const same = (a: string, b: string) => a.toLowerCase() === b.toLowerCase();

/** What waits between the quote and its steps. */
interface Stored {
  id: string;
  network: NetworkId;
  account: string;
  from: string;
  to: string;
  tokenIn: string;
  tokenOut: string;
  slippageBps: number;
  at: number;
  route: Omit<Route, "value" | "amountIn" | "amountOut" | "minimumOut" | "gasEstimate"> & { value: string; amountIn: string; amountOut: string; minimumOut: string; gasEstimate: string | null };
}

/** `shown`: the tokens the user chose to show on a network (the token filter), which
 *  includes tokens added by contract. */
export function createSwaps(sender: Sender, session: Store, fetch: Fetch, shown: (network: NetworkId) => Promise<string[]>, now: () => number = Date.now, permit2?: Permit2Records) {
  /** The EVM token a wallet key trades as on Choice: native INJ, an ERC20 (an EVM-only
   *  token, a bank-backed `erc20:` denom, or a bank denom's ERC20 pair). */
  async function evmToken(network: NetworkId, denom: string): Promise<string | null> {
    // The fee coin, an ERC20's own key, or a listed token's pinned pair: never an LCD's word.
    const bound = boundErc20(network, denom);
    if (bound !== undefined) return bound;
    if (cw20Address(denom) || isContractAddress(denom)) return null;
    return (await sender.pairs(network)).get(denom) ?? null;
  }

  /** Tokens the swap screen offers: what this account holds that has an EVM side, the
   *  wallet's list, tokens the user added or chose to show, then every other token Choice
   *  prices now (mainnet), as its contract. One entry per contract. Each says whether
   *  Choice prices it (`onChoice`); the screen orders and groups them. */
  async function tokens(network: NetworkId, account: AccountInfo): Promise<Result<SwapToken[]>> {
    const [held, traded] = await Promise.all([sender.balances(network, account), sender.choiceAddresses(network).catch(() => new Set<string>())]);
    if (!held.ok) return held;
    const out: SwapToken[] = [];
    const seen = new Set<string>();
    /** Contracts already offered, lowercase: a token held as a bank denom isn't offered again by its contract. */
    const contracts = new Set<string>();
    const tag = <T extends SwapToken>(t: T, address: string): T => (traded.has(address) ? { ...t, onChoice: true } : t);
    const take = async (denom: string): Promise<string | null> => {
      if (seen.has(denom)) return null;
      const a = (await evmToken(network, denom))?.toLowerCase() ?? null;
      if (a === null || contracts.has(a)) return null;
      seen.add(denom);
      contracts.add(a);
      return a;
    };
    for (const b of held.result.balances) {
      const a = await take(b.denom);
      if (a !== null) out.push(tag(b, a));
    }
    const listed: [SwapToken, string][] = [];
    for (const t of knownTokens(network)) {
      const a = await take(t.denom);
      if (a !== null) listed.push([t, a]);
    }
    const chosen: [string, string][] = [];
    for (const dn of await shown(network)) {
      const a = await take(dn);
      if (a !== null) chosen.push([dn, a]);
    }
    // Choice's other tokens, by their contracts: read from the contract itself, never named
    // by an LCD's token pair.
    for (const a of traded) {
      if (contracts.has(a) || !/^0x[0-9a-f]{40}$/.test(a) || a === NATIVE) continue;
      contracts.add(a);
      chosen.push([evmDenom(a), a]);
    }
    // Listed tokens not held get their price too: the swap screen weighs a quote by them.
    const described = await sender.tokensFor(network, [...listed.map(([t]) => t.denom), ...chosen.map(([dn]) => dn)]);
    for (const [t, a] of listed) {
      const p = described[t.denom]?.priceUsd;
      out.push(tag(p ? { ...t, priceUsd: p } : t, a));
    }
    for (const [dn, a] of chosen) if (described[dn]) out.push(tag(described[dn], a));
    return { ok: true, result: out };
  }

  async function quote(network: NetworkId, account: AccountInfo, req: { from?: unknown; to?: unknown; amount?: unknown; slippageBps?: unknown }): Promise<Result<SwapQuote>> {
    const net = NETWORKS[network];
    const me = account.addresses[net.evm];
    if (!me) return fail("bad_request", "This account has no EVM address.");
    if (typeof req.from !== "string" || typeof req.to !== "string" || req.from === req.to) return fail("bad_request", "Pick two different tokens.");
    const slippageBps = req.slippageBps === undefined ? 50 : req.slippageBps;
    if (typeof slippageBps !== "number" || !Number.isInteger(slippageBps) || slippageBps < 1 || slippageBps > 5000) return fail("bad_request", "Slippage is 0.01% to 50%.");
    const [tokenIn, tokenOut] = await Promise.all([evmToken(network, req.from), evmToken(network, req.to)]);
    if (!tokenIn || !tokenOut) return fail("unsupported", "Choice can't swap this token on the EVM side.");
    if (same(tokenIn, tokenOut)) return fail("bad_request", "That's the same token.");
    // How much: the amount asked, or all of it ("max": all but a reserve for fees, for INJ).
    const held = await sender.balances(network, account);
    if (!held.ok) return held;
    const have = BigInt(held.result.balances.find((b) => b.denom === req.from)?.amount ?? "0");
    let amountIn: bigint;
    if (req.amount === "max") {
      amountIn = tokenIn === NATIVE ? have - SWAP_RESERVE : have;
    } else if (typeof req.amount === "string" && /^[0-9]{1,78}$/.test(req.amount)) {
      amountIn = BigInt(req.amount);
    } else {
      return fail("invalid_amount", "Enter an amount above zero.");
    }
    if (amountIn <= 0n) return fail("invalid_amount", "Enter an amount above zero.");
    if (amountIn > have) return fail("insufficient", "That's more than you have.");
    let route: Route;
    try {
      route = await fetchRoute(fetch, net, { tokenIn, tokenOut, amountIn, slippageBps, recipient: me });
    } catch (e) {
      if (e instanceof RouteError) return fail("no_route", e.message);
      return fail("unreachable", "Couldn't reach Choice. Try again.");
    }
    const id = randomId();
    const stored: Stored = {
      id,
      network,
      account: me,
      from: req.from,
      to: req.to,
      tokenIn,
      tokenOut,
      slippageBps,
      at: now(),
      route: {
        ...route,
        value: route.value.toString(),
        amountIn: route.amountIn.toString(),
        amountOut: route.amountOut.toString(),
        minimumOut: route.minimumOut.toString(),
        gasEstimate: route.gasEstimate?.toString() ?? null,
      },
    };
    await session.set({ swap_quote: stored });
    const steps = await stepsFor(network, stored);
    if (!steps.ok) return steps;
    return {
      ok: true,
      result: {
        id,
        from: req.from,
        to: req.to,
        amountIn: route.amountIn.toString(),
        amountOut: route.amountOut.toString(),
        minimumOut: route.minimumOut.toString(),
        slippageBps,
        executor: route.executor,
        legs: route.legs,
        fee: route.fee ? { bps: route.fee.bps } : null,
        steps: steps.result,
        tokens: await sender.tokensFor(network, [req.from, req.to]),
        valueLost: await weigh(network, stored),
      },
    };
  }

  /** A quote by the wallet's own prices: how much less it pays than it costs. */
  async function weigh(network: NetworkId, q: Stored): Promise<number | null> {
    try {
      const t = await sender.tokensFor(network, [q.from, q.to], true);
      return t[q.from] && t[q.to] ? valueLost(q.route.amountIn, q.route.amountOut, t[q.from]!, t[q.to]!) : null;
    } catch {
      return null;
    }
  }

  /** What a stored quote still needs, in order. */
  async function stepsFor(network: NetworkId, q: Stored): Promise<Result<SwapStep[]>> {
    if (q.tokenIn === NATIVE) return { ok: true, result: ["swap"] };
    const net = NETWORKS[network];
    try {
      const rpc = await sender.evm(network);
      const amount = BigInt(q.route.amountIn);
      const [toPermit2] = await rpc.erc20Allowances([{ token: q.tokenIn, spender: net.choice.permit2 }], q.account);
      const viaPermit2 = await rpc.permit2Allowance(net.choice.permit2, q.account, q.tokenIn, q.route.to);
      const steps: SwapStep[] = [];
      if (toPermit2 === null || toPermit2 === undefined || toPermit2 < amount) steps.push("approve");
      // An allowance that ends within five minutes may end before the swap lands.
      if (viaPermit2.amount < amount || viaPermit2.expiration < Math.floor(now() / 1000) + 300) steps.push("permit2");
      steps.push("swap");
      return { ok: true, result: steps };
    } catch (e) {
      return sender.chainFailure(e);
    }
  }

  /** Who but Choice's own contracts could take the swap's token through Permit2 once the
   *  approve step funds it: a standing Permit2 allowance (the EVM index's logs, confirmed on
   *  chain) or a Permit2 permit this wallet signed that may still be used (run-5). */
  async function permit2Others(network: NetworkId, q: Stored): Promise<{ spenders: string[]; unchecked: boolean }> {
    const net = NETWORKS[network];
    const choice = [q.route.to, net.choice.universalRouter, ...(net.choice.aggregator ? [net.choice.aggregator] : [])];
    try {
      const rpc = await sender.evm(network);
      if (!permit2) return { spenders: [], unchecked: true };
      return await permit2.others(`eip155:${net.evmChainId}`, q.account, q.tokenIn, choice, await sender.evmIndex(network), rpc);
    } catch {
      return { spenders: [], unchecked: true };
    }
  }

  /** The next step of the stored quote, ready to review. */
  async function prepare(network: NetworkId, account: AccountInfo, id: unknown): Promise<Result<SendReview>> {
    const { swap_quote } = await session.get(["swap_quote"]);
    const q = swap_quote as Stored | undefined;
    const me = account.addresses[NETWORKS[network].evm];
    if (!q || q.id !== id || q.network !== network || !me || !same(q.account, me)) return fail("not_found", "This quote is gone. Get a new one.");
    // A quote that aged while approvals landed is asked for again, for the same pair, amount
    // and slippage: approvals don't depend on the price, and the swap's review shows the new
    // minimum before anything is signed.
    if (now() - q.at > QUOTE_TTL_MS) {
      let route: Route;
      try {
        route = await fetchRoute(fetch, NETWORKS[network], { tokenIn: q.tokenIn, tokenOut: q.tokenOut, amountIn: BigInt(q.route.amountIn), slippageBps: q.slippageBps, recipient: me });
      } catch (e) {
        if (e instanceof RouteError) return fail("quote_expired", `This quote is old, and Choice won't quote it again: ${e.message}`);
        return fail("unreachable", "Couldn't reach Choice. Try again.");
      }
      q.at = now();
      q.route = { ...route, value: route.value.toString(), amountIn: route.amountIn.toString(), amountOut: route.amountOut.toString(), minimumOut: route.minimumOut.toString(), gasEstimate: route.gasEstimate?.toString() ?? null };
      await session.set({ swap_quote: q });
    }
    const steps = await stepsFor(network, q);
    if (!steps.ok) return steps;
    const step = steps.result[0]!;
    const left = steps.result.length - 1;
    const net = NETWORKS[network];
    const amount = BigInt(q.route.amountIn);
    const extra: { swap: SwapStepInfo } = { swap: { step, left, from: q.from, to: q.to, expectedOut: q.route.amountOut, ...(step === "swap" ? { valueLost: await weigh(network, q) } : {}) } };
    // The picked tokens, and a traded contract the picked token isn't bound to (an unlisted
    // denom's LCD pair): the review names that by its own contract, so it is described too
    // (run-2 C4).
    const pair = (denom: string, contract: string) => {
      const bound = boundErc20(network, denom);
      return typeof bound === "string" && bound.toLowerCase() === contract.toLowerCase() ? [] : [evmDenom(contract)];
    };
    const tokens = [q.from, q.to, ...pair(q.from, q.tokenIn), ...pair(q.to, q.tokenOut)];
    if (step === "approve") {
      // What this gives Permit2, any spender Permit2 already lets spend this token, or that
      // holds a permit signed here, can take before the swap does (run-4, run-5). Such a
      // spender is revoked first; one the wallet couldn't check for is said in the review.
      const others = await permit2Others(network, q);
      const other = others.spenders[0];
      if (other) return fail("permit2_spender", `Permit2 still lets ${other.slice(0, 6)}…${other.slice(-4)} spend this token. Revoke that in Approvals first.`);
      if (others.unchecked) extra.swap = { ...extra.swap, permit2Unchecked: true };
      return sender.prepareEvmCall(network, account, {
        to: q.tokenIn,
        amount,
        call: { type: "approve" },
        erc20: q.tokenIn,
        tokens,
        extra,
        expect: (d) => (d.call["type"] === "approve" && same(String(d.call["spender"]), net.choice.permit2) && d.call["amount"] === amount.toString() ? null : "The approval isn't the one asked for."),
      });
    }
    if (step === "permit2") {
      return sender.prepareEvmCall(network, account, {
        to: net.choice.permit2,
        amount,
        call: { type: "permit2_approve", token: q.tokenIn, spender: q.route.to, expiration: Math.floor(now() / 1000) + PERMIT2_FOR_S },
        tokens,
        extra,
        expect: (d) => (d.call["type"] === "permit2_approve" && same(String(d.call["spender"]), q.route.to) && d.call["amount"] === amount.toString() ? null : "The approval isn't the one asked for."),
      });
    }
    return sender.prepareEvmCall(network, account, {
      to: q.route.to,
      amount: BigInt(q.route.value),
      call: { type: "swap", data: q.route.data },
      gasHint: q.route.gasEstimate === null ? null : BigInt(q.route.gasEstimate),
      tokens,
      extra,
      expect: (d) => matchesQuote(d, q),
    });
  }

  return { tokens, quote, prepare, evmToken };
}

/** The vault's reading of the swap against the quote the user saw. */
function matchesQuote(d: EvmDisplayLike, q: Stored): string | null {
  const c = d.call;
  if (c["type"] !== "swap") return "Choice's transaction isn't a swap the wallet can read.";
  if (!same(String(c["token_in"]), q.tokenIn) || !same(String(c["token_out"]), q.tokenOut)) return "Choice's transaction swaps another pair than its quote.";
  if (c["amount_in"] !== q.route.amountIn || c["minimum_out"] !== q.route.minimumOut) return "Choice's transaction doesn't match its quote.";
  if (!same(String(c["recipient"]), q.account)) return "Choice's transaction pays someone else.";
  return null;
}

/** The wallet key an ERC20 shows as: its bank denom when it is a pair's, else `evm:`. */
export function denomOf(pairs: ReadonlyMap<string, string>, token: string): string {
  for (const [denom, erc20] of pairs) if (same(erc20, token)) return denom;
  return evmDenom(token);
}
