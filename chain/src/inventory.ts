// What an account holds outside its balance: orderbook trading accounts (exchange
// subaccounts) and liquidity on Choice. All read from the chain, on the user's own endpoints;
// Choice's API is never asked about the account.
//
// - **Trading accounts.** A subaccount is the owner's 20-byte address and a 12-byte nonce.
//   No query lists an owner's subaccounts, so nonces 0 to `SUBACCOUNTS - 1` are asked
//   (the INJ orderbook's apps use the first few). Deposits come in the chain's decimal
//   format; available is what a withdrawal can take now, the rest backs open orders.
//   Derivative positions are listed as they stand.
// - **XYK liquidity.** A Choice XYK pair's share is the bank denom `factory/{pair}/lp`; the
//   pair names it (`pair {}`), and `pool {}` gives its assets and total shares, so a held
//   share is worth its part of each asset.
// - **CLMM liquidity.** Choice's CLMM position manager (pinned per network) holds every
//   position in the pools and issues the owner an NFT for each: `tokens { owner }`, page by
//   page, then `position_with_fees` for its pool, range, liquidity and fees owed. Amounts
//   come from the liquidity and the pool's price (`get_slot0`, a Q96 square root; Uniswap v3
//   math in floating point: display only).
//
// Reads go out side by side, at most `READS_AT_ONCE` at a time (shared across one inventory
// through a `Limit`): a public endpoint far away takes about half a second a read, and an
// account with a few pools needs dozens.

import type { Lcd } from "./lcd.ts";
import { ChainError, isObject } from "./pool.ts";

/** Subaccount nonces asked. */
export const SUBACCOUNTS = 10;
/** Reads one inventory has out at once. */
export const READS_AT_ONCE = 8;
const CONTRACT = /^inj1[02-9ac-hj-np-z]{38,58}$/;

/** Runs `f` once fewer than its `n` reads are out; the readers below share one. */
export type Limit = <R>(f: () => Promise<R>) => Promise<R>;

/** A `Limit` of `n` reads at once. Each read takes its own turn: never hold one while waiting
 *  for another. */
export function limit(n: number): Limit {
  if (!Number.isInteger(n) || n < 1) throw new RangeError("limit");
  let out = 0;
  const waiting: (() => void)[] = [];
  return async (f) => {
    if (out < n) out++;
    else await new Promise<void>((go) => waiting.push(go));
    try {
      return await f();
    } finally {
      // A finished read hands its turn to the next one waiting.
      const next = waiting.shift();
      if (next) next();
      else out--;
    }
  };
}

export type Deposit = { denom: string; available: bigint; total: bigint };
/** `cumulativeFundingEntry`: the market's funding total when the position last settled. */
export type Position = { marketId: string; long: boolean; quantity: string; entryPrice: string; margin: string; cumulativeFundingEntry: string };
export type Subaccount = { id: string; nonce: number; deposits: Deposit[]; positions: Position[] };
export type XykPosition = { pool: string; share: Deposit["denom"]; amount: bigint; totalShare: bigint; assets: { denom: string; amount: bigint }[] };
export type ClmmPosition = {
  /** The position's NFT ID at the manager. */
  id: string;
  pool: string;
  token0: string;
  token1: string;
  tickLower: number;
  tickUpper: number;
  liquidity: bigint;
  inRange: boolean;
  /** Base units, rounded down. */
  amount0: bigint;
  amount1: bigint;
  owed0: bigint;
  owed1: bigint;
  /** The pool's price now, a Q96 square root (token1 per token0, base units). */
  sqrtPrice: bigint;
};

/** The ID of `owner0x`'s subaccount `nonce`. */
export function subaccountId(owner0x: string, nonce: number): string {
  if (!/^0x[0-9a-fA-F]{40}$/.test(owner0x) || !Number.isInteger(nonce) || nonce < 0) throw new RangeError("subaccount");
  return `0x${owner0x.slice(2).toLowerCase()}${nonce.toString(16).padStart(24, "0")}`;
}

const BECH32 = "qpzry9x8gf2tvdw0s3jn54khce6mua7l";

/** The 20 bytes an `inj1…` address spells, as lowercase hex without `0x` (its checksum
 *  unchecked: the address is the chain's or the vault's own record). */
