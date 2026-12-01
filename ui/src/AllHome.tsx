// Home with every chain together: one total, and what the account holds wherever it is. Each
// row says which chain it's on, and the total says what it leaves out.

import { formatShort, type NetworkId } from "@choice-wallet/chain";

import { change24h } from "./change";
import { ChainMark, chainName } from "./Chains";
import { type Everywhere, type Holding, names } from "./everywhere";
import { Actions, EmptyCard, Figure, DayChange, HoldingValue } from "./Home";
import { ChartIcon, ChevronRightIcon, EyeOffIcon } from "./icons";
import { Callout, formatUsd, tokenSub } from "./kit";
import { TokenMark } from "./TokenMark";

export function AllHome({
  all,
  network,
  prices,
  watch,
  staked,
  hidden,
  error,
  note,
  onSend,
  onReceive,
  onTestNetworks,
  onSwap,
  onBridge,
  onHolding,
  onStake,
  onTokens,
  onNfts,
  onTrading,
}: {
  all: Everywhere;
  network: NetworkId;
  prices: boolean;
  watch: boolean;
  /** Staked, unstaking and unclaimed INJ, when there is any. */
  staked: { amount: string; usd: number | undefined; change24h: number | undefined } | null;
  /** Injective tokens the filter hides. */
  hidden: number;
  error: string | null;
  /** The balances on screen are old: how old. */
  note: string | null;
  onSend: () => void;
  onReceive: () => void;
  /** Open the picker, whose switch turns test networks on (on mainnet). */
  onTestNetworks?: () => void;
  onSwap: () => void;
  onBridge: () => void;
  onHolding: (h: Holding) => void;
  onStake: () => void;
  onTokens: () => void;
  onNfts: () => void;
  onTrading: () => void;
}) {
  const { holdings, usd, missing, unpriced, loading } = all;
  // Staked INJ moves as INJ does, held or not.
  const change = change24h([...holdings.map((h) => h.balance), ...(staked?.usd === undefined ? [] : [{ usd: staked.usd, ...(staked.change24h === undefined ? {} : { change24h: staked.change24h }) }])]);
  const nothing = !loading && holdings.length === 0 && !staked && missing.length === 0 && !error;
  const partial = missing.length > 0 || unpriced > 0;
  /** What the total needs said about it, if anything. */
  const state = loading ? "Still adding it up…" : usd === undefined ? (prices ? "No prices for these" : "Dollar values are off") : partial ? "At least, across all networks" : null;
  return (
    <>
      <section className="balance-head" aria-label="Total balance on every network">
        {usd !== undefined ? (
          <Figure text={formatUsd(usd)} />
        ) : loading && holdings.length === 0 ? (
          <div className="skeleton" style={{ width: 168, height: 40, margin: "3px auto" }} />
        ) : (
          <Figure text={String(holdings.length)} unit={holdings.length === 1 ? "token" : "tokens"} />
        )}
        {prices && usd !== undefined && !loading && <DayChange change={change} />}
        {(watch || state) && (
          <div className="balance-sub">
            {watch && <span className="flag quiet">Watch-only</span>}
            {state && <span>{state}</span>}
          </div>
        )}
      </section>
      <Actions canSend={!watch && holdings.length > 0} onSend={onSend} onReceive={onReceive} onSwap={onSwap} onBridge={onBridge} />
      {note ? <p className="meta warn">{note}</p> : error && <Callout level="amber">{error}</Callout>}
      {missing.length > 0 && <Callout level="amber">Couldn&apos;t check {names(missing)}. Anything there isn&apos;t counted.</Callout>}
      {usd !== undefined && unpriced > 0 && (
        <p className="meta">
          {unpriced} {unpriced === 1 ? "token has" : "tokens have"} no price and {unpriced === 1 ? "isn't" : "aren't"} in the total.
        </p>
      )}
      {nothing && (
        <EmptyCard onReceive={onReceive} {...(onTestNetworks ? { onTestNetworks } : {})} />
      )}
      {holdings.length > 0 && (
        <div className="pane-head">
          <span className="meta">
            {holdings.length} {holdings.length === 1 ? "token" : "tokens"}
          </span>
          <button className="link" onClick={onTokens}>
            Manage
          </button>
        </div>
      )}
      <div className="token-list">
        {holdings.length === 0 && loading && [0, 1, 2].map((i) => <div key={i} className="skeleton" style={{ height: 56 }} />)}
        {holdings.map((h) => {
          const b = h.balance;
          const on = chainName(h.chain, network);
          return (
            <button key={`${h.chain} ${b.denom}`} className="token" title={b.denom} disabled={watch && h.chain !== "injective"} onClick={() => onHolding(h)}>
              <span className="on-chain">
                <TokenMark denom={b.denom} symbol={b.symbol} known={b.known} />
                <ChainMark chain={h.chain} network={network} small />
              </span>
              <span className="name">
                <span className="symbol">{b.symbol}</span>
                <span className={b.known ? "sub" : "sub denom"}>{b.known ? `On ${on}` : `${on} · ${tokenSub(b)}`}</span>
              </span>
              <HoldingValue amount={formatShort(b.amount, b.decimals)} symbol={b.symbol} usd={prices ? b.usd : undefined} prices={prices} />
            </button>
          );
        })}
        {staked && (
          <button className="token" onClick={onStake}>
            <span className="on-chain">
              <TokenMark denom="inj" symbol="INJ" known />
            </span>
            <span className="name">
              <span className="symbol">Staked INJ</span>
              <span className="sub">On {chainName("injective", network)}</span>
            </span>
            <HoldingValue amount={formatShort(staked.amount, 18, 4)} symbol="INJ" usd={staked.usd} prices={prices} />
          </button>
        )}
        {hidden > 0 && (
          <button className="hidden-row" onClick={onTokens}>
            <EyeOffIcon size={16} />
            {hidden} hidden {hidden === 1 ? "token" : "tokens"}
            <ChevronRightIcon size={16} />
          </button>
        )}
      </div>
      <div className="section-head">
        <span className="eyebrow">More on Injective</span>
      </div>
      <div className="token-list">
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
        <button className="token" onClick={onTrading}>
          <span className="nft-tile small" aria-hidden="true">
            <ChartIcon size={18} />
          </span>
          <span className="name">
            <span className="symbol">Trading and liquidity</span>
            <span className="sub">Not counted in your total</span>
          </span>
          <ChevronRightIcon size={16} />
        </button>
      </div>
    </>
  );
}
