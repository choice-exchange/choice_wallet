// Trading perpetuals through the service: a market order from the default trading account and
// closing a position, each worked out from the market as the chain gives it, built, graded with
// the mark price and signed by the real WASM vault, against a fake chain.

import assert from "node:assert/strict";
import { test } from "node:test";

import { EXCHANGE_MODULE } from "@choice-wallet/chain";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";

import { ActivityRow } from "../../ui/src/Activity";
import { marketsOf } from "../src/host/dapp/markets";

import { callVault, chain, code, handle, indexed, INJ, INJ_FUTURE, INJ_PERP, ME, ME_EVM, moved, ok, PASSWORD, PHRASE, THEM, USDC, wallet } from "./fake";

type Review = { digest: string; display: { messages: Record<string, unknown>[] }; risk: { level: string; findings: { rule: string; message: string }[] }; perp?: Record<string, unknown> };
const DEFAULT = `${ME_EVM.toLowerCase()}${"0".repeat(24)}`;

test("a long at 5×: priced past the ask, margin from the balance, graded against the mark, signed", async () => {
  const net = chain({ balances: { inj: 5n * INJ, [USDC]: 100_000_000n } });
  const { service } = await wallet(net);
  const review = ok<Review>(await service.handle({ type: "prepare_perp_order", market: INJ_PERP, long: true, quantity: "10", leverage: 5 }));
  const [m] = review.display.messages;
  assert.deepEqual(
    [m!["type"], m!["sender"], m!["market_id"], m!["subaccount_id"], m!["side"], m!["price"], m!["quantity"], m!["margin"]],
    // 6.01 × 1.01 = 6.0701; 60.701 / 5 = 12.1402
    ["derivative_market_order", ME, INJ_PERP, DEFAULT, "buy", "6.0701", "10", "12.1402"],
  );
  assert.deepEqual(review.risk.findings.map((f) => f.rule), ["derivative_order"]);
  assert.equal(review.risk.level, "info");
  assert.match(review.risk.findings[0]!.message, /Opens a long of 10 on INJ\/USDC PERP at up to 6\.0701, putting up 12\.1402 USDC of margin/);
  ok(await service.handle({ type: "confirm_send", digest: review.digest }));
  assert.equal(net.state.broadcasts.length, 1);
  assert.ok(Buffer.from(net.state.broadcasts[0]!, "base64").includes(Buffer.from("/injective.exchange.v2.MsgCreateDerivativeMarketOrder")));
  assert.deepEqual(net.state.unhandled, []);
});

test("orders the balance can't cover, or the market won't take, stop before the vault", async () => {
  const net = chain({ balances: { inj: 5n * INJ, [USDC]: 10_000_000n } });
  const { service } = await wallet(net);
  assert.equal(code(await service.handle({ type: "prepare_perp_order", market: INJ_PERP, long: true, quantity: "10", leverage: 5 })), "insufficient");
  assert.equal(code(await service.handle({ type: "prepare_perp_order", market: INJ_PERP, long: true, quantity: "1", leverage: 31 })), "invalid_amount");
  assert.equal(code(await service.handle({ type: "prepare_perp_order", market: INJ_PERP, long: true, quantity: "1", leverage: 2, slippage: 0.2 })), "bad_request");
  assert.equal(code(await service.handle({ type: "prepare_perp_order", market: `0x${"1".repeat(64)}`, long: true, quantity: "1", leverage: 2 })), "no_market");
  assert.equal(net.state.broadcasts.length, 0);
});

// Run-8 NV5: the wallet weighs margin as isolated. From a trading account the chain holds in
// cross margin, everything there in the quote currency backs the order: said, amber. A mode
// that couldn't be read is said too; a node without the query has no cross margin.
test("an order from a trading account in cross margin says the margin shown doesn't bound it", async () => {
  const net = chain({ balances: { inj: 5n * INJ } });
  net.state.perpPositions = { 2: [{ market_id: INJ_PERP, isLong: false, quantity: "3.5", entry_price: "6.5", margin: "10" }] };
  const { service } = await wallet(net);
  const id = `${ME_EVM.toLowerCase()}${"2".padStart(24, "0")}`;
  const rules = async () => ok<Review>(await service.handle({ type: "prepare_perp_close", market: INJ_PERP, nonce: 2 })).risk.findings.map((f) => f.rule);
  assert.ok(!(await rules()).some((r) => r.startsWith("cross_margin")));
  net.state.riskModes[id] = "RISK_MODE_ISOLATED";
  assert.ok(!(await rules()).some((r) => r.startsWith("cross_margin")));
  net.state.riskModes[id] = "RISK_MODE_CROSS";
  assert.ok((await rules()).includes("cross_margin"));
  net.state.riskModesDown = true;
  assert.ok((await rules()).includes("cross_margin_unread"));
  // A site's perp order names its trading account for the same read; a spot order doesn't.
  const sub = `0x${"ab".repeat(32)}`;
  const named = marketsOf({ kind: "cosmos_amino", messages: [{ type: "exchange_order", book: "derivative", market_id: INJ_PERP, subaccount_id: sub.toUpperCase().replace("0X", "0x") }, { type: "exchange_order", book: "spot", market_id: INJ_PERP, subaccount_id: `0x${"cd".repeat(32)}` }] });
  assert.deepEqual(named.perpAccounts, [sub]);
});

test("closing a short buys all of it back with no margin, from the account that holds it", async () => {
  const net = chain({ balances: { inj: 5n * INJ } });
  net.state.perpPositions = { 2: [{ market_id: INJ_PERP, isLong: false, quantity: "3.5", entry_price: "6.5", margin: "10" }] };
  const { service } = await wallet(net);
  const review = ok<Review>(await service.handle({ type: "prepare_perp_close", market: INJ_PERP, nonce: 2 }));
  const [m] = review.display.messages;
  assert.deepEqual([m!["side"], m!["quantity"], m!["margin"], m!["subaccount_id"]], ["buy", "3.5", "0", `${ME_EVM.toLowerCase()}${"2".padStart(24, "0")}`]);
  assert.match(review.risk.findings[0]!.message, /^Reduces a short on INJ\/USDC PERP: buys up to 3\.5/);
  // The review carries what the PnL is worked out from: the entry, and where the close fills.
  const close = review.perp!["close"] as { entryPrice: number; expectedPrice: number };
  assert.equal(close.entryPrice, 6.5);
  assert.ok(close.expectedPrice > 0);
  ok(await service.handle({ type: "confirm_send", digest: review.digest }));
  assert.equal(net.state.broadcasts.length, 1);
  // Nothing to close in another trading account.
  assert.equal(code(await service.handle({ type: "prepare_perp_close", market: INJ_PERP, nonce: 0 })), "nothing");
});

test("an order against a position held in the default account is refused: closing is its own action", async () => {
  const net = chain({ balances: { inj: 5n * INJ, [USDC]: 100_000_000n } });
  net.state.perpPositions = { 0: [{ market_id: INJ_PERP, isLong: false, quantity: "3.5", entry_price: "6.5", margin: "10" }] };
  const { service } = await wallet(net);
  const r = await service.handle({ type: "prepare_perp_order", market: INJ_PERP, long: true, quantity: "10", leverage: 5 });
  assert.equal(code(r), "opposite");
  // More of the same side is an order like any other.
  ok<Review>(await service.handle({ type: "prepare_perp_order", market: INJ_PERP, long: false, quantity: "1", leverage: 2 }));
  assert.equal(net.state.broadcasts.length, 0);
});

test("an order's review stops being signable after 30 seconds: it was weighed against that moment's mark", async () => {
  const net = chain({ balances: { inj: 5n * INJ, [USDC]: 100_000_000n } });
  const { service } = await wallet(net);
  const review = ok<Review>(await service.handle({ type: "prepare_perp_order", market: INJ_PERP, long: true, quantity: "10", leverage: 5 }));
  const realNow = Date.now;
  Date.now = () => realNow() + 31_000;
  try {
    assert.equal(code(await service.handle({ type: "confirm_send", digest: review.digest })), "not_approved");
  } finally {
    Date.now = realNow;
  }
  assert.equal(net.state.broadcasts.length, 0);
  // And it is gone: reviewing again is the way on.
  assert.equal(code(await service.handle({ type: "confirm_send", digest: review.digest })), "not_approved");
});

test("the review names the market it was graded against, and margin is weighed against the balance", async () => {
  const net = chain({ balances: { inj: 5n * INJ, [USDC]: 100_000_000n } });
  const { service } = await wallet(net);
  const review = ok<Review>(await service.handle({ type: "prepare_perp_order", market: INJ_PERP, long: true, quantity: "10", leverage: 5 }));
  assert.deepEqual(review.perp, { id: INJ_PERP, ticker: "INJ/USDC PERP", base: "INJ", quote: "USDC", quoteDecimals: 6, takerFee: 0.0005, makerFee: -0.00005, mark: 6 });
  // At 1×, 60.701 of margin and up to 0.03035 of fee: more than half of the 100 USDC.
  const all = ok<Review>(await service.handle({ type: "prepare_perp_order", market: INJ_PERP, long: true, quantity: "10", leverage: 1 }));
  assert.deepEqual(all.risk.findings.map((f) => f.rule), ["most_of_balance", "derivative_order"]);
  assert.equal(all.risk.level, "amber");
  assert.equal(all.risk.findings.find((f) => f.rule === "most_of_balance")!.message, "Puts more than half of this account's USDC into margin and fees.");
});

test("a close takes the slippage picked, but never past where the chain lets a losing position close", async () => {
  const net = chain({ balances: { inj: 5n * INJ } });
  const { service } = await wallet(net);
  const price = async (entry: string, margin: string, slippage: number) => {
    net.state.perpPositions = { 0: [{ market_id: INJ_PERP, isLong: false, quantity: "3.5", entry_price: entry, margin }] };
    const r = await service.handle({ type: "prepare_perp_close", market: INJ_PERP, nonce: 0, slippage });
    return "ok" in r && r.ok ? (r.result as Review).display.messages[0]!["price"] : code(r);
  };
  assert.equal(await price("6.5", "10", 0.05), "6.3105"); // 6.01 × 1.05
  assert.equal(await price("6.5", "10", 0.1), "6.611"); // 6.01 × 1.1: the most there is
  assert.equal(await price("6.5", "10", 0.11), "bad_request");
  // Bankrupt at 6 + 0.2 / 3.5 = 6.0571; over 1.0005 for the fee, down to the tick: 6.0541.
  assert.equal(await price("6", "0.2", 0.05), "6.0541");
  // Already past it at the 6.01 ask: no close is sent.
  assert.equal(await price("5.9", "0.1", 0.01), "invalid_amount");
  assert.equal(net.state.broadcasts.length, 0);
});

