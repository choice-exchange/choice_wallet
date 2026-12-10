// Liquidity in Choice's EVM pools: a PancakeSwap Infinity deployment on Injective EVM. Its CL
// position manager holds every position in the pools and issues the owner an ERC721 for each.
//
// - **Which.** The manager doesn't enumerate an owner's tokens, so Blockscout's ERC721
//   transfers to the owner name the candidates and `ownerOf` says which are held now. Of
//   those, the ones with liquidity count (fees settle whenever liquidity changes, so one with
//   none owes nothing), newest first, up to `MAX_CL_POSITIONS`.
// - **What.** `positions(id)` gives the pool key (currency0, currency1, hooks, pool manager,
//   fee, parameters), the range, the liquidity and the fee growth inside the range when the
//   position last settled. The pool's ID is the key's keccak256, which the caller supplies
//   (this package has no hashing of its own).
// - **Worth.** The pool manager's `getSlot0` gives the price and tick; amounts follow as for a
//   Uniswap v3 position (`clmmAmounts`). Fees owed are the fee growth inside the range now,
//   from `getFeeGrowthGlobals` and the two ticks' `getPoolTickInfo`, less the growth when the
//   position last settled, times its liquidity (Uniswap v3's arithmetic, modulo 2^256).
//
// Tokens are named by their bank denom: the zero address is the chain's coin, and an ERC20 is
// whatever the erc20 module pairs it with, `evm:` + its address if nothing.

import type { EvmRpc } from "./evm.ts";
import type { EvmIndex } from "./evmindex.ts";
import { clmmAmounts, type ClmmPosition } from "./inventory.ts";
import { ChainError } from "./pool.ts";

/** Positions shown per account, of those with liquidity: the rest are left out, said to be. */
export const MAX_CL_POSITIONS = 50;
/** Position NFTs asked about per account (`ownerOf`, then `positions` for those held). */
const MAX_CANDIDATES = 200;

const POSITIONS = "0x99fbab88"; // positions(uint256)
const OWNER_OF = "0x6352211e"; // ownerOf(uint256)
const SLOT0 = "0xc815641c"; // getSlot0(bytes32)
const FEE_GROWTH = "0x9ec538c8"; // getFeeGrowthGlobals(bytes32)
const TICK_INFO = "0x5aa208a4"; // getPoolTickInfo(bytes32,int24)
/** A fee with this bit set is the hook's to set: the pool's `lpFee` (slot0) is the fee now. */
const DYNAMIC_FEE = 0x800000;
const ZERO = `0x${"0".repeat(40)}`;
const M256 = (1n << 256n) - 1n;

export type ClPosition = ClmmPosition & {
  /** The pool's fee now, in hundredths of a basis point (500 = 0.05%). */
  fee: number;
  /** The fee is the pool hook's to set, and changes. */
  dynamicFee?: true;
  /** The pool's tick spacing (from its key's parameters): where its whole range ends. */
  tickSpacing?: number;
  /** The pool's two tokens as the manager names them (lowercase; the zero address is INJ):
   *  what a decrease pays out. */
  currency0: string;
  currency1: string;
  /** The hook contract running the pool, when it isn't one of Choice's (lowercase): a pool
   *  outside Choice's that anyone could have opened, with a position minted to this account.
   *  The wallet won't add to it; taking out stays possible (run-8). */
  hooks?: string;
};

const MODIFY_LIQUIDITIES = "0xdd46508f"; // modifyLiquidities(bytes,uint256)

const call = (to: string, data: string) => ({ method: "eth_call", params: [{ to, data }, "latest"] });
const u256 = (n: bigint) => (n & M256).toString(16).padStart(64, "0");
/** An ABI return's words, or null if it isn't `n` or more of them. */
function words(r: unknown, n: number): string[] | null {
  if (typeof r !== "string" || !/^0x[0-9a-fA-F]*$/.test(r) || r.length < 2 + 64 * n) return null;
  return r.slice(2).match(/.{64}/g) ?? null;
}
const uint = (w: string) => BigInt(`0x${w}`);
const int = (w: string) => BigInt.asIntN(256, uint(w));
const address = (w: string) => (/^0{24}/.test(w) ? `0x${w.slice(24).toLowerCase()}` : null);

