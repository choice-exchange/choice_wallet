// Home: what the account holds on the chain picked, in one figure, what people come to do
// (receive, send, swap, bridge) as tiles, then its tokens. Injective's adds a pill for its
// NFTs. Positions and Activity are tabs of their own; Swap and Stake open from here.

import { chainCoin, formatShort, formatUnits, NETWORKS, usdValue, type AnyChain } from "@choice-wallet/chain";
import { useEffect, useMemo, useRef, useState, type ReactNode } from "react";

import { ChevronRightIcon, EyeOffIcon, GlobeIcon, ReceiveIcon, SendIcon, SwapIcon } from "./icons";
import { change24h, changeText, type Change } from "./change";
import { useKept } from "./kept";
import { Callout, compactAmount, compactUsd, dayDir, dayText, formatUsd, ListedCheck } from "./kit";
import { usdPrice } from "./PriceChart";
import type { Balance, ChainHoldings, NetworkId, Replies, StakingSummary } from "./protocol";
import { accountValue, total } from "./positions";
import type { Sorted } from "./tokenFilter";
import { ChainMark } from "./Chains";
import { TokenMark } from "./TokenMark";
import { nextSort, priceOf, sortHoldings, useHoldingSort, type HoldingKey } from "./TokensBar";

/** "just now", "4 min ago", "2 h ago", "3 days ago". */
export function ago(at: number, now = Date.now()): string {
  const m = Math.floor((now - at) / 60_000);
  if (m < 1) return "just now";
  if (m < 60) return `${m} min ago`;
  const h = Math.floor(m / 60);
  if (h < 24) return `${h} h ago`;
  const days = Math.floor(h / 24);
  return `${days} ${days === 1 ? "day" : "days"} ago`;
}

/** Home on Injective: everything the account holds there, staking included, in USD when
 *  Choice prices something here, otherwise in INJ. */
