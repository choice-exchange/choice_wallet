// Trading and Liquidity, two of the Wallet tab's panes: what the account holds beyond its
// balance. INJ orderbook trading accounts with their positions (funds move in, out and between
// them from here, and one is picked to trade from), and Choice XYK shares and CLMM positions,
// each read from the chain.
// Liquidity is shown, not managed: adding and removing it happens on Choice. What each card
// shows is worked out in positions.ts.

import { positionAt, shortDenom, type PerpMarket } from "@choice-wallet/chain";
import { Fragment, useEffect, useMemo, useState, type ReactNode } from "react";

import { useBackend } from "./backend";
import { MoveIcon } from "./icons";
import { BackBar, Callout, formatUsd, ListedCheck, Screen, shortAddress, signedUsd } from "./kit";
import { OrderSummary, PositionCard, useMarkets } from "./Perps";
import { useKept } from "./kept";
import { accountValue, clmmRange, openPnl, poolShare, price, readable, readableOf, total, usdOf, type ClmmRange } from "./positions";
import type { InventoryView, Replies, SendReview, TokenInfo } from "./protocol";
import { useRequest } from "./request";
import { TokenMark } from "./TokenMark";

type Tokens = Record<string, TokenInfo>;

/** What the open positions sort by. */
type PositionSort = "market" | "margin" | "value" | "pnl";

const skeleton = [0, 1].map((i) => <div key={i} className="skeleton" style={{ height: 96 }} />);
const symbolOf = (t: Tokens, denom: string) => t[denom]?.symbol ?? shortDenom(denom);

/** One token in a card: its mark, its symbol and a note, and the amount (USD first where
 *  Choice prices it, as on Home). */
function TokenLine({ tokens, denom, amount, note }: { tokens: Tokens; denom: string; amount: string; note?: string }) {
  const t = tokens[denom];
  const symbol = symbolOf(tokens, denom);
  // Nothing of it (a CLMM position out of range): the amount says so; a "$0.00" adds nothing.
  const usd = BigInt(amount) > 0n ? usdOf(tokens, denom, amount) : null;
  const shown = t ? readable(amount, t.decimals) : amount;
  return (
    <div className="token" title={denom}>
      <TokenMark denom={denom} symbol={symbol} known={t?.known ?? false} small />
      <span className="name">
        {/* A token on the wallet's list is marked, as on Home; its contract is on hover. */}
        <span className="symbol">
          {symbol}
          {t?.known && <ListedCheck />}
        </span>
        {note && <span className="sub">{note}</span>}
      </span>
      <span className="value">
        <span className="amount">{usd === null ? shown : formatUsd(usd)}</span>
        {usd !== null && (
          <span className="usd">
            {shown} {symbol}
          </span>
        )}
      </span>
    </div>
  );
}

/** Two tokens' marks, overlapped. */
function PairMarks({ tokens, a, b }: { tokens: Tokens; a: string; b: string | undefined }) {
  return (
    <span className="pair-marks" aria-hidden="true">
      <TokenMark denom={a} symbol={symbolOf(tokens, a)} known={tokens[a]?.known ?? false} small />
      {b && <TokenMark denom={b} symbol={symbolOf(tokens, b)} known={tokens[b]?.known ?? false} small />}
    </span>
  );
}

/** A card's head: a title with a line under it, and its value on the right. */
function CardHead({ marks, title, sub, subTitle, value, tag }: { marks?: ReactNode; title: ReactNode; sub: string; subTitle?: string; value: number | null; tag?: ReactNode }) {
  return (
    <div className="inv-head">
      <span className="inv-name">
        {marks}
        <span className="inv-title">
          <span>{title}</span>
          <span className="meta mono" title={subTitle}>
            {sub}
          </span>
        </span>
      </span>
      <span className="inv-end">
        {value !== null && <span className="inv-value">{formatUsd(value)}</span>}
        {tag}
      </span>
    </div>
  );
}

