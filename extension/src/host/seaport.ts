// Seaport listings this wallet signed (run-5). Seaport ends all of an account's orders by
// moving its counter with `incrementCounter()`, by the last block's hash. Injective's EVM
// answers BLOCKHASH with zero (its stored headers carry no validator hash), so there that
// cancels nothing, and a listing ends only by `cancel()` with the order as signed, which only
// its signer has. So the wallet keeps each Seaport 1.6 order it signs, until it ends, and
// Approvals lists those still open, each with a cancel. A listing signed with this key
// elsewhere isn't known here, and Approvals says so.

import { isObject, NETWORKS, SEAPORT, type EvmRpc } from "@choice-wallet/chain";
import { keccak_256 } from "@noble/hashes/sha3";

import type { Store } from "./service";
import type { Turn } from "./util";

/** Records kept per account and chain; the oldest go first. */
const MAX_RECORDS = 100;
/** Orders checked on chain at once. */
const MAX_CHECKS = 50;
/** Items one order may carry for the wallet to keep it (the vault's own cancel takes as many). */
const MAX_ITEMS = 100;

/** An offered item, for the screen: what kind, which contract and, for an NFT, which one. */
export interface SeaportOffer {
  /** Seaport's item type: 0 the coin, 1 an ERC20, 2 an ERC721, 3 an ERC1155, 4 and 5 any of
   *  a collection (by criteria). */
  kind: number;
  token: string;
  id: string;
  amount: string;
}

/** One order this wallet signed, as signed. */
export interface SeaportOrder {
  /** Seaport's order hash (the EIP-712 struct hash of the order). */
  hash: string;
  /** The order's fields as signed, for `cancel()`. */
  order: Record<string, unknown>;
  /** Unix seconds when it stops being fillable. */
  end: number;
  /** Decimal: the counter it was signed under. */
  counter: string;
  offer: SeaportOffer[];
}

type Records = Record<string, SeaportOrder[]>;
const key = (chain: string, owner: string) => `${chain} ${owner}`.toLowerCase();

const enc = new TextEncoder();
const hex = (b: Uint8Array) => Array.from(b, (x) => x.toString(16).padStart(2, "0")).join("");
const keccak = (parts: string[]) => hex(keccak_256(Uint8Array.from((parts.join("").match(/../g) ?? []).map((h) => parseInt(h, 16)))));
const typeHash = (s: string) => hex(keccak_256(enc.encode(s)));
const OFFER_ITEM = "OfferItem(uint8 itemType,address token,uint256 identifierOrCriteria,uint256 startAmount,uint256 endAmount)";
const CONSIDERATION_ITEM = "ConsiderationItem(uint8 itemType,address token,uint256 identifierOrCriteria,uint256 startAmount,uint256 endAmount,address recipient)";
const ORDER = `OrderComponents(address offerer,address zone,OfferItem[] offer,ConsiderationItem[] consideration,uint8 orderType,uint256 startTime,uint256 endTime,bytes32 zoneHash,uint256 salt,bytes32 conduitKey,uint256 counter)${CONSIDERATION_ITEM}${OFFER_ITEM}`;

/** An unsigned integer as the vault reads it: a JSON number only while exact, or a decimal or
 *  hex string. */
function uint(v: unknown): bigint | null {
  if (typeof v === "number") return Number.isSafeInteger(v) && v >= 0 ? BigInt(v) : null;
  if (typeof v !== "string" || !/^(0[xX][0-9a-fA-F]{1,64}|[0-9]{1,78})$/.test(v)) return null;
  const n = BigInt(v.replace(/^0X/, "0x"));
  return n < 1n << 256n ? n : null;
}
const addr = (v: unknown) => (typeof v === "string" && /^0[xX][0-9a-fA-F]{40}$/.test(v) ? `0x${v.slice(2).toLowerCase()}` : null);
const bytes32 = (v: unknown) => (typeof v === "string" && /^0x[0-9a-fA-F]{64}$/.test(v) ? v.slice(2).toLowerCase() : null);
const w = (n: bigint) => n.toString(16).padStart(64, "0");
const wa = (a: string) => a.slice(2).padStart(64, "0");
const seconds = (n: bigint) => (n > BigInt(Number.MAX_SAFE_INTEGER) ? Number.MAX_SAFE_INTEGER : Number(n));

/** Seaport's order hash of `m` (an OrderComponents), or null for one the vault couldn't cancel
 *  as it stands (a field missing or out of range, or more items than it takes). */
