// What a total gained or lost over the past day as prices moved: today's amounts at
// yesterday's prices, against now. Deposits, sends and trades in that day don't come into it.

import type { Balance } from "./protocol";

/** `usd` gained (lost, below zero), and the same as a fraction of what it was worth. */
export type Change = { usd: number; pct: number };
type Priced = Pick<Balance, "usd" | "change24h">;

/** The figure stands for the total only if this much of its value has a known change. */
const COVERED = 0.9;

/** Nothing at all when nothing priced is held (a $0.00 total moved $0.00, shown as any
 *  other); null when too little of what is held has a known change. */
export function change24h(held: readonly Priced[]): Change | null {
  let total = 0;
  let covered = 0;
  let was = 0;
  for (const b of held) {
    if (b.usd === undefined || b.usd <= 0) continue;
    total += b.usd;
    if (b.change24h === undefined || b.change24h <= -1) continue;
    covered += b.usd;
    was += b.usd / (1 + b.change24h);
  }
  if (total <= 0) return { usd: 0, pct: 0 };
  if (was <= 0 || covered < total * COVERED) return null;
  return { usd: covered - was, pct: (covered - was) / was };
}

const USD = new Intl.NumberFormat("en-US", { style: "currency", currency: "USD" });
const PCT = new Intl.NumberFormat("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 });

/** "+$0.21 (+6.20%)". Dollars that round to nothing show as "<$0.01"; nothing at all is
 *  "+$0.00 (+0.00%)", in the same form as any other move. */
export function changeText(c: Change): { text: string; dir: "up" | "down" | "flat" } {
  const pct = PCT.format(Math.abs(c.pct) * 100);
  const usd = Math.abs(c.usd);
  if (pct === "0.00" && usd < 0.005) return { text: "+$0.00 (+0.00%)", dir: "flat" };
  const sign = c.usd < 0 ? "-" : "+";
  return { text: `${sign}${usd < 0.005 ? "<$0.01" : USD.format(usd)} (${pct === "0.00" ? "" : sign}${pct}%)`, dir: c.usd < 0 ? "down" : "up" };
}