/** Above the cards: what they're worth together (and fees owed, for liquidity, or the open
 *  PnL, signed, for trading). */
function Summary({ items }: { items: [string, number | null, "signed"?][] }) {
  const shown = items.filter((i): i is [string, number, "signed"?] => i[1] !== null);
  if (shown.length === 0) return null;
  return (
    <div className="inv-summary">
      {shown.map(([label, v, signed]) => (
        <span key={label}>
          <span>{label}</span>
          <span className={signed ? `num ${v >= 0 ? "up" : "down"}` : "num"}>{signed ? signedUsd(v) : formatUsd(v)}</span>
        </span>
      ))}
    </div>
  );
}

/** Where a move starts: `from` and `to` by trading account (0 the balance), `denom` the coin. */
export type MovePrefill = { from?: number; to?: number; denom?: string };

/** The account's INJ orderbook trading accounts: what each holds, what backs open orders, and
 *  its positions; `active` is the one orders go from. */
/** How often the orders across markets are read again while the pane is open. */
const ORDERS_REFRESH_MS = 20_000;

/** Every order the account has waiting on a perp market, in one list: read from each trading
 *  account's order counts, then the markets that have any. A row opens its market. */
function AllOrders({ canSign, busy, markets, onMarket, onCancel }: { canSign: boolean; busy: boolean; markets: PerpMarket[] | null | undefined; onMarket?: ((id: string) => void) | undefined; onCancel: (market: string, nonce: number, hash: string) => void }) {
  const backend = useBackend();
  const [all, setAll] = useState<Replies["perp_all_orders"] | null>(null);
  useEffect(() => {
    let live = true;
    const read = () =>
      void backend.send({ type: "perp_all_orders" }).then((r) => {
        if (live && r.ok) setAll(r.result);
      });
    read();
    const t = setInterval(() => {
      if (document.visibilityState === "visible") read();
    }, ORDERS_REFRESH_MS);
    return () => {
      live = false;
      clearInterval(t);
    };
  }, [backend]);
  const rows = (all ?? []).flatMap((s) => {
    const m = markets?.find((x) => x.id === s.market);
    return m ? s.orders.map((o) => ({ ...o, nonce: s.nonce, m })) : [];
  });
  if (rows.length === 0) return null;
  rows.sort((a, b) => a.m.base.localeCompare(b.m.base) || (a.trigger === undefined ? 0 : 1) - (b.trigger === undefined ? 0 : 1));
  return (
    <>
      <div className="section-head">
        <span className="eyebrow">{rows.length === 1 ? "1 open order" : `${rows.length} open orders`}</span>
      </div>
      <div className="open-orders">
        {rows.map((o) => (
          <div key={o.hash} className="open-order">
            <button type="button" className="open-order-go" onClick={() => onMarket?.(o.m.id)} disabled={!onMarket} title={o.m.ticker}>
              <OrderSummary order={o} market={o.m} named />
            </button>
            {canSign && (
              <span className="open-order-tools">
                <button type="button" className="pill" disabled={busy} onClick={() => onCancel(o.m.id, o.nonce, o.hash)}>
                  Cancel
                </button>
              </span>
            )}
          </div>
        ))}
      </div>
    </>
  );
}