test("reduce only: part of a position closed, never more than it holds", async () => {
  const net = chain({ balances: { inj: 5n * INJ } });
  net.state.perpPositions = { 2: [{ market_id: INJ_PERP, isLong: false, quantity: "3.5", entry_price: "6.5", margin: "10" }] };
  const { service } = await wallet(net);
  const review = ok<Review>(await service.handle({ type: "prepare_perp_close", market: INJ_PERP, nonce: 2, quantity: "1.5" }));
  const [m] = review.display.messages;
  assert.deepEqual([m!["side"], m!["quantity"], m!["margin"]], ["buy", "1.5", "0"]);
  assert.match(review.risk.findings[0]!.message, /^Reduces a short on INJ\/USDC PERP: buys up to 1\.5/);
  // More than it holds, nothing, or not a size at all: refused before the vault.
  assert.equal(code(await service.handle({ type: "prepare_perp_close", market: INJ_PERP, nonce: 2, quantity: "4" })), "invalid_amount");
  assert.equal(code(await service.handle({ type: "prepare_perp_close", market: INJ_PERP, nonce: 2, quantity: "0" })), "invalid_amount");
  for (const bad of ["abc", "-1", 2, ""]) assert.equal(code(await service.handle({ type: "prepare_perp_close", market: INJ_PERP, nonce: 2, quantity: bad } as never)), "bad_request", String(bad));
  assert.equal(net.state.broadcasts.length, 0);
});

test("leverage to a tenth: 4.4× puts up margin between 4×'s and 5×'s", async () => {
  const net = chain({ balances: { inj: 5n * INJ, [USDC]: 100_000_000n } });
  const { service } = await wallet(net);
  const margin = async (leverage: number) => Number((ok<Review>(await service.handle({ type: "prepare_perp_order", market: INJ_PERP, long: true, quantity: "10", leverage })).display.messages[0]!["margin"]) as string);
  const [at4, at44, at5] = [await margin(4), await margin(4.4), await margin(5)];
  assert.ok(at5 < at44 && at44 < at4, `${at4} ${at44} ${at5}`);
  // 60.701 / 4.4 = 13.7957, on the quote token's unit.
  assert.ok(Math.abs(at44 - 60.701 / 4.4) < 0.0001, String(at44));
});

test("a limit order rests at its own price: margin for the leverage there, post only kept, graded and signed", async () => {
  const net = chain({ balances: { inj: 5n * INJ, [USDC]: 100_000_000n } });
  const { service } = await wallet(net);
  const review = ok<Review>(await service.handle({ type: "prepare_perp_limit", market: INJ_PERP, long: true, quantity: "10", price: "5.9", leverage: 5, postOnly: true }));
  const [m] = review.display.messages;
  assert.deepEqual(
    [m!["type"], m!["book"], m!["limit"], m!["post_only"], m!["side"], m!["price"], m!["quantity"], m!["margin"], m!["subaccount_id"]],
    ["exchange_order", "derivative", true, true, "buy", "5.9", "10", "11.8", DEFAULT], // 59 / 5
  );
  ok(await service.handle({ type: "confirm_send", digest: review.digest }));
  assert.equal(net.state.broadcasts.length, 1);
  assert.ok(Buffer.from(net.state.broadcasts[0]!, "base64").includes(Buffer.from("/injective.exchange.v2.MsgCreateDerivativeLimitOrder")));
  // Post only across the book, off the tick, or past the balance: refused before the vault.
  assert.equal(code(await service.handle({ type: "prepare_perp_limit", market: INJ_PERP, long: true, quantity: "10", price: "6.02", leverage: 5, postOnly: true })), "invalid_amount");
  assert.equal(code(await service.handle({ type: "prepare_perp_limit", market: INJ_PERP, long: true, quantity: "10", price: "5.90005", leverage: 5 })), "invalid_amount");
  assert.equal(code(await service.handle({ type: "prepare_perp_limit", market: INJ_PERP, long: true, quantity: "1000", price: "5.9", leverage: 2 })), "insufficient");
  assert.equal(code(await service.handle({ type: "prepare_perp_limit", market: INJ_PERP, long: true, quantity: "10", price: "abc", leverage: 2 } as never)), "bad_request");
  assert.equal(net.state.broadcasts.length, 1);
});

test("a reduce-only limit puts up no margin and needs a position on the other side", async () => {
  const net = chain({ balances: { inj: 5n * INJ } });
  net.state.perpPositions = { 2: [{ market_id: INJ_PERP, isLong: false, quantity: "3.5", entry_price: "6.5", margin: "10" }] };
  const { service } = await wallet(net);
  const review = ok<Review>(await service.handle({ type: "prepare_perp_limit", market: INJ_PERP, long: true, quantity: "2", price: "5.8", reduce: true, nonce: 2 }));
  const [m] = review.display.messages;
  assert.deepEqual([m!["side"], m!["price"], m!["quantity"], m!["margin"]], ["buy", "5.8", "2", "0"]);
  assert.equal(code(await service.handle({ type: "prepare_perp_limit", market: INJ_PERP, long: false, quantity: "2", price: "6.2", reduce: true, nonce: 2 })), "nothing");
  assert.equal(code(await service.handle({ type: "prepare_perp_limit", market: INJ_PERP, long: true, quantity: "4", price: "5.8", reduce: true, nonce: 2 })), "invalid_amount");
});

test("open orders are listed per trading account, and one listed there can be cancelled", async () => {
  const net = chain({ balances: { inj: 5n * INJ } });
  const hash = `0x${"5a".repeat(32)}`;
  net.state.perpOrders = { 1: [{ order_hash: hash, price: "5.5", quantity: "4", fillable: "3", margin: "4.4", isBuy: true }] };
  const { service } = await wallet(net);
  assert.deepEqual(ok(await service.handle({ type: "perp_orders", market: INJ_PERP })), [
    { nonce: 1, orders: [{ hash, long: true, price: 5.5, quantity: 4, filled: 1, margin: 4.4, reduce: false, exact: { price: "5.5", quantity: "4", fillable: "3", margin: "4.4" } }] },
  ]);
  const review = ok<Review>(await service.handle({ type: "prepare_perp_cancel", market: INJ_PERP, nonce: 1, hash }));
  const [m] = review.display.messages;
  assert.deepEqual([m!["type"], m!["book"], m!["order_hash"], m!["subaccount_id"]], ["cancel_order", "derivative", hash, `${ME_EVM.toLowerCase()}${"1".padStart(24, "0")}`]);
  // The card names it and what it gives back: 3 of 4 left, so 3 / 4 of its 4.4 of margin.
  assert.deepEqual(review.perp!["cancels"], [{ hash, what: "Limit buy of 4 INJ at 5.5", back: "3.3 USDC" }]);
  ok(await service.handle({ type: "confirm_send", digest: review.digest }));
  assert.ok(Buffer.from(net.state.broadcasts[0]!, "base64").includes(Buffer.from("/injective.exchange.v2.MsgCancelDerivativeOrder")));
  // Not listed there (another account, or gone): refused.
  assert.equal(code(await service.handle({ type: "prepare_perp_cancel", market: INJ_PERP, nonce: 0, hash })), "nothing");
  assert.equal(code(await service.handle({ type: "prepare_perp_cancel", market: INJ_PERP, nonce: 1, hash: "0x12" })), "bad_request");
});

test("open orders across markets: the markets each account's order counts name, perp markets only", async () => {
  const net = chain({ balances: { inj: 5n * INJ } });
  const resting = `0x${"5a".repeat(32)}`;
  const waiting = `0x${"7c".repeat(32)}`;
  net.state.perpOrders = { 0: [{ order_hash: resting, price: "5.5", quantity: "4", fillable: "4", margin: "4.4", isBuy: true }] };
  net.state.perpTriggers = { 3: [{ order_hash: waiting, price: "7.92", quantity: "10", margin: "0", triggerPrice: "8", isBuy: false, isLimit: false }] };
  // The take profit's position, which puts trading account 3 in use.
  net.state.perpPositions = { 3: [{ market_id: INJ_PERP, isLong: true, quantity: "10", entry_price: "5.5", margin: "20" }] };
  const { service } = await wallet(net);
  const all = ok<{ nonce: number; market: string; orders: { hash: string; trigger?: number }[] }[]>(await service.handle({ type: "perp_all_orders" }));
  assert.deepEqual(all.map((e) => [e.nonce, e.market, e.orders.map((o) => [o.hash, o.trigger])]), [
    [0, INJ_PERP, [[resting, undefined]]],
    [3, INJ_PERP, [[waiting, 8]]],
  ]);
});

test("take profit and stop loss on a long: one transaction, each fired by the mark, an old one replaced", async () => {
  const net = chain({ balances: { inj: 5n * INJ } });
  const sub = `${ME_EVM.toLowerCase()}${"1".padStart(24, "0")}`;
  net.state.perpPositions = { 1: [{ market_id: INJ_PERP, isLong: true, quantity: "10", entry_price: "5.5", margin: "20" }] };
  // A take profit already waiting at 8 (the mark is 6): the new one replaces it.
  const old = `0x${"7c".repeat(32)}`;
  net.state.perpTriggers = { 1: [{ order_hash: old, price: "7.92", quantity: "10", margin: "0", triggerPrice: "8", isBuy: false, isLimit: false }] };
  const { service } = await wallet(net);
  const review = ok<Review>(await service.handle({ type: "prepare_perp_trigger", market: INJ_PERP, nonce: 1, take: "7", stop: "5", slippage: 0.01 }));
  const [cancel, take, stop] = review.display.messages;
  assert.deepEqual([cancel!["type"], cancel!["order_hash"]], ["cancel_order", old]);
  assert.deepEqual([take!["type"], take!["side"], take!["price"], take!["quantity"], take!["margin"], take!["subaccount_id"], take!["trigger"]], ["exchange_order", "sell", "6.93", "10", "0", sub, { kind: "take", price: "7", rising: true }]);
  assert.deepEqual([stop!["side"], stop!["price"], stop!["trigger"]], ["sell", "4.95", { kind: "stop", price: "5", rising: false }]);
  assert.match(review.risk.findings.find((f) => f.rule === "derivative_order")!.message, /^When the mark price rises to 7, reduces a long/);
  assert.deepEqual(review.perp!["position"], { entryPrice: 5.5, quantity: 10, long: true });
  ok(await service.handle({ type: "confirm_send", digest: review.digest }));
  assert.equal(net.state.broadcasts.length, 1);
  // Waiting orders are listed beside resting ones.
  const listed = ok<{ nonce: number; orders: { hash: string; trigger?: number }[] }[]>(await service.handle({ type: "perp_orders", market: INJ_PERP }));
  assert.deepEqual(listed.map((s) => [s.nonce, s.orders.map((o) => [o.hash, o.trigger])]), [[1, [[old, 8]]]]);
  // On the wrong side of the mark, with no position, or with nothing asked: refused.
  assert.equal(code(await service.handle({ type: "prepare_perp_trigger", market: INJ_PERP, nonce: 1, take: "5.5" })), "invalid_amount");
  assert.equal(code(await service.handle({ type: "prepare_perp_trigger", market: INJ_PERP, nonce: 0, stop: "5" })), "nothing");
  assert.equal(code(await service.handle({ type: "prepare_perp_trigger", market: INJ_PERP, nonce: 1 })), "bad_request");
  assert.equal(code(await service.handle({ type: "prepare_perp_trigger", market: INJ_PERP, nonce: 1, take: 7 } as never)), "bad_request");
  // A waiting order can be cancelled like a resting one.
  ok(await service.handle({ type: "prepare_perp_cancel", market: INJ_PERP, nonce: 1, hash: old }));
});

