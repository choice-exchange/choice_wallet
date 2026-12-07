// Liquidity in Choice's EVM pools: a PancakeSwap Infinity deployment on Injective EVM. Its CL
// position manager holds every position in the pools and issues the owner an ERC721 for each.
//
// - **Which.** The manager doesn't enumerate an owner's tokens, so Blockscout's ERC721
//   transfers to the owner name the candidates and `ownerOf` says which are held now.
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

/** Positions read per account: the rest are left out. */
export const MAX_CL_POSITIONS = 50;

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
};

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
 *  lowercase) by the wallet's denom. A position the chain won't describe is left out. */
export async function clPositions(
  rpc: EvmRpc,
  index: EvmIndex | null,
  manager: string,
  owner: string,
  keccak256: (bytes: Uint8Array) => Uint8Array,
  denomOf: (address: string) => string,
): Promise<ClPosition[]> {
  if (!index) return [];
  const pm = manager.toLowerCase();
  const me = owner.toLowerCase();
  const named = [...new Set((await index.nftTransfers(owner)).filter((t) => t.contract.toLowerCase() === pm).map((t) => t.tokenId))]
    .filter((id) => /^[0-9]{1,78}$/.test(id))
    .slice(0, MAX_CL_POSITIONS);
  if (named.length === 0) return [];
  const owners = await rpc.batch(named.map((id) => call(pm, `${OWNER_OF}${u256(BigInt(id))}`)));
  const held = named.filter((_, i) => {
    const w = words(owners[i], 1);
    return w !== null && address(w[0]!) === me;
  });
  if (held.length === 0) return [];

  const answers = await rpc.batch(held.map((id) => call(pm, `${POSITIONS}${u256(BigInt(id))}`)));
  const read = held.flatMap((id, i) => {
    const w = words(answers[i], 11);
    if (!w) return [];
    const [c0, c1, poolManager] = [address(w[0]!), address(w[1]!), address(w[3]!)];
    if (!c0 || !c1 || !poolManager) return [];
    const key = Uint8Array.from(w.slice(0, 6).join("").match(/../g)!, (h) => parseInt(h, 16));
    const poolId = Array.from(keccak256(key), (b) => b.toString(16).padStart(2, "0")).join("");
    return [{ id, c0, c1, poolManager, poolId, fee: Number(uint(w[4]!) & 0xffffffn), lower: Number(int(w[6]!)), upper: Number(int(w[7]!)), liquidity: uint(w[8]!), last0: uint(w[9]!), last1: uint(w[10]!) }];
  });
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
    if (!s || s.sqrt === 0n) return [];
    const [lo0, lo1] = s.outside.get(p.lower)!;
    const [hi0, hi1] = s.outside.get(p.upper)!;
    const owed0 = feesOwed(p.liquidity, feeGrowthInside(s.tick, p.lower, p.upper, s.global0, lo0, hi0), p.last0);
    const owed1 = feesOwed(p.liquidity, feeGrowthInside(s.tick, p.lower, p.upper, s.global1, lo1, hi1), p.last1);
    if (p.liquidity === 0n && owed0 === 0n && owed1 === 0n) return [];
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
      },
    ];
  });
}
