// Liquidation alerts: while the popup is closed, the background watcher's alarm also reads
// the perp positions of the accounts it follows (the account in use, or all of them with
// "All accounts"), on the user's own LCD endpoints, and notifies when one nears liquidation,
// and when one was liquidated.
//
// - Every 2 minutes at most: each trading account's positions (one read each), then the
//   market of each one held (one read each; none when nothing is held), and one read per
//   account of its own trading accounts' latest market fills from Injective's public indexer
//   (for liquidations, below; two accounts at a time). Nothing at all with notifications
//   off. No server of ours.
// - "Near" is the mark within the chosen share of its price from where liquidation starts
//   (with the margin less the funding the position owes, as the chain counts it). It is
//   said once on crossing that, once more at half of it, and is said again only after the
//   mark has moved well clear (half as far again), so a mark wobbling at the line doesn't
//   repeat it.
// - Not shown while the popup is open (the position card says it there); it's asked again
//   on the next check.
// - A position a liquidator closed is said too ("ZETA short liquidated"): the account's own
//   transactions don't list it, so its trading accounts' market fills are read from
//   Injective's indexer, from a time on (`startTime`). The indexer only suggests: a
//   liquidation is said once the user's LCD confirms it (a transaction at that height that
//   ran and liquidated that trading account's position in that market: one small read
//   each), and only after its market has been read there. A market the wallet doesn't read
//   as a perp passes it over; a read that failed, or a node that doesn't have the
//   transaction yet, tries again on the next check (for a quarter of an hour, for the node).
// - Each liquidation is said once, by the transaction, trading account and market the node
//   confirmed (the indexer's trade IDs and times only suggest), and only when that block is
//   no older than the read starts from. The next check reads from ten minutes
//   before this one (a fill the indexer lists late is still found), or from the oldest one
//   waiting, never from ahead of now. The first check for an account looks back only a
//   quarter of an hour, so turning alerts on doesn't replay old ones, and an account no
//   longer followed (or Notifications off) starts from there again.

import {
  fetchLiquidations,
  formatShort,
  isObject,
  limit,
  liquidationDistance,
  liquidationOnce,
  liquidationTx,
  NETWORKS,
  PERP_INDEXER,
  perpMarket,
  perpQuote,
  plainPrice,
  READS_AT_ONCE,
  SUBACCOUNTS,
  subaccountId,
  subaccountPositions,
  type Fetch,
  type Liquidation,
  type NetworkId,
  type PerpMarket,
  type Position,
} from "@choice-wallet/chain";
import type { AccountInfo, NotifyMode } from "@choice-wallet/ui/protocol";

import type { createSender } from "./send";
import type { Store } from "./service";
import { ownTurn, type Turn } from "./util";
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
/** The first check reads liquidations from this far back only; a node without the
 *  liquidator's transaction is asked again for this long. */
const LOOK_BACK_MS = 15 * 60_000;
/** A block's time may sit this far before the indexer's for the same trade (clocks, rounding). */
const BLOCK_SLACK_MS = 60_000;
/** Each check reads from this long before the last one. */
const TRAIL_MS = 10 * 60_000;
/** Market fills read per account on each check. */
const TRADES = 50;
/** Indexer reads out at once. */
const INDEXER_AT_ONCE = 2;
/** Liquidations looked at per account per check (their markets read, each confirmed); the
 *  rest wait for the next. */
const CONFIRMED_PER_CHECK = 10;
/** Trade IDs kept per account. */
const SAID_KEPT = 100;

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
  /** The queue every writer of the account records shares: the check's write is ordered with
   *  a Reset's erase and an account's removal, and keeps only accounts held then (run-8). */
  turn?: Turn;
}

/** Per `<network> <owner>`: `from`, when the next check reads the account's fills from (ms;
 *  kept while it is followed); `said`, the liquidations already said or passed over, by trade
 *  ID, with their times. */
type Seen = { from?: number; said: Record<string, number> };
/** `alerted`: by `<network> <owner> <nonce> <market>`, 1 once said near, 2 once said at half. */
type State = { at: number; alerted: Record<string, 1 | 2>; liquidated: Record<string, Seen> };
const STATE = "liq_watch";

/** "6.1513", "64,210", "0.00041", "0.00000095" (never "9.5e-7"). */
function price(v: number): string {
  return v >= 1000 ? Math.round(v).toLocaleString("en-US") : plainPrice(v, 5);
}

/** " Trading account 1 · Account 2." from "trading account 1 · Account 2"; nothing from "". */
function sentence(s: string): string {
  return s ? ` ${s[0]!.toUpperCase()}${s.slice(1)}.` : "";
}

