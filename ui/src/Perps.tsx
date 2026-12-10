// Perps: the INJ orderbook's perpetual markets, read from the chain. A list to search (the most
// traded first, each with its day's move), and a market's screen with its mark price, the past
// day, funding, fees, book and the account's position there.
//
// Trading: a market order (long or short, a size and leverage) from the trading account picked
// to trade from (the default trades from the balance; another from its own funds), and closing
// a position. The ticket previews the order as `planOpen` works it out; the host works it out
// again from the chain before the vault builds and grades it.

import { PanelSheet } from "./Sheet";
import { closePnl, closePrice, fillableWithin, fitToMargin, mostMargin, quantityForMargin, discountedFees, entryGuardProblem, formatUnits, leftToFill, liquidationPrice, marginRemovable, maxLeverageOf, parseUnits, perpQuote, fundingOwed, mostRemovable, planClose, planLimit, planOpen, planStopLimit, planTrigger, positionAt, triggerAsTyped, splitQuantity, triggerKind, type OpenOrder, type OrderProblem, type PerpBook, type PerpMarket } from "@choice-wallet/chain";
import { Fragment, useEffect, useMemo, useRef, useState, type FormEvent, type ReactNode } from "react";

import { useBackend } from "./backend";
import { BackIcon, CheckIcon, ChevronRightIcon, CloseIcon, SettingsIcon } from "./icons";
import { IconMenu, MenuItem } from "./Menu";
import { SortIcon } from "./TokensBar";
import { useKept } from "./kept";
import { BackBar, Callout, compactAmount, compactUsd, dayDir, dayText, formatUsd, Screen, signedUsd, WalletAmount } from "./kit";
import type { Balance, SendReview, UiRequest } from "./protocol";
import { useRequest } from "./request";
import { usdPrice } from "./PriceChart";
import { marketLogo } from "./marketLogos";
import { TokenMark } from "./TokenMark";
import { TradingSwitch } from "./Trading";
import { tradingShort } from "./tradingAccounts";
import { readable } from "./positions";
import { SLIPPAGE_DANGER, SLIPPAGE_WARN, slippageText, storedSlippage, storeSlippage } from "./slippage";
import { SlippageRow } from "./SlippageRow";

/** Without the past day's turnover (USD values off, the service down): these first. */
const FIRST = ["BTC", "ETH", "SOL", "INJ", "XRP", "BNB", "DOGE", "SUI", "LINK", "AVAX", "TIA", "ATOM"];
/** Mark prices are read again this often while a perps screen is open. */
const REFRESH_MS = 15_000;

/** The market's mark: what it tracks, when the wallet ships its logo; its letters otherwise. */
export function MarketMark({ market, small }: { market: Pick<PerpMarket, "base" | "id">; small?: boolean }) {
  const logo = marketLogo(market.base);
  if (logo) {
    return (
      <span className={small ? "mark sm" : "mark"} style={{ borderColor: "transparent" }} aria-hidden="true">
        <img src={logo} alt="" />
      </span>
    );
  }
  return <TokenMark denom={`perp:${market.base}`} symbol={market.base} known={false} small={small ?? false} />;
}

const PCT4 = new Intl.NumberFormat("en-US", { minimumFractionDigits: 4, maximumFractionDigits: 4 });
/** "+0.0039%" a funding interval. */
export function fundingText(f: number): string {
  return `${f > 0 ? "+" : f < 0 ? "−" : ""}${PCT4.format(Math.abs(f) * 100)}%`;
}

const COUNT = new Intl.NumberFormat("en-US", { notation: "compact", maximumFractionDigits: 1 });

/** What the Perps list sorts by. */
type SortKey = "market" | "price" | "change" | "volume" | "trades";

/** A market's past day's dollar turnover: Choice's count, else the market-data service's. */
function volumeOf(m: PerpMarket): number | null {
  return m.activity?.volumeUsd ?? m.day?.volume ?? null;
}

function maxLeverage(m: PerpMarket): string {
  return `${maxLeverageOf(m)}×`;
}

/** The price protection picker: 1%, 2% or 5%, or a value of your own (0.1% to 10%), in basis
 *  points, kept per market (slippage.ts). While a value of one's own isn't one, `onBad` says
 *  so: what's sent would be the last good value, not what's on screen, so nothing is sent. */
function PriceProtection({ value, onChange, onBad, note, bare = false }: { value: number; onChange: (bps: number) => void; onBad: (bad: boolean) => void; note: string; /** Open, with no summary: in a sheet that says what it is. */ bare?: boolean }) {
  const [bad, setBad] = useState(false);
  // A value that isn't one is said where it's seen: the panel opens.
  const box = useRef<HTMLDetailsElement>(null);
  useEffect(() => {
    if (bad && box.current) box.current.open = true;
  }, [bad]);
  const body = (
    <div className={bare ? "protection-body" : "advanced-body"}>
      <SlippageRow
        value={value}
        onChange={onChange}
        onBad={(b) => {
          setBad(b);
          onBad(b);
        }}
      />
      {/* Past 2%, the warning says it instead of the note; past 5%, louder, with the way round it. */}
      {bad ? null : value > SLIPPAGE_DANGER ? (
        <span className="slippage-warn danger">It may fill up to {slippageText(value)} worse than the book. On a thin book that's a lot: a limit order sets the price instead.</span>
      ) : value > SLIPPAGE_WARN ? (
        <span className="slippage-warn">It may fill up to {slippageText(value)} worse than the book.</span>
      ) : (
        <span className="meta">{note}</span>
      )}
    </div>
  );
  return bare ? (
    body
  ) : (
    <details className="advanced" ref={box}>
      <summary>Price protection: {bad ? "enter a value" : slippageText(value)}</summary>
      {body}
    </details>
  );
}

/** The markets, kept fresh while the screen is open. The host answers at once with the list
 *  it keeps (up to a few minutes old) and reads it again behind that, so the first ask again
 *  comes soon. */
export function useMarkets() {
  const kept = useKept({ type: "perp_markets" });
  useEffect(() => {
    const soon = setTimeout(() => void kept.poll(), FIRST_REFRESH_MS);
    const t = setInterval(() => document.visibilityState === "visible" && void kept.poll(), REFRESH_MS);
    return () => {
      clearTimeout(soon);
      clearInterval(t);
    };
  }, []);
  return kept;
}

/** After the first answer (perhaps the host's kept list), how soon the markets are asked again. */
const FIRST_REFRESH_MS = 4_000;

/** The sort menu's orders, narrow (a big tab's column heads sort as well). */
const MARKET_SORTS: readonly { label: string; key: SortKey; desc: boolean }[] = [
  { label: "24h change (high–low)", key: "change", desc: true },
  { label: "Volume (high–low)", key: "volume", desc: true },
  { label: "Price (high–low)", key: "price", desc: true },
  { label: "Trades (high–low)", key: "trades", desc: true },
  { label: "Name (A–Z)", key: "market", desc: false },
];

/** A market with orders in its book, on either side. */
function tradeable(m: PerpMarket): boolean {
  return (m.bid ?? 0) > 0 || (m.ask ?? 0) > 0;
}

/** The Perps tab: every active market with orders in its book (any, searched for), the
 *  biggest 24h movers first. */
export function PerpsView({ tabs, onMarket, trading, onTrading, onMove }: { tabs: ReactNode; onMarket: (id: string) => void; trading: number; onTrading: (n: number) => void; onMove?: (to: number) => void }) {
  const { value: markets, error } = useMarkets();
  const [find, setFind] = useState("");
  const [sort, setSort] = useState<{ key: SortKey; desc: boolean }>({ key: "change", desc: true });
  const shown = useMemo(() => {
    const q = find.trim().toUpperCase();
    const rank = (m: PerpMarket) => {
      const i = FIRST.indexOf(m.base);
      return i < 0 ? FIRST.length : i;
    };
    // By the column picked (the biggest 24h gain first unless another is); a market without the
    // figure goes last either way, then FIRST's order.
    const by = (m: PerpMarket): number | null => (sort.key === "price" ? m.markPrice : sort.key === "change" ? (m.day?.change ?? null) : sort.key === "trades" ? (m.activity?.trades ?? null) : sort.key === "volume" ? volumeOf(m) : null);
    const cmp = (a: PerpMarket, b: PerpMarket) => {
      if (sort.key === "market") return (sort.desc ? -1 : 1) * a.base.localeCompare(b.base);
      const x = by(a);
      const y = by(b);
      if (x === null || y === null) return x === y ? 0 : x === null ? 1 : -1;
      return sort.desc ? y - x : x - y;
    };
    // A market with no orders on either side can't be traded: listed only when searched for.
    return (markets ?? []).filter((m) => (q ? m.ticker.toUpperCase().includes(q) : tradeable(m))).sort((a, b) => cmp(a, b) || rank(a) - rank(b) || a.ticker.localeCompare(b.ticker));
  }, [markets, find, sort]);
  const head = (key: SortKey, label: string) => (
    <button
      type="button"
      className={`eyebrow sort-head${sort.key === key ? " on" : ""}`}
      aria-sort={sort.key === key ? (sort.desc ? "descending" : "ascending") : "none"}
      onClick={() => setSort(sort.key === key ? { key, desc: !sort.desc } : { key, desc: key !== "market" })}
    >
      {label}
      {sort.key === key ? (sort.desc ? " ↓" : " ↑") : ""}
    </button>
  );
  return (
    <Screen
      tabs={tabs}
      top={
        <>
          <span className="title">Perps</span>
          <TradingSwitch active={trading} onActive={onTrading} {...(onMove ? { onMove } : {})} />
        </>
      }
    >
      <input className="input" type="search" placeholder="Search markets" aria-label="Search markets" autoComplete="off" spellCheck={false} value={find} onChange={(e) => setFind(e.target.value)} />
      {error && <Callout level="amber">{error}</Callout>}
      {!markets && !error && [0, 1, 2, 3].map((i) => <div key={i} className="skeleton" style={{ height: 60 }} />)}
      {markets && (
        <div className="section-head market-head">
          {/* Narrow: "Markets" and a menu to sort by; a big tab: a head over each column. */}
          <span className="eyebrow market-label">{find.trim() ? `${shown.length} of ${markets.length} markets` : "Markets"}</span>
          <span className="market-sort">
            <IconMenu label="Sort markets" icon={<SortIcon />}>
              {(close) => (
                <>
                  {MARKET_SORTS.map((o) => {
                    const on = sort.key === o.key && sort.desc === o.desc;
                    return (
                      <MenuItem
                        key={o.key}
                        selected={on}
                        onClick={() => {
                          setSort({ key: o.key, desc: o.desc });
                          close();
                        }}
                      >
                        <span>{o.label}</span>
                        {on && <CheckIcon size={16} />}
                      </MenuItem>
                    );
                  })}
                </>
              )}
            </IconMenu>
          </span>
          {head("market", find.trim() ? `${shown.length} of ${markets.length} markets` : `${shown.length} markets`)}
          <span className="market-cols">
            {head("price", "Price")}
            {head("change", "24h")}
            {head("volume", "Volume")}
            {head("trades", "Trades")}
          </span>
        </div>
      )}
      <div className="token-list market-table">
        {shown.map((m) => (
          <button key={m.id} className="token" title={m.ticker} onClick={() => onMarket(m.id)}>
            <MarketMark market={m} />
            <span className="name">
              <span className="symbol">{m.base}</span>
              <span className="sub market-sub">
                {m.ticker.replace(/ PERP$/, "")}
                <span className="side lev">{maxLeverage(m)}</span>
              </span>
            </span>
            <span className="value">
              <span className="amount">{usdPrice(m.markPrice)}</span>
              {m.day ? <span className={`usd ${dayDir(m.day.change)}`}>{dayText(m.day.change)}</span> : <span className="usd" />}
            </span>
            <span className="col-num">{volumeOf(m) === null ? "–" : compactUsd(volumeOf(m)!)}</span>
            <span className="col-num">{m.activity ? COUNT.format(m.activity.trades) : "–"}</span>
          </button>
        ))}
      </div>
      {markets && shown.length === 0 && <p className="empty">No market matches “{find.trim()}”.</p>}
    </Screen>
  );
}

/** "12:04" until the next funding. */
function countdown(sec: number | null, now: number): string {
  if (sec === null) return "";
  const left = Math.max(0, Math.round(sec - now / 1000));
  return `${Math.floor(left / 60)}:${String(left % 60).padStart(2, "0")}`;
}

/** A figure in a market's grid: what it is (with a note at its right), the figure, and a
 *  line under it. */
function Stat({ label, aside, value, sub, title }: { label: string; aside?: string; value: ReactNode; sub?: string; title?: string }) {
  return (
    <div className="stat" title={title}>
      {aside ? (
        <span className="stat-head">
          <span className="stat-label">{label}</span>
          <span className="stat-aside num">{aside}</span>
        </span>
      ) : (
        <span className="stat-label">{label}</span>
      )}
      <span className="stat-value num">{value}</span>
      {sub && <span className="stat-sub">{sub}</span>}
    </div>
  );
}

/** One market: its mark price, funding, fees, book, and the account's position there. */
/** A market. From the markets: the market, and a line for a position held there. From a
 *  position (`focus`, the trading account holding it): the position first, its actions (close,
 *  TP / SL, margin, add) in place of Long and Short. */
