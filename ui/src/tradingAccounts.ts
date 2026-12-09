// Trading accounts, worked out apart from how Trading.tsx draws them: which one trades (kept on
// this device per account and network), what each can move, and the switcher's rows.

import { parseUnits, shortDenom, SUBACCOUNTS, type PerpMarket } from "@choice-wallet/chain";

import { INJ_RESERVE } from "./amount.ts";
import { accountValue, readable } from "./positions.ts";
import type { Balance, InventoryView, TokenInfo } from "./protocol.ts";

type Inventory = InventoryView;
type Sub = Inventory["subaccounts"][number];
type Tokens = Record<string, TokenInfo>;

const ACTIVE_KEY = "choice_trading_account";
/** Names given to trading accounts, per account and network: `{ "<network>:<inj1…>": { "3": "Scalps" } }`. */
const NAMES_KEY = "choice_trading_names";
/** A name's most characters. */
export const NAME_MAX = 24;

/** Whether `n` is a trading account the wallet uses: 0 (the default) to `SUBACCOUNTS` - 1. */
export const isTrading = (n: unknown): n is number => typeof n === "number" && Number.isInteger(n) && n >= 0 && n < SUBACCOUNTS;

/** The trading account picked for `key` (network and address), the default when none. */
export function stored(key: string): number {
  try {
    const n = (JSON.parse(localStorage.getItem(ACTIVE_KEY) ?? "{}") as Record<string, unknown>)[key];
    return isTrading(n) ? n : 0;
  } catch {
    return 0;
  }
}

/** Keep `n` as `key`'s trading account; the default is kept as no entry. */
export function store(key: string, n: number) {
  try {
    const all = JSON.parse(localStorage.getItem(ACTIVE_KEY) ?? "{}") as Record<string, unknown>;
    if (n === 0) delete all[key];
    else all[key] = n;
    localStorage.setItem(ACTIVE_KEY, JSON.stringify(all));
  } catch {
    // Kept for this popup only.
  }
}

/** Keep only the picks of the accounts in `addresses` (their inj1 addresses, on any network);
 *  with null (no wallet left: Reset or Forgot password), none. Reset and Remove clear every
 *  record that names an account, and this one lives where the host can't reach (run-7). */
export function prune(addresses: ReadonlySet<string> | null) {
  pruneKey(ACTIVE_KEY, addresses);
  pruneKey(NAMES_KEY, addresses);
}

function pruneKey(KEY: string, addresses: ReadonlySet<string> | null) {
  try {
    if (!addresses) return localStorage.removeItem(KEY);
    const raw = localStorage.getItem(KEY);
    if (raw === null) return;
    const all = JSON.parse(raw) as Record<string, unknown>;
    const kept = Object.entries(all).filter(([k]) => addresses.has(k.slice(k.indexOf(":") + 1)));
    if (kept.length === Object.keys(all).length) return;
    if (kept.length === 0) localStorage.removeItem(KEY);
    else localStorage.setItem(KEY, JSON.stringify(Object.fromEntries(kept)));
  } catch {
    // Nothing readable kept: drop it.
    try {
      localStorage.removeItem(KEY);
    } catch {
      // No page storage here.
    }
  }
}

// The names, on this device only (nothing on chain names a subaccount). Read for the account on
// screen (`scope`, set by the wallet); a rename tells whoever listens, so every screen redraws.
let scope = "";
let version = 0;
const listeners = new Set<() => void>();

function readNames(): Record<string, Record<string, string>> {
  try {
    const all = JSON.parse(localStorage.getItem(NAMES_KEY) ?? "{}") as unknown;
    return all && typeof all === "object" ? (all as Record<string, Record<string, string>>) : {};
  } catch {
    return {};
  }
}

/** Whose names to read: `<network>:<inj1…>`, as for the trading account picked. Set as the
 *  wallet draws, so said to no one: the wallet's own redraw redraws whatever shows a name. */
export function nameScope(key: string) {
  scope = key;
}

export const subscribeNames = (l: () => void) => {
  listeners.add(l);
  return () => listeners.delete(l);
};
export const namesVersion = () => version;

/** A name as kept: trimmed, one line, no control characters, at most `NAME_MAX`. */
export function cleanName(text: string): string {
  return [...text.replace(/[\p{Cc}\p{Cf}]/gu, "").replace(/\s+/g, " ").trim()].slice(0, NAME_MAX).join("").trim();
}

/** The name given to trading account `n` (1 and up: the default is the balance's), if any. */
export function accountName(n: number): string | null {
  if (n <= 0 || !scope) return null;
  const name = readNames()[scope]?.[String(n)];
  return typeof name === "string" && name ? name : null;
}

