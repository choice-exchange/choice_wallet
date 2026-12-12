// Trading and Liquidity, two of the Wallet tab's panes: what the account holds beyond its
// balance. INJ orderbook trading accounts with their positions (funds move in, out and between
// them from here, and one is picked to trade from), and Choice XYK shares and CLMM positions,
// each read from the chain.
// A position in Choice's EVM pools has its fees collected, liquidity added and taken out here;
// other liquidity is shown, not managed (adding and removing it happens on Choice). What each
// card shows is worked out in positions.ts.

import { formatUnits, pairedAmount, parseUnits, positionAt, shortDenom, sqrtAtTick, SUBACCOUNTS, type OpenOrder, type PerpMarket } from "@choice-wallet/chain";
import { Fragment, useEffect, useMemo, useState, type ReactNode } from "react";

import { Dropdown } from "./Dropdown";
import { CloseIcon, MoveIcon, PencilIcon, TrendIcon } from "./icons";
import { BackBar, Callout, formatUsd, ListedCheck, Screen, Segmented, shortAddress, signedUsd, tokenSub, WalletAmount } from "./kit";
import { exitsOf, OrderRow, PositionCard, PositionRow, useMarkets } from "./Perps";
import { useKept } from "./kept";
import { NameEdit } from "./Accounts";
import { accountName, accountTitle, nameAccount, nextFree, tradingShort } from "./tradingAccounts";
import { accountValue, clmmRange, openPnl, poolShare, price, readable, readableOf, total, usdOf, type ClmmRange } from "./positions";
import type { InventoryView, SendReview, TokenInfo } from "./protocol";
import { useRequest } from "./request";
import { TokenMark } from "./TokenMark";

type Tokens = Record<string, TokenInfo>;

/** What the open positions sort by. */
type PositionSort = "market" | "margin" | "value" | "pnl";

const skeleton = [0, 1].map((i) => <div key={i} className="skeleton" style={{ height: 96 }} />);
const symbolOf = (t: Tokens, denom: string) => t[denom]?.symbol ?? shortDenom(denom);

/** One token in a card: its mark, its symbol and a note, and the amount (USD first where
 *  Choice prices it, as on Home). */
