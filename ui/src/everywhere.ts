// What the account holds on every chain, together. A chain that didn't answer comes with
// zeros or nothing at all, so it is never summed as if it were empty: it is named as missing,
// and the total is then "at least".

import { wholeUnits } from "./amount.ts";
import type { Balance } from "./protocol";

/** One chain's part. `loading`: not read yet. `down`: it didn't answer (what it gave is not
 *  what's held). */
export type Part = { name: string; state: "ready" | "loading" | "down"; chain: string; balances: readonly Balance[] };

/** One holding, and the key of the chain it's on. */
export type Holding = { chain: string; balance: Balance };

export type Everywhere = {
  /** What's held, the most valuable first, what has no price last. */
  holdings: Holding[];
  /** The priced holdings and `staked` in USD; absent when prices are off, or nothing held
   *  has one. 0 when every chain answered and nothing is held. */
  usd?: number;
  /** Held, but with no price: not in the total. */
  unpriced: number;
  /** Chains that didn't answer. */
  missing: string[];
  loading: boolean;
};

/** `staked`: staked INJ, and its value when it has one. */
export function everywhere(parts: readonly Part[], prices: boolean, staked: { held: boolean; usd?: number }): Everywhere {
  const holdings: Holding[] = [];
  for (const p of parts) {
    if (p.state === "down") continue;
    for (const b of p.balances) if (BigInt(b.amount) > 0n) holdings.push({ chain: p.chain, balance: b });
  }
  const value = (h: Holding) => (prices ? h.balance.usd : undefined);
  // Without a price, a chain's coin (it pays the fees), then the wallet's listed tokens, then
  // the rest: anyone can send a token of billions, which would otherwise lead the list.
  const rank = (b: Balance) => (b.denom === "inj" || b.denom === "sol" || b.denom.startsWith("native:") ? 0 : b.known ? 1 : 2);
  // The most valuable first; what has no price after, by rank, the most of it first.
  holdings.sort((a, b) => {
    const x = value(a);
    const y = value(b);
    if (x === undefined && y === undefined) return rank(a.balance) - rank(b.balance) || wholeUnits(b.balance) - wholeUnits(a.balance);
    return (y ?? -1) - (x ?? -1);
  });
  const priced = holdings.map(value).filter((v): v is number => v !== undefined);
  if (prices && staked.held && staked.usd !== undefined) priced.push(staked.usd);
  const missing = parts.filter((p) => p.state === "down").map((p) => p.name);
  const loading = parts.some((p) => p.state === "loading");
  const unpriced = prices ? holdings.filter((h) => value(h) === undefined).length + (staked.held && staked.usd === undefined ? 1 : 0) : 0;
  const empty = holdings.length === 0 && !staked.held && missing.length === 0 && !loading;
  const usd = !prices ? undefined : priced.length > 0 ? priced.reduce((t, v) => t + v, 0) : empty ? 0 : undefined;
  return { holdings, unpriced, missing, loading, ...(usd === undefined ? {} : { usd }) };
}

/** "Base", "Base and Solana", "Base, Solana and 2 more". */
export function names(list: readonly string[]): string {
  if (list.length <= 1) return list[0] ?? "";
  if (list.length <= 3) return `${list.slice(0, -1).join(", ")} and ${list[list.length - 1]}`;
  return `${list.slice(0, 2).join(", ")} and ${list.length - 2} more`;
}
