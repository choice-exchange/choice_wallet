// What a review shows, from the vault's decode of the transaction that will be signed: the
// sends, the conversions, anything else the transaction does, and the fee.

import { adapterCw20, adapterDenom, boundErc20, cctpChainByCaip2, chainByCaip2, chainCoin, chainUsdc, cw20Denom, evmDenom, formatUnits, isContractAddress, NETWORKS, ownNonce, shortDenom } from "@choice-wallet/chain";

import type { Coin, CosmosDisplay, EvmDisplay, EvmSwapCall, Finding, NetworkId, SendReview, SolanaDisplay, SwapStepInfo, TokenInfo } from "./protocol";

/** A token turned into its other form by the CW20 adapter, one for one. */
export type Conversion = { from: Coin; to: Coin; recipient: string };

/** A staking action by the signer. */
export type StakeLine = { kind: "stake" | "unstake" | "move" | "claim" | "cancel" | "give"; validator: string; to?: string; amount?: Coin };

const STAKE_KINDS: Record<string, StakeLine["kind"]> = {
  delegate: "stake",
  undelegate: "unstake",
  redelegate: "move",
  withdraw_rewards: "claim",
  cancel_unbonding: "cancel",
  transfer_delegation: "give",
};

/** A permission the signer takes back. */
export type RevokeLine =
  | { kind: "grant"; grantee: string; msgTypeUrl: string }
  | { kind: "fee"; grantee: string }
  | { kind: "rewards" }
  | { kind: "allowance"; token: string; spender: string };

/** A swap through Choice, as the vault read it. */
export type SwapLine = {
  from: Coin;
  /** The least that arrives (after Choice's fee, if any). */
  minimum: Coin;
  recipient: string;
  feeBps: number;
  venues: string[];
  executor: "aggregator" | "router" | "precompile";
};

/** An allowance a swap needs first, for its amount. `contract`: the token's contract as
 *  decoded, for an EVM approval (`token` is how the review names it). */
export type ApprovalLine = { token: string; spender: string; amount: string; via: "token" | "permit2"; until?: number; contract?: string };

/** USDC burned over Circle's CCTP on the chain it is signed on (`from`), as the vault read
 *  it. `recipient` is how the destination spells it (for Solana, a USDC account); `owner` the
 *  Solana wallet Circle opens it for. */
export type BridgeLine = {
  coin: Coin;
  maxFee: Coin;
  from: string | null;
  chain: string | null;
  recipient: string | null;
  owner: string | null;
  /** Who mints it there: Circle; anyone (Choice's bridge service on Injective, or whoever
   *  claims it); Choice's bridge contract with INJ for gas; or some contract's hook. */
  delivery: "circle" | "anyone" | "gas_drop" | "hook";
  /** Set when only this address may deliver. */
  caller: string | null;
  /** The most the INJ top-up costs. */
  dropFee: Coin | null;
  least: Coin;
};

/** A transfer Circle attested, minted on the chain it is signed on (`receiveMessage`). */
export type MintLine = { coin: Coin; fee: Coin; chain: string | null; recipient: string | null };

/** Coins the signer moves between its balance and one of its trading accounts, or between two
 *  of them: trading accounts by nonce, null for the balance. */
export type MoveLine = { from: number | null; to: number | null; coin: Coin };

/** Moves with the same ends together, in the order they first appear. */
export function movesByRoute(moves: readonly MoveLine[]): { from: number | null; to: number | null; coins: Coin[] }[] {
  const routes = new Map<string, { from: number | null; to: number | null; coins: Coin[] }>();
  for (const m of moves) {
    const key = `${m.from}>${m.to}`;
    const r = routes.get(key) ?? { from: m.from, to: m.to, coins: [] };
    r.coins.push(m.coin);
    routes.set(key, r);
  }
  return [...routes.values()];
}

/** A derivative market order from one of the signer's trading accounts: `buy` opens or adds
 *  to a long (closes a short when `reduce`); prices, quantities and margin as plain decimals. */
/** `limit`: resting at `price` (post-only: never filling on arrival), not a market order. */
export type TradeLine = { marketId: string; side: "buy" | "sell"; price: string; quantity: string; margin: string; reduce: boolean; nonce: number; limit?: boolean; postOnly?: boolean; trigger?: { kind: "take" | "stop"; price: string; rising: boolean } };
/** Margin into one of the account's positions (`add`) or out of it, from and back to the
 *  same trading account. */
