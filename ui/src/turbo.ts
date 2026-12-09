// Turbo: the user's opt-in for standing swap approvals. On, a swap's token is approved to
// Permit2 for all of it once, and Permit2 lets Choice's swap contract take all of it until the
// setting's end, so later swaps of that token are one step. Off, every approval is exact.

/** Permit2's largest expiry (2^48 − 1 seconds): an allowance until it's revoked. */
export const TURBO_FOREVER = 2 ** 48 - 1;

export type TurboChoice = "off" | "1d" | "7d" | "30d" | "forever";
export const TURBO_CHOICES: readonly TurboChoice[] = ["off", "1d", "7d", "30d", "forever"];
const DAYS: Record<"1d" | "7d" | "30d", number> = { "1d": 1, "7d": 7, "30d": 30 };

/** When Turbo set now (`nowS`, unix seconds) ends: 0 for off. */
export function turboUntil(choice: TurboChoice, nowS: number): number {
  if (choice === "off") return 0;
  if (choice === "forever") return TURBO_FOREVER;
  return nowS + DAYS[choice] * 86_400;
}

/** Whether a stored end is still on at `nowS`. */
export const turboOn = (until: number, nowS: number) => until === TURBO_FOREVER || until > nowS;

/** The shortest length that still covers what's left of a timed Turbo (`until` past `nowS`),
 *  so Settings shows one as chosen. */
export function turboLeft(until: number, nowS: number): "1d" | "7d" | "30d" {
  const days = (until - nowS) / 86_400;
  return days <= 1 ? "1d" : days <= 7 ? "7d" : "30d";
}
