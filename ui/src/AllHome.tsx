// Home with every chain together: one total, and what the account holds wherever it is. Each
// row says which chain it's on, and the total says what it leaves out.

import { formatShort, type NetworkId } from "@choice-wallet/chain";
import { useMemo, type ReactNode } from "react";

import { change24h } from "./change";
import { ChainMark } from "./Chains";
import { type Everywhere, type Holding, names } from "./everywhere";
import { Actions, EmptyCard, Figure, DayChange, HoldingTable, HoldingValue, useTrading, withTrading } from "./Home";
import { ChevronRightIcon, EyeOffIcon } from "./icons";
import { Callout, dayDir, dayText, formatUsd, tokenSub } from "./kit";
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
  fund,
  onSwap,
  onBridge,
  onHolding,
  onStake,
  onTokens,
  bar,
  pane,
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
  /** The account holds nothing on any network: a card to fund it in place of the balance. */
  fund?: boolean;
  onSwap: () => void;
  onBridge: () => void;
  onHolding: (h: Holding) => void;
  onStake: () => void;
  onTokens: () => void;
  /** The bar over the token list: network, sort, manage and refresh. */
  bar: ReactNode;
  /** What shows in place of the bar and token list (the NFTs, under their own bar); null: the tokens. */
  pane?: ReactNode | null;
}) {
  const { holdings, missing, unpriced, loading } = all;
  // Trading accounts count, as on Injective's Home (their value isn't a chain's holding).
  const { value: trading, any: hasTrading } = useTrading();
  const usd = withTrading(all.usd, trading, prices);
  const byBalance = useMemo(() => new Map(holdings.map((h) => [h.balance, h])), [holdings]);
  // Staked INJ moves as INJ does, held or not.
  const change = change24h([...holdings.map((h) => h.balance), ...(staked?.usd === undefined ? [] : [{ usd: staked.usd, ...(staked.change24h === undefined ? {} : { change24h: staked.change24h }) }])]);
  const partial = missing.length > 0 || unpriced > 0;
  /** What the total needs said about it, if anything. */
  const state = loading ? "Still adding it up…" : usd === undefined ? (prices ? "No prices for these" : "Dollar values are off") : partial ? "At least, across all networks" : null;
  return (
    <>
      {fund && !hasTrading ? (
        <EmptyCard onReceive={onReceive} />
      ) : (
        <section className="balance-head" aria-label="Total balance on every network">
          {usd !== undefined ? (
            <Figure text={formatUsd(usd)} />
          ) : loading && holdings.length === 0 ? (
            <div className="skeleton" style={{ width: 168, height: 40, margin: "3px auto" }} />
          ) : (
            <Figure text={String(holdings.length)} unit={holdings.length === 1 ? "token" : "tokens"} />
          )}
          {prices && usd !== undefined && !loading && <DayChange change={change} />}
          {(watch || state || (usd !== undefined && prices && trading)) && (
            <div className="balance-sub">
              {watch && <span className="flag quiet">Watch-only</span>}
              {state && <span>{state}</span>}
              {usd !== undefined && prices && trading ? <span>Includes {formatUsd(trading)} in trading accounts</span> : null}
            </div>
          )}
        </section>
      )}
      <Actions canSend={!watch && holdings.length > 0} onSend={onSend} onReceive={onReceive} onSwap={onSwap} onBridge={onBridge} />
      {note ? <p className="meta warn">{note}</p> : error && <Callout level="amber">{error}</Callout>}
      {missing.length > 0 && <Callout level="amber">Couldn&apos;t check {names(missing)}. Anything there isn&apos;t counted.</Callout>}
      {usd !== undefined && unpriced > 0 && (
        <p className="meta">
          {unpriced} {unpriced === 1 ? "token has" : "tokens have"} no price and {unpriced === 1 ? "isn't" : "aren't"} in the total.
        </p>
      )}
      {pane ?? (
      <>
      {bar}
      {holdings.length === 0 && loading && [0, 1, 2].map((i) => <div key={i} className="skeleton" style={{ height: 56 }} />)}
      {/* The table each chain's Home has, each token's chain in its mark's corner. */}
      <HoldingTable
        list={holdings.map((h) => h.balance)}
        prices={prices}
        volume={false}
        row={(b) => {
          const h = byBalance.get(b)!;
          return {
            sub: b.known ? b.name : tokenSub(b),
            subClass: b.known ? "sub" : "sub denom",
            disabled: watch && h.chain !== "injective",
            onClick: () => onHolding(h),
            mark: (
              <span className="on-chain">
                <TokenMark denom={b.denom} symbol={b.symbol} known={b.known} />
                <ChainMark chain={h.chain} network={network} small />
              </span>
            ),
          };
        }}
      >
        {staked && (
          <button className="token" onClick={onStake}>
            <span className="on-chain">
              <TokenMark denom="inj" symbol="INJ" known />
              <ChainMark chain="injective" network={network} small />
            </span>
            <span className="name">
              <span className="symbol">Staked INJ</span>
              <span className="sub">Earning rewards</span>
            </span>
            {/* The table's price and 24h columns (shown in a big tab), so the value lines up under Value. */}
            {prices && <span className="col-num">–</span>}
            {prices && <span className={`col-num ${staked.change24h === undefined ? "" : dayDir(staked.change24h)}`}>{staked.change24h === undefined ? "–" : dayText(staked.change24h)}</span>}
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
      </HoldingTable>
      </>
      )}
    </>
  );
}
