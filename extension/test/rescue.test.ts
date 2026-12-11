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
  rescue?: { to: string; rest: number; unrevocable?: number; skipped?: string[] };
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
// It is left out and named; the rest goes. Dust sent ahead of it can't push the wallet's own
// tokens out: they are checked first, and the search has a fixed budget.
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

  const r = ok<Review>(await service.handle({ type: "prepare_rescue" }));
  assert.deepEqual(r.display.messages.map((m) => m.type), ["set_withdraw_address", "undelegate", "bank_send"]);
  const sent = r.display.messages.at(-1)!["amount"] as { denom: string }[];
  assert.deepEqual(sent.map((c) => c.denom).sort(), ["inj", USDT, DUST].sort());
  assert.deepEqual(r.rescue?.skipped?.sort(), ["factory/inj1…locked", "inj1300x…7xm8"].sort());

  // Sixty refused coins: the wallet's own still go, within the budget.
  const junk = Array.from({ length: 60 }, (_, i) => `factory/inj1junkjunkjunkjunk/j${String(i).padStart(2, "0")}`);
  net.state.balances = { inj: 3n * INJ, [USDT]: 2_500_000n, ...Object.fromEntries(junk.map((d) => [d, 1n])) };
  net.state.cw20 = {};
  net.state.simulateRefuses = junk;
  const before = net.state.simulations;
  const flood = ok<Review>(await service.handle({ type: "prepare_rescue" }));
  const moved = flood.display.messages.at(-1)!["amount"] as { denom: string }[];
  assert.deepEqual(moved.map((c) => c.denom).sort(), ["inj", USDT].sort());
  assert.equal(flood.rescue?.skipped?.length, 60);
  assert.ok(net.state.simulations - before <= 2 + 40, `${net.state.simulations - before} simulations`);

  // Run-9: each group was tested alone, apart from the transaction it ends up in. Two coins the
  // chain refuses only together, and one refused only beside the rescue's own undelegate,
  // blocked the whole rescue; so did dust that passes alone but goes over the gas cap together.
  const [A, B, C] = ["factory/inj1junkjunkjunkjunk/pa", "factory/inj1junkjunkjunkjunk/pb", "factory/inj1junkjunkjunkjunk/pc"];
  net.state.balances = { inj: 3n * INJ, [USDT]: 2_500_000n, [A]: 1n, [B]: 1n, [C]: 1n };
  net.state.simulateRefuses = [];
  net.state.simulateRefusesTogether = [[A, B], [C, "MsgUndelegate"]];
  const pair = ok<Review>(await service.handle({ type: "prepare_rescue" }));
  const pairSent = (pair.display.messages.at(-1)!["amount"] as { denom: string }[]).map((c) => c.denom);
  assert.ok(pairSent.includes("inj") && pairSent.includes(USDT), pairSent.join());
  assert.ok(!(pairSent.includes(A) && pairSent.includes(B)), pairSent.join());
  assert.ok(!pairSent.includes(C), pairSent.join());
  assert.ok(pair.display.messages.some((m) => m.type === "undelegate"));
  assert.equal(pair.rescue?.skipped?.length, 2);
  // Dust over the gas cap together: what fits goes, the rest is named.
  net.state.simulateRefusesTogether = [];
  const heavy = Array.from({ length: 40 }, (_, i) => `factory/inj1junkjunkjunkjunk/g${String(i).padStart(2, "0")}`);
  net.state.balances = { inj: 3n * INJ, [USDT]: 2_500_000n, ...Object.fromEntries(heavy.map((d) => [d, 1n])) };
  net.state.simulateGas = Object.fromEntries(heavy.map((d) => [d, 100_000]));
  const gas = ok<Review>(await service.handle({ type: "prepare_rescue" }));
  const gasSent = (gas.display.messages.at(-1)!["amount"] as { denom: string }[]).map((c) => c.denom);
  assert.ok(gasSent.includes("inj") && gasSent.includes(USDT), gasSent.join());
  assert.ok(gasSent.length - 2 > 0 && gasSent.length - 2 < 40, `${gasSent.length - 2} of the dust`);
  assert.equal(gas.rescue?.skipped?.length, 40 - (gasSent.length - 2));
  net.state.simulateGas = {};
});