export function InjectiveHome({
  balances,
  sorted,
  totalUsd,
  stakedAll,
  injPrice,
  prices,
  staking,
  watch,
  error,
  readAt,
  evmDown,
  onSend,
  onReceive,
  fund,
  network,
  onSwap,
  onBridge,
  onStake,
  onTokens,
  onToken,
  pills,
  bar,
  pane,
}: {
  balances: Balance[] | null;
  sorted: Sorted | null;
  totalUsd: number | undefined;
  /** Staked, unstaking and unclaimed INJ, in its base units. */
  stakedAll: bigint;
  injPrice: string | undefined;
  prices: boolean;
  staking: StakingSummary | null;
  watch: boolean;
  error: string | null;
  /** When the balances on screen were read. */
  readAt: number | null;
  evmDown: boolean;
  onSend: () => void;
  onReceive: () => void;
  /** The account holds nothing on any network: a card to fund it in place of the balance. */
  fund?: boolean;
  network: NetworkId;
  onSwap: () => void;
  onBridge: () => void;
  onStake: () => void;
  onTokens: () => void;
  onToken: (denom: string) => void;
  /** The pills, and the pane they picked (null: Tokens, drawn here). */
  pills: ReactNode;
  /** The bar over the token list: network, sort, manage and refresh. */
  bar: ReactNode;
  pane: ReactNode | null;
}) {
  const inj = balances?.find((b) => b.denom === "inj");
  const { value: trading, any: hasTrading } = useTrading();
  const shownUsd = withTrading(totalUsd, trading, prices);
  return (
    <>
      {/* Everything the account holds, staking included: in USD when Choice prices
          something here, otherwise in INJ. Money in trading accounts isn't "nothing": no card. */}
      {fund && !hasTrading ? (
        <EmptyCard onReceive={onReceive} />
      ) : (
        <section className="balance-head" aria-label="Total balance">
          {balances === null ? (
            <div className="skeleton" style={{ width: 168, height: 40, margin: "3px auto" }} />
          ) : shownUsd === undefined ? (
            <Figure text={formatShort((BigInt(inj?.amount ?? "0") + stakedAll).toString(), 18, 4)} unit="INJ" />
          ) : (
            <Figure text={formatUsd(shownUsd)} />
          )}
          {prices && <DayChange loading={balances === null} change={balances === null ? null : change24h([...(sorted?.shown ?? []), ...(injPrice ? [{ usd: usdValue(stakedAll.toString(), 18, injPrice), ...(inj?.change24h === undefined ? {} : { change24h: inj.change24h }) }] : [])])} />}
          <div className="balance-sub">
            {watch && <span className="flag quiet">Watch-only</span>}
            {balances !== null && stakedAll > 0n && (
              <span>Includes {totalUsd !== undefined && injPrice && prices ? formatUsd(usdValue(stakedAll.toString(), 18, injPrice)) : `${formatShort(stakedAll, 18, 4)} INJ`} staked</span>
            )}
          </div>
        </section>
      )}
      <Actions canSend={!(watch || !sorted?.shown.some((b) => BigInt(b.amount) > 0n))} onSend={() => onSend()} onReceive={onReceive} onSwap={onSwap} onBridge={onBridge} />
      {pills}
      {pane ?? (
        <>
          {bar}
          {error && balances !== null && readAt !== null ? (
            <p className="meta warn">Couldn&apos;t update. Showing balances from {ago(readAt)}.</p>
          ) : (
            error && <Callout level="amber">{error}</Callout>
          )}
          {sorted === null ? (
            !error && [0, 1, 2].map((i) => <div key={i} className="skeleton" style={{ height: 40 }} />)
          ) : (
            <>
            <HoldingTable list={sorted.shown} prices={prices} volume on={{ chain: "injective", network }} row={(b) => ({ sub: b.known ? b.name : "", onClick: () => onToken(b.denom) })}>
              {sorted.hidden.length > 0 && (
                <button className="hidden-row" onClick={onTokens}>
                  <EyeOffIcon size={16} />
                  {sorted.hidden.length} hidden {sorted.hidden.length === 1 ? "token" : "tokens"}
                  <ChevronRightIcon size={16} />
                </button>
              )}
            </HoldingTable>
            </>
          )}
          {/* Staked, unstaking and unclaimed INJ. Nothing staked: the Stake button above. */}
          {staking && stakedAll > 0n && (
            <>
              <div className="section-head">
                <span className="eyebrow">Staking</span>
              </div>
              <button className="token" onClick={onStake}>
                <TokenMark denom="inj" symbol="INJ" known />
                <span className="name">
                  <span className="symbol">Staked INJ</span>
                  <span className="sub">{BigInt(staking.rewards) > 0n ? `Rewards ${formatShort(staking.rewards, 18, 4)} INJ` : "Earning rewards"}</span>
                </span>
                <HoldingValue amount={compactAmount(stakedAll.toString(), 18)} exact={`${formatUnits(stakedAll.toString(), 18)} INJ`} symbol="INJ" usd={injPrice && prices ? usdValue(stakedAll.toString(), 18, injPrice) : undefined} prices={prices} />
              </button>
        </>
      )}
      {evmDown && <p className="meta warn">EVM tokens may be missing: no EVM endpoint answered.</p>}
        </>
      )}
    </>
  );
}

/** The headline figure: dollars, or an amount and its unit. One size on every network and for
 *  every total, so switching networks doesn't change the face; only a figure too long for the
 *  line (past 16 characters) steps down. */
export function Figure({ text, unit }: { text: string; unit?: string }) {
  const dot = unit ? -1 : text.lastIndexOf(".");
  const size = text.length + (unit ? unit.length + 1 : 0) > 16 ? "smaller" : "";
  return (
    <div className={`hero balance-figure ${size}`}>
      {dot < 0 ? text : text.slice(0, dot)}
      {dot >= 0 && <span className="cents">{text.slice(dot)}</span>}
      {unit && <span className="unit">{unit}</span>}
    </div>
  );
}

/** A row of a HoldingTable: the line under the symbol, and what a click does. */
type HoldingRow = { sub: string; subClass?: string; disabled?: boolean; onClick: () => void; mark?: ReactNode };

/** Held tokens, one a row, in the order given until a column head is picked. In a big tab
 *  the price, the day's move, the day's volume (with `volume`) and the value each have a
 *  column; narrow, a row shows the value and amount and the heads still sort. With dollar
 *  values off there are no figures to sort by: the plain list. */