/** Name trading account `n`; an empty name drops it. */
export function nameAccount(n: number, text: string) {
  if (!isTrading(n) || n === 0 || !scope) return;
  const name = cleanName(text);
  try {
    const all = readNames();
    const mine = { ...(all[scope] ?? {}) };
    if (name) mine[String(n)] = name;
    else delete mine[String(n)];
    if (Object.keys(mine).length) all[scope] = mine;
    else delete all[scope];
    if (Object.keys(all).length) localStorage.setItem(NAMES_KEY, JSON.stringify(all));
    else localStorage.removeItem(NAMES_KEY);
  } catch {
    // No page storage here.
  }
  version++;
  listeners.forEach((l) => l());
}

/** Trading account `n` in full: its name, else "Trading account 3". */
export const accountTitle = (n: number) => accountName(n) ?? `Trading account ${n}`;
/** "Default", a name, or "Account 3": short, for a chip. */
export const tradingShort = (n: number) => (n === 0 ? "Default" : (accountName(n) ?? `Account ${n}`));
/** On a review: the balance, the default, or an account by its number, and by its name if it
 *  has one (a name is this device's alone; the number is what the chain knows). */
export function reviewName(n: number | null): string {
  if (n === null) return "Your balance";
  if (n === 0) return "Default trading account";
  const name = accountName(n);
  return name ? `${name} (account ${n})` : `Trading account ${n}`;
}
/** In a move, account 0 is the balance. */
export const moveName = (n: number) => (n === 0 ? "Your balance" : accountTitle(n));

/** The lowest trading account not in use (none past `SUBACCOUNTS` - 1), skipping `also`. */
export function nextFree(inv: Inventory | null, also: readonly number[] = []): number | null {
  const used = new Set([...(inv?.subaccounts.map((s) => s.nonce) ?? []), ...also]);
  for (let n = 1; n < SUBACCOUNTS; n++) if (!used.has(n)) return n;
  return null;
}

/** A coin one account can move now: the balance's bank coins, a trading account's free ones. */
export type Held = { denom: string; amount: string; symbol: string; decimals: number; known: boolean };

/** Coins the exchange module holds: bank denoms (not a CW20, an EVM-only or another chain's). */
export const bankDenom = (denom: string) => !/^(cw20|evm|native|spl|usdc):/.test(denom) && denom !== "sol";

/** What account `n` can move now: 0 the balance's bank coins, else the account's free coins. */
export function heldIn(n: number, inv: Inventory | null, balances: readonly Balance[] | null): Held[] {
  if (n === 0) {
    return (balances ?? []).filter((b) => !b.chain && bankDenom(b.denom) && BigInt(b.amount) > 0n).map((b) => ({ denom: b.denom, amount: b.amount, symbol: b.symbol, decimals: b.decimals, known: b.known }));
  }
  const t = inv?.tokens ?? {};
  return (inv?.subaccounts.find((s) => s.nonce === n)?.deposits ?? [])
    .filter((d) => BigInt(d.available) > 0n)
    .map((d) => ({ denom: d.denom, amount: d.available, symbol: t[d.denom]?.symbol ?? shortDenom(d.denom), decimals: t[d.denom]?.decimals ?? 0, known: t[d.denom]?.known ?? false }));
}

/** What perps take as margin: each active market's quote token, by denom, with its symbol
 *  ("INJ/USDC PERP" → USDC). Read from the markets, so a market in a new quote counts at once. */
export function marginTokens(markets: readonly PerpMarket[]): Map<string, string> {
  const out = new Map<string, string>();
  for (const m of markets) {
    if (!m.quoteDenom || out.has(m.quoteDenom)) continue;
    const quote = m.ticker.split("/")[1]?.replace(/\s*PERP\s*$/i, "").trim();
    out.set(m.quoteDenom, quote || shortDenom(m.quoteDenom));
  }
  return out;
}

/** What a move to account `to` may carry of `held`: into a trading account only margin (what
 *  else is there does nothing for perps, set apart from the balance), back to the balance
 *  anything, so whatever another app put in can leave. Null margin: the markets aren't read. */
export function movable(held: readonly Held[], to: number, margin: ReadonlyMap<string, string> | null): Held[] {
  if (to === 0) return [...held];
  if (!margin) return [];
  return held.filter((h) => margin.has(h.denom));
}

/** A row in the account sheet. */
export type Row = { nonce: number; name: string; sub: string; /** USD. */ value: number | null; fresh?: boolean };

/** What a trading account row says: its positions, and `quote` it has free when given. */
function subLine(s: Sub | undefined, quote: { denom: string; symbol: string; tokens: Tokens } | undefined, empty: string): string {
  if (!s) return empty;
  const parts: string[] = [];
  if (s.positions.length > 0) parts.push(s.positions.length === 1 ? "1 position" : `${s.positions.length} positions`);
  if (quote) {
    const free = s.deposits.find((d) => d.denom === quote.denom)?.available ?? "0";
    const t = quote.tokens[quote.denom];
    parts.push(`${t ? readable(free, t.decimals) : free} ${quote.symbol} free`);
  } else if (s.positions.length === 0) parts.push(s.deposits.some((d) => BigInt(d.available) > 0n) ? "Funds, no positions" : "Empty");
  return parts.join(" · ");
}

