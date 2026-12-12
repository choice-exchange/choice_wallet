// Activity (a pane of the Wallet tab): what each recent transaction did to this account, newest first, from
// the user's own endpoints (Blockscout only finds EVM transfers others made; the LCD has
// the say). Junk (not signed here, and only tokens the filter hides, in or out) sits behind
// a row, like on the home screen. A row opens its details in a sheet, the explorer (Blockscout
// for an EVM one) one tap further.

import { chainByCaip2, chainByKey, explorerBlockUrl, explorerTxUrl, formatShort, formatUnits, NETWORKS } from "@choice-wallet/chain";
import { useEffect, useRef, useState, type ReactNode } from "react";

import { useBackend } from "./backend";
import { chainName } from "./Chains";
import {
  ChartIcon,
  CheckIcon,
  ChevronDownIcon,
  CopyIcon,
  CodeIcon,
  EyeOffIcon,
  GiftIcon,
  GlobeIcon,
  InfoIcon,
  ReceiveIcon,
  RefreshIcon,
  SendIcon,
  StakeIcon,
  SwapIcon,
  WarningIcon,
} from "./icons";
import { Callout, shortAddress } from "./kit";
import { Dropdown } from "./Dropdown";
import { PanelSheet } from "./Sheet";
import { spenderName } from "./review";
import { txNote } from "./txNotes";
import type { ActivityItem, ActivityKind, ActivityPage, Balance, ChainView, Coin, NetworkId, Replies } from "./protocol";
import { useRequest } from "./request";
import { ACTIVITY_FRESH_MS, liquidationValue, merge, rowSymbol, type ActivityState } from "./activityState";
import { hiddenWhy } from "./tokenFilter";
import { accountName } from "./tradingAccounts";
import { TokenMark } from "./TokenMark";

const TITLE: Record<ActivityKind, string> = {
  send: "Sent",
  receive: "Received",
  swap: "Swap",
  convert: "Converted",
  approve: "Approved",
  bridge: "Bridged",
  contract: "Contract call",
  evm: "EVM transaction",
  orderbook: "Trade",
  ibc: "Sent to another chain",
  stake: "Staked",
  unstake: "Unstaked",
  redelegate: "Stake moved",
  rewards: "Rewards claimed",
  liquidation: "Liquidated",
  other: "Transaction",
};

const ICON: Record<ActivityKind, (p: { size?: number }) => ReactNode> = {
  send: SendIcon,
  receive: ReceiveIcon,
  swap: SwapIcon,
  convert: SwapIcon,
  approve: CheckIcon,
  bridge: GlobeIcon,
  contract: CodeIcon,
  evm: CodeIcon,
  orderbook: ChartIcon,
  ibc: GlobeIcon,
  stake: StakeIcon,
  unstake: StakeIcon,
  redelegate: StakeIcon,
  rewards: GiftIcon,
  liquidation: WarningIcon,
  other: InfoIcon,
};

type Tokens = ActivityPage["tokens"];

/** The Activity pane's filter: every row, or one sort of transaction. */
type ActivityFilter = "all" | "transfers" | "swaps" | "trading" | "staking" | "other";
const GROUP: Record<ActivityKind, Exclude<ActivityFilter, "all">> = {
  send: "transfers",
  receive: "transfers",
  bridge: "transfers",
  ibc: "transfers",
  swap: "swaps",
  convert: "swaps",
  orderbook: "trading",
  liquidation: "trading",
  stake: "staking",
  unstake: "staking",
  redelegate: "staking",
  rewards: "staking",
  approve: "other",
  contract: "other",
  evm: "other",
  other: "other",
};
const FILTERS: readonly (readonly [ActivityFilter, string])[] = [
  ["all", "All"],
  ["transfers", "Transfers"],
  ["swaps", "Swaps"],
  ["trading", "Trading"],
  ["staking", "Staking"],
  ["other", "Other"],
];

