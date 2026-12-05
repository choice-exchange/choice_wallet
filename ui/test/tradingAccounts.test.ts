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
const { prune, store, stored } = await import("../src/tradingAccounts.ts");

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
