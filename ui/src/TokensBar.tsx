// The bar over Home's token list: which network is shown (the chain picker, with All), a
// button over to the NFTs (and back) where there are NFTs to show, how the tokens are sorted (by name, or biggest balance first), and a menu to manage the list or read it again. The sort is one for every
// Home (Injective, Solana, an EVM chain, All), kept while the wallet is open, and a big tab's
// column heads set the same one.

import { createContext, useContext, useState, type ReactNode } from "react";

import { CheckIcon, RefreshIcon, SettingsIcon } from "./icons";
import { IconMenu, MenuItem, MoreIcon } from "./Menu";
import { wholeUnits } from "./amount";
import type { Balance } from "./protocol";

export type HoldingKey = "token" | "price" | "change" | "volume" | "value";
export type HoldingSort = { key: HoldingKey; desc: boolean } | null;

/** The sort Home's lists follow, and how to change it. Without a provider, each table keeps its own. */
export const HoldingSortContext = createContext<{ sort: HoldingSort; onSort: (s: HoldingSort) => void } | null>(null);

export function useHoldingSort(): [HoldingSort, (s: HoldingSort) => void] {
  const shared = useContext(HoldingSortContext);
  const [own, setOwn] = useState<HoldingSort>(null);
  return shared ? [shared.sort, shared.onSort] : [own, setOwn];
}

/** A token's price in dollars, null when nothing prices it. */
export function priceOf(b: Balance): number | null {
  const p = b.priceUsd === undefined ? NaN : Number(b.priceUsd);
  return Number.isFinite(p) && p > 0 ? p : null;
}

/** `list` in `sort`'s order (stable: ties, and items without the figure, last either way, keep
 *  the order given, except the balance sort, which orders those by amount). With dollar
 *  values off only the name sorts. */
export function sortHoldings<T>(list: readonly T[], sort: HoldingSort, prices: boolean, balance: (t: T) => Balance): readonly T[] {
  if (!sort || (!prices && sort.key !== "token")) return list;
  const by = (b: Balance): number | null => (sort.key === "price" ? priceOf(b) : sort.key === "change" ? (b.change24h ?? null) : sort.key === "volume" ? (b.volume24hUsd ?? null) : sort.key === "value" ? (b.usd ?? null) : null);
  return [...list].sort((p, q) => {
    const a = balance(p);
    const b = balance(q);
    if (sort.key === "token") return (sort.desc ? -1 : 1) * a.symbol.localeCompare(b.symbol);
    const x = by(a);
    const y = by(b);
    // Neither has the figure: by balance, the most first, for the balance sort; else as given.
    if (x === null && y === null) return sort.key === "value" ? (sort.desc ? 1 : -1) * (wholeUnits(b) - wholeUnits(a)) : 0;
    if (x === null || y === null) return x === null ? 1 : -1;
    return sort.desc ? y - x : x - y;
  });
}

/** The column or menu pick after `key` is chosen: the same one again turns it round; a new
 *  one starts biggest first (names A to Z). */
export function nextSort(sort: HoldingSort, key: HoldingKey): HoldingSort {
  return sort?.key === key ? { key, desc: !sort.desc } : { key, desc: key !== "token" };
}

/** The menu's two orders. A big tab's column heads sort by the rest too. */
const SORTS: readonly { label: string; sort: NonNullable<HoldingSort> }[] = [
  { label: "Alphabetically (A–Z)", sort: { key: "token", desc: false } },
  { label: "Balance ($ high–low)", sort: { key: "value", desc: true } },
];

/** Home's first order: biggest holding first. */
export const DEFAULT_SORT: HoldingSort = { key: "value", desc: true };

export function TokensBar({
  network,
  nfts,
  onManage,
  onRefresh,
}: {
  network: ReactNode;
  /** Whether the NFTs are shown in place of the tokens, and the button between them; left out
   *  where there are no NFTs to show. */
  nfts?: { on: boolean; onToggle: () => void } | undefined;
  onManage?: (() => void) | undefined;
  onRefresh: () => void;
}) {
  const [sort, onSort] = useHoldingSort();
  const showingNfts = nfts?.on === true;
  return (
    <div className="pane-head tokens-bar">
      <span className="tokens-bar-views">
        {network}
        {/* Names where it goes: "NFTs" over the tokens, "Tokens" over the NFTs. */}
        {nfts && (
          <button type="button" className="pill view-toggle" aria-label={showingNfts ? "Tokens" : "NFTs"} title={showingNfts ? "Show tokens" : "Show NFTs"} onClick={nfts.onToggle}>
            {showingNfts ? "Tokens" : "NFTs"}
          </button>
        )}
      </span>
      <span className="tokens-bar-tools">
        {!showingNfts && (
        <IconMenu label="Sort tokens" icon={<SortIcon />}>
          {(close) => (
            <>
              {SORTS.map((o) => {
                const on = sort?.key === o.sort.key && sort.desc === o.sort.desc;
                return (
                  <MenuItem
                    key={o.label}
                    selected={on}
                    onClick={() => {
                      onSort(o.sort);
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
        )}
        <IconMenu label="More" icon={<MoreIcon />}>
          {(close) => (
            <>
              {onManage && !showingNfts && (
                <MenuItem
                  onClick={() => {
                    close();
                    onManage();
                  }}
                >
                  <span className="menu-label">
                    <SettingsIcon size={16} /> Manage tokens
                  </span>
                </MenuItem>
              )}
              <MenuItem
                onClick={() => {
                  close();
                  onRefresh();
                }}
              >
                <span className="menu-label">
                  <RefreshIcon size={16} /> Refresh list
                </span>
              </MenuItem>
            </>
          )}
        </IconMenu>
      </span>
    </div>
  );
}

export function SortIcon() {
  return (
    <svg width={18} height={18} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={1.8} strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <path d="M4 6h10M4 12h7M4 18h5M18 5v14M15 16l3 3 3-3" />
    </svg>
  );
}