/** A position in Choice's EVM pools, as decoded: liquidity (none: only fees) taken out, with
 *  the least it frees of each token and who gets both; or liquidity added, with the most of
 *  each it may take (fees collected on the way come back to the signer). */
export type PositionLine =
  | { kind: "decrease"; id: string; liquidity: string; currency0: string; currency1: string; min0: string; min1: string; recipient: string }
  | { kind: "increase"; id: string; liquidity: string; currency0: string; currency1: string; max0: string; max1: string };
export type MarginLine = { marketId: string; add: boolean; amount: string; nonce: number };
/** An order of the account's taken off a market's book. */
export type CancelLine = { marketId: string; hash: string; nonce: number };

/** The signer's vote on a governance proposal. */
export type VoteLine = { proposal: string; option: "yes" | "no" | "abstain" | "no_with_veto" };

/** One NFT the signer gives away. */
/** `amount`: how many of an ERC1155 token. */
export type NftLine = { collection: string; tokenId: string; to: string; amount?: string };

export type Shown = {
  sends: { coins: Coin[]; to: string }[];
  nfts: NftLine[];
  moves: MoveLine[];
  swaps: SwapLine[];
  bridges: BridgeLine[];
  mints: MintLine[];
  approvals: ApprovalLine[];
  converts: Conversion[];
  stakes: StakeLine[];
  revokes: RevokeLine[];
  votes: VoteLine[];
  /** Derivative market orders (the wallet's own screens; a site's shows in full). */
  trades?: TradeLine[];
  /** Orders cancelled (the wallet's own screens). */
  cancels?: CancelLine[];
  /** Margin moved in or out of a position (the wallet's own screens). */
  margins?: MarginLine[];
  /** Positions in Choice's EVM pools taken out of, or collected from. */
  positions?: PositionLine[];
  /** One line each for anything else. */
  others: string[];
  /** For EVM: gas limit × max fee per gas, which is what Injective charges (no refund of
   *  unused gas). On another chain, in its coin (`native:<chain>`). */
  fee: Coin[];
  memo: string;
  /** For Solana: every memo instruction's text, in order (a transaction can carry several). */
  memos?: string[];
  evm: boolean;
  /** For Cosmos: the messages a send or conversion card above stands for, by index. Any
   *  other message is shown in full. */
  carded?: Set<number>;
};

const obj = (v: unknown): Record<string, unknown> | null => (typeof v === "object" && v !== null && !Array.isArray(v) ? (v as Record<string, unknown>) : null);
const text = (v: unknown): string | null => (typeof v === "string" ? v : null);
const coins = (v: unknown): Coin[] => (Array.isArray(v) ? v.filter((c): c is Coin => typeof obj(c)?.["denom"] === "string" && typeof obj(c)?.["amount"] === "string") : []);

const NATIVE = "0x0000000000000000000000000000000000000000";

/** Names Choice's contracts, Permit2 and Circle's bridge go by, where the review names a
 *  spender. */
/** Whether a finding is info a card on the review already says, so the review can leave its
 *  line out: an order's at the same market, side, quantity and price; a cancel's on the same
 *  market; an approval's of the same token to the same spender for the same amount (and, for
 *  Permit2, the same end); a swap's of the same amounts in and at least out. A finding that
 *  matches no card, or warns (amber, red), always shows. */
export function cardSays(f: Finding, view: Pick<Shown, "swaps" | "approvals" | "trades" | "cancels">, marginCardSays: boolean): boolean {
  if (f.level !== "info") return false;
  const p = (typeof f.params === "object" && f.params !== null ? f.params : {}) as Record<string, unknown>;
  const same = (a: unknown, b: unknown) => typeof a === "string" && typeof b === "string" && a.toLowerCase() === b.toLowerCase();
  switch (f.rule) {
    case "derivative_order":
      return (view.trades ?? []).some((t) => same(p["market_id"], t.marketId) && p["side"] === t.side && p["quantity"] === t.quantity && p["price"] === t.price);
    case "cancel_order":
      return (view.cancels ?? []).some((c) => same(p["market_id"], c.marketId));
    case "position_margin":
      return marginCardSays;
    case "allowance":
    case "turbo_allowance":
    case "permit2_limited":
    case "permit2_turbo":
      return view.approvals.some(
        (a) =>
          a.contract !== undefined &&
          same(p["token"], a.contract) &&
          same(p["spender"], a.spender) &&
          p["amount"] === a.amount &&
          (a.via === "token" ? f.rule === "allowance" || f.rule === "turbo_allowance" : (f.rule === "permit2_limited" || f.rule === "permit2_turbo") && p["expiration"] === a.until),
      );
    case "swap":
      return view.swaps.some((w) => p["amount_in"] === w.from.amount && p["minimum_out"] === w.minimum.amount);
    default:
      return false;
  }
}