export function PerpMarketView({ id, canSign, note, focus: startFocus, balances, onBack, onOrder, onReview }: { id: string; canSign: boolean; note?: string; focus?: number; /** The wallet's balances: what the default account spends on Increase. */ balances?: Balance[] | null; onBack: () => void; /** `from`: an order from a position (its trading account), to come back to. */ onOrder: (long: boolean, from?: number, close?: LimitClose) => void; onReview: (r: SendReview, done?: string, /** The request it came from, built again by Try again if the chain refuses it (a trigger the mark passed meanwhile). */ again?: UiRequest) => void }) {
  const [focus, setFocus] = useState<number | undefined>(startFocus);
  /** The position's sheet open over the screen. */
  const [sheet, setSheet] = useState<"close" | "tpsl" | "margin" | "size" | "failed" | "protection" | null>(null);
  const backend = useBackend();
  const { run, error: closing, code: closingCode, setError: setClosing, busy } = useRequest();
  const { value: markets, error } = useMarkets();
  const { value: inv } = useKept({ type: "inventory", part: "trading" });
  const { value: discount } = useKept({ type: "perp_fees" });
  const [book, setBook] = useState<PerpBook | null>(null);
  /** Orders resting on this market, per trading account: read with the book. */
  const [orders, setOrders] = useState<{ nonce: number; orders: OpenOrder[] }[] | null>(null);
  /** The book and the orders have each answered once, read or not: the position's card waits
   *  for them, so its take profit, its track and what closing makes don't shift in after it. */
  const [first, setFirst] = useState({ book: false, orders: false });
  const [now, setNow] = useState(Date.now());
  const [slippage, setSlippageNow] = useState(() => storedSlippage(id));
  const setSlippage = (bps: number) => {
    setSlippageNow(bps);
    storeSlippage(id, bps);
  };
  /** The price protection typed isn't one: closes, TP / SL and edits wait for it. */
  const [slippageBad, setSlippageBad] = useState(false);
  /** The order being edited, by hash. */
  const [editing, setEditing] = useState<string | null>(null);
  const market = markets?.find((m) => m.id === id) ?? null;

  useEffect(() => {
    let live = true;
    setFirst({ book: false, orders: false });
    const read = () =>
      void backend.send({ type: "perp_book", market: id }).then((r) => {
        if (!live) return;
        if (r.ok) setBook(r.result);
        setFirst((f) => (f.book ? f : { ...f, book: true }));
      });
    const listed = (poll = false) =>
      void backend.send({ type: "perp_orders", market: id, ...(poll ? { poll: true } : {}) }).then((r) => {
        if (!live) return;
        if (r.ok) setOrders(r.result);
        setFirst((f) => (f.orders ? f : { ...f, orders: true }));
      });
    read();
    listed();
    const t = setInterval(() => {
      if (document.visibilityState !== "visible") return;
      read();
      listed(true); // the timer's read is not the user's use (run-2 C10)
    }, REFRESH_MS);
    const tick = setInterval(() => setNow(Date.now()), 1000);
    return () => {
      live = false;
      clearInterval(t);
      clearInterval(tick);
    };
  }, [id]);

  const mine = inv?.subaccounts.flatMap((s) => s.positions.filter((p) => p.marketId === id).map((p) => ({ ...p, nonce: s.nonce }))) ?? [];
  // The position in view; none once it's closed (or before the inventory is read).
  const focused = focus === undefined ? null : (mine.find((p) => p.nonce === focus) ?? null);
  /** The spread, a percent of the price between the best bid and ask. */
  const spread = market?.bid && market.ask ? spreadPercent(market.bid, market.ask) : null;
  const px = market ? tickPrice(market.minPriceTick) : usdPrice;
  async function close(nonce: number) {
    const r = await run({ type: "prepare_perp_close", market: id, nonce, slippage: Number(slippage) / 10_000 });
    if (r) onReview(r, "Closed");
    // Why it can't close, in a sheet over the position rather than a line above it.
    else setSheet("failed");
  }
  async function cancel(nonce: number, hash: string) {
    const r = await run({ type: "prepare_perp_cancel", market: id, nonce, hash });
    if (r) onReview(r, "Cancelled");
  }
  // With a position in view, its own trading account's orders; else every one's here.
  const resting = (orders ?? []).filter((s) => !focused || s.nonce === focused.nonce).flatMap((s) => s.orders.map((o) => ({ ...o, nonce: s.nonce, market: id })));
  // A held position's exits (take profits, stop losses and plain closing limits) go on its
  // card and are changed or cancelled in its sheet, so the list below has the rest: what would
  // open or add to a position, and exits whose position is gone.
  const exits = focused && market ? exitsOf(resting, focused.nonce, market, focused) : [];
  const listed = resting.filter((o) => !mine.some((p) => market && exitsOf([o], p.nonce, market, p).length > 0));
  // The position in view's plain closing limits, for its sheet.
  const closes = focused && market ? resting.filter((o) => exitsOf([o], focused.nonce, market, focused).some((e) => e.kind === "close")) : [];
  const free = focused && market ? (focused.nonce === 0 ? (balances ? (balances.find((b) => b.denom === market.quoteDenom)?.amount ?? "0") : null) : (inv?.subaccounts.find((x) => x.nonce === focused.nonce)?.deposits.find((d) => d.denom === market.quoteDenom)?.available ?? "0")) : null;
  // A sheet's error goes with it.
  const shut = () => {
    setSheet(null);
    setClosing(null);
  };
  return (
    <Screen
      overlay={
        canSign && market && sheet === "protection" ? (
          <PanelSheet title="Price protection" onClose={shut}>
            <PriceProtection
              bare
              value={slippage}
              onChange={setSlippage}
              onBad={setSlippageBad}
              note="How far past the price your orders here may fill."
            />
            <button type="button" className="btn btn-gold" disabled={slippageBad} onClick={shut}>
              Done
            </button>
          </PanelSheet>
        ) : canSign && market && focused && sheet ? (
          <PanelSheet title={sheet === "failed" ? `Couldn't close the ${focused.long ? "long" : "short"}` : sheet === "close" ? `Close the ${focused.long ? "long" : "short"}` : sheet === "tpsl" ? (closes.length > 0 ? "Exits" : "Take profit and stop loss") : sheet === "margin" ? "Margin" : `Size of the ${focused.long ? "long" : "short"}`} onClose={shut}>
            {sheet === "failed" ? (
              <CloseFailed
                market={market}
                position={focused}
                book={book}
                slippage={Number(slippage)}
                reason={closing}
                thin={closingCode === "no_liquidity"}
                busy={busy}
                onClosePart={async (quantity) => {
                  const r = await run({ type: "prepare_perp_close", market: id, nonce: focused.nonce, slippage: Number(slippage) / 10_000, quantity });
                  if (r) onReview(r, "Position reduced");
                }}
                onLimit={(price) => onOrder(!focused.long, focused.nonce, { quantity: focused.quantity, price })}
                onSize={() => {
                  setClosing(null);
                  setSheet("size");
                }}
                onProtect={() => {
                  setClosing(null);
                  setSheet("protection");
                }}
                onDone={shut}
              />
            ) : (
              closing && <Callout level="red">{closing}</Callout>
            )}
            {sheet === "failed" ? null : sheet === "close" ? (
              <ClosePanel
                market={market}
                position={focused}
                book={book}
                slippage={Number(slippage) / 10_000}
                busy={busy}
                held={slippageBad}
                onMarket={async (quantity) => {
                  if (quantity === null) return void close(focused.nonce);
                  const r = await run({ type: "prepare_perp_close", market: id, nonce: focused.nonce, slippage: Number(slippage) / 10_000, quantity });
                  if (r) onReview(r, "Position reduced");
                }}
                onLimit={async (quantity, price) => {
                  const r = await run({ type: "prepare_perp_limit", market: id, long: !focused.long, quantity, price, reduce: true, ...(focused.nonce > 0 ? { nonce: focused.nonce } : {}) });
                  if (r) onReview(r, "Close order placed");
                }}
              />
            ) : sheet === "margin" ? (
              <MarginPanel
                market={market}
                position={focused}
                free={free}
                fromBalance={focused.nonce === 0}
                busy={busy}
                onSubmit={async (amount, add) => {
                  const r = await run({ type: "prepare_perp_margin", market: id, nonce: focused.nonce, amount, add });
                  if (r) onReview(r, add ? "Margin added" : "Margin removed");
                }}
              />
            ) : sheet === "tpsl" ? (
              <TriggerPanel
                market={market}
                position={focused}
                waiting={resting.filter((o) => o.trigger !== undefined)}
                closes={closes}
                slippage={Number(slippage) / 10_000}
                busy={busy}
                held={slippageBad}
                onCancel={(hash) => void cancel(focused.nonce, hash)}
                onEdit={async (hash, change) => {
                  const ask: UiRequest = { type: "prepare_perp_edit", market: id, nonce: focused.nonce, hash, slippage: Number(slippage) / 10_000, ...change };
                  const r = await run(ask);
                  if (r) onReview(r, "Order changed", ask);
                }}
                onSubmit={async (takes, stop) => {
                  const ask: UiRequest = { type: "prepare_perp_trigger", market: id, nonce: focused.nonce, slippage: Number(slippage) / 10_000, ...(takes ? { takes } : {}), ...(stop ? { stop } : {}) };
                  const r = await run(ask);
                  if (r) onReview(r, "TP / SL set", ask);
                }}
              />
            ) : (
              <SizePanel
                market={market}
                position={focused}
                book={book}
                free={free}
                slippage={Number(slippage) / 10_000}
                busy={busy}
                held={slippageBad}
                onIncrease={async (quantity, leverage) => {
                  const r = await run({ type: "prepare_perp_order", market: id, long: focused.long, quantity, leverage, slippage: Number(slippage) / 10_000, ...(focused.nonce > 0 ? { nonce: focused.nonce } : {}) });
                  if (r) onReview(r, "Position increased");
                }}
                onReduce={async (quantity) => {
                  const r = await run({ type: "prepare_perp_close", market: id, nonce: focused.nonce, slippage: Number(slippage) / 10_000, quantity });
                  if (r) onReview(r, "Position reduced");
                }}
              />
            )}
          </PanelSheet>
        ) : undefined
      }
      foot={
        canSign && market && focused ? (
          // The position's actions: what can be done with what's held.
          <div className="position-foot">
            <button type="button" className={focused.long ? "btn btn-close-long" : "btn btn-close-short"} disabled={busy || slippageBad} aria-haspopup="dialog" onClick={() => setSheet("close")}>
              {`Close ${focused.long ? "long" : "short"}`}
            </button>
            <button type="button" className="btn" aria-haspopup="dialog" onClick={() => setSheet("tpsl")}>
              TP / SL
            </button>
            <button type="button" className="btn" aria-haspopup="dialog" onClick={() => setSheet("margin")}>
              Margin
            </button>
            <button type="button" className="btn" aria-haspopup="dialog" title={`More or less of this ${focused.long ? "long" : "short"}`} onClick={() => setSheet("size")}>
              Size
            </button>
          </div>
        ) : canSign && market ? (
          <div className="trade-buttons">
            <button type="button" className="btn btn-long" onClick={() => onOrder(true)}>
              Long
            </button>
            <button type="button" className="btn btn-short" onClick={() => onOrder(false)}>
              Short
            </button>
          </div>
        ) : undefined
      }
      top={
        <>
          <button type="button" className="icon-btn" aria-label="Back" onClick={onBack} style={{ marginLeft: -8 }}>
            <BackIcon size={20} />
          </button>
          {market && <MarketMark market={market} />}
          <span className="token-title">
            <span>{market ? market.ticker.replace(/ PERP$/, "") : "Market"}</span>
            <span>Perpetual{market ? ` · up to ${maxLeverage(market)}` : ""}</span>
          </span>
          {canSign && market && (
            <button
              type="button"
              className={slippage > SLIPPAGE_DANGER ? "icon-btn danger" : slippage > SLIPPAGE_WARN ? "icon-btn warn" : "icon-btn"}
              aria-haspopup="dialog"
              aria-label={`Price protection: ${slippageText(slippage)}`}
              title={`Price protection: ${slippageText(slippage)}`}
              onClick={() => setSheet("protection")}
              style={{ marginRight: -8 }}
            >
              <SettingsIcon size={18} />
            </button>
          )}
        </>
      }
    >
      {error && <Callout level="amber">{error}</Callout>}
      {note && <Callout level="amber">{note}</Callout>}
      {!market && !error && <div className="skeleton" style={{ height: 120 }} />}
      {market && focused && (
        <>
          {closing && !sheet && <Callout level="red">{closing}</Callout>}
          <div className="position-with-close">
            {first.book && first.orders ? (
              <PositionHero position={focused} market={market} book={book} exits={exits} {...(canSign ? { onExits: () => setSheet("tpsl") } : {})} />
            ) : (
              <div className="skeleton pos-hero-wait" />
            )}
          </div>
          <h2 className="token-section">Market</h2>
          {/* The market, briefly: the position is the point here. */}
          <div className="facts market-facts">
            <div className="fact">
              <span>Mark price</span>
              <span className="num">
                {px(market.markPrice)}
                {market.day && <span className={`market-facts-day ${dayDir(market.day.change) || ""}`}>{dayText(market.day.change)}</span>}
              </span>
            </div>
            {market.day && (
              <div className="fact">
                <span>24h range</span>
                <span className="num">
                  {px(market.day.low)} – {px(market.day.high)}
                </span>
              </div>
            )}
            {market.funding !== null && (
              <div className="fact" title={`${market.funding >= 0 ? "Longs pay shorts" : "Shorts pay longs"} at the next funding, if prices hold. An estimate from the chain.`}>
                <span>Next funding</span>
                <span className="num">
                  <span className={market.funding > 0 ? "down" : market.funding < 0 ? "up" : ""}>{fundingText(market.funding)}</span>
                  <span className="market-facts-day">in {countdown(market.nextFunding, now)}</span>
                </span>
              </div>
            )}
          </div>
        </>
      )}
      {market && !focused && (
        <>
          <div className="price-head market-price">
            <div className="price-figure num">{px(market.markPrice)}</div>
            <div className="market-price-sub">
              {market.day && <span className={`change-chip num ${dayDir(market.day.change) || "flat"}`}>{dayText(market.day.change)}</span>}
              <span className="meta">Mark price{market.day ? " · 24h" : ""}</span>
            </div>
          </div>
          {/* The figures as tiles, two a row: the whole market at a glance. */}
          <div className="stat-grid">
            {market.day && (
              <>
                <Stat label="24h high" value={px(market.day.high)} />
                <Stat label="24h low" value={px(market.day.low)} />
              </>
            )}
            {market.day && <Stat label="24h volume" value={compactUsd(market.day.volume)} />}
            {market.funding !== null && (
              <Stat
                label="Funding"
                value={<span className={market.funding > 0 ? "up" : market.funding < 0 ? "down" : ""}>{fundingText(market.funding)}</span>}
                aside={`in ${countdown(market.nextFunding, now)}`}
                title={`${market.funding >= 0 ? "Longs pay shorts" : "Shorts pay longs"} at the next funding, if prices hold. An estimate from the chain.`}
              />
            )}
            {(() => {
              // Your rates: the market's, less your tier's discount where it applies.
              const yours = discount ? discountedFees(market, discount) : null;
              const off = yours && discount && discount.tier > 0 ? (yours.applies ? ` · tier ${discount.tier}, ${Number((discount.taker * 100).toFixed(1))}% off` : " · no discount here") : "";
              return (
                <Stat
                  label={discount && discount.tier > 0 && yours?.applies ? "Your fees" : "Fees"}
                  value={`${fee(yours?.maker ?? market.makerFee)} · ${fee(yours?.taker ?? market.takerFee)}`}
                  sub={`maker · taker${off}`}
                  {...(discount ? { title: discount.tier > 0 ? `Your fee tier is ${discount.tier}, from your staked INJ and trading volume: ${Number((discount.taker * 100).toFixed(1))}% off taker fees${discount.maker > 0 ? ` and ${Number((discount.maker * 100).toFixed(1))}% off maker fees` : ""}${yours?.applies ? "" : ", though not on this market"}. Rebates aren't discounted.` : "No fee discount yet: staking INJ and trading volume earn tiers." } : {})}
                />
              );
            })()}
            <Stat label="Smallest order" value={`${market.minQuantityTick} ${market.base}`} sub={formatUsd(market.minNotional)} />
          </div>

          {/* From the markets: a line for each position held here, which opens it. */}
          {!focused && mine.length > 0 && (
            <div className="held-here">
              {mine.map((p) => (
                <button key={p.nonce} type="button" className="held-here-row" onClick={() => setFocus(p.nonce)}>
                  <span>
                    You hold a <span className={p.long ? "up" : "down"}>{p.long ? "long" : "short"}</span> here{mine.length > 1 ? ` · ${p.nonce === 0 ? "Default" : `Account ${p.nonce}`}` : ""}
                  </span>
                  <span className="held-here-go">
                    View position
                    <ChevronRightIcon size={14} />
                  </span>
                </button>
              ))}
            </div>
          )}
        </>
      )}
      {market && (
        <>
          {listed.length > 0 && (
            <>
              <div className="token-section-row">
                <h2 className="token-section">Open orders</h2>
                {canSign && listed.length > 1 && (
                  <button
                    type="button"
                    className="link"
                    disabled={busy}
                    onClick={async () => {
                      const r = await run({ type: "prepare_perp_cancel_all", market: id });
                      if (r) onReview(r, "Cancelled");
                    }}
                  >
                    Cancel all
                  </button>
                )}
              </div>
              {closing && !focused && <Callout level="red">{closing}</Callout>}
              <div className="order-list">
                {listed.map((o) => {
                  // A stop-limit's margin was worked out at its trigger: cancel and place again.
                  const editable = canSign && (o.trigger === undefined || o.reduce);
                  return (
                    <Fragment key={o.hash}>
                      <div className="order-row">
                        <button type="button" className="order-row-go" disabled={!editable} aria-expanded={editable ? editing === o.hash : undefined} title={editable ? "Change this order" : undefined} onClick={() => setEditing(editing === o.hash ? null : o.hash)}>
                          <OrderRow order={o} market={market} {...(o.nonce === 0 ? {} : { account: tradingShort(o.nonce) })} />
                        </button>
                        {canSign && (
                          <button type="button" className="icon-btn order-row-cancel" aria-label={`Cancel this ${market.base} order`} title="Cancel" disabled={busy} onClick={() => void cancel(o.nonce, o.hash)}>
                            <CloseIcon size={16} />
                          </button>
                        )}
                      </div>
                      {editable && editing === o.hash && (
                        <div className="order-row-edit">
                          <EditOrder
                            market={market}
                            order={o}
                            busy={busy}
                            held={slippageBad}
                            onSubmit={async (change) => {
                              const ask: UiRequest = { type: "prepare_perp_edit", market: id, nonce: o.nonce, hash: o.hash, slippage: Number(slippage) / 10_000, ...change };
                              const r = await run(ask);
                              if (r) onReview(r, "Order changed", ask);
                            }}
                          />
                        </div>
                      )}
                    </Fragment>
                  );
                })}
              </div>
            </>
          )}

          <h2 className="token-section">Order book</h2>
          <OrderBook book={book} spread={spread} px={px} />
        </>
      )}
    </Screen>
  );
}