export function injHex(address: string): string | null {
  const m = /^inj1([02-9ac-hj-np-z]{32})[02-9ac-hj-np-z]{6}$/.exec(address);
  if (!m) return null;
  let bits = 0n;
  for (const ch of m[1]!) bits = (bits << 5n) | BigInt(BECH32.indexOf(ch));
  return bits.toString(16).padStart(40, "0");
}

/** Subaccount `id`'s nonce when it is `address`'s own, else null. */
export function ownNonce(address: string, id: unknown): number | null {
  const me = injHex(address);
  if (me === null || typeof id !== "string" || !/^0x[0-9a-fA-F]{64}$/.test(id) || id.slice(2, 42).toLowerCase() !== me) return null;
  const nonce = parseInt(id.slice(42), 16);
  return Number.isSafeInteger(nonce) ? nonce : null;
}

/** A chain decimal ("123.450000000000000000") as base units, rounded down; null if malformed. */
export function decFloor(s: unknown): bigint | null {
  if (typeof s !== "string") return null;
  const m = /^(-?)([0-9]{1,78})(?:\.[0-9]{1,18})?$/.exec(s);
  if (!m) return null;
  return m[1] ? -BigInt(m[2]!) : BigInt(m[2]!);
}

/** None, when the chain refused the read; anything else (the network) is thrown. */
function orNone(e: unknown): never[] {
  if (e instanceof ChainError) return [];
  throw e;
}

/** One subaccount's deposits with anything in them. Errors are thrown, not read as "none". */
export async function subaccountDeposits(lcd: Lcd, id: string): Promise<Deposit[]> {
  if (!/^0x[0-9a-f]{64}$/.test(id)) throw new RangeError("subaccount");
  const body = await lcd.get(`/injective/exchange/v2/exchange/subaccountDeposits?subaccount_id=${id}`);
  const map = isObject(body) && isObject(body["deposits"]) ? body["deposits"] : {};
  return Object.entries(map)
    .map(([denom, d]) => ({ denom, available: decFloor(isObject(d) ? d["available_balance"] : null) ?? 0n, total: decFloor(isObject(d) ? d["total_balance"] : null) ?? 0n }))
    .filter((d) => d.total > 0n || d.available > 0n);
}

/** One subaccount's derivative positions. Errors are thrown, not read as "none". */
export async function subaccountPositions(lcd: Lcd, id: string): Promise<Position[]> {
  if (!/^0x[0-9a-f]{64}$/.test(id)) throw new RangeError("subaccount");
  const body = await lcd.get(`/injective/exchange/v2/subaccount_positions/${id}`);
  const list = isObject(body) && Array.isArray(body["state"]) ? body["state"] : [];
  return list.flatMap((p: unknown) => {
    if (!isObject(p) || !isObject(p["position"]) || typeof p["market_id"] !== "string") return [];
    const q = p["position"];
    return [{ marketId: p["market_id"], long: q["isLong"] === true, quantity: String(q["quantity"] ?? "0"), entryPrice: String(q["entry_price"] ?? "0"), margin: String(q["margin"] ?? "0"), cumulativeFundingEntry: String(q["cumulative_funding_entry"] ?? "0") }];
  });
}

/** The account's trading subaccounts with anything in them, by nonce. */
export async function subaccounts(lcd: Lcd, owner0x: string, count = SUBACCOUNTS, at: Limit = limit(READS_AT_ONCE)): Promise<Subaccount[]> {
  const read = await Promise.all(
    Array.from({ length: count }, async (_, nonce) => {
      const id = subaccountId(owner0x, nonce);
      const [deposits, positions] = await Promise.all([at(() => subaccountDeposits(lcd, id)).catch(orNone), at(() => subaccountPositions(lcd, id)).catch(orNone)]);
      return { id, nonce, deposits, positions };
    }),
  );
  return read.filter((s) => s.deposits.length || s.positions.length);
}

/** The XYK shares among `held` (bank coins), each valued from its pair. Anyone can deploy a
 *  contract that answers `pair` and `pool` as a pair does and mint `factory/{it}/lp`, so a
 *  share counts only when `factory` (Choice's XYK factory) lists its contract as the pair for
 *  its two assets. Even then the pair's word is held to the bank: no more of a coin than the
 *  contract holds, no more shares than were issued. With no factory pinned, none count. */
