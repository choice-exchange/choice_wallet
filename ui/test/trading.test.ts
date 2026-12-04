// Trading accounts as the switcher and the move form work them out: which coins each account
// can move, the rows to pick from, and what an amount comes to.

import assert from "node:assert/strict";
import { test } from "node:test";

import type { Balance, InventoryView, TokenInfo } from "../src/protocol.ts";
import { bankDenom, heldIn, moveAmount, moveRows, nextFree, tradingRows } from "../src/tradingAccounts.ts";

const USDT = "peggy0xdAC17F958D2ee523a2206206994597C13D831ec7";
const token = (denom: string, symbol: string, decimals: number, priceUsd?: string): TokenInfo => ({ denom, symbol, name: symbol, decimals, known: true, ...(priceUsd ? { priceUsd } : {}) });
const tokens = { [USDT]: token(USDT, "USDT", 6, "1"), inj: token("inj", "INJ", 18, "10") };
const account = (nonce: number, deposits: [string, string, string][], positions = 0): InventoryView["subaccounts"][number] => ({
  id: `0x${"9".repeat(40)}${nonce.toString(16).padStart(24, "0")}`,
  nonce,
  deposits: deposits.map(([denom, available, total]) => ({ denom, available, total })),
  positions: Array.from({ length: positions }, () => ({ marketId: "m", long: true, quantity: "1", entryPrice: "5", margin: "2", cumulativeFundingEntry: "0" })),
});
const inv = (subaccounts: InventoryView["subaccounts"]): InventoryView => ({ subaccounts, xyk: [], clmm: [], tokens });
const balance = (denom: string, amount: string, extra: Partial<Balance> = {}): Balance => ({ ...tokens[denom]!, ...token(denom, denom, 6), ...(tokens[denom] ?? {}), amount, ...extra });
const market = () => ({ markPrice: 6, maintenanceMarginRatio: 0.05 }) as never;

test("the balance moves bank coins only; a trading account what it has free", () => {
  assert.ok(bankDenom("inj") && bankDenom("erc20:0xa00C59fF5a080D2b954d0c75e46E22a0c371235a") && bankDenom(`factory/inj1x/y`));
  assert.ok(!bankDenom("cw20:inj1x") && !bankDenom("evm:0xabc") && !bankDenom("sol") && !bankDenom("spl:mint"));
  const balances = [balance("inj", "5"), balance(USDT, "0"), { ...balance("sol", "9"), chain: "solana:x" }, balance("cw20:inj1x", "4")];
  assert.deepEqual(heldIn(0, null, balances).map((h) => h.denom), ["inj"]);
  const i = inv([account(2, [[USDT, "40", "50"], ["inj", "0", "3"]])]);
  assert.deepEqual(heldIn(2, i, []), [{ denom: USDT, amount: "40", symbol: "USDT", decimals: 6, known: true }]);
  assert.deepEqual(heldIn(3, i, []), []);
});

test("a new trading account is the lowest one not in use", () => {
  assert.equal(nextFree(null), 1);
  assert.equal(nextFree(inv([account(0, []), account(1, []), account(3, [])])), 2);
  assert.equal(nextFree(inv([account(1, [])]), [2]), 3);
  assert.equal(nextFree(inv([1, 2, 3, 4, 5, 6, 7, 8, 9].map((n) => account(n, [])))), null);
});

test("the switcher: the default, the accounts in use and the one picked, then a new one", () => {
  const i = inv([account(0, [], 1), account(2, [[USDT, "12500000", "15000000"]], 2)]);
  const rows = tradingRows(i, 4, market, { denom: USDT, symbol: "USDT", balance: balance(USDT, "3000000") });
  assert.deepEqual(
    rows.map((r) => [r.nonce, r.name, r.sub, r.fresh ?? false]),
    [
      [0, "Default", "1 position · 3 USDT in balance", false],
      [2, "Trading account 2", "2 positions · 12.5 USDT free", false],
      [4, "Trading account 4", "Empty. Move funds in to trade.", false],
      [1, "New trading account", "Its own funds, apart from the rest", true],
    ],
  );
  // 15 USDT plus two positions of margin 2 and PnL 1.
  assert.equal(rows[1]!.value, 15 + 2 * 3);
  assert.equal(tradingRows(inv([]), 0, market)[0]!.sub, "Trades from your balance");
  // Nothing of the quote held anywhere: still named by the market's quote.
  assert.equal(tradingRows(inv([]), 0, market, { denom: "erc20:0xa00C59fF5a080D2b954d0c75e46E22a0c371235a", symbol: "USDC", balance: null })[0]!.sub, "0 USDC in balance");
});

test("a move's ends: a source has something free; either end may be picked for the other (a swap)", () => {
  const i = inv([account(2, [[USDT, "40", "50"]]), account(3, [[USDT, "0", "9"]])]);
  // Account 2 is offered as the source while it is the destination.
  assert.deepEqual(moveRows("from", 0, 2, i, market).map((r) => r.nonce), [0, 2]);
  assert.deepEqual(moveRows("from", 2, 0, i, market).map((r) => r.nonce), [0, 2]);
  assert.deepEqual(moveRows("to", 2, 0, i, market).map((r) => [r.nonce, r.fresh ?? false]), [[0, false], [2, false], [3, false], [1, true]]);
  assert.deepEqual(moveRows("to", 0, 5, i, market).map((r) => [r.nonce, r.fresh ?? false]), [[0, false], [2, false], [3, false], [5, false], [1, true]]);
  assert.equal(moveRows("from", 0, 1, i, market)[1]!.sub, "0.00004 USDT free");
});

test("an amount: base units, Max, or what's wrong", () => {
  const usdt = { denom: USDT, amount: "40000000", symbol: "USDT", decimals: 6, known: true };
  assert.equal(moveAmount(2, usdt, "12.5", false).parsed, "12500000");
  assert.equal(moveAmount(2, usdt, "41", false).problem, "That's more USDT than trading account 2 has free.");
  assert.equal(moveAmount(0, usdt, "41", false).problem, "That's more USDT than your balance has.");
  assert.equal(moveAmount(2, usdt, "0", false).problem, "Enter an amount above zero.");
  assert.deepEqual([moveAmount(2, usdt, "", true).parsed, moveAmount(2, usdt, "", true).maxShown], ["max", "40000000"]);
  // INJ from the balance: Max shows some kept back for fees.
  const inj = { denom: "inj", amount: (2n * 10n ** 16n).toString(), symbol: "INJ", decimals: 18, known: true };
  assert.deepEqual([moveAmount(0, inj, "", true).maxShown, moveAmount(0, inj, "", true).feeOut], [(10n ** 16n).toString(), true]);
  assert.equal(moveAmount(0, { ...inj, amount: "5" }, "", true).problem, "Not enough INJ to move.");
});