test("a limit order with its take profit and stop loss: one transaction, the triggers on what it opens", async () => {
  const net = chain({ balances: { inj: 5n * INJ, [USDC]: 100_000_000n } });
  const { service } = await wallet(net);
  const review = ok<Review>(await service.handle({ type: "prepare_perp_limit", market: INJ_PERP, long: true, quantity: "10", price: "5.9", leverage: 5, take: "7", stop: "5", slippage: 0.01 }));
  const [order, take, stop] = review.display.messages;
  assert.deepEqual([order!["type"], order!["limit"], order!["side"], order!["price"], order!["margin"]], ["exchange_order", true, "buy", "5.9", "11.8"]);
  assert.deepEqual([take!["side"], take!["price"], take!["quantity"], take!["margin"], take!["trigger"]], ["sell", "6.93", "10", "0", { kind: "take", price: "7", rising: true }]);
  assert.deepEqual([stop!["side"], stop!["price"], stop!["trigger"]], ["sell", "4.95", { kind: "stop", price: "5", rising: false }]);
  assert.deepEqual(review.perp!["position"], { entryPrice: 5.9, quantity: 10, long: true });
  ok(await service.handle({ type: "confirm_send", digest: review.digest }));
  assert.equal(net.state.broadcasts.length, 1);
  // A stop past where the new position would be liquidated, or one on a reduce-only order: refused.
  assert.equal(code(await service.handle({ type: "prepare_perp_limit", market: INJ_PERP, long: true, quantity: "10", price: "5.9", leverage: 20, stop: "5" })), "invalid_amount");
  assert.equal(code(await service.handle({ type: "prepare_perp_limit", market: INJ_PERP, long: true, quantity: "1", price: "5.9", reduce: true, take: "7" })), "bad_request");
});

test("take-profit levels: each closes its share and rests at its price, old ones replaced, the stop at market", async () => {
  const net = chain({ balances: { inj: 5n * INJ } });
  net.state.perpPositions = { 1: [{ market_id: INJ_PERP, isLong: true, quantity: "10", entry_price: "5.5", margin: "20" }] };
  const old = `0x${"7c".repeat(32)}`;
  net.state.perpTriggers = { 1: [{ order_hash: old, price: "7.92", quantity: "10", margin: "0", triggerPrice: "8", isBuy: false, isLimit: false }] };
  const { service } = await wallet(net);
  const review = ok<Review>(await service.handle({ type: "prepare_perp_trigger", market: INJ_PERP, nonce: 1, takes: [{ price: "7", percent: 60 }, { price: "8", percent: 40 }], stop: "5", slippage: 0.01 }));
  const [cancel, first, second, stop] = review.display.messages;
  assert.deepEqual([cancel!["type"], cancel!["order_hash"]], ["cancel_order", old]);
  assert.deepEqual([first!["limit"], first!["side"], first!["price"], first!["quantity"], first!["margin"], first!["trigger"]], [true, "sell", "7", "6", "0", { kind: "take", price: "7", rising: true }]);
  assert.deepEqual([second!["limit"], second!["price"], second!["quantity"]], [true, "8", "4"]);
  assert.deepEqual([stop!["limit"], stop!["price"], stop!["quantity"], stop!["trigger"]], [false, "4.95", "10", { kind: "stop", price: "5", rising: false }]);
  ok(await service.handle({ type: "confirm_send", digest: review.digest }));
  // One level of all of it is a market order, as before; more than 100%, or four levels: refused.
  const one = ok<Review>(await service.handle({ type: "prepare_perp_trigger", market: INJ_PERP, nonce: 1, takes: [{ price: "7", percent: 100 }] }));
  assert.deepEqual(one.display.messages.slice(-1).map((m) => [m["limit"], m["price"], m["quantity"]]), [[false, "6.93", "10"]]);
  assert.equal(code(await service.handle({ type: "prepare_perp_trigger", market: INJ_PERP, nonce: 1, takes: [{ price: "7", percent: 60 }, { price: "8", percent: 60 }] })), "invalid_amount");
  const four = [7, 7.5, 8, 8.5].map((p) => ({ price: String(p), percent: 25 }));
  assert.equal(code(await service.handle({ type: "prepare_perp_trigger", market: INJ_PERP, nonce: 1, takes: four })), "bad_request");
});

test("a stop-limit: waits for the mark to reach its trigger, then rests at its price with its margin", async () => {
  const net = chain({ balances: { inj: 5n * INJ, [USDC]: 100_000_000n } });
  const { service } = await wallet(net);
  // A buy above the mark (6) fires as it rises: a stop. Below it, a take.
  const up = ok<Review>(await service.handle({ type: "prepare_perp_limit", market: INJ_PERP, long: true, quantity: "10", price: "6.6", trigger: "6.5", leverage: 5 }));
  const [o] = up.display.messages;
  assert.deepEqual([o!["type"], o!["limit"], o!["side"], o!["price"], o!["quantity"], o!["trigger"]], ["exchange_order", true, "buy", "6.6", "10", { kind: "stop", price: "6.5", rising: true }]);
  assert.ok(Number(o!["margin"]) >= 13.2, String(o!["margin"]));
  ok(await service.handle({ type: "confirm_send", digest: up.digest }));
  assert.ok(Buffer.from(net.state.broadcasts[0]!, "base64").includes(Buffer.from("/injective.exchange.v2.MsgCreateDerivativeLimitOrder")));
  const dip = ok<Review>(await service.handle({ type: "prepare_perp_limit", market: INJ_PERP, long: true, quantity: "10", price: "5.5", trigger: "5.5", leverage: 5 }));
  assert.deepEqual(dip.display.messages[0]!["trigger"], { kind: "take", price: "5.5", rising: false });
  // Not with reduce only, post only or TP / SL; not at the mark itself.
  for (const extra of [{ reduce: true }, { postOnly: true }, { take: "7" }]) {
    assert.equal(code(await service.handle({ type: "prepare_perp_limit", market: INJ_PERP, long: true, quantity: "10", price: "6.6", trigger: "6.5", leverage: 5, ...extra })), "bad_request");
  }
  assert.equal(code(await service.handle({ type: "prepare_perp_limit", market: INJ_PERP, long: true, quantity: "10", price: "6.6", trigger: "6", leverage: 5 })), "invalid_amount");
});

test("margin into a position from its trading account, and out of it no further than the chain allows", async () => {
  const net = chain({ balances: { inj: 5n * INJ } });
  const sub = `${ME_EVM.toLowerCase()}${"1".padStart(24, "0")}`;
  net.state.perpPositions = { 1: [{ market_id: INJ_PERP, isLong: true, quantity: "10", entry_price: "5.5", margin: "20" }] };
  net.state.subDeposits = { 1: { [USDC]: { available: 10_000_000n, total: 10_000_000n } } };
  const { service } = await wallet(net);
  const add = ok<Review>(await service.handle({ type: "prepare_perp_margin", market: INJ_PERP, nonce: 1, amount: "5", add: true }));
  assert.deepEqual(add.display.messages.map((m) => [m["type"], m["add"], m["amount"], m["source_subaccount_id"], m["destination_subaccount_id"]]), [["position_margin", true, "5", sub, sub]]);
  assert.deepEqual(add.perp!["margin"], { before: 20, maintenance: 0.015, owed: 0 });
  ok(await service.handle({ type: "confirm_send", digest: add.digest }));
  assert.ok(Buffer.from(net.state.broadcasts[0]!, "base64").includes(Buffer.from("/injective.exchange.v2.MsgIncreasePositionMargin")));
  // More than trading account 1 has free.
  assert.equal(code(await service.handle({ type: "prepare_perp_margin", market: INJ_PERP, nonce: 1, amount: "11", add: true })), "insufficient");
  // Out: by its entry value, 20 − 0.1 × 55 = 14.5 can (less a unit for rounding); more can't.
  const out = ok<Review>(await service.handle({ type: "prepare_perp_margin", market: INJ_PERP, nonce: 1, amount: "14", add: false }));
  assert.deepEqual(out.display.messages.map((m) => [m["add"], m["amount"]]), [[false, "14"]]);
  const r = await service.handle({ type: "prepare_perp_margin", market: INJ_PERP, nonce: 1, amount: "15", add: false });
  assert.equal(code(r), "invalid_amount");
  assert.match(JSON.stringify(r), /At most 14\.499999 USDC can come out now/);
  assert.equal(code(await service.handle({ type: "prepare_perp_margin", market: INJ_PERP, nonce: 0, amount: "1", add: true })), "nothing");
  assert.equal(code(await service.handle({ type: "prepare_perp_margin", market: INJ_PERP, nonce: 1, amount: "1.0000001", add: true })), "invalid_amount");
});