export async function xykPositions(lcd: Lcd, held: readonly { denom: string; amount: string }[], factory: string | null, at: Limit = limit(READS_AT_ONCE)): Promise<XykPosition[]> {
  if (!factory) return [];
  const shares = held.flatMap((c) => {
    const m = /^factory\/(inj1[02-9ac-hj-np-z]{38,58})\/lp$/.exec(c.denom);
    const amount = m ? BigInt(c.amount) : 0n;
    return m && amount > 0n ? [{ pool: m[1]!, share: c.denom, amount }] : [];
  });
  const bank = async (path: string, key: string): Promise<bigint | null> => {
    const body = await at(() => lcd.get(path));
    const c = isObject(body) ? body[key] : undefined;
    return isObject(c) && typeof c["amount"] === "string" && /^[0-9]{1,78}$/.test(c["amount"]) ? BigInt(c["amount"]) : null;
  };
  const read = await Promise.all(
    shares.map(async ({ pool, share, amount }): Promise<XykPosition | null> => {
      const pair = await at(() => lcd.smart(pool, { pair: {} }));
      // The pair must name this share, or it's someone's token that only looks like one.
      if (!isObject(pair) || pair["liquidity_token"] !== share || !Array.isArray(pair["asset_infos"]) || pair["asset_infos"].length !== 2) return null;
      const infos = (pair["asset_infos"] as unknown[]).map(assetInfo);
      if (infos.some((i) => i === null)) return null;
      // And Choice's factory must say this contract is the pair for those two.
      const listed = await at(() => lcd.smart(factory, { pair: { asset_infos: infos } }));
      if (!isObject(listed) || listed["contract_addr"] !== pool || listed["liquidity_token"] !== share) return null;
      const p = await at(() => lcd.smart(pool, { pool: {} }));
      if (!isObject(p) || !Array.isArray(p["assets"]) || p["assets"].length !== 2 || typeof p["total_share"] !== "string" || !/^[0-9]{1,78}$/.test(p["total_share"])) return null;
      const totalShare = BigInt(p["total_share"]);
      if (totalShare === 0n) return null;
      const assets: { denom: string; amount: bigint }[] = [];
      for (const a of p["assets"] as unknown[]) {
        if (!isObject(a) || typeof a["amount"] !== "string" || !/^[0-9]{1,78}$/.test(a["amount"])) return null;
        const denom = tokenDenom(a["info"]);
        if (!denom) return null;
        assets.push({ denom, amount: BigInt(a["amount"]) });
      }
      const issued = await bank(`/cosmos/bank/v1beta1/supply/by_denom?denom=${encodeURIComponent(share)}`, "amount");
      if (issued === null || totalShare > issued || amount > issued) return null;
      for (const a of assets) {
        if (a.denom.startsWith("cw20:")) continue;
        const holds = await bank(`/cosmos/bank/v1beta1/balances/${encodeURIComponent(pool)}/by_denom?denom=${encodeURIComponent(a.denom)}`, "balance");
        if (holds === null || a.amount > holds) return null;
      }
      return { pool, share, amount, totalShare, assets: assets.map((a) => ({ denom: a.denom, amount: (a.amount * amount) / totalShare })) };
    }),
  );
  return read.filter((x) => x !== null);
}

/** A pair's asset info, rebuilt from its parts (so the factory is asked only what it should
 *  be), or null. */
const assetInfo = (t: unknown): { native_token: { denom: string } } | { token: { contract_addr: string } } | null => {
  const d = tokenDenom(t);
  if (!d || d.length > 200) return null;
  return d.startsWith("cw20:") ? { token: { contract_addr: d.slice(5) } } : { native_token: { denom: d } };
};

const tokenDenom = (t: unknown): string | null =>
  isObject(t) && isObject(t["native_token"]) && typeof t["native_token"]["denom"] === "string"
    ? t["native_token"]["denom"]
    : isObject(t) && isObject(t["token"]) && typeof t["token"]["contract_addr"] === "string"
      ? `cw20:${t["token"]["contract_addr"]}`
      : null;