export function spenderName(network: NetworkId, a: string): string | null {
  const c = NETWORKS[network].choice;
  const is = (x: string | null) => x !== null && x.toLowerCase() === a.toLowerCase();
  return is(c.permit2) ? "Permit2" : is(c.aggregator) ? "Choice's aggregator" : is(c.universalRouter) ? "Choice's router" : is(NETWORKS[network].cctp.tokenMessenger) ? "Circle's bridge (CCTP)" : null;
}

/** A site's text as it will be signed, with what can't be seen made visible: control,
 *  bidi, zero-width and line-separator characters show as their code point, as ⟨U+202E⟩.
 *  Line breaks and tabs stay as they are. */
export function visible(s: string): string {
  return s.replace(/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/gu, (c) => (c === "\n" || c === "\t" ? c : `⟨U+${c.codePointAt(0)!.toString(16).toUpperCase().padStart(4, "0")}⟩`));
}

/** `swap`, when given, names the wallet keys of a step's two tokens (a swap's, or a bridge
 *  transfer's USDC on both sides), so amounts show as the tokens the user picked. */
export function shown(display: SendReview["display"], network: NetworkId, swap?: Pick<SwapStepInfo, "from" | "to">, findings?: Finding[]): Shown {
  const net = NETWORKS[network];
  if (display.kind === "solana_transaction") return solanaShown(display as SolanaDisplay, net.solana.name, findings ?? []);
  if (display.kind === "evm_transaction") {
    const d = display as EvmDisplay;
    // Signed on another EVM chain than Injective's: its fee is in that chain's coin.
    const feeDenom = d.chain !== net.evm ? `native:${d.chain}` : net.feeDenom;
    const base = { fee: [{ denom: feeDenom, amount: d.max_gas_cost }], memo: "", evm: true, converts: [], stakes: [], revokes: [], votes: [], swaps: [], bridges: [], mints: [], approvals: [], nfts: [], moves: [] };
    // On another EVM chain than Injective's: its coin and its USDC have their own keys.
    const here = chainByCaip2(network, d.chain);
    const away = here?.kind === "evm" ? here : undefined;
    const coin = away ? chainCoin(away.caip2) : net.feeDenom;
    // Native coin the transaction carries besides a token call, a swap's own input or a
    // bridge: a send of its own. (A plain call shows it on its contract-call card.)
    const nativeIn = d.call.type === "swap" && (d.call as EvmSwapCall).token_in.toLowerCase() === NATIVE && (d.call as EvmSwapCall).amount_in === d.value;
    const attached = d.value !== "0" && !nativeIn ? [{ coins: [{ denom: coin, amount: d.value }], to: d.to }] : [];
    // An address as a wallet key: the chain's coin, the swap's own tokens, USDC on another
    // chain, or an EVM token.
    const key = (a: string, side?: "from" | "to") => {
      if (a.toLowerCase() === NATIVE) return away ? chainCoin(away.caip2) : net.feeDenom;
      // The token the user picked, only when the decoded contract is the one the wallet binds
      // it to without asking an LCD (a listed token's pinned pair, an ERC20's own key, a
      // built-in chain's USDC). Any other contract, an unlisted denom's LCD pair included, is
      // shown as itself (run-2 C4).
      if (swap && side) {
        const picked = swap[side];
        const bound = picked.startsWith("usdc:") ? cctpChainByCaip2(network, picked.slice(5))?.usdc : boundErc20(network, picked);
        if (typeof bound === "string" && bound.toLowerCase() === a.toLowerCase()) return picked;
        return evmDenom(a);
      }
      if (away && !away.added && a.toLowerCase() === away.usdc.toLowerCase()) return chainUsdc(away.caip2);
      return evmDenom(a);
    };
    if (d.call.type === "swap") {
      const c = d.call as EvmSwapCall;
      const venues = [...new Set(c.venues.map((v) => v.venue))];
      return {
        ...base,
        sends: attached,
        others: [],
        swaps: [
          {
            from: { denom: key(c.token_in, "from"), amount: c.amount_in },
            minimum: { denom: key(c.token_out, "to"), amount: c.minimum_out },
            recipient: c.recipient,
            feeBps: c.fee_bps,
            venues,
            executor: c.executor,
          },
        ],
      };
    }
    // A sale straight through Injective's swap precompile (run-6: shown only as a selector).
    if (d.call.type === "orderbook_swap") {
      const c = d.call;
      return {
        ...base,
        sends: attached,
        others: [],
        swaps: [
          {
            from: { denom: c.token_in_denom ?? key(c.token_in), amount: c.amount_in },
            minimum: { denom: c.token_out_denom ?? `market ${c.market}`, amount: c.minimum_out },
            recipient: c.recipient,
            feeBps: 0,
            venues: ["INJ orderbook"],
            executor: "precompile",
          },
        ],
      };
    }
    if (d.call.type === "bridge") {
      const c = d.call;
      const usdc = key(c.token, "from");
      const at = (amount: string) => ({ denom: usdc, amount });
      const delivery = c.delivery === "claim" ? "anyone" : c.delivery;
      return {
        ...base,
        sends: attached,
        others: [],
        bridges: [{ coin: at(c.amount), maxFee: at(c.max_fee), from: d.network.name, chain: c.chain, recipient: c.recipient, owner: c.account_owner, delivery, caller: delivery === "gas_drop" ? null : c.destination_caller, dropFee: c.max_drop_fee === null ? null : at(c.max_drop_fee), least: at(c.least) }],
      };
    }
    if (d.call.type === "bridge_receive") {
      const c = d.call;
      const usdc = key(c.token, "to");
      return { ...base, sends: attached, others: [], mints: [{ coin: { denom: usdc, amount: c.minted }, fee: { denom: usdc, amount: c.fee }, chain: c.chain, recipient: c.recipient }] };
    }
    if (d.call.type === "cl_decrease") {
      const c = d.call;
      return {
        ...base,
        sends: attached,
        others: [],
        positions: [{ kind: "decrease", id: c.token_id, liquidity: c.liquidity, currency0: c.currency0, currency1: c.currency1, min0: c.amount0_min, min1: c.amount1_min, recipient: c.recipient }],
      };
    }
    if (d.call.type === "cl_increase") {
      const c = d.call;
      return {
        ...base,
        sends: attached,
        others: [],
        positions: [{ kind: "increase", id: c.token_id, liquidity: c.liquidity, currency0: c.currency0, currency1: c.currency1, max0: c.amount0_max, max1: c.amount1_max }],
      };
    }
    if (d.call.type === "approve" && d.call.amount !== "0") {
      return { ...base, sends: attached, others: [], approvals: [{ token: key(d.to, "from"), spender: d.call.spender, amount: d.call.amount, via: "token", contract: d.to }] };
    }
    if (d.call.type === "permit2_approve") {
      const c = d.call;
      return { ...base, sends: attached, others: [], approvals: [{ token: key(c.token, "from"), spender: c.spender, amount: c.amount, via: "permit2", until: c.expiration, contract: c.token }] };
    }
    const call = d.call as Record<string, unknown>;
    if (call["type"] === "nft_transfer" && text(call["from"])?.toLowerCase() === d.from.toLowerCase() && text(call["to"]) && text(call["token_id"])) {
      const amount = text(call["amount"]);
      return { ...base, sends: attached, others: [], nfts: [{ collection: d.to, tokenId: text(call["token_id"])!, to: text(call["to"])!, ...(amount ? { amount } : {}) }] };
    }
    if (d.call.type === "erc20_transfer") return { ...base, sends: [{ coins: [{ denom: key(d.to), amount: d.call.amount }], to: d.call.to }, ...attached], others: [] };
    if (d.call.type === "transfer") return { ...base, sends: [{ coins: [{ denom: coin, amount: d.value }], to: d.to }], others: [] };
    // approve(spender, 0): an allowance taken back.
    const revoke = /^0x095ea7b3(0{24}[0-9a-fA-F]{40})(0{64})$/.exec(String((d as { data?: unknown }).data ?? ""));
    if (revoke) return { ...base, sends: [], revokes: [{ kind: "allowance", token: evmDenom(d.to), spender: `0x${revoke[1]!.slice(24)}` }], others: [] };
    return { ...base, sends: [], others: [`Contract call to ${d.to}`] };
  }
  const c = display as CosmosDisplay;
  const carded = new Set<number>();
  const out: Shown = { sends: [], nfts: [], moves: [], swaps: [], bridges: [], mints: [], approvals: [], converts: [], stakes: [], revokes: [], votes: [], others: [], fee: c.fee.amount, memo: c.memo, evm: false, carded };
  for (const [i, msg] of c.messages.entries()) {
    const m = msg as Record<string, unknown>;
    const kind = STAKE_KINDS[String(m["type"])];
    const validator = text(m["validator"]) ?? text(m["from_validator"]);
    if (m["type"] === "authz_revoke" && m["granter"] === c.signer && text(m["grantee"]) && text(m["msg_type_url"])) {
      out.revokes.push({ kind: "grant", grantee: text(m["grantee"])!, msgTypeUrl: text(m["msg_type_url"])! });
      continue;
    }
    if (m["type"] === "fee_revoke" && m["granter"] === c.signer && text(m["grantee"])) {
      out.revokes.push({ kind: "fee", grantee: text(m["grantee"])! });
      continue;
    }
    if (m["type"] === "set_withdraw_address" && m["delegator"] === c.signer && m["withdraw_address"] === c.signer) {
      out.revokes.push({ kind: "rewards" });
      continue;
    }
    const sub = text(m["subaccount_id"]);
    const [moved] = coins([m["amount"]]);
    if (m["sender"] === c.signer && moved) {
      const own = ownNonce(c.signer, sub);
      if (m["type"] === "exchange_withdraw" && own !== null) {
        out.moves.push({ from: own, to: null, coin: moved });
        continue;
      }
      if (m["type"] === "exchange_deposit" && own !== null) {
        out.moves.push({ from: null, to: own, coin: moved });
        continue;
      }
      // Into another account's trading account: it leaves this one, like a send.
      if (m["type"] === "exchange_deposit" && sub && /^0x[0-9a-fA-F]{64}$/.test(sub)) {
        out.sends.push({ coins: [moved], to: sub });
        continue;
      }
      const from = ownNonce(c.signer, m["source_subaccount_id"]);
      const to = ownNonce(c.signer, m["destination_subaccount_id"]);
      if (m["type"] === "subaccount_transfer" && from !== null && to !== null) {
        out.moves.push({ from, to, coin: moved });
        continue;
      }
    }
    // Margin into or out of a position, from and back to its own trading account.
    if (m["type"] === "position_margin" && m["sender"] === c.signer && typeof m["add"] === "boolean" && text(m["market_id"]) && typeof m["amount"] === "string" && /^[0-9]+(\.[0-9]+)?$/.test(m["amount"])) {
      const from = ownNonce(c.signer, m["source_subaccount_id"]);
      if (from !== null && from === ownNonce(c.signer, m["destination_subaccount_id"])) {
        (out.margins ??= []).push({ marketId: text(m["market_id"])!, add: m["add"], amount: m["amount"], nonce: from });
        continue;
      }
    }
    const side = m["side"];
    const dec = (v: unknown) => (typeof v === "string" && /^[0-9]+(\.[0-9]+)?$/.test(v) ? v : null);
    if (m["type"] === "derivative_market_order" && m["sender"] === c.signer && sub && /^0x[0-9a-f]{64}$/.test(sub) && text(m["market_id"]) && (side === "buy" || side === "sell") && dec(m["price"]) && dec(m["quantity"]) && dec(m["margin"])) {
      (out.trades ??= []).push({ marketId: text(m["market_id"])!, side, price: dec(m["price"])!, quantity: dec(m["quantity"])!, margin: dec(m["margin"])!, reduce: m["margin"] === "0", nonce: parseInt(sub.slice(42), 16) });
      continue;
    }
    // A limit order on a perp market, plain or post-only, with no trigger: as the order ticket
    // builds it. Anything else of this kind shows in full.
    if (m["type"] === "exchange_order" && m["book"] === "derivative" && m["limit"] === true && m["atomic"] !== true && (m["trigger"] ?? null) === null && m["sender"] === c.signer && sub && /^0x[0-9a-f]{64}$/.test(sub) && text(m["market_id"]) && (side === "buy" || side === "sell") && dec(m["price"]) && dec(m["quantity"]) && dec(m["margin"])) {
      (out.trades ??= []).push({ marketId: text(m["market_id"])!, side, price: dec(m["price"])!, quantity: dec(m["quantity"])!, margin: dec(m["margin"])!, reduce: m["margin"] === "0", nonce: parseInt(sub.slice(42), 16), limit: true, postOnly: m["post_only"] === true });
      continue;
    }
    // A take profit or stop loss on a position: a reduce-only market order that waits for the
    // mark to reach its trigger, as the position screen builds it.
    const trig = obj(m["trigger"]);
    // Or one resting at its price once it fires (a take-profit level), or a stop-limit that
    // opens a position, with its margin.
    if (m["type"] === "exchange_order" && m["book"] === "derivative" && typeof m["limit"] === "boolean" && m["atomic"] !== true && m["post_only"] !== true && dec(m["margin"]) && (m["limit"] === true || m["margin"] === "0") && trig && (trig["kind"] === "take" || trig["kind"] === "stop") && typeof trig["rising"] === "boolean" && dec(trig["price"]) && m["sender"] === c.signer && sub && /^0x[0-9a-f]{64}$/.test(sub) && text(m["market_id"]) && (side === "buy" || side === "sell") && dec(m["price"]) && dec(m["quantity"])) {
      const margin = dec(m["margin"])!;
      (out.trades ??= []).push({ marketId: text(m["market_id"])!, side, price: dec(m["price"])!, quantity: dec(m["quantity"])!, margin, reduce: margin === "0", nonce: parseInt(sub.slice(42), 16), ...(m["limit"] === true ? { limit: true } : {}), trigger: { kind: trig["kind"], price: dec(trig["price"])!, rising: trig["rising"] } });
      continue;
    }
    const hash = text(m["order_hash"]);
    if (m["type"] === "cancel_order" && m["book"] === "derivative" && m["sender"] === c.signer && sub && /^0x[0-9a-f]{64}$/.test(sub) && text(m["market_id"]) && hash && /^0x[0-9a-fA-F]{64}$/.test(hash)) {
      (out.cancels ??= []).push({ marketId: text(m["market_id"])!, hash, nonce: parseInt(sub.slice(42), 16) });
      continue;
    }
    if (m["type"] === "fee_grant" && m["granter"] === c.signer && text(m["grantee"])) {
      out.others.push(`Gas for ${text(m["grantee"])}: this account pays its fees, up to the limit, for the listed messages`);
      continue;
    }
    if (m["type"] === "set_withdraw_address" && m["delegator"] === c.signer && text(m["withdraw_address"])) {
      out.others.push(`Staking rewards go to ${text(m["withdraw_address"])} from now on`);
      continue;
    }
    const decrease = obj(m["call"]);
    // A plain decrease only: one that also sets when the rest ends isn't a revoke.
    if (m["type"] === "execute_contract" && m["sender"] === c.signer && decrease?.["type"] === "cw20_decrease_allowance" && (decrease["expires"] ?? null) === null && text(m["contract"]) && text(decrease["spender"])) {
      out.revokes.push({ kind: "allowance", token: cw20Denom(text(m["contract"])!), spender: text(decrease["spender"])! });
      continue;
    }
    const option = text(m["option"]);
    if (m["type"] === "vote" && m["voter"] === c.signer && (typeof m["proposal_id"] === "number" || typeof m["proposal_id"] === "string") && (option === "yes" || option === "no" || option === "abstain" || option === "no_with_veto")) {
      out.votes.push({ proposal: String(m["proposal_id"]), option });
      continue;
    }
    if (kind && validator && m["delegator"] === c.signer) {
      const [amount] = coins([m["amount"]]);
      const to = text(m["to_validator"]) ?? text(m["receiver"]);
      out.stakes.push({ kind, validator, ...(to ? { to } : {}), ...(amount ? { amount } : {}) });
      continue;
    }
    if (m["type"] === "bank_send" && text(m["to"])) {
      out.sends.push({ coins: coins(m["amount"]), to: text(m["to"])! });
      carded.add(i);
      continue;
    }
    const contract = text(m["contract"]);
    const call = obj(m["call"]);
    if (m["type"] === "execute_contract" && contract && isContractAddress(contract) && call) {
      const funds = coins(m["funds"]);
      const amount = text(call["amount"]);
      // A CW721 transfer gives one of the signer's NFTs away.
      if (call["type"] === "nft_transfer" && m["sender"] === c.signer && text(call["recipient"]) && text(call["token_id"]) && funds.length === 0) {
        out.nfts.push({ collection: contract, tokenId: text(call["token_id"])!, to: text(call["recipient"])! });
        continue;
      }
      // A CW20 transfer moves the token held in `contract`.
      if (call["type"] === "cw20_transfer" && amount && text(call["recipient"]) && funds.length === 0) {
        out.sends.push({ coins: [{ denom: cw20Denom(contract), amount }], to: text(call["recipient"])! });
        carded.add(i);
        continue;
      }
      // Sending a CW20 to the adapter (with an empty message) mints its bank form to the sender.
      if (call["type"] === "cw20_send" && amount && call["contract"] === net.cw20Adapter && call["msg"] === "" && funds.length === 0) {
        out.converts.push({ from: { denom: cw20Denom(contract), amount }, to: { denom: adapterDenom(network, contract), amount }, recipient: c.signer });
        carded.add(i);
        continue;
      }
      // Redeeming at the adapter burns the attached bank form and returns the CW20. One that
      // hands it to a contract's hook (redeem_and_send) is a contract call, not a conversion.
      if (call["type"] === "adapter_redeem" && call["hook"] === undefined && contract === net.cw20Adapter && funds.length === 1) {
        const inner = adapterCw20(network, funds[0]!.denom);
        if (inner) {
          out.converts.push({ from: funds[0]!, to: { denom: cw20Denom(inner), amount: funds[0]!.amount }, recipient: text(call["recipient"]) ?? c.signer });
          carded.add(i);
          continue;
        }
      }
      out.others.push(`Contract call to ${contract}`);
      continue;
    }
    out.others.push(String(m["type"] ?? "message"));
  }
  return out;
}

