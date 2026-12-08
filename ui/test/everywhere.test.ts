// Every chain's holdings in one total: a chain that didn't answer is never counted as empty.

import assert from "node:assert/strict";
import { test } from "node:test";

import { everywhere, names, type Part } from "../src/everywhere.ts";
import type { Balance } from "../src/protocol.ts";

const bal = (symbol: string, amount: string, usd?: number): Balance => ({ denom: symbol, symbol, name: symbol, decimals: 6, known: true, amount, ...(usd === undefined ? {} : { usd }) });
const part = (chain: string, balances: Balance[], state: Part["state"] = "ready"): Part => ({ chain, name: chain, state, balances });
const none = { held: false };

test("sums every chain, the most valuable first, leaving out what isn't held", () => {
  const e = everywhere([part("injective", [bal("INJ", "5", 30), bal("ZERO", "0", 0)]), part("base", [bal("USDC", "9", 90)])], true, none);
  assert.equal(e.usd, 120);
  assert.deepEqual(e.holdings.map((h) => [h.chain, h.balance.symbol]), [["base", "USDC"], ["injective", "INJ"]]);
  assert.deepEqual([e.missing, e.unpriced, e.loading], [[], 0, false]);
});

test("staked INJ counts", () => {
  assert.equal(everywhere([part("injective", [bal("INJ", "5", 30)])], true, { held: true, usd: 12 }).usd, 42);
  const unpriced = everywhere([part("injective", [bal("INJ", "5", 30)])], true, { held: true });
  assert.deepEqual([unpriced.usd, unpriced.unpriced], [30, 1]);
});

test("a chain that didn't answer is missing, and its zeros aren't a balance", () => {
  const e = everywhere([part("injective", [bal("INJ", "5", 30)]), part("base", [bal("ETH", "0", 0)], "down")], true, none);
  assert.deepEqual([e.usd, e.missing], [30, ["base"]]);
  // Nothing else held: not $0.00, which would say the wallet is empty.
  const nothing = everywhere([part("injective", []), part("base", [bal("ETH", "0", 0)], "down")], true, none);
  assert.deepEqual([nothing.usd, nothing.missing], [undefined, ["base"]]);
});

test("what has no price is counted apart, never as nothing", () => {
  const e = everywhere([part("injective", [bal("INJ", "5", 30), bal("ODD", "7")])], true, none);
  assert.deepEqual([e.usd, e.unpriced, e.holdings.length], [30, 1, 2]);
  assert.equal(everywhere([part("injective", [bal("ODD", "7")])], true, none).usd, undefined);
});

test("what has no price comes after the priced, the most of it first", () => {
  const e = everywhere([part("injective", [bal("AAPLs", "7289"), bal("INJ", "5", 30), bal("SWEEP", "46481506000000"), bal("SPCXs", "1")])], true, none);
  assert.deepEqual(e.holdings.map((h) => h.balance.symbol), ["INJ", "SWEEP", "AAPLs", "SPCXs"]);
});

test("with no prices, a chain's coin, then listed tokens, then the most of the rest", () => {
  const junk = (symbol: string, amount: string): Balance => ({ ...bal(symbol, amount), denom: `factory/inj1x/${symbol}`, known: false });
  const list = [junk("SWEEP", "46481506000000"), bal("USDT", "3"), junk("AIR", "9000"), { ...bal("INJ", "1"), denom: "inj" }, { ...bal("ETH", "2"), denom: "native:eip155:8453" }, bal("USDC", "40")];
  const off = everywhere([part("injective", list)], false, none);
  assert.deepEqual(off.holdings.map((h) => h.balance.symbol), ["ETH", "INJ", "USDC", "USDT", "SWEEP", "AIR"]);
  // Priced, the value leads; the unpriced follow in the same order.
  const on = everywhere([part("injective", [...list.slice(0, 3), { ...bal("WINJ", "1", 5) }])], true, none);
  assert.deepEqual(on.holdings.map((h) => h.balance.symbol), ["WINJ", "USDT", "SWEEP", "AIR"]);
});

test("prices off: no total at all", () => {
  const e = everywhere([part("injective", [bal("INJ", "5", 30)])], false, { held: true, usd: 12 });
  assert.deepEqual([e.usd, e.unpriced, e.holdings.length], [undefined, 0, 1]);
});

test("empty is $0.00 only once every chain has answered", () => {
  assert.equal(everywhere([part("injective", []), part("base", [])], true, none).usd, 0);
  assert.equal(everywhere([part("injective", []), part("base", [], "loading")], true, none).usd, undefined);
});

test("names in a sentence", () => {
  assert.deepEqual([names([]), names(["A"]), names(["A", "B"]), names(["A", "B", "C"]), names(["A", "B", "C", "D"])], ["", "A", "A and B", "A, B and C", "A, B and 2 more"]);
});