test("an order edited in one transaction: the old one cancelled first, the new one at its own leverage or trigger", async () => {
  const net = chain({ balances: { inj: 5n * INJ, [USDC]: 100_000_000n } });
  const limit = `0x${"5a".repeat(32)}`;
  const take = `0x${"7c".repeat(32)}`;
  net.state.perpOrders = { 0: [{ order_hash: limit, price: "5.5", quantity: "4", fillable: "4", margin: "4.4", isBuy: true }] };
  net.state.perpPositions = { 1: [{ market_id: INJ_PERP, isLong: true, quantity: "10", entry_price: "5.5", margin: "20" }] };
  net.state.perpTriggers = { 1: [{ order_hash: take, price: "7.92", quantity: "10", margin: "0", triggerPrice: "8", isBuy: false, isLimit: false }] };
  const { service } = await wallet(net);
  // The limit buy at 5× (22 / 4.4), moved to 5.6 for 5: margin 28 / 5.
  const edit = ok<Review>(await service.handle({ type: "prepare_perp_edit", market: INJ_PERP, nonce: 0, hash: limit, price: "5.6", quantity: "5" }));
  const [cancel, order] = edit.display.messages;
  assert.deepEqual([cancel!["type"], cancel!["order_hash"]], ["cancel_order", limit]);
  assert.deepEqual([order!["type"], order!["limit"], order!["price"], order!["quantity"], order!["margin"]], ["exchange_order", true, "5.6", "5", "5.6"]);
  assert.deepEqual(edit.perp!["cancels"], [{ hash: limit, what: "Limit buy of 4 INJ at 5.5", back: "4.4 USDC" }]);
  // Post only, picked again in the edit, is kept.
  const po = ok<Review>(await service.handle({ type: "prepare_perp_edit", market: INJ_PERP, nonce: 0, hash: limit, price: "5.6", quantity: "5", postOnly: true }));
  assert.equal(po.display.messages[1]!["post_only"], true);
  // The take profit moved from 8 to 7.5.
  const moved = ok<Review>(await service.handle({ type: "prepare_perp_edit", market: INJ_PERP, nonce: 1, hash: take, trigger: "7.5", slippage: 0.01 }));
  assert.deepEqual(moved.display.messages.map((m) => [m["type"], m["order_hash"] ?? m["trigger"]]), [["cancel_order", take], ["exchange_order", { kind: "take", price: "7.5", rising: true }]]);
  // Gone, or the wrong change for its kind: refused.
  assert.equal(code(await service.handle({ type: "prepare_perp_edit", market: INJ_PERP, nonce: 1, hash: limit, price: "5.6", quantity: "5" })), "nothing");
  assert.equal(code(await service.handle({ type: "prepare_perp_edit", market: INJ_PERP, nonce: 1, hash: take, price: "5" })), "bad_request");
  assert.equal(code(await service.handle({ type: "prepare_perp_edit", market: INJ_PERP, nonce: 1, hash: take, trigger: "5.9" })), "invalid_amount");
});

test("cancel all: every order on the market, in every trading account, in one transaction", async () => {
  const net = chain({ balances: { inj: 5n * INJ } });
  const [a, b] = [`0x${"5a".repeat(32)}`, `0x${"7c".repeat(32)}`];
  net.state.perpOrders = { 0: [{ order_hash: a, price: "5.5", quantity: "4", fillable: "4", margin: "4.4", isBuy: true }] };
  net.state.perpTriggers = { 2: [{ order_hash: b, price: "7.92", quantity: "10", margin: "0", triggerPrice: "8", isBuy: false, isLimit: false }] };
  const { service } = await wallet(net);
  const review = ok<Review>(await service.handle({ type: "prepare_perp_cancel_all", market: INJ_PERP }));
  assert.deepEqual(review.display.messages.map((m) => [m["type"], m["order_hash"], (m["subaccount_id"] as string).slice(-1)]), [["cancel_order", a, "0"], ["cancel_order", b, "2"]]);
  net.state.perpOrders = {};
  net.state.perpTriggers = {};
  assert.equal(code(await service.handle({ type: "prepare_perp_cancel_all", market: INJ_PERP })), "nothing");
});

test("liquidation alerts: said on nearing it and again at half, not while the popup is open, again once clear", async () => {
  const net = chain({ balances: { inj: 5n * INJ } });
  // 10 long at 5.5 with 20 of margin: liquidation starts near 3.553.
  net.state.perpPositions = { 1: [{ market_id: INJ_PERP, isLong: true, quantity: "10", entry_price: "5.5", margin: "20" }] };
  const { service, ui } = await wallet(net);
  const check = () => (service as unknown as { liquidationCheck(): Promise<{ id: string; title: string; message: string }[]> }).liquidationCheck();
  assert.deepEqual(await check(), []); // the mark at 6 is far from it
  net.state.perpMark = "3.900000000000000000"; // 8.9% away: within the default 10%
  ui.popupOpen = true;
  assert.deepEqual(await check(), []); // the popup shows it itself
  ui.popupOpen = false;
  const [near] = await check();
  assert.equal(near!.title, "INJ long near liquidation");
  assert.match(near!.message, /^Mark 3\.9, liquidation near 3\.5533: 8\.9% away\. Trading account 1\. Add margin or reduce it\.$/);
  assert.ok(near!.id.startsWith(`liq|mainnet|${INJ_PERP}|1|`), near!.id);
  assert.deepEqual(await check(), []); // said once
  net.state.perpMark = "3.700000000000000000"; // 4% away: under half of it
  assert.match((await check())[0]!.message, /4\.0% away/);
  net.state.perpMark = "3.800000000000000000"; // back over half, still near: quiet
  assert.deepEqual(await check(), []);
  net.state.perpMark = "6.000000000000000000"; // clear: armed again
  assert.deepEqual(await check(), []);
  net.state.perpMark = "3.900000000000000000";
  assert.equal((await check()).length, 1);
  // Off: no checks, and the alarm stays only for what still needs it.
  ok(await service.handle({ type: "save_settings", liqAlert: 0 }));
  net.state.perpMark = "3.600000000000000000";
  assert.deepEqual(await check(), []);
  assert.equal(ui.watching, true); // notifications for tokens are still on
  ok(await service.handle({ type: "save_settings", notify: "off" }));
  assert.equal(ui.watching, false);
  assert.equal(code(await service.handle({ type: "save_settings", liqAlert: 7 })), "bad_request");
});

test("an edit against a position on the other side is refused: the chain would net them", async () => {
  const net = chain({ balances: { inj: 5n * INJ, [USDC]: 100_000_000n } });
  const limit = `0x${"5a".repeat(32)}`;
  net.state.perpOrders = { 0: [{ order_hash: limit, price: "5.5", quantity: "4", fillable: "4", margin: "4.4", isBuy: true }] };
  net.state.perpPositions = { 0: [{ market_id: INJ_PERP, isLong: false, quantity: "3.5", entry_price: "6.5", margin: "10" }] };
  const { service } = await wallet(net);
  assert.equal(code(await service.handle({ type: "prepare_perp_edit", market: INJ_PERP, nonce: 0, hash: limit, price: "5.6", quantity: "5" })), "opposite");
  // On the same side it's an edit like any other.
  net.state.perpPositions = { 0: [{ market_id: INJ_PERP, isLong: true, quantity: "3.5", entry_price: "6.5", margin: "10" }] };
  ok(await service.handle({ type: "prepare_perp_edit", market: INJ_PERP, nonce: 0, hash: limit, price: "5.6", quantity: "5" }));
});

test("an edit counts back what the old order gives back once: the chain's sum for what's left of it", async () => {
  // 100 at 5.20 with 52 of margin (10×), 60 filled: cancelling gives back 40 × 52 / 100 = 20.8
  // (no fee held at the maker rebate). The new 100 at 5.25 at 10× needs 52.5 and a fee of
  // 0.2625: 31.9625 more from the balance.
  const order = `0x${"5a".repeat(32)}`;
  const edit = async (usdc: bigint) => {
    const net = chain({ balances: { inj: 5n * INJ, [USDC]: usdc } });
    net.state.perpOrders = { 0: [{ order_hash: order, price: "5.2", quantity: "100", fillable: "40", margin: "52", isBuy: true }] };
    const { service } = await wallet(net);
    return service.handle({ type: "prepare_perp_edit", market: INJ_PERP, nonce: 0, hash: order, price: "5.25", quantity: "100" });
  };
  assert.equal(code(await edit(30_000_000n)), "insufficient");
  const r = ok<Review>(await edit(35_000_000n));
  assert.deepEqual(r.perp!["cancels"], [{ hash: order, what: "Limit buy of 100 INJ at 5.2", back: "20.8 USDC" }]);
  // In trading account 1, what it gives back lands there: counted once, not also added to
  // what's free. 10 at 5 with 10 of margin, nothing else free: 18 at 5 needs 18.045.
  const net = chain({ balances: { inj: 5n * INJ, [USDC]: 100_000_000n } });
  net.state.perpOrders = { 1: [{ order_hash: order, price: "5", quantity: "10", fillable: "10", margin: "10", isBuy: true }] };
  net.state.subDeposits = { 1: { [USDC]: { available: 0n, total: 10_000_000n } } };
  const { service } = await wallet(net);
  assert.equal(code(await service.handle({ type: "prepare_perp_edit", market: INJ_PERP, nonce: 1, hash: order, price: "5", quantity: "18" })), "insufficient");
  // At 4.9 for 10, it needs less than it gives back.
  ok(await service.handle({ type: "prepare_perp_edit", market: INJ_PERP, nonce: 1, hash: order, price: "4.9", quantity: "10" }));
});