/** Token amounts of a Uniswap v3 position: `liquidity` between two ticks at a Q96 sqrt price. */
export function clmmAmounts(liquidity: bigint, tickLower: number, tickUpper: number, sqrtPriceQ96: bigint): { amount0: bigint; amount1: bigint; inRange: boolean } {
  const L = Number(liquidity);
  const p = Number(sqrtPriceQ96) / 2 ** 96;
  const a = Math.pow(1.0001, tickLower / 2);
  const b = Math.pow(1.0001, tickUpper / 2);
  const floor = (x: number) => (Number.isFinite(x) && x > 0 ? BigInt(Math.floor(x)) : 0n);
  if (p <= a) return { amount0: floor((L * (b - a)) / (a * b)), amount1: 0n, inRange: false };
  if (p >= b) return { amount0: 0n, amount1: floor(L * (b - a)), inRange: false };
  return { amount0: floor((L * (b - p)) / (p * b)), amount1: floor(L * (p - a)), inRange: true };
}

/** `owner`'s Choice CLMM positions: the NFTs Choice's position manager issued it (every
 *  page, up to `ceiling` of them), each read with its fees owed, valued at its pool's price.
 *  Emptied ones are dropped before the `max` shown is counted: anyone can send position NFTs
 *  here, and empties can't push the account's own out. Past the ceiling or `max`,
 *  `seen.incomplete` is set: some may be missing (run-8). */
export async function clmmPositions(lcd: Lcd, manager: string, owner: string, o: { max?: number; ceiling?: number; seen?: { incomplete?: boolean } } = {}, at: Limit = limit(READS_AT_ONCE)): Promise<ClmmPosition[]> {
  const max = o.max ?? 200;
  const ceiling = o.ceiling ?? 500;
  const seen = o.seen ?? {};
  const ids: string[] = [];
  const have = new Set<string>();
  let after: string | undefined;
  for (;;) {
    const r = await at(() => lcd.smart(manager, { tokens: { owner, limit: 100, ...(after === undefined ? {} : { start_after: after }) } }));
    const page = isObject(r) && Array.isArray(r["tokens"]) ? (r["tokens"] as unknown[]).filter((t): t is string => typeof t === "string" && /^[0-9]{1,20}$/.test(t)) : [];
    for (const t of page) {
      if (have.has(t)) continue;
      have.add(t);
      ids.push(t);
    }
    if (page.length < 100 || page.at(-1) === after) break;
    if (ids.length >= ceiling) {
      seen.incomplete = true;
      break;
    }
    after = page.at(-1);
  }
  // Each pool's price is read once, however many positions are in it.
  const prices = new Map<string, Promise<bigint | null>>();
  const priceOf = (pool: string) => {
    let p = prices.get(pool);
    if (!p) {
      p = at(() => lcd.smart(pool, { get_slot0: {} })).then((slot0) => (isObject(slot0) && typeof slot0["sqrt_price"] === "string" && /^[0-9]{1,80}$/.test(slot0["sqrt_price"]) ? BigInt(slot0["sqrt_price"]) : null));
      prices.set(pool, p);
    }
    return p;
  };
  const uint = (v: unknown) => (typeof v === "string" && /^[0-9]{1,78}$/.test(v) ? BigInt(v) : 0n);
  const read = await Promise.all(
    ids.slice(0, ceiling).map(async (id): Promise<ClmmPosition | null> => {
      const r = await at(() => lcd.smart(manager, { position_with_fees: { token_id: id } }));
      const p = isObject(r) && isObject(r["position"]) ? r["position"] : null;
      if (!p || !isObject(r)) return null;
      const pool = p["pool_address"];
      const token0 = tokenDenom(p["token0"]);
      const token1 = tokenDenom(p["token1"]);
      if (typeof pool !== "string" || !CONTRACT.test(pool) || !token0 || !token1 || typeof p["tick_lower"] !== "number" || typeof p["tick_upper"] !== "number") return null;
      const sqrt = await priceOf(pool);
      if (!sqrt) return null;
      const liquidity = uint(r["liquidity"]);
      const owed0 = uint(r["tokens_owed_0"]);
      const owed1 = uint(r["tokens_owed_1"]);
      if (liquidity === 0n && owed0 === 0n && owed1 === 0n) return null;
      return { id, pool, token0, token1, tickLower: p["tick_lower"], tickUpper: p["tick_upper"], liquidity, owed0, owed1, sqrtPrice: sqrt, ...clmmAmounts(liquidity, p["tick_lower"], p["tick_upper"], sqrt) };
    }),
  );
  const held = read.filter((x) => x !== null);
  if (held.length > max) seen.incomplete = true;
  return held.slice(0, max);
}
