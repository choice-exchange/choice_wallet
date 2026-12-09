// Activity (a pane of the Wallet tab): what each recent transaction did to this account, newest first, from
// the user's own endpoints (Blockscout only finds EVM transfers others made; the LCD has
// the say). Junk (not signed here, and only tokens the filter hides, in or out) sits behind
// a row, like on the home screen. A row opens the explorer: Blockscout for an EVM one.

import { chainByCaip2, chainByKey, explorerBlockUrl, explorerTxUrl, formatShort, NETWORKS } from "@choice-wallet/chain";
import { useEffect, useRef, useState, type ReactNode } from "react";

import { useBackend } from "./backend";
import { chainName } from "./Chains";
import {
  ChartIcon,
  CheckIcon,
  ChevronDownIcon,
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
import { spenderName } from "./review";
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
                    onOpen={() => backend.openLink(txUrl(network, a))}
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
    </>
  );
}

/** One transaction, as the Activity pane and a token's screen show it. */
export function ActivityRow({ a, tokens, validators, network, dim, onOpen }: { a: ActivityItem; tokens: Tokens; validators: Record<string, string>; /** To name the wallet's own contracts (Permit2, Choice's, Circle's). */ network?: NetworkId; dim: boolean; onOpen: () => void }) {
  if (a.liquidation) return <LiquidationRow a={a} liq={a.liquidation} tokens={tokens} onOpen={onOpen} />;
  const Icon = a.ok ? ICON[a.kind] : WarningIcon;
  const incoming = a.ok && a.changes.length > 0 && a.changes.every((c) => !c.amount.startsWith("-"));
  const revoked = a.approval?.amount === "0";
  const title = a.kind === "other" || a.kind === "orderbook" ? (a.label ?? TITLE[a.kind]) : revoked ? "Approval removed" : a.kind === "bridge" && a.bridge?.chain ? `Bridged ${a.bridge.incoming ? "from" : "to"} ${a.bridge.chain}` : TITLE[a.kind];
  const preposition = a.kind === "receive" ? "from" : a.kind === "approve" ? "for" : a.kind === "stake" || a.kind === "unstake" ? "with" : "to";
  // A validator by its name when the active set has it (the name is the validator's own).
  const party = a.counterparty === undefined ? "" : (validators[a.counterparty] ?? (network && spenderName(network, a.counterparty)) ?? shortAddress(a.counterparty));
  const who = a.bridge?.recipient && !a.bridge.incoming ? ` · to ${shortAddress(a.bridge.recipient)}` : a.counterparty === undefined ? "" : ` · ${preposition} ${party}`;
  const lines = a.changes.slice(0, 2);
  // The token it's about, on the icon's corner: what came in (a swap's buy), else what moved.
  const badge = (a.changes.find((c) => !c.amount.startsWith("-")) ?? a.changes[0] ?? a.moved?.[0])?.denom ?? a.approval?.denom;
  return (
    <button className={dim ? "activity is-hidden" : "activity"} data-hash={a.evmHash ?? a.hash} onClick={onOpen}>
      <span className={`activity-icon${!a.ok ? " failed" : incoming ? " in" : ""}`}>
        <Icon size={18} />
        {badge && (
          <span className="activity-badge">
            <TokenMark denom={badge} symbol={rowSymbol(badge, tokens[badge])} known={tokens[badge]?.known ?? false} small />
          </span>
        )}
      </span>
      <span className="name">
        <span className="title-line">
          {title}
          {!a.ok && <span className="flag red">Failed</span>}
        </span>
        <span className="sub">
          {timeLabel(a.time)}
          {who}
        </span>
      </span>
      <span className="value">
        {lines.map((c, i) => (
          <span key={c.denom} className={c.amount.startsWith("-") ? "amount" : "amount in"}>
            {/* A token off the wallet's list keeps its address, under the amount so the row
                doesn't squeeze. */}
            {amountLabel(c, tokens).split(" · ")[0]}
            {amountLabel(c, tokens).includes(" · ") && <span className="amount-addr">{amountLabel(c, tokens).split(" · ")[1]}</span>}
            {/* More than two tokens: a count beside the last, not a line of its own. */}
            {i === lines.length - 1 && a.changes.length > 2 && <span className="amount-more">+{a.changes.length - 2}</span>}
          </span>
        ))}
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

/** A perp position a liquidator closed: its market and side, size and price, and what it
 *  lost. The row opens the liquidator's transaction, or its block when the user's node didn't
 *  confirm one (the row is then Injective's indexer's word alone, and says so). */
function LiquidationRow({ a, liq, tokens, onOpen }: { a: ActivityItem; liq: NonNullable<ActivityItem["liquidation"]>; tokens: Tokens; onOpen: () => void }) {
  const side = liq.long ? "Long" : "Short";
  const size = `${liq.quantity} ${liq.base}`;
  const { lost, label } = liquidationValue(a);
  return (
    <button className="activity" title={liq.tx ?? `Block ${a.height}`} onClick={onOpen}>
      <span className="activity-icon failed">
        <WarningIcon size={18} />
      </span>
      <span className="name">
        <span className="title-line">
          {liq.base} {side.toLowerCase()} liquidated
        </span>
        <span className="sub">
          {timeLabel(a.time)} · {liq.market}
        </span>
        <span className="sub">
          {side} {size} at {liq.price}
        </span>
        {liq.account !== 0 && <span className="sub">{accountName(liq.account) ? `${accountName(liq.account)} (${liq.account})` : `Trading account ${liq.account}`}</span>}
        {!liq.tx && <span className="sub">From Injective&apos;s indexer</span>}
      </span>
      <span className="value">
        {lost && <span className="amount">-{amountLabel(lost, tokens).replace(/^[-+]/, "")}</span>}
        <span className="amount dim">{label}</span>
      </span>
    </button>
  );
}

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
