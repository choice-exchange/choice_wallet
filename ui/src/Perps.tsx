// Perps: the INJ orderbook's perpetual markets, read from the chain. A list to search (the most
// traded first, each with its day's move), and a market's screen with its mark price, the past
// day, funding, fees, book and the account's position there.
//
// Trading: a market order (long or short, a size and leverage) from the trading account picked
// to trade from (the default trades from the balance; another from its own funds), and closing
// a position. The ticket previews the order as `planOpen` works it out; the host works it out
// again from the chain before the vault builds and grades it.

import { closePnl, closePrice, formatUnits, maxLeverageOf, perpQuote, planOpen, positionAt, type PerpBook, type PerpMarket } from "@choice-wallet/chain";
import { useEffect, useMemo, useState, type FormEvent, type ReactNode } from "react";

import { useBackend } from "./backend";
import { BackIcon } from "./icons";
import { useKept } from "./kept";
import { BackBar, Callout, formatUsd, Screen, Segmented, signedUsd } from "./kit";
import type { Balance, SendReview } from "./protocol";
import { useRequest } from "./request";
import { usdPrice } from "./PriceChart";
import { marketLogo } from "./marketLogos";
import { TokenMark } from "./TokenMark";
import { TradingSwitch } from "./Trading";
import { readable } from "./positions";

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

