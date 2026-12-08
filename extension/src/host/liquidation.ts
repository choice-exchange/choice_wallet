// Liquidation alerts: while the popup is closed, the background watcher's alarm also reads
// the perp positions of the accounts it follows (the account in use, or all of them with
// "All accounts"), on the user's own LCD endpoints, and notifies when one nears liquidation.
//
// - Every 2 minutes at most: each trading account's positions (one read each), then the
//   market of each one held (one read each; none when nothing is held), and one read per
//   account of its own trading accounts' latest trades from Injective's public indexer (for
//   liquidations, below). Nothing at all with notifications off. No server of ours.
// - "Near" is the mark within the chosen share of its price from where liquidation starts
//   (with the margin less the funding the position owes, as the chain counts it). It is
//   said once on crossing that, once more at half of it, and is said again only after the
//   mark has moved well clear (half as far again), so a mark wobbling at the line doesn't
//   repeat it.
// - Not shown while the popup is open (the position card says it there); it's asked again
//   on the next check.
// - A position a liquidator closed is said too ("ZETA short liquidated"): the chain keeps no
//   trace of it in the account's own transactions, so the latest trades of the account's own
//   trading accounts are read from Injective's indexer on each check (one read per account),
//   and each liquidation newer than the last one said is shown once. The first check only
//   looks back a quarter of an hour, so turning alerts on doesn't replay old ones.

import { fetchLiquidations, formatShort, limit, liquidationDistance, NETWORKS, PERP_INDEXER, perpMarket, perpQuote, plainPrice, READS_AT_ONCE, SUBACCOUNTS, subaccountId, subaccountPositions, type Fetch, type Liquidation, type NetworkId, type PerpMarket, type Position } from "@choice-wallet/chain";
import type { AccountInfo, NotifyMode } from "@choice-wallet/ui/protocol";

import type { createSender } from "./send";
import type { Store } from "./service";
import type { Notice } from "./watch";

type Sender = ReturnType<typeof createSender>;

/** How near (a share of the mark price) counts as near liquidation: off, or one of these. */
export const LIQ_CHOICES: readonly number[] = [0, 5, 10, 20];
export const DEFAULT_LIQ = 10;
/** Checks at most this often. */
const EVERY_MS = 2 * 60_000;
/** Accounts read at once with "all accounts". */
const MAX_ACCOUNTS = 10;
/** Past this many times the threshold, an alert is armed again. */
const REARM = 1.5;
/** The first check says liquidations from this far back only. */
const LOOK_BACK_MS = 15 * 60_000;
/** Latest trades read per account on each check. */
const TRADES = 20;

export interface LiquidationDeps {
  local: Store;
  sender: Sender;
  network(): Promise<NetworkId>;
  accounts(): Promise<{ accounts: AccountInfo[]; active: number }>;
  mode(): Promise<NotifyMode>;
  /** The percent that counts as near; 0: off. */
  threshold(): Promise<number>;
  show(n: Notice): Promise<boolean>;
  /** For the indexer's read of liquidations; without it, none are said. */
  fetch?: Fetch;
  now?(): number;
}

/** `alerted`: by `<network> <owner> <nonce> <market>`, 1 once said near, 2 once said at half.
 *  `liquidated`: by `<network> <owner>`, when the newest liquidation said happened (ms). */
type State = { at: number; alerted: Record<string, 1 | 2>; liquidated?: Record<string, number> };
const STATE = "liq_watch";

/** "6.1513", "64,210", "0.00041", "0.00000095" (never "9.5e-7"). */
function price(v: number): string {
  return v >= 1000 ? Math.round(v).toLocaleString("en-US") : plainPrice(v, 5);
}

