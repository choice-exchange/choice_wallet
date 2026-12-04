// Perps: the INJ orderbook's perpetual markets, read from the chain. A list to search (the most
// traded first, each with its day's move), and a market's screen with its mark price, the past
// day, funding, fees, book and the account's position there.
// Read only for now: trading from the wallet comes with the vault's derivative orders.

import { positionAt, type PerpBook, type PerpMarket } from "@choice-wallet/chain";
import { useEffect, useMemo, useState, type ReactNode } from "react";

import { useBackend } from "./backend";
import { BackIcon } from "./icons";
import { useKept } from "./kept";
import { Callout, formatUsd, Screen } from "./kit";
import { usdPrice } from "./PriceChart";
import { marketLogo } from "./marketLogos";
import { TokenMark } from "./TokenMark";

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

function maxLeverage(m: PerpMarket): string {
  // 1 / 0.019231 is 51.9997: the chain rounds its ratios, so near a whole number counts as it.
  return `${Math.floor(1 / m.initialMarginRatio + 0.01)}×`;
}

/** The markets, kept fresh while the screen is open. */
function useMarkets() {
  const kept = useKept({ type: "perp_markets" });
  useEffect(() => {
    const t = setInterval(() => document.visibilityState === "visible" && void kept.reload(), REFRESH_MS);
    return () => clearInterval(t);
  }, []);
  return kept;
}

/** The Perps tab: every active market, searchable, the most traded first. */
export function PerpsView({ tabs, onMarket }: { tabs: ReactNode; onMarket: (id: string) => void }) {
  const { value: markets, error } = useMarkets();
  const [find, setFind] = useState("");
  const shown = useMemo(() => {
    const q = find.trim().toUpperCase();
    const rank = (m: PerpMarket) => {
      const i = FIRST.indexOf(m.base);
      return i < 0 ? FIRST.length : i;
    };
    // The most traded first, by the past day's turnover; those without one after, in FIRST's order.
    const traded = (m: PerpMarket) => m.day?.volume ?? -1;
    return (markets ?? []).filter((m) => !q || m.ticker.toUpperCase().includes(q)).sort((a, b) => traded(b) - traded(a) || rank(a) - rank(b) || a.ticker.localeCompare(b.ticker));
  }, [markets, find]);
  return (
    <Screen tabs={tabs} top={<span className="title">Perps</span>}>
      <input className="input" type="search" placeholder="Search markets" aria-label="Search markets" autoComplete="off" spellCheck={false} value={find} onChange={(e) => setFind(e.target.value)} />
      {error && <Callout level="amber">{error}</Callout>}
      {!markets && !error && [0, 1, 2, 3].map((i) => <div key={i} className="skeleton" style={{ height: 60 }} />)}
      {markets && (
        <div className="section-head">
          <span className="eyebrow">{find.trim() ? `${shown.length} of ${markets.length} markets` : `${markets.length} markets`}</span>
          <span className="eyebrow">Price · 24h</span>
        </div>
      )}
      <div className="token-list">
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
              {m.day && <span className={`usd ${dayDir(m.day.change)}`}>{dayText(m.day.change)}</span>}
            </span>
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
export function PerpMarketView({ id, onBack }: { id: string; onBack: () => void }) {
  const backend = useBackend();
  const { value: markets, error } = useMarkets();
  const { value: inv } = useKept({ type: "inventory" });
  const [book, setBook] = useState<PerpBook | null>(null);
  const [now, setNow] = useState(Date.now());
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
  return (
    <Screen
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
              {mine.map((p) => (
                <PositionCard key={`${p.nonce}`} position={p} market={market} />
              ))}
            </>
          )}

          <h2 className="token-section">Order book</h2>
          <OrderBook book={book} spread={spread} px={px} />
          <p className="footnote">Trading from the wallet comes next. Positions opened elsewhere show here and under Positions.</p>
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
            {up ? "+" : "-"}
            {formatUsd(Math.abs(at.pnl))} ({up ? "+" : "-"}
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
          <span className="num">{at?.liquidation ? usdPrice(at.liquidation) : "—"}</span>
        </span>
        <span>
          <span>Value</span>
          <span className="num">{at ? formatUsd(at.notional) : "—"}</span>
        </span>
      </div>
    </div>
  );
}