/** Margin into a position or out of it: how much, and where liquidation and leverage go. Out,
 *  no more than the chain lets go (`mostRemovable`), and only on a market whose price feed
 *  the chain lets margin out on. */
function MarginPanel({
  market: m,
  position: p,
  free,
  fromBalance,
  busy,
  onSubmit,
}: {
  market: PerpMarket;
  position: { long: boolean; quantity: string; entryPrice: string; margin: string; cumulativeFundingEntry: string };
  /** What can be added: the position's trading account's free quote, or (the default) the
   *  wallet's balance of it; null until read. The host checks it again. */
  free: string | null;
  /** The default trading account: margin comes from (and goes back to) the balance. */
  fromBalance: boolean;
  busy: boolean;
  onSubmit: (amount: string, add: boolean) => void;
}) {
  const removable = marginRemovable(m);
  const [add, setAdd] = useState(true);
  const [amount, setAmount] = useState("");
  const quote = perpQuote(m.ticker);
  const most = mostRemovable(m, p);
  const cap = add ? (free === null ? null : BigInt(free)) : most;
  const v = Number(amount);
  const margin = Number(p.margin);
  const after = margin + (add ? 1 : -1) * (v > 0 ? v : 0);
  const base = { long: p.long, quantity: Number(p.quantity), entryPrice: Number(p.entryPrice) };
  const now = positionAt({ ...base, margin }, m.markPrice, m.maintenanceMarginRatio);
  const then = positionAt({ ...base, margin: after }, m.markPrice, m.maintenanceMarginRatio);
  // Where liquidation starts, as the chain counts it: with the funding the position owes.
  const liqNow = liquidationPrice(m, p);
  const liqThen = liquidationPrice(m, p, after);
  let units: bigint | null = null;
  try {
    units = amount.trim() ? parseUnits(amount, m.quoteDecimals) : null;
  } catch {
    units = null;
  }
  const problem = amount.trim() && units === null ? `Amounts go to ${m.quoteDecimals} decimal places.` : units !== null && cap !== null && units > cap ? (add ? `${fromBalance ? "Your balance has" : "Trading account has"} ${formatUnits(cap, m.quoteDecimals)} ${quote}${fromBalance ? "" : " free"}.` : cap === 0n ? "No margin can come out now: the position needs what it has." : `At most ${formatUnits(cap, m.quoteDecimals)} ${quote} can come out now.`) : null;
  const ready = units !== null && units > 0n && !problem;
  const px = tickPrice(m.minPriceTick);
  return (
    <div className="order-card trigger-panel">
      <div className="side-toggle margin-toggle" role="group" aria-label="Add or remove">
        <button type="button" className={add ? "on add" : ""} aria-pressed={add} onClick={() => setAdd(true)}>
          Add
        </button>
        <button type="button" className={add ? "" : "on add"} aria-pressed={!add} disabled={!removable} onClick={() => setAdd(false)}>
          Remove
        </button>
      </div>
      {!removable && <p className="meta trigger-note">This market's price feed doesn't let margin come out.</p>}
      <div className="trigger-field">
        <div className="order-card-head">
          <span className="eyebrow">Amount, {quote}</span>
          {/* Always there, so the head doesn't shift between Add and Remove; greyed with
              nothing to take. */}
          <button type="button" className="link order-max" disabled={cap === null || cap === 0n} onClick={() => cap !== null && setAmount(formatUnits(cap, m.quoteDecimals))}>
            Max {cap === null ? "" : readable(cap.toString(), m.quoteDecimals)}
          </button>
        </div>
        <div className="trigger-line">
          <input className="num" inputMode="decimal" autoComplete="off" placeholder="0" aria-label={`Margin to ${add ? "add" : "remove"}, ${quote}`} value={amount} onChange={(e) => setAmount(e.target.value)} />
        </div>
      </div>
      <div className="rows margin-rows">
        <div className="row">
          <span>Margin</span>
          <span className="num">
            {formatUsd(margin)} → {formatUsd(Math.max(0, after))}
          </span>
        </div>
        <div className="row">
          <span>Liquidation</span>
          <span className="num">
            {liqNow ? px(liqNow) : "None"} → {liqThen ? px(liqThen) : "None"}
          </span>
        </div>
        <div className="row">
          <span>Leverage</span>
          <span className="num">
            {now.leverage ? `${now.leverage.toFixed(1)}×` : "—"} → {then.leverage ? `${then.leverage.toFixed(1)}×` : "—"}
          </span>
        </div>
      </div>
      {problem && <p className="error">{problem}</p>}
      <button type="button" className="btn btn-gold" disabled={busy || !ready} onClick={() => onSubmit(amount.trim(), add)}>
        {busy ? "Checking…" : !ready ? "Enter an amount" : add ? "Review add" : "Review remove"}
      </button>
    </div>
  );
}

/** A sheet over the screen it's opened on (`Screen`'s overlay): a title, a close button, and
 *  what it holds. Escape, the close button or a tap outside closes it. */
/** A limit order closing a position: all of it, reduce-only, at `price` to start. */
export type LimitClose = { quantity: string; price: string };

/** Closing a position from its screen: now at the book (all of it, or a share), or with a
 *  reduce-only limit order that rests at a price until others take it. */
function ClosePanel({
  market: m,
  position: p,
  book,
  slippage,
  busy,
  held,
  onMarket,
  onLimit,
}: {
  market: PerpMarket;
  position: { long: boolean; quantity: string; entryPrice: string; margin: string; cumulativeFundingEntry: string };
  book: PerpBook | null;
  slippage: number;
  busy: boolean;
  held: boolean;
  /** `null`: all of it (the host closes the whole position). */
  onMarket: (quantity: string | null) => void;
  onLimit: (quantity: string, price: string) => void;
}) {
  const [limit, setLimit] = useState(false);
  const [pct, setPct] = useState(100);
  const [price, setPrice] = useState(() => atTick(m.markPrice, m.minPriceTick));
  const quote = perpQuote(m.ticker);
  const split = pct === 100 ? [p.quantity] : splitQuantity(m, p.quantity, [pct]);
  const quantity = Array.isArray(split) ? split[0]! : null;
  const sizeProblem = Array.isArray(split) ? null : split.problem;
  const q = quantity ? Number(quantity) : 0;
  const entry = Number(p.entryPrice);
  // Market: what the book is expected to fill it at; limit: its price, as a maker.
  const marketPlan = !limit && quantity ? planClose(m, p, slippage, quantity) : null;
  const fillAt = !limit && quantity ? closePrice(m, book, p.long, q) : null;
  const limitPlan = limit && quantity ? planLimit(m, { long: !p.long, quantity, price: price.trim(), leverage: 1 }, p) : null;
  const at = limit ? Number(price) : fillAt;
  const pnl = quantity && at && at > 0 ? closePnl({ long: p.long, quantity: q, entryPrice: entry }, at, limit ? m.makerFee : m.takerFee) : null;
  const plan = limit ? limitPlan : marketPlan;
  const problem = sizeProblem ?? (plan && "problem" in plan ? plan.problem : null);
  // A limit past the book fills at once, as a market close would.
  const crosses = limit && Number(price) > 0 && (p.long ? m.bid !== null && Number(price) <= Number(m.bid) : m.ask !== null && Number(price) >= Number(m.ask));
  const ready = quantity !== null && !problem && !busy && !held;
  return (
    <div className="order-card trigger-panel close-panel">
      <div className="side-toggle margin-toggle" role="group" aria-label="Close at market or with a limit order">
        <button type="button" className={limit ? "" : "on add"} aria-pressed={!limit} onClick={() => setLimit(false)}>
          Market
        </button>
        <button type="button" className={limit ? "on add" : ""} aria-pressed={limit} onClick={() => setLimit(true)}>
          Limit
        </button>
      </div>
      {limit && (
        <div className="trigger-field">
          <div className="order-card-head">
            <span className="eyebrow">Price, {quote}</span>
            <button type="button" className="link order-max" onClick={() => setPrice(atTick(m.markPrice, m.minPriceTick))}>
              Mark {atTick(m.markPrice, m.minPriceTick)}
            </button>
          </div>
          <div className="trigger-line">
            <input className="num" inputMode="decimal" autoComplete="off" aria-label={`Close price, ${quote}`} value={price} onChange={(e) => setPrice(e.target.value)} />
          </div>
        </div>
      )}
      <div className="trigger-field">
        <span className="eyebrow">How much</span>
        <div className="size-levs" role="group" aria-label="Share of the position to close">
          {[25, 50, 75, 100].map((x) => (
            <button key={x} type="button" className={x === pct ? "pill pill-gold" : "pill"} aria-pressed={x === pct} onClick={() => setPct(x)}>
              {x === 100 ? "All" : `${x}%`}
            </button>
          ))}
        </div>
      </div>
      <div className="rows margin-rows">
        <div className="row">
          <span>Closes</span>
          <span className="num">{quantity ? `${QTY.format(q)} of ${QTY.format(Number(p.quantity))} ${m.base}` : "—"}</span>
        </div>
        <div className="row">
          <span>{limit ? "At" : "Expected at"}</span>
          <span className="num">{at && at > 0 ? tickPrice(m.minPriceTick)(at) : "—"}</span>
        </div>
        <div className="row">
          <span>PnL, after the fee</span>
          <span className={`num ${pnl === null ? "" : pnl >= 0 ? "up" : "down"}`}>{pnl === null ? "—" : signedUsd(pnl)}</span>
        </div>
        {!limit && (
          <div className="row">
            <span>Price protection</span>
            <span className="num">{slippageText(Math.round(slippage * 10_000))}</span>
          </div>
        )}
      </div>
      {/* A limit close only ever reduces: say so, since a limit order elsewhere can open one. */}
      {limit && <p className="meta" style={{ margin: 0 }}>{crosses ? "At this price it fills at once, as a market close would." : `Only closes the ${p.long ? "long" : "short"}: it can't open the other side.`}</p>}
      {problem && <p className="error">{problem}</p>}
      <button type="button" className="btn btn-gold" disabled={!ready} onClick={() => quantity && (limit ? onLimit(quantity, price.trim()) : onMarket(pct === 100 ? null : quantity))}>
        {busy ? "Checking…" : limit ? "Review limit close" : pct === 100 ? `Review close` : "Review reduce"}
      </button>
    </div>
  );
}

/** A close the chain wouldn't take, in a sheet. When the book was too thin for the price
 *  protection: how much of it the book in view does take, with a button to close that much,
 *  and a limit order for the rest (or for all of it, when the book takes none). */