/** "ZETA short liquidated": its size and price, and what it lost. */
function liquidatedNotice(network: NetworkId, l: Liquidation, m: PerpMarket, extra: string, hash: string): Notice {
  const side = l.long ? "long" : "short";
  const at = price(Number(l.price) / 10 ** m.quoteDecimals);
  const quote = perpQuote(m.ticker);
  const lost =
    l.margin === null
      ? ""
      : l.shortfall !== null
        ? ` Up to ${formatShort(l.margin + l.shortfall, m.quoteDecimals, 4)} ${quote} lost.`
        : ` ${formatShort(l.margin, m.quoteDecimals, 4)} ${quote} of margin lost.`;
  return {
    id: `liquidated|${network}|${liquidationOnce(hash, l)}`,
    title: `${m.base} ${side} liquidated`,
    message: `${l.quantity} ${m.base} closed at ${at}.${lost}${sentence(extra)}`,
  };
}

/** What was kept, as far as it is well formed. */
function seenOf(v: unknown): Record<string, Seen> {
  const out: Record<string, Seen> = {};
  if (!isObject(v)) return out;
  for (const [k, e] of Object.entries(v)) {
    if (!isObject(e)) continue;
    const said: Record<string, number> = {};
    if (isObject(e["said"])) for (const [id, t] of Object.entries(e["said"])) if (typeof t === "number" && Number.isFinite(t)) said[id] = t;
    const from = typeof e["from"] === "number" && Number.isFinite(e["from"]) ? e["from"] : undefined;
    out[k] = from === undefined ? { said } : { from, said };
  }
  return out;
}

/** `said` without what's older than `since`, the newest `SAID_KEPT`. */
function keepSaid(said: Record<string, number>, since: number): Record<string, number> {
  const kept = Object.entries(said)
    .filter(([, t]) => t >= since)
    .sort((a, b) => b[1] - a[1])
    .slice(0, SAID_KEPT);
  return Object.fromEntries(kept);
}

