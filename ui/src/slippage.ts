// Price protection on perps orders: how far past the book (or a trigger) an order may fill, in
// basis points. 1%, 2% and 5%, or a value typed from 0.1% to 10% (the host refuses more), kept
// on this device per market so a thin market keeps its wider setting.

export const SLIPPAGE_DEFAULT = 100;
export const SLIPPAGE_MIN = 10;
export const SLIPPAGE_MAX = 1000;
/** Past this, the picker says how far off a fill may be. */
export const SLIPPAGE_WARN = 200;
/** Past this, it says so louder: a limit order sets the price instead. */
export const SLIPPAGE_DANGER = 500;
export const SLIPPAGE_PRESETS: readonly number[] = [100, 200, 500];

const KEY = "choice_perp_slippage";

/** "1.5%" for 150. */
export function slippageText(bps: number): string {
  return `${Number((bps / 100).toFixed(2))}%`;
}

/** A typed percentage ("1.5", "0.25") as basis points, or what's wrong with it. Perps' bounds
 *  unless others are given (Swap has its own). */
export function parseSlippage(text: string, range: { min: number; max: number } = { min: SLIPPAGE_MIN, max: SLIPPAGE_MAX }): { bps: number } | { problem: string } {
  const t = text.trim().replace(/%$/, "").trim();
  if (!/^(\d+\.?\d*|\.\d+)$/.test(t) || !(Number(t) > 0)) return { problem: "Enter a percentage." };
  if (Number(t) * 100 > range.max) return { problem: `At most ${slippageText(range.max)}.` };
  // Basis points: a third decimal would be rounded to something not typed.
  if (/\.\d{3,}$/.test(t)) return { problem: "Two decimals at most." };
  const bps = Math.round(Number(t) * 100);
  if (bps < range.min) return { problem: `At least ${slippageText(range.min)}: less rarely fills.` };
  return { bps };
}

const ok = (v: unknown): v is number => typeof v === "number" && Number.isInteger(v) && v >= SLIPPAGE_MIN && v <= SLIPPAGE_MAX;

/** The price protection kept for `market`, 1% when none. */
export function storedSlippage(market: string): number {
  try {
    const v = (JSON.parse(localStorage.getItem(KEY) ?? "{}") as Record<string, unknown>)[market];
    return ok(v) ? v : SLIPPAGE_DEFAULT;
  } catch {
    return SLIPPAGE_DEFAULT;
  }
}

/** Keep `bps` for `market`; the default is kept as no entry. */
export function storeSlippage(market: string, bps: number): void {
  if (!ok(bps)) return;
  try {
    const all = JSON.parse(localStorage.getItem(KEY) ?? "{}") as Record<string, unknown>;
    if (bps === SLIPPAGE_DEFAULT) delete all[market];
    else all[market] = bps;
    localStorage.setItem(KEY, JSON.stringify(all));
  } catch {
    // Kept for this popup only.
  }
}