/** Uniswap v3's fees owed: the growth inside the range now less the growth when the position
 *  last settled, both Q128 per unit of liquidity, modulo 2^256. */
export function feesOwed(liquidity: bigint, insideNow: bigint, insideLast: bigint): bigint {
  return (((insideNow - insideLast) & M256) * liquidity) >> 128n;
}

/** The fee growth inside [lower, upper) at `tick`, from the pool's global growth and the two
 *  ticks' growth outside (Uniswap v3's `getFeeGrowthInside`). */
export function feeGrowthInside(tick: number, lower: number, upper: number, global: bigint, outsideLower: bigint, outsideUpper: bigint): bigint {
  const below = tick >= lower ? outsideLower : global - outsideLower;
  const above = tick < upper ? outsideUpper : global - outsideUpper;
  return (global - below - above) & M256;
}

/** `owner`'s positions at `manager`, held now, each valued at its pool's price with its fees
 *  owed. `keccak256` names a pool by its key; `denomOf` names a currency (an ERC20 address,
 *  lowercase) by the wallet's denom. `seen.incomplete` is set when some may be missing: the
 *  index didn't give every transfer, there were more than the wallet reads, or the chain
 *  wouldn't describe one (a position or its pool). An endpoint that's down is thrown. */
export async function clPositions(
  rpc: EvmRpc,
  index: EvmIndex | null,
  manager: string,
  owner: string,
  keccak256: (bytes: Uint8Array) => Uint8Array,
  denomOf: (address: string) => string,
  seen: { incomplete?: boolean } = {},
  ownHooks: readonly string[] = [],
): Promise<ClPosition[]> {
  if (!index) return [];
  const pm = manager.toLowerCase();
  const me = owner.toLowerCase();
  const missing = () => void (seen.incomplete = true);
  // Each token ID once, by value ("077" is #77).
  const ids = new Set<string>();
  for (const t of await index.nftTransfers(owner, undefined, seen)) {
    if (t.contract.toLowerCase() !== pm || !/^[0-9]{1,78}$/.test(t.tokenId)) continue;
    const n = BigInt(t.tokenId);
    if (n <= M256) ids.add(n.toString());
  }
  if (ids.size > MAX_CANDIDATES) missing();
  const named = [...ids].slice(0, MAX_CANDIDATES);
  if (named.length === 0) return [];
  const owners = await rpc.batch(named.map((id) => call(pm, `${OWNER_OF}${u256(BigInt(id))}`)));
  const held = named.filter((_, i) => {
    const r = owners[i];
    // A burned position's NFT is gone: `ownerOf` reverts. Any other refusal leaves it unknown.
    if (r instanceof ChainError) {
      if (!/revert/i.test(r.message)) missing();
      return false;
    }
    const w = words(r, 1);
    if (w === null) missing();
    return w !== null && address(w[0]!) === me;
  });
  return described(rpc, pm, held, keccak256, denomOf, missing, ownHooks);
}

/** The position a `modifyLiquidities` call adds liquidity to when its first action is an
 *  INCREASE, read by following its ABI offsets; null for anything else. The rules read the same
 *  calldata themselves and look its owner up by the ID they read, so an ID read differently
 *  here only leaves the owner unchecked there (run-8). */
export function increasedId(data: string): string | null {
  if (!/^0x[0-9a-fA-F]*$/.test(data) || data.slice(0, 10).toLowerCase() !== MODIFY_LIQUIDITIES) return null;
  const b = data.slice(10);
  const size = b.length / 2;
  const word = (at: number): bigint | null => (at >= 0 && at + 32 <= size ? BigInt(`0x${b.slice(at * 2, at * 2 + 64)}`) : null);
  // An ABI offset is counted from the start of the encoding that holds it.
  const offset = (base: number, at: number): number | null => {
    const v = word(base + at);
    return v === null || v >= BigInt(size) ? null : base + Number(v);
  };
  const payload = offset(0, 0);
  if (payload === null) return null;
  // The payload's bytes are abi.encode(bytes actions, bytes[] params).
  const plan = payload + 32;
  const actions = offset(plan, 0);
  const params = offset(plan, 32);
  if (actions === null || params === null || !word(actions) || b.slice((actions + 32) * 2, (actions + 33) * 2) !== "00") return null;
  if (!word(params)) return null;
  // params[0]'s bytes are abi.encode(tokenId, liquidity, amount0Max, amount1Max, hookData).
  const first = offset(params + 32, 0);
  const id = first === null ? null : word(first + 32);
  return id === null ? null : id.toString();
}

