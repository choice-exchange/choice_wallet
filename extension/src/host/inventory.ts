// What the account holds beyond its balance (`@choice-wallet/chain`'s inventory.ts): INJ
// orderbook trading accounts, Choice XYK shares and CLMM positions, all read from the chain.
// Coins move between the balance and the trading accounts, or between two of them, through
// the usual prepare, review and confirm, built and graded by the vault: exchange `MsgDeposit`
// (balance to trading account), `MsgWithdraw` (back) and `MsgSubaccountTransfer` (between
// two). The balance is trading account 0, the default one: the chain trades it from the
// balance itself, so nothing is deposited into it.

import { keccak_256 } from "@noble/hashes/sha3";

import { amountsForLiquidity, ChainError, knownToken, shortDenom, clmmPositions, clPosition, clPositions, limit, liquidityForAmounts, sqrtAtTick, listedDenomAt, NETWORKS, READS_AT_ONCE, SUBACCOUNTS, subaccountDeposits, subaccountId, subaccounts, xykPositions, type ClPosition, type NetworkId } from "@choice-wallet/chain";
import { INJ_RESERVE } from "@choice-wallet/ui/amount";
import type { AccountInfo, InventoryView, Result, SendReview, TokenFilter } from "@choice-wallet/ui/protocol";
import { hiddenWhy } from "@choice-wallet/ui/token-filter";

import type { Permit2Records } from "./permit2";
import type { createSender } from "./send";
import { fail } from "./util";
import { isLedger } from "./wallets";

type Sender = ReturnType<typeof createSender>;

/** A trading account a move or an order may use: the balance's own (0) and those the
 *  inventory reads (to `SUBACCOUNTS` - 1), so whatever is moved shows on Positions. */
export const isTradingNonce = (n: unknown): n is number => typeof n === "number" && Number.isInteger(n) && n >= 0 && n < SUBACCOUNTS;

/** A bank denom: the exchange module holds only those (not a CW20 or an EVM-only token). */
const BANK_DENOM = /^(?!cw20:|evm:|spl:|native:|usdc:|sol$)[a-zA-Z][a-zA-Z0-9/:._-]{1,127}$/;

/** What trading account `nonce` has free of `denom` now (0 when the chain refuses the read). */
export async function freeIn(lcd: Awaited<ReturnType<Sender["lcd"]>>, owner0x: string, nonce: number, denom: string): Promise<bigint> {
  const held = await subaccountDeposits(lcd, subaccountId(owner0x, nonce)).catch((e: unknown) => {
    if (e instanceof ChainError) return [];
    throw e;
  });
  return held.find((x) => x.denom === denom)?.available ?? 0n;
}

/** The wallet's denom for a currency of a position in Choice's EVM pools (an address,
 *  lowercase): the chain's coin for the zero address; the wallet's own list next, so a listed
 *  token (WINJ, USDC) is named by its listed key whatever an LCD says; then the erc20
 *  module's pair (`pairs`, denom to address); `evm:` + the address for one with none. */
export function positionDenom(network: NetworkId, pairs: Map<string, string>): (address: string) => string {
  const byAddress = new Map([...pairs].map(([denom, address]) => [address.toLowerCase(), denom]));
  return (a) => (/^0x0{40}$/.test(a) ? NETWORKS[network].feeDenom : (listedDenomAt(network, a) ?? byAddress.get(a.toLowerCase()) ?? `evm:${a.toLowerCase()}`));
}

/** A removal's floor on each token: what the liquidity frees at today's price, less this. A
 *  price moved further first (by a sandwich, say) makes the removal fail instead. */
export const CL_REMOVE_FLOOR_BPS = 100n;
/** How long a collect or removal may wait to land. */
const CL_DEADLINE_S = 20 * 60;

/** An add's liquidity is what its amounts less this buy at today's price, so a price moved a
 *  little before it lands still fits under the amounts given, which are its caps. */
export const CL_ADD_ROOM_BPS = 100n;
/** How long a Permit2 allowance for one add lasts. */
const CL_PERMIT2_FOR_S = 30 * 60;

