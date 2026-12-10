// Trading accounts through the service: coins from the balance into a trading account, back,
// and between two of them, and an order from a trading account's own funds. Each is built,
// graded and signed by the real WASM vault, against a fake chain.

import assert from "node:assert/strict";
import { test } from "node:test";

import { knownToken, NETWORKS } from "@choice-wallet/chain";

import { positionDenom } from "../src/host/inventory";
import { chain, code, INJ, INJ_PERP, ME, ME_EVM, ok, PERMIT2, USDC, USDC_ERC20, wallet } from "./fake";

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

// Run-8: anyone can send an XYK share (or a position NFT) too. A position with a token the
// filter hides is hidden as its deposits are, behind a count; shown by the user, it's there.
test("a liquidity position with a token the filter hides is hidden, behind a count", async () => {
  const POOL = `inj1${"q".repeat(58)}`;
  const LP = `factory/${POOL}/lp`;
  const JUNK = "factory/inj1qqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqq/usdt";
  const net = chain({ balances: { inj: 5n * INJ, [LP]: 1000n } });
  const honest = net.fetch;
  const infos = [{ native_token: { denom: "inj" } }, { native_token: { denom: JUNK } }];
  net.fetch = async (input: string, init?: RequestInit) => {
    const answer = (data: unknown) => new Response(JSON.stringify(data), { status: 200 });
    const url = new URL(String(input));
    // Choice's factory lists the pair, and the bank backs what it claims.
    if (url.pathname.endsWith("/cosmos/bank/v1beta1/supply/by_denom")) return answer({ amount: { denom: LP, amount: "10000" } });
    if (url.pathname.includes(`/cosmos/bank/v1beta1/balances/${POOL}/by_denom`)) return answer({ balance: { denom: url.searchParams.get("denom"), amount: "1000000000000" } });
    const m = /\/contract\/([^/]+)\/smart\/([^/?]+)/.exec(String(input));
    if (m && (m[1] === POOL || m[1] === NETWORKS.mainnet.choice.xykFactory)) {
      const q = JSON.parse(atob(decodeURIComponent(m[2]!))) as Record<string, unknown>;
      if (m[1] !== POOL) return answer({ data: { asset_infos: infos, contract_addr: POOL, liquidity_token: LP } });
      if ("pair" in q) return answer({ data: { asset_infos: infos, liquidity_token: LP } });
      if ("pool" in q) return answer({ data: { total_share: "10000", assets: [{ info: infos[0], amount: "1000000" }, { info: infos[1], amount: "1000000000000" }] } });
    }
    return honest(input, init);
  };
  const { service } = await wallet(net);
  type Inv = { xyk: { pool: string }[]; hiddenPositions?: number };
  const inv = ok<Inv>(await service.handle({ type: "inventory", part: "liquidity" }));
  assert.deepEqual([inv.xyk, inv.hiddenPositions], [[], 1]);
  ok(await service.handle({ type: "save_token_filter", filter: { all: false, hideSmall: false, shown: [JUNK], hidden: [] } }));
  const shown = ok<Inv>(await service.handle({ type: "inventory", part: "liquidity" }));
  assert.deepEqual([shown.xyk.map((x) => x.pool), shown.hiddenPositions], [[POOL], undefined]);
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

type EvmReview = { digest: string; display: { to: string; call: Record<string, string> }; risk: { level: string; findings: { rule: string }[] }; position?: Record<string, unknown> };

test("a position in Choice's EVM pools: its fees collected, or part of it taken out, paid to this account", async () => {
  const net = chain({ balances: { inj: 5n * INJ } });
  net.state.cl77 = ME_EVM.toLowerCase();
  const { service } = await wallet(net);
  // Fees only: no liquidity, no floor, both tokens to ME.
  const collect = ok<EvmReview>(await service.handle({ type: "prepare_cl_collect", id: "77" }));
  const c = collect.display.call;
  assert.equal(collect.display.to.toLowerCase(), "0x97bd3c29ad3826bca9f548847f3734b10751841f");
  assert.deepEqual([c["type"], c["token_id"], c["liquidity"], c["amount0_min"], c["amount1_min"], c["recipient"]], ["cl_decrease", "77", "0", "0", "0", ME_EVM]);
  assert.deepEqual(collect.risk.findings.map((f) => f.rule), ["position_decrease"]);
  assert.equal(collect.risk.level, "info");
  assert.deepEqual([collect.position?.["collect"], collect.position?.["owed0"], collect.position?.["owed1"]], [true, "982529534809293", "6055"]);
  ok(await service.handle({ type: "confirm_send", digest: collect.digest }));
  assert.equal(net.state.evmSent.length, 1);
  // Half: half the liquidity, each token floored 1% under what it frees at today's price.
  const half = ok<EvmReview>(await service.handle({ type: "prepare_cl_remove", id: "77", percent: 50 }));
  const h = half.display.call;
  assert.equal(h["liquidity"], (574639386043n / 2n).toString());
  const [e0, e1] = [BigInt(String(half.position?.["expected0"])), BigInt(String(half.position?.["expected1"]))];
  assert.ok(e0 > 124_000_000_000_000_000n && e0 < 124_500_000_000_000_000n, String(e0));
  assert.equal(h["amount0_min"], ((e0 * 9900n) / 10000n).toString());
  assert.equal(h["amount1_min"], ((e1 * 9900n) / 10000n).toString());
  assert.deepEqual(half.risk.findings.map((f) => f.rule), ["position_decrease"]);
  // All of it is the position's liquidity exactly.
  const all = ok<EvmReview>(await service.handle({ type: "prepare_cl_remove", id: "77", percent: 100 }));
  assert.equal(all.display.call["liquidity"], "574639386043");
  // Another's position, a bad share, or one this account no longer holds.
  assert.equal(code(await service.handle({ type: "prepare_cl_remove", id: "77", percent: 101 })), "bad_request");
  assert.equal(code(await service.handle({ type: "prepare_cl_remove", id: "77", percent: 2.5 })), "bad_request");
  assert.equal(code(await service.handle({ type: "prepare_cl_collect", id: "90" })), "not_found");
  net.state.cl77 = "0x2222222222222222222222222222222222222222";
  assert.equal(code(await service.handle({ type: "prepare_cl_collect", id: "77" })), "not_found");
  assert.deepEqual(net.state.unhandled, []);
});

// Run-8: the manager takes any pool key, so anyone can open a pool run by their own hook and
// mint a position in it to this account. Listed as a pool outside Choice's, never added to;
// taking out stays. Choice's own launch hooks are its pools.
test("a position in a pool run by a hook outside Choice's: shown as such, never added to", async () => {
  const WINJ = "0x0000000088827d2d103ee2d9a6b781773ae03ffb";
  const net = chain({ balances: { inj: 5n * INJ }, evm: { [WINJ]: 10n ** 18n, [USDC_ERC20]: 5_000_000n } });
  net.state.erc20Extra[WINJ] = { symbol: "WINJ", name: "Wrapped INJ", decimals: 18 };
  net.state.cl77 = ME_EVM.toLowerCase();
  const hook = "0x5555555555555555555555555555555555555555";
  net.state.cl77Hooks = hook;
  net.state.cl77Parameters = "a0055";
  const { service } = await wallet(net);
  // (Listing it as outside Choice's is chain/test/clpositions.test.ts's: the same read.)
  const add = { type: "prepare_cl_add", id: "77", amount0: (10n ** 17n).toString(), amount1: "600000" } as const;
  assert.equal(code(await service.handle(add)), "bad_request");
  assert.equal(net.state.evmSent.length, 0);
  ok(await service.handle({ type: "prepare_cl_remove", id: "77", percent: 100 }));
  // No hook, but hook bits set: not a pool the wallet knows either.
  net.state.cl77Hooks = "0";
  assert.equal(code(await service.handle(add)), "bad_request");
  // Choice's own launch fee hook: one of its pools.
  net.state.cl77Hooks = "0x4baC811606b5b91A9cE6187330d255B8134169B4";
  ok(await service.handle(add));
});

test("adding to a position: each token's two approvals for what the add may pull exactly, then the add", async () => {
  const WINJ = "0x0000000088827d2d103ee2d9a6b781773ae03ffb";
  const PM = "0x97bd3c29ad3826bca9f548847f3734b10751841f";
  const permit2 = PERMIT2.toLowerCase();
  const net = chain({ balances: { inj: 5n * INJ }, evm: { [WINJ]: 10n ** 18n, [USDC_ERC20]: 5_000_000n } });
  net.state.erc20Extra[WINJ] = { symbol: "WINJ", name: "Wrapped INJ", decimals: 18 };
  net.state.cl77 = ME_EVM.toLowerCase();
  const { service } = await wallet(net);
  // Position #77 has earned 982529534809293 WINJ and 6055 USDC in fees, which the add collects.
  const [OWED0, OWED1] = [982_529_534_809_293n, 6055n];
  // 0.1 WINJ and 0.6 USDC: more USDC than 0.1 WINJ pairs with at #77's price, so WINJ sets the
  // liquidity and USDC's cap is its cost plus the room, not the 0.6 typed.
  const add = { type: "prepare_cl_add", id: "77", amount0: (10n ** 17n).toString(), amount1: "600000" } as const;
  const step = async () => ok<EvmReview>(await service.handle(add));
  const adding = (r: EvmReview) => r.position?.["adding"] as Record<string, string | number>;
  let r = await step();
  const [cap0, cap1] = [BigInt(adding(r)["max0"]!), BigInt(adding(r)["max1"]!)];
  const [e0, e1] = [BigInt(String(r.position?.["expected0"])), BigInt(String(r.position?.["expected1"]))];
  const roomy = (v: bigint) => (v * 10_000n + 9_899n) / 9_900n;
  // WINJ's cost is 99% of what was typed, so its cap comes back to the 0.1 typed (a hair under,
  // as the liquidity rounds down); USDC's is its own cost plus the room.
  assert.equal(cap0, roomy(e0) < 10n ** 17n ? roomy(e0) : 10n ** 17n);
  assert.ok(cap0 <= 10n ** 17n && cap0 > 99_999_000_000_000_000n, String(cap0));
  assert.equal(cap1, roomy(e1));
  assert.ok(cap1 < 560_000n && cap1 > 500_000n, String(cap1));
  // WINJ: Permit2 allowed its cap less its fees, then Permit2 lets the manager take as much;
  // then USDC's two.
  const [pull0, pull1] = [cap0 - OWED0, cap1 - OWED1];
  assert.deepEqual([r.display.to.toLowerCase(), r.display.call["type"], r.display.call["spender"]?.toLowerCase(), r.display.call["amount"]], [WINJ, "approve", permit2, pull0.toString()]);
  assert.deepEqual([adding(r)["step"], adding(r)["left"]], ["approve", 3]);
  net.state.erc20Allowance[`${WINJ} ${permit2}`] = pull0;
  r = await step();
  assert.deepEqual([r.display.call["type"], r.display.call["spender"]?.toLowerCase(), r.display.call["amount"]], ["permit2_approve", PM, pull0.toString()]);
  assert.deepEqual(r.risk.findings.map((f) => f.rule), ["permit2_limited"]);
  net.state.permit2[`${WINJ} ${PM}`] = { amount: pull0, expiration: 4_000_000_000 };
  r = await step();
  assert.deepEqual([r.display.to.toLowerCase(), r.display.call["amount"]], [USDC_ERC20, pull1.toString()]);
  net.state.erc20Allowance[`${USDC_ERC20} ${permit2}`] = pull1;
  r = await step();
  assert.deepEqual([r.display.call["type"], r.display.call["amount"]], ["permit2_approve", pull1.toString()]);
  // One that ends before the add's deadline is asked again.
  net.state.permit2[`${USDC_ERC20} ${PM}`] = { amount: pull1, expiration: Math.floor(Date.now() / 1000) + 600 };
  r = await step();
  assert.deepEqual([r.display.call["type"], adding(r)["left"]], ["permit2_approve", 0]);
  net.state.permit2[`${USDC_ERC20} ${PM}`] = { amount: pull1, expiration: 4_000_000_000 };
  // The add: liquidity that 99% of each buys, each capped at its cost plus the room.
  r = await step();
  const c = r.display.call;
  assert.deepEqual([c["type"], c["token_id"], c["amount0_max"], c["amount1_max"]], ["cl_increase", "77", cap0.toString(), cap1.toString()]);
  assert.ok(BigInt(c["liquidity"]!) > 200_000_000_000n && BigInt(c["liquidity"]!) < 240_000_000_000n, c["liquidity"]);
  assert.ok(e0 <= 99_000_000_000_000_000n && e1 <= 594_000n, `${e0} ${e1}`);
  assert.deepEqual(r.risk.findings.map((f) => f.rule), ["position_increase"]);
  assert.equal(r.risk.level, "info");
  ok(await service.handle({ type: "confirm_send", digest: r.digest }));
  // Fees owed that cover the cost: nothing to approve, the add straight away.
  const small = ok<EvmReview>(await service.handle({ ...add, amount0: (10n ** 14n).toString() }));
  assert.deepEqual([small.display.call["type"], adding(small)["left"]], ["cl_increase", 0]);
  assert.ok(BigInt(adding(small)["max0"]!) < OWED0 && BigInt(adding(small)["max1"]!) < OWED1);
  // More than the account holds, or nothing at all.
  assert.equal(code(await service.handle({ ...add, amount0: (2n * 10n ** 18n).toString(), amount1: "20000000" })), "insufficient");
  assert.equal(code(await service.handle({ ...add, amount0: "0", amount1: "0" })), "bad_request");
  assert.equal(code(await service.handle({ ...add, amount0: "1e18" })), "bad_request");
  assert.deepEqual(net.state.unhandled, []);
});