/** Who holds position `id` at `manager` now (lowercase), or null when the chain won't say: a
 *  burned position, or an endpoint that's down. */
export async function positionOwner(rpc: EvmRpc, manager: string, id: string): Promise<string | null> {
  if (!/^[0-9]{1,78}$/.test(id) || BigInt(id) > M256) return null;
  const [r] = await rpc.batch([call(manager, `${OWNER_OF}${u256(BigInt(id))}`)]);
  const w = r instanceof ChainError ? null : words(r, 1);
  return w === null ? null : address(w[0]!);
}

/** Position `id` at `manager` if `owner` holds it now with liquidity in it, valued as
 *  `clPositions` values each; null if not (burned, another's, or emptied). An endpoint that's
 *  down, or a position or pool the chain won't describe, is thrown. */
export async function clPosition(
  rpc: EvmRpc,
  manager: string,
  owner: string,
  id: string,
  keccak256: (bytes: Uint8Array) => Uint8Array,
  denomOf: (address: string) => string,
  ownHooks: readonly string[] = [],
): Promise<ClPosition | null> {
  if (!/^[0-9]{1,78}$/.test(id) || BigInt(id) > M256) return null;
  const pm = manager.toLowerCase();
  const n = BigInt(id).toString();
  const [r] = await rpc.batch([call(pm, `${OWNER_OF}${u256(BigInt(n))}`)]);
  if (r instanceof ChainError) {
    if (/revert/i.test(r.message)) return null;
    throw r;
  }
  const w = words(r, 1);
  if (w === null) throw new ChainError(-1, "the position manager's answer couldn't be read");
  if (address(w[0]!) !== owner.toLowerCase()) return null;
  let unread = false;
  const [p] = await described(rpc, pm, [n], keccak256, denomOf, () => void (unread = true), ownHooks);
  if (unread) throw new ChainError(-1, "the chain wouldn't describe this position");
  return p ?? null;
}

/** Positions `held` (IDs, each held now) at manager `pm`, with liquidity, valued. `missing`
 *  is called for one the chain wouldn't describe. A pool keyed to a hook not in `ownHooks`
 *  (or with hook bits set and no hook) is marked as outside Choice's. */