export function createInventory(d: { sender: Sender; filter: (network: NetworkId) => Promise<TokenFilter>; permit2?: Permit2Records }) {
  /** The account's positions in Choice's EVM pools, each currency named as `positionDenom`
   *  says. None where the wallet doesn't know Choice's EVM position manager. `seen.incomplete`
   *  is set when some may be missing (`clPositions`). */
  async function evmPositions(network: NetworkId, owner0x: string, seen: { incomplete?: boolean }): Promise<ClPosition[]> {
    const manager = NETWORKS[network].choice.clPositionManager;
    if (!manager || !owner0x) return [];
    const [rpc, index, pairs] = await Promise.all([d.sender.evm(network), d.sender.evmIndex(network), d.sender.pairs(network)]);
    return clPositions(rpc, index, manager, owner0x, keccak_256, positionDenom(network, pairs), seen, NETWORKS[network].choice.clHooks);
  }

  /** The trading accounts and the liquidity, or only one `part` of them. */
  async function summary(network: NetworkId, account: AccountInfo, part?: unknown): Promise<Result<InventoryView>> {
    if (part !== undefined && part !== "trading" && part !== "liquidity") return fail("bad_request", "Which part?");
    const trading = part !== "liquidity";
    const liquidity = part !== "trading";
    const net = NETWORKS[network];
    const me = account.addresses[net.cosmos] ?? "";
    const owner0x = account.addresses[net.evm] ?? "";
    try {
      const lcd = await d.sender.lcd(network);
      // All of it side by side, through one limit: the XYK shares wait only for the balance.
      const at = limit(READS_AT_ONCE);
      let evmDown = false;
      const evmSeen: { incomplete?: boolean } = {};
      const clmmSeen: { incomplete?: boolean } = {};
      const [subs, xyk, clmm, cl] = await Promise.all([
        trading ? subaccounts(lcd, owner0x, SUBACCOUNTS, at) : [],
        liquidity ? lcd.balances(me).then((c) => xykPositions(lcd, c, net.choice.xykFactory, at)) : [],
        liquidity ? clmmPositions(lcd, net.choice.clmmManager, me, { seen: clmmSeen }, at) : [],
        // Choice's EVM pools answer on other endpoints: when they don't, the rest still shows.
        liquidity ? evmPositions(network, owner0x, evmSeen).catch(() => ((evmDown = true), [])) : [],
      ]);
      const denoms = new Set<string>([net.feeDenom]);
      for (const s of subs) for (const x of s.deposits) denoms.add(x.denom);
      for (const x of xyk) for (const a of x.assets) denoms.add(a.denom);
      for (const c of [...clmm, ...cl]) denoms.add(c.token0).add(c.token1);
      const [tokens, labels, filter] = await Promise.all([d.sender.tokensFor(network, denoms), d.sender.labels(network, [...denoms], false), d.filter(network)]);
      // Anyone can deposit into a trading account 1-9: what the token filter hides elsewhere
      // is hidden here too, behind a count, and an account holding only that isn't in use
      // (run-7: pushed junk showed as "USDT · Free 1,000,000").
      const shows = (dn: string) => {
        const t = labels[dn] ?? tokens[dn];
        return hiddenWhy({ denom: dn, symbol: t?.symbol ?? "", name: t?.name ?? "", decimals: t?.decimals ?? 0, known: t?.known ?? false, amount: "0", ...(labels[dn]?.onChoice ? { onChoice: true } : {}) }, filter, net.feeDenom) === null;
      };
      let hiddenDeposits = 0;
      const kept = subs
        .map((s) => {
          const deposits = s.deposits.filter((x) => shows(x.denom) || (hiddenDeposits++, false));
          return { ...s, deposits };
        })
        .filter((s) => s.deposits.length > 0 || s.positions.length > 0);
      // Anyone can send an XYK share or a position NFT here too: a position any of whose
      // tokens the filter hides is hidden, behind a count (run-8: a pushed junk token showed
      // on a liquidity card under the symbol its maker chose).
      let hiddenPositions = 0;
      const xykShown = xyk.filter((x) => x.assets.every((a) => shows(a.denom)) || (hiddenPositions++, false));
      const clShown = [...clmm, ...cl].filter((c) => (shows(c.token0) && shows(c.token1)) || (hiddenPositions++, false));
      return {
        ok: true,
        result: {
          subaccounts: kept.map((s) => ({ ...s, deposits: s.deposits.map((x) => ({ denom: x.denom, available: x.available.toString(), total: x.total.toString() })) })),
          ...(hiddenDeposits > 0 ? { hiddenDeposits } : {}),
          ...(hiddenPositions > 0 ? { hiddenPositions } : {}),
          ...(evmDown ? { evmDown: true as const } : evmSeen.incomplete ? { evmIncomplete: true as const } : {}),
          ...(clmmSeen.incomplete ? { clmmIncomplete: true as const } : {}),
          xyk: xykShown.map((x) => ({ pool: x.pool, share: x.share, amount: x.amount.toString(), totalShare: x.totalShare.toString(), assets: x.assets.map((a) => ({ denom: a.denom, amount: a.amount.toString() })) })),
          clmm: clShown.map((c) => ({ ...c, liquidity: c.liquidity.toString(), amount0: c.amount0.toString(), amount1: c.amount1.toString(), owed0: c.owed0.toString(), owed1: c.owed1.toString(), sqrtPrice: c.sqrtPrice.toString() })),
          tokens,
        },
      };
    } catch (e) {
      return d.sender.chainFailure(e);
    }
  }

  /** Every free coin of trading account `nonce` back to the balance. What backs open orders
   *  stays (the chain wouldn't let it go). */
  async function prepareWithdraw(network: NetworkId, account: AccountInfo, nonce: unknown): Promise<Result<SendReview>> {
    if (typeof nonce !== "number" || !Number.isInteger(nonce) || nonce < 0 || nonce > 255) return fail("bad_request", "Which trading account?");
    const net = NETWORKS[network];
    try {
      const lcd = await d.sender.lcd(network);
      const id = subaccountId(account.addresses[net.evm] ?? "", nonce);
      const deposits = await subaccountDeposits(lcd, id).catch((e: unknown) => {
        if (e instanceof ChainError) return [];
        throw e;
      });
      const free = deposits.filter((x) => x.available > 0n);
      if (free.length === 0) return fail("nothing", "Nothing in this trading account can move now. What's there backs open orders.");
      return d.sender.prepareCosmos(network, account, {
        denom: net.feeDenom,
        amount: "0",
        noAmount: true,
        messages: () => free.slice(0, 30).map((x) => ({ type: "exchange_withdraw", subaccount_id: id, amount: { denom: x.denom, amount: x.available.toString() } })),
      });
    } catch (e) {
      return d.sender.chainFailure(e);
    }
  }

  /** `amount` (base units, or "max") of `denom` from `from` to `to`: trading accounts by
   *  nonce, 0 for the balance. */
  async function prepareMove(network: NetworkId, account: AccountInfo, r: { from?: unknown; to?: unknown; denom?: unknown; amount?: unknown }): Promise<Result<SendReview>> {
    const { from, to, denom, amount } = r;
    if (!isTradingNonce(from) || !isTradingNonce(to) || from === to) return fail("bad_request", "Pick two different accounts.");
    if (typeof denom !== "string" || !BANK_DENOM.test(denom)) return fail("bad_request", "That token can't go into a trading account.");
    if (typeof amount !== "string") return fail("invalid_amount", "Enter an amount above zero.");
    // Ledger's Cosmos app signs amino JSON, which the vault doesn't write for a deposit or a
    // transfer yet (a withdrawal it does).
    if (to !== 0 && isLedger(account)) return fail("ledger", "Moving into a trading account from a Ledger account isn't supported yet.");
    const owner = account.addresses[NETWORKS[network].evm] ?? "";
    const coin = (a: bigint) => ({ denom, amount: a.toString() });
    try {
      if (from === 0) {
        return await d.sender.prepareCosmos(network, account, {
          denom,
          amount,
          reserve: INJ_RESERVE,
          messages: (a) => [{ type: "exchange_deposit", subaccount_id: subaccountId(owner, to), amount: coin(a) }],
        });
      }
      const lcd = await d.sender.lcd(network);
      const source = { available: await freeIn(lcd, owner, from, denom), short: `trading account ${from} has free` };
      return await d.sender.prepareCosmos(network, account, {
        denom,
        amount,
        source,
        messages: (a) =>
          to === 0
            ? [{ type: "exchange_withdraw", subaccount_id: subaccountId(owner, from), amount: coin(a) }]
            : [{ type: "subaccount_transfer", source_subaccount_id: subaccountId(owner, from), destination_subaccount_id: subaccountId(owner, to), amount: coin(a) }],
      });
    } catch (e) {
      return d.sender.chainFailure(e);
    }
  }

  /** Take `percent` of position `id`'s liquidity out of Choice's EVM pools, with its fees
   *  (0: only the fees), both tokens paid to this account. Read fresh from the chain: held by
   *  this account, with liquidity. */
  async function prepareClDecrease(network: NetworkId, account: AccountInfo, id: unknown, percent: unknown): Promise<Result<SendReview>> {
    const net = NETWORKS[network];
    const manager = net.choice.clPositionManager;
    const me = account.addresses[net.evm];
    if (!manager || !me) return fail("bad_request", "Choice's EVM pools aren't on this network.");
    if (typeof id !== "string" || !/^[0-9]{1,78}$/.test(id)) return fail("bad_request", "Which position?");
    if (typeof percent !== "number" || !Number.isInteger(percent) || percent < 0 || percent > 100) return fail("bad_request", "Take out 1% to 100%, or only the fees.");
    let p: ClPosition | null;
    try {
      const [rpc, pairs] = await Promise.all([d.sender.evm(network), d.sender.pairs(network)]);
      p = await clPosition(rpc, manager, me, id, keccak_256, positionDenom(network, pairs), net.choice.clHooks);
    } catch (e) {
      return d.sender.chainFailure(e);
    }
    if (!p) return fail("not_found", "This account doesn't hold that position any more.");
    const collect = percent === 0;
    if (collect && p.owed0 === 0n && p.owed1 === 0n) return fail("bad_request", "This position has no fees to collect yet.");
    // All of it, exactly, at 100%: no dust left behind by rounding.
    const liquidity = collect ? 0n : percent === 100 ? p.liquidity : (p.liquidity * BigInt(percent)) / 100n;
    if (!collect && liquidity === 0n) return fail("bad_request", "That's too little to take out.");
    // What the liquidity frees, rounded down as the pool pays it out (exact, so a price sitting
    // on a range's edge doesn't make a minimum of a token the removal can't pay).
    const expected = amountsForLiquidity(p.sqrtPrice, sqrtAtTick(p.tickLower), sqrtAtTick(p.tickUpper), liquidity, false);
    const floor = (v: bigint) => (v * (10_000n - CL_REMOVE_FLOOR_BPS)) / 10_000n;
    const [min0, min1] = collect ? [0n, 0n] : [floor(expected.amount0), floor(expected.amount1)];
    const same = (a: unknown, b: string) => String(a).toLowerCase() === b.toLowerCase();
    return d.sender.prepareEvmCall(network, account, {
      to: manager,
      amount: 0n,
      call: {
        type: "cl_decrease",
        token_id: p.id,
        liquidity: liquidity.toString(),
        amount0_min: min0.toString(),
        amount1_min: min1.toString(),
        currency0: p.currency0,
        currency1: p.currency1,
        deadline: Math.floor(Date.now() / 1000) + CL_DEADLINE_S,
      },
      tokens: [p.token0, p.token1],
      extra: {
        position: {
          id: p.id,
          collect,
          percent,
          token0: p.token0,
          token1: p.token1,
          currency0: p.currency0,
          currency1: p.currency1,
          expected0: expected.amount0.toString(),
          expected1: expected.amount1.toString(),
          owed0: p.owed0.toString(),
          owed1: p.owed1.toString(),
        },
      },
      expect: (v) => {
        const c = v.call;
        const ok =
          same(v.to, manager) &&
          c["type"] === "cl_decrease" &&
          c["token_id"] === p.id &&
          c["liquidity"] === liquidity.toString() &&
          c["amount0_min"] === min0.toString() &&
          c["amount1_min"] === min1.toString() &&
          same(c["currency0"], p.currency0) &&
          same(c["currency1"], p.currency1) &&
          same(c["recipient"], me);
        return ok ? null : "The vault didn't read this as the position change asked for.";
      },
    });
  }

  /** Add to position `id` at most `amount0` and `amount1` of its tokens (base units): its next
   *  step. Each token needs Permit2 allowed it (`approve`), and Permit2 to let the position
   *  manager take it (`permit2`), each for what the add may pull exactly (its cap less the fees
   *  it collects); then the add. Read fresh each time, so asked again after each step lands, it
   *  gives the next one. */
  async function prepareClAdd(network: NetworkId, account: AccountInfo, r: { id?: unknown; amount0?: unknown; amount1?: unknown }): Promise<Result<SendReview>> {
    const net = NETWORKS[network];
    const manager = net.choice.clPositionManager;
    const me = account.addresses[net.evm];
    if (!manager || !me) return fail("bad_request", "Choice's EVM pools aren't on this network.");
    const units = (v: unknown) => (typeof v === "string" && /^[0-9]{1,38}$/.test(v) ? BigInt(v) : null);
    const [want0, want1] = [units(r.amount0), units(r.amount1)];
    if (typeof r.id !== "string" || !/^[0-9]{1,78}$/.test(r.id) || want0 === null || want1 === null) return fail("bad_request", "Which position, and how much?");
    const same = (a: unknown, b: string) => String(a).toLowerCase() === b.toLowerCase();
    try {
      const [rpc, pairs] = await Promise.all([d.sender.evm(network), d.sender.pairs(network)]);
      const p = await clPosition(rpc, manager, me, r.id, keccak_256, positionDenom(network, pairs), net.choice.clHooks);
      if (!p) return fail("not_found", "This account doesn't hold that position any more.");
      // A pool outside Choice's: its hook runs on every add and can take what is added (run-8).
      if (p.hooks) return fail("bad_request", "This pool isn't one of Choice's. The wallet won't add to it.");
      if (/^0x0{40}$/.test(p.currency0) || /^0x0{40}$/.test(p.currency1)) return fail("bad_request", "Adding INJ itself to a position isn't supported yet.");
      const [sa, sb] = [sqrtAtTick(p.tickLower), sqrtAtTick(p.tickUpper)];
      const room = (v: bigint) => (v * (10_000n - CL_ADD_ROOM_BPS)) / 10_000n;
      const liquidity = liquidityForAmounts(p.sqrtPrice, sa, sb, room(want0), room(want1));
      if (liquidity === 0n) return fail("bad_request", "That's too little to add.");
      const cost = amountsForLiquidity(p.sqrtPrice, sa, sb, liquidity);
      // Each cap is what the add costs today with the same room on top (a price moved a little
      // still fits), never more than was asked: the caps are the add's only price protection,
      // so one far above the cost would let a moved price take all of it. Zero for a token the
      // add doesn't take now.
      const capOf = (c: bigint, want: bigint) => {
        if (c === 0n) return 0n;
        const roomy = (c * 10_000n + (10_000n - CL_ADD_ROOM_BPS) - 1n) / (10_000n - CL_ADD_ROOM_BPS);
        return roomy < want ? roomy : want;
      };
      // What's pulled from the account is the cost less the fees the position has earned, which
      // the add collects and nets: approved and checked against the balance as the cap less
      // those fees (they only grow, so it never comes up short).
      const owed = [p.owed0, p.owed1];
      const caps = [
        { currency: p.currency0, denom: p.token0, cap: capOf(cost.amount0, want0) },
        { currency: p.currency1, denom: p.token1, cap: capOf(cost.amount1, want1) },
      ].map((c, i) => ({ ...c, pull: c.cap > owed[i]! ? c.cap - owed[i]! : 0n }));
      const held = await rpc.erc20Balances(caps.map((c) => c.currency), me);
      for (const [i, { denom, pull }] of caps.entries()) {
        if (pull > (held[i] ?? 0n)) return fail("insufficient", `That's more ${knownToken(network, denom)?.symbol ?? shortDenom(denom)} than this account holds.`);
      }
      // The first approval still missing, if any: each for what the add may pull, exactly.
      const nowS = Math.floor(Date.now() / 1000);
      const steps: { step: "approve" | "permit2"; currency: string; denom: string; cap: bigint }[] = [];
      for (const { currency, denom, pull } of caps) {
        if (pull === 0n) continue;
        const [toPermit2] = await rpc.erc20Allowances([{ token: currency, spender: net.choice.permit2 }], me);
        if (toPermit2 === null || toPermit2 === undefined || toPermit2 < pull) steps.push({ step: "approve", currency, denom, cap: pull });
        const via = await rpc.permit2Allowance(net.choice.permit2, me, currency, manager);
        // One that ends before the add's deadline may end before the add lands.
        if (via.amount < pull || via.expiration < nowS + CL_DEADLINE_S) steps.push({ step: "permit2", currency, denom, cap: pull });
      }
      const info = {
        id: p.id,
        collect: false,
        percent: 0,
        token0: p.token0,
        token1: p.token1,
        currency0: p.currency0,
        currency1: p.currency1,
        expected0: cost.amount0.toString(),
        expected1: cost.amount1.toString(),
        owed0: p.owed0.toString(),
        owed1: p.owed1.toString(),
      };
      const adding = { max0: caps[0]!.cap.toString(), max1: caps[1]!.cap.toString(), left: steps.length };
      const tokens = [p.token0, p.token1];
      const next = steps[0];
      if (next?.step === "approve") {
        // What this gives Permit2, anyone Permit2 already lets spend the token can take before
        // the add does (as for a swap): revoked first; one the wallet couldn't check is said.
        const others = d.permit2 ? await d.permit2.others(`eip155:${net.evmChainId}`, me, next.currency, [manager, net.choice.universalRouter, ...(net.choice.aggregator ? [net.choice.aggregator] : [])], await d.sender.evmIndex(network), rpc).catch(() => ({ spenders: [], unchecked: true })) : { spenders: [], unchecked: true };
        const other = others.spenders[0];
        if (other) return fail("permit2_spender", `Permit2 still lets ${other.slice(0, 6)}…${other.slice(-4)} spend this token. Revoke that in Approvals first.`);
        return d.sender.prepareEvmCall(network, account, {
          to: next.currency,
          amount: next.cap,
          call: { type: "approve" },
          erc20: next.currency,
          tokens,
          extra: { position: { ...info, adding: { ...adding, step: "approve", token: next.denom, left: steps.length - 1, ...(others.unchecked ? { permit2Unchecked: true } : {}) } } },
          expect: (v) => (same(v.to, next.currency) && v.call["type"] === "approve" && same(v.call["spender"], net.choice.permit2) && v.call["amount"] === next.cap.toString() ? null : "The approval isn't the one asked for."),
        });
      }
      if (next?.step === "permit2") {
        return d.sender.prepareEvmCall(network, account, {
          to: net.choice.permit2,
          amount: next.cap,
          call: { type: "permit2_approve", token: next.currency, spender: manager, expiration: nowS + CL_PERMIT2_FOR_S },
          tokens,
          extra: { position: { ...info, adding: { ...adding, step: "permit2", token: next.denom, left: steps.length - 1 } } },
          expect: (v) => (v.call["type"] === "permit2_approve" && same(v.call["token"], next.currency) && same(v.call["spender"], manager) && v.call["amount"] === next.cap.toString() ? null : "The approval isn't the one asked for."),
        });
      }
      return d.sender.prepareEvmCall(network, account, {
        to: manager,
        amount: 0n,
        call: {
          type: "cl_increase",
          token_id: p.id,
          liquidity: liquidity.toString(),
          amount0_max: adding.max0,
          amount1_max: adding.max1,
          currency0: p.currency0,
          currency1: p.currency1,
          deadline: nowS + CL_DEADLINE_S,
        },
        tokens,
        extra: { position: { ...info, adding: { ...adding, step: "add", left: 0 } } },
        expect: (v) => {
          const c = v.call;
          const ok = same(v.to, manager) && c["type"] === "cl_increase" && c["token_id"] === p.id && c["liquidity"] === liquidity.toString() && c["amount0_max"] === adding.max0 && c["amount1_max"] === adding.max1 && same(c["currency0"], p.currency0) && same(c["currency1"], p.currency1);
          return ok ? null : "The vault didn't read this as the add asked for.";
        },
      });
    } catch (e) {
      return d.sender.chainFailure(e);
    }
  }

  return { summary, prepareWithdraw, prepareMove, prepareClDecrease, prepareClAdd };
}
