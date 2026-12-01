// Home: what the account holds on the chain picked, in one figure, what people come to do
// (receive, send, swap, bridge) as tiles, then its tokens. Injective's adds pills for Trading
// and Liquidity. Swap, Stake and Activity are tabs of their own.

import { chainCoin, formatShort, NETWORKS, usdValue, type AnyChain } from "@choice-wallet/chain";
import type { ReactNode } from "react";

import { ChevronRightIcon, EyeOffIcon, GlobeIcon, ReceiveIcon, SendIcon, SwapIcon } from "./icons";
import { useKept } from "./kept";
import { Callout, formatUsd, tokenSub } from "./kit";
import type { Balance, ChainHoldings, NetworkId, Replies, StakingSummary } from "./protocol";
import type { Sorted } from "./tokenFilter";
import { TokenMark } from "./TokenMark";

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
  onTestNetworks,
  onSwap,
  onBridge,
  onStake,
  onTokens,
  onToken,
  onNfts,
  pills,
  pane,
  network,
}: {
  network: NetworkId;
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
  /** Open the picker, whose switch turns test networks on (on mainnet). */
  onTestNetworks?: () => void;
  onSwap: () => void;
  onBridge: () => void;
  onStake: () => void;
  onTokens: () => void;
  onToken: (denom: string) => void;
  onNfts: () => void;
  /** The pills, and the pane they picked (null: Tokens, drawn here). */
  pills: ReactNode;
  pane: ReactNode | null;
}) {
  const inj = balances?.find((b) => b.denom === "inj");
  /** A new wallet: INJ is always listed, so an empty one still has its 0 INJ row. */
  const nothing = balances !== null && !error && stakedAll === 0n && !balances.some((b) => BigInt(b.amount) > 0n);
  return (
    <>
      {/* Everything the account holds, staking included: in USD when Choice prices
          something here, otherwise in INJ. */}
      <section className="balance-head" aria-label="Total balance">
        {balances === null ? (
          <div className="skeleton" style={{ width: 168, height: 40, margin: "3px auto" }} />
        ) : totalUsd === undefined ? (
          <Figure text={formatShort((BigInt(inj?.amount ?? "0") + stakedAll).toString(), 18, 4)} unit="INJ" />
        ) : (
          <Figure text={formatUsd(totalUsd)} />
        )}
        <div className="balance-sub">
          {watch && <span className="flag quiet">Watch-only</span>}
          {prices && <TestNote network={network} />}
          {balances !== null && stakedAll > 0n && (
            <span>Includes {totalUsd !== undefined && injPrice && prices ? formatUsd(usdValue(stakedAll.toString(), 18, injPrice)) : `${formatShort(stakedAll, 18, 4)} INJ`} staked</span>
          )}
        </div>
      </section>
      <Actions canSend={!(watch || !sorted?.shown.some((b) => BigInt(b.amount) > 0n))} onSend={() => onSend()} onReceive={onReceive} onSwap={onSwap} onBridge={onBridge} />
      {pills}
      {pane ?? (
        <>
          <div className="pane-head">
            <span className="meta">{sorted?.shown.length ? `${sorted.shown.length} ${sorted.shown.length === 1 ? "token" : "tokens"}` : ""}</span>
            {balances !== null && balances.length > 0 && (
              <button className="link" onClick={onTokens}>
                Manage
              </button>
            )}
          </div>
          {error && balances !== null && readAt !== null ? (
            <p className="meta warn">Couldn&apos;t update. Showing balances from {ago(readAt)}.</p>
          ) : (
            error && <Callout level="amber">{error}</Callout>
          )}
          {sorted === null ? (
            !error && [0, 1, 2].map((i) => <div key={i} className="skeleton" style={{ height: 40 }} />)
          ) : (
            <>
            {nothing && (
            <EmptyCard onReceive={onReceive} {...(onTestNetworks ? { onTestNetworks } : {})} />
            )}
            <div className="token-list">
              {sorted.shown.map((b) => (
                <button
                  key={b.denom}
                  className="token"
                  title={b.denom}
                  onClick={() => onToken(b.denom)}
                >
                  <TokenMark denom={b.denom} symbol={b.symbol} known={b.known} />
                  <span className="name">
                    <span className="symbol">{b.symbol}</span>
                    <span className={b.known ? "sub" : "sub denom"}>{tokenSub(b)}</span>
                  </span>
                  <HoldingValue amount={formatShort(b.amount, b.decimals)} symbol={b.symbol} usd={b.usd} prices={prices} />
                </button>
              ))}
              {sorted.hidden.length > 0 && (
                <button className="hidden-row" onClick={onTokens}>
                  <EyeOffIcon size={16} />
                  {sorted.hidden.length} hidden {sorted.hidden.length === 1 ? "token" : "tokens"}
                  <ChevronRightIcon size={16} />
                </button>
              )}
            </div>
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
                <HoldingValue amount={formatShort(stakedAll, 18, 4)} symbol="INJ" usd={injPrice && prices ? usdValue(stakedAll.toString(), 18, injPrice) : undefined} prices={prices} />
              </button>
        </>
      )}
      <div className="section-head">
        <span className="eyebrow">Collectibles</span>
      </div>
      <button className="token" onClick={onNfts}>
        <span className="nft-tile small" aria-hidden="true">
          NFT
        </span>
        <span className="name">
          <span className="symbol">NFTs</span>
          <span className="sub">Your collectibles</span>
        </span>
        <ChevronRightIcon size={16} />
      </button>
      {evmDown && <p className="meta warn">EVM tokens may be missing: no EVM endpoint answered.</p>}
      <p className="footnote">{totalUsd === undefined ? "Pre-alpha. Not for real funds." : `${network === "testnet" ? "Priced as on mainnet, by Choice." : "Prices from Choice."} Pre-alpha. Not for real funds.`}</p>
        </>
      )}
    </>
  );
}

