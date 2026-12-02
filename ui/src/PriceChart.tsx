// A token's price over time: a line with its high and low marked, and a finger (or pointer)
// that reads off any point along it. Display only, like every price here.

import type { ChartRange, PricePoint } from "@choice-wallet/chain";
import { useId, useRef, useState, type PointerEvent } from "react";

const W = 300;
const H = 140;
/** Room above the high and below the low for their labels. */
const PAD = 22;

export function PriceChart({ points, up, onScrub }: { points: PricePoint[]; up: boolean; onScrub: (i: number | null) => void }) {
  const box = useRef<HTMLDivElement>(null);
  const [at, setAt] = useState<number | null>(null);
  const gradient = useId();
  const prices = points.map((p) => p[1]);
  const hi = Math.max(...prices);
  const lo = Math.min(...prices);
  const iHi = prices.indexOf(hi);
  const iLo = prices.indexOf(lo);
  const t0 = points[0]![0];
  const span = points[points.length - 1]![0] - t0 || 1;
  const x = (i: number) => ((points[i]![0] - t0) / span) * W;
  const y = (p: number) => (hi === lo ? H / 2 : PAD + ((hi - p) / (hi - lo)) * (H - 2 * PAD));
  const line = points.map((p, i) => `${i ? "L" : "M"}${x(i).toFixed(2)} ${y(p[1]).toFixed(2)}`).join("");
  const area = `${line}L${W} ${H}L0 ${H}Z`;
  const color = up ? "var(--positive)" : "var(--negative)";
  const pct = (v: number, of: number) => `${((v / of) * 100).toFixed(3)}%`;

  function scrub(e: PointerEvent) {
    const r = box.current?.getBoundingClientRect();
    if (!r || r.width === 0) return;
    const t = t0 + ((e.clientX - r.left) / r.width) * span;
    let best = 0;
    for (let i = 1; i < points.length; i++) if (Math.abs(points[i]![0] - t) < Math.abs(points[best]![0] - t)) best = i;
    setAt(best);
    onScrub(best);
  }
  function leave() {
    setAt(null);
    onScrub(null);
  }

  return (
    <div
      ref={box}
      className="price-chart"
      style={{ touchAction: "pan-y" }}
      onPointerMove={scrub}
      onPointerDown={scrub}
      onPointerLeave={leave}
      onPointerCancel={leave}
      role="img"
      aria-label={`Price chart: high ${usdPrice(hi)}, low ${usdPrice(lo)}`}
    >
      <svg viewBox={`0 0 ${W} ${H}`} preserveAspectRatio="none" aria-hidden="true">
        <defs>
          <linearGradient id={gradient} x1="0" y1="0" x2="0" y2="1">
            <stop offset="0%" style={{ stopColor: color, stopOpacity: 0.22 }} />
            <stop offset="100%" style={{ stopColor: color, stopOpacity: 0 }} />
          </linearGradient>
        </defs>
        <path d={area} fill={`url(#${gradient})`} />
        <path d={line} fill="none" stroke={color} strokeWidth="2" strokeLinejoin="round" strokeLinecap="round" vectorEffect="non-scaling-stroke" />
      </svg>
      {hi !== lo && at === null && (
        <>
          <span className="chart-label" style={{ left: clampPct(x(iHi) / W), top: pct(y(hi), H), transform: "translate(-50%, calc(-100% - 6px))" }}>
            {usdPrice(hi)}
          </span>
          <span className="chart-label" style={{ left: clampPct(x(iLo) / W), top: pct(y(lo), H), transform: "translate(-50%, 6px)" }}>
            {usdPrice(lo)}
          </span>
        </>
      )}
      {at !== null && (
        <>
          <span className="chart-cursor" style={{ left: pct(x(at), W) }} />
          <span className="chart-dot" style={{ left: pct(x(at), W), top: pct(y(points[at]![1]), H), background: color }} />
        </>
      )}
    </div>
  );
}

/** A label near either edge stays inside the chart. */
function clampPct(f: number): string {
  return `${(Math.min(0.9, Math.max(0.1, f)) * 100).toFixed(3)}%`;
}

const USD2 = new Intl.NumberFormat("en-US", { style: "currency", currency: "USD" });
const USD4 = new Intl.NumberFormat("en-US", { style: "currency", currency: "USD", minimumFractionDigits: 4, maximumFractionDigits: 4 });
const USD_SIG = new Intl.NumberFormat("en-US", { style: "currency", currency: "USD", maximumSignificantDigits: 4 });

/** A price per token: cents for a dollar and up, more places below, four figures for dust. */
export function usdPrice(v: number): string {
  if (v >= 1) return USD2.format(v);
  if (v >= 0.01) return USD4.format(v);
  return USD_SIG.format(v);
}

const SHORT = new Intl.DateTimeFormat("en-US", { month: "short", day: "numeric", hour: "numeric", minute: "2-digit" });
const LONG = new Intl.DateTimeFormat("en-US", { month: "short", day: "numeric", year: "numeric" });

/** When a point on the chart was: to the minute over days, to the day over months. */
export function pointTime(sec: number, range: ChartRange): string {
  return (range === "3M" || range === "1Y" ? LONG : SHORT).format(new Date(sec * 1000));
}

export const RANGE_WORDS: Record<ChartRange, string> = { "1D": "Past day", "1W": "Past week", "1M": "Past month", "3M": "Past 3 months", "1Y": "Past year" };
