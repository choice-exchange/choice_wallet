// What the account holds beyond its balance (`@choice-wallet/chain`'s inventory.ts): INJ
// orderbook trading accounts, Choice XYK shares and CLMM positions, all read from the chain.
// Coins move between the balance and the trading accounts, or between two of them, through
// the usual prepare, review and confirm, built and graded by the vault: exchange `MsgDeposit`
// (balance to trading account), `MsgWithdraw` (back) and `MsgSubaccountTransfer` (between
// two). The balance is trading account 0, the default one: the chain trades it from the
// balance itself, so nothing is deposited into it.

import { keccak_256 } from "@noble/hashes/sha3";

import { ChainError, clmmPositions, clPositions, limit, listedDenomAt, NETWORKS, READS_AT_ONCE, SUBACCOUNTS, subaccountDeposits, subaccountId, subaccounts, xykPositions, type ClPosition, type NetworkId } from "@choice-wallet/chain";
import { INJ_RESERVE } from "@choice-wallet/ui/amount";
import type { AccountInfo, InventoryView, Result, SendReview, TokenFilter } from "@choice-wallet/ui/protocol";
import { hiddenWhy } from "@choice-wallet/ui/token-filter";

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

export function createInventory(d: { sender: Sender; filter: (network: NetworkId) => Promise<TokenFilter> }) {
  /** The account's positions in Choice's EVM pools, each currency named as `positionDenom`
   *  says. None where the wallet doesn't know Choice's EVM position manager. `seen.incomplete`
   *  is set when some may be missing (`clPositions`). */
  async function evmPositions(network: NetworkId, owner0x: string, seen: { incomplete?: boolean }): Promise<ClPosition[]> {
    const manager = NETWORKS[network].choice.clPositionManager;
    if (!manager || !owner0x) return [];
    const [rpc, index, pairs] = await Promise.all([d.sender.evm(network), d.sender.evmIndex(network), d.sender.pairs(network)]);
    return clPositions(rpc, index, manager, owner0x, keccak_256, positionDenom(network, pairs), seen);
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
      const [subs, xyk, clmm, cl] = await Promise.all([
        trading ? subaccounts(lcd, owner0x, SUBACCOUNTS, at) : [],
        liquidity ? lcd.balances(me).then((c) => xykPositions(lcd, c, at)) : [],
        liquidity ? clmmPositions(lcd, net.choice.clmmManager, me, undefined, at) : [],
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
      return {
        ok: true,
        result: {
          subaccounts: kept.map((s) => ({ ...s, deposits: s.deposits.map((x) => ({ denom: x.denom, available: x.available.toString(), total: x.total.toString() })) })),
          ...(hiddenDeposits > 0 ? { hiddenDeposits } : {}),
          ...(evmDown ? { evmDown: true as const } : evmSeen.incomplete ? { evmIncomplete: true as const } : {}),
          xyk: xyk.map((x) => ({ pool: x.pool, share: x.share, amount: x.amount.toString(), totalShare: x.totalShare.toString(), assets: x.assets.map((a) => ({ denom: a.denom, amount: a.amount.toString() })) })),
          clmm: [...clmm, ...cl].map((c) => ({ ...c, liquidity: c.liquidity.toString(), amount0: c.amount0.toString(), amount1: c.amount1.toString(), owed0: c.owed0.toString(), owed1: c.owed1.toString(), sqrtPrice: c.sqrtPrice.toString() })),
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

  return { summary, prepareWithdraw, prepareMove };
}