export function TradingPane({ canSign, active, onActive, onMove, onReview, onMarket }: { canSign: boolean; active: number; onActive: (n: number) => void; onMove: (p: MovePrefill) => void; onReview: (r: SendReview) => void; onMarket?: (id: string) => void }) {
  const { run, error, busy } = useRequest();
  const { value: inv, error: problem } = useKept({ type: "inventory", part: "trading" });
  // Names, mark prices and margin ratios for the positions, kept fresh while it's open.
  const { value: markets } = useMarkets();
  const marketOf = (id: string) => markets?.find((m) => m.id === id);

  async function withdraw(nonce: number) {
    const r = await run({ type: "prepare_subaccount_withdraw", nonce });
    if (r) onReview(r);
  }

  const t = inv?.tokens ?? {};
  const values = new Map(inv?.subaccounts.map((s) => [s.id, accountValue(s, t, marketOf)]));
  // Every open position, whichever trading account holds it, the biggest first.
  const [sort, setSort] = useState<{ key: PositionSort; desc: boolean }>({ key: "value", desc: true });
  const held = useMemo(() => {
    const all = (inv?.subaccounts ?? []).flatMap((s) =>
      s.positions.map((p) => {
        const m = markets?.find((x) => x.id === p.marketId);
        const at = m ? positionAt({ long: p.long, quantity: Number(p.quantity), entryPrice: Number(p.entryPrice), margin: Number(p.margin) }, m.markPrice, m.maintenanceMarginRatio) : null;
        return { p, nonce: s.nonce, m, at, name: m?.base ?? p.marketId };
      }),
    );
    const by = (h: (typeof all)[number]): number | null => (sort.key === "margin" ? Number(h.p.margin) : sort.key === "value" ? (h.at?.notional ?? null) : sort.key === "pnl" ? (h.at?.pnl ?? null) : null);
    return all.sort((a, b) => {
      if (sort.key === "market") return (sort.desc ? -1 : 1) * a.name.localeCompare(b.name);
      const x = by(a);
      const y = by(b);
      if (x === null || y === null) return x === y ? 0 : x === null ? 1 : -1;
      return sort.desc ? y - x : x - y;
    });
  }, [inv, markets, sort]);
  const accounts = new Set(held.map((h) => h.nonce)).size;
  const head = (key: PositionSort, label: string, narrow = true) => (
    <button
      type="button"
      className={`eyebrow sort-head${sort.key === key ? " on" : ""}${narrow ? "" : " col-label"}`}
      aria-sort={sort.key === key ? (sort.desc ? "descending" : "ascending") : "none"}
      onClick={() => setSort(sort.key === key ? { key, desc: !sort.desc } : { key, desc: key !== "market" })}
    >
      {label}
      {sort.key === key ? (sort.desc ? " ↓" : " ↑") : ""}
    </button>
  );
  return (
    <>
      {problem && <Callout level="amber">{problem}</Callout>}
      {error && <Callout level="red">{error}</Callout>}
      {inv && inv.subaccounts.length > 0 && (
        <Summary
          items={[
            ["Trading balance", total([...values.values()])],
            ["Open PnL", openPnl(inv.subaccounts, marketOf), "signed"],
          ]}
        />
      )}
      {!inv && !problem && skeleton}
      {held.length > 0 && (
        <>
          <div className="section-head positions-head">
            {head("market", held.length === 1 ? "1 position" : `${held.length} positions`)}
            <span className="market-cols">
              <span className="eyebrow col-label">Size</span>
              <span className="eyebrow col-label">Entry</span>
              <span className="eyebrow col-label">Mark</span>
              {head("margin", "Margin", false)}
              <span className="eyebrow col-label">Liquidation</span>
              {head("value", "Value")}
              {head("pnl", "PnL")}
            </span>
          </div>
          <div className="positions-table">
            {held.map((h) => (
              <button key={`${h.nonce} ${h.p.marketId}`} type="button" className="position-open" onClick={() => onMarket?.(h.p.marketId)} disabled={!onMarket} title={h.p.marketId}>
                {/* Which account holds it, once more than one holds any. */}
                <PositionCard position={h.p} market={h.m} {...(accounts > 1 ? { tag: h.nonce === 0 ? "Default account" : `Account ${h.nonce}` } : {})} />
              </button>
            ))}
          </div>
        </>
      )}
      <AllOrders canSign={canSign} busy={busy} markets={markets} onMarket={onMarket} onCancel={async (market, nonce, hash) => {
        const r = await run({ type: "prepare_perp_cancel", market, nonce, hash });
        if (r) onReview(r);
      }} />
      {inv && inv.subaccounts.length > 0 && (
        <div className="section-head">
          <span className="eyebrow">Trading accounts</span>
        </div>
      )}
      {inv?.hiddenDeposits ? <p className="footnote">{inv.hiddenDeposits === 1 ? "1 hidden token" : `${inv.hiddenDeposits} hidden tokens`} in trading accounts, as your token filter hides them.</p> : null}
      {inv && inv.subaccounts.length === 0 && (
        <div className="empty-card">
          <strong>No trading accounts in use</strong>
          <span>A trading account keeps its own funds for perps, apart from your balance.</span>
        </div>
      )}
      {canSign && inv && (
        <button type="button" className="btn" onClick={() => onMove(inv.subaccounts.some((s) => s.nonce > 0) ? {} : { from: 0, to: 1 })}>
          <MoveIcon size={16} />
          {inv.subaccounts.some((s) => s.nonce > 0) ? "Move funds" : "Open a trading account"}
        </button>
      )}
      <div className="inv-cards">
      {inv?.subaccounts.map((s) => {
        const free = s.deposits.filter((d) => BigInt(d.available) > 0n);
        return (
          <section key={s.id} className="inv-card">
            <CardHead
              title={s.nonce === 0 ? "Default trading account" : `Trading account ${s.nonce}`}
              sub={shortAddress(s.id)}
              subTitle={s.id}
              value={values.get(s.id) ?? null}
              tag={
                <>
                  {s.positions.length > 0 && <span className="meta">{s.positions.length === 1 ? "1 position" : `${s.positions.length} positions`}</span>}
                  {s.nonce === active && <span className="side lev">Trading</span>}
                </>
              }
            />
            {s.deposits.length > 0 && (
              <div className="inv-tokens">
                {s.deposits.map((d) => {
                  const held = BigInt(d.total) - BigInt(d.available);
                  const note = held <= 0n ? "Free" : BigInt(d.available) <= 0n ? "All in open orders" : `${readableOf(t, d.denom, held.toString(), shortDenom(d.denom))} in open orders`;
                  return <TokenLine key={d.denom} tokens={t} denom={d.denom} amount={d.total} note={note} />;
                })}
              </div>
            )}
            {canSign && (
              <div className="inv-actions">
                {s.nonce === 0
                  ? free.length > 0 && (
                      // Coins deposited into the default account trade from there, not the
                      // balance: back to the balance, all at once.
                      <button type="button" className="btn" disabled={busy} onClick={() => void withdraw(0)}>
                        Move to balance
                      </button>
                    )
                  : free.length > 0 && (
                      <button type="button" className="btn" onClick={() => onMove({ from: s.nonce, to: 0, denom: free[0]!.denom })}>
                        Move
                      </button>
                    )}
                {s.nonce > 0 && (
                  <button type="button" className="btn" onClick={() => onMove({ from: 0, to: s.nonce })}>
                    Add funds
                  </button>
                )}
                {s.nonce !== active && (
                  <button type="button" className="btn" onClick={() => onActive(s.nonce)}>
                    Trade here
                  </button>
                )}
              </div>
            )}
          </section>
        );
      })}
      </div>
    </>
  );
}

