// The rescue address through the service worker's logic: set, gas from it, and a rescue
// that moves what one transaction can, each built and graded by the real WASM vault.

import assert from "node:assert/strict";
import { test } from "node:test";

import { chain, CW, code, INJ, ME, ok, THEM, USDT, VAL_A, wallet } from "./fake";

type Status = { accounts: { addresses: Record<string, string>; name: string }[]; active: number };
type Summary = { address: string | null; name?: string; canGrant?: boolean; gas?: { limit: { amount: string }[]; current: boolean } | null; stakesMove?: boolean };
type Review = {
  display: { signer: string; fee: { granter: string | null }; messages: { type: string; [k: string]: unknown }[] };
  risk: { level: string; confirm?: string; findings: { rule: string; message: string }[] };
  rescue?: { to: string; rest: number; unrevocable?: number; skipped?: string[]; others?: string[]; second?: boolean };
  digest: string;
};

const COSMOS = "cosmos:injective-1";

test("a rescue address: another account, gas from it, and a rescue to it", async () => {
  const net = chain({ balances: { inj: 3n * INJ, [USDT]: 2_500_000n } });
  net.state.delegations[VAL_A] = 2n * INJ;
  net.state.rewards[VAL_A] = "50000000000000000000000000000000000";
  const { service } = await wallet(net);
  const two = ok<Status>(await service.handle({ type: "add_account" }));
  const rescue = two.accounts[1]!.addresses[COSMOS]!;
  net.state.funded.add(rescue);
  ok(await service.handle({ type: "switch_account", index: 0 }));

  assert.deepEqual(ok<Summary>(await service.handle({ type: "rescue" })), { address: null });
  assert.equal(code(await service.handle({ type: "set_rescue", address: ME })), "same_account");
  ok(await service.handle({ type: "set_rescue", address: rescue }));
  const s = ok<Summary>(await service.handle({ type: "rescue" }));
  assert.deepEqual([s.address, s.name, s.canGrant, s.gas, s.stakesMove], [rescue, "Account 2", true, null, false]);

  // Gas: signed by the rescue account, for this one; named, amber, nothing to type.
  const g = ok<Review>(await service.handle({ type: "prepare_rescue_grant" }));
  assert.equal(g.display.signer, rescue);
  assert.deepEqual(g.display.messages.map((m) => m.type), ["fee_grant"]);
  assert.deepEqual([g.risk.findings[0]?.rule, g.risk.confirm], ["fee_grant_own", undefined]);

  // The rescue, with INJ for its own fee: rewards there, unstaked (the address isn't on
  // Injective's transfer list), everything in the bank sent; named as the rescue address.
  const r = ok<Review>(await service.handle({ type: "prepare_rescue" }));
  assert.deepEqual(r.rescue, { to: rescue, rest: 0 });
  assert.deepEqual(r.display.messages.map((m) => m.type), ["set_withdraw_address", "withdraw_rewards", "undelegate", "bank_send"]);
  assert.equal(r.display.fee.granter, null);
  const rules = r.risk.findings.map((f) => f.rule);
  assert.ok(rules.includes("withdraw_address_own") && rules.includes("address_book"), rules.join());
  assert.ok(!r.risk.confirm, "nothing to type for a rescue to your own account");
  const sent = r.display.messages[3]!["amount"] as { denom: string; amount: string }[];
  assert.deepEqual(sent.map((c) => c.denom).sort(), ["inj", USDT].sort());

  // Grants: one of a type the wallet doesn't read but that names its message type is revoked
  // by that name (it was skipped); one that names none is said to stay.
  net.state.grants = [
    { grantee: THEM, authorization: { "@type": "/injective.exchange.v2.GenericExchangeAuthorization", msg: "/injective.exchange.v2.MsgCreateSpotLimitOrder", spend_limit: [] }, expiration: null },
    { grantee: THEM, authorization: { "@type": "/example.v1.MadeUpAuthorization" }, expiration: null },
  ];
  const withGrants = ok<Review>(await service.handle({ type: "prepare_rescue" }));
  assert.deepEqual(withGrants.rescue, { to: rescue, rest: 0, unrevocable: 1 });
  const revoked = withGrants.display.messages.filter((m) => m.type === "authz_revoke");
  assert.deepEqual(
    revoked.map((m) => [m["grantee"], m["msg_type_url"]]),
    [[THEM, "/injective.exchange.v2.MsgCreateSpotLimitOrder"]],
  );
  net.state.grants = [];

  // No INJ left: without gas from the rescue address it can't pay; with it, it can.
  net.state.balances = { [USDT]: 2_500_000n };
  assert.equal(code(await service.handle({ type: "prepare_rescue" })), "no_gas");
  net.state.issuedBy[rescue] = [
    {
      grantee: ME,
      allowance: {
        "@type": "/cosmos.feegrant.v1beta1.AllowedMsgAllowance",
        allowance: { "@type": "/cosmos.feegrant.v1beta1.BasicAllowance", spend_limit: [{ denom: "inj", amount: "100000000000000000" }], expiration: null },
        allowed_messages: ["/cosmos.bank.v1beta1.MsgSend"],
      },
    },
  ];
  const gasNow = ok<Summary>(await service.handle({ type: "rescue" }));
  assert.equal(gasNow.gas?.current, false, "gas that doesn't cover unstaking is offered for renewal");
  const renew = ok<Review>(await service.handle({ type: "prepare_rescue_grant" }));
  assert.deepEqual(renew.display.messages.map((m) => m.type), ["fee_revoke", "fee_grant"]);
  const onGas = ok<Review>(await service.handle({ type: "prepare_rescue" }));
  assert.equal(onGas.display.fee.granter, rescue);
  assert.deepEqual(onGas.display.messages.map((m) => m.type), ["set_withdraw_address", "withdraw_rewards", "undelegate", "bank_send"]);
});

