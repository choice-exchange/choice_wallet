// How the swap picker lays out its tokens (ui/src/Swap.tsx's TokenPicker): in which group each
// sits, in what order, and its amount cut short enough for a row.

import { formatShort, formatUnits, usdValue } from "@choice-wallet/chain";

import type { SwapToken } from "./protocol";

/** Where a token sits in the picker: what you hold (listed, on Choice or shown by you), the
 *  wallet's own list, tokens you added or chose to show, Choice's other tokens, then the rest
 *  (unlisted and not on Choice), folded away. */
export type Group = "held" | "listed" | "shown" | "choice" | "other";
export const GROUPS: readonly (readonly [Group, string])[] = [
  ["held", "Your tokens"],
  ["listed", "Listed"],
  ["shown", "Shown by you"],
  ["choice", "On Choice"],
];
export const isHeld = (t: SwapToken) => BigInt(t.amount ?? "0") > 0n;
/** A held amount's dollar value, when priced. */
export const worth = (t: SwapToken) => t.usd ?? (isHeld(t) && t.priceUsd ? usdValue(t.amount!, t.decimals, t.priceUsd) : undefined);
export function groupOf(t: SwapToken): Group {
  if (isHeld(t)) return t.known || t.onChoice || t.shown ? "held" : "other";
  if (t.known) return "listed";
  if (t.shown) return "shown";
  return t.onChoice ? "choice" : "other";
}
/** The flags beside a row's symbol: every token off the wallet's list says so, and one Choice
 *  trades (by the host's rule) says that too, quieter. */
export function rowFlags(t: SwapToken): { text: string; quiet: boolean }[] {
  if (t.known) return [];
  return [{ text: "Unlisted", quiet: false }, ...(t.onChoice ? [{ text: "On Choice", quiet: true }] : [])];
}
/** The wallet's listed tokens first (an unlisted token's dollar value is its maker's pool's
 *  to say), then by dollar value, then by symbol. */
export function byWorth(a: SwapToken, b: SwapToken): number {
  if (a.known !== b.known) return a.known ? -1 : 1;
  const d = (worth(b) ?? -1) - (worth(a) ?? -1);
  if (d !== 0) return d;
  return a.symbol.localeCompare(b.symbol);
}

// Cut, never rounded up: a row never shows more than is held.
const BIG = new Intl.NumberFormat("en-US", { notation: "compact", maximumFractionDigits: 2, roundingMode: "trunc" });
const MID = new Intl.NumberFormat("en-US", { maximumFractionDigits: 4, roundingMode: "trunc" });
const SMALL = new Intl.NumberFormat("en-US", { maximumSignificantDigits: 4, roundingMode: "trunc" });
/** An amount short enough for a row: 15.14M, 77,945.6216, 0.007289, <0.000001, each cut
 *  from the exact amount (a string, so no float rounds it first). Display only. */
export function rowAmount(amount: string, decimals: number): string {
  const exact = formatShort(amount, decimals);
  if (exact.startsWith("<")) return exact;
  const whole = formatUnits(amount, decimals);
  const n = Number(whole);
  return (n >= 1e6 ? BIG : n >= 1 ? MID : SMALL).format(whole as Intl.StringNumericLiteral);
}

const VENUES: Record<string, string> = { "pumex-v2": "Pumex V2", pumex: "Pumex", choice: "Choice", helix: "INJ orderbook", orderbook: "INJ orderbook" };
export const venueName = (v: string) => VENUES[v] ?? v.replace(/-/g, " ").replace(/^./, (c) => c.toUpperCase());

/** The route as stops: a venue named once however many legs it takes in a row ("×2"), and its
 *  share when the amount is split. */
export function routeStops(legs: readonly { venue: string; portionBps: number }[]): { name: string; legs: number; share: string | null }[] {
  const stops: { name: string; legs: number; share: string | null }[] = [];
  for (const l of legs) {
    const name = venueName(l.venue);
    const share = l.portionBps < 10_000 ? `${Number((l.portionBps / 100).toFixed(2))}%` : null;
    const last = stops[stops.length - 1];
    if (last && last.name === name && last.share === null && share === null) last.legs += 1;
    else stops.push({ name, legs: 1, share });
  }
  return stops;
}
