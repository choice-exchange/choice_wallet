// Amounts typed into a form, and what "Max" comes to. The host is asked for "max" where the
// fee comes out of it, since only it knows the fee; the form shows the figure meanwhile.

import { chainByCaip2, formatUnits, parseUnits, toE18 } from "@choice-wallet/chain";

import type { Balance } from "./protocol";

/** How many whole tokens a balance is, for ordering tokens that have no price: 46M of one
 *  above 0.007 of another. Approximate past 15 digits, which ordering doesn't mind. */
export function wholeUnits(b: Pick<Balance, "amount" | "decimals">): number {
  const n = Number(formatUnits(b.amount, b.decimals));
  return Number.isFinite(n) ? n : 0;
}

/** INJ kept back by Max on a swap or a stake, for that fee and later ones. */
export const INJ_RESERVE = 10n ** 16n;
/** SOL kept back by Max: the fee, with room for a priority fee. */
export const SOL_FEE_RESERVE = 1_000_000n;
/** USDC kept back by Max on Arc, where it pays the fee. */
export const ARC_FEE_RESERVE = 50_000n;

type Held = Pick<Balance, "denom" | "amount" | "chain">;

const less = (amount: string, reserve: bigint): string => {
  const left = BigInt(amount) - reserve;
  return (left > 0n ? left : 0n).toString();
};

const onArc = (chain: string | undefined) => chain !== undefined && (chainByCaip2("mainnet", chain) ?? chainByCaip2("testnet", chain))?.gasIsUsdc === true;

/** What Max sends of `t`, as far as the form can tell (see `feeInMax`). */
export function sendMax(t: Held): string {
  if (t.denom === "sol") return less(t.amount, SOL_FEE_RESERVE);
  if (t.denom.startsWith("usdc:") && onArc(t.chain)) return less(t.amount, ARC_FEE_RESERVE);
  return t.amount;
}

/** Max of `t` is its balance less a fee only the review knows: INJ, and an EVM chain's coin. */
export const feeInMax = (t: Held): boolean => t.denom === "inj" || t.denom.startsWith("native:");

/** What Max swaps of `t`, stakes of INJ, or bridges from a chain (`gasIsUsdc`: Arc). */
export const swapMax = (t: Pick<Balance, "denom"> & { amount?: string }): string => (t.denom === "inj" ? less(t.amount ?? "0", INJ_RESERVE) : (t.amount ?? "0"));
export const stakeMax = (balance: string): string => less(balance, INJ_RESERVE);
export const bridgeMax = (usdc: string, gasIsUsdc: boolean): string => (gasIsUsdc ? less(usdc, ARC_FEE_RESERVE) : usdc);

/** An amount for an input: cut (never rounded up) to 8 decimals, unless that leaves none of it. */
export function inputText(amount: string, decimals: number): string {
  const exact = formatUnits(amount, decimals);
  const [whole = "0", frac = ""] = exact.split(".");
  const cut = frac.slice(0, 8).replace(/0+$/, "");
  return cut ? `${whole}.${cut}` : whole === "0" ? exact : whole;
}

/** An amount typed into a form: base units (or "max"), or what's wrong with it. */
export function parseEntered(amount: string, max: boolean, token: Pick<Balance, "denom" | "amount" | "chain" | "symbol" | "decimals">): { parsed: string | null; problem: string | null } {
  if (max) {
    const all = sendMax(token);
    if (all === "0") return { parsed: null, problem: `Not enough ${token.symbol} to send.` };
    // On Solana, Max is the amount itself.
    return { parsed: token.chain?.startsWith("solana:") ? all : "max", problem: null };
  }
  if (!amount.trim()) return { parsed: null, problem: null };
  try {
    const v = parseUnits(amount, token.decimals);
    if (v === 0n) return { parsed: null, problem: "Enter an amount above zero." };
    if (v > BigInt(token.amount)) return { parsed: null, problem: `That's more ${token.symbol} than you have.` };
    return { parsed: v.toString(), problem: null };
  } catch (e) {
    return { parsed: null, problem: e instanceof Error ? e.message : String(e) };
  }
}

/** A dollar figure typed into a form, as the token amount it buys at `priceUsd`: cut (never
 *  rounded up) to 8 decimals or the token's. Text that isn't a number is passed on as it is,
 *  for `parseEntered` to say what's wrong with it; empty stays empty. */
export function usdToAmount(usd: string, priceUsd: string, decimals: number): string {
  const t = usd.trim().replace(/^\$/, "").replace(/,/g, "");
  if (!t) return "";
  if (!/^(\d+\.?\d*|\.\d+)$/.test(t)) return t;
  // Worked out in whole units, not floats: a float divided and printed to the places kept
  // rounds up at the last one ($1.2345679999 at $1 would be 1.234568).
  const dollars = toE18(t.startsWith(".") ? `0${t}` : t);
  const price = toE18(Number(priceUsd));
  if (dollars === null || price === null || price === 0n) return t;
  const places = Math.min(decimals, 8);
  return formatUnits((dollars * 10n ** BigInt(places)) / price, places);
}

/** A token amount's value as a dollar figure for an input: two decimals, cut. */
export function amountToUsd(amount: string, decimals: number, priceUsd: string): string {
  const v = Number(formatUnits(amount, decimals)) * Number(priceUsd);
  return Number.isFinite(v) ? (Math.floor(v * 100) / 100).toFixed(2).replace(/\.00$/, "") : "";
}