export function orderHash(m: Record<string, unknown>): string | null {
  const [offerer, zone, orderType, start, end, zoneHash, salt, conduitKey, counter] = [
    addr(m["offerer"]),
    addr(m["zone"]),
    uint(m["orderType"]),
    uint(m["startTime"]),
    uint(m["endTime"]),
    bytes32(m["zoneHash"]),
    uint(m["salt"]),
    bytes32(m["conduitKey"]),
    uint(m["counter"]),
  ];
  if (!offerer || !zone || orderType === null || orderType > 4n || start === null || end === null || !zoneHash || salt === null || !conduitKey || counter === null) return null;
  const items = (list: unknown, recipient: boolean): string | null => {
    if (!Array.isArray(list) || list.length > MAX_ITEMS) return null;
    const hashes: string[] = [];
    for (const i of list) {
      if (!isObject(i)) return null;
      const [kind, token, id, from, to] = [uint(i["itemType"]), addr(i["token"]), uint(i["identifierOrCriteria"]), uint(i["startAmount"]), uint(i["endAmount"])];
      const who = recipient ? addr(i["recipient"]) : "";
      if (kind === null || kind > 5n || !token || id === null || from === null || to === null || who === null) return null;
      hashes.push(keccak([typeHash(recipient ? CONSIDERATION_ITEM : OFFER_ITEM), w(kind), wa(token), w(id), w(from), w(to), ...(recipient ? [wa(who)] : [])]));
    }
    return keccak(hashes);
  };
  const [offer, consideration] = [items(m["offer"], false), items(m["consideration"], true)];
  if (offer === null || consideration === null) return null;
  return `0x${keccak([typeHash(ORDER), wa(offerer), wa(zone), offer, consideration, w(orderType), w(start), w(end), zoneHash, w(salt), conduitKey, w(counter)])}`;
}

/** Typed data, parsed; null when it isn't an object. */
function parsed(typed: unknown): Record<string, unknown> | null {
  let td: unknown = typed;
  if (typeof td === "string") {
    try {
      td = JSON.parse(td);
    } catch {
      return null;
    }
  }
  return isObject(td) && isObject(td["domain"]) && isObject(td["message"]) ? td : null;
}

/** A Seaport order signature at any Seaport address (what the rules weigh against a dollar's
 *  worth, so the host fetches prices for it). */
export function seaportOrder(typed: unknown): boolean {
  const td = parsed(typed);
  return !!td && (td["domain"] as Record<string, unknown>)["name"] === "Seaport" && (td["primaryType"] === "OrderComponents" || td["primaryType"] === "BulkOrder");
}

/** The tokens a Seaport signature's orders give as ERC20s (item type 1), lowercase, at most
 *  `max`: an ERC721 named so moves the NFT whose ID is the amount (Seaport's ERC20 transfer
 *  takes an empty return from a contract), which the host checks for (run-10). */
export function seaportTokenGives(typed: unknown, max: number): string[] {
  const td = parsed(typed);
  const leaves = td ? leavesOf(td) : null;
  const out = new Set<string>();
  for (const m of leaves ?? []) {
    const offer = isObject(m) && Array.isArray(m["offer"]) ? m["offer"] : [];
    for (const i of offer) {
      const a = isObject(i) && uint(i["itemType"]) === 1n ? addr(i["token"]) : null;
      if (a && out.size < max) out.add(a);
    }
  }
  return [...out];
}

/** Seaport 1.6 caps a bulk signature's tree at this height. */
const MAX_HEIGHT = 24;

/** The orders a Seaport signature's message holds: the one `OrderComponents`, or every leaf of
 *  a `BulkOrder`'s tree (each a pair of subtrees down to the orders); null for a tree that
 *  isn't one. Any other struct makes no order Seaport takes. */
function leavesOf(td: Record<string, unknown>): unknown[] | null {
  const m = td["message"] as Record<string, unknown>;
  if (td["primaryType"] === "OrderComponents") return [m];
  if (td["primaryType"] !== "BulkOrder") return [];
  const out: unknown[] = [];
  const walk = (node: unknown, depth: number): boolean => {
    if (!Array.isArray(node)) {
      out.push(node);
      return depth > 0;
    }
    return depth < MAX_HEIGHT && node.length === 2 && node.every((n) => walk(n, depth + 1));
  };
  return walk(m["tree"], 0) ? out : null;
}

/** The orders a Seaport 1.6 signature (at Seaport 1.6's own address) makes for `signer`, and
 *  its chain (`eip155:<id>`): one for an `OrderComponents`, one per leaf of a `BulkOrder`
 *  (run-6: a bulk signature lists every order in its tree at once). A leaf naming another
 *  offerer is none: Seaport takes a signature only from the order's offerer (a bulk tree's
 *  padding names the zero address). null for anything else; "unkept" for one the wallet
 *  couldn't keep to cancel (a leaf it can't read as the vault's cancel takes it, or more orders
 *  than it keeps). */
