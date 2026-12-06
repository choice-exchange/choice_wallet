// What Max comes to, and what a form asks the host for.

import assert from "node:assert/strict";
import { test } from "node:test";

import { bridgeMax, feeInMax, inputText, parseEntered, sendMax, stakeMax, swapMax } from "../src/amount.ts";

const tok = (denom: string, amount: string, chain?: string, decimals = 18) => ({ denom, symbol: "T", amount, decimals, ...(chain ? { chain } : {}) });
const ONE = (10n ** 18n).toString();

test("Max is the balance, less what is kept for fees", () => {
  assert.equal(sendMax(tok("inj", ONE)), ONE);
  assert.equal(sendMax(tok("sol", "2000000000", "solana:x")), "1999000000");
  assert.equal(sendMax(tok("sol", "5", "solana:x")), "0", "never below zero");
  assert.equal(sendMax(tok("usdc:eip155:8453", "5000000", "eip155:8453", 6)), "5000000");
  assert.equal(sendMax(tok("usdc:eip155:5042", "5000000", "eip155:5042", 6)), "4950000", "Arc's fee is paid in it");
  assert.equal(swapMax(tok("inj", ONE)), "990000000000000000");
  assert.equal(swapMax(tok("peggy0x", "7")), "7");
  assert.equal(stakeMax(ONE), "990000000000000000");
  assert.deepEqual([bridgeMax("5000000", false), bridgeMax("5000000", true), bridgeMax("1", true)], ["5000000", "4950000", "0"]);
  assert.deepEqual([feeInMax(tok("inj", "1")), feeInMax(tok("native:eip155:1", "1", "eip155:1")), feeInMax(tok("peggy0x", "1"))], [true, true, false]);
});

test("the field never shows more than there is, nor loses dust", () => {
  assert.equal(inputText("1000000000000000000", 18), "1");
  assert.equal(inputText("1239999999999999999", 18), "1.23999999");
  assert.equal(inputText("1", 18), "0.000000000000000001");
  assert.equal(inputText("1000000000000000001", 18), "1");
  assert.equal(inputText("0", 6), "0");
});

// An EVM chain's coin asked for in full left nothing for gas: the host takes the fee off "max".
test("Max asks the host for max, but on Solana for the amount", () => {
  assert.equal(parseEntered("", true, tok("inj", ONE)).parsed, "max");
  assert.equal(parseEntered("", true, tok("native:eip155:84532", ONE, "eip155:84532")).parsed, "max");
  assert.equal(parseEntered("", true, tok("usdc:eip155:5042", "5000000", "eip155:5042", 6)).parsed, "max");
  assert.equal(parseEntered("", true, tok("sol", "2000000000", "solana:x", 9)).parsed, "1999000000");
  assert.ok(parseEntered("", true, tok("inj", "0")).problem);
  assert.deepEqual(parseEntered("0.5", false, tok("inj", ONE)), { parsed: "500000000000000000", problem: null });
});

test("a dollar figure becomes the token amount it buys, cut, and back", async () => {
  const { amountToUsd, usdToAmount } = await import("../src/amount.ts");
  assert.equal(usdToAmount("10", "4", 18), "2.5");
  assert.equal(usdToAmount("$1", "3", 18), "0.33333333", "cut to 8 places, never rounded up");
  assert.equal(usdToAmount("1", "3", 6), "0.333333", "or the token's own");
  assert.equal(usdToAmount("1.2345679999", "1", 6), "1.234567", "never rounded up at the last place");
  assert.equal(usdToAmount(".5", "0.0000001", 18), "5000000");
  assert.equal(usdToAmount("", "3", 6), "");
  assert.equal(usdToAmount("abc", "3", 6), "abc", "left for parseEntered to refuse");
  assert.equal(usdToAmount("1.2.3", "3", 6), "1.2.3");
  assert.equal(amountToUsd("2500000", 6, "1.999"), "4.99");
  assert.equal(amountToUsd("1000000000000000000", 18, "5"), "5");
});