function CloseFailed({
  market: m,
  position: p,
  book,
  slippage,
  reason,
  thin,
  busy,
  onClosePart,
  onLimit,
  onSize,
  onProtect,
  onDone,
}: {
  market: PerpMarket;
  position: { long: boolean; quantity: string };
  book: PerpBook | null;
  /** The price protection, in basis points. */
  slippage: number;
  reason: string | null;
  /** The book couldn't fill it within the price protection. */
  thin: boolean;
  busy: boolean;
  onClosePart: (quantity: string) => void;
  onLimit: (price: string) => void;
  onSize: () => void;
  /** Open the price protection. */
  onProtect: () => void;
  onDone: () => void;
}) {
  const side = p.long ? "long" : "short";
  const fill = thin && book ? fillableWithin(m, book, p.long, slippage / 10_000) : null;
  const px = tickPrice(m.minPriceTick);
  // Where a limit close starts: the mark, on the tick. It rests there until someone takes it.
  const startAt = atTick(m.markPrice, m.minPriceTick);
  if (!fill) {
    return (
      <>
        {reason && <Callout level="red">{reason}</Callout>}
        <p className="muted" style={{ margin: 0 }}>Nothing was sent: the position is still open.</p>
        <button type="button" className="btn" onClick={onSize}>
          Close part of it
        </button>
        <button type="button" className="btn btn-gold" onClick={onDone}>
          OK
        </button>
      </>
    );
  }
  const takes = Number(fill.quantity);
  const other = p.long ? "buying" : "selling";
  const empty = (p.long ? book!.bids : book!.asks).length === 0;
  const limitText = "A limit order rests on the book at your price and closes it as others take it.";
  return (
    <>
      {takes > 0 ? (
        <p style={{ margin: 0 }}>
          Within your {slippageText(slippage)} price protection ({p.long ? "down" : "up"} to {px(fill.worst)}), the book takes about <span className="num">{QTY.format(takes)}</span> {m.base} of your{" "}
          <span className="num">{QTY.format(Number(p.quantity))}</span>.
        </p>
      ) : (
        <p style={{ margin: 0 }}>
          {empty ? `No one is ${other} ${m.base} on the book right now.` : `No one on the book is ${other} ${m.base} within your ${slippageText(slippage)} price protection (${p.long ? "down" : "up"} to ${px(fill.worst)}).`}
        </p>
      )}
      {/* Wider protection reaches further down the book: only worth it when there is one. */}
      {!empty && (
        <button type="button" className="link" style={{ alignSelf: "flex-start", paddingLeft: 0 }} onClick={onProtect}>
          Change price protection
        </button>
      )}
      <p className="muted" style={{ margin: 0 }}>
        Nothing was sent: the {side} is still open. {limitText}
      </p>
      {takes > 0 && (
        <button type="button" className="btn btn-gold" disabled={busy} onClick={() => onClosePart(fill.quantity)}>
          {busy ? "Checking…" : `Close ${QTY.format(takes)} ${m.base} now`}
        </button>
      )}
      <button type="button" className={takes > 0 ? "btn" : "btn btn-gold"} onClick={() => onLimit(startAt)}>
        Close with a limit order
      </button>
      <button type="button" className="btn" onClick={onDone}>
        Not now
      </button>
    </>
  );
}


/** More of a position, or less of it, from its own screen. Increase: margin in the quote token
 *  at a leverage (the position's, to start), on the same side. Reduce: part of it, by a share
 *  or a size in the base, reduce-only, so it never turns into the other side. All of it is
 *  Close. */
function SizePanel({
  market: m,
  position: p,
  book,
  free,
  slippage,
  busy,
  held,
  onIncrease,
  onReduce,
}: {
  market: PerpMarket;
  /** The book, for what a reduce is expected to fill at (the plan's price is its worst). */
  book: PerpBook | null;
  position: { long: boolean; quantity: string; entryPrice: string; margin: string; cumulativeFundingEntry: string };
  /** What the position's trading account can spend of the quote token (base units); null
   *  until read. */
  free: string | null;
  slippage: number;
  busy: boolean;
  /** The price protection typed isn't one: Review waits. */
  held: boolean;
  onIncrease: (quantity: string, leverage: number) => void;
  onReduce: (quantity: string) => void;
}) {
  const [more, setMore] = useState(true);
  const quote = perpQuote(m.ticker);
  const most = maxLeverageOf(m);
  const q = Number(p.quantity);
  const now = positionAt({ long: p.long, quantity: q, entryPrice: Number(p.entryPrice), margin: Number(p.margin) }, m.markPrice, m.maintenanceMarginRatio);
  // The position's own leverage, to a whole one the market allows, to start.
  const [lev, setLev] = useState(() => Math.min(most, Math.max(1, Math.round(now.leverage ?? 2))));
  const [margin, setMargin] = useState("");
  const [part, setPart] = useState("");

  // Increase: the size the margin buys at the leverage, made smaller where the chain asks more
  // margin than the leverage does (near the most leverage), as the order ticket does; and its plan.
  const plan = (quantity: string) => planOpen(m, { long: p.long, quantity, leverage: lev, slippage });
  const bought = more && Number(margin) > 0 ? quantityForMargin(m, { long: p.long, margin: margin.trim(), leverage: lev, slippage }) : null;
  const first = bought && bought !== "0" ? plan(bought) : null;
  const adds = bought && first && !("problem" in first) ? fitToMargin(m, bought, first.margin, margin.trim()) : bought;
  const open = adds && adds !== "0" ? plan(adds) : adds === "0" ? { problem: `Too little for the smallest size, ${m.minQuantityTick} ${m.base}.` } : null;
  const opened = open && !("problem" in open) ? open : null;
  const short = opened && free !== null && BigInt(free) < opened.spend;
  const maxMargin = free !== null ? mostMargin(m, BigInt(free), lev) : null;

  // Reduce: a share of the position, on the size step, or a size typed.
  const share = (pct: number) => {
    const s = splitQuantity(m, p.quantity, [pct]);
    return Array.isArray(s) ? s[0]! : null;
  };
  const close = !more && part.trim() ? planClose(m, p, slippage, part.trim()) : null;
  const closing = close && !("problem" in close) ? close : null;
  // At the price the book expects it to fill at, not the worst price protection allows.
  const fillAt = closing ? closePrice(m, book, p.long, Number(closing.quantity)) : null;
  const realised = closing && fillAt !== null ? closePnl({ long: p.long, quantity: Number(closing.quantity), entryPrice: Number(p.entryPrice) }, fillAt, m.takerFee) : null;

  const problem = more ? (open && "problem" in open ? open.problem : short ? `Not enough ${quote} for this and its fee.` : null) : close && "problem" in close ? close.problem : null;
  const ready = more ? opened !== null && !short : closing !== null;
  return (
    <div className="order-card trigger-panel size-panel">
      <div className="side-toggle margin-toggle" role="group" aria-label="Increase or reduce">
        <button type="button" className={more ? "on add" : ""} aria-pressed={more} onClick={() => setMore(true)}>
          Increase
        </button>
        <button type="button" className={more ? "" : "on add"} aria-pressed={!more} onClick={() => setMore(false)}>
          Reduce
        </button>
      </div>
      {more ? (
        <>
          <div className="trigger-field">
            <div className="order-card-head">
              <span className="eyebrow">Margin, {quote}</span>
              <button type="button" className="link order-max" disabled={maxMargin === null || !(Number(maxMargin) > 0)} onClick={() => maxMargin && setMargin(maxMargin)}>
                Max {maxMargin ?? ""}
              </button>
            </div>
            <div className="trigger-line">
              <input className="num" inputMode="decimal" autoComplete="off" placeholder="0" aria-label={`Margin to add, ${quote}`} value={margin} onChange={(e) => setMargin(e.target.value)} />
            </div>
          </div>
          <div className="size-levs" role="group" aria-label="Leverage">
            {[...new Set([...LEVERAGE_PRESETS.filter((x) => x <= most), lev])].sort((a, b) => a - b).map((x) => (
              <button key={x} type="button" className={x === lev ? "pill pill-gold" : "pill"} aria-pressed={x === lev} onClick={() => setLev(x)}>
                {x}×
              </button>
            ))}
          </div>
          <div className="rows margin-rows">
            <div className="row">
              <span>Adds</span>
              <span className="num">{opened ? `${QTY.format(Number(opened.quantity))} ${m.base} · ${formatUsd(opened.notional)}` : "—"}</span>
            </div>
            <div className="row">
              <span>Size</span>
              <span className="num">
                {QTY.format(q)} → {opened ? QTY.format(q + Number(opened.quantity)) : "—"} {m.base}
              </span>
            </div>
            <div className="row">
              <span>Margin</span>
              <span className="num">{opened ? formatUsd(Number(opened.margin)) : "—"}</span>
            </div>
            <div className="row">
              <span>Fee, at most</span>
              <span className="num">{opened ? formatUsd(opened.fee) : "—"}</span>
            </div>
            <div className="row">
              <span>Price protection</span>
              <span className="num">{slippageText(Math.round(slippage * 10_000))}</span>
            </div>
          </div>
        </>
      ) : (
        <>
          <div className="trigger-field">
            <div className="order-card-head">
              <span className="eyebrow">Size, {m.base}</span>
              <span className="size-shares">
                {[25, 50, 75].map((pct) => {
                  const v = share(pct);
                  return (
                    <button key={pct} type="button" className={v !== null && part.trim() === v ? "pill pill-gold" : "pill"} disabled={v === null} onClick={() => v && setPart(v)}>
                      {pct}%
                    </button>
                  );
                })}
              </span>
            </div>
            <div className="trigger-line">
              <input className="num" inputMode="decimal" autoComplete="off" placeholder="0" aria-label={`Size to reduce by, ${m.base}`} value={part} onChange={(e) => setPart(e.target.value)} />
            </div>
          </div>
          <div className="rows margin-rows">
            <div className="row">
              <span>{p.long ? "Sells" : "Buys"}</span>
              <span className="num">{closing && fillAt !== null ? `${QTY.format(Number(closing.quantity))} ${m.base} · ${formatUsd(Number(closing.quantity) * fillAt)}` : "—"}</span>
            </div>
            <div className="row">
              <span>Size</span>
              <span className="num">
                {QTY.format(q)} → {closing ? QTY.format(Math.max(0, q - Number(closing.quantity))) : "—"} {m.base}
              </span>
            </div>
            <div className="row">
              <span>PnL, after fee</span>
              <span className={`num ${realised === null ? "" : realised >= 0 ? "up" : "down"}`}>{realised === null ? "—" : `≈ ${signedUsd(realised)}`}</span>
            </div>
            <div className="row">
              <span>Price protection</span>
              <span className="num">{slippageText(Math.round(slippage * 10_000))}</span>
            </div>
          </div>
        </>
      )}
      {problem && <p className="error">{problem}</p>}
      <button type="button" className="btn btn-gold" disabled={busy || held || !ready} onClick={() => (more ? opened && onIncrease(opened.quantity, lev) : closing && onReduce(closing.quantity))}>
        {busy ? "Checking…" : !ready ? (more ? "Enter an amount" : "Enter a size") : more ? "Review increase" : "Review reduce"}
      </button>
    </div>
  );
}

/** An order changed in place: a waiting one's trigger, a resting one's price, size and
 *  post-only. The host cancels it and places the new one in one transaction. The chain
 *  doesn't list whether an order was post-only, so that's picked again here. */
/** `held`: the price protection typed isn't one, so Review waits (without "Checking…"). */
function EditOrder({ market: m, order: o, busy, held, onSubmit }: { market: PerpMarket; order: OpenOrder; busy: boolean; held?: boolean; onSubmit: (change: { trigger?: string; price?: string; quantity?: string; postOnly?: boolean }) => void }) {
  const waiting = o.trigger !== undefined;
  const [trigger, setTrigger] = useState(waiting ? atTick(o.trigger!, m.minPriceTick) : "");
  const startPrice = o.exact?.price ?? atTick(o.price, m.minPriceTick);
  // What's left of it, as the chain wrote it: the floats' 1.1 − 0.8 is off the size step.
  const startSize = leftToFill(o);
  const [price, setPrice] = useState(startPrice);
  const [size, setSize] = useState(startSize);
  const [postOnly, setPostOnly] = useState(false);
  const quote = perpQuote(m.ticker);
  const same = waiting ? Number(trigger) === o.trigger : price.trim() === startPrice && size.trim() === startSize && !postOnly;
  const ready = !same && (waiting ? Number(trigger) > 0 : Number(price) > 0 && Number(size) > 0);
  const field = (label: string, unit: string, value: string, set: (v: string) => void) => (
    <label className="edit-field">
      <span className="eyebrow">{label}</span>
      <span className="edit-input">
        <input className="num" inputMode="decimal" autoComplete="off" value={value} onChange={(e) => set(e.target.value)} aria-label={`${label}, ${unit}`} />
        <span className="input-unit">{unit}</span>
      </span>
    </label>
  );
  return (
    <div className="edit-order">
      <div className={`edit-fields${waiting ? " single" : ""}`}>
        {waiting ? (
          field("Trigger", quote, trigger, setTrigger)
        ) : (
          <>
            {field("Price", quote, price, setPrice)}
            {field("Size", m.base, size, setSize)}
          </>
        )}
      </div>
      <div className="edit-foot">
        {!waiting && (
          <label className="check-row" title="It only rests on the book, as a maker: if it would fill at once, the chain refuses it.">
            <input type="checkbox" checked={postOnly} onChange={(e) => setPostOnly(e.target.checked)} />
            <span>Post only</span>
          </label>
        )}
        <button type="button" className="btn btn-gold" disabled={busy || held || !ready} onClick={() => onSubmit(waiting ? { trigger: trigger.trim() } : { price: price.trim(), quantity: size.trim(), ...(postOnly ? { postOnly: true } : {}) })}>
          {busy ? "Checking…" : "Review"}
        </button>
      </div>
    </div>
  );
}

/** Take profit and stop loss on a position: trigger prices, picked or typed, with the profit
 *  or loss each would close at. Prefilled with the ones waiting, which a new one replaces. */