export function ordersOf(typed: unknown, signer: string): { chain: string; orders: SeaportOrder[] } | "unkept" | null {
  const td = parsed(typed);
  if (!td) return null;
  const domain = td["domain"] as Record<string, unknown>;
  if (domain["name"] !== "Seaport" || addr(domain["verifyingContract"]) !== SEAPORT.toLowerCase()) return null;
  const leaves = leavesOf(td);
  if (leaves === null) return "unkept";
  if (leaves.length === 0) return null;
  const id = uint(domain["chainId"]);
  if (id === null || id === 0n) return "unkept";
  const me = signer.toLowerCase();
  const orders: SeaportOrder[] = [];
  for (const m of leaves) {
    const offerer = isObject(m) ? addr(m["offerer"]) : null;
    if (!offerer) return "unkept";
    if (offerer !== me) continue;
    const o = m as Record<string, unknown>;
    const hash = orderHash(o);
    if (!hash) return "unkept";
    const offer = (o["offer"] as Record<string, unknown>[]).slice(0, 3).map((i) => ({ kind: Number(uint(i["itemType"])), token: addr(i["token"])!, id: uint(i["identifierOrCriteria"])!.toString(), amount: uint(i["startAmount"])!.toString() }));
    if (!orders.some((x) => x.hash === hash)) orders.push({ hash, order: o, end: seconds(uint(o["endTime"])!), counter: uint(o["counter"])!.toString(), offer });
  }
  return orders.length > MAX_RECORDS ? "unkept" : { chain: `eip155:${id}`, orders };
}

/** A Seaport 1.6 signature the wallet couldn't keep the orders of: it isn't signed, since on a
 *  chain where cancel-all does nothing they could then never be cancelled here. */
export function unkept(typed: unknown, signer: string): boolean {
  return ordersOf(typed, signer) === "unkept";
}

const GET_COUNTER = "0xf07ec373";
const INCREMENT_COUNTER = "0x5b34b966";
const ORDER_STATUS = "0x46423aa7";

/** Whether Seaport's `incrementCounter()` would leave `owner`'s counter where it is on the chain
 *  `rpc` serves: true there (it would cancel nothing), false where it moves it, null when the
 *  endpoint couldn't say. */
export async function counterStuck(rpc: EvmRpc, owner: string): Promise<boolean | null> {
  try {
    const [now, next] = await rpc.batch([
      { method: "eth_call", params: [{ to: SEAPORT, data: `${GET_COUNTER}${wa(owner.toLowerCase())}` }, "latest"] },
      { method: "eth_call", params: [{ from: owner, to: SEAPORT, data: INCREMENT_COUNTER }, "latest"] },
    ]);
    const n = (r: unknown) => (typeof r === "string" && /^0x[0-9a-fA-F]{64}$/.test(r) ? BigInt(r) : null);
    const [a, b] = [n(now), n(next)];
    return a === null || b === null ? null : a === b;
  } catch {
    return null;
  }
}

/** Whether Seaport's cancel-all would cancel anything for `owner` on the chain `caip2`, as
 *  `rpc` answers: "moves" where the counter moves, "stuck" where it doesn't. Where the probe
 *  can't answer: "stuck" on Injective's EVM, where BLOCKHASH is zero (run-6: it failed open
 *  to "cancels every listing"), and "unknown" elsewhere, which the review says. */
export async function cancelAllState(rpc: EvmRpc | null, owner: string, caip2: string): Promise<"moves" | "stuck" | "unknown"> {
  const probe = rpc ? await counterStuck(rpc, owner) : null;
  if (probe !== null) return probe ? "stuck" : "moves";
  return Object.values(NETWORKS).some((n) => n.evm === caip2) ? "stuck" : "unknown";
}

