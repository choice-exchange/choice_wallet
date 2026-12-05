// Trading perpetuals through the service: a market order from the default trading account and
// closing a position, each worked out from the market as the chain gives it, built, graded with
// the mark price and signed by the real WASM vault, against a fake chain.

import assert from "node:assert/strict";
import { test } from "node:test";

import { chain, code, INJ, INJ_PERP, ME, ME_EVM, ok, USDC, wallet } from "./fake";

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
  assert.deepEqual(review.perp, { id: INJ_PERP, ticker: "INJ/USDC PERP", base: "INJ", quote: "USDC", quoteDecimals: 6, takerFee: 0.0005 });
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
  // Bankrupt at 6 + 0.2 / 3.5 = 6.0571; over 1.0005 for the fee, down to the tick: 6.0541.
  assert.equal(await price("6", "0.2", 0.05), "6.0541");
  // Already past it at the 6.01 ask: no close is sent.
  assert.equal(await price("5.9", "0.1", 0.01), "invalid_amount");
  assert.equal(net.state.broadcasts.length, 0);
});