function TriggerPanel({
  market: m,
  position: p,
  waiting,
  closes = [],
  slippage,
  busy,
  held,
  onSubmit,
  onCancel,
  onEdit,
}: {
  market: PerpMarket;
  position: { long: boolean; quantity: string; entryPrice: string; margin: string; cumulativeFundingEntry: string };
  waiting: (OpenOrder & { nonce: number })[];
  /** The position's plain closing limits: changed or cancelled here, as they aren't listed. */
  closes?: (OpenOrder & { nonce: number })[];
  onEdit?: (hash: string, change: { price?: string; quantity?: string; postOnly?: boolean }) => void;
  slippage: number;
  busy: boolean;
  /** The price protection typed isn't one: Review waits (without "Checking…"). */
  held?: boolean;
  onSubmit: (takes: TakeLevel[] | null, stop: string | null) => void;
  /** Cancels one of the position's take profits or stop losses waiting (they aren't in the
   *  open orders list). */
  onCancel: (hash: string) => void;
}) {
  const [editing, setEditing] = useState<string | null>(null);
  const kindOf = (o: OpenOrder) => triggerKind({ long: o.long, trigger: o.trigger! }, m.markPrice, Number(p.entryPrice));
  const q = Number(p.quantity);
  // The take profits already waiting, as levels: each the share of the position it closes.
  const wasTakes = useMemo<TakeLevel[]>(() => {
    const t = waiting.filter((o) => o.reduce && kindOf(o) === "take").sort((a, b) => (p.long ? a.trigger! - b.trigger! : b.trigger! - a.trigger!));
    if (t.length === 0) return [{ price: "", percent: 100 }];
    if (t.length === 1) return [{ price: atTick(t[0]!.trigger!, m.minPriceTick), percent: 100 }];
    return t.slice(0, MAX_TAKES).map((o) => ({ price: atTick(o.trigger!, m.minPriceTick), percent: Math.max(1, Math.min(100, Math.round((o.quantity / q) * 100))) }));
  }, [waiting]);
  const wasStop = waiting.find((o) => o.reduce && kindOf(o) === "stop")?.trigger;
  const [takes, setTakes] = useState<TakeLevel[]>(wasTakes);
  const [focus, setFocus] = useState(0);
  const [stop, setStop] = useState(() => (wasStop !== undefined ? atTick(wasStop, m.minPriceTick) : ""));
  const entry = Number(p.entryPrice);
  const margin = Number(p.margin);
  const quote = perpQuote(m.ticker);
  // The price at which closing makes (or loses) `share` of the margin, before the fee.
  const at = (share: number) => atTick(Math.max(m.minPriceTick, entry + ((p.long ? 1 : -1) * share * margin) / q), m.minPriceTick);
  const filled = takes.filter((t) => t.price.trim() !== "");
  const several = takes.length > 1;
  const changedTake = filled.length > 0 && JSON.stringify(takes.map((t) => [t.price.trim(), t.percent])) !== JSON.stringify(wasTakes.map((t) => [t.price, t.percent]));
  const changedStop = stop.trim() !== "" && stop.trim() !== (wasStop !== undefined ? atTick(wasStop, m.minPriceTick) : "");
  // Each level as the host will plan it: one closing all of it fills at market when it fires;
  // several rest at their own prices.
  const takeProblem = (() => {
    if (!changedTake) return null;
    if (several && filled.length < takes.length) return "Enter a price for each level, or remove it.";
    const parts = several ? splitQuantity(m, p.quantity, takes.map((t) => t.percent)) : [p.quantity];
    if ("problem" in parts) return parts.problem;
    for (const [i, t] of takes.entries()) {
      const plan = planTrigger(m, p, { take: true, trigger: t.price, slippage, quantity: parts[i]!, ...(several ? { limit: true } : {}) });
      if ("problem" in plan) return plan.problem;
    }
    return null;
  })();
  const stopPlan = changedStop ? planTrigger(m, p, { take: false, trigger: stop, slippage }) : null;
  const problem = takeProblem ?? (stopPlan && "problem" in stopPlan ? stopPlan.problem : null);
  const ready = (changedTake || changedStop) && !problem;
  const pnl = (v: string, share = 1) => {
    const price = Number(v);
    if (!(price > 0)) return null;
    return closePnl({ long: p.long, quantity: q * share, entryPrice: entry }, price, m.takerFee);
  };
  const takePnl = filled.length === 0 ? null : takes.reduce((sum, t) => sum + (pnl(t.price, several ? t.percent / 100 : 1) ?? 0), 0);
  const setLevel = (i: number, change: Partial<TakeLevel>) => setTakes(takes.map((t, j) => (j === i ? { ...t, ...change } : t)));
  const head = (label: string, v: number | null, kind: "take" | "stop", extra?: ReactNode) => (
    <div className="order-card-head">
      <span className="eyebrow">{label}</span>
      <span className="trigger-head-end">
        {extra}
        {v !== null && <span className={`meta num ${v >= 0 ? "up" : "down"}`} title={`If it fires, after the fee (mark ${p.long === (kind === "take") ? "at or over" : "at or under"} the price)`}>{signedUsd(v)}</span>}
      </span>
    </div>
  );
  const picks = (kind: string, shares: number[], set: (v: string) => void) => (
    <span className={`trigger-picks ${shares[0]! > 0 ? "up" : "down"}`} role="group" aria-label={`${kind} at a share of the margin`}>
      {shares.map((s) => (
        <button key={s} type="button" title={`${s > 0 ? "Makes" : "Loses"} ${Math.round(Math.abs(s) * 100)}% of the ${QTY.format(margin)} ${quote} margin`} onClick={() => set(at(s))}>
          {s > 0 ? "+" : ""}
          {Math.round(s * 100)}%
        </button>
      ))}
    </span>
  );
  // What's waiting now, each to cancel on its own: take profits first, each nearest the mark.
  const set = waiting
    .filter((o) => o.reduce)
    .map((o) => ({ o, take: kindOf(o) === "take" }))
    .sort((a, b) => Number(b.take) - Number(a.take) || Math.abs(a.o.trigger! - m.markPrice) - Math.abs(b.o.trigger! - m.markPrice));
  return (
    <div className="order-card trigger-panel">
      {set.length + closes.length > 0 && (
        <div className="trigger-field">
          <span className="eyebrow">Waiting</span>
          <div className="order-list">
            {closes.map((o) => (
              <Fragment key={o.hash}>
                <div className="order-row">
                  <button type="button" className="order-row-go" disabled={!onEdit} aria-expanded={editing === o.hash} title="Change this order" onClick={() => setEditing(editing === o.hash ? null : o.hash)}>
                    <OrderRow order={o} market={m} />
                  </button>
                  <button type="button" className="icon-btn order-row-cancel" aria-label={`Cancel this ${m.base} close`} title="Cancel" disabled={busy} onClick={() => onCancel(o.hash)}>
                    <CloseIcon size={16} />
                  </button>
                </div>
                {onEdit && editing === o.hash && (
                  <div className="order-row-edit">
                    <EditOrder market={m} order={o} busy={busy} {...(held !== undefined ? { held } : {})} onSubmit={(change) => onEdit(o.hash, change)} />
                  </div>
                )}
              </Fragment>
            ))}
            {set.map(({ o, take }) => (
              <div key={o.hash} className="order-row">
                <span className="order-row-go">
                  <OrderRow order={o} market={m} />
                </span>
                <button type="button" className="icon-btn order-row-cancel" aria-label={`Cancel this ${m.base} ${take ? "take profit" : "stop loss"}`} title="Cancel" disabled={busy} onClick={() => onCancel(o.hash)}>
                  <CloseIcon size={16} />
                </button>
              </div>
            ))}
          </div>
        </div>
      )}
      <div className="trigger-field">
        {head(
          several ? "Take profit levels" : "Take profit",
          takePnl,
          "take",
          takes.length < MAX_TAKES && (
            <button
              type="button"
              className="link trigger-add"
              onClick={() => {
                // Split what's there evenly: two levels 50/50, three 34/33/33.
                const n = takes.length + 1;
                const even = Math.floor(100 / n);
                setTakes([...takes.map((t, i) => ({ ...t, percent: i === 0 ? 100 - even * (n - 1) : even })), { price: "", percent: even }]);
                setFocus(takes.length);
              }}
            >
              + Level
            </button>
          ),
        )}
        {takes.map((t, i) => (
          <div key={i} className="trigger-line">
            <input className="num" inputMode="decimal" autoComplete="off" placeholder="Price" aria-label={several ? `Take profit ${i + 1} price` : "Take profit price"} value={t.price} onFocus={() => setFocus(i)} onChange={(e) => setLevel(i, { price: triggerAsTyped(e.target.value, planTrigger(m, p, { take: true, trigger: e.target.value, slippage }) as OrderProblem) })} onBlur={() => {
                const plan = t.price.trim() ? (planTrigger(m, p, { take: true, trigger: t.price, slippage }) as OrderProblem) : null;
                if (plan?.snapTo) setLevel(i, { price: plan.snapTo });
              }} />
            {several ? (
              <>
                <span className="trigger-share">
                  <input className="num" inputMode="numeric" autoComplete="off" aria-label={`Take profit ${i + 1} share of the position, percent`} value={String(t.percent)} onChange={(e) => setLevel(i, { percent: Math.min(100, Number(e.target.value.replace(/\D/g, "")) || 0) })} />
                  <span className="meta">%</span>
                </span>
                <button
                  type="button"
                  className="trigger-remove"
                  aria-label={`Remove take profit ${i + 1}`}
                  onClick={() => {
                    const rest = takes.filter((_, j) => j !== i);
                    setTakes(rest.length === 1 ? [{ ...rest[0]!, percent: 100 }] : rest);
                    setFocus(0);
                  }}
                >
                  ×
                </button>
              </>
            ) : (
              picks("Take profit", [0.25, 0.5, 1], (v) => setLevel(0, { price: v }))
            )}
          </div>
        ))}
        {several && picks(`Take profit ${focus + 1}`, [0.25, 0.5, 1], (v) => setLevel(Math.min(focus, takes.length - 1), { price: v }))}
      </div>
      <div className="trigger-field">
        {head("Stop loss", pnl(stop), "stop")}
        <div className="trigger-line">
          <input className="num" inputMode="decimal" autoComplete="off" placeholder="Price" aria-label="Stop loss price" value={stop} onChange={(e) => setStop(triggerAsTyped(e.target.value, planTrigger(m, p, { take: false, trigger: e.target.value, slippage }) as OrderProblem))} onBlur={() => stopPlan && "snapTo" in stopPlan && stopPlan.snapTo && setStop(stopPlan.snapTo)} />
          {picks("Stop loss", [-0.25, -0.5, -0.75], setStop)}
        </div>
      </div>
      {problem && <p className="error">{problem}</p>}
      {/* Levels behave unlike a single take profit: worth one line. */}
      {several && <p className="meta trigger-note">Each level rests at its own price once reached, and may not fill if the price turns back.</p>}
      <p className="meta trigger-note">Once reached, {several ? "the stop loss fills" : "it fills"} within your {slippageText(Math.round(slippage * 10_000))} price protection.</p>
      <button type="button" className="btn btn-gold" disabled={busy || held || !ready} onClick={() => onSubmit(changedTake ? takes.map((t) => ({ price: t.price.trim(), percent: several ? t.percent : 100 })) : null, changedStop ? stop.trim() : null)}>
        {busy ? "Checking…" : !changedTake && !changedStop ? "Set a price" : "Review TP / SL"}
      </button>
    </div>
  );
}

/** A take-profit level: its trigger price and the share of the position it closes. */
type TakeLevel = { price: string; percent: number };
/** The most take-profit levels a position gets at once, as the host allows. */
const MAX_TAKES = 3;

/** A price put on the market's tick, as the chain takes it: 23.4567 at 0.001 → "23.457". */
/** A chain quantity ("171.000000000000000000") as typed: no trailing zeros. */
function plainQuantity(q: string): string {
  return q.includes(".") ? q.replace(/\.?0+$/, "") : q;
}

function atTick(v: number, tick: number): string {
  if (!(tick > 0)) return String(v);
  const places = Math.max(0, -Math.floor(Math.log10(tick) + 1e-9));
  return (Math.round(v / tick) * tick).toFixed(Math.min(18, places));
}