/** A CLMM range on a bar (the range in the middle, the pool's price as a dot), then its ends
 *  and the price now. */
function RangeBar({ range, inRange }: { range: ClmmRange; inRange: boolean }) {
  return (
    <div className="range">
      <div className="range-track" aria-hidden="true">
        <span className="range-band" />
        {range.marker !== null && <span className={inRange ? "range-now" : "range-now out"} style={{ left: `${range.marker}%` }} />}
      </div>
      <div className="position-grid">
        <span>
          <span>Min</span>
          <span className="num">{range.full ? "0" : price(range.low)}</span>
        </span>
        <span>
          <span>Now</span>
          <span className="num">{range.now === null ? "?" : price(range.now)}</span>
        </span>
        <span>
          <span>Max</span>
          <span className="num">{range.full ? "∞" : price(range.high)}</span>
        </span>
      </div>
      <span className="meta">
        {range.quote} per {range.base}
        {range.full ? " · Full range" : ""}
      </span>
    </div>
  );
}

/** A pool's fee, given in hundredths of a basis point: 500 is "0.05%". */
const feeTier = (fee: number) => `${Number((fee / 10_000).toFixed(4))}%`;

type Inv = InventoryView;
type Xyk = Inv["xyk"][number];
type Clmm = Inv["clmm"][number];

