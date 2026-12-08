// Concentrated liquidity's integer arithmetic, as the pools run it (Uniswap v3's TickMath,
// SqrtPriceMath and LiquidityAmounts, which PancakeSwap Infinity's CL pools share): the square
// root price at a tick, the liquidity amounts of two tokens buy across a range, and what a
// liquidity costs in each. Prices are Q64.96 square roots of token1 per token0, base units.

const Q96 = 1n << 96n;
const MAX_UINT256 = (1n << 256n) - 1n;
export const MIN_TICK = -887272;
export const MAX_TICK = 887272;

/** Each bit of |tick|'s factor, Q128 (TickMath.getSqrtRatioAtTick). */
const FACTORS: readonly [number, bigint][] = [
  [0x2, 0xfff97272373d413259a46990580e213an],
  [0x4, 0xfff2e50f5f656932ef12357cf3c7fdccn],
  [0x8, 0xffe5caca7e10e4e61c3624eaa0941cd0n],
  [0x10, 0xffcb9843d60f6159c9db58835c926644n],
  [0x20, 0xff973b41fa98c081472e6896dfb254c0n],
  [0x40, 0xff2ea16466c96a3843ec78b326b52861n],
  [0x80, 0xfe5dee046a99a2a811c461f1969c3053n],
  [0x100, 0xfcbe86c7900a88aedcffc83b479aa3a4n],
  [0x200, 0xf987a7253ac413176f2b074cf7815e54n],
  [0x400, 0xf3392b0822b70005940c7a398e4b70f3n],
  [0x800, 0xe7159475a2c29b7443b29c7fa6e889d9n],
  [0x1000, 0xd097f3bdfd2022b8845ad8f792aa5825n],
  [0x2000, 0xa9f746462d870fdf8a65dc1f90e061e5n],
  [0x4000, 0x70d869a156d2a1b890bb3df62baf32f7n],
  [0x8000, 0x31be135f97d08fd981231505542fcfa6n],
  [0x10000, 0x9aa508b5b7a84e1c677de54f3e99bc9n],
  [0x20000, 0x5d6af8dedb81196699c329225ee604n],
  [0x40000, 0x2216e584f5fa1ea926041bedfe98n],
  [0x80000, 0x48a170391f7dc42444e8fa2n],
];

/** The square root price at `tick`, Q64.96, rounded up as the pools round it. */
export function sqrtAtTick(tick: number): bigint {
  if (!Number.isInteger(tick) || tick < MIN_TICK || tick > MAX_TICK) throw new RangeError(`tick ${tick}`);
  const abs = Math.abs(tick);
  let ratio = abs & 0x1 ? 0xfffcb933bd6fad37aa2d162d1a594001n : 1n << 128n;
  for (const [bit, f] of FACTORS) if (abs & bit) ratio = (ratio * f) >> 128n;
  if (tick > 0) ratio = MAX_UINT256 / ratio;
  return (ratio >> 32n) + (ratio % (1n << 32n) === 0n ? 0n : 1n);
}

const divUp = (a: bigint, b: bigint) => (a + b - 1n) / b;
const order = (a: bigint, b: bigint): [bigint, bigint] => (a > b ? [b, a] : [a, b]);

/** Liquidity `amount0` of token0 buys between two prices (rounded down). */
function liquidity0(a: bigint, b: bigint, amount0: bigint): bigint {
  const [lo, hi] = order(a, b);
  return hi === lo ? 0n : (amount0 * ((lo * hi) / Q96)) / (hi - lo);
}

/** Liquidity `amount1` of token1 buys between two prices (rounded down). */
function liquidity1(a: bigint, b: bigint, amount1: bigint): bigint {
  const [lo, hi] = order(a, b);
  return hi === lo ? 0n : (amount1 * Q96) / (hi - lo);
}

/** The most liquidity `amount0` and `amount1` buy over [lower, upper) at price `sqrt`: only
 *  token0 below the range, only token1 above it, the lesser of the two inside it. */
export function liquidityForAmounts(sqrt: bigint, lower: bigint, upper: bigint, amount0: bigint, amount1: bigint): bigint {
  const [a, b] = order(lower, upper);
  if (sqrt <= a) return liquidity0(a, b, amount0);
  if (sqrt >= b) return liquidity1(a, b, amount1);
  const l0 = liquidity0(sqrt, b, amount0);
  const l1 = liquidity1(a, sqrt, amount1);
  return l0 < l1 ? l0 : l1;
}

/** What `liquidity` over [lower, upper) costs in each token at price `sqrt`, rounded up as a
 *  pool charges for liquidity added; with `up` false, rounded down as it pays out liquidity
 *  taken away. */
export function amountsForLiquidity(sqrt: bigint, lower: bigint, upper: bigint, liquidity: bigint, up = true): { amount0: bigint; amount1: bigint } {
  const [a, b] = order(lower, upper);
  const div = up ? divUp : (x: bigint, y: bigint) => x / y;
  const delta0 = (lo: bigint, hi: bigint) => (hi <= lo ? 0n : div(div((liquidity << 96n) * (hi - lo), hi), lo));
  const delta1 = (lo: bigint, hi: bigint) => (hi <= lo ? 0n : div(liquidity * (hi - lo), Q96));
  if (sqrt <= a) return { amount0: delta0(a, b), amount1: 0n };
  if (sqrt >= b) return { amount0: 0n, amount1: delta1(a, b) };
  return { amount0: delta0(sqrt, b), amount1: delta1(a, sqrt) };
}

/** Given `amount` of one token (`side` 0 or 1), what of the other adds liquidity alongside it
 *  at price `sqrt` over [lower, upper): zero when the range takes only the given one, null when
 *  it takes only the other. */
export function pairedAmount(sqrt: bigint, lower: bigint, upper: bigint, side: 0 | 1, amount: bigint): bigint | null {
  const [a, b] = order(lower, upper);
  if (sqrt <= a) return side === 0 ? 0n : null;
  if (sqrt >= b) return side === 1 ? 0n : null;
  const l = side === 0 ? liquidity0(sqrt, b, amount) : liquidity1(a, sqrt, amount);
  const owed = amountsForLiquidity(sqrt, a, b, l);
  return side === 0 ? owed.amount1 : owed.amount0;
}
