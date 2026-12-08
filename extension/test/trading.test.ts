// Trading accounts through the service: coins from the balance into a trading account, back,
// and between two of them, and an order from a trading account's own funds. Each is built,
// graded and signed by the real WASM vault, against a fake chain.

import assert from "node:assert/strict";
import { test } from "node:test";

import { knownToken } from "@choice-wallet/chain";

import { positionDenom } from "../src/host/inventory";
import { chain, code, INJ, INJ_PERP, ME, ME_EVM, ok, USDC, wallet } from "./fake";

type Review = { digest: string; display: { messages: Record<string, unknown>[] }; risk: { level: string; findings: { rule: string; message: string }[] }; tokens: Record<string, { symbol: string; decimals: number }> };
type Failed = { ok: false; error: { code: string; message: string } };
const sub = (n: number) => `${ME_EVM.toLowerCase()}${n.toString(16).padStart(24, "0")}`;
const message = (r: unknown) => (r as Failed).error.message;

test("into a trading account: an exchange deposit to the account's own, graded as a move and signed", async () => {
  const net = chain({ balances: { inj: 5n * INJ, [USDC]: 100_000_000n } });
  const { service } = await wallet(net);
  const review = ok<Review>(await service.handle({ type: "prepare_trading_move", from: 0, to: 2, denom: USDC, amount: "40000000" }));
  const [m] = review.display.messages;
  assert.deepEqual([m!["type"], m!["sender"], m!["subaccount_id"], m!["amount"]], ["exchange_deposit", ME, sub(2), { denom: USDC, amount: "40000000" }]);
  assert.deepEqual(review.risk.findings.map((f) => f.rule), ["exchange_deposit"]);
  assert.equal(review.risk.level, "info");
  // The coin moved is described, so the review shows 40 USDC, not base units.
  assert.deepEqual([review.tokens[USDC]?.symbol, review.tokens[USDC]?.decimals], ["USDC", 6]);
  ok(await service.handle({ type: "confirm_send", digest: review.digest }));
  assert.equal(net.state.broadcasts.length, 1);
  assert.ok(Buffer.from(net.state.broadcasts[0]!, "base64").includes(Buffer.from("/injective.exchange.v2.MsgDeposit")));
  assert.deepEqual(net.state.unhandled, []);
});

test("Max of INJ into a trading account keeps the fee and some INJ for later fees", async () => {
  const net = chain({ balances: { inj: 5n * INJ } });
  const { service } = await wallet(net);
  const review = ok<Review>(await service.handle({ type: "prepare_trading_move", from: 0, to: 1, denom: "inj", amount: "max" }));
  const moved = BigInt((review.display.messages[0]!["amount"] as { amount: string }).amount);
  assert.ok(moved < 5n * INJ - 10n ** 16n && moved > 4n * INJ, String(moved));
});

test("between trading accounts, and back to the balance: only what is free there moves", async () => {
  const net = chain({ balances: { inj: 5n * INJ } });
  net.state.subDeposits = { 2: { [USDC]: { available: 50_000_000n, total: 60_000_000n } } };
  const { service } = await wallet(net);
  const across = ok<Review>(await service.handle({ type: "prepare_trading_move", from: 2, to: 3, denom: USDC, amount: "40000000" }));
  const [t] = across.display.messages;
  assert.deepEqual([t!["type"], t!["source_subaccount_id"], t!["destination_subaccount_id"], t!["amount"]], ["subaccount_transfer", sub(2), sub(3), { denom: USDC, amount: "40000000" }]);
  assert.deepEqual(across.risk.findings.map((f) => f.rule), ["subaccount_transfer"]);
  ok(await service.handle({ type: "confirm_send", digest: across.digest }));
  assert.ok(Buffer.from(net.state.broadcasts[0]!, "base64").includes(Buffer.from("/injective.exchange.v2.MsgSubaccountTransfer")));
  // Max is what's free, not what backs open orders.
  const all = ok<Review>(await service.handle({ type: "prepare_trading_move", from: 2, to: 0, denom: USDC, amount: "max" }));
  const [w] = all.display.messages;
  assert.deepEqual([w!["type"], w!["subaccount_id"], w!["amount"]], ["exchange_withdraw", sub(2), { denom: USDC, amount: "50000000" }]);
  const over = await service.handle({ type: "prepare_trading_move", from: 2, to: 3, denom: USDC, amount: "55000000" });
  assert.equal(code(over), "insufficient");
  assert.equal(message(over), "That's more than trading account 2 has free.");
  // An account with none of it.
  assert.equal(code(await service.handle({ type: "prepare_trading_move", from: 4, to: 0, denom: USDC, amount: "1" })), "insufficient");
  assert.deepEqual(net.state.unhandled, []);
});

