// What the wallet sent, in its own words, kept by hash: the chain's index reads an order edit
// (a cancel and a new order in one transaction) or a Permit2 call only as "Trade" or a
// contract call, but the wallet knew what it was when it sent it.

import { shortAddress } from "./kit";
import type { NetworkId, SendReview } from "./protocol";
import { shown, spenderName } from "./review";

const KEY = "choice_tx_notes";
const MAX = 300;

type Notes = Record<string, string>;

function read(): Notes {
  try {
    const v = JSON.parse(localStorage.getItem(KEY) ?? "{}") as unknown;
    return v && typeof v === "object" ? (v as Notes) : {};
  } catch {
    return {};
  }
}

/** Drops every note: with no wallet left (Reset, Forgot password), what it sent goes too. */
export function forgetTxNotes(): void {
  try {
    localStorage.removeItem(KEY);
  } catch {
    // No page storage here.
  }
}

/** Keeps `title` for the transaction `hash` (the last `MAX` kept). */
export function noteTx(hash: string, title: string): void {
  try {
    const notes = read();
    delete notes[hash.toLowerCase()];
    notes[hash.toLowerCase()] = title;
    const keys = Object.keys(notes);
    for (const k of keys.slice(0, Math.max(0, keys.length - MAX))) delete notes[k];
    localStorage.setItem(KEY, JSON.stringify(notes));
  } catch {
    // Activity only says less.
  }
}

/** The wallet's word for a transaction it sent, by either of its hashes. */
export function txNote(hashes: readonly (string | undefined)[]): string | undefined {
  const notes = read();
  for (const h of hashes) if (h && notes[h.toLowerCase()]) return notes[h.toLowerCase()];
  return undefined;
}

const list = (xs: string[]) => (xs.length <= 1 ? (xs[0] ?? "") : `${xs.slice(0, -1).join(", ")} and ${xs[xs.length - 1]}`);

/** What a review sends, in a few words, when the chain's index would say less: a perp
 *  order's take profits and stop losses, an edit, a cancel, margin moved, an approval. Null
 *  for what the index names well itself (a send, a swap, an order that opens or closes). */
export function sentTitle(review: SendReview, network: NetworkId): string | null {
  const view = shown(review.display, network);
  const trades = view.trades ?? [];
  const cancels = view.cancels ?? [];
  const margins = view.margins ?? [];
  const base = review.perp?.base ?? "";
  const on = (s: string) => (base ? `${base} ${s}` : s.charAt(0).toUpperCase() + s.slice(1));
  if (trades.length > 0 && trades.every((t) => t.trigger && t.reduce)) {
    const takes = trades.filter((t) => t.trigger!.kind === "take").length;
    const stops = trades.length - takes;
    const what = list([takes > 0 ? (takes > 1 ? "take profits" : "take profit") : "", stops > 0 ? (stops > 1 ? "stop losses" : "stop loss") : ""].filter(Boolean));
    return on(`${what} ${cancels.length > 0 ? "changed" : "set"}`);
  }
  if (trades.length > 0 && cancels.length > 0) return on(trades.length > 1 || cancels.length > 1 ? "orders changed" : "order changed");
  if (trades.length > 0 && trades.every((t) => t.trigger && !t.reduce)) return on("stop-limit order placed");
  if (trades.length > 0 && trades.every((t) => t.limit)) return on(trades.length > 1 ? "limit orders placed" : "limit order placed");
  if (trades.length === 0 && cancels.length > 0) return on(cancels.length > 1 ? "orders cancelled" : "order cancelled");
  if (trades.length === 0 && margins.length > 0 && margins.every((g) => g.add === margins[0]!.add)) return on(margins[0]!.add ? "margin added" : "margin removed");
  if (view.approvals.length === 1 && view.sends.length === 0 && view.swaps.length === 0) {
    const a = view.approvals[0]!;
    const symbol = review.tokens[a.token]?.symbol;
    const who = spenderName(network, a.spender) ?? shortAddress(a.spender);
    return `Approved ${symbol ? `${symbol} ` : ""}for ${who}`;
  }
  return null;
}