export function HoldingTable({
  list,
  prices,
  volume,
  on,
  row,
  children,
}: {
  list: readonly Balance[];
  prices: boolean;
  volume: boolean;
  /** The one chain the list is on: its mark in the corner of each token's (All's rows bring
   *  their own). */
  on?: { chain: string; network: NetworkId };
  row: (b: Balance) => HoldingRow;
  children?: ReactNode;
}) {
  const [sort, setSort] = useHoldingSort();
  const shown = useMemo(() => sortHoldings(list, sort, prices, (b) => b), [list, sort, prices]);
  const head = (key: HoldingKey, label: string) => (
    <button
      type="button"
      className={`eyebrow sort-head${sort?.key === key ? " on" : ""}`}
      aria-sort={sort?.key === key ? (sort.desc ? "descending" : "ascending") : "none"}
      onClick={() => setSort(nextSort(sort, key))}
    >
      {label}
      {sort?.key === key ? (sort.desc ? " ↓" : " ↑") : ""}
    </button>
  );
  const wide = volume ? " with-volume" : "";
  return (
    <>
      {prices && list.length > 1 && (
        <div className={`section-head holding-head${wide}`}>
          {head("token", "Token")}
          <span className="market-cols">
            {head("price", "Price")}
            {head("change", "24h")}
            {volume && head("volume", "Volume")}
            {head("value", "Value")}
          </span>
        </div>
      )}
      <div className={`token-list home-list${prices ? ` holding-table${wide}` : ""}`}>
        {shown.map((b) => {
          const r = row(b);
          const price = priceOf(b);
          return (
            <button key={`${b.chain ?? ""} ${b.denom}`} className="token" title={b.denom} disabled={r.disabled} onClick={r.onClick}>
              {r.mark ??
                (on ? (
                  <span className="on-chain">
                    <TokenMark denom={b.denom} symbol={b.symbol} known={b.known} />
                    <ChainMark chain={on.chain} network={on.network} small />
                  </span>
                ) : (
                  <TokenMark denom={b.denom} symbol={b.symbol} known={b.known} />
                ))}
              {/* Narrow, the day's move stands under the symbol in place of the name (a big
                  tab has a column for it, and keeps the name). */}
              <span className={prices && b.change24h !== undefined ? "name with-change" : "name"}>
                <span className="symbol">
                  {b.symbol}
                  {b.known && <ListedCheck />}
                </span>
                {r.sub && <span className={r.subClass ?? "sub"}>{r.sub}</span>}
                {prices && b.change24h !== undefined && <span className={`sub row-change ${dayDir(b.change24h)}`}>{dayText(b.change24h)}</span>}
              </span>
              {prices && <span className="col-num">{price === null ? "–" : usdPrice(price)}</span>}
              {prices && <span className={`col-num ${b.change24h === undefined ? "" : dayDir(b.change24h)}`}>{b.change24h === undefined ? "–" : dayText(b.change24h)}</span>}
              {prices && volume && <span className="col-num">{b.volume24hUsd === undefined ? "–" : compactUsd(b.volume24hUsd)}</span>}
              <HoldingValue amount={compactAmount(b.amount, b.decimals)} exact={`${formatUnits(b.amount, b.decimals)} ${b.symbol}`} symbol={b.symbol} usd={b.usd} prices={prices} />
            </button>
          );
        })}
        {children}
      </div>
    </>
  );
}

/** A holding's value column: its USD value first, the amount under it; the amount alone
 *  when nothing prices it. */
/** A holding's figures: its dollar value over its amount, or with no price (or prices off) the
 *  amount alone (no price: nothing to say about it). Short (46.48M): the symbol is on the row's left already, the exact amount on
 *  hover. */
export function HoldingValue({ amount, exact, symbol, usd, prices }: { amount: string; exact?: string; symbol: string; usd: number | undefined; prices: boolean }) {
  const title = exact ?? `${amount} ${symbol}`;
  if (!prices || usd === undefined) {
    return (
      <span className="value" title={title}>
        <span className="amount">{amount}</span>
      </span>
    );
  }
  return (
    <span className="value" title={title}>
      <span className="amount">{formatUsd(usd)}</span>
      <span className="usd">{amount}</span>
    </span>
  );
}

/** How long the last known change stays up while a fresh read comes back without one (a
 *  restarted background answers before the day's prices are in). */
const HOLD_MS = 2 * 60_000;
/** How long a total with no change yet shows a placeholder for it. */
const WAIT_MS = 10_000;

/** Under a total: what it gained or lost over the past day as prices moved, when known. Its
 *  line is always there, so the total and the buttons under it don't move when it comes and
 *  goes: a placeholder while it's on its way, the last one known through a read without it,
 *  and an empty line when there is none. */