test("a move needs two of the account's trading accounts and a coin the exchange holds", async () => {
  const net = chain({ balances: { inj: 5n * INJ, [USDC]: 100_000_000n } });
  const { service } = await wallet(net);
  const move = (r: Record<string, unknown>) => service.handle({ type: "prepare_trading_move", from: 0, to: 1, denom: USDC, amount: "1", ...r } as never);
  assert.equal(code(await move({ to: 0 })), "bad_request");
  assert.equal(code(await move({ to: 10 })), "bad_request");
  assert.equal(code(await move({ from: -1 })), "bad_request");
  assert.equal(code(await move({ to: 1.5 })), "bad_request");
  assert.equal(code(await move({ denom: "cw20:inj1qqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqq" })), "bad_request");
  assert.equal(code(await move({ amount: "0" })), "invalid_amount");
  assert.equal(code(await move({ amount: "100000001" })), "insufficient");
  assert.equal(net.state.broadcasts.length, 0);
});

test("an order from a trading account spends what it has free there, not the balance", async () => {
  // No USDC in the balance: trading account 2 has it.
  const net = chain({ balances: { inj: 5n * INJ } });
  net.state.subDeposits = { 2: { [USDC]: { available: 100_000_000n, total: 100_000_000n } } };
  const { service } = await wallet(net);
  const review = ok<Review>(await service.handle({ type: "prepare_perp_order", market: INJ_PERP, long: true, quantity: "10", leverage: 5, nonce: 2 }));
  const [m] = review.display.messages;
  assert.deepEqual([m!["type"], m!["subaccount_id"], m!["margin"]], ["derivative_market_order", sub(2), "12.1402"]);
  // Weighed against the trading account, not the (empty) balance.
  assert.deepEqual(review.risk.findings.map((f) => f.rule), ["derivative_order"]);
  // The default account, which trades from the balance, has none.
  assert.equal(code(await service.handle({ type: "prepare_perp_order", market: INJ_PERP, long: true, quantity: "10", leverage: 5 })), "insufficient");
  // More than account 2 has free: 121.4 USDC of margin.
  const over = await service.handle({ type: "prepare_perp_order", market: INJ_PERP, long: true, quantity: "20", leverage: 1, nonce: 2 });
  assert.equal(message(over), "That's more than trading account 2 has free.");
  assert.equal(code(await service.handle({ type: "prepare_perp_order", market: INJ_PERP, long: true, quantity: "1", leverage: 2, nonce: 10 })), "bad_request");
  const again = ok<Review>(await service.handle({ type: "prepare_perp_order", market: INJ_PERP, long: true, quantity: "10", leverage: 5, nonce: 2 }));
  ok(await service.handle({ type: "confirm_send", digest: again.digest }));
  assert.equal(net.state.broadcasts.length, 1);
});

