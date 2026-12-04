// Perpetual futures on the INJ orderbook, read for display (`@choice-wallet/chain`'s perps.ts):
// the active markets, and one market's book, on the user's own endpoints; with USD values on,
// each market's past day from Injective's market-data service (the whole list in one ask).
// None of it is about the account: its positions come with the inventory.

import { fetchPerpStats, PERP_STATS, perpBook, perpMarkets, type Fetch, type NetworkId, type PerpBook, type PerpDay, type PerpMarket } from "@choice-wallet/chain";
import type { Result } from "@choice-wallet/ui/protocol";

import type { createSender } from "./send";
import { fail } from "./util";

type Sender = ReturnType<typeof createSender>;

/** Markets are read again after this long (mark prices move; the list rarely does). */
const MARKETS_TTL_MS = 15_000;
/** The past day is read again after this long; one that failed, after a minute. */
const STATS_TTL_MS = 5 * 60_000;
const STATS_RETRY_MS = 60_000;
/** The markets don't wait longer than this for it (a late answer is there next time). */
const STATS_WAIT_MS = 1_500;

export function createPerps(d: { sender: Sender; fetch: Fetch; prices(): Promise<boolean>; now?: () => number }) {
  const now = d.now ?? Date.now;
  const kept = new Map<NetworkId, { at: number; markets: PerpMarket[] }>();
  const stats = new Map<NetworkId, { at: number; ok: boolean; answer: Promise<Map<string, PerpDay> | null> }>();

  /** Each market's past day, or nothing: never an error, never long. */
  async function days(network: NetworkId): Promise<Map<string, PerpDay> | null> {
    if (!(await d.prices())) return null;
    const s = stats.get(network);
    if (!s || now() - s.at >= (s.ok ? STATS_TTL_MS : STATS_RETRY_MS)) {
      const entry = { at: now(), ok: true, answer: Promise.resolve<Map<string, PerpDay> | null>(null) };
      entry.answer = fetchPerpStats(d.fetch, PERP_STATS[network]).catch(() => {
        entry.ok = false;
        return null;
      });
      stats.set(network, entry);
    }
    let timer: ReturnType<typeof setTimeout>;
    const late = new Promise<null>((r) => (timer = setTimeout(() => r(null), STATS_WAIT_MS)));
    return Promise.race([stats.get(network)!.answer, late]).finally(() => clearTimeout(timer));
  }

  async function markets(network: NetworkId): Promise<Result<PerpMarket[]>> {
    const k = kept.get(network);
    if (k && now() - k.at < MARKETS_TTL_MS) return { ok: true, result: k.markets };
    try {
      const lcd = await d.sender.lcd(network);
      const [list, day] = await Promise.all([perpMarkets(lcd, now() / 1000), days(network)]);
      const withDay = day ? list.map((m) => (day.has(m.id) ? { ...m, day: day.get(m.id)! } : m)) : list;
      kept.set(network, { at: now(), markets: withDay });
      return { ok: true, result: withDay };
    } catch (e) {
      return d.sender.chainFailure(e);
    }
  }

  async function book(network: NetworkId, market: unknown): Promise<Result<PerpBook>> {
    if (typeof market !== "string" || !/^0x[0-9a-f]{64}$/.test(market)) return fail("bad_request", "Which market?");
    try {
      return { ok: true, result: await perpBook(await d.sender.lcd(network), market) };
    } catch (e) {
      return d.sender.chainFailure(e);
    }
  }

  return { markets, book };
}
