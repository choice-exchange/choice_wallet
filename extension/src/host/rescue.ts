// The rescue address: where to move an account's funds when its key is lost or stolen, set
// ahead of time (ideally a hardware wallet), and the gas to do it with.
//
// - **Gas.** A key thief usually takes the INJ first, which leaves nothing to pay fees with.
//   So the rescue account, if it is one of this wallet's, can give this account a fee
//   allowance ahead of time: capped (`GAS_LIMIT`), with no end date, for the rescue's own
//   message types only. A thief with the key can spend at most the cap on fees.
// - **Rescue now.** One transaction (at most `MAX_MESSAGES`), to the rescue address: staking
//   rewards redirected there and claimed, every stake unstaked (it comes back to this
//   account after the unbonding period, three weeks: a race with a thief, which starting
//   early helps), the permissions and fee allowances this account gave taken back, every
//   CW20 and every bank coin sent. Injective's `MsgTransferDelegation` gives a stake away at
//   once, but only to addresses on a list governance sets (checked on the chain's source and
//   on both networks, 2026-11-09), so it is used only when the rescue address is on it. Its
//   fee comes from the balance if there's enough INJ, else from the rescue allowance. It
//   goes through prepare, review and confirm like any send.
//
// - **What anyone can send goes on its own.** Anyone can send a coin or CW20 to the account,
//   and one the chain won't move would stop the whole transaction: some refuse only when the
//   transaction is delivered, never in its simulation (a denom whose permissions hook reads
//   the transaction, which a simulation doesn't carry), so no simulation can find them
//   (run-10). The rescue itself moves only INJ, rewards, stakes, revokes and the tokens on the
//   wallet's own list; every other coin and CW20 goes in a second transaction ("other
//   tokens"), where a refusal costs only that one. Its fee comes from the rescue allowance, or
//   from INJ the rescue keeps back for it.
// - **What the chain refuses is left out.** When either transaction doesn't simulate, its coins
//   and CW20s are added in halves (at most `MAX_SIMULATIONS`), each group kept only if the
//   transaction's own messages, what is kept so far and the group simulate together within the
//   gas cap, as the final transaction must (run-9: groups tested alone could fail together);
//   the rest are named in the review. If that still doesn't build, none go. INJ, rewards,
//   stakes and revokes always go.
//
// Not moved here (phase 2, Rescue Mode): stakes once they finish unbonding, NFTs, EVM-only
// tokens, orderbook subaccounts and liquidity positions.

import { isObject, NETWORKS, shortDenom, type NetworkId } from "@choice-wallet/chain";
import type { AccountInfo, Coin, RescueSummary, Result, SendReview } from "@choice-wallet/ui/protocol";

import { withinGas, type createSender } from "./send";
import type { Store } from "./service";
import { fail, ownTurn, type Turn } from "./util";

type Sender = ReturnType<typeof createSender>;

/** The most fee the rescue allowance pays in all: 0.1 INJ, hundreds of rescues at today's
 *  gas price, and all a thief could burn. */
export const GAS_LIMIT = 100_000_000_000_000_000n;
/** What the allowance pays for: the rescue's messages, nothing else. */
export const RESCUE_MESSAGES = [
  "/cosmos.bank.v1beta1.MsgSend",
  "/cosmwasm.wasm.v1.MsgExecuteContract",
  "/cosmos.staking.v1beta1.MsgTransferDelegation",
  "/cosmos.staking.v1beta1.MsgUndelegate",
  "/cosmos.distribution.v1beta1.MsgSetWithdrawAddress",
  "/cosmos.distribution.v1beta1.MsgWithdrawDelegatorReward",
  "/cosmos.authz.v1beta1.MsgRevoke",
  "/cosmos.feegrant.v1beta1.MsgRevokeAllowance",
];
/** Messages in one rescue transaction; what doesn't fit goes in the next one. */
export const MAX_MESSAGES = 30;
/** Simulations spent finding the coins and CW20s the chain refuses: dust sent ahead of one
 *  costs a few more, never pushes it past a fixed count. Past it, what isn't shown to pass
 *  is left out. */
export const MAX_SIMULATIONS = 40;

export interface RescueDeps {
  sender: Sender;
  local: Store;
  vault<T>(method: string, params?: unknown): Promise<Result<T>>;
  /** Every account here, for the rescue account's name and whether it can sign. */
  accounts(): Promise<AccountInfo[]>;
  /** The queue every writer of the account records shares. */
  turn?: Turn;
  /** Whether an account on the list still holds an address, read in the turn: a write queued
   *  behind a Reset, a forgotten password or the account's removal is dropped (run-8). */
  owned?(address: string): Promise<boolean>;
}