async function described(
  rpc: EvmRpc,
  pm: string,
  held: string[],
  keccak256: (bytes: Uint8Array) => Uint8Array,
  denomOf: (address: string) => string,
  missing: () => void,
  ownHooks: readonly string[],
): Promise<ClPosition[]> {
  const own = new Set(ownHooks.map((h) => h.toLowerCase()));
  if (held.length === 0) return [];

  const answers = await rpc.batch(held.map((id) => call(pm, `${POSITIONS}${u256(BigInt(id))}`)));
  const all = held.flatMap((id, i) => {
    const w = words(answers[i], 11);
    const [c0, c1, hooks, poolManager] = w ? [address(w[0]!), address(w[1]!), address(w[2]!), address(w[3]!)] : [];
    if (!w || !c0 || !c1 || !hooks || !poolManager) return (missing(), []);
    const liquidity = uint(w[8]!);
    if (liquidity === 0n) return [];
    const key = Uint8Array.from(w.slice(0, 6).join("").match(/../g)!, (h) => parseInt(h, 16));
    const poolId = Array.from(keccak256(key), (b) => b.toString(16).padStart(2, "0")).join("");
    // The key's parameters: the hooks' bitmap in the low 16 bits, the tick spacing (int24) next.
    const spacing = Number(BigInt.asIntN(24, uint(w[5]!) >> 16n));
    const hookBits = uint(w[5]!) & 0xffffn;
    const outside = hooks === ZERO ? hookBits !== 0n : !own.has(hooks);
    return [{ id, c0, c1, hooks: outside ? hooks : null, poolManager, poolId, fee: Number(uint(w[4]!) & 0xffffffn), spacing, lower: Number(int(w[6]!)), upper: Number(int(w[7]!)), liquidity, last0: uint(w[9]!), last1: uint(w[10]!) }];
  });
  if (all.length > MAX_CL_POSITIONS) missing();
  const read = all.slice(0, MAX_CL_POSITIONS);
  if (read.length === 0) return [];
  // Each pool once: its price and fee growth, and every tick a position here is bounded by.
  type Pool = { manager: string; id: string; ticks: Set<number> };
  const pools = new Map<string, Pool>();
  for (const p of read) {
    const k = `${p.poolManager}:${p.poolId}`;
    const pool = pools.get(k) ?? { manager: p.poolManager, id: p.poolId, ticks: new Set<number>() };
    pool.ticks.add(p.lower).add(p.upper);
    pools.set(k, pool);
  }
  const list = [...pools.entries()];
  const calls = list.flatMap(([, pool]) => [
    call(pool.manager, `${SLOT0}${pool.id}`),
    call(pool.manager, `${FEE_GROWTH}${pool.id}`),
    ...[...pool.ticks].map((t) => call(pool.manager, `${TICK_INFO}${pool.id}${u256(BigInt(t))}`)),
  ]);
  const out = await rpc.batch(calls);
  type State = { sqrt: bigint; tick: number; lpFee: number; global0: bigint; global1: bigint; outside: Map<number, [bigint, bigint]> };
  const state = new Map<string, State | null>();
  let at = 0;
  for (const [k, pool] of list) {
    const slot0 = words(out[at++], 4);
    const growth = words(out[at++], 2);
    const outside = new Map<number, [bigint, bigint]>();
    let whole = slot0 !== null && growth !== null;
    for (const t of pool.ticks) {
      const w = words(out[at++], 4);
      if (w) outside.set(t, [uint(w[2]!), uint(w[3]!)]);
      else whole = false;
    }
    state.set(k, whole ? { sqrt: uint(slot0![0]!), tick: Number(int(slot0![1]!)), lpFee: Number(uint(slot0![3]!) & 0xffffffn), global0: uint(growth![0]!), global1: uint(growth![1]!), outside } : null);
  }

  return read.flatMap((p): ClPosition[] => {
    const s = state.get(`${p.poolManager}:${p.poolId}`);
    // A pool with liquidity in it has a price: none is a read that went wrong.
    if (!s || s.sqrt === 0n) return (missing(), []);
    const [lo0, lo1] = s.outside.get(p.lower)!;
    const [hi0, hi1] = s.outside.get(p.upper)!;
    const owed0 = feesOwed(p.liquidity, feeGrowthInside(s.tick, p.lower, p.upper, s.global0, lo0, hi0), p.last0);
    const owed1 = feesOwed(p.liquidity, feeGrowthInside(s.tick, p.lower, p.upper, s.global1, lo1, hi1), p.last1);
    const dynamic = (p.fee & DYNAMIC_FEE) !== 0;
    return [
      {
        id: p.id,
        pool: `0x${p.poolId}`,
        token0: p.c0 === ZERO ? denomOf(ZERO) : denomOf(p.c0),
        token1: p.c1 === ZERO ? denomOf(ZERO) : denomOf(p.c1),
        tickLower: p.lower,
        tickUpper: p.upper,
        liquidity: p.liquidity,
        owed0,
        owed1,
        sqrtPrice: s.sqrt,
        ...clmmAmounts(p.liquidity, p.lower, p.upper, s.sqrt),
        fee: dynamic ? s.lpFee : p.fee,
        ...(dynamic ? { dynamicFee: true as const } : {}),
        ...(p.spacing > 0 ? { tickSpacing: p.spacing } : {}),
        currency0: p.c0,
        currency1: p.c1,
        ...(p.hooks ? { hooks: p.hooks } : {}),
      },
    ];
  });
}