const short = (a: string) => (a.length > 12 ? `${a.slice(0, 4)}…${a.slice(-4)}` : a);

/** A Solana transaction, in the review's terms: SOL and tokens the signer sends (a token to
 *  the wallet whose account it is, when the vault could tell), approvals, a CCTP burn to
 *  Injective, and one line for anything else. Compute budget instructions are its fee.
 *  `findings`: the review's risk findings. A delegate the simulation shows, that no
 *  instruction already says, is the allowance the transaction leaves: its card replaces
 *  the instruction's for that delegate and token (run-2 C2). */
function solanaShown(d: SolanaDisplay, cluster: string, findings: Finding[]): Shown {
  const out: Shown = { sends: [], nfts: [], moves: [], swaps: [], bridges: [], mints: [], approvals: [], converts: [], stakes: [], revokes: [], votes: [], others: [], fee: [{ denom: "sol", amount: d.fee.total }], memo: "", memos: [], evm: false };
  /** The token account an instruction's approval card is for. */
  const approvedFrom = new Map<ApprovalLine, string>();
  for (const s of d.instructions) {
    const name = s.program_name ?? short(s.program);
    switch (s.type) {
      case "compute_budget":
        break;
      case "sol_transfer":
        if (s.from === d.signer) out.sends.push({ coins: [{ denom: "sol", amount: s.lamports }], to: s.to });
        else out.others.push(`Moves SOL from ${short(s.from)} to ${short(s.to)}`);
        break;
      case "transfer_with_seed":
        // From an account derived from this one, which only it signs for: its SOL, sent.
        if (s.base === d.signer && s.to !== d.signer) out.sends.push({ coins: [{ denom: "sol", amount: s.lamports }], to: s.to });
        else out.others.push(`Moves SOL from ${short(s.from)} to ${s.to === d.signer ? "this account" : short(s.to)}`);
        break;
      case "token_transfer": {
        // A plain Transfer names no token: the one its source account holds, as the vault read it.
        const mint = s.mint ?? s.source_mint ?? null;
        const to = s.destination_owner ?? s.destination;
        if (s.authority === d.signer && mint) out.sends.push({ coins: [{ denom: `spl:${mint}`, amount: s.amount }], to });
        // Signed for by this account, whatever the token: its amount is always shown.
        else if (s.authority === d.signer) out.others.push(`Sends ${s.amount} base units of an unnamed token from ${short(s.source)} to ${short(to)}`);
        else out.others.push(`Moves tokens to ${short(to)}`);
        break;
      }
      case "create_token_account":
        if (s.owner !== d.signer) out.others.push(`Opens ${short(s.owner)}'s account for this token, paying its rent`);
        break;
      case "token_approve": {
        const card: ApprovalLine = { token: s.mint ? `spl:${s.mint}` : s.source, spender: s.delegate, amount: s.amount, via: "token" };
        out.approvals.push(card);
        approvedFrom.set(card, s.source);
        break;
      }
      case "bridge": {
        const usdc = `spl:${s.token}`;
        const at = (amount: string) => ({ denom: usdc, amount });
        out.bridges.push({
          coin: at(s.amount),
          maxFee: at(s.max_fee),
          from: cluster,
          chain: s.chain,
          recipient: s.recipient,
          owner: null,
          delivery: s.delivery === "caller" ? "hook" : s.delivery,
          caller: null,
          dropFee: s.max_drop_fee === null ? null : at(s.max_drop_fee),
          least: at(s.least),
        });
        break;
      }
      case "bridge_reclaim":
        out.others.push("Takes back the rent of a finished bridge transfer's record");
        break;
      case "memo":
        out.memos!.push(s.text ?? `0x${s.hex}`);
        break;
      case "assign":
        out.others.push(`Hands ${short(s.account)} to ${s.owner_name ?? short(s.owner)}`);
        break;
      case "allocate":
        out.others.push(`Puts ${s.space} bytes of data on ${s.account === d.signer ? "this account" : short(s.account)}`);
        break;
      case "nonce_withdraw":
        // This account as the nonce's authority: its SOL, sent.
        if (s.signers.includes(d.signer) && s.to !== d.signer) out.sends.push({ coins: [{ denom: "sol", amount: s.lamports }], to: s.to });
        else out.others.push(`Takes SOL out of nonce account ${short(s.nonce)} to ${s.to === d.signer ? "this account" : short(s.to)}`);
        break;
      case "nonce_authorize":
        out.others.push(`Gives nonce account ${short(s.nonce)}, and its SOL, to ${short(s.new_authority)}`);
        break;
      case "token_set_authority":
        out.others.push(`Gives control of ${short(s.account)} to ${s.new_authority ? short(s.new_authority) : "nobody"}`);
        break;
      case "token_close":
        out.others.push(`Closes token account ${short(s.account)}; its SOL goes to ${short(s.destination)}`);
        break;
      case "stake_authorize":
        out.others.push(
          s.authority_kind === "withdrawer"
            ? `Gives stake account ${short(s.stake)}, and its SOL, to ${short(s.new_authority)}`
            : `Lets ${short(s.new_authority)} manage stake account ${short(s.stake)}`,
        );
        break;
      case "stake_withdraw":
        // Staked SOL to someone else is a send; to this account, unstaking.
        if (s.authority === d.signer && s.to !== d.signer) out.sends.push({ coins: [{ denom: "sol", amount: s.lamports }], to: s.to });
        else out.others.push(`Takes SOL out of stake account ${short(s.stake)} to ${s.to === d.signer ? "this account" : short(s.to)}`);
        break;
      case "unreadable":
        out.others.push(`${name}: an instruction the wallet can't read`);
        break;
      case "program":
        out.others.push(`${name}: the wallet can't read what this does`);
        break;
      default:
        out.others.push(`${name}: ${s.type.replaceAll("_", " ")}`);
    }
  }
  for (const f of findings) {
    const p = (f.params ?? {}) as { simulated?: unknown; account?: unknown; to?: unknown; token?: unknown; amount?: unknown };
    if ((f.rule !== "solana_delegate" && f.rule !== "solana_unlimited_delegate") || p.simulated !== true) continue;
    if (typeof p.to !== "string" || typeof p.token !== "string" || typeof p.amount !== "string") continue;
    const token = `spl:${p.token}`;
    const spender = p.to;
    const account = typeof p.account === "string" ? p.account : null;
    // Only an instruction's card for the same token account, delegate and token: another
    // simulated delegate's card, or an approval from another account, stays.
    out.approvals = out.approvals.filter((a) => {
      const from = approvedFrom.get(a);
      return !(from !== undefined && a.spender === spender && a.token === token && (account === null || from === account));
    });
    out.approvals.push({ token, spender, amount: p.amount, via: "token" });
  }
  return out;
}

/** A coin a contract call attaches, in whole tokens where the wallet knows the decimals; a
 *  symbol the wallet doesn't list (its creator chose it) has the denom beside it. */
export function attached(c: Coin, t: TokenInfo | undefined): string {
  if (!t) return `${c.amount} ${shortDenom(c.denom)}`;
  const figure = `${formatUnits(c.amount, t.decimals)} ${t.symbol}`;
  return t.known ? figure : `${figure} (${shortDenom(c.denom)})`;
}