/** Where a transaction opens: its chain's explorer. */
export function txUrl(network: NetworkId, a: ActivityItem): string {
  // A liquidation: the liquidator's transaction, or its block when the node didn't confirm one.
  if (a.liquidation) return a.liquidation.tx ? explorerTxUrl(NETWORKS[network], a.liquidation.tx) : explorerBlockUrl(NETWORKS[network], a.height);
  // A resting order's fill with no transaction to name: its block.
  if (unkeyed(a)) return explorerBlockUrl(NETWORKS[network], a.height);
  return a.chain?.startsWith("eip155:")
    ? (chainByCaip2(network, a.chain)?.explorerTx ?? "").replace("{hash}", a.hash)
    : a.chain
      ? NETWORKS[network].solana.explorerTx.replace("{hash}", a.hash)
      : explorerTxUrl(NETWORKS[network], a.evmHash ?? a.hash);
}

/** The Wallet tab's Activity pane, for the chain picked. `kept`: what it showed last (this
 *  popup session, or the saved copy from disk). `onKeep` gets every change, for the next
 *  visit. */
export function ActivityPane({
  network,
  chain,
  kept,
  onKeep,
}: {
  network: NetworkId;
  /** Whose history: Injective's, the account's Solana key's, or an EVM chain's. */
  chain: ChainView;
  kept?: ActivityState | null;
  onKeep?: (s: ActivityState) => void;
}) {
  const backend = useBackend();
  const { run, error, busy } = useRequest();
  const [st, setSt] = useState<ActivityState | null>(kept ?? null);
  const [showHidden, setShowHidden] = useState(false);
  const [only, setOnly] = useState<ActivityFilter>("all");
  /** The transaction whose details are open, in a sheet. */
  const [open, setOpen] = useState<ActivityItem | null>(null);
  /** The account's Solana history (its own key), when that's the chain shown. */
  const [sol, setSol] = useState<Replies["solana_activity"] | null>(null);
  const onSolana = chain === "solana";
  /** An EVM chain beside Injective: its history, page by page. */
  const evmChain = chainByKey(network, chain)?.kind === "evm" ? chainByKey(network, chain) : undefined;
  const [evm, setEvm] = useState<Replies["chain_activity"] | null>(null);
  const live = useRef(true);

  /** `poll`: the host said something landed, not the user's use (run-2 C10). */
  async function load(p: number, poll = false) {
    if (onSolana) return loadSolana(undefined, poll);
    if (evmChain) return loadChain(1, poll);
    const r = await run({ type: "activity", page: p, poll });
    if (r && live.current) setSt((prev) => merge(prev, r, p, Date.now()));
  }

  async function loadSolana(before?: string, poll = false) {
    const r = await run({ type: "solana_activity", ...(before ? { before } : {}), poll });
    if (!r || !live.current) return;
    setSol((prev) => (before && prev ? { items: [...prev.items, ...r.items], tokens: { ...prev.tokens, ...r.tokens }, next: r.next } : r));
  }

  async function loadChain(p: number, poll = false) {
    const r = await run({ type: "chain_activity", chain, page: p, poll });
    if (!r || !live.current) return;
    setEvm((prev) => (p > 1 && prev ? { ...r, items: [...prev.items, ...r.items.filter((i) => !prev.items.some((x) => x.hash === i.hash))], tokens: { ...prev.tokens, ...r.tokens } } : r));
  }

  useEffect(() => {
    if (st) onKeep?.(st);
  }, [st]);

  // Shown at once; asked again only when it is old, or when something happened.
  useEffect(() => {
    live.current = true;
    if (onSolana || evmChain || !kept || Date.now() - kept.at > ACTIVITY_FRESH_MS) void load(1);
    const off = backend.onRefresh?.(() => void load(1, true));
    return () => {
      live.current = false;
      off?.();
    };
  }, [network, chain]);

  // A saved copy that arrives after the tab opened (the wallet reads it from disk at start).
  useEffect(() => {
    if (kept && st === null) setSt(kept);
  }, [kept]);

  const other = onSolana || evmChain !== undefined;
  const items = onSolana ? (sol?.items ?? null) : evmChain ? (evm?.items ?? null) : (st?.items ?? null);
  const tokens: Tokens = onSolana ? (sol?.tokens ?? {}) : evmChain ? (evm?.tokens ?? {}) : (st?.tokens ?? {});
  const validators = st?.validators ?? {};
  const filter = st?.filter ?? null;
  const page = st?.page ?? 1;
  const more = st?.more ?? false;
  const cutoff = st?.cutoff ?? null;
  const indexDown = st?.indexDown ?? false;
  const liquidationsDown = st?.liquidationsDown ?? false;

  const fee = NETWORKS[network].feeDenom;
  /** Junk: not signed here, and every token it moved is one the filter hides. Out counts
   *  too: any contract can log a "transfer" from this account of a token it made up. */
  const junk = (a: ActivityItem) =>
    filter !== null &&
    !a.signed &&
    a.changes.length > 0 &&
    a.changes.every((c) => {
      const t = tokens[c.denom];
      const b: Balance = { denom: c.denom, symbol: t?.symbol ?? "", name: t?.name ?? "", decimals: t?.decimals ?? 0, known: t?.known ?? false, amount: "0", ...(t?.onChoice ? { onChoice: true } : {}) };
      return hiddenWhy(b, filter, fee) !== null;
    });
  const loaded = other ? (items ?? []) : (items ?? []).filter((a) => cutoff === null || BigInt(a.height) >= BigInt(cutoff));
  const hiddenCount = loaded.filter(junk).length;
  const visible = showHidden ? loaded : loaded.filter((a) => !junk(a));

  // The filters with rows in what's loaded (and the one picked, so it can be picked back).
  const present = new Set(visible.map((a) => GROUP[a.kind]));
  const filters = FILTERS.filter(([f]) => f === "all" || f === only || present.has(f));
  const rows = only === "all" ? visible : visible.filter((a) => GROUP[a.kind] === only);

  // Group by local day.
  const groups: { day: string; rows: ActivityItem[] }[] = [];
  for (const a of rows) {
    const day = dayLabel(a.time);
    const last = groups[groups.length - 1];
    if (last && last.day === day) last.rows.push(a);
    else groups.push({ day, rows: [a] });
  }

  return (
    <>
      <div className="pane-head">
        <span className="meta">On {chainName(chain, network)}</span>
        <span className="pane-head-end">
          {/* What to show, in a menu: one pill rather than a row of them. */}
          {filters.length > 2 && <Dropdown quiet label="Show" value={only} options={filters.map(([key, label]) => ({ key, label }))} onChange={setOnly} />}
          <button className={busy ? "icon-btn busy" : "icon-btn"} aria-label="Refresh activity" disabled={busy} onClick={() => void load(1)}>
            <RefreshIcon size={18} />
          </button>
        </span>
      </div>
      {error && <Callout level="amber">{error}</Callout>}
      {items === null ? (
        !error && [0, 1, 2, 3].map((i) => <div key={i} className="skeleton" style={{ height: 44 }} />)
      ) : visible.length === 0 && hiddenCount === 0 && !more && !sol?.next && !evm?.next ? (
        <p className="empty">No activity yet.</p>
      ) : (
        <>
          {rows.length === 0 && visible.length > 0 && <p className="empty">No {FILTERS.find(([f]) => f === only)![1].toLowerCase()} in what&apos;s loaded.</p>}
          {groups.map((g) => (
            <div key={g.day} className="activity-group">
              <div className="eyebrow">{g.day}</div>
              <div className="activity-list">
                {g.rows.map((a) => (
                  <ActivityRow
                    key={a.hash}
                    a={a}
                    tokens={tokens}
                    validators={validators}
                    network={network}
                    dim={junk(a)}
                    onOpen={() => setOpen(a)}
                  />
                ))}
              </div>
            </div>
          ))}
          {hiddenCount > 0 && !showHidden && (
            <button className="hidden-row" onClick={() => setShowHidden(true)}>
              <EyeOffIcon size={16} />
              {hiddenCount} from hidden tokens
              <ChevronDownIcon size={16} />
            </button>
          )}
          {(onSolana ? sol?.next : evmChain ? evm?.next : more) && (
            <button className="btn btn-quiet" disabled={busy} onClick={() => void (onSolana ? loadSolana(sol!.next!) : evmChain ? loadChain(evm!.next!) : load(page + 1))}>
              {busy ? "Loading…" : "Load more"}
            </button>
          )}
        </>
      )}
      {!other && indexDown && <p className="footnote">Blockscout didn't answer, so some EVM transfers may be missing.</p>}
      {!other && liquidationsDown && <p className="footnote">Injective&apos;s indexer didn&apos;t answer, so perp liquidations may be missing.</p>}
      {evmChain && evm?.indexDown && <p className="footnote">The index didn&apos;t answer: only what this wallet sent shows.</p>}
      {evmChain && evm && !evm.indexed && (
        <p className="footnote">Only what this wallet sent on {evmChain.name}. Add an index in Settings for the rest.</p>
      )}
      {open && <TxSheet a={open} tokens={tokens} validators={validators} network={network} onClose={() => setOpen(null)} />}
    </>
  );
}

/** One transaction, as the Activity pane and a token's screen show it. */
export function ActivityRow({ a, tokens, validators, network, dim, onOpen }: { a: ActivityItem; tokens: Tokens; validators: Record<string, string>; /** To name the wallet's own contracts (Permit2, Choice's, Circle's). */ network?: NetworkId; dim: boolean; onOpen: () => void }) {
  if (a.liquidation) return <LiquidationRow a={a} liq={a.liquidation} tokens={tokens} onOpen={onOpen} />;
  const Icon = a.ok ? ICON[a.kind] : WarningIcon;
  const incoming = a.ok && a.changes.length > 0 && a.changes.every((c) => !c.amount.startsWith("-"));
  const revoked = a.approval?.amount === "0";
  const title = rowTitle(a);
  const preposition = prepositionOf(a);
  const party = a.counterparty === undefined ? "" : partyName(a.counterparty, validators, network);
  const who = a.bridge?.recipient && !a.bridge.incoming ? ` · to ${shortAddress(a.bridge.recipient)}` : a.counterparty === undefined ? "" : ` · ${preposition} ${party}`;
  const lines = rowLines(a.changes, tokens);
  // A perp order in its side's colour (closing one in neither); a close shows what it made,
  // in place of the payout it brought back.
  const side = a.ok && a.perp && !a.perp.close ? (a.perp.long ? " long" : " short") : "";
  const pnl = a.ok ? a.perp?.fill?.pnl : undefined;
  // A resting fill whose payout the node's receive confirmed: it carries that transaction.
  const confirmedFill = a.perp?.resting !== undefined && !unkeyed(a);
  const state = a.ok ? perpState(a) : null;
  return (
    <button className={dim ? "activity is-hidden" : "activity"} data-hash={a.evmHash ?? a.hash} onClick={onOpen}>
      <span className={`activity-icon${!a.ok ? " failed" : a.perp ? side : incoming ? " in" : ""}`}>
        <Icon size={18} />
      </span>
      <span className="name">
        <span className="title-line">
          <span className="title-text">{title}</span>
          {!a.ok && <span className="flag red">Failed</span>}
          {/* A resting order's fill is the indexer's word alone, as an unconfirmed liquidation is. */}
          {unkeyed(a) && <span className="flag quiet">Unconfirmed</span>}
        </span>
        <span className="sub">
          {/* A close says so where a liquidation does, in its PnL's colour. */}
          {state && (
            <>
              <span className={state === "Closed" && pnl ? (pnl.amount.startsWith("-") ? "sub-flag" : "sub-flag up") : undefined}>{state}</span> ·{" "}
            </>
          )}
          {timeLabel(a.time)}
          {who}
        </span>
      </span>
      <span className="value">
        {/* A resting fill the node's receive confirmed keeps what the node moved beside the
            indexer's PnL (run-9). */}
        {(!pnl || confirmedFill) && lines.map((c) => (
          <span key={c.denom} className={c.amount.startsWith("-") ? "amount" : "amount in"}>
            {/* A token off the wallet's list keeps its address, under the amount so the row
                doesn't squeeze. */}
            {amountLabel(c, tokens).split(" · ")[0]}
            {amountLabel(c, tokens).includes(" · ") && <span className="amount-addr">{amountLabel(c, tokens).split(" · ")[1]}</span>}
          </span>
        ))}
        {pnl && (
          <span className={`${pnl.amount.startsWith("-") ? "amount down" : "amount in"}${confirmedFill ? " dim" : ""}`} title={confirmedFill ? "PnL, as the indexer reports it" : undefined}>
            {amountLabel(pnl, tokens)}
          </span>
        )}
        {/* Between two of its trading accounts: still the account's, so no sign. */}
        {lines.length === 0 &&
          (a.moved ?? []).slice(0, 2).map((c) => (
            <span key={c.denom} className="amount">
              {amountLabel(c, tokens).replace(/^[-+]/, "")}
            </span>
          ))}
        {a.approval && !revoked && <span className="amount dim">{allowanceLabel(a.approval, tokens)}</span>}
        {!a.ok && lines.length === 0 && !a.moved?.length && (!a.approval || revoked) && a.fee.length > 0 && <span className="amount dim">Fee {amountLabel(a.fee[0]!, tokens).replace(/^[-+]/, "")}</span>}
      </span>
    </button>
  );
}

/** A perp order's row says what it came to: closed, a close or limit order placed and
 *  waiting on the book (none of it filled in its own block), or a resting order that filled
 *  later and opened. Null for anything else, and a market order that opened. */
function perpState(a: ActivityItem): string | null {
  const p = a.perp;
  if (!p?.base) return null;
  if (p.limit && !p.fill) return p.close ? "Close order" : "Limit order";
  if (p.close) return "Closed";
  return p.resting ? "Opened" : null;
}

/** A fill with no transaction to its name (its row's key, not a hash). */
function unkeyed(a: ActivityItem): boolean {
  return a.perp?.resting !== undefined && a.hash.startsWith("fill:");
}

/** What a row shows of what moved: what went out and what came in, one of each (the
 *  largest, by value where both are priced, else by whole tokens). The rest, such as dust a
 *  swap's route handed back, is in the details. */
function rowLines(changes: readonly Coin[], tokens: Tokens): Coin[] {
  if (changes.length <= 2) return [...changes];
  const priced = changes.every((c) => tokens[c.denom]?.priceUsd);
  const size = (c: Coin) => {
    const t = tokens[c.denom];
    const whole = Number(c.amount.replace("-", "")) / 10 ** (t?.decimals ?? 0);
    return priced ? whole * Number(t!.priceUsd) : whole;
  };
  const top = (xs: Coin[]) => xs.reduce<Coin | undefined>((m, c) => (!m || size(c) > size(m) ? c : m), undefined);
  const out = top(changes.filter((c) => c.amount.startsWith("-")));
  const got = top(changes.filter((c) => !c.amount.startsWith("-")));
  return [out, got].filter((c): c is Coin => c !== undefined);
}

/** Kinds the chain's index names loosely, where the wallet's own word for what it sent
 *  (txNotes) says more. */
const NOTED = new Set<ActivityKind>(["orderbook", "contract", "evm", "other", "approve"]);

function rowTitle(a: ActivityItem): string {
  const revoked = a.approval?.amount === "0";
  const note = NOTED.has(a.kind) && !a.perp?.base && !revoked ? txNote([a.hash, a.evmHash]) : undefined;
  if (note) return note;
  // A perp order by its market and the position's side: "ZETA short"; closing a long is a sell.
  if (a.perp?.base) return `${a.perp.base} ${a.perp.long !== a.perp.close ? "long" : "short"}`;
  return a.kind === "other" || a.kind === "orderbook" ? (a.label ?? TITLE[a.kind]) : revoked ? "Approval removed" : a.kind === "bridge" && a.bridge?.chain ? `Bridged ${a.bridge.incoming ? "from" : "to"} ${a.bridge.chain}` : TITLE[a.kind];
}

function prepositionOf(a: ActivityItem): string {
  return a.kind === "receive" ? "from" : a.kind === "approve" ? "for" : a.kind === "stake" || a.kind === "unstake" ? "with" : "to";
}

/** A validator by its name when the active set has it (the name is the validator's own), the
 *  wallet's own contracts by theirs, anyone else by a short address. */
function partyName(address: string, validators: Record<string, string>, network?: NetworkId): string {
  return validators[address] ?? (network && spenderName(network, address)) ?? shortAddress(address);
}

/** A transaction's details, in a sheet over Activity: what moved, with whom, the fee, and its
 *  hash, with the explorer one tap further. */
export function TxSheet({ a, tokens, validators, network, onClose }: { a: ActivityItem; tokens: Tokens; validators: Record<string, string>; network: NetworkId; onClose: () => void }) {
  const backend = useBackend();
  const [copied, setCopied] = useState<string | null>(null);
  const copy = (key: string, v: string) =>
    void backend.copy(v).then(() => {
      setCopied(key);
      setTimeout(() => setCopied(null), 1500);
    });
  // A liquidation row's own hash is only its key: the liquidator's transaction, when the
  // user's node confirmed it.
  const hash = a.liquidation ? a.liquidation.tx : unkeyed(a) ? undefined : (a.evmHash ?? a.hash);
  const when = new Date(a.time);
  const loss = a.liquidation ? liquidationValue(a) : null;
  const exact = (c: Coin) => {
    const t = tokens[c.denom];
    const neg = c.amount.startsWith("-");
    return `${neg ? "-" : "+"}${formatUnits(neg ? c.amount.slice(1) : c.amount, t?.decimals ?? 0)}`;
  };
  const coins = a.changes.length > 0 ? a.changes : (a.moved ?? []);
  const Icon = a.ok ? ICON[a.kind] : WarningIcon;
  const incoming = a.ok && a.changes.length > 0 && a.changes.every((c) => !c.amount.startsWith("-"));
  const state = a.ok ? perpState(a) : null;
  const title = a.liquidation ? `${a.liquidation.base} ${a.liquidation.long ? "long" : "short"} liquidated` : state ? `${rowTitle(a)} ${state.toLowerCase()}` : rowTitle(a);
  const p = a.perp;
  const quote = (c: Coin) => `${formatUnits(c.amount.replace("-", ""), tokens[c.denom]?.decimals ?? 0)} ${rowSymbol(c.denom, tokens[c.denom])}`;
  // A swap's rate: what came in for each of what went out, the largest of each.
  const [paid, got] = a.kind === "swap" && a.ok ? rowLines(a.changes, tokens) : [];
  const whole = (c: Coin) => Number(c.amount.replace("-", "")) / 10 ** (tokens[c.denom]?.decimals ?? 0);
  const rate = paid && got && paid.amount.startsWith("-") && !got.amount.startsWith("-") && whole(paid) > 0 && whole(got) > 0 ? { paid, got, per: whole(paid) / whole(got) } : null;
  const mover = (x: string) => (x === "self" ? "You" : partyName(x, validators, network));
  return (
    <PanelSheet title="Transaction" onClose={onClose}>
      <div className="tx-head">
        <span className={`activity-icon${!a.ok || a.liquidation ? " failed" : a.perp ? (a.perp.close ? "" : a.perp.long ? " long" : " short") : incoming ? " in" : ""}`}>
          <Icon size={18} />
        </span>
        <span className="tx-head-text">
          <span className="tx-title">
            {title}
            {!a.ok && <span className="flag red">Failed</span>}
          </span>
          <span className="meta">
            {when.toLocaleDateString(undefined, { month: "short", day: "numeric", year: "numeric" })}, {timeLabel(a.time)}
          </span>
        </span>
      </div>
      {coins.length > 0 && (
        <div className="tx-coins">
          {coins.map((c) => {
            const t = tokens[c.denom];
            const moved = a.changes.length === 0;
            return (
              <div key={c.denom} className="tx-coin">
                <TokenMark denom={c.denom} symbol={rowSymbol(c.denom, t)} known={t?.known ?? false} small />
                <span className="tx-coin-name">{rowSymbol(c.denom, t)}</span>
                <span className={`num ${moved ? "" : c.amount.startsWith("-") ? "" : "up"}`}>{moved ? exact(c).replace(/^[-+]/, "") : exact(c)}</span>
              </div>
            );
          })}
        </div>
      )}
      <div className="rows tx-rows">
        {a.liquidation && (
          <>
            <div className="row">
              <span>Market</span>
              <span>{a.liquidation.market}</span>
            </div>
            <div className="row">
              <span>Position</span>
              <span className="num">
                {a.liquidation.long ? "Long" : "Short"} {QTY.format(Number(a.liquidation.quantity))} {a.liquidation.base}
              </span>
            </div>
            <div className="row">
              <span>Closed at</span>
              <span className="num">{a.liquidation.price}</span>
            </div>
            {loss?.lost && (
              <div className="row">
                <span>{loss.label}</span>
                <span className="num down">{amountLabel(loss.lost, tokens).replace(/^[-+]/, "")}</span>
              </div>
            )}
            {a.liquidation.account !== 0 && (
              <div className="row">
                <span>Trading account</span>
                <span className="num">{accountName(a.liquidation.account) ? `${accountName(a.liquidation.account)} (${a.liquidation.account})` : a.liquidation.account}</span>
              </div>
            )}
          </>
        )}
        {p?.limit && !p.fill && (
          <>
            <div className="row">
              <span>Order</span>
              <span className="num">
                {(p.long ? "Buy" : "Sell")} {QTY.format(Number(p.limit.quantity))} {p.base}
              </span>
            </div>
            <div className="row">
              <span>Limit price</span>
              <span className="num">{p.limit.price}</span>
            </div>
          </>
        )}
        {p?.fill && (
          <>
            <div className="row">
              <span>{p.close ? "Closed" : "Position"}</span>
              <span className="num">
                {(p.long ? !p.close : p.close) ? "Long" : "Short"} {QTY.format(Number(p.fill.quantity))} {p.base}
              </span>
            </div>
            <div className="row">
              <span>Filled at</span>
              <span className="num">{p.fill.price}</span>
            </div>
            {p.limit && (
              <div className="row">
                <span>Limit price</span>
                <span className="num">{p.limit.price}</span>
              </div>
            )}
            {p.fill.fee && (
              <div className="row">
                <span>Trading fee</span>
                <span className="num">{quote(p.fill.fee)}</span>
              </div>
            )}
            {p.fill.pnl && (
              <div className="row">
                <span>PnL, after fees</span>
                <span className={`num ${p.fill.pnl.amount.startsWith("-") ? "down" : "up"}`}>
                  {p.fill.pnl.amount.startsWith("-") ? "-" : "+"}
                  {quote(p.fill.pnl)}
                </span>
              </div>
            )}
            {p.fill.payout && (
              <div className="row">
                <span>Paid back</span>
                <span className="num">{quote(p.fill.payout)}</span>
              </div>
            )}
            {p.resting && p.resting.account !== 0 && (
              <div className="row">
                <span>Trading account</span>
                <span className="num">{accountName(p.resting.account) ? `${accountName(p.resting.account)} (${p.resting.account})` : p.resting.account}</span>
              </div>
            )}
          </>
        )}
        {rate && (
          <div className="row">
            <span>Rate</span>
            <span className="num">
              1 {rowSymbol(rate.got.denom, tokens[rate.got.denom])} = {QTY.format(rate.per)} {rowSymbol(rate.paid.denom, tokens[rate.paid.denom])}
            </span>
          </div>
        )}
        {a.counterparty !== undefined && (
          <div className="row">
            <span>{prepositionOf(a).replace(/^./, (x) => x.toUpperCase())}</span>
            <button type="button" className="tx-copy" title={a.counterparty} onClick={() => copy("party", a.counterparty!)}>
              {copied === "party" ? "Copied" : partyName(a.counterparty, validators, network)}
              {copied === "party" ? <CheckIcon size={13} /> : <CopyIcon size={13} />}
            </button>
          </div>
        )}
        {a.approval && (
          <div className="row">
            <span>Allowance</span>
            <span className="num">{a.approval.amount === "0" ? "Removed" : allowanceLabel(a.approval, tokens)}</span>
          </div>
        )}
        {a.fee.length > 0 && (
          <div className="row">
            <span>Network fee</span>
            <span className="num">{exact(a.fee[0]!).replace(/^[-+]/, "")} {rowSymbol(a.fee[0]!.denom, tokens[a.fee[0]!.denom])}</span>
          </div>
        )}
        {hash && (
          <div className="row">
            <span>Transaction</span>
            <button type="button" className="tx-copy" title={hash} onClick={() => copy("hash", hash)}>
              {copied === "hash" ? "Copied" : shortAddress(hash)}
              {copied === "hash" ? <CheckIcon size={13} /> : <CopyIcon size={13} />}
            </button>
          </div>
        )}
        <div className="row">
          <span>{a.chain ? "Slot" : "Block"}</span>
          <span className="num">{Number(a.height).toLocaleString()}</span>
        </div>
      </div>
      {a.moves && a.moves.length > 0 && (
        <div className="tx-moves">
          <span className="eyebrow">Step by step</span>
          <ol>
            {a.moves.map((m, i) => (
              <li key={i} className={m.from === "self" || m.to === "self" ? "tx-move mine" : "tx-move"}>
                <span className="num">{quote(m)}</span>
                <span className="meta">
                  {mover(m.from)} → {mover(m.to)}
                </span>
              </li>
            ))}
          </ol>
        </div>
      )}
      {a.liquidation && !a.liquidation.tx && <p className="footnote">From Injective&apos;s indexer. Your node didn&apos;t confirm it.</p>}
      {p?.limit && !p.fill && <p className="footnote">This placed the order. It waits on the book; when it fills, the fill shows here as its own row, with its PnL.</p>}
      {p?.resting && <p className="footnote">Your order on the book filled in someone else&apos;s transaction{p.close && a.changes.length > 0 ? ", which paid it back to your balance" : ""}. From Injective&apos;s indexer.</p>}
      {p?.fill && !p.resting && <p className="footnote">Fill and PnL from Injective&apos;s indexer.</p>}
      {a.moves && a.moves.length > 0 && <p className="footnote">Every token the swap moved, in order, from its logs.</p>}
      <button type="button" className="btn" onClick={() => backend.openLink(txUrl(network, a))}>
        <GlobeIcon size={16} />
        View on explorer
      </button>
    </PanelSheet>
  );
}

/** A perp position a liquidator closed: its market and side, and what it lost. Its size and
 *  price are in the details. One the user's node didn't confirm is the indexer's word alone,
 *  and says so. */
function LiquidationRow({ a, liq, tokens, onOpen }: { a: ActivityItem; liq: NonNullable<ActivityItem["liquidation"]>; tokens: Tokens; onOpen: () => void }) {
  const side = liq.long ? "long" : "short";
  const { lost } = liquidationValue(a);
  return (
    <button className="activity" data-hash={liq.tx ?? `block:${a.height}`} onClick={onOpen}>
      <span className="activity-icon failed">
        <WarningIcon size={18} />
      </span>
      <span className="name">
        <span className="title-line">
          <span className="title-text">
            {liq.base} {side}
          </span>
          {!liq.tx && <span className="flag quiet">Unconfirmed</span>}
        </span>
        <span className="sub">
          <span className="sub-flag">Liquidated</span> · {timeLabel(a.time)}
          {liq.account === 0 ? "" : ` · ${accountName(liq.account) ?? `account ${liq.account}`}`}
        </span>
      </span>
      <span className="value">{lost && <span className="amount down">-{amountLabel(lost, tokens).replace(/^[-+]/, "")}</span>}</span>
    </button>
  );
}

const QTY = new Intl.NumberFormat("en-US", { maximumFractionDigits: 6 });

function amountLabel(c: Coin, tokens: Tokens): string {
  const t = tokens[c.denom];
  const neg = c.amount.startsWith("-");
  const abs = neg ? c.amount.slice(1) : c.amount;
  const symbol = rowSymbol(c.denom, t);
  return `${neg ? "-" : "+"}${formatShort(abs, t?.decimals ?? 0, 4)} ${symbol}`;
}

/** An allowance: "Unlimited USDT" at the sizes wallets and routers use for "all of it". */
function allowanceLabel(ap: NonNullable<ActivityItem["approval"]>, tokens: Tokens): string {
  const t = tokens[ap.denom];
  const symbol = rowSymbol(ap.denom, t);
  if (BigInt(ap.amount) >= 2n ** 128n) return `Unlimited ${symbol}`;
  return `${formatShort(ap.amount, t?.decimals ?? 0, 4)} ${symbol}`;
}

function dayLabel(iso: string): string {
  const d = new Date(iso);
  const today = new Date();
  const yesterday = new Date(today.getFullYear(), today.getMonth(), today.getDate() - 1);
  const same = (x: Date, y: Date) => x.getFullYear() === y.getFullYear() && x.getMonth() === y.getMonth() && x.getDate() === y.getDate();
  if (same(d, today)) return "Today";
  if (same(d, yesterday)) return "Yesterday";
  return d.toLocaleDateString(undefined, { month: "short", day: "numeric", ...(d.getFullYear() === today.getFullYear() ? {} : { year: "numeric" }) });
}

function timeLabel(iso: string): string {
  return new Date(iso).toLocaleTimeString(undefined, { hour: "numeric", minute: "2-digit" });
}