export function DayChange({ change, loading = false }: { change: Change | null; loading?: boolean }) {
  const [born] = useState(() => Date.now());
  const last = useRef<{ change: Change; at: number } | null>(null);
  const [, wake] = useState(0);
  if (change && !loading) last.current = { change, at: Date.now() };
  const held = change && !loading ? change : last.current && Date.now() - last.current.at < HOLD_MS ? last.current.change : null;
  const waiting = !held && (loading || Date.now() - born < WAIT_MS);
  // Wake once the wait (or the hold) runs out, to settle on the empty line.
  useEffect(() => {
    const until = waiting ? born + WAIT_MS : held && held !== change && last.current ? last.current.at + HOLD_MS : 0;
    if (!until) return;
    const t = setTimeout(() => wake((n) => n + 1), Math.max(0, until - Date.now()) + 50);
    return () => clearTimeout(t);
  });
  if (!held) return <div className="balance-change" aria-hidden="true">{waiting && <span className="skeleton" />}</div>;
  const { text, dir } = changeText(held);
  return (
    // The day's move, said on hover: the total's own line stays the change alone.
    <div className={`balance-change ${dir}`} title="Price changes over the past 24 hours">
      {text}
    </div>
  );
}

/** An account with nothing on any network yet, in place of its balance (one with nothing on
 *  the network shown, but something elsewhere, shows its $0.00 as usual). No pointer to the
 *  test networks: "turn them on to see what I sent" is how a payment in test tokens passes
 *  for a real one. */
export function EmptyCard({ onReceive }: { onReceive: () => void }) {
  return (
    <section className="empty-card fund-card" aria-label="Fund your wallet">
      <FundArt />
      <strong>Fund your wallet</strong>
      <span>Send tokens from an exchange or another wallet to get started.</span>
      <button className="btn btn-gold" onClick={onReceive}>
        Add funds
      </button>
    </section>
  );
}

/** A wallet with a gold coin dropping in. */
/** The account's trading accounts: what they're worth (deposits, open margin and PnL; the
 *  same reads, kept, as Positions), null when unknown, and whether it has any. */
export function useTrading(): { value: number | null; any: boolean } {
  const { value: inv } = useKept({ type: "inventory", part: "trading" });
  const { value: markets } = useKept({ type: "perp_markets" });
  if (!inv || inv.subaccounts.length === 0) return { value: null, any: false };
  return { value: total(inv.subaccounts.map((s) => accountValue(s, inv.tokens, (id) => markets?.find((m) => m.id === id)))), any: true };
}

/** A total in USD with the trading accounts' value added; their value alone when nothing else
 *  is priced. Undefined with dollar values off, or nothing priced at all. */
export function withTrading(usd: number | undefined, trading: number | null, prices: boolean): number | undefined {
  const t = prices && trading ? trading : 0;
  return usd === undefined ? (t > 0 ? t : undefined) : usd + t;
}

function FundArt() {
  return (
    <svg className="fund-art" width={112} height={88} viewBox="0 0 112 88" fill="none" aria-hidden="true">
      <defs>
        <linearGradient id="fund-body" x1="20" y1="30" x2="92" y2="84" gradientUnits="userSpaceOnUse">
          <stop stopColor="#3a383e" />
          <stop offset="1" stopColor="#242226" />
        </linearGradient>
        <linearGradient id="fund-coin" x1="44" y1="2" x2="70" y2="30" gradientUnits="userSpaceOnUse">
          <stop stopColor="#ffe27a" />
          <stop offset="1" stopColor="#e0a800" />
        </linearGradient>
        <radialGradient id="fund-glow" cx="0" cy="0" r="1" gradientUnits="userSpaceOnUse" gradientTransform="translate(56 50) rotate(90) scale(40 56)">
          <stop stopColor="#fdc70c" stopOpacity="0.22" />
          <stop offset="1" stopColor="#fdc70c" stopOpacity="0" />
        </radialGradient>
      </defs>
      <ellipse cx="56" cy="50" rx="56" ry="38" fill="url(#fund-glow)" />
      <circle cx="57" cy="16" r="13" fill="url(#fund-coin)" />
      <circle cx="57" cy="16" r="8.5" stroke="#a87c00" strokeOpacity="0.55" strokeWidth="1.6" />
      <rect x="18" y="30" width="76" height="52" rx="12" fill="url(#fund-body)" />
      <rect x="18.5" y="30.5" width="75" height="51" rx="11.5" stroke="#ffffff" strokeOpacity="0.08" />
      <path d="M30 30c0-6 4-9 10-9h32c6 0 10 3 10 9" stroke="#4a484f" strokeWidth="3" strokeLinecap="round" />
      <rect x="66" y="47" width="28" height="18" rx="9" fill="#18171a" />
      <circle cx="76" cy="56" r="3.5" fill="#fdc70c" />
    </svg>
  );
}