const PCT2 = new Intl.NumberFormat("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 });
const FEE = new Intl.NumberFormat("en-US", { maximumFractionDigits: 4 });
/** "0.05%", "-0.005%" (a maker rebate), "0.0001%". */
function fee(f: number): string {
  return `${FEE.format(f * 100)}%`;
}

/** Prices to the market's tick: INJ's 0.0001 shows $6.1513, so levels a tick apart stay
 *  apart. */
export function tickPrice(tick: number): (v: number) => string {
  const places = tick > 0 ? Math.min(6, Math.max(2, Math.ceil(-Math.log10(tick) - 1e-9))) : 2;
  const f = new Intl.NumberFormat("en-US", { style: "currency", currency: "USD", minimumFractionDigits: places, maximumFractionDigits: places });
  return (v) => f.format(v);
}

const QTY = new Intl.NumberFormat("en-US", { maximumFractionDigits: 3 });

/** Asks above (lowest nearest the middle), the spread, bids below; each level's bar its share
 *  of the side's largest. */
function OrderBook({ book, spread, px }: { book: PerpBook | null; spread: number | null; px: (v: number) => string }) {
  if (!book) return <div className="skeleton" style={{ height: 200 }} />;
  if (book.bids.length === 0 && book.asks.length === 0) return <p className="empty">No orders in the book.</p>;
  // A level whose size shows as 0 (dust left at a price) says nothing.
  const shown = (l: { quantity: number }) => QTY.format(l.quantity) !== "0";
  const asks = book.asks.filter(shown);
  const bids = book.bids.filter(shown);
  const most = Math.max(...bids.map((l) => l.quantity), ...asks.map((l) => l.quantity), 1);
  const row = (side: "ask" | "bid") => (l: { price: number; quantity: number }) => (
    <div key={`${side}${l.price}`} className={`book-row ${side}`}>
      <span className="book-bar" style={{ width: `${(l.quantity / most) * 100}%` }} />
      <span className="num">{px(l.price)}</span>
      <span className="num">{QTY.format(l.quantity)}</span>
    </div>
  );
  return (
    <div className="book" role="table" aria-label="Order book">
      <div className="book-row head">
        <span>Price</span>
        <span>Size</span>
      </div>
      {[...asks].reverse().map(row("ask"))}
      <div className="book-spread">{spreadLabel(book, spread)}</div>
      {bids.map(row("bid"))}
    </div>
  );
}

/** The gap between a bid and an ask, as a percent of the price between them. */
function spreadPercent(bid: number, ask: number): number | null {
  const mid = (ask + bid) / 2;
  return mid > 0 && ask >= bid ? ((ask - bid) / mid) * 100 : null;
}

/** "Spread 0.06%": the market's own best prices, else the book's. */
function spreadLabel(book: PerpBook, spread: number | null): string {
  const ask = book.asks[0]?.price;
  const bid = book.bids[0]?.price;
  const pct = spread ?? (ask !== undefined && bid !== undefined ? spreadPercent(bid, ask) : null);
  if (pct === null) return "—";
  return `Spread ${pct < 0.01 ? "<0.01" : pct.toFixed(2)}%`;
}

/** What closing now would make or lose: through the book, after the taker fee. */
/** A position in view, as one card: its side and leverage; its PnL, large, and what closing now
 *  makes after the fee; a track from liquidation to past the mark, with entry and mark on it;
 *  then its size, margin and the funding not yet settled. */
function PositionHero({ position: p, market, book, exits = [], onExits }: { position: { long: boolean; quantity: string; entryPrice: string; margin: string; cumulativeFundingEntry: string; nonce: number }; market: PerpMarket; book: PerpBook | null; /** Its take profits and stop losses (exitsOf). */ exits?: readonly Exit[]; /** Opens the TP / SL sheet. */ onExits?: () => void }) {
  const q = Number(p.quantity);
  const entry = Number(p.entryPrice);
  const margin = Number(p.margin);
  const at = positionAt({ long: p.long, quantity: q, entryPrice: entry, margin }, market.markPrice, market.maintenanceMarginRatio);
  const liq = liquidationPrice(market, p);
  const owed = fundingOwed(market, { long: p.long, quantity: p.quantity, cumulativeFundingEntry: p.cumulativeFundingEntry }) ?? 0;
  const closing = q > 0 ? closePnl({ long: p.long, quantity: q, entryPrice: entry }, closePrice(market, book, p.long, q), market.takerFee) : null;
  const up = at.pnl >= 0;
  const mark = market.markPrice;
  const near = liq !== null && mark > 0 && (p.long ? mark - liq : liq - mark) / mark < LIQUIDATION_NEAR;
  const px = tickPrice(market.minPriceTick);
  // The track: liquidation at one end (the left for a long, the right for a short), a little
  // room past the furthest of entry, mark and a take profit at the other.
  const track = (() => {
    if (liq === null) return null;
    const out = [entry, mark, ...exits.map((e) => e.price).filter((x) => x > 0)];
    const far = p.long ? Math.max(...out) : Math.min(...out);
    const span = Math.abs(far - liq);
    if (!(span > 0)) return null;
    const lo = p.long ? liq : far - span * 0.15;
    const hi = p.long ? far + span * 0.15 : liq;
    const at = (x: number) => Math.min(100, Math.max(0, ((x - lo) / (hi - lo)) * 100));
    return { liq: at(liq), entry: at(entry), mark: at(mark), exits: exits.filter((e) => e.kind !== "close").map((e) => ({ kind: e.kind, at: at(e.price), hash: e.hash })) };
  })();
  const ends = track ? [
    { key: "liq", label: "Liquidation", value: px(liq!), at: track.liq, cls: near ? "near" : "liq" },
    { key: "entry", label: "Entry", value: px(entry), at: track.entry, cls: "" },
    { key: "mark", label: "Mark", value: px(mark), at: track.mark, cls: "" },
  ].sort((a, b) => a.at - b.at) : [];
  return (
    <section className="pos-hero">
      <div className="pos-hero-top">
        <span className={p.long ? "side long" : "side short"}>
          {p.long ? "Long" : "Short"} · {at.leverage ? `${at.leverage.toFixed(1)}×` : "—"}
        </span>
        {p.nonce > 0 && <span className="position-tag">{tradingShort(p.nonce)}</span>}
      </div>
      <div className="pos-hero-pnl">
        <span className={`num ${up ? "up" : "down"}`}>{Math.abs(at.pnl) < 0.01 ? "<$0.01" : signedUsd(at.pnl)}</span>
        <span className={`change-chip num ${up ? "up" : "down"}`}>
          {up ? "+" : "-"}
          {PCT2.format(Math.abs(at.pnlOnMargin) * 100)}%
        </span>
      </div>
      {closing !== null && (
        <span className="pos-hero-sub">
          <span className={`num ${closing >= 0 ? "up" : "down"}`}>{signedUsd(closing)}</span> if closed now, after the fee
        </span>
      )}
      {track && (
        <div className={p.long ? "pos-track" : "pos-track short"} aria-hidden="true">
          <div className="pos-track-line">
            <span className={`pos-track-run ${up ? "up" : "down"}`} style={{ left: `${Math.min(track.entry, track.mark)}%`, width: `${Math.abs(track.mark - track.entry)}%` }} />
            <span className={`pos-track-liq${near ? " near" : ""}`} style={{ left: `${track.liq}%` }} />
            {track.exits.map((e) => (
              <span key={e.hash} className={`pos-track-exit ${e.kind}`} style={{ left: `${e.at}%` }} />
            ))}
            <span className="pos-track-entry" style={{ left: `${track.entry}%` }} />
            <span className="pos-track-mark" style={{ left: `${track.mark}%` }} />
          </div>
          <div className="pos-track-labels">
            {ends.map((e) => (
              <span key={e.key} className={e.cls}>
                <span>{e.label}</span>
                <span className="num">{e.value}</span>
              </span>
            ))}
          </div>
        </div>
      )}
      <div className="pos-hero-facts">
        <span>
          <span>Size</span>
          <span className="num">
            {QTY.format(q)} {market.base}
          </span>
          <span className="num">{formatUsd(at.notional)}</span>
        </span>
        <span>
          <span>Margin</span>
          <span className="num">{formatUsd(margin)}</span>
          <span className="num">{track ? "" : liq === null ? "No liquidation" : `Liq. ${px(liq)}`}</span>
        </span>
        <span title="Funding since the position last changed. The chain settles it into the margin when the position next changes or closes.">
          <span>Funding</span>
          <span className={`num ${owed > 0 ? "down" : owed < 0 ? "up" : ""}`}>{Math.abs(owed) < 0.01 ? (owed === 0 ? formatUsd(0) : "<$0.01") : signedUsd(-owed)}</span>
          <span>{owed > 0 ? "paid, unsettled" : "unsettled"}</span>
        </span>
      </div>
      {exits.length > 0 &&
        (onExits ? (
          <button type="button" className="pos-hero-exits" aria-haspopup="dialog" title="Change or cancel" onClick={onExits}>
            <PositionExits exits={exits} market={market} />
            <ChevronRightIcon size={16} />
          </button>
        ) : (
          <span className="pos-hero-exits">
            <PositionExits exits={exits} market={market} />
          </span>
        ))}
    </section>
  );
}

/** A position, at the market's mark price when it's known: side, size, entry, mark, where
 *  liquidation starts, and its profit or loss. */
export function PositionCard({ position, market, tag, exits }: { position: { long: boolean; quantity: string; entryPrice: string; margin: string; marketId: string; cumulativeFundingEntry?: string }; market: PerpMarket | null | undefined; tag?: string; /** Its take profits and stop losses (exitsOf). */ exits?: Exit[] }) {
  // Funding since the position last changed, not yet taken from (or added to) its margin:
  // the chain settles it then. Shown as what it makes: paid is below zero.
  const owed = market && position.cumulativeFundingEntry !== undefined ? fundingOwed(market, { long: position.long, quantity: position.quantity, cumulativeFundingEntry: position.cumulativeFundingEntry }) : null;
  const q = Number(position.quantity);
  const entry = Number(position.entryPrice);
  const margin = Number(position.margin);
  const at = market ? positionAt({ long: position.long, quantity: q, entryPrice: entry, margin }, market.markPrice, market.maintenanceMarginRatio) : null;
  // Where liquidation starts, as the chain counts it: with the funding the position owes.
  const liquidation = market ? liquidationPrice(market, position) : null;
  const up = (at?.pnl ?? 0) >= 0;
  return (
    <div className="position">
      <div className="position-head">
        <span className="position-name">
          {market && <MarketMark market={market} small />}
          {market ? market.base : position.marketId.slice(0, 10)}
          <span className={position.long ? "side long" : "side short"}>{position.long ? "Long" : "Short"}</span>
          {at?.leverage && <span className="side lev">{at.leverage.toFixed(1)}×</span>}
          {tag && <span className="position-tag">{tag}</span>}
        </span>
        {at && (
          <span className={`position-pnl num ${up ? "up" : "down"}`}>
            {/* Under a cent either way: "<$0.01", not "+<$0.01". */}
            {Math.abs(at.pnl) < 0.01 ? "<$0.01" : `${up ? "+" : "-"}${formatUsd(Math.abs(at.pnl))}`} ({up ? "+" : "-"}
            {PCT2.format(Math.abs(at.pnlOnMargin) * 100)}%)
          </span>
        )}
      </div>
      <div className="position-grid">
        <span>
          <span>Size</span>
          <span className="num">
            {QTY.format(q)} {market?.base ?? ""}
          </span>
        </span>
        <span>
          <span>Entry</span>
          <span className="num">{usdPrice(entry)}</span>
        </span>
        <span>
          <span>Mark</span>
          <span className="num">{market ? usdPrice(market.markPrice) : "—"}</span>
        </span>
        <span>
          <span>Margin</span>
          <span className="num">{formatUsd(margin)}</span>
        </span>
        <span>
          <span>Liquidation</span>
          <span className="num">{at ? (liquidation ? usdPrice(liquidation) : "None") : "—"}</span>
        </span>
        <span>
          <span>Value</span>
          <span className="num">{at ? formatUsd(at.notional) : "—"}</span>
        </span>
      </div>
      {owed !== null && (
        <div className="position-funding" title="Funding since the position last changed. The chain settles it into the margin when the position next changes or closes.">
          <span>{owed > 0 ? "Funding paid, not settled" : "Funding earned, not settled"}</span>
          <span className={`num ${owed > 0 ? "down" : owed < 0 ? "up" : ""}`}>{Math.abs(owed) < 0.01 ? (owed === 0 ? formatUsd(0) : "<$0.01") : signedUsd(-owed)}</span>
        </div>
      )}
      {market && exits && exits.length > 0 && <PositionExits exits={exits} market={market} px={usdPrice} />}
    </div>
  );
}

/** A take profit, stop loss or plain closing order waiting on a position: what it is and the
 *  price it's at (the mark it fires at; a plain one's limit). */
export type Exit = { kind: "take" | "stop" | "close"; price: number; hash: string };

/** The orders that only close the position on `market` held in trading account `nonce`, as
 *  its exits, take profits first, each kind nearest the mark first. */
export function exitsOf(orders: readonly (OpenOrder & { nonce: number; market: string })[], nonce: number, market: PerpMarket, position: { long: boolean; entryPrice: string }): Exit[] {
  const entry = Number(position.entryPrice);
  const mine = orders.filter((o) => o.nonce === nonce && o.market === market.id && o.reduce && o.long !== position.long);
  const out: Exit[] = mine.map((o) => (o.trigger !== undefined ? { kind: triggerKind({ long: o.long, trigger: o.trigger }, market.markPrice, entry), price: o.trigger, hash: o.hash } : { kind: "close" as const, price: o.price, hash: o.hash }));
  const order = { take: 0, stop: 1, close: 2 } as const;
  return out.sort((a, b) => order[a.kind] - order[b.kind] || Math.abs(a.price - market.markPrice) - Math.abs(b.price - market.markPrice));
}

/** "TP $0.0600 · SL $0.1250": a position's exits, on one line under it, priced as the card
 *  around it prices (`px`; the market's tick by default). */
function PositionExits({ exits, market, px = tickPrice(market.minPriceTick) }: { exits: readonly Exit[]; market: PerpMarket; px?: (v: number) => string }) {
  const groups = (["take", "stop", "close"] as const).map((k) => [k, exits.filter((e) => e.kind === k)] as const).filter(([, xs]) => xs.length > 0);
  const label = { take: "TP", stop: "SL", close: "Close at" } as const;
  return (
    <span className="position-exits">
      {groups.map(([k, xs], i) => (
        <Fragment key={k}>
          {i > 0 && <span className="sep"> · </span>}
          <span className={k === "take" ? "up" : k === "stop" ? "down" : undefined}>
            {label[k]} <span className="num">{xs.map((e) => px(e.price)).join(", ")}</span>
          </span>
        </Fragment>
      ))}
    </span>
  );
}

/** One order waiting on a perp market, as a row of the Orders list: the market and what it
 *  would open (or, its position gone, close), and on a second line how and where. */
export function OrderRow({ order: o, market, account }: { order: OpenOrder & { nonce: number }; market: PerpMarket; /** Its trading account, named, when it isn't the default. */ account?: string }) {
  const px = tickPrice(market.minPriceTick);
  const qty = `${QTY.format(o.quantity - o.filled)} ${market.base}`;
  const opens = !o.reduce;
  // A reduce-only order closes the side it isn't: a buy closes a short.
  const title = opens ? `${market.base} ${o.long ? "long" : "short"}` : o.trigger !== undefined ? `${market.base} ${triggerKind({ long: o.long, trigger: o.trigger }, market.markPrice) === "take" ? "take profit" : "stop loss"}` : `Close ${market.base} ${o.long ? "short" : "long"}`;
  const tone = opens ? (o.long ? "up" : "down") : o.trigger !== undefined ? (triggerKind({ long: o.long, trigger: o.trigger }, market.markPrice) === "take" ? "up" : "down") : "";
  const mark = o.trigger !== undefined ? `mark ${o.trigger > market.markPrice ? "≥" : "≤"} ${px(o.trigger)}` : null;
  const how = opens ? (mark ? `Stop · ${mark} · ${qty}` : `Limit · ${qty} at ${px(o.price)}`) : mark ? `${mark.replace(/^m/, "M")} · ${o.long ? "buys" : "sells"} ${qty}` : `${qty} at ${px(o.price)}`;
  return (
    <>
      <MarketMark market={market} small />
      <span className="order-row-text">
        <span className="order-row-title">
          <span className={tone}>{title}</span>
          {account && <span className="order-row-account"> · {account}</span>}
        </span>
        <span className="order-row-how num">
          {how}
          {o.filled > 0 ? ` · ${QTY.format(o.filled)} filled` : ""}
        </span>
      </span>
    </>
  );
}

/** How near the mark liquidation is before a list row warns: 10%. */
const LIQUIDATION_NEAR = 0.1;

/** A position as one row of a list: market, side and leverage, where it liquidates (amber once
 *  that's near) and its full size; on the right what it's worth to its holder (margin and PnL:
 *  about what closing returns, before the fee, not the size leverage borrowed) and the PnL.
 *  The whole of it is on the market's own screen. `tag`: which trading account holds it, once
 *  several do. */
export function PositionRow({ position, market, tag, exits }: { position: { long: boolean; quantity: string; entryPrice: string; margin: string; marketId: string; cumulativeFundingEntry?: string }; market: PerpMarket | null | undefined; tag?: string; /** Its take profits and stop losses (exitsOf). */ exits?: Exit[] }) {
  const q = Number(position.quantity);
  const entry = Number(position.entryPrice);
  const at = market ? positionAt({ long: position.long, quantity: q, entryPrice: entry, margin: Number(position.margin) }, market.markPrice, market.maintenanceMarginRatio) : null;
  // Where liquidation starts, as the chain counts it (with funding owed), and how far the mark is.
  const liquidation = market ? liquidationPrice(market, position) : null;
  const near = market !== null && market !== undefined && liquidation !== null && market.markPrice > 0 && (position.long ? market.markPrice - liquidation : liquidation - market.markPrice) / market.markPrice < LIQUIDATION_NEAR;
  const up = (at?.pnl ?? 0) >= 0;
  const pnl = at ? (Math.abs(at.pnl) < 0.01 ? "<$0.01" : `${up ? "+" : "-"}${formatUsd(Math.abs(at.pnl))}`) : null;
  // Two parts, room for each: who and how much on top; the numbers that say how it stands
  // (its size, where it entered, where it liquidates) labelled underneath.
  return (
    <span className="position-row">
      <span className="position-row-top">
        {market ? <MarketMark market={market} small /> : <span className="mark sm" aria-hidden="true" />}
        <span className="position-row-main">
          <span className="position-row-base">{market ? market.base : position.marketId.slice(0, 10)}</span>
          <span className="position-row-tags">
            <span className={position.long ? "side long" : "side short"}>
              {position.long ? "Long" : "Short"}
              {at?.leverage ? ` ${at.leverage.toFixed(1)}×` : ""}
            </span>
            {tag && <span className="position-tag">{tag}</span>}
          </span>
        </span>
        <span className="position-row-end">
          <span className="num position-row-value" title="Margin and PnL: about what closing it returns, before the fee">{at ? formatUsd(Math.max(0, Number(position.margin) + at.pnl)) : "—"}</span>
          {at && (
            <span className={`num position-row-pnl ${up ? "up" : "down"}`}>
              {pnl} ({up ? "+" : "-"}
              {PCT2.format(Math.abs(at.pnlOnMargin) * 100)}%)
            </span>
          )}
        </span>
      </span>
      <span className="position-row-stats">
        <span>
          <span>Size</span>
          <span className="num">{at ? formatUsd(at.notional) : `${QTY.format(q)}`}</span>
        </span>
        <span>
          <span>Entry</span>
          <span className="num">{usdPrice(entry)}</span>
        </span>
        <span className={near ? "near" : undefined} title={near ? "The mark is within 10% of liquidation" : undefined}>
          <span>Liq.</span>
          <span className="num">{liquidation !== null ? usdPrice(liquidation) : at ? "None" : "—"}</span>
        </span>
      </span>
      {market && exits && exits.length > 0 && <PositionExits exits={exits} market={market} px={usdPrice} />}
    </span>
  );
}

const LEVERAGE_PRESETS = [1, 2, 5, 10, 20, 50];

/** An order's size typed in the quote token (the margin put in) or the market's base. */
type SizeUnit = "quote" | "base";
const UNIT_KEY = "choice_perp_size_unit";
function storedUnit(): SizeUnit {
  try {
    return localStorage.getItem(UNIT_KEY) === "base" ? "base" : "quote";
  } catch {
    return "quote";
  }
}
function storeUnit(u: SizeUnit) {
  try {
    if (u === "quote") localStorage.removeItem(UNIT_KEY);
    else localStorage.setItem(UNIT_KEY, u);
  } catch {
    // No page storage here: this popup only.
  }
}

/** The order ticket: long or short, a size in the market's base, and leverage. A market
 *  order from trading account `trading`: the default spends the balance's quote token, another
 *  what it has free. */
export function PerpOrderView({
  id,
  long: startLong,
  close,
  balances,
  trading,
  onTrading,
  onMove,
  onBack,
  onReview,
}: {
  id: string;
  long: boolean;
  /** A position's close, as a limit order: reduce-only, its size and a price filled in. */
  close?: LimitClose;
  balances: Balance[] | null;
  trading: number;
  onTrading: (n: number) => void;
  /** Move the quote token into the account trading. */
  onMove?: (p: { from: number; to: number; denom: string }) => void;
  onBack: () => void;
  /** `then`: a market order's take profit and stop loss, set once it has filled. */
  onReview: (r: SendReview, then?: { take?: string; stop?: string; slippage: number }) => void;
}) {
  const { value: markets, error: down } = useMarkets();
  const { value: inv } = useKept({ type: "inventory", part: "trading" });
  const { run, error, busy } = useRequest();
  const [long, setLong] = useState(startLong);
  /** A take profit and stop loss on what the order opens: trigger prices. */
  const [guard, setGuard] = useState(false);
  const [take, setTake] = useState("");
  const [stop, setStop] = useState("");
  const [size, setSize] = useState(close ? plainQuantity(close.quantity) : "");
  /** What the size is typed in: the quote token, as the margin put in (the default), or the
   *  market's base. Kept on this device. Reduce only is always in the base. */
  const [unitPicked, setUnitPicked] = useState<SizeUnit>(storedUnit);
  /** The margin typed, in the quote token, while sizing in it. */
  const [marginText, setMarginText] = useState("");
  const [leverage, setLeverage] = useState(2);
  /** The leverage as typed, while it is being typed ("4." on the way to "4.4"). */
  const [levText, setLevText] = useState<string | null>(null);
  /** Reduce only: an order that only shrinks the position on the other side, by the size. */
  const [reduce, setReduce] = useState(close !== undefined);
  const [protection, setProtectionNow] = useState(() => storedSlippage(id));
  const setProtection = (bps: number) => {
    setProtectionNow(bps);
    storeSlippage(id, bps);
  };
  /** The price protection typed isn't one: Review waits for it. */
  const [protectionBad, setProtectionBad] = useState(false);
  /** A limit order rests on the book at `price` until it fills or is cancelled; a stop-limit
   *  waits for the mark to reach `trigger` first. */
  const [kind, setKind] = useState<"market" | "limit" | "stop">(close ? "limit" : "market");
  const limit = kind !== "market";
  const stopping = kind === "stop";
  const [trigger, setTrigger] = useState("");
  const [price, setPrice] = useState(close?.price ?? "");
  const [postOnly, setPostOnly] = useState(false);
  const slippage = Number(protection) / 10_000;
  const market = markets?.find((m) => m.id === id) ?? null;
  const most = market ? maxLeverageOf(market) : 1;
  const lev = Math.min(Math.max(1, leverage), most);
  // The position held here, in the trading account in use: what reduce only shrinks (it must
  // be on the other side: a long is reduced by selling).
  const held = (inv?.subaccounts.find((s) => s.nonce === trading)?.positions ?? []).find((p) => p.marketId === id) ?? null;
  const against = held && held.long !== long ? held : null;
  // Nothing on the other side to shrink (none held, or one on this side): reduce only is off,
  // and can't be ticked.
  useEffect(() => {
    if (!against && inv) setReduce(false);
  }, [against, inv]);
  // A stop-limit is planned as a limit order placed when the mark is at its trigger, with room
  // for the mark to pass it: its margin is weighed there. The trigger can't be the mark itself.
  const triggerAt = Number(trigger);
  const unit: SizeUnit = reduce ? "base" : unitPicked;
  const planFor = (quantity: string) =>
    !market || !quantity || (limit && !price.trim()) || (stopping && !trigger.trim())
      ? null
      : stopping
        ? planStopLimit(market, { long, quantity, price: price.trim(), leverage: lev, trigger: trigger.trim() })
      : reduce && !against
        ? null
        : limit
          ? planLimit(market, { long, quantity, price: price.trim(), leverage: lev, postOnly }, reduce && against ? against : undefined)
          : reduce && against
            ? planClose(market, against, slippage, quantity)
            : planOpen(market, { long, quantity, leverage: lev, slippage });
  // Sized by margin: the size it buys, then, where the chain asks more margin than the
  // leverage does (near the most leverage), that much smaller, so the margin is what was typed.
  const byMargin = (() => {
    const typed = Number(marginText);
    if (unit !== "quote" || !market || !(typed > 0) || (limit && !(Number(price) > 0))) return null;
    const at = (margin: string) => quantityForMargin(market, { long, margin, leverage: lev, slippage, ...(limit ? { price: price.trim() } : {}) });
    const first = at(marginText.trim());
    const p = first && first !== "0" ? planFor(first) : null;
    return p && !("problem" in p) ? fitToMargin(market, first!, p.margin, marginText.trim()) : first;
  })();
  const quantity = unit === "quote" ? (byMargin ?? "") : size.trim();
  const entered = unit === "quote" ? marginText.trim() !== "" : size.trim() !== "";
  const plan = planFor(quantity);
  const problem = plan && "problem" in plan ? plan.problem : null;
  const ready = plan && !("problem" in plan) ? plan : null;
  const quote = market ? perpQuote(market.ticker) : "";
  // Balances not read yet: the host checks; read, a token not held is none of it.
  const balance = market && balances ? (balances.find((b) => b.denom === market.quoteDenom) ?? null) : null;
  // What the account trading has of the quote token to spend: the balance's for the default,
  // else what that trading account has free (none when it isn't in use yet).
  const free = trading === 0 ? (balance?.amount ?? (balances === null ? null : "0")) : inv && market ? (inv.subaccounts.find((s) => s.nonce === trading)?.deposits.find((d) => d.denom === market.quoteDenom)?.available ?? "0") : null;
  const short = !reduce && free !== null && ready !== null && BigInt(free) < ready.spend;
  const px = market ? tickPrice(market.minPriceTick) : usdPrice;
  // TP / SL: checked against the position the order opens, at its limit price or (a market
  // order) the book's best, which the review after the fill checks again at the real entry.
  const guarding = guard && !reduce;
  const entryAt = market ? (limit ? Number(price) : ((long ? market.ask : market.bid) ?? market.markPrice)) : 0;
  const opened = market && ready && guarding && entryAt > 0 ? { long, quantity: ready.quantity, entryPrice: atTick(entryAt, market.minPriceTick), margin: ready.margin, cumulativeFundingEntry: market.cumulativeFunding ?? "0" } : null;
  const triggerPlan = (v: string, isTake: boolean) => (market && opened && v.trim() ? planTrigger(market, opened, { take: isTake, trigger: v.trim(), slippage }) : null);
  const takePlan = triggerPlan(take, true);
  const stopPlan = triggerPlan(stop, false);
  // A limit's TP / SL go on the position it opens: one held here already has its own. And
  // the chain fires them on the mark alone, so they go on the far sides of the order's price.
  const heldHere = limit && guarding && held && held.long === long ? held : null;
  const guardProblem =
    (heldHere ? `This trading account already holds a ${heldHere.long ? "long" : "short"} here: set its TP / SL from the position.` : null) ??
    (limit && guarding && ready ? entryGuardProblem({ long, entry: ready.price, take: take.trim() || undefined, stop: stop.trim() || undefined }) : null) ??
    (takePlan && "problem" in takePlan ? takePlan.problem : null) ??
    (stopPlan && "problem" in stopPlan ? stopPlan.problem : null);
  const guardPnl = (v: string) => (market && opened && Number(v) > 0 ? closePnl({ long, quantity: Number(opened.quantity), entryPrice: entryAt }, Number(v), market.takerFee) : null);
  const guards = guarding ? { ...(take.trim() ? { take: take.trim() } : {}), ...(stop.trim() ? { stop: stop.trim() } : {}) } : {};

  async function submit(e: FormEvent) {
    e.preventDefault();
    if (!ready) return;
    if (guardProblem) return;
    const r = stopping
      ? await run({ type: "prepare_perp_limit", market: id, long, quantity, price: price.trim(), trigger: trigger.trim(), leverage: lev, ...(trading > 0 ? { nonce: trading } : {}) })
      : limit
      ? await run({ type: "prepare_perp_limit", market: id, long, quantity, price: price.trim(), ...(reduce ? { reduce: true } : { leverage: lev }), ...(postOnly ? { postOnly: true } : {}), ...(trading > 0 ? { nonce: trading } : {}), ...guards, ...(Object.keys(guards).length > 0 ? { slippage } : {}) })
      : reduce
      ? await run({ type: "prepare_perp_close", market: id, nonce: trading, slippage, quantity })
      : await run({ type: "prepare_perp_order", market: id, long, quantity, leverage: lev, slippage, ...(trading > 0 ? { nonce: trading } : {}) });
    // A market order's take profit and stop loss wait for its fill: the chain takes them
    // once there's a position.
    if (r) onReview(r, !limit && !reduce && Object.keys(guards).length > 0 ? { ...guards, slippage } : undefined);
  }

  /** Switch what the size is typed in, carrying over what's typed: the margin a size puts in,
   *  or the size a margin buys. */
  function switchUnit(next: SizeUnit) {
    if (next === unit || reduce) return;
    if (next === "base") setSize(quantity && quantity !== "0" ? quantity : "");
    else setMarginText(ready ? String(Math.floor(Number(ready.margin) * 100) / 100 || "") : "");
    setUnitPicked(next);
    storeUnit(next);
  }
  const marginMax = market && free !== null && !reduce ? mostMargin(market, BigInt(free), lev) : null;
  const sizeCard = market && (
            <section className="order-card order-size" aria-label="Size">
              <div className="order-card-head">
                <span className="eyebrow">{unit === "quote" ? "Margin" : limit ? `Size, ${market.base}` : "Size"}</span>
                <span className="unit-switch" role="group" aria-label="Size in">
                  {(["quote", "base"] as const).map((u) => (
                    <button key={u} type="button" className={unit === u ? "on" : ""} aria-pressed={unit === u} disabled={reduce && u === "quote"} title={u === "quote" ? `The ${quote} you put in, as margin` : `The size, in ${market.base}`} onClick={() => switchUnit(u)}>
                      {u === "quote" ? quote : market.base}
                    </button>
                  ))}
                </span>
              </div>
              <div className="order-size-line">
                {unit === "quote" ? (
                  <input
                    className={marginText.length > 12 ? "amount-input long" : "amount-input"}
                    inputMode="decimal"
                    autoComplete="off"
                    placeholder="0"
                    aria-label={`Margin in ${quote}`}
                    value={marginText}
                    onChange={(e) => setMarginText(e.target.value)}
                  />
                ) : (
                  <input
                    className={size.length > 12 ? "amount-input long" : "amount-input"}
                    inputMode="decimal"
                    autoComplete="off"
                    placeholder="0"
                    aria-label={`Size in ${market.base}`}
                    value={size}
                    onChange={(e) => setSize(e.target.value)}
                  />
                )}
              </div>
              <div className="order-size-foot">
                {/* In the other unit: the position a margin opens (the size the chain is sent),
                    or what a size is worth. */}
                <span className="meta num order-usd">
                  {unit === "quote"
                    ? ready
                      ? `${QTY.format(Number(ready.quantity))} ${market.base} · ${formatUsd(ready.notional)}`
                      : `${market.base} size at ${lev}×`
                    : `≈ ${formatUsd(Number(size) > 0 ? Number(size) * (limit && Number(price) > 0 ? Number(price) : market.markPrice) : 0)}`}
                </span>
                {reduce && against ? (
                  <button type="button" className="link order-max" onClick={() => setSize(plainQuantity(against.quantity))}>
                    Max {QTY.format(Number(against.quantity))}
                  </button>
                ) : unit === "quote" && marginMax !== null && Number(marginMax) > 0 ? (
                  <button type="button" className="link order-max" title={`All the ${quote} ${trading === 0 ? "in your balance" : "free here"}, less the fee`} onClick={() => setMarginText(marginMax)}>
                    Max {marginMax}
                  </button>
                ) : free !== null && !limit ? (
                  <span className="meta num">{trading === 0 ? <WalletAmount amount={free} decimals={market.quoteDecimals} /> : `${compactAmount(free.toString(), market.quoteDecimals)} free`}</span>
                ) : null}
              </div>
            </section>
  );

  return (
    <form style={{ height: "100%" }} onSubmit={(e) => void submit(e)}>
      <Screen
        top={
          <>
            <BackBar title={market ? (reduce ? `Reduce ${market.base} ${long ? "short" : "long"}` : `${long ? "Long" : "Short"} ${market.base}`) : "Order"} onBack={onBack} />
            {market && <TradingSwitch active={trading} onActive={onTrading} quote={{ denom: market.quoteDenom, symbol: perpQuote(market.ticker), balance }} />}
          </>
        }
        foot={
          <>
            {error && <Callout level="amber">{error}</Callout>}
            <button className={long ? "btn btn-long" : "btn btn-short"} type="submit" disabled={busy || !ready || short || guardProblem !== null || protectionBad}>
              {busy ? "Checking…" : reduce && !against ? `No ${long ? "short" : "long"} to reduce` : !entered ? (unit === "quote" ? "Enter an amount" : "Enter a size") : stopping && !trigger.trim() ? "Enter a trigger" : limit && !price.trim() ? "Enter a price" : short ? `Not enough ${quote}` : ready ? (stopping ? `Review stop ${long ? "buy" : "sell"}` : limit ? `Review limit ${long ? "buy" : "sell"}` : reduce ? `Review ${long ? "buy" : "sell"} to reduce` : `Review ${long ? "long" : "short"}`) : "Check the order"}
            </button>
          </>
        }
      >
        {down && <Callout level="amber">{down}</Callout>}
        {!market && !down && <div className="skeleton" style={{ height: 160 }} />}
        {market && (
          <>
            {/* Long in green, short in red: the side is never in doubt. */}
            <div className="side-toggle" role="group" aria-label="Side">
              <button type="button" className={long ? "on long" : ""} aria-pressed={long} onClick={() => setLong(true)}>
                Long
              </button>
              <button type="button" className={long ? "" : "on short"} aria-pressed={!long} onClick={() => setLong(false)}>
                Short
              </button>
            </div>
            {/* Market fills now against the book; limit rests at a price of your own. */}
            <div className="order-kind" role="group" aria-label="Order type">
              <button type="button" className={kind === "market" ? "on" : ""} aria-pressed={kind === "market"} onClick={() => setKind("market")}>
                Market
              </button>
              <button
                type="button"
                className={kind === "limit" ? "on" : ""}
                aria-pressed={kind === "limit"}
                onClick={() => {
                  setKind("limit");
                  if (!price.trim()) setPrice(atTick(market.markPrice, market.minPriceTick));
                }}
              >
                Limit
              </button>
              {/* Waits for the mark to reach a trigger, then rests at its price: opens on a
                  breakout or a dip. Not reduce-only, post-only or with TP / SL. */}
              <button
                type="button"
                className={stopping ? "on" : ""}
                aria-pressed={stopping}
                onClick={() => {
                  setKind("stop");
                  setReduce(false);
                  setPostOnly(false);
                  setGuard(false);
                }}
              >
                Stop limit
              </button>
            </div>
            {/* A limit's price and size one over the other, each the card's full width: a
                price or size of many digits stays whole. The ticket scrolls; Review stays. */}
            <div className={limit ? "order-stack" : "order-single"}>
            {stopping && (
              <section className="order-card order-price" aria-label="Trigger">
                <div className="order-card-head">
                  <span className="eyebrow">Trigger</span>
                  <span className="order-price-picks">
                    <button type="button" className="link" onClick={() => setTrigger(atTick(market.markPrice, market.minPriceTick))}>
                      Mark
                    </button>
                  </span>
                </div>
                <div className="order-size-line">
                  <input className="amount-input price-input" inputMode="decimal" autoComplete="off" placeholder="0" aria-label={`Trigger, the mark price in ${quote}`} value={trigger} onChange={(e) => setTrigger(e.target.value)} />
                </div>
                <div className="order-size-foot">
                  <span className="meta order-usd">{triggerAt > 0 && triggerAt !== market.markPrice ? `Mark ${triggerAt > market.markPrice ? "rises" : "falls"} to it` : "Mark price"}</span>
                </div>
              </section>
            )}
            {limit && (
              <section className="order-card order-price" aria-label="Price">
                <div className="order-card-head">
                  <span className="eyebrow">Price</span>
                  <span className="order-price-picks">
                    {(stopping
                      ? [["Trigger", triggerAt > 0 ? triggerAt : null]]
                      : [
                          ["Mark", market.markPrice],
                          [long ? "Bid" : "Ask", long ? market.bid : market.ask],
                        ]
                    ).map(([label, v]) =>
                      typeof v === "number" ? (
                        <button key={label as string} type="button" className="link" onClick={() => setPrice(atTick(v, market.minPriceTick))}>
                          {label}
                        </button>
                      ) : null,
                    )}
                  </span>
                </div>
                <div className="order-size-line">
                  <input className="amount-input price-input" inputMode="decimal" autoComplete="off" placeholder="0" aria-label={`Price in ${quote}`} value={price} onChange={(e) => setPrice(e.target.value)} />
                </div>
                <div className="order-size-foot">
                  <span className="meta order-usd">{`${quote}, ${long ? "or under" : "or over"}`}</span>
                </div>
              </section>
            )}
            {!stopping && sizeCard}
            </div>
            {stopping && sizeCard}
            {!stopping && (
            <div className="check-line">
            <label className="check-row" title={against ? "Only shrinks the position you hold: never opens or flips one." : held ? `You hold a ${held.long ? "long" : "short"}: ${held.long ? "Short" : "Long"} reduces it.` : `No ${market.base} position to reduce.`}>
              <input type="checkbox" checked={reduce && against !== null} disabled={!against} onChange={(e) => setReduce(e.target.checked)} />
              <span>Reduce only</span>
              {/* What it would shrink, or, with a position on this side, which side reduces it. */}
              <span className="meta num">
                {against
                  ? reduce
                    ? ""
                    : `You hold a ${against.long ? "long" : "short"}`
                  : held
                    ? `${held.long ? "Short" : "Long"} to reduce`
                    : ""}
              </span>
            </label>
            {limit && (
              <label className="check-row" title="It only rests on the book, as a maker: if it would fill at once, the chain refuses it.">
                <input type="checkbox" checked={postOnly} onChange={(e) => setPostOnly(e.target.checked)} />
                <span>Post only</span>
              </label>
            )}
            {/* A reduce-only order opens nothing to guard. */}
            <label className="check-row" title={reduce ? "A reduce-only order opens nothing for a take profit or stop loss." : "A take profit and stop loss on what this order opens."}>
              <input type="checkbox" checked={guard && !reduce} disabled={reduce} onChange={(e) => setGuard(e.target.checked)} />
              <span>TP / SL</span>
            </label>
            </div>
            )}
            {guarding && market && (
              <div className="order-pair trigger-pair">
                {(
                  [
                    ["take", "Take profit", take, setTake],
                    ["stop", "Stop loss", stop, setStop],
                  ] as const
                ).map(([kind, label, v, set]) => {
                  const pnl = guardPnl(v);
                  return (
                    <section key={kind} className="order-card" aria-label={label}>
                      <span className="eyebrow">{label}</span>
                      <span className="trigger-row">
                        <input className="trigger-input num" inputMode="decimal" autoComplete="off" placeholder={long === (kind === "take") ? "Above entry" : "Below entry"} aria-label={`${label} price`} value={v} onChange={(e) => set(triggerAsTyped(e.target.value, triggerPlan(e.target.value, kind === "take") as OrderProblem | null))} onBlur={() => {
                          const plan = kind === "take" ? takePlan : stopPlan;
                          if (plan && "snapTo" in plan && plan.snapTo) set(plan.snapTo);
                        }} />
                        {pnl !== null && <span className={`trigger-pnl num ${pnl >= 0 ? "up" : "down"}`}>{signedUsd(pnl)}</span>}
                      </span>
                    </section>
                  );
                })}
              </div>
            )}
            {(problem ?? guardProblem) && <p className="error">{problem ?? guardProblem}</p>}
            {short && onMove && (
              <button
                type="button"
                className="btn"
                onClick={() => {
                  // Into the balance: from the trading account with the most of it free.
                  const most = (inv?.subaccounts ?? [])
                    .filter((s) => s.nonce > 0)
                    .map((s) => ({ nonce: s.nonce, free: BigInt(s.deposits.find((d) => d.denom === market.quoteDenom)?.available ?? "0") }))
                    .sort((a, b) => (b.free > a.free ? 1 : b.free < a.free ? -1 : a.nonce - b.nonce))[0];
                  onMove({ from: trading === 0 ? (most?.nonce ?? 1) : 0, to: trading, denom: market.quoteDenom });
                }}
              >
                Move {quote} {trading === 0 ? "to your balance" : `to trading account ${trading}`}
              </button>
            )}
            {/* Reducing adds no margin, so there's no leverage to pick. */}
            {!reduce && (
              <section className="order-card" aria-label="Leverage">
                <div className="order-card-head">
                  <span className="eyebrow">Leverage</span>
                  {most > 1 ? (
                    // Any leverage, to a tenth: typed, slid or picked.
                    <span className="leverage-field">
                      <input
                        className="num"
                        inputMode="decimal"
                        aria-label="Leverage, typed"
                        value={levText ?? String(lev)}
                        onChange={(e) => {
                          const t = e.target.value.replace(/[^0-9.]/g, "");
                          const n = Number(t);
                          // Past the market's most: the field says the most, at once.
                          if (t && Number.isFinite(n) && n > most) {
                            setLevText(String(most));
                            setLeverage(most);
                            return;
                          }
                          setLevText(t);
                          if (t && Number.isFinite(n) && n >= 1) setLeverage(Math.round(n * 10) / 10);
                        }}
                        onBlur={() => setLevText(null)}
                      />
                      <span>×</span>
                    </span>
                  ) : (
                    <span className="num leverage-value">1× only</span>
                  )}
                </div>
                {/* A market that trades at 1× alone has nothing to pick. With TP / SL open, the
                    typed field alone (and for a stop-limit), so the ticket still fits. */}
                {most > 1 && !guarding && !stopping && (
                  <>
                    <input
                      className="leverage"
                      type="range"
                      min={1}
                      max={most}
                      step={0.1}
                      value={lev}
                      aria-label="Leverage"
                      onChange={(e) => {
                        setLevText(null);
                        setLeverage(Number(e.target.value));
                      }}
                    />
                    <div className="leverage-presets" role="group" aria-label="Leverage presets">
                      {/* The presets under the market's most, then Max: the most itself. */}
                      {[...LEVERAGE_PRESETS.filter((x) => x < most).map((x) => [x, `${x}×`] as const), [most, "Max"] as const].map(([x, label]) => (
                        <button
                          key={label}
                          type="button"
                          className={x === lev ? "on" : ""}
                          aria-pressed={x === lev}
                          title={label === "Max" ? `${most}×, the most this market allows` : undefined}
                          onClick={() => {
                            setLevText(null);
                            setLeverage(x);
                          }}
                        >
                          {label}
                        </button>
                      ))}
                    </div>
                  </>
                )}
              </section>
            )}
            <div className="well rows order-summary">
              {limit ? (
                <div className="row">
                  <span>Order value</span>
                  <span className="num">{ready ? formatUsd(ready.notional) : "—"}</span>
                </div>
              ) : (
                <div className="row">
                  <span>{long ? "Price, at most" : "Price, at least"}</span>
                  <span className="num">{ready ? `${px(Number(ready.price))} per ${market.base}` : "—"}</span>
                </div>
              )}
              <div className="row">
                <span>Margin</span>
                <span className="num">{reduce ? "None: it only reduces" : ready ? `${ready.margin} ${quote}` : "—"}</span>
              </div>
              {!reduce && ready && ready.leverage < lev * 0.95 && (
                <div className="row">
                  <span>Leverage you get</span>
                  <span className="num">{`${ready.leverage.toFixed(1)}×`}</span>
                </div>
              )}
              {/* With TP / SL open the fee waits for the review, so the ticket still fits. */}
              {!guarding && (
                <div className="row">
                  <span>{limit ? "Fee, held at most" : "Fee, at most"}</span>
                  <span className="num">{ready ? formatUsd(ready.fee) : "—"}</span>
                </div>
              )}
              {!reduce && (
                <div className="row">
                  <span>Liquidation near</span>
                  <span className="num">{ready?.liquidation ? px(ready.liquidation) : "—"}</span>
                </div>
              )}
            </div>
            {limit ? (
              <p className="meta order-note">
                {guarding
                  ? "Rests on the book until it fills or you cancel it. A TP / SL the mark reaches before it fills is dropped. Cancelling the order cancels them too."
                  : stopping
                    ? "When the mark reaches the trigger, it rests at its price until it fills or you cancel it. Its margin and fee are held from now, with room for the mark to pass the trigger."
                    : `Rests on the book until it fills or you cancel it.${reduce ? "" : " Its margin and fee are held meanwhile."}`}
              </p>
            ) : null}
            {/* A limit order's TP / SL carry it too. */}
            {limit && guarding && (
              <PriceProtection
                value={protection}
                onChange={setProtection}
                onBad={setProtectionBad}
                note={`The TP / SL fill no worse than ${slippageText(protection)} past their trigger, or not at all.`}
              />
            )}
            {limit ? null : (
            <PriceProtection
              value={protection}
              onChange={setProtection}
              onBad={setProtectionBad}
              note={`Fills no worse than ${slippageText(protection)} past the best ${long ? "ask" : "bid"}, or not at all.${guarding ? " TP / SL are set once it fills." : ""}`}
            />
            )}
          </>
        )}
      </Screen>
    </form>
  );
}