/** The headline figure: dollars with their cents dimmed, or an amount and its unit. Long
 *  figures step down a size so they stay on one line. */
export function Figure({ text, unit }: { text: string; unit?: string }) {
  const dot = unit ? -1 : text.lastIndexOf(".");
  const size = text.length > 13 ? "smaller" : text.length > 10 ? "small" : "";
  return (
    <div className={`hero balance-figure ${size}`}>
      {dot < 0 ? text : text.slice(0, dot)}
      {dot >= 0 && <span className="cents">{text.slice(dot)}</span>}
      {unit && <span className="unit">{unit}</span>}
    </div>
  );
}

/** A holding's value column: its USD value first, the amount under it; the amount alone
 *  when nothing prices it. */
export function HoldingValue({ amount, symbol, usd, prices }: { amount: string; symbol: string; usd: number | undefined; prices: boolean }) {
  // With dollar values off there is no price to miss: the amount is the figure.
  if (!prices) {
    return (
      <span className="value">
        <span className="amount">{amount}</span>
      </span>
    );
  }
  return (
    <span className="value">
      {usd === undefined ? (
        <span className="amount unpriced" role="img" aria-label="No price" title="No price for this token">
          —
        </span>
      ) : (
        <span className="amount">{formatUsd(usd)}</span>
      )}
      <span className="usd">
        {amount} {symbol}
      </span>
    </span>
  );
}

/** Beside a total on the test networks: their prices are mainnet's. */
export const TestNote = ({ network }: { network: NetworkId }) => (network === "testnet" ? <span>Test tokens. No real value</span> : null);

/** A wallet with nothing in it yet. `onTestNetworks` (mainnet only): test tokens have the
 *  same address and show only with test networks on, so a faucet's look like they never came. */
export function EmptyCard({ onReceive, onTestNetworks }: { onReceive: () => void; onTestNetworks?: () => void }) {
  return (
    <div className="empty-card">
      <span className="empty-icon">
        <ReceiveIcon size={24} />
      </span>
      <strong>Add your first tokens</strong>
      <span>Send some from an exchange or another wallet.</span>
      <button className="btn btn-gold" onClick={onReceive}>
        Show my address
      </button>
      {onTestNetworks && (
        <span className="empty-hint">
          Expecting test tokens?{" "}
          <button type="button" className="link" onClick={onTestNetworks}>
            Turn on Test networks
          </button>
        </span>
      )}
    </div>
  );
}

type SolanaHoldings = NonNullable<Replies["balances"]["solana"]>;

/** What the account holds on Solana, in one figure: the USD of what has a price (as
 *  Injective's total), otherwise its SOL. */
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

