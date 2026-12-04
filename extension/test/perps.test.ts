// Trading perpetuals through the service: a market order from the default trading account and
// closing a position, each worked out from the market as the chain gives it, built, graded with
// the mark price and signed by the real WASM vault, against a fake chain.

import assert from "node:assert/strict";
import { test } from "node:test";

import { chain, code, INJ, INJ_PERP, ME, ME_EVM, ok, USDC, wallet } from "./fake";

type Review = { digest: string; display: { messages: Record<string, unknown>[] }; risk: { level: string; findings: { rule: string; message: string }[] } };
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