export function createLiquidationWatch(d: LiquidationDeps) {
  const now = d.now ?? Date.now;
  let running: Promise<Notice[]> | null = null;

  async function state(): Promise<State> {
    const v = (await d.local.get([STATE]))[STATE] as Partial<State> | undefined;
    return { at: v?.at ?? 0, alerted: v?.alerted ?? {}, liquidated: seenOf(v?.liquidated) };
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
    const t0 = now();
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
    // Liquidations, from the indexer: each account's own trading accounts' market fills since
    // its last check, a couple of accounts at a time.
    const indexer = limit(INDEXER_AT_ONCE);
    const liquidated = await Promise.all(
      accounts.map(async (account) => {
        if (!d.fetch) return null;
        const owner = account.addresses[NETWORKS[network].evm]!;
        const key = `${network} ${owner.toLowerCase()}`;
        const ids = Array.from({ length: SUBACCOUNTS }, (_, nonce) => subaccountId(owner, nonce));
        const seen = s.liquidated[key];
        const from = Math.min(t0, seen?.from ?? t0 - LOOK_BACK_MS);
        try {
          const r = await indexer(() => fetchLiquidations(d.fetch!, PERP_INDEXER[network], ids, { size: TRADES, since: from, now: t0 }));
          const said = seen?.said ?? {};
          const all = r.liquidations
            .filter((l) => !Object.hasOwn(said, l.tradeId) && Date.parse(l.time) >= from)
            .sort((a, b) => Date.parse(a.time) - Date.parse(b.time) || (a.height < b.height ? -1 : a.height > b.height ? 1 : 0));
          // The oldest few now (their markets read, each confirmed); the rest on later checks.
          return { account, owner, key, ids, from, fresh: all.slice(0, CONFIRMED_PER_CHECK), later: all.slice(CONFIRMED_PER_CHECK) };
        } catch {
          return null;
        }
      }),
    );
    // Offline or no endpoint: the next check tries again.
    if (read.every((r) => r === null) && liquidated.every((r) => r === null)) return [];
    let complete = !read.includes(null);
    // Markets: those positions are in, and those of liquidations not said yet.
    const markets = new Map<string, PerpMarket>();
    const notPerp = new Set<string>();
    const failed = new Set<string>();
    const ids = [...new Set([...read.flatMap((r) => (r ? r.positions.map((p) => p.marketId) : [])), ...liquidated.flatMap((r) => (r ? r.fresh.map((l) => l.marketId) : []))])];
    await Promise.all(
      ids.map((id) =>
        at(() => perpMarket(lcd, id, now() / 1000))
          .then((m) => void (m ? markets.set(id, m) : notPerp.add(id)))
          .catch(() => {
            failed.add(id);
            complete = false;
          }),
      ),
    );
    // Each fresh liquidation in a market read, confirmed on the LCD.
    const confirmed = new Map<string, { hash: string; time: number } | "no" | "failed">();
    await Promise.all(
      liquidated.flatMap((r) =>
        (r?.fresh ?? [])
          .filter((l) => markets.has(l.marketId))
          .map((l) =>
            at(() => liquidationTx(lcd, l)).then(
              (tx) => void confirmed.set(l.tradeId, tx ?? "no"),
              () => void confirmed.set(l.tradeId, "failed"),
            ),
          ),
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
            message: `Mark ${price(m.markPrice)}, liquidation near ${price(where.liquidation)}: ${away}.${sentence(extra)} Add margin or reduce it.`,
          } });
          alerted[key] = level as 1 | 2;
        } else if (was !== undefined && where.distance <= near * REARM) {
          // Not clear yet: still said.
          alerted[key] = was;
        }
      }
    }
    // Liquidations: each one confirmed is said; one that can't be yet waits, and holds the
    // next check's start at it.
    const told: { notice: Notice; key: string; id: string; once: string; time: number }[] = [];
    const handled = new Map<string, Record<string, number>>();
    const waiting = new Map<string, number[]>();
    for (const r of liquidated) {
      if (!r) continue;
      const done: Record<string, number> = {};
      const wait: number[] = r.later.map((l) => Date.parse(l.time));
      handled.set(r.key, done);
      waiting.set(r.key, wait);
      const said = s.liquidated[r.key]?.said ?? {};
      for (const l of r.fresh) {
        const time = Date.parse(l.time);
        const m = markets.get(l.marketId);
        const c = confirmed.get(l.tradeId);
        // What the node confirmed is what's said once: the indexer can list one liquidation
        // under any number of trade IDs, and at any time (run-8).
        const once = typeof c === "object" ? liquidationOnce(c.hash, l) : null;
        if (notPerp.has(l.marketId) || (c === "no" && t0 - time >= LOOK_BACK_MS)) {
          // Not a perp the wallet reads, or not on the user's node: passed over.
          done[l.tradeId] = time;
        } else if (!m || c === undefined || c === "failed" || c === "no" || !once) {
          wait.push(time);
        } else if (Object.hasOwn(said, once) || told.some((t) => t.once === once) || c.time < r.from - BLOCK_SLACK_MS) {
          // Said already, under another trade ID; or its block is older than this read
          // starts from (an old one the indexer dated as new): passed over.
          done[l.tradeId] = time;
        } else {
          const nonce = r.ids.indexOf(l.subaccountId);
          const extra = [nonce === 0 ? "" : `trading account ${nonce}`, several ? r.account.name : ""].filter(Boolean).join(" · ");
          told.push({ key: r.key, id: l.tradeId, once, time, notice: liquidatedNotice(network, l, m, extra, c.hash) });
        }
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
    for (const { notice, key, id, once, time } of told) {
      if (await d.show(notice)) {
        shown.push(notice);
        handled.get(key)![id] = time;
        handled.get(key)![once] = time;
      } else waiting.get(key)!.push(time); // the popup is open: said on a later check
    }
    // What the next check reads from, per account.
    const liq: Record<string, Seen> = {};
    for (const [key, seen] of Object.entries(s.liquidated)) {
      // Not followed now: only the trade IDs a fresh start could read again are kept.
      const said = keepSaid(seen.said, t0 - LOOK_BACK_MS);
      if (Object.keys(said).length > 0) liq[key] = { said };
    }
    for (const r of liquidated) {
      if (!r) continue;
      const from = Math.min(t0, Math.max(r.from, t0 - TRAIL_MS), ...waiting.get(r.key)!);
      liq[r.key] = { from, said: keepSaid({ ...(s.liquidated[r.key]?.said ?? {}), ...handled.get(r.key)! }, from) };
    }
    // A followed account whose read failed keeps where it was.
    for (const a of accounts) {
      const key = `${network} ${a.addresses[NETWORKS[network].evm]!.toLowerCase()}`;
      if (!liquidated.some((r) => r?.key === key) && s.liquidated[key]) liq[key] = s.liquidated[key]!;
    }
    // Written in the records' turn, for the accounts held then: a check that read the list
    // before a Reset or a removal doesn't write the gone account's entries back (run-8).
    await (d.turn ?? ownTurn)(async () => {
      const held = new Set((await d.accounts()).accounts.flatMap((a) => Object.values(a.addresses)).map((x) => x.toLowerCase()));
      if (held.size === 0) return;
      const mine = (k: string) => held.has(k.split(" ")[1] ?? "");
      const keep = <V>(o: Record<string, V>) => Object.fromEntries(Object.entries(o).filter(([k]) => mine(k)));
      await d.local.set({ [STATE]: { at: now(), alerted: keep(alerted), liquidated: keep(liq) } });
    });
    return shown;
  }

  return {
    /** One check, unless one ran within the last 2 minutes (`force`: run it anyway). What
     *  was shown. */
    tick(force = false): Promise<Notice[]> {
      running ??= check(force).finally(() => (running = null));
      return running;
    },
    /** Forget what was said (alerts or notifications turned off), and where each account's
     *  liquidations were read from, so turning them on again doesn't replay what happened
     *  meanwhile. Only the liquidations said in the last quarter of an hour stay, so the fresh
     *  start doesn't say those twice. */
    async forget(): Promise<void> {
      const s = await state();
      const liq: Record<string, Seen> = {};
      for (const [key, seen] of Object.entries(s.liquidated)) {
        const said = keepSaid(seen.said, now() - LOOK_BACK_MS);
        if (Object.keys(said).length > 0) liq[key] = { said };
      }
      if (Object.keys(liq).length === 0) await d.local.remove([STATE]);
      else await d.local.set({ [STATE]: { at: 0, alerted: {}, liquidated: liq } });
    },
  };
}
