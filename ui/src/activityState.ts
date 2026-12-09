// The Activity tab's state, apart from its screen so it can be tested: what it shows, and
// how a page read from the chain joins what's there.

import { beyondAscii, confusableKey, foldLiquidations, knownTokens, liquidationLoss, NETWORKS, shortDenom, type NetworkId } from "@choice-wallet/chain";

import type { ActivityItem, ActivityPage, Coin, TokenFilter } from "./protocol";

/** The listed tokens' symbols, folded as look-alikes fold (confusableKey). */
const LISTED = new Set((Object.keys(NETWORKS) as NetworkId[]).flatMap((n) => knownTokens(n).map((t) => confusableKey(t.symbol))));

/** A token's name in a row: its symbol. An unlisted one's is its creator's, which proves
 *  nothing: one named like a listed token (USDT, U5DT, USDŤ) or in another script's letters
 *  keeps where it lives beside it (F19); one with no symbol is where it lives. */
export function rowSymbol(denom: string, t: { symbol: string; known: boolean } | undefined): string {
  if (!t) return shortDenom(denom);
  if (t.known) return t.symbol;
  if (!t.symbol) return shortDenom(denom);
  return LISTED.has(confusableKey(t.symbol)) || beyondAscii(t.symbol) ? `${t.symbol} · ${shortDenom(denom)}` : t.symbol;
}

/** What a liquidation row says it cost: the amount (none when the indexer's figures gave no
 *  margin) and what it is. */
export function liquidationValue(a: ActivityItem): { lost: Coin | null; label: string } {
  const loss = liquidationLoss(a);
  if (!loss) return { lost: null, label: "Margin lost" };
  return { lost: loss.lost, label: loss.atMost ? "Lost at most" : loss.lost.amount === a.liquidation?.margin?.amount ? "Margin lost" : "Lost" };
}

/** What the Activity tab shows. The wallet keeps it while the popup is open, so coming
 *  back to the tab draws it at once. */
export type ActivityState = {
  items: ActivityItem[];
  tokens: ActivityPage["tokens"];
  validators: Record<string, string>;
  filter: TokenFilter | null;
  /** Pages read so far. */
  page: number;
  more: boolean;
  cutoff: string | null;
  indexDown: boolean;
  /** Injective's indexer didn't answer: liquidations may be missing. */
  liquidationsDown?: boolean;
  /** When the first page was last read (ms); 0 when it is the saved copy from disk, or
   *  something has happened since. */
  at: number;
};

/** Coming back within this long shows what's there without asking again; a transaction
 *  landing, the watcher's word or the refresh button ask at once. */
export const ACTIVITY_FRESH_MS = 60_000;

const byHeight = (a: ActivityItem, b: ActivityItem) => (BigInt(b.height) > BigInt(a.height) ? 1 : BigInt(b.height) < BigInt(a.height) ? -1 : 0);

/** `prev` with page `p` of the chain's answer: the next page added, or the first page read
 *  again. Read again, the first page goes on top of what further pages showed, when the two
 *  meet; past a gap (more new rows than a page holds), it starts over. A liquidation and the
 *  liquidator's transaction can come on different pages: the two make one row
 *  (`foldLiquidations`). Injective's indexer not answering for any page still shown is
 *  said. */
export function merge(prev: ActivityState | null, r: ActivityPage, p: number, at: number): ActivityState {
  const down = r.liquidationsDown === true;
  const base = { filter: r.filter, indexDown: r.evmIndexDown === true, liquidationsDown: down, validators: { ...(prev?.validators ?? {}), ...(r.validators ?? {}) } };
  if (p > 1 && prev) {
    const seen = new Set(prev.items.map((a) => a.hash));
    const items = foldLiquidations([...prev.items, ...r.items.filter((a) => !seen.has(a.hash))]).sort(byHeight);
    return { ...prev, ...base, liquidationsDown: down || prev.liquidationsDown === true, items, tokens: { ...prev.tokens, ...r.tokens }, page: p, more: r.more, cutoff: r.cutoff };
  }
  const fresh = { ...base, items: [...r.items].sort(byHeight), tokens: r.tokens, page: 1, more: r.more, cutoff: r.cutoff, at };
  if (!prev || prev.page <= 1 || prev.items.length === 0) return fresh;
  const oldTop = prev.items.reduce((m, a) => (BigInt(a.height) > m ? BigInt(a.height) : m), 0n);
  if (r.more && r.cutoff !== null && BigInt(r.cutoff) > oldTop) return fresh;
  const kept = prev.items.filter((a) => !r.items.some((x) => x.hash === a.hash));
  return { ...prev, ...base, liquidationsDown: down || prev.liquidationsDown === true, items: foldLiquidations([...r.items, ...kept]).sort(byHeight), tokens: { ...prev.tokens, ...r.tokens }, at };
}