/** `turn`: the queue the account records share, so a pruning never undoes a record. */
export function createSeaport(local: Store, now: () => number = () => Math.floor(Date.now() / 1000), turn: Turn = (work) => work()) {
  async function all(): Promise<Records> {
    const { seaport_signed } = await local.get(["seaport_signed"]);
    return isObject(seaport_signed) ? (seaport_signed as Records) : {};
  }

  /** Keep the orders of a Seaport signature `owner` just made, before it goes to the site, in
   *  the records' turn. One the wallet can't keep, or whose keeping would push out a listing
   *  signed before that hasn't ended, is refused (thrown), and the caller doesn't return the
   *  signature (run-8: two windows each passed `crowds` at review, and signing both evicted an
   *  open listing that has no cancel on Injective's EVM). */
  async function record(owner: string, typed: unknown): Promise<void> {
    const got = ordersOf(typed, owner);
    if (got === "unkept") throw new RangeError("The wallet couldn't keep this Seaport listing to cancel it later, so it isn't sent.");
    if (!got || got.orders.length === 0) return;
    const hashes = new Set(got.orders.map((o) => o.hash));
    await turn(async () => {
      const records = await all();
      const k = key(got.chain, owner);
      const at = now();
      const before = (records[k] ?? []).filter((o) => o.end >= at && !hashes.has(o.hash));
      if (before.length > 0 && before.length + got.orders.length > MAX_RECORDS) {
        throw new RangeError("The wallet keeps at most 100 Seaport listings to cancel. This one would push out a listing you signed before that hasn't ended, so it isn't sent.");
      }
      const kept = [...before, ...got.orders];
      // Past the cap the oldest go, and until the last of them ends the wallet says it can't
      // tell they were all cancelled: an open listing is never dropped unsaid.
      const dropped = kept.slice(0, Math.max(0, kept.length - MAX_RECORDS));
      const { seaport_overflow } = await local.get(["seaport_overflow"]);
      const over = isObject(seaport_overflow) ? (seaport_overflow as Record<string, number>) : {};
      const until = Math.max(over[k] ?? 0, ...dropped.map((o) => o.end));
      await local.set({
        seaport_signed: { ...records, [k]: kept.slice(-MAX_RECORDS) },
        ...(dropped.length > 0 ? { seaport_overflow: { ...over, [k]: until } } : {}),
      });
    });
  }

  /** Whether keeping the orders of `typed`, a signature `owner` is about to make, would push
   *  out of the records a listing signed before that hasn't ended. On a chain where cancel-all
   *  does nothing, a listing no longer kept can't be cancelled here, so such a signature isn't
   *  made (run-7: one bulk signature of 100 orders dropped every earlier listing). */
  async function crowds(owner: string, typed: unknown): Promise<boolean> {
    const got = ordersOf(typed, owner);
    if (!got || got === "unkept" || got.orders.length === 0) return false;
    const hashes = new Set(got.orders.map((o) => o.hash));
    const at = now();
    const before = ((await all())[key(got.chain, owner)] ?? []).filter((o) => o.end >= at && !hashes.has(o.hash));
    return before.length > 0 && before.length + got.orders.length > MAX_RECORDS;
  }

  /** The order `owner` signed on `chain` with hash `hash`, unexpired. */
  async function find(chain: string, owner: string, hash: string): Promise<SeaportOrder | null> {
    return ((await all())[key(chain, owner)] ?? []).find((o) => o.hash === hash.toLowerCase() && o.end >= now()) ?? null;
  }

  /** The orders `owner` signed on `chain` that may still be filled: unexpired, and neither
   *  cancelled, filled, nor left behind by the counter as far as `rpc` says (null: it couldn't
   *  say). One that couldn't be checked counts as open, and is said to be unchecked. */
  async function live(chain: string, owner: string, rpc: EvmRpc | null): Promise<{ orders: SeaportOrder[]; unchecked: boolean }> {
    const at = now();
    const mine = ((await all())[key(chain, owner)] ?? []).filter((o) => o.end >= at);
    const { seaport_overflow } = await local.get(["seaport_overflow"]);
    const over = isObject(seaport_overflow) ? (seaport_overflow as Record<string, number>)[key(chain, owner)] : undefined;
    let unchecked = typeof over === "number" && over >= at;
    if (mine.length === 0) return { orders: [], unchecked };
    if (!rpc) return { orders: mine, unchecked: true };
    // The newest first: past the cap the rest count as open, unchecked.
    const checked = mine.slice(-MAX_CHECKS);
    const out = mine.slice(0, -MAX_CHECKS);
    if (out.length > 0) unchecked = true;
    try {
      const answers = await rpc.batch([
        { method: "eth_call", params: [{ to: SEAPORT, data: `${GET_COUNTER}${wa(owner.toLowerCase())}` }, "latest"] },
        ...checked.map((o) => ({ method: "eth_call", params: [{ to: SEAPORT, data: `${ORDER_STATUS}${o.hash.slice(2)}` }, "latest"] })),
      ]);
      const c = answers[0];
      const counter = typeof c === "string" && /^0x[0-9a-fA-F]{64}$/.test(c) ? BigInt(c) : null;
      checked.forEach((o, i) => {
        const s = answers[i + 1];
        // getOrderStatus: isValidated, isCancelled, totalFilled, totalSize.
        if (counter === null || typeof s !== "string" || !/^0x[0-9a-fA-F]{256}$/.test(s)) {
          unchecked = true;
          out.push(o);
          return;
        }
        const word = (n: number) => BigInt(`0x${s.slice(2 + 64 * n, 66 + 64 * n)}`);
        const [cancelled, filled, size] = [word(1) !== 0n, word(2), word(3)];
        if (counter === BigInt(o.counter) && !cancelled && !(size > 0n && filled >= size)) out.push(o);
      });
    } catch {
      return { orders: mine, unchecked: true };
    }
    return { orders: out, unchecked };
  }

  // A reset removes them with the wallet's records; a removed account's go in its pruning
  // (service.ts, forgetGone).
  return { record, crowds, find, live };
}

export type SeaportRecords = ReturnType<typeof createSeaport>;