type SolanaHoldings = NonNullable<Replies["balances"]["solana"]>;

/** What the account holds on Solana, in one figure: the USD of what has a price (as
 *  Injective's total), or its SOL with dollar values off or nothing priced (test networks). */
export function solanaTotal(balances: Balance[], prices: boolean): { text: string; usd?: number } {
  const priced = balances.filter((b) => b.usd !== undefined);
  if (prices && priced.length > 0) {
    const usd = priced.reduce((t, b) => t + (b.usd ?? 0), 0);
    return { text: formatUsd(usd), usd };
  }
  return { text: `${formatShort(balances.find((b) => b.denom === "sol")?.amount ?? "0", 9, 4)} SOL` };
}

/** An EVM chain's total: USD when something there is priced, otherwise its coin (USDC on
 *  Arc, whose coin is its USDC). */
export function chainTotal(c: AnyChain, balances: Balance[], prices: boolean): { text: string; usd?: number } {
  const priced = balances.filter((b) => b.usd !== undefined);
  if (prices && priced.length > 0) {
    const usd = priced.reduce((t, b) => t + (b.usd ?? 0), 0);
    return { text: formatUsd(usd), usd };
  }
  const main = balances.find((b) => b.denom === chainCoin(c.caip2)) ?? balances[0];
  return { text: `${formatShort(main?.amount ?? "0", main?.decimals ?? 18, 4)} ${main?.symbol ?? c.native.symbol}` };
}

/** Home on Solana: the account's Solana key, its SOL and tokens, and rent a bridge transfer
 *  left that can come back. */
export function SolanaHome({
  network,
  holdings,
  total,
  watch,
  onSend,
  onReceive,
  fund,
  onSwap,
  onBridge,
  pills,
  bar,
  pane,
  prices,
}: {
  prices: boolean;
  network: NetworkId;
  holdings: SolanaHoldings | null;
  total: { text: string; usd?: number } | null;
  watch: boolean;
  onSend: (denom?: string) => void;
  onReceive: () => void;
  /** The account holds nothing on any network: a card to fund it in place of the balance. */
  fund?: boolean;
  onSwap: () => void;
  /** The Bridge tab, where that rent is taken back. */
  onBridge: () => void;
  pills: ReactNode;
  /** The bar over the token list: network, sort, manage and refresh. */
  bar: ReactNode;
  pane: ReactNode | null;
}) {
  const cluster = NETWORKS[network].solana;
  /** Rent in burn records that comes back to the account, 5 days after each transfer. */
  const rent = useKept({ type: "bridge_reclaims" });
  const ready = (rent.value ?? []).filter((r) => r.ready).length;
  const waiting = (rent.value ?? []).length - ready;
  const list = holdings?.balances.filter((b) => b.denom === "sol" || BigInt(b.amount) > 0n) ?? null;
  return (
    <>
      {fund ? (
        <EmptyCard onReceive={onReceive} />
      ) : (
        <section className="balance-head" aria-label="Total balance">
          {total === null ? (
            <div className="skeleton" style={{ width: 168, height: 40, margin: "3px auto" }} />
          ) : total.usd !== undefined ? (
            <Figure text={total.text} />
          ) : (
            <Figure text={total.text.replace(/ SOL$/, "")} unit="SOL" />
          )}
          {prices && <DayChange loading={list === null} change={list === null ? null : change24h(list)} />}
          {watch && (
            <div className="balance-sub">
              <span className="flag quiet">Watch-only</span>
            </div>
          )}
        </section>
      )}
      <Actions canSend={!(watch || !list?.some((b) => BigInt(b.amount) > 0n))} onSend={() => onSend()} onReceive={onReceive} onSwap={onSwap} onBridge={onBridge} />
      {pills}
      {pane ?? (
        <>
          {bar}
          {holdings?.down && <p className="meta warn">{cluster.name} didn&apos;t answer. Its balances may be missing.</p>}
          {list === null ? (
            [0, 1].map((i) => <div key={i} className="skeleton" style={{ height: 40 }} />)
          ) : (
            <HoldingTable list={list} prices={prices} volume={false} on={{ chain: "solana", network }} row={(b) => ({ sub: b.known ? b.name : "", disabled: watch || BigInt(b.amount) === 0n, onClick: () => onSend(b.denom) })} />
          )}
          {(ready > 0 || waiting > 0) && (
            <button className="token" onClick={onBridge}>
              <TokenMark denom="sol" symbol="SOL" known />
              <span className="name">
                <span className="symbol">Bridge rent</span>
                <span className="sub">{ready > 0 ? `To take back from ${ready} ${ready === 1 ? "transfer" : "transfers"}` : "Comes back 5 days after each transfer"}</span>
              </span>
              <ChevronRightIcon size={16} />
            </button>
          )}
        </>
      )}
    </>
  );
}