export function createRescue(d: RescueDeps) {
  async function stored(): Promise<Record<string, string>> {
    const { rescue } = (await d.local.get(["rescue"])) as { rescue?: unknown };
    return isObject(rescue) ? (Object.fromEntries(Object.entries(rescue).filter(([, v]) => typeof v === "string")) as Record<string, string>) : {};
  }

  /** The rescue address set for `account` (its inj1 form), if any. */
  async function addressFor(account: AccountInfo): Promise<string | null> {
    return (await stored())[account.addresses[NETWORKS.mainnet.cosmos] ?? ""] ?? null;
  }

  /** The account here behind `address`, if it can sign. */
  async function ownSigner(address: string): Promise<AccountInfo | null> {
    return (await d.accounts()).find((a) => a.addresses[NETWORKS.mainnet.cosmos] === address && a.account.derivation !== "watch") ?? null;
  }

  async function summary(network: NetworkId, account: AccountInfo): Promise<Result<RescueSummary>> {
    const net = NETWORKS[network];
    const address = await addressFor(account);
    if (!address) return { ok: true, result: { address: null } };
    const all = await d.accounts();
    const named = all.find((a) => a.addresses[net.cosmos] === address);
    const signer = await ownSigner(address);
    let gas: RescueSummary["gas"] = null;
    try {
      const g = (await (await d.sender.lcd(network)).feeGrants(address)).find((x) => x.grantee === account.addresses[net.cosmos]);
      if (g) gas = { limit: g.spendLimit, current: RESCUE_MESSAGES.every((m) => g.allowedMessages?.includes(m)) };
    } catch {
      // Not knowing the allowance isn't a reason to hide the rest.
    }
    let stakesMove = false;
    try {
      stakesMove = (await (await d.sender.lcd(network)).delegationTransferReceivers()).includes(address);
    } catch {
      // Unstaking is the fallback either way.
    }
    return { ok: true, result: { address, ...(named ? { name: named.name } : {}), canGrant: signer !== null, gas, stakesMove } };
  }

  /** Set (or clear, with null) where this account is rescued to. */
  async function set(account: AccountInfo, address: unknown): Promise<Result<RescueSummary>> {
    const key = account.addresses[NETWORKS.mainnet.cosmos] ?? "";
    // Read and written in the records' turn, so removing another account's never undoes it.
    const turn = d.turn ?? ownTurn;
    if (address === null) {
      await turn(async () => {
        const now = await stored();
        delete now[key];
        await d.local.set({ rescue: now });
      });
      return { ok: true, result: { address: null } };
    }
    if (typeof address !== "string") return fail("bad_request", "Enter an inj1… or 0x… address.");
    const r = await d.vault<{ addresses: Record<string, string> }>("addresses", { address: address.trim() });
    if (!r.ok) return fail("invalid_address", "That isn't an Injective account address.");
    const inj = r.result.addresses[NETWORKS.mainnet.cosmos]!;
    if (inj === key) return fail("same_account", "The rescue address must be another account.");
    const kept = await turn(async () => {
      if (d.owned && !(await d.owned(key))) return false;
      await d.local.set({ rescue: { ...(await stored()), [key]: inj } });
      return true;
    });
    if (!kept) return fail("not_found", "That account is no longer in the wallet.");
    return { ok: true, result: { address: inj } };
  }

  /** The rescue account gives this one gas for a rescue: signed by the rescue account. */
  async function prepareGrant(network: NetworkId, account: AccountInfo): Promise<Result<SendReview>> {
    const net = NETWORKS[network];
    const address = await addressFor(account);
    if (!address) return fail("no_rescue", "Set a rescue address first.");
    const rescuer = await ownSigner(address);
    if (!rescuer) return fail("not_here", "The rescue address isn't an account in this wallet, so it can't give gas from here.");
    const me = account.addresses[net.cosmos]!;
    // Gas given before that doesn't cover every rescue message is replaced in the same
    // transaction.
    let old = false;
    try {
      old = (await (await d.sender.lcd(network)).feeGrants(address)).some((g) => g.grantee === me);
    } catch (e) {
      return d.sender.chainFailure(e);
    }
    return d.sender.prepareCosmos(network, rescuer, {
      denom: net.feeDenom,
      amount: "0",
      noAmount: true,
      messages: () => [
        ...(old ? [{ type: "fee_revoke", grantee: me }] : []),
        { type: "fee_grant", grantee: me, spend_limit: [{ denom: net.feeDenom, amount: GAS_LIMIT.toString() }], allowed_messages: RESCUE_MESSAGES },
      ],
    });
  }

  /** Everything this transaction can move, to the rescue address: the rescue itself, or with
   *  `others`, the coins and CW20s not on the wallet's list, which it leaves for this. */
  async function prepare(network: NetworkId, account: AccountInfo, others = false): Promise<Result<SendReview>> {
    const net = NETWORKS[network];
    const to = await addressFor(account);
    if (!to) return fail("no_rescue", "Set a rescue address first.");
    const me = account.addresses[net.cosmos]!;
    try {
      const lcd = await d.sender.lcd(network);
      const [coins, delegations, rewards, withdrawTo, grants, allowances, gas, receivers] = await Promise.all([
        lcd.balances(me),
        lcd.delegations(me),
        lcd.rewards(me),
        lcd.withdrawAddress(me),
        lcd.authzGrants(me),
        lcd.feeGrants(me),
        lcd.feeGrants(to).then((g) => g.find((x) => x.grantee === me) ?? null),
        lcd.delegationTransferReceivers(),
      ]);
      const stakesMove = receivers.includes(to);
      const held = await d.sender.balances(network, account);
      const cw20s = held.ok ? held.result.balances.filter((b) => b.denom.startsWith("cw20:") && BigInt(b.amount) > 0n) : [];

      // The wallet's own tokens go in the rescue; any other coin or CW20, which anyone can send
      // here, goes in the second transaction, so one the chain refuses can't stop the rescue
      // (run-10). Balances unread, every token is another's.
      const known = new Set(held.ok ? held.result.balances.filter((b) => b.known).map((b) => b.denom) : []);
      const mine = (denom: string) => known.has(denom) !== others;
      const msgs: unknown[] = [];
      if (!others) {
        if (withdrawTo !== to && (delegations.length > 0 || rewards.size > 0)) msgs.push({ type: "set_withdraw_address", to });
        for (const [validator, amount] of rewards) if (amount > 0n) msgs.push({ type: "withdraw_rewards", validator });
        for (const s of delegations) {
          if (s.amount === 0n) continue;
          const amount = { denom: net.feeDenom, amount: s.amount.toString() };
          msgs.push(stakesMove ? { type: "transfer_delegation", validator: s.validator, to, amount } : { type: "undelegate", validator: s.validator, amount });
        }
        for (const g of grants) if (g.msgTypeUrl) msgs.push({ type: "authz_revoke", grantee: g.grantee, msg_type_url: g.msgTypeUrl });
        for (const a of allowances) msgs.push({ type: "fee_revoke", grantee: a.grantee });
      }
      for (const c of cw20s) if (mine(c.denom)) msgs.push({ type: "cw20_transfer", contract: c.denom.slice(5), to, amount: c.amount });
      const bank: Coin[] = coins.filter((c) => c.denom !== net.feeDenom && BigInt(c.amount) > 0n);
      const coinsHere = bank.filter((c) => mine(c.denom));
      // What the second transaction moves, named in the rescue's review.
      const left = others ? [] : [...bank.filter((c) => !mine(c.denom)).map((c) => c.denom), ...cw20s.filter((c) => !mine(c.denom)).map((c) => c.denom)];
      // Room for the bank send last.
      const fit = msgs.slice(0, MAX_MESSAGES - 1);
      const rest = msgs.length - fit.length;
      const inj = BigInt(coins.find((c) => c.denom === net.feeDenom)?.amount ?? "0");
      if (fit.length === 0 && coinsHere.length === 0 && (others || inj === 0n)) {
        if (others) return fail("nothing", "There are no other tokens to rescue.");
        return left.length > 0 ? fail("nothing", "Only tokens not on the wallet's list are here. Use Rescue other tokens.") : fail("nothing", "There's nothing here to rescue.");
      }

      // The fee: from the balance if there's enough INJ for it, else from the rescue
      // allowance. (A rough bound: the simulation sets the real fee.) With no allowance, the
      // rescue keeps back enough INJ for the second transaction's fee.
      const gasPrice = await lcd.gasPrice();
      const roughFee = BigInt(200_000 + 150_000 * (fit.length + 1)) * 2n * gasPrice;
      const useGrant = inj < roughFee && gas !== null;
      if (inj < roughFee && !useGrant) return fail("no_gas", "Not enough INJ for the fee, and the rescue address hasn't given this account gas.");
      const reserve = !others && !useGrant && gas === null && left.length > 0 ? BigInt(200_000 + 150_000 * Math.min(left.length + 1, MAX_MESSAGES)) * 2n * gasPrice : 0n;

      // Each coin and CW20 is an item the chain may refuse; the rest (the withdraw address,
      // rewards, stakes, revokes) no one else can add to, and always go.
      type Item = { denom: string; coin?: Coin; cw20?: unknown };
      const isCw20 = (m: unknown) => isObject(m) && m["type"] === "cw20_transfer";
      const base = fit.filter((m) => !isCw20(m));
      const items: Item[] = [
        ...coinsHere.map((coin) => ({ denom: coin.denom, coin })),
        ...fit.filter(isCw20).map((m) => ({ denom: `cw20:${String((m as Record<string, unknown>)["contract"])}`, cw20: m })),
      ];
      const moves = (xs: Item[], amount: bigint) => {
        const send = [...(amount > 0n ? [{ denom: net.feeDenom, amount: amount.toString() }] : []), ...xs.flatMap((x) => (x.coin ? [x.coin] : []))];
        return [...xs.flatMap((x) => (x.cw20 ? [x.cw20] : [])), ...(send.length ? [{ type: "bank_send", to, amount: send }] : [])];
      };
      const build = (xs: Item[]) =>
        d.sender.prepareCosmos(network, account, {
          denom: net.feeDenom,
          // The other tokens' transaction moves no INJ: what is left pays its fee.
          ...(others ? { amount: "0", noAmount: true } : { amount: "max", allowZero: true, ...(reserve > 0n && inj - reserve > roughFee ? { reserve } : {}) }),
          recipient: to,
          ...(useGrant ? { feeGranter: to } : {}),
          messages: (amount) => [...base, ...moves(xs, others ? 0n : amount)],
        });
      let kept = items;
      let review = await build(kept);
      // (A refusal can read as anything, "insufficient funds" included: a CW20's own error; a
      // gas estimate over the cap is "chain" too.)
      const refused = (r: typeof review) => !r.ok && (r.error.code === "chain" || r.error.code === "insufficient");
      if (refused(review) && items.length > 0) {
        // Refused: grow what goes in halves, each group kept only if the rescue's own messages,
        // what is kept so far and the group simulate together within the gas cap: the final
        // transaction's own test. The wallet's own tokens first, so dust sent here can't spend
        // the budget before them.
        const simulate = await d.sender.simulator(network, account, useGrant ? to : null);
        const fits = async (xs: Item[]) => {
          const used = await simulate([...base, ...moves(xs, 0n)]);
          return used !== null && withinGas(used);
        };
        let budget = MAX_SIMULATIONS;
        let fitted: Item[] = [];
        const grow = async (xs: Item[]): Promise<void> => {
          if (xs.length === 0 || budget <= 0) return;
          budget--;
          if (await fits([...fitted, ...xs])) {
            fitted = [...fitted, ...xs];
            return;
          }
          if (xs.length === 1) return;
          const mid = xs.length >> 1;
          await grow(xs.slice(0, mid));
          await grow(xs.slice(mid));
        };
        await grow(items);
        kept = items.filter((x) => fitted.includes(x));
        if (others && kept.length === 0) return fail("chain", "The chain won't move any of these tokens.");
        review = await build(kept);
        // Still refused (the node answered the build otherwise): only what no one else can add
        // to, never no rescue for a token that won't move.
        if (refused(review) && kept.length > 0 && !others) {
          kept = [];
          review = await build(kept);
        }
      }
      const named = new Map(held.ok ? held.result.balances.map((b) => [b.denom, b]) : []);
      const skipped = items.filter((x) => !kept.includes(x)).map((x) => (named.get(x.denom)?.known ? named.get(x.denom)!.symbol : shortDenom(x.denom)));
      // A grant naming no message type the wallet can tell can't be revoked: said, not skipped silently.
      const unrevocable = grants.filter((g) => !g.msgTypeUrl).length;
      const later = left.map((denom) => (named.get(denom)?.known ? named.get(denom)!.symbol : shortDenom(denom)));
      return review.ok
        ? { ok: true, result: { ...review.result, rescue: { to, rest, ...(skipped.length ? { skipped } : {}), ...(unrevocable && !others ? { unrevocable } : {}), ...(later.length ? { others: later } : {}), ...(others ? { second: true } : {}) } } }
        : review;
    } catch (e) {
      return d.sender.chainFailure(e);
    }
  }

  return { summary, set, prepareGrant, prepare, addressFor };
}