/** "SOL, USDC": what's held, for the picker. */
export function holdsLine(balances: Balance[]): string {
  const held = balances.filter((b) => BigInt(b.amount) > 0n).map((b) => b.symbol);
  return held.length > 3 ? `${held.slice(0, 2).join(", ")} and ${held.length - 2} more` : held.join(", ");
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
  onSwap,
  onBridge,
  pills,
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
  onSwap: () => void;
  /** The Bridge tab, where that rent is taken back. */
  onBridge: () => void;
  pills: ReactNode;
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
      <section className="balance-head" aria-label="Total balance">
        {total === null ? (
          <div className="skeleton" style={{ width: 168, height: 40, margin: "3px auto" }} />
        ) : total.usd !== undefined ? (
          <Figure text={total.text} />
        ) : (
          <Figure text={total.text.replace(/ SOL$/, "")} unit="SOL" />
        )}
        <div className="balance-sub">{watch && <span className="flag quiet">Watch-only</span>}{prices && <TestNote network={network} />}</div>
      </section>
      <Actions canSend={!(watch || !list?.some((b) => BigInt(b.amount) > 0n))} onSend={() => onSend()} onReceive={onReceive} onSwap={onSwap} onBridge={onBridge} />
      {pills}
      {pane ?? (
        <>
          {holdings?.down && <p className="meta warn">{cluster.name} didn&apos;t answer. Its balances may be missing.</p>}
          {list === null ? (
            [0, 1].map((i) => <div key={i} className="skeleton" style={{ height: 40 }} />)
          ) : (
            <div className="token-list">
              {list.map((b) => (
                <button key={b.denom} className="token" title={b.denom} disabled={watch || BigInt(b.amount) === 0n} onClick={() => onSend(b.denom)}>
                  <TokenMark denom={b.denom} symbol={b.symbol} known={b.known} />
                  <span className="name">
                    <span className="symbol">{b.symbol}</span>
                    <span className={b.known ? "sub" : "sub denom"}>{b.known ? b.name : tokenSub(b)}</span>
                  </span>
                  <HoldingValue amount={formatShort(b.amount, b.decimals)} symbol={b.symbol} usd={b.usd} prices={prices} />
                </button>
              ))}
            </div>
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
          <p className="footnote">Pre-alpha. Not for real funds.</p>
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
        <ReceiveIcon size={22} />
      </QuickAction>
      <QuickAction label="Send" disabled={!canSend} onClick={onSend}>
        <SendIcon size={22} />
      </QuickAction>
      <QuickAction label="Swap" onClick={onSwap}>
        <SwapIcon size={22} />
      </QuickAction>
      {onBridge && (
        <QuickAction label="Bridge" onClick={onBridge}>
          <GlobeIcon size={22} />
        </QuickAction>
      )}
    </div>
  );
}

function QuickAction({ label, disabled, onClick, children }: { label: string; disabled?: boolean; onClick: () => void; children: ReactNode }) {
  return (
    <button className="quick-action" disabled={disabled} onClick={onClick}>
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
  onSwap,
  onBridge,
  pills,
  pane,
  network,
  prices,
}: {
  network: NetworkId;
  prices: boolean;
  chain: AnyChain;
  holdings: ChainHoldings | null;
  total: { text: string; usd?: number } | null;
  watch: boolean;
  onSend: (denom?: string) => void;
  onReceive: () => void;
  onSwap: () => void;
  /** Left out on a chain the user added: no bridge goes there. */
  onBridge?: () => void;
  pills: ReactNode;
  pane: ReactNode | null;
}) {
  const list = holdings?.balances ?? null;
  const unit = total?.text.split(" ").pop() ?? "";
  return (
    <>
      <section className="balance-head" aria-label="Total balance">
        {total === null ? (
          <div className="skeleton" style={{ width: 168, height: 40, margin: "3px auto" }} />
        ) : total.usd !== undefined ? (
          <Figure text={total.text} />
        ) : (
          <Figure text={total.text.slice(0, -unit.length - 1)} unit={unit} />
        )}
        <div className="balance-sub">{watch && <span className="flag quiet">Watch-only</span>}{prices && <TestNote network={network} />}</div>
      </section>
      <Actions canSend={!(watch || !list?.some((b) => BigInt(b.amount) > 0n))} onSend={() => onSend()} onReceive={onReceive} onSwap={onSwap} {...(onBridge ? { onBridge } : {})} />
      {pills}
      {pane ?? (
        <>
          {holdings?.down && <p className="meta warn">{chain.name} didn&apos;t answer. Its balances may be missing.</p>}
          {list === null ? (
            [0, 1].map((i) => <div key={i} className="skeleton" style={{ height: 40 }} />)
          ) : (
            <div className="token-list">
              {list.map((b) => (
                <button key={b.denom} className="token" title={b.denom} disabled={watch || BigInt(b.amount) === 0n} onClick={() => onSend(b.denom)}>
                  <TokenMark denom={b.denom} symbol={b.symbol} known={b.known} />
                  <span className="name">
                    <span className="symbol">{b.symbol}</span>
                    <span className="sub">{b.denom === chainCoin(chain.caip2) ? `Pays fees on ${chain.name}` : b.name}</span>
                  </span>
                  <HoldingValue amount={formatShort(b.amount, b.decimals)} symbol={b.symbol} usd={b.usd} prices={prices} />
                </button>
              ))}
            </div>
          )}
          {chain.added && <p className="meta">Added by you. Chain ID {chain.chainId}.</p>}
          <p className="footnote">Pre-alpha. Not for real funds.</p>
        </>
      )}
    </>
  );
}