/** What people open the wallet to do, as tiles under the total. */
export function Actions({ canSend, onSend, onReceive, onSwap, onBridge }: { canSend: boolean; onSend: () => void; onReceive: () => void; onSwap: () => void; onBridge?: () => void }) {
  return (
    <div className={onBridge ? "quick-actions" : "quick-actions three"}>
      <QuickAction label="Receive" onClick={onReceive}>
        <ReceiveIcon size={20} />
      </QuickAction>
      <QuickAction label="Send" disabled={!canSend} onClick={onSend}>
        <SendIcon size={20} />
      </QuickAction>
      <QuickAction label="Swap" onClick={onSwap}>
        <SwapIcon size={20} />
      </QuickAction>
      {onBridge && (
        <QuickAction label="Bridge" onClick={onBridge}>
          <GlobeIcon size={20} />
        </QuickAction>
      )}
    </div>
  );
}

export function QuickAction({ label, title, disabled, onClick, children }: { label: string; title?: string; disabled?: boolean; onClick: () => void; children: ReactNode }) {
  return (
    <button className="quick-action" disabled={disabled} onClick={onClick} {...(title ? { "aria-label": title, title } : {})}>
      <span className="quick-icon">{children}</span>
      {label}
    </button>
  );
}

/** Home on an EVM chain beside Injective: the account's coin and USDC there (the same 0x
 *  address as on Injective). On a chain the user added: its coin alone. */
export function EvmHome({
  chain,
  holdings,
  total,
  watch,
  onSend,
  onReceive,
  fund,
  network,
  onSwap,
  onBridge,
  pills,
  bar,
  pane,
  prices,
}: {
  prices: boolean;
  chain: AnyChain;
  holdings: ChainHoldings | null;
  total: { text: string; usd?: number } | null;
  watch: boolean;
  onSend: (denom?: string) => void;
  onReceive: () => void;
  /** The account holds nothing on any network: a card to fund it in place of the balance. */
  fund?: boolean;
  network: NetworkId;
  onSwap: () => void;
  /** Left out on a chain the user added: no bridge goes there. */
  onBridge?: () => void;
  pills: ReactNode;
  /** The bar over the token list: network, sort, manage and refresh. */
  bar: ReactNode;
  pane: ReactNode | null;
}) {
  const list = holdings?.balances ?? null;
  const unit = total?.text.split(" ").pop() ?? "";
  return (
    <>
      {fund ? (
        <EmptyCard onReceive={onReceive} />
      ) : (
        <section className="balance-head" aria-label="Total balance">
          {total === null ? (
            <div className="skeleton" style={{ width: 168, height: 40, margin: "3px auto" }} />
          ) : total.usd !== undefined ? (
            <Figure text={total.text} />
          ) : (
            <Figure text={total.text.slice(0, -unit.length - 1)} unit={unit} />
          )}
          {prices && <DayChange loading={list === null} change={list === null ? null : change24h(list)} />}
          {watch && (
            <div className="balance-sub">
              <span className="flag quiet">Watch-only</span>
            </div>
          )}
        </section>
      )}
      <Actions canSend={!(watch || !list?.some((b) => BigInt(b.amount) > 0n))} onSend={() => onSend()} onReceive={onReceive} onSwap={onSwap} {...(onBridge ? { onBridge } : {})} />
      {pills}
      {pane ?? (
        <>
          {bar}
          {holdings?.down && <p className="meta warn">{chain.name} didn&apos;t answer. Its balances may be missing.</p>}
          {list === null ? (
            [0, 1].map((i) => <div key={i} className="skeleton" style={{ height: 40 }} />)
          ) : (
            <HoldingTable list={list} prices={prices} volume={false} on={{ chain: chain.key, network }} row={(b) => ({ sub: b.denom === chainCoin(chain.caip2) ? `Pays fees on ${chain.name}` : b.name, disabled: watch || BigInt(b.amount) === 0n, onClick: () => onSend(b.denom) })} />
          )}
          {chain.added && <p className="meta">Added by you. Chain ID {chain.chainId}.</p>}
        </>
      )}
    </>
  );
}