test("an order against a position held in that trading account is refused, not one held in another", async () => {
  const net = chain({ balances: { inj: 5n * INJ } });
  net.state.subDeposits = { 2: { [USDC]: { available: 100_000_000n, total: 100_000_000n } }, 3: { [USDC]: { available: 100_000_000n, total: 100_000_000n } } };
  net.state.perpPositions = { 2: [{ market_id: INJ_PERP, isLong: false, quantity: "3.5", entry_price: "6.5", margin: "10" }] };
  const { service } = await wallet(net);
  assert.equal(code(await service.handle({ type: "prepare_perp_order", market: INJ_PERP, long: true, quantity: "1", leverage: 2, nonce: 2 })), "opposite");
  ok<Review>(await service.handle({ type: "prepare_perp_order", market: INJ_PERP, long: true, quantity: "1", leverage: 2, nonce: 3 }));
});

// Run-7: anyone can deposit into a trading account 1-9. What the token filter hides elsewhere
// is hidden here too, behind a count, and an account holding only that isn't in use.
test("a token someone else deposited into a trading account is hidden as the token filter hides it", async () => {
  const JUNK = "factory/inj1qqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqq/usdt";
  const net = chain({ balances: { inj: 5n * INJ } });
  net.state.subDeposits = { 1: { [JUNK]: { available: 10n ** 12n, total: 10n ** 12n } }, 2: { [USDC]: { available: 5_000_000n, total: 5_000_000n }, [JUNK]: { available: 1n, total: 1n } } };
  const { service } = await wallet(net);
  type Inv = { subaccounts: { nonce: number; deposits: { denom: string }[] }[]; hiddenDeposits?: number };
  const inv = ok<Inv>(await service.handle({ type: "inventory" }));
  assert.deepEqual(inv.subaccounts.map((s) => [s.nonce, s.deposits.map((x) => x.denom)]), [[2, [USDC]]]);
  assert.equal(inv.hiddenDeposits, 2);
  // Shown by the user: there again.
  ok(await service.handle({ type: "save_token_filter", filter: { all: false, hideSmall: false, shown: [JUNK], hidden: [] } }));
  const shown = ok<Inv>(await service.handle({ type: "inventory" }));
  assert.deepEqual(shown.subaccounts.map((s) => s.nonce), [1, 2]);
  assert.equal(shown.hiddenDeposits, undefined);
  // Each screen asks only for its own part.
  assert.deepEqual(ok<Inv>(await service.handle({ type: "inventory", part: "trading" })).subaccounts.map((s) => s.nonce), [1, 2]);
  assert.deepEqual(ok<Inv>(await service.handle({ type: "inventory", part: "liquidity" })).subaccounts, []);
  assert.equal(code(await service.handle({ type: "inventory", part: "everything" } as never)), "bad_request");
});

// A WINJ/USDC position in Choice's EVM pools (as #77 is): the EVM gives its currencies'
// addresses in lowercase, and the list's keys are checksummed. Both show as listed, whatever
// the LCD's pairs say, or with none.
test("a WINJ/USDC position in Choice's EVM pools names both tokens by their listed keys", () => {
  const WINJ = "0x0000000088827d2d103ee2d9a6b781773ae03ffb";
  const USDC_EVM = "0xa00c59ff5a080d2b954d0c75e46e22a0c371235a";
  const OTHER = "0x5555555555555555555555555555555555555555";
  for (const pairs of [new Map<string, string>(), new Map([["factory/inj1qqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqq/winj", "0x0000000088827D2D103EE2D9A6B781773AE03FFB"]])]) {
    const denomOf = positionDenom("mainnet", pairs);
    for (const [a, symbol] of [[WINJ, "WINJ"], [USDC_EVM, "USDC"]] as const) {
      const t = knownToken("mainnet", denomOf(a));
      assert.deepEqual([t?.symbol, t?.known], [symbol, true], a);
    }
  }
  // The zero address is INJ; an unlisted token takes the LCD's pair, else its `evm:` key.
  const denomOf = positionDenom("mainnet", new Map([["factory/inj1qqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqq/x", "0x5555555555555555555555555555555555555555"]]));
  assert.equal(denomOf("0x0000000000000000000000000000000000000000"), "inj");
  assert.equal(denomOf(OTHER), "factory/inj1qqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqq/x");
  assert.equal(positionDenom("mainnet", new Map())(OTHER), `evm:${OTHER}`);
});