test("a limit's TP / SL: not where a position is held already, and on the far sides of its price", async () => {
  const net = chain({ balances: { inj: 5n * INJ, [USDC]: 100_000_000n } });
  net.state.perpPositions = { 0: [{ market_id: INJ_PERP, isLong: true, quantity: "3.5", entry_price: "5.5", margin: "10" }] };
  const { service } = await wallet(net);
  const r = await service.handle({ type: "prepare_perp_limit", market: INJ_PERP, long: true, quantity: "10", price: "5.9", leverage: 5, take: "7", slippage: 0.01 });
  assert.equal(code(r), "position");
  assert.match(JSON.stringify(r), /already holds a long here: set its TP \/ SL from the position/);
  // More of the position without them is an order like any other.
  ok(await service.handle({ type: "prepare_perp_limit", market: INJ_PERP, long: true, quantity: "10", price: "5.9", leverage: 5 }));
  // With nothing held: a long's stop under the mark but over its 5.5 would fire before it fills.
  net.state.perpPositions = {};
  const wrong = await service.handle({ type: "prepare_perp_limit", market: INJ_PERP, long: true, quantity: "10", price: "5.5", leverage: 5, stop: "5.7", slippage: 0.01 });
  assert.equal(code(wrong), "invalid_amount");
  assert.match(JSON.stringify(wrong), /The stop loss goes below the order's price, 5\.5\./);
  // A short at 6.5 over the mark: its stop over 6.5, not between.
  assert.match(JSON.stringify(await service.handle({ type: "prepare_perp_limit", market: INJ_PERP, long: false, quantity: "10", price: "6.5", leverage: 5, stop: "6.3", slippage: 0.01 })), /The stop loss goes above the order's price, 6\.5\./);
  ok(await service.handle({ type: "prepare_perp_limit", market: INJ_PERP, long: false, quantity: "10", price: "6.5", leverage: 5, stop: "6.8", take: "5", slippage: 0.01 }));
});

test("cancelling the order a TP / SL was set with takes them too, when nothing else would keep them", async () => {
  const net = chain({ balances: { inj: 5n * INJ } });
  const [buy, tp, sl, other] = [`0x${"5a".repeat(32)}`, `0x${"7c".repeat(32)}`, `0x${"7d".repeat(32)}`, `0x${"5b".repeat(32)}`];
  net.state.perpOrders = { 1: [{ order_hash: buy, price: "5.9", quantity: "10", fillable: "10", margin: "11.8", isBuy: true }] };
  net.state.perpTriggers = {
    1: [
      { order_hash: tp, price: "6.93", quantity: "10", margin: "0", triggerPrice: "7", isBuy: false, isLimit: false },
      { order_hash: sl, price: "4.95", quantity: "10", margin: "0", triggerPrice: "5", isBuy: false, isLimit: false },
    ],
  };
  const { service } = await wallet(net);
  const review = ok<Review>(await service.handle({ type: "prepare_perp_cancel", market: INJ_PERP, nonce: 1, hash: buy }));
  assert.deepEqual(review.display.messages.map((m) => [m["type"], m["order_hash"]]), [["cancel_order", buy], ["cancel_order", tp], ["cancel_order", sl]]);
  assert.deepEqual(review.perp!["cancels"], [
    { hash: buy, what: "Limit buy of 10 INJ at 5.9", back: "11.8 USDC" },
    { hash: tp, what: "Take profit: sells 10 INJ when the mark rises to 7" },
    { hash: sl, what: "Stop loss: sells 10 INJ when the mark falls to 5" },
  ]);
  ok(await service.handle({ type: "confirm_send", digest: review.digest }));
  // With a position here, or another order that opens, they stay.
  net.state.perpPositions = { 1: [{ market_id: INJ_PERP, isLong: true, quantity: "10", entry_price: "5.5", margin: "20" }] };
  const kept = ok<Review>(await service.handle({ type: "prepare_perp_cancel", market: INJ_PERP, nonce: 1, hash: buy }));
  assert.deepEqual(kept.display.messages.map((m) => m["order_hash"]), [buy]);
  net.state.perpPositions = {};
  net.state.perpOrders[1]!.push({ order_hash: other, price: "5.8", quantity: "10", fillable: "10", margin: "11.6", isBuy: true });
  assert.deepEqual(ok<Review>(await service.handle({ type: "prepare_perp_cancel", market: INJ_PERP, nonce: 1, hash: buy })).display.messages.map((m) => m["order_hash"]), [buy]);
  // Cancelling one of them alone takes nothing else.
  assert.deepEqual(ok<Review>(await service.handle({ type: "prepare_perp_cancel", market: INJ_PERP, nonce: 1, hash: tp })).display.messages.map((m) => m["order_hash"]), [tp]);
});

/** Each perp review the host prepares, on the account in use; `net` holds what each needs. */
function perpSetup() {
  const net = chain({ balances: { inj: 5n * INJ, [USDC]: 100_000_000n } });
  const [limit, take] = [`0x${"5a".repeat(32)}`, `0x${"7c".repeat(32)}`];
  net.state.perpOrders = { 1: [{ order_hash: limit, price: "5.5", quantity: "4", fillable: "4", margin: "4.4", isBuy: true }] };
  net.state.perpTriggers = { 1: [{ order_hash: take, price: "7.92", quantity: "10", margin: "0", triggerPrice: "8", isBuy: false, isLimit: false }] };
  net.state.perpPositions = { 1: [{ market_id: INJ_PERP, isLong: true, quantity: "10", entry_price: "5.5", margin: "20" }] };
  net.state.subDeposits = { 1: { [USDC]: { available: 50_000_000n, total: 60_000_000n } } };
  const asks = [
    { type: "prepare_perp_limit", market: INJ_PERP, long: true, quantity: "10", price: "5.9", leverage: 5 },
    { type: "prepare_perp_limit", market: INJ_PERP, long: true, quantity: "10", price: "6.6", trigger: "6.5", leverage: 5 },
    { type: "prepare_perp_trigger", market: INJ_PERP, nonce: 1, take: "7", slippage: 0.01 },
    { type: "prepare_perp_edit", market: INJ_PERP, nonce: 1, hash: limit, price: "5.6", quantity: "4" },
    { type: "prepare_perp_cancel", market: INJ_PERP, nonce: 1, hash: limit },
    { type: "prepare_perp_cancel_all", market: INJ_PERP },
    { type: "prepare_perp_margin", market: INJ_PERP, nonce: 1, amount: "5", add: true },
  ] as const;
  return { net, asks };
}

test("every perp review stops being signable after 30 seconds", async () => {
  const { net, asks } = perpSetup();
  const { service } = await wallet(net);
  for (const ask of asks) {
    const review = ok<Review>(await service.handle(ask as never));
    const realNow = Date.now;
    Date.now = () => realNow() + 31_000;
    try {
      assert.equal(code(await service.handle({ type: "confirm_send", digest: review.digest })), "not_approved", ask.type);
    } finally {
      Date.now = realNow;
    }
  }
  assert.equal(net.state.broadcasts.length, 0);
});

test("no perp review for a watch-only account or a Ledger", async () => {
  const { net, asks } = perpSetup();
  const { service } = await wallet(net);
  ok(await service.handle({ type: "add_watch", address: THEM }));
  for (const ask of asks) assert.equal(code(await service.handle(ask as never)), "watch_only", ask.type);
  // A Ledger's key (Ledger Live's account 1 of the same phrase): its Cosmos app doesn't sign orders yet.
  const v = callVault<{ unlock_key: string }>(handle, "create_vault", { password: PASSWORD });
  assert.ok(v.ok);
  const sealed = callVault<{ secret: string }>(handle, "seal_secret", { unlock_key: v.result.unlock_key, wallet: "d", secret: { mnemonic: PHRASE } });
  assert.ok(sealed.ok);
  const info = callVault<{ accounts: { public_key: string }[] }>(handle, "accounts", { secret: sealed.result.secret, wallet: "d", unlock_key: v.result.unlock_key, accounts: [{ derivation: "ledger_live", index: 1 }] });
  assert.ok(info.ok);
  ok(await service.handle({ type: "add_ledger", accounts: [{ path: "m/44'/60'/1'/0/0", public_key: info.result.accounts[0]!.public_key }] }));
  for (const ask of asks) assert.equal(code(await service.handle(ask as never)), "ledger", ask.type);
  assert.equal(net.state.broadcasts.length, 0);
});

test("orders across markets: the order counts are read once a minute, a market just ordered on at once", async () => {
  const net = chain({ balances: { inj: 5n * INJ, [USDC]: 100_000_000n } });
  const paths: string[] = [];
  const inner = net.fetch;
  net.fetch = async (input: string, init?: RequestInit) => {
    paths.push(new URL(input).pathname);
    return inner(input, init);
  };
  // The host's clock, set before it starts (it keeps the one it's given).
  const realNow = Date.now;
  let later = 0;
  Date.now = () => realNow() + later;
  try {
    const { service } = await wallet(net);
    const counts = () => paths.filter((p) => p.includes("/order_metadata/")).length;
    const lists = () => paths.filter((p) => p === "/injective/exchange/v2/derivative/markets").length;
    assert.deepEqual(ok(await service.handle({ type: "perp_all_orders" })), []);
    // Only the default account is in use: one account's counts, not ten.
    assert.equal(counts(), 1);
    const listed = lists();
    // An order lands from elsewhere: listed once the counts are read again.
    const resting = `0x${"5a".repeat(32)}`;
    net.state.perpOrders = { 0: [{ order_hash: resting, price: "5.5", quantity: "4", fillable: "4", margin: "4.4", isBuy: true }] };
    assert.deepEqual(ok(await service.handle({ type: "perp_all_orders" })), []);
    assert.equal(counts(), 1);
    assert.equal(lists(), listed, "the kept market list, not read again");
    // One prepared here is read at once.
    ok(await service.handle({ type: "prepare_perp_limit", market: INJ_PERP, long: true, quantity: "4", price: "5.5", leverage: 5 }));
    const all = ok<{ nonce: number; orders: { hash: string }[] }[]>(await service.handle({ type: "perp_all_orders" }));
    assert.deepEqual(all.map((e) => [e.nonce, e.orders.map((o) => o.hash)]), [[0, [resting]]]);
    assert.equal(counts(), 1);
    later = 61_000;
    const again = ok<{ nonce: number; orders: { hash: string }[] }[]>(await service.handle({ type: "perp_all_orders" }));
    assert.equal(counts(), 2);
    assert.deepEqual(again.map((e) => [e.nonce, e.orders.map((o) => o.hash)]), [[0, [resting]]]);
  } finally {
    Date.now = realNow;
  }
});

test("liquidation checks read positions first, a market only when one is held, nothing with notifications off", async () => {
  const net = chain({ balances: { inj: 5n * INJ } });
  const paths: string[] = [];
  const inner = net.fetch;
  net.fetch = async (input: string, init?: RequestInit) => {
    paths.push(new URL(input).pathname);
    return inner(input, init);
  };
  const { service } = await wallet(net);
  const check = () => (service as unknown as { liquidationCheck(): Promise<unknown[]> }).liquidationCheck();
  const perp = () => paths.filter((p) => p.startsWith("/injective/exchange/v2/derivative/markets"));
  const positions = () => paths.filter((p) => p.includes("/subaccount_positions/")).length;
  paths.length = 0;
  assert.deepEqual(await check(), []);
  assert.ok(positions() > 0);
  assert.deepEqual(perp(), [], "nothing held: no market read");
  net.state.perpPositions = { 1: [{ market_id: INJ_PERP, isLong: true, quantity: "10", entry_price: "5.5", margin: "20" }] };
  paths.length = 0;
  assert.deepEqual(await check(), []);
  assert.deepEqual(perp(), [`/injective/exchange/v2/derivative/markets/${INJ_PERP}`], "the one market held, on its own");
  ok(await service.handle({ type: "save_settings", notify: "off" }));
  paths.length = 0;
  assert.deepEqual(await check(), []);
  assert.equal(positions(), 0);
  assert.deepEqual(perp(), []);
});

// A liquidation of ME's short in trading account 1, as Injective's indexer lists the trade
// (mainnet's shape, 2026-12-08): the liquidated side, a market buy with no fee; `pnl` and
// `payout` in USDC base units. 20 USDC of margin: 1.5 paid out, 18.5 lost to the move.
const SUB1 = `${ME_EVM.toLowerCase()}${"1".padStart(24, "0")}`;
const LIQUIDATOR_TX = "6EA996409AD31757FF2BFA2C427FFBFC3ECD28ED8AAE6208FAF5D94DEDC6BE21";
function liquidated(height: number, at: number, over: Record<string, unknown> = {}) {
  return {
    orderHash: `0x${"1c".repeat(32)}`,
    subaccountId: SUB1,
    marketId: INJ_PERP,
    tradeExecutionType: "market",
    isLiquidation: true,
    positionDelta: { tradeDirection: "buy", executionPrice: "6500000", executionQuantity: "12", executionMargin: "0" },
    payout: "1500000",
    fee: "0",
    executedAt: at,
    tradeId: `${height}_1`,
    executionSide: "taker",
    pnl: "-18500000",
    ...over,
  };
}
/** The liquidator's transaction at `height`: it ran and liquidated `sub`'s position in `market`. */
function liquidatorTx(height: number, sub = SUB1, market = INJ_PERP, hash = LIQUIDATOR_TX, time = new Date().toISOString()) {
  return {
    txhash: hash,
    height: String(height),
    timestamp: time,
    code: 0,
    tx: {
      body: { messages: [{ "@type": "/injective.exchange.v2.MsgLiquidatePosition", sender: THEM, subaccount_id: sub, market_id: market }], memo: "" },
      auth_info: { fee: { amount: [], gas_limit: "300000" } },
    },
    events: [] as unknown[],
  };
}
type Item = { hash: string; height: string; kind: string; signed: boolean; changes: { denom: string; amount: string }[]; liquidation?: Record<string, unknown> };
type Page = { items: Item[]; tokens: Record<string, { symbol: string }>; more: boolean; cutoff: string | null; liquidationsDown?: true };
const MINE = Array.from({ length: 10 }, (_, n) => `${ME_EVM.toLowerCase()}${n.toString(16).padStart(24, "0")}`);

test("activity: an account that never traded perps reads as such, not as the indexer down", async () => {
  // The indexer leaves `trades` out of its answer when none match.
  const net = chain({ balances: { inj: 5n * INJ } });
  const { service } = await wallet(net);
  const page = ok<Page>(await service.handle({ type: "activity", page: 1 }));
  assert.equal(net.state.tradeAsks.length, 1);
  assert.equal(page.liquidationsDown, undefined);
  assert.equal(page.items.filter((a) => a.kind === "liquidation").length, 0);
});

test("activity: a liquidated position, which no transaction of the account's lists, from the indexer, confirmed on the user's node", async () => {
  const net = chain({ balances: { inj: 5n * INJ } });
  // A plain fill of ME's (not a market fill: not even asked for), and someone else's
  // liquidation: neither is a row.
  net.state.perpTrades = [
    liquidated(110, Date.now() - 60_000),
    { ...liquidated(105, Date.now() - 90_000), isLiquidation: false, tradeExecutionType: "limitFill", tradeId: "105_1" },
    { ...liquidated(104, Date.now() - 95_000), subaccountId: `0x${"ab".repeat(20)}${"0".repeat(24)}`, tradeId: "104_1" },
  ];
  net.state.blockTxs = { "110": [liquidatorTx(110)] };
  const { service } = await wallet(net);
  const page = ok<Page>(await service.handle({ type: "activity", page: 1 }));
  // Asked for ME's own ten trading accounts' market fills, a page and some of the next.
  assert.deepEqual(
    net.state.tradeAsks.map((a) => [a.subaccountIds, a.skip, a.limit, a.executionTypes]),
    [[MINE, "0", "60", "market,limitFill,limitMatchNewOrder,limitMatchRestingOrder"]],
  );
  const rows = page.items.filter((a) => a.kind === "liquidation");
  assert.equal(rows.length, 1);
  const [row] = rows;
  // Keyed by its trade; the liquidator's transaction, found at that height, apart.
  assert.deepEqual([row!.hash, row!.height, row!.signed, row!.changes], ["liquidation:110_1", "110", false, []]);
  assert.deepEqual(row!.liquidation, {
    marketId: INJ_PERP,
    market: "INJ/USDC PERP",
    base: "INJ",
    long: false,
    quantity: "12",
    price: "6.5",
    margin: { denom: USDC, amount: "20000000" },
    account: 1,
    tx: LIQUIDATOR_TX,
  });
  assert.deepEqual(net.state.blockLookups, ["110"]);
  // Between the account's own rows, by height; its quote token described.
  assert.deepEqual(page.items.map((a) => a.height).slice(0, 2), ["120", "110"]);
  assert.equal(page.tokens[USDC]?.symbol, "USDC");
  assert.equal(page.liquidationsDown, undefined);
  assert.deepEqual(net.state.unhandled, []);
  // Read again: the transaction found is kept, not asked for again.
  ok(await service.handle({ type: "activity", page: 1 }));
  assert.deepEqual(net.state.blockLookups, ["110"]);

  // A node without the liquidator's transaction: the same kind of key, no transaction (the
  // row says it's the indexer's word alone).
  net.state.blockTxs = {};
  net.state.perpTrades = [liquidated(111, Date.now() - 30_000)];
  const again = ok<Page>(await service.handle({ type: "activity", page: 1 }));
  const unknown = again.items.find((a) => a.kind === "liquidation")!;
  assert.equal(unknown.hash, "liquidation:111_1");
  assert.equal(unknown.liquidation!["tx"], undefined);
  // Found later: the same row, now with its transaction (a recent miss isn't kept).
  net.state.blockTxs = { "111": [liquidatorTx(111)] };
  const found = ok<Page>(await service.handle({ type: "activity", page: 1 })).items.find((a) => a.kind === "liquidation")!;
  assert.deepEqual([found.hash, found.liquidation!["tx"]], ["liquidation:111_1", LIQUIDATOR_TX]);

  // The indexer down: the rest of Activity as ever, and it says liquidations may be missing.
  net.state.indexerDown = true;
  const down = ok<Page>(await service.handle({ type: "activity", page: 1 }));
  assert.equal(down.liquidationsDown, true);
  assert.equal(down.items.filter((a) => a.kind === "liquidation").length, 0);
  assert.ok(down.items.length > 0);
});

test("activity: the default trading account's liquidation and the liquidator's transaction in its own lists make one row", async () => {
  const net = chain({ balances: { inj: 5n * INJ } });
  // The default account settles through the bank balance inside the liquidator's
  // transaction: 20 USDC of margin, a loss of 23, and 3 more taken from the balance.
  net.state.perpTrades = [liquidated(110, Date.now() - 60_000, { subaccountId: MINE[0], payout: "-3000000", pnl: "-23000000" })];
  const tx = { ...liquidatorTx(110, MINE[0]), events: moved(ME, THEM, `3000000${USDC}`) };
  net.state.blockTxs = { "110": [tx] };
  net.state.spentTxs = [tx];
  // A second position, in trading account 1, liquidated in the same transaction: its own row.
  net.state.perpTrades.push(liquidated(110, Date.now() - 60_000, { tradeId: "110_2" }));
  net.state.blockTxs["110"]!.push({ ...liquidatorTx(110), events: [] });
  const { service } = await wallet(net);
  const page = ok<Page>(await service.handle({ type: "activity", page: 1 }));
  assert.equal(page.items.filter((a) => a.hash === LIQUIDATOR_TX).length, 0, "the liquidator's transaction is the liquidation's row");
  const rows = page.items.filter((a) => a.kind === "liquidation");
  assert.deepEqual(
    rows.map((a) => [a.hash, a.liquidation!["account"], a.liquidation!["tx"], a.changes]),
    [
      ["liquidation:110_1", 0, LIQUIDATOR_TX, [{ denom: USDC, amount: "-3000000" }]],
      ["liquidation:110_2", 1, LIQUIDATOR_TX, []],
    ],
  );
  assert.deepEqual(rows[0]!.liquidation!["shortfall"], { denom: USDC, amount: "3000000" });
});

test("activity: a liquidation a batch carried is confirmed by it; one the node can't name takes the liquidator's transaction from the account's own lists", async () => {
  const net = chain({ balances: { inj: 5n * INJ } });
  // Mainnet's batch shape (2E4BC08F…), listing trading account 1's position beside another's.
  const BATCH = "2E4BC08F273BB1D7D41086826D2B5281FC27C0850BD6F55B281000640A93D4F4";
  const batch = liquidatorTx(112, SUB1, INJ_PERP, BATCH);
  batch.tx.body.messages = [
    { "@type": "/injective.exchange.v2.MsgBatchLiquidatePositions", sender: THEM, liquidations: [{ subaccount_id: `0x${"93".repeat(32)}`, market_id: INJ_PERP, order: null }, { subaccount_id: SUB1, market_id: INJ_PERP, order: null }] } as never,
  ];
  net.state.perpTrades = [liquidated(112, Date.now() - 60_000)];
  net.state.blockTxs = { "112": [batch] };
  const { service } = await wallet(net);
  const one = ok<Page>(await service.handle({ type: "activity", page: 1 })).items.find((a) => a.kind === "liquidation")!;
  assert.deepEqual([one.hash, one.liquidation!["tx"]], ["liquidation:112_1", BATCH]);
  // A single liquidation's read first (none at that height), then the batch's.
  assert.deepEqual(net.state.blockLookups, ["112", "112 batch"]);

  // The default trading account's, with the node's lookups failing: the liquidator's
  // transaction is in the account's own lists (it settled through the bank balance), so it
  // folds in all the same.
  const SETTLED = "CD".repeat(32);
  net.state.perpTrades = [liquidated(113, Date.now() - 60_000, { subaccountId: MINE[0], tradeId: "113_1" })];
  net.state.spentTxs = [{ ...liquidatorTx(113, MINE[0], INJ_PERP, SETTLED), events: moved(ME, THEM, `1000000${USDC}`) }];
  net.state.blockLookupsDown = true;
  const page = ok<Page>(await service.handle({ type: "activity", page: 1 }));
  assert.equal(page.items.filter((a) => a.hash === SETTLED).length, 0);
  const two = page.items.find((a) => a.kind === "liquidation")!;
  assert.deepEqual([two.hash, two.liquidation!["tx"], two.changes], ["liquidation:113_1", SETTLED, [{ denom: USDC, amount: "-1000000" }]]);
  // Run-8: a liquidator's transaction at that height in the account's lists that liquidated
  // another market isn't this one's: it stays unconfirmed, and that transaction stays a row.
  const OTHER = "EF".repeat(32);
  net.state.perpTrades = [liquidated(114, Date.now() - 60_000, { subaccountId: MINE[0], tradeId: "114_1" })];
  net.state.spentTxs = [{ ...liquidatorTx(114, MINE[0], INJ_FUTURE, OTHER), events: moved(ME, THEM, `1000000${USDC}`) }];
  const other = ok<Page>(await service.handle({ type: "activity", page: 1 }));
  assert.equal(other.items.find((a) => a.kind === "liquidation")!.liquidation!["tx"], undefined);
  assert.equal(other.items.filter((a) => a.hash === OTHER).length, 1);
});

test("activity: a perp order by its market and side, with its fill and a close's PnL from the indexer's fills at its block", async () => {
  const net = chain({ balances: { inj: 5n * INJ } });
  // ME's market sell with no margin from trading account 1: it closes a long.
  const base = indexed(125, ME, THEM, "1inj");
  const order = {
    ...base,
    txhash: "AB".repeat(32),
    tx: { ...base.tx, body: { messages: [{ "@type": "/injective.exchange.v2.MsgCreateDerivativeMarketOrder", sender: ME, order: { market_id: INJ_PERP, order_info: { subaccount_id: SUB1, fee_recipient: ME, price: "6.2", quantity: "3" }, order_type: "SELL", margin: "0" } }] } },
    // Only the fee moved in the transaction itself: the order fills at the block's end.
    events: base.events.slice(0, 4),
  };
  net.state.signedEvm.push(order);
  const fill = (id: string, quantity: string, price: string, pnl: string, over: Record<string, unknown> = {}) => ({
    ...liquidated(Number(id.split("_")[0]), Date.now() - 60_000),
    isLiquidation: false,
    tradeId: id,
    positionDelta: { tradeDirection: "sell", executionPrice: price, executionQuantity: quantity, executionMargin: "0" },
    pnl,
    payout: "0",
    ...over,
  });
  net.state.perpTrades = [
    fill("125_1", "2", "6400000", "-1000000"),
    fill("125_2", "1", "6700000", "500000"),
    // Another block's, another market's and another trading account's: not this order's.
    fill("124_1", "5", "6000000", "9000000"),
    fill("125_3", "4", "6000000", "9000000", { marketId: `0x${"cd".repeat(32)}` }),
    fill("125_4", "4", "6000000", "9000000", { subaccountId: MINE[2] }),
    // The default trading account's resting close, met in someone else's transaction, which
    // paid its payout into the balance.
    fill("126_1", "4", "6000000", "9000000", { subaccountId: MINE[0], payout: "260000000" }),
    // Another, in a block where only someone else sent the account that token: not its payout.
    fill("127_1", "4", "6000000", "9000000", { subaccountId: MINE[0], payout: "260000000" }),
    // Run-9: another, in a block where the exchange module paid the account another amount.
    fill("128_1", "4", "6000000", "9000000", { subaccountId: MINE[0], payout: "260000000" }),
  ];
  // The exchange module pays a default account's close.
  const paid = indexed(126, EXCHANGE_MODULE, ME, `260000000${USDC}`);
  const stranger = indexed(127, THEM, ME, `260000000${USDC}`);
  const otherPayout = indexed(128, EXCHANGE_MODULE, ME, `5000000${USDC}`);
  net.state.receivedTxs.push(paid, stranger, otherPayout);
  const { service } = await wallet(net);
  type Perp = { base?: string; long: boolean; close: boolean; fill?: { quantity: string; price: string; pnl?: { denom: string; amount: string } } };
  const page = ok<{ items: (Item & { perp?: Perp })[]; tokens: Record<string, { symbol: string }> }>(await service.handle({ type: "activity", page: 1 }));
  const row = page.items.find((a) => a.hash === "AB".repeat(32))!;
  assert.deepEqual(row.perp, { marketId: INJ_PERP, subaccountId: SUB1, long: false, close: true, base: "INJ", fill: { quantity: "3", price: "6.5", pnl: { denom: USDC, amount: "-500000" }, payout: { denom: USDC, amount: "0" } } });
  assert.equal(page.tokens[USDC]?.symbol, "USDC");
  // The fills no transaction of the account's made (an order resting on the book, met in
  // someone else's): each a row of its own, in its trading account; one in a market the
  // wallet can't read isn't shown.
  // The default account's payout folds into its fill's row: the transaction that paid it.
  const folded = page.items.filter((a) => a.height === "126");
  assert.equal(folded.length, 1);
  assert.deepEqual([folded[0]!.hash, folded[0]!.perp?.fill?.payout?.amount, folded[0]!.changes], [paid.txhash.toUpperCase(), "260000000", [{ denom: USDC, amount: "260000000" }]]);
  // A stranger's transfer at a fill's height stays its own row, and the fill its own (run-8 #55
  // review: the fold matched on height and token alone).
  const at127 = page.items.filter((a) => a.height === "127");
  assert.deepEqual(at127.map((a) => [a.hash, a.kind, a.changes]).sort(), [
    ["fill:127_1", "orderbook", []],
    [stranger.txhash.toUpperCase(), "receive", [{ denom: USDC, amount: "260000000" }]],
  ].sort());
  // Run-9: nor does an exchange-module receive of another amount: the fold is bound to the
  // payout, so it stays its own row and the fill Unconfirmed.
  const at128 = page.items.filter((a) => a.height === "128");
  assert.deepEqual(at128.map((a) => [a.hash, a.kind, a.changes]).sort(), [
    ["fill:128_1", "orderbook", []],
    [otherPayout.txhash.toUpperCase(), "receive", [{ denom: USDC, amount: "5000000" }]],
  ].sort());
  const resting = page.items.filter((a) => a.hash.startsWith("fill:"));
  assert.deepEqual(
    resting.map((a) => [a.hash, a.height, (a.perp as Perp & { resting?: unknown }).resting, a.perp?.fill?.pnl?.amount]),
    [
      ["fill:128_1", "128", { tradeId: "128_1", account: 0 }, "9000000"],
      ["fill:127_1", "127", { tradeId: "127_1", account: 0 }, "9000000"],
      ["fill:125_4", "125", { tradeId: "125_4", account: 2 }, "9000000"],
      ["fill:124_1", "124", { tradeId: "124_1", account: 1 }, "9000000"],
    ],
  );
  // The list says a fill is the indexer's word alone, as an unconfirmed liquidation does; the
  // folded payout is the node's transaction.
  const shown = (a: Item) => renderToStaticMarkup(createElement(ActivityRow, { a: a as never, tokens: page.tokens as never, validators: {}, dim: false, onOpen: () => {} }));
  assert.match(shown(resting[0]!), /Unconfirmed/);
  assert.doesNotMatch(shown(folded[0]!), /Unconfirmed/);
  // The folded row keeps what the node moved beside the indexer's PnL (run-9).
  assert.match(shown(folded[0]!), /260 USDC/);
  assert.match(shown(folded[0]!), /PnL, as the indexer reports it/);
});

test("activity: an indexer listing thousands of liquidations costs a few small reads, a few at a time", async () => {
  const net = chain({ balances: { inj: 5n * INJ } });
  // 500 liquidations, from two hours back, sent whatever the limit asked.
  net.state.perpTrades = Array.from({ length: 500 }, (_, i) => liquidated(10_000 - i, Date.now() - 7_200_000 - i * 1000));
  net.state.indexerOverfull = true;
  const paths: string[] = [];
  const inner = net.fetch;
  net.fetch = async (input: string, init?: RequestInit) => {
    paths.push(new URL(input).pathname);
    return inner(input, init);
  };
  const { service } = await wallet(net);
  const page = ok<Page>(await service.handle({ type: "activity", page: 1 }));
  const rows = page.items.filter((a) => a.kind === "liquidation");
  // A page's worth, and some of the next.
  assert.equal(rows.length, 60);
  // Twenty looked for on the node (none there: each a single liquidation's read, then a
  // batch's), at most eight at once, and the one market read once.
  const heights = () => new Set(net.state.blockLookups.map((b) => b.split(" ")[0]));
  assert.equal(heights().size, 20);
  assert.equal(net.state.blockLookups.length, 40);
  assert.ok(net.state.blockLookupsAtOnce <= 8, String(net.state.blockLookupsAtOnce));
  assert.equal(paths.filter((p) => p === `/injective/exchange/v2/derivative/markets/${INJ_PERP}`).length, 1);
  // The rest stay the indexer's word for now; the next read looks for the next twenty (the
  // misses, an hour old and more, aren't asked again).
  assert.equal(rows.filter((a) => a.liquidation!["tx"] === undefined).length, 60);
  ok(await service.handle({ type: "activity", page: 1 }));
  assert.equal(heights().size, 40);
  assert.equal(new Set(net.state.blockLookups).size, 80);
});

test("activity: the indexer's fills page on, but never hold back the rows the node confirmed", async () => {
  const net = chain({ balances: { inj: 5n * INJ } });
  // 70 market fills of ME's, all newer than its own rows: the first page reaches 60 of them.
  // Run-8: they set the cutoff, so an indexer listing fills far above the chain's height hid
  // every row. There is more to read, and the node's rows all show.
  net.state.perpTrades = Array.from({ length: 70 }, (_, i) => ({ ...liquidated(2000 - i, Date.now() - i * 1000), isLiquidation: false, tradeId: `${2000 - i}_1` }));
  const { service } = await wallet(net);
  const one = ok<Page>(await service.handle({ type: "activity", page: 1 }));
  // The cutoff is where the account's own lists reach (the fake's page ends at 100), not the
  // fills' 1941.
  assert.deepEqual([one.more, one.cutoff], [true, "100"]);
  // Page 2 starts after page 1's own 50, overlapping by 10.
  const two = ok<Page>(await service.handle({ type: "activity", page: 2 }));
  assert.deepEqual(net.state.tradeAsks.map((a) => [a.skip, a.limit]), [["0", "60"], ["50", "60"]]);
  assert.notEqual(two.cutoff, "1941");
  // Fills at heights no chain has reached: the account's own send still shows.
  const far = chain({ balances: { inj: 5n * INJ } });
  far.state.perpTrades = Array.from({ length: 70 }, (_, i) => ({ ...liquidated(9_000_000_000 - i, Date.now() - i * 1000), isLiquidation: false, tradeId: `${9_000_000_000 - i}_1` }));
  far.state.spentTxs = [indexed(120, ME, THEM, "1inj")];
  const w = await wallet(far);
  const shown = ok<Page>(await w.service.handle({ type: "activity", page: 1 }));
  assert.ok(shown.cutoff === null || BigInt(shown.cutoff) <= 120n, String(shown.cutoff));
  assert.ok(shown.items.some((a) => a.height === "120"));
  assert.equal(shown.more, true);
});

test("liquidation alerts: a liquidation said once it is confirmed on the user's node, with its size, price and the margin lost", async () => {
  const net = chain({ balances: { inj: 5n * INJ } });
  // One from yesterday, before alerts were watching: not replayed.
  net.state.perpTrades = [liquidated(90, Date.now() - 86_400_000)];
  net.state.blockTxs = { "90": [liquidatorTx(90)] };
  const { service, ui, local } = await wallet(net);
  const check = () => (service as unknown as { liquidationCheck(): Promise<{ id: string; title: string; message: string }[]> }).liquidationCheck();
  const watermark = () => ((local.data.get("liq_watch") as { liquidated?: Record<string, { from?: number }> } | undefined)?.liquidated ?? {})[`mainnet ${ME_EVM.toLowerCase()}`]?.from;
  assert.deepEqual(await check(), []);
  // Market fills only, from a quarter of an hour back.
  const first = net.state.tradeAsks.at(-1)!;
  assert.equal(first.executionTypes, "market");
  assert.ok(Math.abs(Number(first.startTime) - (Date.now() - 15 * 60_000)) < 5_000, first.startTime ?? "");
  // A new one the user's node doesn't have yet: not said.
  net.state.perpTrades = [liquidated(110, Date.now() - 1000), ...net.state.perpTrades];
  assert.deepEqual(await check(), []);
  net.state.blockTxs["110"] = [liquidatorTx(110)];
  ui.popupOpen = true;
  assert.deepEqual(await check(), []); // the popup is open: kept for later
  ui.popupOpen = false;
  const [said] = await check();
  assert.equal(said!.title, "INJ short liquidated");
  assert.equal(said!.message, "12 INJ closed at 6.5. 20 USDC of margin lost. Trading account 1.");
  assert.equal(said!.id, `liquidated|mainnet|${LIQUIDATOR_TX}|${SUB1}|${INJ_PERP}`);
  assert.deepEqual(await check(), []); // said once
  // The next check reads from a little before this one, never from ahead of now.
  const from = watermark()!;
  assert.ok(from <= Date.now() && from >= Date.now() - 11 * 60_000, String(from));
  // Only ME's own trading accounts were asked about.
  assert.ok(net.state.tradeAsks.every((a) => a.subaccountIds.join() === MINE.join()));
  // Notifications off: the indexer isn't asked, and where alerts were read from is
  // forgotten (only what was just said stays, so it isn't said twice).
  ok(await service.handle({ type: "save_settings", notify: "off" }));
  const asked = net.state.tradeAsks.length;
  assert.deepEqual(await check(), []);
  assert.equal(net.state.tradeAsks.length, asked);
  assert.equal(watermark(), undefined);
  // On again, with one from an hour back that happened while it was off: not replayed, and
  // the one just said isn't said again.
  net.state.perpTrades = [liquidated(120, Date.now() - 3_600_000), ...net.state.perpTrades];
  net.state.blockTxs["120"] = [liquidatorTx(120, SUB1, INJ_PERP, "12".repeat(32))];
  ok(await service.handle({ type: "save_settings", notify: "active" }));
  assert.deepEqual(await check(), []);
  assert.ok(Math.abs(Number(net.state.tradeAsks.at(-1)!.startTime) - (Date.now() - 15 * 60_000)) < 5_000);
});

test("liquidation alerts: twins in one block both said, a market not read as a perp passed over, a failed read tried again, a time ahead held to now", async () => {
  const net = chain({ balances: { inj: 5n * INJ } });
  const { service, local } = await wallet(net);
  const check = async () => (await (service as unknown as { liquidationCheck(): Promise<{ title: string; message: string; id: string }[]> }).liquidationCheck()).map((n) => n.id.split("|")[2]!.replace(/^0+/, ""));
  // Each height's liquidator transaction its own, as on chain.
  const tx = (h: number) => liquidatorTx(h, SUB1, INJ_PERP, String(h).padStart(64, "0"));
  assert.deepEqual(await check(), []);
  const at = Date.now() - 2000;
  net.state.perpTrades = [liquidated(110, at)];
  net.state.blockTxs = { "110": [tx(110), liquidatorTx(110, MINE[0], INJ_PERP, "AB".repeat(32))] };
  assert.deepEqual(await check(), ["110"]);
  // Its twin, at the same time in the same block, listed by the indexer only now: said too.
  // A loss past its margin: at most the whole loss.
  net.state.perpTrades = [liquidated(110, at, { tradeId: "110_2", subaccountId: MINE[0], payout: "-3000000", pnl: "-23000000" }), ...net.state.perpTrades];
  const [twin] = await (service as unknown as { liquidationCheck(): Promise<{ message: string }[]> }).liquidationCheck();
  assert.equal(twin!.message, "12 INJ closed at 6.5. Up to 23 USDC lost.");
  // A market the wallet doesn't read as a perp: passed over, and one after it still said.
  net.state.perpTrades = [liquidated(112, Date.now() - 500), liquidated(111, Date.now() - 1000, { marketId: INJ_FUTURE }), ...net.state.perpTrades];
  net.state.blockTxs["111"] = [liquidatorTx(111, SUB1, INJ_FUTURE)];
  net.state.blockTxs["112"] = [tx(112)];
  assert.deepEqual(await check(), ["112"]);
  // Nothing new: no market read at all (only those of liquidations not said yet are).
  const reads = net.state.marketReads.length;
  assert.deepEqual(await check(), []);
  assert.equal(net.state.marketReads.length, reads);
  // The market's read failing, then the lookup's: not said, and tried again.
  net.state.perpTrades = [liquidated(113, Date.now() - 300), ...net.state.perpTrades];
  net.state.blockTxs["113"] = [tx(113)];
  net.state.perpMarketDown = true;
  assert.deepEqual(await check(), []);
  net.state.perpMarketDown = false;
  net.state.blockLookupsDown = true;
  assert.deepEqual(await check(), []);
  net.state.blockLookupsDown = false;
  assert.deepEqual(await check(), ["113"]);
  // A time an hour ahead: said once, and the next check still reads from no later than now.
  net.state.perpTrades = [liquidated(114, Date.now() + 3_600_000), ...net.state.perpTrades];
  net.state.blockTxs["114"] = [tx(114)];
  assert.deepEqual(await check(), ["114"]);
  const from = (local.data.get("liq_watch") as { liquidated: Record<string, { from: number }> }).liquidated[`mainnet ${ME_EVM.toLowerCase()}`]!.from;
  assert.ok(from <= Date.now(), String(from - Date.now()));
  net.state.perpTrades = [liquidated(115, Date.now() - 100), ...net.state.perpTrades];
  net.state.blockTxs["115"] = [tx(115)];
  assert.deepEqual(await check(), ["115"]);
});

// Run-8: the node confirms a transaction, not the indexer's trade ID or time. One liquidator
// transaction listed under several trade IDs was said once per ID, and an old one the indexer
// dated as new was said as new.
test("liquidation alerts: one confirmed transaction is said once, and an old one dated as new isn't said", async () => {
  const net = chain({ balances: { inj: 5n * INJ } });
  const { service } = await wallet(net);
  const check = async () => (await (service as unknown as { liquidationCheck(): Promise<{ id: string }[]> }).liquidationCheck()).map((n) => n.id);
  assert.deepEqual(await check(), []);
  const at = Date.now() - 2000;
  net.state.perpTrades = ["130_1", "130_5", "130_9"].map((tradeId) => liquidated(130, at, { tradeId }));
  net.state.blockTxs = { "130": [liquidatorTx(130)] };
  assert.deepEqual(await check(), [`liquidated|mainnet|${LIQUIDATOR_TX}|${SUB1}|${INJ_PERP}`]);
  // Listed again under a new trade ID later: not said again.
  net.state.perpTrades = [liquidated(130, at, { tradeId: "130_12" }), ...net.state.perpTrades];
  assert.deepEqual(await check(), []);
  // A liquidation a day old on the node, dated now by the indexer: not said.
  net.state.perpTrades = [liquidated(140, Date.now() - 500), ...net.state.perpTrades];
  net.state.blockTxs["140"] = [liquidatorTx(140, SUB1, INJ_PERP, "14".repeat(32), new Date(Date.now() - 86_400_000).toISOString())];
  assert.deepEqual(await check(), []);
  assert.deepEqual(await check(), []);
});

test("liquidation alerts: removing an account forgets where its alerts were", async () => {
  const net = chain({ balances: { inj: 5n * INJ } });
  const { service, local } = await wallet(net);
  const check = () => (service as unknown as { liquidationCheck(): Promise<unknown[]> }).liquidationCheck();
  const two = ok<{ accounts: { addresses: Record<string, string> }[] }>(await service.handle({ type: "add_account" }));
  const second = Object.values(two.accounts[1]!.addresses).find((a) => /^0x[0-9a-fA-F]{40}$/.test(a))!.toLowerCase();
  ok(await service.handle({ type: "switch_account", index: 1 }));
  await check();
  const kept = () => Object.keys((local.data.get("liq_watch") as { liquidated?: Record<string, unknown> }).liquidated ?? {});
  assert.deepEqual(kept(), [`mainnet ${second}`]);
  ok(await service.handle({ type: "remove_account", index: 1 }));
  assert.deepEqual(kept(), []);
});

// Run-8: the check's write wasn't ordered with the account records: one in flight across a
// removal or a Reset wrote the gone account's entries back from the list it read before.
test("liquidation alerts: a check in flight across a removal or a Reset writes nothing of the gone account", async () => {
  const net = chain({ balances: { inj: 5n * INJ } });
  const honest = net.fetch;
  let gate: Promise<void> | null = null;
  let waiting = false;
  net.fetch = async (input: string, init?: RequestInit) => {
    if (gate) {
      waiting = true;
      await gate;
    }
    return honest(input, init);
  };
  const { service, local } = await wallet(net);
  const check = () => (service as unknown as { liquidationCheck(): Promise<unknown[]> }).liquidationCheck();
  const kept = () => Object.keys(((local.data.get("liq_watch") as { liquidated?: Record<string, unknown> } | undefined)?.liquidated) ?? {});
  const held = async (during: () => Promise<unknown>) => {
    let open!: () => void;
    waiting = false;
    gate = new Promise((r) => (open = r));
    const running = check();
    for (let i = 0; i < 200 && !waiting; i++) await new Promise((r) => setTimeout(r, 5));
    assert.ok(waiting, "the check is waiting on the network");
    await during();
    gate = null;
    open();
    await running;
  };
  const two = ok<{ accounts: { addresses: Record<string, string> }[] }>(await service.handle({ type: "add_account" }));
  const second = Object.values(two.accounts[1]!.addresses).find((a) => /^0x[0-9a-fA-F]{40}$/.test(a))!.toLowerCase();
  ok(await service.handle({ type: "switch_account", index: 1 }));
  await held(async () => ok(await service.handle({ type: "remove_account", index: 1 })));
  assert.ok(!kept().includes(`mainnet ${second}`), kept().join());
  await held(async () => ok(await service.handle({ type: "reset", password: PASSWORD })));
  assert.ok(!local.data.has("liq_watch"), JSON.stringify(local.data.get("liq_watch")));
});