function TokenLine({ tokens, denom, amount, note, check = true }: { tokens: Tokens; denom: string; amount: string; note?: string; check?: boolean }) {
  const t = tokens[denom];
  const symbol = symbolOf(tokens, denom);
  // Nothing of it (a CLMM position out of range): the amount says so; a "$0.00" adds nothing.
  const usd = BigInt(amount) > 0n ? usdOf(tokens, denom, amount) : null;
  const shown = t ? readable(amount, t.decimals) : amount;
  return (
    <div className="token" title={denom}>
      <TokenMark denom={denom} symbol={symbol} known={t?.known ?? false} small />
      <span className="name">
        {/* A token on the wallet's list is marked, as on Home; one that isn't says so, and
            where it lives, since its symbol proves nothing (run-8). */}
        <span className="symbol">
          {symbol}
          {check && t?.known && <ListedCheck />}
        </span>
        {!t?.known && (
          <span className="sub">
            <span className="flag">Unlisted</span> <span className="mono">{tokenSub({ denom, name: t?.name ?? "", known: false })}</span>
          </span>
        )}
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

/** Every order the account has waiting on a perp market, read from each trading account's
 *  order counts, then the markets that have any. Kept while the popup is open, like the
 *  positions, so coming back draws both at once; read again every 20 s while it's open.
 *  `ready` once the first read is in (or failed). */
function useAllOrders(): { orders: (OpenOrder & { nonce: number; market: string })[] | null; ready: boolean } {
  const { value: all, error, poll } = useKept({ type: "perp_all_orders" });
  useEffect(() => {
    const t = setInterval(() => {
      if (document.visibilityState === "visible") void poll();
    }, ORDERS_REFRESH_MS);
    return () => clearInterval(t);
  }, []);
  const orders = useMemo(() => (all ? all.flatMap((s) => s.orders.map((o) => ({ ...o, nonce: s.nonce, market: s.market }))) : null), [all]);
  return { orders, ready: all !== null || error !== null };
}

/** The orders that aren't a held position's exits: ones that would open or add to a position,
 *  and exits whose position is gone. A row opens its market; the × cancels. */
function OrderList({ rows, markets, canSign, busy, onMarket, onCancel }: { rows: (OpenOrder & { nonce: number; market: string })[]; markets: PerpMarket[] | null | undefined; canSign: boolean; busy: boolean; onMarket?: ((id: string) => void) | undefined; onCancel: (market: string, nonce: number, hash: string) => void }) {
  const shown = rows.flatMap((o) => {
    const m = markets?.find((x) => x.id === o.market);
    return m ? [{ o, m }] : [];
  });
  if (shown.length === 0) return null;
  shown.sort((a, b) => a.m.base.localeCompare(b.m.base) || (a.o.trigger === undefined ? 0 : 1) - (b.o.trigger === undefined ? 0 : 1));
  return (
    <>
      <div className="section-head">
        <span className="eyebrow">Orders</span>
      </div>
      <div className="order-list">
        {shown.map(({ o, m }) => (
          <div key={o.hash} className="order-row">
            <button type="button" className="order-row-go" onClick={() => onMarket?.(m.id)} disabled={!onMarket} title={m.ticker}>
              <OrderRow order={o} market={m} {...(o.nonce === 0 ? {} : { account: tradingShort(o.nonce) })} />
            </button>
            {canSign && (
              <button type="button" className="icon-btn order-row-cancel" aria-label={`Cancel this ${m.base} order`} title="Cancel" disabled={busy} onClick={() => onCancel(m.id, o.nonce, o.hash)}>
                <CloseIcon size={16} />
              </button>
            )}
          </div>
        ))}
      </div>
    </>
  );
}

export function TradingPane({ canSign, active, onActive, onMove, onReview, onMarket, onPerps }: { canSign: boolean; active: number; onActive: (n: number) => void; onMove: (p: MovePrefill) => void; onReview: (r: SendReview) => void; /** A market, or with `position` (its trading account) a position there. */ onMarket?: (id: string, position?: number) => void; onPerps?: () => void }) {
  const { run, error, busy } = useRequest();
  const { value: inv, error: problem } = useKept({ type: "inventory", part: "trading" });
  // Names, mark prices and margin ratios for the positions, kept fresh while it's open.
  const { value: markets } = useMarkets();
  const marketOf = (id: string) => markets?.find((m) => m.id === id);
  const { orders, ready: ordersReady } = useAllOrders();

  async function withdraw(nonce: number) {
    const r = await run({ type: "prepare_subaccount_withdraw", nonce });
    if (r) onReview(r);
  }

  /** Which trading account the pane shows, picked on the bar atop it; all of them by default.
   *  One that's emptied since counts as all. */
  const [picked, setPicked] = useState<number | "all">("all");
  // The accounts on the bar: every one holding anything, the default always, and an empty one
  // that's named or trading (as the Trade from list has them), empty.
  // Worked out on each draw, not memoized: a rename changes it, and redraws the wallet.
  const subs = (() => {
    const held = inv?.subaccounts ?? [];
    const extra = new Set<number>([0]);
    if (active > 0) extra.add(active);
    for (let n = 1; n < SUBACCOUNTS; n++) if (accountName(n)) extra.add(n);
    const empty = [...extra].filter((n) => !held.some((s) => s.nonce === n)).map((n) => ({ id: `empty ${n}`, nonce: n, deposits: [], positions: [] }));
    return [...held, ...empty].sort((a, b) => a.nonce - b.nonce);
  })();
  const scope = picked !== "all" && subs.some((s) => s.nonce === picked) ? picked : "all";
  const shown = scope === "all" ? subs : subs.filter((s) => s.nonce === scope);
  /** The next account free to open, past every one on the bar. */
  const fresh = inv ? nextFree(inv, subs.map((s) => s.nonce)) : null;

  const t = inv?.tokens ?? {};
  const values = new Map(shown.map((s) => [s.id, accountValue(s, t, marketOf)]));
  // Every open position, whichever trading account holds it, the biggest first.
  const [sort, setSort] = useState<{ key: PositionSort; desc: boolean }>({ key: "value", desc: true });
  /** Opened as a tab, wide: the positions as a table. */
  const wide = typeof document !== "undefined" && document.documentElement.dataset["view"] === "tab";
  const held = useMemo(() => {
    const all = shown.flatMap((s) =>
      s.positions.map((p) => {
        const m = markets?.find((x) => x.id === p.marketId);
        const at = m ? positionAt({ long: p.long, quantity: Number(p.quantity), entryPrice: Number(p.entryPrice), margin: Number(p.margin) }, m.markPrice, m.maintenanceMarginRatio) : null;
        return { p, nonce: s.nonce, m, at, name: m?.base ?? p.marketId };
      }),
    );
    const by = (h: (typeof all)[number]): number | null => (sort.key === "margin" ? Number(h.p.margin) : sort.key === "value" ? (h.at ? (wide ? h.at.notional : Number(h.p.margin) + h.at.pnl) : null) : sort.key === "pnl" ? (h.at?.pnl ?? null) : null);
    return all.sort((a, b) => {
      if (sort.key === "market") return (sort.desc ? -1 : 1) * a.name.localeCompare(b.name);
      const x = by(a);
      const y = by(b);
      if (x === null || y === null) return x === y ? 0 : x === null ? 1 : -1;
      return sort.desc ? y - x : x - y;
    });
  }, [shown, markets, sort]);
  const accounts = new Set(held.map((h) => h.nonce)).size;
  /** The trading account being renamed. */
  const [renaming, setRenaming] = useState<number | null>(null);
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
      {/* Each trading account by itself, or all together. */}
      {inv && (
        <div className="trading-pick">
          <Dropdown
            label="Account"
            value={scope === "all" ? "all" : String(scope)}
            options={[
              { key: "all", label: "All accounts" },
              ...subs.map((x) => ({ key: String(x.nonce), label: x.nonce === 0 ? "Default" : tradingShort(x.nonce) })),
              // Opens one: coins into the next free account.
              ...(canSign && fresh !== null ? [{ key: "new", label: "+ New trading account" }] : []),
            ]}
            onChange={(k) => (k === "new" ? fresh !== null && onMove({ from: 0, to: fresh }) : setPicked(k === "all" ? "all" : Number(k)))}
          />
        </div>
      )}
      {inv && shown.some((s) => s.deposits.length > 0 || s.positions.length > 0) && (
        <Summary
          items={[
            [scope !== "all" ? "Account balance" : "Trading balance", total([...values.values()])],
            ["Open PnL", openPnl(shown, marketOf), "signed"],
          ]}
        />
      )}
      {!inv && !problem && skeleton}
      {/* The positions wait for the first read of the orders (a moment, once), so their take
          profits and stop losses draw with them. */}
      {held.length > 0 && !ordersReady && skeleton}
      {held.length > 0 && ordersReady && (
        <>
          {!wide && (
            // The popup: the order, boxed: by value, by PnL from the most made, or from the most lost.
            <div className="section-head">
              <span className="eyebrow">Positions</span>
              {held.length > 1 && (
                <span className="unit-switch" role="group" aria-label="Order positions by">
                  {(
                    [
                      ["Value", { key: "value", desc: true }],
                      ["PnL", { key: "pnl", desc: true }],
                      ["Loss", { key: "pnl", desc: false }],
                    ] as const
                  ).map(([label, by]) => {
                    const on = sort.key === by.key && sort.desc === by.desc;
                    return (
                      <button key={label} type="button" className={on ? "on" : ""} aria-pressed={on} onClick={() => setSort(by)}>
                        {label}
                      </button>
                    );
                  })}
                </span>
              )}
            </div>
          )}
          {wide && (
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
          )}
          {/* A wide tab: a table, a column each. The popup: a list, a row each, so many positions
              still fit; the market's screen has the whole of one. */}
          {wide ? (
            <div className="positions-table">
              {held.map((h) => (
                <button key={`${h.nonce} ${h.p.marketId}`} type="button" className="position-open" onClick={() => onMarket?.(h.p.marketId, h.nonce)} disabled={!onMarket}>
                  {/* Which account holds it, once more than one holds any. */}
                  <PositionCard position={h.p} market={h.m} {...(accounts > 1 ? { tag: tradingShort(h.nonce) } : {})} {...(h.m && orders ? { exits: exitsOf(orders, h.nonce, h.m, h.p) } : {})} />
                </button>
              ))}
            </div>
          ) : (
            <div className="position-list">
              {held.map((h) => (
                <button key={`${h.nonce} ${h.p.marketId}`} type="button" className="position-list-item" onClick={() => onMarket?.(h.p.marketId, h.nonce)} disabled={!onMarket}>
                  <PositionRow position={h.p} market={h.m} {...(accounts > 1 ? { tag: tradingShort(h.nonce) } : {})} {...(h.m && orders ? { exits: exitsOf(orders, h.nonce, h.m, h.p) } : {})} />
                </button>
              ))}
            </div>
          )}
        </>
      )}
      {/* Nothing open: the way to open something. Perps trade from the balance itself, so a
          trading account of its own isn't a step to get there. Where the
          positions would be: above the resting orders, not under them. */}
      {inv && held.length === 0 && (
        <div className="empty-card">
          <strong>{scope === "all" || scope === 0 ? "No open positions" : `No open positions in ${tradingShort(scope)}`}</strong>
          <span>Go long or short on a market, with leverage, straight from your balance.</span>
          {onPerps && (
            <button type="button" className="btn btn-gold" onClick={onPerps}>
              <TrendIcon size={16} />
              Trade perps
            </button>
          )}
        </div>
      )}
      <OrderList
        rows={(orders ?? []).filter((o) => {
          if (scope !== "all" && o.nonce !== scope) return false;
          // A held position's exits (take profits, stop losses, closing limits) are on its card,
          // and changed or cancelled in its sheet on the market screen.
          const h = held.find((x) => x.nonce === o.nonce && x.p.marketId === o.market);
          return !(h?.m && exitsOf([o], h.nonce, h.m, h.p).length > 0);
        })}
        markets={markets}
        canSign={canSign}
        busy={busy}
        onMarket={onMarket ? (m) => onMarket(m) : undefined}
        onCancel={async (market, nonce, hash) => {
          const r = await run({ type: "prepare_perp_cancel", market, nonce, hash });
          if (r) onReview(r);
        }}
      />
      {/* One account picked: what it holds and what can be done with it, empty or not. All of
          them: none, the positions are the point; the bar picks one. The default only with
          coins free in it to move back: it trades from the balance, so it has nothing else. */}
      <div className="inv-cards">
      {(scope === "all" ? [] : shown.filter((s) => s.nonce > 0 || s.deposits.some((d) => BigInt(d.available) > 0n))).map((s) => {
        const free = s.deposits.filter((d) => BigInt(d.available) > 0n);
        return (
          <section key={s.id} className="inv-card">
            <CardHead
              title={
                renaming === s.nonce ? (
                  <NameEdit
                    value={accountName(s.nonce) ?? ""}
                    label={`Name of trading account ${s.nonce}`}
                    onClose={() => setRenaming(null)}
                    onSave={async (name) => {
                      nameAccount(s.nonce, name);
                      return true;
                    }}
                  />
                ) : s.nonce === 0 ? (
                  "Default trading account"
                ) : (
                  accountTitle(s.nonce)
                )
              }
              sub={s.id.startsWith("0x") ? shortAddress(s.id) : "Empty"}
              {...(s.id.startsWith("0x") ? { subTitle: s.id } : {})}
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
                {s.nonce > 0 && (
                  <button type="button" className="btn inv-rename" aria-label={`Rename ${accountTitle(s.nonce)}`} onClick={() => setRenaming(s.nonce)}>
                    <PencilIcon size={15} />
                  </button>
                )}
              </div>
            )}
          </section>
        );
      })}
      </div>
      {/* Moving funds matters only once a trading account of its own holds some. */}
      {canSign && scope === "all" && subs.some((s) => s.nonce > 0) && (
        <button type="button" className="btn btn-quiet" onClick={() => onMove({})}>
          <MoveIcon size={16} />
          Move funds
        </button>
      )}
      {inv?.hiddenDeposits ? <p className="footnote">{inv.hiddenDeposits === 1 ? "1 hidden token" : `${inv.hiddenDeposits} hidden tokens`} in trading accounts, as your token filter hides them.</p> : null}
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

/** A pair's symbols, each one's denom on hover. Unchecked: Choice's own pools, not a list. */
function PairTitle({ t, denoms }: { t: Tokens; denoms: string[] }) {
  return (
    <>
      {denoms.map((d, i) => (
        <Fragment key={`${i} ${d}`}>
          {i > 0 && <span className="pair-slash"> / </span>}
          <span className="pair-symbol" title={d}>
            {symbolOf(t, d)}
          </span>
          {!t[d]?.known && <span className="flag">Unlisted</span>}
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
      sub={c.hooks ? "Not a Choice pool" : c.fee === undefined ? "CLMM" : `CLMM · ${feeTier(c.fee)}${c.dynamicFee ? " now" : ""}`}
      subTitle={`${c.pool} · #${c.id}`}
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
      {inv?.clmmIncomplete && <Callout level="amber">Some Choice CLMM positions may be missing.</Callout>}
      {inv && inv.xyk.length === 0 && inv.clmm.length === 0 && !inv.clmmIncomplete && !inv.evmIncomplete && !inv.evmDown && !inv.hiddenPositions && (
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
            {fees !== null && fees >= 0.01 && (
              <span className="inv-owed">
                <span>Fees to collect</span>
                <span className="num">{formatUsd(fees)}</span>
              </span>
            )}
          </button>
        );
      })}
      {inv?.hiddenPositions ? <p className="footnote">{inv.hiddenPositions === 1 ? "1 position" : `${inv.hiddenPositions} positions`} with a token your token filter hides.</p> : null}
    </>
  );
}

/** One liquidity position, whole: its range and price, what it holds of each token, and the
 *  fees it has earned. Read from the same answer the Liquidity tab showed. */
/** `note`: why the user is back here, if an add stopped part way. */
export function LiquidityView({ which, canSign, held, note, onReview, onAdd, onBack }: { which: LiquidityKey; canSign: boolean; held: Record<string, string>; note?: string; onReview: (r: SendReview, done: string) => void; onAdd: (r: SendReview, ask: { id: string; amount0: string; amount1: string }) => void; onBack: () => void }) {
  const { value: inv, error: problem } = useKept({ type: "inventory", part: "liquidity" });
  const t = inv?.tokens ?? {};
  const x = inv?.xyk.find((p) => xykKey(p) === which);
  const c = inv?.clmm.find((p) => clmmKey(p) === which);
  const title = x ? x.assets.map((a) => symbolOf(t, a.denom)).join(" / ") : c ? `${symbolOf(t, c.token0)} / ${symbolOf(t, c.token1)}` : "Position";
  return (
    <Screen top={<BackBar title={title} onBack={onBack} />}>
      {note && <Callout level="amber">{note}</Callout>}
      {problem && <Callout level="amber">{problem}</Callout>}
      {!inv && !problem && skeleton}
      {inv && !x && !c && <p className="empty">This position isn&apos;t held any more.</p>}
      {x && (
        <section className="inv-card">
          <XykHead t={t} x={x} />
          <div className="inv-tokens">
            {x.assets.map((a) => (
              <TokenLine key={a.denom} tokens={t} denom={a.denom} amount={a.amount} check={false} />
            ))}
          </div>
        </section>
      )}
      {c && <ClmmDetail t={t} c={c} />}
      {/* Only a position in Choice's EVM pools (its pool an EVM ID): the wallet builds and reads
          those calls; a CosmWasm CLMM position's aren't. */}
      {c && canSign && c.pool.startsWith("0x") && <ClmmActions t={t} c={c} held={held} onReview={onReview} onAdd={onAdd} />}
    </Screen>
  );
}

const SHARES = [
  ["25", "25%"],
  ["50", "50%"],
  ["75", "75%"],
  ["100", "All"],
] as const;

/** An amount typed for a token, as base units, or null while it isn't one. */
function unitsOf(text: string, decimals: number | undefined): bigint | null {
  if (decimals === undefined || !text.trim()) return null;
  try {
    return parseUnits(text, decimals);
  } catch {
    return null;
  }
}

/** Base units as a field shows them: at most 8 decimals, cut, never rounded up. */
function fieldText(base: bigint, decimals: number): string {
  const [whole, frac = ""] = formatUnits(base, decimals).split(".");
  const cut = frac.slice(0, 8).replace(/0+$/, "");
  return cut ? `${whole}.${cut}` : whole!;
}

/** Add to a position: one token typed, the other paired at today's price over its range
 *  (or none, when the range takes only one now). Each at most what this account holds. */
function AddPanel({ t, c, held, onAdd }: { t: Tokens; c: Clmm; held: Record<string, string>; onAdd: (r: SendReview, ask: { id: string; amount0: string; amount1: string }) => void }) {
  const { run, error, busy } = useRequest();
  const [text, setText] = useState<[string, string]>(["", ""]);
  const denoms = [c.token0, c.token1] as const;
  const dec = denoms.map((d) => t[d]?.decimals);
  const sqrt = BigInt(c.sqrtPrice);
  const [lo, hi] = [sqrtAtTick(c.tickLower), sqrtAtTick(c.tickUpper)];
  /** Which tokens the range takes now: both inside it, token0 below it, token1 above it. */
  const takes = [pairedAmount(sqrt, lo, hi, 0, 1n) !== null, pairedAmount(sqrt, lo, hi, 1, 1n) !== null] as const;
  const type = (i: 0 | 1, v: string) => {
    const next: [string, string] = [...text];
    next[i] = v;
    const other = (1 - i) as 0 | 1;
    const base = unitsOf(v, dec[i]);
    const paired = base === null ? null : pairedAmount(sqrt, lo, hi, i, base);
    if (takes[other]) next[other] = paired === null || dec[other] === undefined ? "" : paired === 0n ? "" : fieldText(paired, dec[other]);
    setText(next);
  };
  const amounts = [0, 1].map((i) => (takes[i] ? unitsOf(text[i]!, dec[i]) : 0n));
  const over = [0, 1].find((i) => amounts[i] !== null && amounts[i]! > BigInt(held[denoms[i]!] ?? "0"));
  const ready = amounts.every((a) => a !== null) && amounts.some((a) => a! > 0n) && over === undefined;
  async function review() {
    const ask = { id: c.id, amount0: (amounts[0] ?? 0n).toString(), amount1: (amounts[1] ?? 0n).toString() };
    const r = await run({ type: "prepare_cl_add", ...ask });
    if (r) onAdd(r, ask);
  }
  return (
    <section className="inv-card inv-add">
      <span className="eyebrow">How much to add</span>
      {[0, 1].map((n) => {
        const i = n as 0 | 1;
        const d = denoms[i];
        const has = held[d];
        return (
          <div key={d} className="inv-add-field">
            <div className="inv-add-line">
              <input
                className="amount-input"
                inputMode="decimal"
                autoComplete="off"
                placeholder="0"
                aria-label={`Amount of ${symbolOf(t, d)} to add`}
                disabled={!takes[i] || dec[i] === undefined}
                value={takes[i] ? text[i] : ""}
                onChange={(e) => type(i, e.target.value)}
              />
              <span className="inv-add-symbol">
                <TokenMark denom={d} symbol={symbolOf(t, d)} known={t[d]?.known ?? false} small />
                {symbolOf(t, d)}
              </span>
            </div>
            <div className="inv-add-line meta num">
              <span>{takes[i] ? (over === i ? <span className="error-text">More than you hold</span> : "") : "Not taken while the price is out of range"}</span>
              {has !== undefined && dec[i] !== undefined && takes[i] && (
                <button type="button" className="link" onClick={() => type(i, fieldText(BigInt(has), dec[i]!))}>
                  <WalletAmount amount={has} decimals={dec[i]!} />
                </button>
              )}
            </div>
          </div>
        );
      })}
      {error && <Callout level="amber">{error}</Callout>}
      <span className="meta">Fees owed are collected when you add. The amounts shown are the most it takes.</span>
      <button type="button" className="btn btn-gold" disabled={busy || !ready} onClick={() => void review()}>
        {busy ? "Checking…" : "Review add"}
      </button>
    </section>
  );
}

/** Collect a position's fees, add to it, or take a share of it out with them: each goes to the
 *  review. */
function ClmmActions({ t, c, held, onReview, onAdd }: { t: Tokens; c: Clmm; held: Record<string, string>; onReview: (r: SendReview, done: string) => void; onAdd: (r: SendReview, ask: { id: string; amount0: string; amount1: string }) => void }) {
  const { run, error, busy } = useRequest();
  const [open, setOpen] = useState<"add" | "remove" | null>(null);
  const removing = open === "remove";
  const [share, setShare] = useState<(typeof SHARES)[number][0]>("50");
  const part = (base: string) => ((BigInt(base) * BigInt(share)) / 100n).toString();
  async function collect() {
    const r = await run({ type: "prepare_cl_collect", id: c.id });
    if (r) onReview(r, "Fees collected");
  }
  async function remove() {
    const r = await run({ type: "prepare_cl_remove", id: c.id, percent: Number(share) });
    if (r) onReview(r, share === "100" ? "Position emptied" : "Liquidity removed");
  }
  return (
    <>
      {error && <Callout level="amber">{error}</Callout>}
      <div className={c.hooks ? "actions" : "actions actions-three"}>
        <button type="button" className="btn btn-gold" disabled={busy || !owes(c)} onClick={() => void collect()}>
          Collect
        </button>
        {/* A pool outside Choice's: its hook runs on every add (run-8). Taking out stays. */}
        {!c.hooks && (
          <button type="button" className={open === "add" ? "btn pill-gold" : "btn"} disabled={busy} aria-expanded={open === "add"} onClick={() => setOpen(open === "add" ? null : "add")}>
            Add
          </button>
        )}
        <button type="button" className={removing ? "btn pill-gold" : "btn"} disabled={busy} aria-expanded={removing} onClick={() => setOpen(removing ? null : "remove")}>
          Remove
        </button>
      </div>
      {open === "add" && !c.hooks && <AddPanel t={t} c={c} held={held} onAdd={onAdd} />}
      {removing && (
        <section className="inv-card inv-remove">
          <span className="eyebrow">How much to take out</span>
          <Segmented label="How much to take out" options={SHARES} value={share} onChange={setShare} />
          <span className="meta num">
            About {readableOf(t, c.token0, part(c.amount0), shortDenom(c.token0))} + {readableOf(t, c.token1, part(c.amount1), shortDenom(c.token1))}
            {owes(c) ? ", plus the fees." : "."}
          </span>
          <button type="button" className="btn btn-gold" disabled={busy} onClick={() => void remove()}>
            {busy ? "Checking…" : "Review removal"}
          </button>
        </section>
      )}
    </>
  );
}

function ClmmDetail({ t, c }: { t: Tokens; c: Clmm }) {
  const range = clmmRange(c, t);
  const feesUsd = clmmFees(t, c);
  return (
    <section className="inv-card">
      <ClmmHead t={t} c={c} />
      {c.hooks && <Callout level="amber">Not a Choice pool: contract {shortAddress(c.hooks)} runs it. The wallet won&apos;t add to it.</Callout>}
      {range ? (
        <RangeBar range={range} inRange={c.inRange} />
      ) : (
        <span className="meta mono">
          Ticks {c.tickLower} to {c.tickUpper}
        </span>
      )}
      <div className="inv-tokens">
        <TokenLine tokens={t} denom={c.token0} amount={c.amount0} check={false} />
        <TokenLine tokens={t} denom={c.token1} amount={c.amount1} check={false} />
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