const PCT_DAY = new Intl.NumberFormat("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 });
/** "+1.68%", "−11.52%", "0.00%". */
function dayText(f: number): string {
  const n = PCT_DAY.format(Math.abs(f) * 100);
  return n === "0.00" ? "0.00%" : `${f > 0 ? "+" : "−"}${n}%`;
}
function dayDir(f: number): "up" | "down" | "" {
  return PCT_DAY.format(Math.abs(f) * 100) === "0.00" ? "" : f > 0 ? "up" : "down";
}
const VOLUME = new Intl.NumberFormat("en-US", { style: "currency", currency: "USD", notation: "compact", maximumFractionDigits: 2 });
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

/** How far past the book an order's worst price may go: 1% unless the user picks more (the
 *  host takes up to 5%). Basis points, as the picker keeps them. */
type Slippage = "100" | "200" | "500";
const SLIPPAGES: readonly (readonly [Slippage, string])[] = [
  ["100", "1%"],
  ["200", "2%"],
  ["500", "5%"],
];

/** The slippage picker, as the swap screen has it. */
function PriceProtection({ value, onChange, note }: { value: Slippage; onChange: (v: Slippage) => void; note: string }) {
  return (
    <details className="advanced">
      <summary>Price protection: {Number(value) / 100}%</summary>
      <div className="advanced-body">
        <span className="eyebrow">Price protection (slippage)</span>
        <Segmented label="Slippage" options={SLIPPAGES} value={value} onChange={onChange} />
        <span className="meta">{note}</span>
      </div>
    </details>
  );
}

/** The markets, kept fresh while the screen is open. The host answers at once with the list
 *  it keeps (up to a few minutes old) and reads it again behind that, so the first ask again
 *  comes soon. */
export function useMarkets() {
  const kept = useKept({ type: "perp_markets" });
  useEffect(() => {
    const soon = setTimeout(() => void kept.reload(), FIRST_REFRESH_MS);
    const t = setInterval(() => document.visibilityState === "visible" && void kept.reload(), REFRESH_MS);
    return () => {
      clearTimeout(soon);
      clearInterval(t);
    };
  }, []);
  return kept;
}

/** After the first answer (perhaps the host's kept list), how soon the markets are asked again. */
const FIRST_REFRESH_MS = 4_000;

/** The Perps tab: every active market, searchable, the most traded first. */
export function PerpsView({ tabs, onMarket, trading, onTrading, onMove }: { tabs: ReactNode; onMarket: (id: string) => void; trading: number; onTrading: (n: number) => void; onMove?: (to: number) => void }) {
  const { value: markets, error } = useMarkets();
  const [find, setFind] = useState("");
  const [sort, setSort] = useState<{ key: SortKey; desc: boolean }>({ key: "volume", desc: true });
  const shown = useMemo(() => {
    const q = find.trim().toUpperCase();
    const rank = (m: PerpMarket) => {
      const i = FIRST.indexOf(m.base);
      return i < 0 ? FIRST.length : i;
    };
    // By the column picked (the most traded first unless another is); a market without the
    // figure goes last either way, then FIRST's order.
    const by = (m: PerpMarket): number | null => (sort.key === "price" ? m.markPrice : sort.key === "change" ? (m.day?.change ?? null) : sort.key === "trades" ? (m.activity?.trades ?? null) : sort.key === "volume" ? volumeOf(m) : null);
    const cmp = (a: PerpMarket, b: PerpMarket) => {
      if (sort.key === "market") return (sort.desc ? -1 : 1) * a.base.localeCompare(b.base);
      const x = by(a);
      const y = by(b);
      if (x === null || y === null) return x === y ? 0 : x === null ? 1 : -1;
      return sort.desc ? y - x : x - y;
    };
    return (markets ?? []).filter((m) => !q || m.ticker.toUpperCase().includes(q)).sort((a, b) => cmp(a, b) || rank(a) - rank(b) || a.ticker.localeCompare(b.ticker));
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
          {head("market", find.trim() ? `${shown.length} of ${markets.length} markets` : `${markets.length} markets`)}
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
            <span className="col-num">{volumeOf(m) === null ? "–" : VOLUME.format(volumeOf(m)!)}</span>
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

/** One market: its mark price, funding, fees, book, and the account's position there. */
export function PerpMarketView({ id, canSign, onBack, onOrder, onReview }: { id: string; canSign: boolean; onBack: () => void; onOrder: (long: boolean) => void; onReview: (r: SendReview) => void }) {
  const backend = useBackend();
  const { run, error: closing, busy } = useRequest();
  const { value: markets, error } = useMarkets();
  const { value: inv } = useKept({ type: "inventory", part: "trading" });
  const [book, setBook] = useState<PerpBook | null>(null);
  const [now, setNow] = useState(Date.now());
  const [slippage, setSlippage] = useState<Slippage>("100");
  const market = markets?.find((m) => m.id === id) ?? null;

  useEffect(() => {
    let live = true;
    const read = () =>
      void backend.send({ type: "perp_book", market: id }).then((r) => {
        if (live && r.ok) setBook(r.result);
      });
    read();
    const t = setInterval(() => document.visibilityState === "visible" && read(), REFRESH_MS);
    const tick = setInterval(() => setNow(Date.now()), 1000);
    return () => {
      live = false;
      clearInterval(t);
      clearInterval(tick);
    };
  }, [id]);

  const mine = inv?.subaccounts.flatMap((s) => s.positions.filter((p) => p.marketId === id).map((p) => ({ ...p, nonce: s.nonce }))) ?? [];
  const spread = market?.bid && market.ask ? market.ask - market.bid : null;
  const px = market ? tickPrice(market.minPriceTick) : usdPrice;
  async function close(nonce: number) {
    const r = await run({ type: "prepare_perp_close", market: id, nonce, slippage: Number(slippage) / 10_000 });
    if (r) onReview(r);
  }
  return (
    <Screen
      foot={
        canSign && market ? (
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
        </>
      }
    >
      {error && <Callout level="amber">{error}</Callout>}
      {!market && !error && <div className="skeleton" style={{ height: 120 }} />}
      {market && (
        <>
          <div className="price-head">
            <div className="price-figure num">{px(market.markPrice)}</div>
            <div className="price-label meta">
              Mark price
              {market.day && (
                <>
                  {" · "}
                  <span className={`num ${dayDir(market.day.change)}`}>{dayText(market.day.change)}</span> 24h
                </>
              )}
            </div>
          </div>
          <div className="facts">
            {market.day && (
              <>
                <div className="fact">
                  <span>24h high · low</span>
                  <span className="num">
                    {px(market.day.high)} · {px(market.day.low)}
                  </span>
                </div>
                <div className="fact">
                  <span>24h volume</span>
                  <span className="num">{VOLUME.format(market.day.volume)}</span>
                </div>
              </>
            )}
            <div className="fact">
              <span>Bid · Ask</span>
              <span className="num">
                {market.bid !== null && market.ask !== null ? `${px(market.bid)} · ${px(market.ask)}` : "No orders"}
              </span>
            </div>
            {market.funding !== null && (
              <div className="fact">
                <span>Funding, next hour</span>
                <span className="num">
                  <span className={market.funding > 0 ? "up" : market.funding < 0 ? "down" : ""}>{fundingText(market.funding)}</span>
                  <span className="fact-dim"> in {countdown(market.nextFunding, now)}</span>
                </span>
              </div>
            )}
            <div className="fact">
              <span>Fees, maker · taker</span>
              <span className="num">
                {fee(market.makerFee)} · {fee(market.takerFee)}
              </span>
            </div>
            <div className="fact">
              <span>Smallest order</span>
              <span className="num">
                {market.minQuantityTick} {market.base} · {formatUsd(market.minNotional)}
              </span>
            </div>
          </div>
          {market.funding !== null && <p className="meta token-note">{market.funding >= 0 ? "Longs pay shorts" : "Shorts pay longs"} at the next funding, if prices hold. An estimate from the chain.</p>}

          {mine.length > 0 && (
            <>
              <h2 className="token-section">Your position</h2>
              {closing && <Callout level="red">{closing}</Callout>}
              {mine.map((p) => (
                <div key={`${p.nonce}`} className="position-with-close">
                  <PositionCard position={p} market={market} />
                  <CloseEstimate position={p} market={market} book={book} />
                  {canSign && (
                    <button type="button" className="btn" disabled={busy} onClick={() => void close(p.nonce)}>
                      {busy ? "Checking…" : `Close ${p.long ? "long" : "short"}${p.nonce === 0 ? "" : ` (trading account ${p.nonce})`}`}
                    </button>
                  )}
                </div>
              ))}
              {canSign && (
                <PriceProtection
                  value={slippage}
                  onChange={setSlippage}
                  note="A close fills against the book at no worse than this past the best price, and never past where the chain lets a losing position close. In a thin or fast market, more lets it fill."
                />
              )}
            </>
          )}

          <h2 className="token-section">Order book</h2>
          <OrderBook book={book} spread={spread} px={px} />
          <p className="footnote">Orders fill at once against the book. Positions opened elsewhere show here and under Positions.</p>
        </>
      )}
    </Screen>
  );
}

const PCT2 = new Intl.NumberFormat("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 });
const FEE = new Intl.NumberFormat("en-US", { maximumFractionDigits: 4 });
/** "0.05%", "-0.005%" (a maker rebate), "0.0001%". */
function fee(f: number): string {
  return `${FEE.format(f * 100)}%`;
}

/** Prices to the market's tick: INJ's 0.0001 shows $6.1513, so levels a tick apart stay
 *  apart. */
function tickPrice(tick: number): (v: number) => string {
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
  const most = Math.max(...book.bids.map((l) => l.quantity), ...book.asks.map((l) => l.quantity), 1);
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
      {[...book.asks].reverse().map(row("ask"))}
      <div className="book-spread">{spread !== null ? `Spread ${px(spread)}` : "—"}</div>
      {book.bids.map(row("bid"))}
    </div>
  );
}

/** What closing now would make or lose: through the book, after the taker fee. */
function CloseEstimate({ position: p, market, book }: { position: { long: boolean; quantity: string; entryPrice: string }; market: PerpMarket; book: PerpBook | null }) {
  const q = Number(p.quantity);
  if (!(q > 0)) return null;
  const at = closePrice(market, book, p.long, q);
  const v = closePnl({ long: p.long, quantity: q, entryPrice: Number(p.entryPrice) }, at, market.takerFee);
  return (
    <div className="close-estimate">
      <span>If closed now, after fee</span>
      <span className={`num ${v >= 0 ? "up" : "down"}`}>{signedUsd(v)}</span>
    </div>
  );
}

/** A position, at the market's mark price when it's known: side, size, entry, mark, where
 *  liquidation starts, and its profit or loss. */
export function PositionCard({ position, market }: { position: { long: boolean; quantity: string; entryPrice: string; margin: string; marketId: string }; market: PerpMarket | null | undefined }) {
  const q = Number(position.quantity);
  const entry = Number(position.entryPrice);
  const margin = Number(position.margin);
  const at = market ? positionAt({ long: position.long, quantity: q, entryPrice: entry, margin }, market.markPrice, market.maintenanceMarginRatio) : null;
  const up = (at?.pnl ?? 0) >= 0;
  return (
    <div className="position">
      <div className="position-head">
        <span className="position-name">
          {market && <MarketMark market={market} small />}
          {market ? market.base : position.marketId.slice(0, 10)}
          <span className={position.long ? "side long" : "side short"}>{position.long ? "Long" : "Short"}</span>
          {at?.leverage && <span className="side lev">{at.leverage.toFixed(1)}×</span>}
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
          <span className="num">{at ? (at.liquidation ? usdPrice(at.liquidation) : "None") : "—"}</span>
        </span>
        <span>
          <span>Value</span>
          <span className="num">{at ? formatUsd(at.notional) : "—"}</span>
        </span>
      </div>
    </div>
  );
}

const LEVERAGE_PRESETS = [1, 2, 5, 10, 20, 50];

/** The order ticket: long or short, a size in the market's base, and leverage. A market
 *  order from trading account `trading`: the default spends the balance's quote token, another
 *  what it has free. */
export function PerpOrderView({
  id,
  long: startLong,
  balances,
  trading,
  onTrading,
  onMove,
  onBack,
  onReview,
}: {
  id: string;
  long: boolean;
  balances: Balance[] | null;
  trading: number;
  onTrading: (n: number) => void;
  /** Move the quote token into the account trading. */
  onMove?: (p: { from: number; to: number; denom: string }) => void;
  onBack: () => void;
  onReview: (r: SendReview) => void;
}) {
  const { value: markets, error: down } = useMarkets();
  const { value: inv } = useKept({ type: "inventory", part: "trading" });
  const { run, error, busy } = useRequest();
  const [long, setLong] = useState(startLong);
  const [size, setSize] = useState("");
  const [leverage, setLeverage] = useState(2);
  const [protection, setProtection] = useState<Slippage>("100");
  const slippage = Number(protection) / 10_000;
  const market = markets?.find((m) => m.id === id) ?? null;
  const most = market ? maxLeverageOf(market) : 1;
  const lev = Math.min(leverage, most);
  const plan = market && size.trim() ? planOpen(market, { long, quantity: size.trim(), leverage: lev, slippage }) : null;
  const problem = plan && "problem" in plan ? plan.problem : null;
  const ready = plan && !("problem" in plan) ? plan : null;
  const quote = market ? perpQuote(market.ticker) : "";
  // Balances not read yet: the host checks; read, a token not held is none of it.
  const balance = market && balances ? (balances.find((b) => b.denom === market.quoteDenom) ?? null) : null;
  // What the account trading has of the quote token to spend: the balance's for the default,
  // else what that trading account has free (none when it isn't in use yet).
  const free = trading === 0 ? (balance?.amount ?? (balances === null ? null : "0")) : inv && market ? (inv.subaccounts.find((s) => s.nonce === trading)?.deposits.find((d) => d.denom === market.quoteDenom)?.available ?? "0") : null;
  const short = free !== null && ready !== null && BigInt(free) < ready.spend;
  const px = market ? tickPrice(market.minPriceTick) : usdPrice;

  async function submit(e: FormEvent) {
    e.preventDefault();
    if (!ready) return;
    const r = await run({ type: "prepare_perp_order", market: id, long, quantity: size.trim(), leverage: lev, slippage, ...(trading > 0 ? { nonce: trading } : {}) });
    if (r) onReview(r);
  }

  return (
    <form style={{ height: "100%" }} onSubmit={(e) => void submit(e)}>
      <Screen
        top={
          <>
            <BackBar title={market ? `${long ? "Long" : "Short"} ${market.base}` : "Order"} onBack={onBack} />
            {market && <TradingSwitch active={trading} onActive={onTrading} quote={{ denom: market.quoteDenom, symbol: perpQuote(market.ticker), balance }} />}
          </>
        }
        foot={
          <>
            {error && <Callout level="amber">{error}</Callout>}
            <button className={long ? "btn btn-long" : "btn btn-short"} type="submit" disabled={busy || !ready || short}>
              {busy ? "Checking…" : !size.trim() ? "Enter a size" : short ? `Not enough ${quote}` : ready ? `Review ${long ? "long" : "short"}` : "Check the order"}
            </button>
          </>
        }
      >
        {down && <Callout level="amber">{down}</Callout>}
        {!market && !down && <div className="skeleton" style={{ height: 160 }} />}
        {market && (
          <>
            <Segmented
              label="Side"
              options={[
                ["long", "Long"],
                ["short", "Short"],
              ]}
              value={long ? "long" : "short"}
              onChange={(v) => setLong(v === "long")}
            />
            <section className="send-amount" aria-label="Size">
              <span className="token-chip plain">
                <MarketMark market={market} small />
                {market.base}
              </span>
              <input
                className={size.length > 12 ? "amount-input long" : "amount-input"}
                inputMode="decimal"
                autoComplete="off"
                placeholder="0"
                aria-label={`Size in ${market.base}`}
                value={size}
                onChange={(e) => setSize(e.target.value)}
              />
              <div className="meta num send-usd">{Number(size) > 0 ? `≈ ${formatUsd(Number(size) * market.markPrice)}` : ""}</div>
              <div className="send-balance">
                <span className="meta num">
                  {free === null ? "" : trading === 0 ? `Balance ${formatUnits(free, market.quoteDecimals)} ${quote}` : `Trading account ${trading}: ${readable(free, market.quoteDecimals)} ${quote} free`}
                </span>
              </div>
            </section>
            {problem && <p className="error">{problem}</p>}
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
            <div className="field">
              <div className="leverage-head">
                <span className="eyebrow">Leverage</span>
                <span className="num leverage-value">{lev}×</span>
              </div>
              <input className="leverage" type="range" min={1} max={most} step={1} value={lev} aria-label="Leverage" onChange={(e) => setLeverage(Number(e.target.value))} />
              <div className="pill-tabs" role="group" aria-label="Leverage presets">
                {LEVERAGE_PRESETS.filter((x) => x <= most).map((x) => (
                  <button key={x} type="button" className={x === lev ? "pill pill-gold" : "pill"} onClick={() => setLeverage(x)}>
                    {x}×
                  </button>
                ))}
              </div>
            </div>
            <div className="well rows">
              <div className="row">
                <span>{long ? "Price, at most" : "Price, at least"}</span>
                <span className="num">{ready ? `${px(Number(ready.price))} per ${market.base}` : "—"}</span>
              </div>
              <div className="row">
                <span>Margin</span>
                <span className="num">{ready ? `${ready.margin} ${quote}` : "—"}</span>
              </div>
              {ready && ready.leverage < lev * 0.95 && (
                <div className="row">
                  <span>Leverage you get</span>
                  <span className="num">{`${ready.leverage.toFixed(1)}×`}</span>
                </div>
              )}
              <div className="row">
                <span>Fee, at most</span>
                <span className="num">{ready ? formatUsd(ready.fee) : "—"}</span>
              </div>
              <div className="row">
                <span>Liquidation near</span>
                <span className="num">{ready?.liquidation ? px(ready.liquidation) : "—"}</span>
              </div>
            </div>
            <p className="meta token-note">
              A market order: it fills at once against the book, at no worse than {Number(protection) / 100}% past the best {long ? "ask" : "bid"}. Margin comes from {trading === 0 ? `your ${quote} balance` : `trading account ${trading}'s ${quote}`}.
            </p>
            <PriceProtection value={protection} onChange={setProtection} note="If the book moves past this before it fills, the order fills less or not at all and only the network fee is spent. More lets it fill at a worse price." />
          </>
        )}
      </Screen>
    </form>
  );
}