/** Which liquidity position: an XYK share by its pool, a CLMM position by its pool and ID. */
export type LiquidityKey = string;
const xykKey = (x: Xyk): LiquidityKey => `xyk ${x.pool}`;
const clmmKey = (c: Clmm): LiquidityKey => `clmm ${c.pool} ${c.id}`;

const xykValue = (t: Tokens, x: Xyk) => total(x.assets.map((a) => usdOf(t, a.denom, a.amount)));
const clmmValue = (t: Tokens, c: Clmm) => total([usdOf(t, c.token0, c.amount0), usdOf(t, c.token1, c.amount1)]);
const clmmFees = (t: Tokens, c: Clmm) => total([usdOf(t, c.token0, c.owed0), usdOf(t, c.token1, c.owed1)]);
const owes = (c: Clmm) => BigInt(c.owed0) > 0n || BigInt(c.owed1) > 0n;

/** A pair's symbols: one on the wallet's list is checked, as on Home, its denom on hover. */
function PairTitle({ t, denoms }: { t: Tokens; denoms: string[] }) {
  return (
    <>
      {denoms.map((d, i) => (
        <Fragment key={`${i} ${d}`}>
          {i > 0 && " / "}
          <span className="pair-symbol" title={d}>
            {symbolOf(t, d)}
            {t[d]?.known && <ListedCheck />}
          </span>
        </Fragment>
      ))}
    </>
  );
}

/** An XYK share's head: its pair, its part of the pool, its worth. */
function XykHead({ t, x }: { t: Tokens; x: Xyk }) {
  return (
    <CardHead
      marks={<PairMarks tokens={t} a={x.assets[0]?.denom ?? x.share} b={x.assets[1]?.denom} />}
      title={<PairTitle t={t} denoms={x.assets.map((a) => a.denom)} />}
      sub={`XYK · ${poolShare(x.amount, x.totalShare)} of pool`}
      subTitle={x.pool}
      value={xykValue(t, x)}
    />
  );
}

/** A CLMM position's head: its pair, ID and fee tier, its worth, in range or not. */
function ClmmHead({ t, c }: { t: Tokens; c: Clmm }) {
  return (
    <CardHead
      marks={<PairMarks tokens={t} a={c.token0} b={c.token1} />}
      title={<PairTitle t={t} denoms={[c.token0, c.token1]} />}
      sub={c.fee === undefined ? `CLMM #${c.id}` : `CL #${c.id} · ${feeTier(c.fee)}${c.dynamicFee ? " now" : ""}`}
      subTitle={c.pool}
      value={clmmValue(t, c)}
      tag={<span className={c.inRange ? "side long" : "side out"}>{c.inRange ? "In range" : "Out of range"}</span>}
    />
  );
}

/** The account's liquidity on Choice: XYK pool shares, CLMM positions, and positions in its
 *  EVM pools, each a summary that opens to the whole of it. */
