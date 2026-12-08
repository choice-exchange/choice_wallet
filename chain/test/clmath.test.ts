// Concentrated liquidity's integer arithmetic against the pools' own constants, and position
// #77 as the chain answered for it on 2026-12-07 (WINJ/USDC, full range).

import assert from "node:assert/strict";
import { test } from "node:test";

import { amountsForLiquidity, liquidityForAmounts, MAX_TICK, MIN_TICK, pairedAmount, sqrtAtTick } from "../src/clmath.ts";

const SQRT_77 = 0x26cbcccce5db17b11ec5n;
const [LO, HI] = [sqrtAtTick(-887270), sqrtAtTick(887270)];

test("the square root price at a tick is TickMath's", () => {
  assert.equal(sqrtAtTick(0), 1n << 96n);
  assert.equal(sqrtAtTick(MIN_TICK), 4295128739n);
  assert.equal(sqrtAtTick(MAX_TICK), 1461446703485210103287273052203988822378723970342n);
  // The pool's price sits between its tick's and the next's.
  assert.ok(sqrtAtTick(-259558) <= SQRT_77 && SQRT_77 < sqrtAtTick(-259557));
  assert.throws(() => sqrtAtTick(MAX_TICK + 1));
  assert.throws(() => sqrtAtTick(0.5));
});

test("#77's liquidity costs what it holds, and those amounts buy it back", () => {
  const L = 574639386043n;
  const { amount0, amount1 } = amountsForLiquidity(SQRT_77, LO, HI, L);
  // The float estimate the inventory shows is within a unit or two of the exact cost.
  assert.ok(amount0 - 248500510448970144n >= 0n && amount0 - 248500510448970144n < 100_000n, String(amount0));
  assert.ok(amount1 - 1328811n >= 0n && amount1 - 1328811n <= 2n, String(amount1));
  const back = liquidityForAmounts(SQRT_77, LO, HI, amount0, amount1);
  assert.ok(back <= L + 1n && back >= L - L / 1_000_000n, String(back));
});

test("one token's amount pairs with the other's; out of range only one is taken", () => {
  // 0.1 WINJ in range needs about 0.53 USDC at #77's price (≈5.35 USDC per WINJ).
  const usdc = pairedAmount(SQRT_77, LO, HI, 0, 10n ** 17n)!;
  assert.ok(usdc > 520_000n && usdc < 545_000n, String(usdc));
  const winj = pairedAmount(SQRT_77, LO, HI, 1, usdc)!;
  assert.ok(winj <= 10n ** 17n + 10n ** 12n && winj >= 10n ** 17n - 10n ** 12n, String(winj));
  // A range above the price takes only token0; below it, only token1.
  const [a, b] = [sqrtAtTick(0), sqrtAtTick(100)];
  assert.equal(pairedAmount(SQRT_77, a, b, 0, 5n), 0n);
  assert.equal(pairedAmount(SQRT_77, a, b, 1, 5n), null);
  assert.deepEqual(amountsForLiquidity(SQRT_77, a, b, 1_000_000n).amount1, 0n);
  assert.equal(pairedAmount(sqrtAtTick(200), a, b, 1, 5n), 0n);
  assert.equal(pairedAmount(sqrtAtTick(200), a, b, 0, 5n), null);
  assert.equal(liquidityForAmounts(sqrtAtTick(200), a, b, 10n ** 18n, 0n), 0n);
});