// Run-8: one coin or CW20 the chain won't move, sent here by anyone, stopped the whole rescue.
// It is left out and named; the rest goes. Run-10: a coin refused only at delivery (no
// simulation finds it) still stopped it, so the rescue moves only the wallet's own tokens, and
// every other coin and CW20 goes in a second transaction; there, too, what the chain refuses in
// simulation is left out and named, within a fixed budget.
test("a rescue leaves out what the chain refuses to move, and names it", async () => {
  const BLOCKED = "factory/inj1junkjunkjunkjunk/blocked";
  const DUST = "factory/inj1junkjunkjunkjunk/dust";
  const net = chain({ balances: { inj: 3n * INJ, [USDT]: 2_500_000n, [BLOCKED]: 1n, [DUST]: 5n }, cw20: { [CW]: 3n * INJ } });
  net.state.delegations[VAL_A] = 2n * INJ;
  const { service } = await wallet(net);
  const two = ok<Status>(await service.handle({ type: "add_account" }));
  const rescue = two.accounts[1]!.addresses[COSMOS]!;
  net.state.funded.add(rescue);
  ok(await service.handle({ type: "switch_account", index: 0 }));
  ok(await service.handle({ type: "set_rescue", address: rescue }));
  net.state.simulateRefuses = [BLOCKED, CW];

  // The rescue: the wallet's own tokens only; the others are named for the second one.
  const r = ok<Review>(await service.handle({ type: "prepare_rescue" }));
  assert.deepEqual(r.display.messages.map((m) => m.type), ["set_withdraw_address", "undelegate", "bank_send"]);
  const sent = r.display.messages.at(-1)!["amount"] as { denom: string }[];
  assert.deepEqual(sent.map((c) => c.denom).sort(), ["inj", USDT].sort());
  assert.equal(r.rescue?.skipped, undefined);
  assert.equal(r.rescue?.others?.length, 3);
  // The other tokens: what the chain refuses in simulation is left out and named.
  const o = ok<Review>(await service.handle({ type: "prepare_rescue", others: true }));
  assert.equal(o.rescue?.second, true);
  assert.deepEqual(o.display.messages.map((m) => m.type), ["bank_send"]);
  assert.deepEqual((o.display.messages.at(-1)!["amount"] as { denom: string }[]).map((c) => c.denom), [DUST]);
  assert.deepEqual(o.rescue?.skipped?.sort(), ["factory/inj1…locked", "inj1300x…7xm8"].sort());

  // Sixty refused coins: the rescue never tries them; the second gives up within the budget.
  const junk = Array.from({ length: 60 }, (_, i) => `factory/inj1junkjunkjunkjunk/j${String(i).padStart(2, "0")}`);
  net.state.balances = { inj: 3n * INJ, [USDT]: 2_500_000n, ...Object.fromEntries(junk.map((d) => [d, 1n])) };
  net.state.cw20 = {};
  net.state.simulateRefuses = junk;
  let before = net.state.simulations;
  const flood = ok<Review>(await service.handle({ type: "prepare_rescue" }));
  const moved = flood.display.messages.at(-1)!["amount"] as { denom: string }[];
  assert.deepEqual(moved.map((c) => c.denom).sort(), ["inj", USDT].sort());
  assert.ok(net.state.simulations - before <= 2, `${net.state.simulations - before} simulations`);
  before = net.state.simulations;
  assert.equal(code(await service.handle({ type: "prepare_rescue", others: true })), "chain");
  assert.ok(net.state.simulations - before <= 2 + 40, `${net.state.simulations - before} simulations`);

  // Run-9: each group was tested alone, apart from the transaction it ends up in. Two coins the
  // chain refuses only together blocked the whole send; so did dust that passes alone but goes
  // over the gas cap together.
  const [A, B, C] = ["factory/inj1junkjunkjunkjunk/pa", "factory/inj1junkjunkjunkjunk/pb", "factory/inj1junkjunkjunkjunk/pc"];
  net.state.balances = { inj: 3n * INJ, [USDT]: 2_500_000n, [A]: 1n, [B]: 1n, [C]: 1n };
  net.state.simulateRefuses = [];
  net.state.simulateRefusesTogether = [[A, B]];
  const pair = ok<Review>(await service.handle({ type: "prepare_rescue", others: true }));
  const pairSent = (pair.display.messages.at(-1)!["amount"] as { denom: string }[]).map((c) => c.denom);
  assert.ok(!pairSent.includes("inj") && !pairSent.includes(USDT), pairSent.join());
  assert.ok(!(pairSent.includes(A) && pairSent.includes(B)), pairSent.join());
  assert.ok(pairSent.includes(C), pairSent.join());
  assert.equal(pair.rescue?.skipped?.length, 1);
  // Dust over the gas cap together: what fits goes, the rest is named.
  net.state.simulateRefusesTogether = [];
  const heavy = Array.from({ length: 40 }, (_, i) => `factory/inj1junkjunkjunkjunk/g${String(i).padStart(2, "0")}`);
  net.state.balances = { inj: 3n * INJ, [USDT]: 2_500_000n, ...Object.fromEntries(heavy.map((d) => [d, 1n])) };
  net.state.simulateGas = Object.fromEntries(heavy.map((d) => [d, 100_000]));
  const gas = ok<Review>(await service.handle({ type: "prepare_rescue", others: true }));
  const gasSent = (gas.display.messages.at(-1)!["amount"] as { denom: string }[]).map((c) => c.denom);
  assert.ok(gasSent.length > 0 && gasSent.length < 40, `${gasSent.length} of the dust`);
  assert.equal(gas.rescue?.skipped?.length, 40 - gasSent.length);
  net.state.simulateGas = {};
});