export function LiquidityPane({ onOpen }: { onOpen: (key: LiquidityKey) => void }) {
  const { value: inv, error: problem } = useKept({ type: "inventory", part: "liquidity" });
  const t = inv?.tokens ?? {};
  const cards = (inv?.xyk.length ?? 0) + (inv?.clmm.length ?? 0);
  return (
    <>
      {problem && <Callout level="amber">{problem}</Callout>}
      {!inv && !problem && skeleton}
      {inv && cards > 1 && (
        <Summary
          items={[
            ["Total", total([...inv.xyk.map((x) => xykValue(t, x)), ...inv.clmm.map((c) => clmmValue(t, c))])],
            ["Fees to collect", inv.clmm.some(owes) ? total(inv.clmm.map((c) => clmmFees(t, c))) : null],
          ]}
        />
      )}
      {inv?.evmDown && <Callout level="amber">Positions in Choice's EVM pools may be missing: they couldn't be read.</Callout>}
      {inv?.evmIncomplete && <Callout level="amber">Some positions in Choice's EVM pools may be missing.</Callout>}
      {inv && inv.xyk.length === 0 && inv.clmm.length === 0 && (
        <div className="empty-card">
          <strong>No liquidity on Choice</strong>
          <span>Your Choice pool positions show here.</span>
        </div>
      )}
      {inv?.xyk.map((x) => (
        <button key={x.pool} className="inv-card inv-open" onClick={() => onOpen(xykKey(x))}>
          <XykHead t={t} x={x} />
        </button>
      ))}
      {inv?.clmm.map((c) => {
        const fees = owes(c) ? clmmFees(t, c) : null;
        return (
          <button key={`${c.pool} ${c.id}`} className="inv-card inv-open" onClick={() => onOpen(clmmKey(c))}>
            <ClmmHead t={t} c={c} />
            {fees !== null && fees >= 0.01 && <span className="meta inv-owed">{formatUsd(fees)} in fees to collect</span>}
          </button>
        );
      })}
    </>
  );
}

/** One liquidity position, whole: its range and price, what it holds of each token, and the
 *  fees it has earned. Read from the same answer the Liquidity tab showed. */
export function LiquidityView({ which, onBack }: { which: LiquidityKey; onBack: () => void }) {
  const { value: inv, error: problem } = useKept({ type: "inventory", part: "liquidity" });
  const t = inv?.tokens ?? {};
  const x = inv?.xyk.find((p) => xykKey(p) === which);
  const c = inv?.clmm.find((p) => clmmKey(p) === which);
  const title = x ? x.assets.map((a) => symbolOf(t, a.denom)).join(" / ") : c ? `${symbolOf(t, c.token0)} / ${symbolOf(t, c.token1)}` : "Position";
  return (
    <Screen top={<BackBar title={title} onBack={onBack} />}>
      {problem && <Callout level="amber">{problem}</Callout>}
      {!inv && !problem && skeleton}
      {inv && !x && !c && <p className="empty">This position isn&apos;t held any more.</p>}
      {x && (
        <section className="inv-card">
          <XykHead t={t} x={x} />
          <div className="inv-tokens">
            {x.assets.map((a) => (
              <TokenLine key={a.denom} tokens={t} denom={a.denom} amount={a.amount} />
            ))}
          </div>
        </section>
      )}
      {c && <ClmmDetail t={t} c={c} />}
    </Screen>
  );
}

function ClmmDetail({ t, c }: { t: Tokens; c: Clmm }) {
  const range = clmmRange(c, t);
  const feesUsd = clmmFees(t, c);
  return (
    <section className="inv-card">
      <ClmmHead t={t} c={c} />
      {range ? (
        <RangeBar range={range} inRange={c.inRange} />
      ) : (
        <span className="meta mono">
          Ticks {c.tickLower} to {c.tickUpper}
        </span>
      )}
      <div className="inv-tokens">
        <TokenLine tokens={t} denom={c.token0} amount={c.amount0} />
        <TokenLine tokens={t} denom={c.token1} amount={c.amount1} />
      </div>
      {owes(c) && (
        <div className="inv-fees">
          <span className="inv-fees-head">
            <span>Fees to collect</span>
            {feesUsd !== null && <span className="num">{formatUsd(feesUsd)}</span>}
          </span>
          <span className="meta num">
            {readableOf(t, c.token0, c.owed0, shortDenom(c.token0))} + {readableOf(t, c.token1, c.owed1, shortDenom(c.token1))}
          </span>
        </div>
      )}
    </section>
  );
}