/** The rows the switcher offers: the default, each trading account in use (and `active`, in
 *  use or not), and a new one. With `quote`, each says how much of it is free to trade. */
export function tradingRows(inv: Inventory | null, active: number, marketOf: (id: string) => PerpMarket | undefined, quote?: { denom: string; symbol: string; balance: Balance | null }): Row[] {
  const tokens = inv?.tokens ?? {};
  const q = quote ? { denom: quote.denom, symbol: quote.symbol, tokens } : undefined;
  const value = (s: Sub | undefined) => (s ? accountValue(s, tokens, marketOf) : null);
  const def = inv?.subaccounts.find((s) => s.nonce === 0);
  const inBalance = quote ? `${quote.balance ? readable(quote.balance.amount, quote.balance.decimals) : "0"} ${quote.symbol} in balance` : "Trades from your balance";
  const rows: Row[] = [{ nonce: 0, name: "Default", sub: def && def.positions.length > 0 ? `${subLine(def, undefined, "")} · ${inBalance}` : inBalance, value: value(def) }];
  const nonces = new Set(inv?.subaccounts.filter((s) => s.nonce > 0).map((s) => s.nonce) ?? []);
  if (active > 0) nonces.add(active);
  for (const n of [...nonces].sort((a, b) => a - b)) {
    const s = inv?.subaccounts.find((x) => x.nonce === n);
    rows.push({ nonce: n, name: accountTitle(n), sub: subLine(s, q, "Empty. Move funds in to trade."), value: value(s) });
  }
  const fresh = nextFree(inv, [active]);
  if (fresh !== null) rows.push({ nonce: fresh, name: "New trading account", sub: "Its own funds, apart from the rest", value: null, fresh: true });
  return rows;
}

/** The accounts a move's `which` end may be: the balance (0) and the trading accounts in use (a
 *  source only with something free; picking the other end swaps the two), and for a
 *  destination also the one picked already and a new one. */
export function moveRows(which: "from" | "to", from: number, to: number, inv: Inventory | null, marketOf: (id: string) => PerpMarket | undefined): Row[] {
  const t = inv?.tokens ?? {};
  const rows: Row[] = [{ nonce: 0, name: "Your balance", sub: "The default trading account", value: null }];
  for (const s of inv?.subaccounts ?? []) {
    if (s.nonce === 0) continue;
    const free = s.deposits.filter((d) => BigInt(d.available) > 0n);
    if (which === "from" && free.length === 0) continue;
    const coins = free.map((d) => `${t[d.denom] ? readable(d.available, t[d.denom]!.decimals) : d.available} ${t[d.denom]?.symbol ?? shortDenom(d.denom)}`);
    rows.push({ nonce: s.nonce, name: accountTitle(s.nonce), sub: coins.length ? `${coins.join(", ")} free` : "Nothing free", value: accountValue(s, t, marketOf) });
  }
  if (which === "to") {
    if (to > 0 && !rows.some((r) => r.nonce === to)) rows.push({ nonce: to, name: accountTitle(to), sub: "Empty", value: null });
    const fresh = nextFree(inv, [to, from]);
    if (fresh !== null) rows.push({ nonce: fresh, name: "New trading account", sub: "Its own funds, apart from the rest", value: null, fresh: true });
  }
  return rows;
}

/** What the move form's amount comes to: base units or "max" (`parsed`), or what's wrong with
 *  it. Max from the balance's INJ shows less some INJ for fees (the host takes the fee and
 *  the same reserve); a trading account's free coins move whole. */
export function moveAmount(from: number, token: Held | null, entered: string, max: boolean): { maxShown: string; parsed: string | null; problem: string | null; feeOut: boolean } {
  const feeOut = from === 0 && token?.denom === "inj";
  const all = BigInt(token?.amount ?? "0");
  const maxShown = (feeOut ? (all > INJ_RESERVE ? all - INJ_RESERVE : 0n) : all).toString();
  if (!token) return { maxShown, parsed: null, problem: null, feeOut };
  if (max) return { maxShown, parsed: maxShown === "0" ? null : "max", problem: maxShown === "0" ? `Not enough ${token.symbol} to move.` : null, feeOut };
  if (!entered.trim()) return { maxShown, parsed: null, problem: null, feeOut };
  try {
    const v = parseUnits(entered.trim(), token.decimals);
    if (v === 0n) return { maxShown, parsed: null, problem: "Enter an amount above zero.", feeOut };
    if (v > all) return { maxShown, parsed: null, problem: `That's more ${token.symbol} than ${from === 0 ? "your balance has" : `trading account ${from} has free`}.`, feeOut };
    return { maxShown, parsed: v.toString(), problem: null, feeOut };
  } catch (e) {
    return { maxShown, parsed: null, problem: e instanceof Error ? e.message : String(e), feeOut };
  }
}