// Run-10: a coin anyone can send that the chain refuses only when the transaction is delivered
// (its permissions hook reads the transaction; a simulation carries none) made every rescue
// fail and pay a fee. The rescue no longer carries it: INJ, stakes and the wallet's own tokens
// arrive; the coin's own transaction is the one that fails.
test("a coin the chain refuses only at delivery can't stop a rescue", async () => {
  const HOOKED = "factory/inj1junkjunkjunkjunk/hooked";
  const net = chain({ balances: { inj: 3n * INJ, [USDT]: 2_500_000n, [HOOKED]: 1n } });
  net.state.delegations[VAL_A] = 2n * INJ;
  net.state.deliveryRefuses = [HOOKED];
  const { service } = await wallet(net);
  const two = ok<Status>(await service.handle({ type: "add_account" }));
  const rescue = two.accounts[1]!.addresses[COSMOS]!;
  net.state.funded.add(rescue);
  ok(await service.handle({ type: "switch_account", index: 0 }));
  ok(await service.handle({ type: "set_rescue", address: rescue }));
  const r = ok<Review>(await service.handle({ type: "prepare_rescue" }));
  assert.deepEqual(r.display.messages.map((m) => m.type), ["set_withdraw_address", "undelegate", "bank_send"]);
  assert.deepEqual((r.display.messages.at(-1)!["amount"] as { denom: string }[]).map((c) => c.denom).sort(), ["inj", USDT].sort());
  assert.deepEqual(r.rescue?.others, ["factory/inj1…hooked"]);
  const done = ok<{ hash: string }>(await service.handle({ type: "confirm_send", digest: r.digest }));
  assert.deepEqual(ok(await service.handle({ type: "tx_status", hash: done.hash })), { state: "success" });
  // The coin's own transaction simulates, and fails at delivery: only it.
  const o = ok<Review>(await service.handle({ type: "prepare_rescue", others: true }));
  assert.deepEqual((o.display.messages.at(-1)!["amount"] as { denom: string }[]).map((c) => c.denom), [HOOKED]);
  const lost = ok<{ hash: string }>(await service.handle({ type: "confirm_send", digest: o.digest }));
  assert.equal((ok(await service.handle({ type: "tx_status", hash: lost.hash })) as { state: string }).state, "failed");
});