/** "ZETA short liquidated": its size and price, and the margin lost. */
function liquidatedNotice(network: NetworkId, l: Liquidation, m: PerpMarket, extra: string): Notice {
  const side = l.long ? "long" : "short";
  const at = price(Number(l.price) / 10 ** m.quoteDecimals);
  const lost = l.margin !== null ? ` ${formatShort(l.margin, m.quoteDecimals, 4)} ${perpQuote(m.ticker)} of margin lost.` : "";
  return {
    id: `liquidated|${network}|${l.tradeId}|${l.subaccountId}`,
    title: `${m.base} ${side} liquidated`,
    message: `${l.quantity} ${m.base} closed at ${at}.${lost}${extra ? ` ${extra}.` : ""}`,
  };
}

export function createLiquidationWatch(d: LiquidationDeps) {
  const now = d.now ?? Date.now;
  let running: Promise<Notice[]> | null = null;

  async function state(): Promise<State> {
    const v = (await d.local.get([STATE]))[STATE] as Partial<State> | undefined;
    return { at: v?.at ?? 0, alerted: v?.alerted ?? {}, liquidated: v?.liquidated ?? {} };
  }

  /** The accounts followed: the one in use, or (with "all") every one, the one in use first;
   *  none with notifications off. */
  async function followed(mode: NotifyMode, network: NetworkId): Promise<AccountInfo[]> {
    if (mode === "off") return [];
    const { accounts, active } = await d.accounts();
    const first = accounts[active];
    const list = mode === "all" ? [...(first ? [first] : []), ...accounts.filter((a) => a !== first)] : first ? [first] : [];
    const evm = NETWORKS[network].evm;
    const out: AccountInfo[] = [];
    for (const a of list) {
      const owner = a.addresses[evm];
      if (owner && !out.some((o) => o.addresses[evm] === owner)) out.push(a);
    }
    return out.slice(0, MAX_ACCOUNTS);
  }

  async function check(force: boolean): Promise<Notice[]> {
    const percent = await d.threshold();
    if (!(percent > 0)) return [];
    const mode = await d.mode();
    if (mode === "off") return [];
    const s = await state();
    if (!force && now() - s.at < EVERY_MS - 5_000) return [];
    const network = await d.network();
    const accounts = await followed(mode, network);
    if (accounts.length === 0) return [];
    const lcd = await d.sender.lcd(network);
    const at = limit(READS_AT_ONCE);
    // Positions first; then only the markets they're in, each on its own (the whole list is
    // a large answer, and most accounts hold nothing).
    const read = (
      await Promise.all(
        accounts.map((account) => {
          const owner = account.addresses[NETWORKS[network].evm]!;
          return Promise.all(
            Array.from({ length: SUBACCOUNTS }, (_, nonce) =>
              at(() => subaccountPositions(lcd, subaccountId(owner, nonce)))
                .then((positions: Position[]) => ({ account, owner, nonce, positions }))
                .catch(() => null),
            ),
          );
        }),
      )
    ).flat();
    // Liquidations, from the indexer: each account's own trading accounts' latest trades.
    const liquidated = await Promise.all(
      accounts.map((account) => {
        const owner = account.addresses[NETWORKS[network].evm]!;
        const ids = Array.from({ length: SUBACCOUNTS }, (_, nonce) => subaccountId(owner, nonce));
        if (!d.fetch) return null;
        return fetchLiquidations(d.fetch, PERP_INDEXER[network], ids, 1, TRADES)
          .then((r) => ({ account, owner, ids, list: r.liquidations }))
          .catch(() => null);
      }),
    );
    // Offline or no endpoint: the next check tries again.
    if (read.every((r) => r === null) && liquidated.every((r) => r === null)) return [];
    let complete = !read.includes(null);
    const markets = new Map<string, PerpMarket>();
    const ids = [...new Set([...read.flatMap((r) => (r ? r.positions.map((p) => p.marketId) : [])), ...liquidated.flatMap((r) => (r ? r.list.map((l) => l.marketId) : []))])];
    await Promise.all(
      ids.map((id) =>
        at(() => perpMarket(lcd, id, now() / 1000))
          .then((m) => void (m && markets.set(id, m)))
          .catch(() => void (complete = false)),
      ),
    );
    const near = percent / 100;
    const notices: { notice: Notice; key: string }[] = [];
    const alerted: State["alerted"] = {};
    const several = accounts.length > 1;
    for (const r of read) {
      if (!r) continue;
      const { account, owner } = r;
      for (const p of r.positions) {
        const m = markets.get(p.marketId);
        if (!m) continue;
        const key = `${network} ${owner.toLowerCase()} ${r.nonce} ${p.marketId}`;
        const where = liquidationDistance(m, p);
        if (!where) continue;
        const was = s.alerted[key];
        const level: 0 | 1 | 2 = where.distance <= near / 2 ? 2 : where.distance <= near ? 1 : 0;
        if (level > (was ?? 0)) {
          const side = p.long ? "long" : "short";
          const away = where.distance <= 0 ? "at it now" : `${(where.distance * 100).toFixed(1)}% away`;
          const extra = [r.nonce === 0 ? "" : `trading account ${r.nonce}`, several ? account.name : ""].filter(Boolean).join(" · ");
          notices.push({ key, notice: {
            id: `liq|${network}|${p.marketId}|${r.nonce}|${owner.toLowerCase()}`,
            title: `${m.base} ${side} near liquidation`,
            message: `Mark ${price(m.markPrice)}, liquidation near ${price(where.liquidation)}: ${away}.${extra ? ` ${extra}.` : ""} Add margin or reduce it.`,
          } });
          alerted[key] = level as 1 | 2;
        } else if (was !== undefined && where.distance <= near * REARM) {
          // Not clear yet: still said.
          alerted[key] = was;
        }
      }
    }
    // Liquidations newer than the last one said for the account, oldest first.
    const since: Record<string, number> = { ...s.liquidated };
    const told: { notice: Notice; key: string; at: number }[] = [];
    for (const r of liquidated) {
      if (!r) continue;
      const key = `${network} ${r.owner.toLowerCase()}`;
      const after = since[key] ?? now() - LOOK_BACK_MS;
      since[key] = after;
      const fresh = r.list.filter((l) => Date.parse(l.time) > after).sort((a, b) => Date.parse(a.time) - Date.parse(b.time));
      for (const l of fresh) {
        const m = markets.get(l.marketId);
        if (!m) break; // said once its market can be read
        const extra = [l.subaccountId === r.ids[0] ? "" : `trading account ${r.ids.indexOf(l.subaccountId)}`, several ? r.account.name : ""].filter(Boolean).join(" · ");
        told.push({ key, at: Date.parse(l.time), notice: liquidatedNotice(network, l, m, extra) });
      }
    }
    // A read that failed keeps what was said for the positions it would have shown.
    if (!complete) for (const [k, v] of Object.entries(s.alerted)) alerted[k] ??= v;
    const shown: Notice[] = [];
    for (const { notice, key } of notices) {
      if (await d.show(notice)) shown.push(notice);
      else {
        // Not shown (the popup is open): said again on the next check.
        const before = s.alerted[key];
        if (before === undefined) delete alerted[key];
        else alerted[key] = before;
      }
    }
    const stuck = new Set<string>();
    for (const { notice, key, at } of told) {
      // In order per account: one not shown (the popup is open) holds back the later ones.
      if (stuck.has(key)) continue;
      if (await d.show(notice)) {
        shown.push(notice);
        since[key] = Math.max(since[key] ?? 0, at);
      } else stuck.add(key);
    }
    await d.local.set({ [STATE]: { at: now(), alerted, liquidated: since } });
    return shown;
  }

  return {
    /** One check, unless one ran within the last 2 minutes (`force`: run it anyway). What
     *  was shown. */
    tick(force = false): Promise<Notice[]> {
      running ??= check(force).finally(() => (running = null));
      return running;
    },
    /** Forget what was said (alerts turned off). */
    async forget(): Promise<void> {
      await d.local.remove([STATE]);
    },
  };
}
