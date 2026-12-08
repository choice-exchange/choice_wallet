// Run-7: each account's trading account pick is kept in page storage, which Reset, Forgot
// password and Remove account never reached.

import assert from "node:assert/strict";
import { test } from "node:test";

const page = new Map<string, string>();
Object.assign(globalThis, {
  localStorage: {
    getItem: (k: string) => page.get(k) ?? null,
    setItem: (k: string, v: string) => void page.set(k, v),
    removeItem: (k: string) => void page.delete(k),
  },
});
const { accountName, accountTitle, cleanName, marginTokens, movable, nameAccount, nameScope, prune, reviewName, store, stored, tradingShort } = await import("../src/tradingAccounts.ts");

const A = "inj1npvwllfr9dqr8erajqqr6s0vxnk2ak55re90dz";
const B = "inj1d7ky6xxfzg6rh7r05uzfxexafepy4wwqp4z8h8";

test("a removed account's pick goes; the rest stay; with no wallet, all go", () => {
  store(`mainnet:${A}`, 3);
  store(`testnet:${A}`, 2);
  store(`mainnet:${B}`, 5);
  prune(new Set([A]));
  assert.deepEqual([stored(`mainnet:${A}`), stored(`testnet:${A}`), stored(`mainnet:${B}`)], [3, 2, 0]);
  assert.ok(!page.get("choice_trading_account")!.includes(B));
  prune(null);
  assert.equal(page.has("choice_trading_account"), false);
  // Nothing kept: nothing written.
  prune(new Set([A]));
  assert.equal(page.has("choice_trading_account"), false);
});

test("trading accounts' names: per account and network, cleaned, never the default's, pruned", () => {
  nameScope(`mainnet:${A}`);
  nameAccount(3, "  Scalps\u202e\n  desk ");
  nameAccount(0, "Not the balance");
  assert.equal(accountName(3), "Scalps desk");
  assert.equal(accountName(0), null);
  assert.deepEqual([accountTitle(3), tradingShort(3), reviewName(3), accountTitle(4), reviewName(4)], ["Scalps desk", "Scalps desk", "Scalps desk (account 3)", "Trading account 4", "Trading account 4"]);
  assert.equal(cleanName("x".repeat(40)).length, 24);
  // Another account, or the same one on another network, has its own.
  nameScope(`testnet:${A}`);
  assert.equal(accountName(3), null);
  nameScope(`mainnet:${B}`);
  nameAccount(1, "Hedge");
  prune(new Set([A]));
  assert.equal(accountName(1), null);
  nameScope(`mainnet:${A}`);
  assert.equal(accountName(3), "Scalps desk");
  // An empty name drops it.
  nameAccount(3, "   ");
  assert.equal(accountName(3), null);
  assert.equal(page.has("choice_trading_names"), false);
});

test("only what perps take as margin goes into a trading account; anything comes back out", () => {
  const usdc = "erc20:0x0C382e685bbeeFE5d3d9C29e29E341fEE8E84C5d";
  const usdt = "peggy0x87aB3B4C8661e07D6372361211B96ed4Dc36B1B5";
  const market = (ticker: string, quoteDenom: string) => ({ ticker, quoteDenom }) as Parameters<typeof marginTokens>[0][number];
  const margin = marginTokens([market("INJ/USDC PERP", usdc), market("BTC/USDC PERP", usdc), market("ETH/USDT PERP", usdt)]);
  assert.deepEqual([...margin], [[usdc, "USDC"], [usdt, "USDT"]]);
  const coin = (denom: string, symbol: string) => ({ denom, amount: "1", symbol, decimals: 6, known: true });
  const held = [coin("inj", "INJ"), coin(usdc, "USDC"), coin(usdt, "USDT")];
  assert.deepEqual(movable(held, 2, margin).map((h) => h.symbol), ["USDC", "USDT"]);
  assert.deepEqual(movable(held, 0, margin).map((h) => h.symbol), ["INJ", "USDC", "USDT"]);
  // Markets not read yet: nothing goes in until they are.
  assert.deepEqual(movable(held, 1, null), []);
  assert.deepEqual(movable(held, 0, null).length, 3);
});
