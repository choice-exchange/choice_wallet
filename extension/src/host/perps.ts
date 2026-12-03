// Perpetual futures on the INJ orderbook, read for display (`@choice-wallet/chain`'s perps.ts):
// the active markets, and one market's book. Neither is about the account: its positions come
// with the inventory. Read on the user's own endpoints.

import { perpBook, perpMarkets, type NetworkId, type PerpBook, type PerpMarket } from "@choice-wallet/chain";
import type { Result } from "@choice-wallet/ui/protocol";

import type { createSender } from "./send";
import { fail } from "./util";

type Sender = ReturnType<typeof createSender>;

/** Markets are read again after this long (mark prices move; the list rarely does). */
const MARKETS_TTL_MS = 15_000;

export function createPerps(d: { sender: Sender; now?: () => number }) {
  const now = d.now ?? Date.now;
  const kept = new Map<NetworkId, { at: number; markets: PerpMarket[] }>();

  async function markets(network: NetworkId): Promise<Result<PerpMarket[]>> {
    const k = kept.get(network);
    if (k && now() - k.at < MARKETS_TTL_MS) return { ok: true, result: k.markets };
    try {
      const lcd = await d.sender.lcd(network);
      const list = await perpMarkets(lcd, now() / 1000);
      kept.set(network, { at: now(), markets: list });
      return { ok: true, result: list };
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
