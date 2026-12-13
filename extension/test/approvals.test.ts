// Approvals and grants through the service: what the account lets others do, and taking it
// back. Against the real WASM vault and a fake chain.

import assert from "node:assert/strict";
import { test } from "node:test";

import { readdirSync, readFileSync } from "node:fs";

import { chainList, talisCw721 } from "@choice-wallet/chain";

import { NOT_READ, STANDING_RULES } from "../src/host/approvals";
import { createSeaport, orderHash, ordersOf, unkept as seaportUnkept } from "../src/host/seaport";
import { chain, CW, code, LUMA, ME_EVM, ok, THEM, wallet } from "./fake";

type Summary = {
  grants: { grantee: string; msgTypeUrl: string | null }[];
  feeGrants: { grantee: string; spendLimit: unknown[] }[];
  rewardsTo: string | null;
  cw20: { token: string; spender: string; amount: string }[];
  erc20: { token: string; spender: string; amount: string }[];
  tokens: Record<string, { symbol: string }>;
  evmIndexDown?: true;
  unchecked: string[];
};
type Review = { digest: string; display: { messages?: Record<string, unknown>[]; data?: string; to?: string }; risk: { level: string; findings: { rule: string }[] } };

const SPENDER = "0x4444444444444444444444444444444444444444";
const SPENT = "0x5555555555555555555555555555555555555555";

function granted() {
  const net = chain({ cw20: { [CW]: 3n * 10n ** 18n } });
  net.state.grants = [
    { grantee: THEM, authorization: { "@type": "/cosmos.authz.v1beta1.GenericAuthorization", msg: "/cosmos.bank.v1beta1.MsgSend" }, expiration: null },
    { grantee: THEM, authorization: { "@type": "/example.v1.MadeUpAuthorization" }, expiration: null },
  ];
  net.state.feeGrants = [{ grantee: THEM, allowance: { "@type": "/cosmos.feegrant.v1beta1.BasicAllowance", spend_limit: [], expiration: null } }];
  net.state.rewardsTo = THEM;
  net.state.cw20Allowances = { [CW]: [{ spender: THEM, allowance: "500" }] };
  // Two approvals ever made on LUMA; one has since been spent down to nothing.
  net.state.approvalLogs = [
    { token: LUMA, spender: SPENDER },
    { token: LUMA, spender: SPENT },
  ];
  net.state.erc20Allowance = { [`${LUMA} ${SPENDER}`]: 2n ** 256n - 1n };
  return net;
}

/** Red rules that grade one transaction's own effect, not a permission that stays after it. */
const ONE_OFF_RED = new Set([
  "bridge_fee_all", "bridge_gas_drop_wrong", "bridge_receive_elsewhere", "bridge_recipient_unusable", "bridge_token", "bridge_unknown_chain", "bridge_unreadable",
  "chain_system_contract", "contract_admin", "contract_owner", "denom_admin", "token_minter", "transfer_stake",
  "exchange_deposit_other", "exchange_subaccount_other", "order_unweighed", "precompile_value", "subaccount_transfer_other",
  "memo_missing", "memo_unsupported", "position_absent", "position_give", "position_not_owned", "position_owner_unchecked", "position_recipient", "sign_in_wrong_account", "sign_in_wrong_site",
  "simulated_loss", "simulation_partial", "simulation_unread", "solana_close_elsewhere",
  "swap_adapter", "swap_fee_elsewhere", "swap_no_minimum", "swap_recipient", "swap_unreadable", "swap_value", "swap_value_lost",
]);

// Run-6 (run-5's ask): a red rule for a standing authority was graded and signed while the
// Approvals screen neither read it nor named it. Every red rule in the policy is placed: a
// one-off, or a standing authority mapped to the section that reads it or a not-checked line.
test("every red rule for a standing authority is read by Approvals or named as not checked", () => {
  const dir = new URL("../../crates/policy/src/", import.meta.url);
  const red = new Set<string>();
  for (const f of readdirSync(dir).filter((n) => n.endsWith(".rs"))) {
    for (const m of readFileSync(new URL(f, dir), "utf8").matchAll(/finding\(\s*"([a-z0-9_]+)",\s*Level::Red/g)) red.add(m[1]!);
  }
  assert.ok(red.size > 40, String(red.size));
  const unplaced = [...red].filter((r) => !(r in STANDING_RULES) && !ONE_OFF_RED.has(r));
  assert.deepEqual(unplaced, [], "classify each new red rule: STANDING_RULES (approvals.ts) or ONE_OFF_RED");
  for (const [rule, where] of Object.entries(STANDING_RULES)) {
    assert.ok(where.startsWith("section: ") || NOT_READ.includes(where), `${rule}: ${where}`);
  }
});

test("approvals: grants, fee grants, rewards address, CW20 and ERC20 allowances", async () => {
  const net = granted();
  const { service } = await wallet(net);
  ok(await service.handle({ type: "add_token", address: CW }));
  const s = ok<Summary>(await service.handle({ type: "approvals" }));
  // What the wallet can't read yet is named, so the screen never says nothing stands (run-3).
  // Run-4: classes the wallet signs for but has no reader for are always named. Run-5: Aave
  // borrow allowances and forward requests too, which the vault signs (red) and nothing reads.
  // Run-6: EIP-3009 authorizations, other exchanges' orders, Safe transactions, Solana
  // handovers and unreadable requests too; and the EVM chains it can't check, by name.
  const dark = s.unchecked.at(-1)!;
  assert.deepEqual(s.unchecked.slice(0, -1), [
    "Solana token delegates, close, stake and nonce authorities",
    "Solana token accounts and accounts handed to another owner or program",
    "CW20 allowances on CW20s the wallet doesn't list or you no longer hold",
    // Run-8: CW721 permissions are read only in collections the wallet lists.
    "CW721 operators and approvals in collections the wallet doesn't list",
    "ERC-777 operators",
    // Run-8: graded red when signed; nothing reads what stands.
    "ERC-6909 operators and allowances",
    "Seaport listings signed outside this wallet or validated on chain",
    // Run-7: one signed here for another Seaport isn't kept, so it is named.
    "Seaport listings signed for Seaport contracts other than 1.6",
    "token permits and transfer authorizations (EIP-3009) signed but not used",
    "orders signed for other exchanges not yet filled",
    "Safe transactions signed but not executed",
    // Run-10 NV3: a Safe answers EIP-1271 for a message its owners signed, and nothing logs it.
    "Safe messages signed",
    // Run-7: a signed delegation leaves no log until it is used.
    "Aave credit delegations signed but not used",
    // Run-8: an operator permit leaves no log until it is used.
    "NFT operator permits (PermitForAll) signed but not used",
    "Permit2 permits signed outside this wallet",
    "Permit2 allowances and permits at other Permit2 deployments",
    "meta-transactions and forward requests signed but not sent",
    "permissions given in requests the wallet couldn't read",
    "other EVM chains (pick one above)",
  ]);
  assert.match(dark, /^permissions on .*\bBase\b.*\(add a history index in Settings to check them\)$/);
  assert.match(dark, /\bArbitrum\b/);
  // Every EVM chain the vault signs for is a tab or named.
  const tabs = (s as Summary & { chains: { key: string; name: string }[] }).chains;
  for (const c of chainList("mainnet").filter((x) => x.kind === "evm")) assert.ok(tabs.some((t) => t.key === c.key) || dark.includes(c.name), c.name);
  assert.deepEqual(
    s.grants.map((g) => [g.grantee, g.msgTypeUrl]),
    [
      [THEM, "/cosmos.bank.v1beta1.MsgSend"],
      [THEM, null],
    ],
  );
  assert.deepEqual(
    s.feeGrants.map((g) => [g.grantee, g.spendLimit]),
    [[THEM, []]],
  );
  assert.equal(s.rewardsTo, THEM);
  assert.deepEqual(s.cw20, [{ token: `cw20:${CW}`, spender: THEM, amount: "500", expires: '{"never":{}}' }]);
  // Only what is left: the spent approval is gone.
  assert.deepEqual(s.erc20, [{ token: `evm:${LUMA}`, spender: SPENDER, amount: (2n ** 256n - 1n).toString() }]);
  assert.equal(s.tokens[`evm:${LUMA}`]?.symbol, "LUMA");
  assert.equal(s.tokens[`cw20:${CW}`]?.symbol, "SHROOM");
  // What it holds of them, for the screen's red and amber: 500 of 3 SHROOM is capped below
  // the balance; LUMA isn't in the balance list, so its allowance has none to weigh against.
  const balances = (s as Summary & { balances?: Record<string, string> }).balances ?? {};
  assert.equal(balances[`cw20:${CW}`], (3n * 10n ** 18n).toString());
  assert.equal(balances[`evm:${LUMA}`], undefined);
  assert.ok("inj" in balances);
  assert.ok(net.state.blockscoutCalls.some((q) => q.includes("action=getLogs") && q.includes(ME_EVM.slice(2).toLowerCase())));
  assert.deepEqual(net.state.unhandled, []);

  // Blockscout down: the rest still shows, with a note.
  net.state.blockscout = "down";
  const partial = ok<Summary>(await service.handle({ type: "approvals" }));
  assert.equal(partial.evmIndexDown, true);
  assert.deepEqual(partial.erc20, []);
  assert.equal(partial.grants.length, 2);
});

test("revoke: the Cosmos side in one transaction, graded Info, signed as reviewed", async () => {
  const net = granted();
  const { service } = await wallet(net);
  const review = ok<Review>(
    await service.handle({
      type: "prepare_revoke",
      items: [
        { type: "authz", grantee: THEM, msg_type_url: "/cosmos.bank.v1beta1.MsgSend" },
        { type: "fee", grantee: THEM },
        { type: "rewards" },
        { type: "cw20", contract: CW, spender: THEM },
      ],
    }),
  );
  assert.deepEqual(
    review.display.messages!.map((m) => m["type"]),
    ["authz_revoke", "fee_revoke", "set_withdraw_address", "execute_contract"],
  );
  assert.equal(review.risk.level, "info");
  assert.deepEqual(
    review.risk.findings.map((f) => f.rule),
    ["authz_revoke", "fee_revoke", "allowance_decrease"],
  );
  ok(await service.handle({ type: "confirm_send", digest: review.digest }));
  const tx = Buffer.from(net.state.broadcasts[0]!, "base64");
  for (const t of ["/cosmos.authz.v1beta1.MsgRevoke", "/cosmos.feegrant.v1beta1.MsgRevokeAllowance", "/cosmos.distribution.v1beta1.MsgSetWithdrawAddress", "decrease_allowance"]) {
    assert.ok(tx.includes(Buffer.from(t)), t);
  }
  // Hardening: down by the most there can be, so an LCD that under-reports the allowance
  // can't leave some of it in place.
  assert.ok(tx.includes(Buffer.from('"amount":"340282366920938463463374607431768211455"')), "decreased by the maximum");

  for (const bad of [[], [{ type: "authz", grantee: THEM, msg_type_url: "MsgSend" }], [{ type: "cw20", contract: CW, spender: "" }], [{ type: "grant_all" }]]) {
    assert.equal(code(await service.handle({ type: "prepare_revoke", items: bad as never })), "bad_request", JSON.stringify(bad));
  }
});

// A grant of a type the wallet doesn't read had no revoke, though it is red. One that names
// its message type (Injective's GenericExchangeAuthorization does) is revoked by that name,
// and the vault builds, reads and signs that MsgRevoke like any other.
test("a grant the wallet doesn't read is revoked by the message type it names", async () => {
  const net = chain({});
  const ORDER = "/injective.exchange.v2.MsgCreateSpotLimitOrder";
  net.state.grants = [{ grantee: THEM, authorization: { "@type": "/injective.exchange.v2.GenericExchangeAuthorization", msg: ORDER, spend_limit: [] }, expiration: null }];
  const { service } = await wallet(net);
  const s = ok<Summary>(await service.handle({ type: "approvals" }));
  assert.deepEqual(
    s.grants.map((g) => [g.grantee, g.msgTypeUrl, (g as { unread?: true }).unread]),
    [[THEM, ORDER, true]],
  );
  const review = ok<Review>(await service.handle({ type: "prepare_revoke", items: [{ type: "authz", grantee: THEM, msg_type_url: ORDER }] }));
  assert.deepEqual(
    review.display.messages!.map((m) => [m["type"], m["msg_type_url"]]),
    [["authz_revoke", ORDER]],
  );
  assert.equal(review.risk.level, "info");
  ok(await service.handle({ type: "confirm_send", digest: review.digest }));
  assert.ok(Buffer.from(net.state.broadcasts[0]!, "base64").includes(Buffer.from(ORDER)));
});

test("revoke an ERC20 allowance: approve(spender, 0) on the token", async () => {
  const net = granted();
  const { service } = await wallet(net);
  const review = ok<Review>(await service.handle({ type: "prepare_revoke_erc20", token: `evm:${LUMA}`, spender: SPENDER }));
  assert.equal(review.display.to?.toLowerCase(), LUMA);
  assert.equal(review.display.data, `0x095ea7b3${SPENDER.slice(2).padStart(64, "0")}${"0".repeat(64)}`);
  assert.ok(review.risk.findings.some((f) => f.rule === "allowance_revoke"));
  ok(await service.handle({ type: "confirm_send", digest: review.digest }));
  assert.equal(net.state.evmSent.length, 1);
  assert.equal(code(await service.handle({ type: "prepare_revoke_erc20", token: LUMA, spender: SPENDER })), "bad_request");
});

test("a watched account sees its approvals but can't revoke", async () => {
  const { service } = await wallet(granted());
  ok(await service.handle({ type: "add_watch", address: "inj1nk9x9ajk4rgkzhqjjn7hr6w0k0jg2kj0knl55v" }));
  ok(await service.handle({ type: "approvals" }));
  assert.equal(code(await service.handle({ type: "prepare_revoke", items: [{ type: "rewards" }] })), "watch_only");
  assert.equal(code(await service.handle({ type: "prepare_revoke_erc20", token: `evm:${LUMA}`, spender: SPENDER })), "watch_only");
});

// Run-3 follow-up: NFT operators, single-NFT approvals and Permit2 allowances are read and
// can be taken back, each graded as a revoke.
test("approvals: NFT operators, NFT approvals and Permit2 allowances, read and revoked", async () => {
  const net = chain();
  const NFT = "0x7777777777777777777777777777777777777777";
  const OP = "0x8888888888888888888888888888888888888888";
  const GONE = "0x9999999999999999999999999999999999999999";
  net.state.operatorLogs = [
    { collection: NFT, operator: OP },
    { collection: NFT, operator: GONE },
  ];
  net.state.nftOperatorOn = { [`${NFT} ${OP}`]: true };
  net.state.nftApprovalLogs = [
    { collection: NFT, tokenId: "7", approved: OP },
    { collection: NFT, tokenId: "8", approved: OP },
  ];
  net.state.nftApproved = { [`${NFT} 7`]: OP };
  net.state.permit2Logs = [{ token: LUMA, spender: SPENDER }];
  net.state.permit2 = { [`${LUMA.toLowerCase()} ${SPENDER}`]: { amount: 2n ** 160n - 1n, expiration: 4_000_000_000 } };
  const { service, local } = await wallet(net);
  type Full = Summary & { nftOperators: { collection: string; operator: string }[]; nftApprovals: { collection: string; tokenId: string; approved: string }[]; permit2: { token: string; spender: string; amount: string }[]; chains: { key: string }[] };
  const s = ok<Full>(await service.handle({ type: "approvals" }));
  assert.deepEqual(s.nftOperators, [{ collection: NFT, operator: OP }], "a revoked operator isn't listed");
  assert.deepEqual(s.nftApprovals, [{ collection: NFT, tokenId: "7", approved: OP }], "an approval since cleared isn't listed");
  assert.deepEqual(s.permit2.map((p) => [p.token, p.spender]), [[`evm:${LUMA.toLowerCase()}`, SPENDER]]);
  assert.ok(!s.unchecked.includes("NFT approvals") && !s.unchecked.includes("Permit2 allowances"));
  assert.ok(s.chains.some((c) => c.key === "ethereum"), "other chains with a history index can be picked");

  type Rev = { risk: { level: string; findings: { rule: string }[] }; display: { to: string } };
  const all = ok<Rev>(await service.handle({ type: "prepare_revoke_evm", kind: "nft_all", contract: NFT, spender: OP }));
  assert.deepEqual([all.risk.level, all.risk.findings.map((f) => f.rule)], ["info", ["nft_approval_revoke"]]);
  const one = ok<Rev>(await service.handle({ type: "prepare_revoke_evm", kind: "nft_token", contract: NFT, token_id: "7" }));
  assert.deepEqual([one.risk.level, one.risk.findings.map((f) => f.rule)], ["info", ["approval_clear"]]);
  // Run-4: two steps. First the permits signed for it are cancelled (its nonce moved past
  // them); once that lands, the allowance is taken back.
  const P2 = "0x000000000022D473030F116dDEE9F6B43aC78BA3";
  const pair = `${LUMA.toLowerCase()} ${SPENDER}`;
  net.state.permit2[pair]!.nonce = 3;
  type Cancel = Rev & { display: { call: Record<string, unknown> }; risk: { findings: { rule: string; params: { nonce?: string } }[] } };
  const cancel = async () => ok<Cancel>(await service.handle({ type: "prepare_revoke_evm", kind: "permit2", contract: P2, token: LUMA, spender: SPENDER }));
  const summary = async () => ok<Full & { permit2: { permitsCancelled?: boolean }[] }>(await service.handle({ type: "approvals" })).permit2[0]?.permitsCancelled;
  const first = await cancel();
  assert.deepEqual([first.risk.level, first.risk.findings.map((f) => f.rule)], ["info", ["permit2_cancel"]]);
  assert.equal(first.display.call["selector"], "0x65d9723c");
  // Run-5: the nonce it moves to is one nobody can know in advance (a permit signed for
  // exactly it would become usable): drawn anew each time, in Permit2's range.
  const targets = new Set<number>();
  for (let i = 0; i < 4; i++) targets.add(Number((await cancel()).risk.findings[0]!.params.nonce));
  assert.ok(targets.size > 1, [...targets].join());
  for (const t of targets) assert.ok(t > 3 + 32_767 && t <= 3 + 65_535, String(t));
  // Not landed yet: the same first step again, and the screen doesn't say it's done.
  const last = await cancel();
  assert.deepEqual(last.risk.findings.map((f) => f.rule), ["permit2_cancel"]);
  const target = Number(last.risk.findings[0]!.params.nonce);
  assert.equal(await summary(), undefined);
  net.state.permit2[pair]!.nonce = target;
  assert.equal(await summary(), true);
  // Run-6: a permit signed here since, at the nonce the cancel set, would set the allowance
  // again: not said to be cancelled, and the revoke cancels again, past it.
  await local.set({ permit2_signed: { [`eip155:1776 ${ME_EVM.toLowerCase()}`]: [{ token: LUMA.toLowerCase(), spender: SPENDER.toLowerCase(), kind: "allowance", nonce: String(target), deadline: 2_000_000_000, amount: "1" }] } });
  assert.equal(await summary(), undefined);
  const recancel = await cancel();
  assert.deepEqual(recancel.risk.findings.map((f) => f.rule), ["permit2_cancel"]);
  assert.ok(Number(recancel.risk.findings[0]!.params.nonce) > target);
  await local.set({ permit2_signed: {} });
  // Run-5: a permit used since the cancel moved the nonce on: not cancelled any more, and the
  // revoke cancels again rather than skipping to the allowance.
  net.state.permit2[pair]!.nonce = target + 1;
  assert.equal(await summary(), undefined);
  assert.deepEqual((await cancel()).risk.findings.map((f) => f.rule), ["permit2_cancel"]);
  const again = Number((await cancel()).risk.findings[0]!.params.nonce);
  net.state.permit2[pair]!.nonce = again;
  const p2 = await cancel();
  assert.deepEqual([p2.risk.level, p2.risk.findings.map((f) => f.rule)], ["info", ["allowance_revoke"]]);
  // The mark went with the second step: a later revoke of the pair cancels first again.
  assert.equal(await summary(), undefined);
  assert.deepEqual((await cancel()).risk.findings.map((f) => f.rule), ["permit2_cancel"]);
  // A Permit2 revoke goes only to Permit2.
  assert.equal((await service.handle({ type: "prepare_revoke_evm", kind: "permit2", contract: NFT, token: LUMA, spender: SPENDER })).ok, false);
});

test("approvals name Seaport and Talis's contracts; Talis's only on Injective", async () => {
  const net = chain();
  const NFT = "0x7777777777777777777777777777777777777777";
  const SEAPORT = "0x0000000000000068F116a894984e2DB1123eB395";
  const AUCTION = "0xa4174A3aA35a04Fc6fA53817E74416B61CcC2C5F";
  net.state.operatorLogs = [{ collection: NFT, operator: SEAPORT }];
  net.state.nftOperatorOn = { [`${NFT} ${SEAPORT.toLowerCase()}`]: true };
  const { service } = await wallet(net);
  type Named = { nftOperators: { operator: string }[]; names?: Record<string, string> };
  const s = ok<Named>(await service.handle({ type: "approvals" }));
  assert.deepEqual(s.nftOperators.map((o) => o.operator.toLowerCase()), [SEAPORT.toLowerCase()]);
  assert.equal(s.names?.[SEAPORT.toLowerCase()], "Seaport");
  assert.equal(s.names?.[AUCTION.toLowerCase()], "Talis auction");
  assert.equal(s.names?.["0x000000000022d473030f116ddee9f6b43ac78ba3"], "Permit2");
  const other = ok<Named>(await service.handle({ type: "approvals", chain: "base" }));
  assert.equal(other.names?.[SEAPORT.toLowerCase()], "Seaport", "Seaport is at one address on every chain");
  assert.equal(other.names?.[AUCTION.toLowerCase()], undefined, "Talis's addresses are Injective's");
  // Taking Seaport's access back is named in the review.
  type Rev = { risk: { level: string; findings: { rule: string; message: string }[] } };
  const r = ok<Rev>(await service.handle({ type: "prepare_revoke_evm", kind: "nft_all", contract: NFT, spender: SEAPORT }));
  assert.deepEqual(
    r.risk.findings.map((f) => [f.rule, f.message]),
    [["nft_approval_revoke", "Removes Seaport's access to your NFTs in this collection."]],
  );
  // Run-4: a revoke only pauses listings signed before it; they can all be cancelled.
  const c = ok<Rev & { display: { call: Record<string, unknown> } }>(await service.handle({ type: "prepare_revoke_evm", kind: "seaport_cancel", contract: SEAPORT }));
  assert.deepEqual([c.risk.level, c.risk.findings.map((f) => [f.rule, f.message])], ["info", [["seaport_cancel", "Cancels every Seaport listing you signed."]]]);
  assert.equal(c.display.call["selector"], "0x5b34b966");
  assert.equal((await service.handle({ type: "prepare_revoke_evm", kind: "seaport_cancel", contract: NFT })).ok, false);
});

test("approvals on another EVM chain: only where the user looks, revoked there", async () => {
  const net = chain();
  const { service } = await wallet(net);
  // Base has no history index by default: nothing is asked, and the screen says so.
  const base = ok<{ chain?: string; erc20: unknown[]; unchecked: string[] }>(await service.handle({ type: "approvals", chain: "base" }));
  assert.equal(base.chain, "base");
  assert.deepEqual(base.erc20, []);
  assert.ok(base.unchecked.some((u) => /EVM history is off/.test(u)), base.unchecked.join());
  assert.equal((await service.handle({ type: "approvals", chain: "nowhere" })).ok, false);
  // A revoke there is built and graded on that chain.
  const NFT = "0x7777777777777777777777777777777777777777";
  const r = ok<{ risk: { level: string; findings: { rule: string }[] }; display: { chain: string } }>(
    await service.handle({ type: "prepare_revoke_evm", chain: "base", kind: "nft_all", contract: NFT, spender: "0x8888888888888888888888888888888888888888" }),
  );
  assert.deepEqual([r.display.chain, r.risk.level, r.risk.findings.map((f) => f.rule)], ["eip155:8453", "info", ["nft_approval_revoke"]]);
});

// Run-8 NV8: the NFT list finds held Talis CW721s by asking Talis's collections directly, the
// tx index needn't have seen them; Approvals asked only the index's and those added by hand,
// so an operator or approval there was neither listed nor named.
test("approvals: CW721 permissions in the Talis collections the NFT list finds held", async () => {
  const net = chain();
  const TALIS = talisCw721("mainnet")[0]!;
  net.state.cw721 = { [TALIS]: { tokens: ["5"], operators: [THEM], approvals: { "5": [THEM] } } };
  const { service } = await wallet(net);
  type Cw = { cw721Operators: { collection: string; operator: string }[]; cw721Approvals: { collection: string; tokenId: string; spender: string }[]; unchecked: string[] };
  const s = ok<Cw>(await service.handle({ type: "approvals" }));
  assert.deepEqual(s.cw721Operators, [{ collection: TALIS, operator: THEM }]);
  assert.deepEqual(s.cw721Approvals, [{ collection: TALIS, tokenId: "5", spender: THEM }]);
});

test("approvals: CW721 operators and NFT approvals, read and revoked in one transaction", async () => {
  const net = chain();
  const NFT = "inj10el8uln70el8uln70el8uln70el8uln70el8uln70el8uln70elqdgup33";
  net.state.cw721 = { [NFT]: { tokens: ["7", "8"], operators: [THEM], approvals: { "7": [THEM] } } };
  const { service, local } = await wallet(net);
  await local.set({ custom_nfts: { mainnet: [NFT] } });
  type Cw = { cw721Operators: { collection: string; operator: string }[]; cw721Approvals: { collection: string; tokenId: string; spender: string }[]; unchecked: string[] };
  const s = ok<Cw>(await service.handle({ type: "approvals" }));
  assert.deepEqual(s.cw721Operators, [{ collection: NFT, operator: THEM }]);
  assert.deepEqual(s.cw721Approvals, [{ collection: NFT, tokenId: "7", spender: THEM }]);
  // Only the standing line for collections the wallet doesn't list.
  assert.deepEqual(s.unchecked.filter((u) => /CW721/.test(u)), ["CW721 operators and approvals in collections the wallet doesn't list"]);
  type Rev = { risk: { level: string; findings: { rule: string }[] } };
  const r = ok<Rev>(
    await service.handle({
      type: "prepare_revoke",
      items: [
        { type: "cw721_all", contract: NFT, operator: THEM },
        { type: "cw721_token", contract: NFT, spender: THEM, token_id: "7" },
      ],
    }),
  );
  assert.equal(r.risk.level, "info");
  assert.deepEqual(r.risk.findings.map((f) => f.rule).filter((x) => x === "nft_approval_revoke"), ["nft_approval_revoke", "nft_approval_revoke"]);
});

// Run-8: Approvals never asked Choice's CLMM position manager, which the Liquidity pane reads:
// an approval on a position wasn't listed, nor said unchecked. It is asked first; it answers no
// operator query, so its operators are named as unchecked when a position is held there.
test("approvals: a position approval at Choice's CLMM manager is listed, and its operators named", async () => {
  const net = chain();
  const MANAGER = "inj1eag2kjzs5ma5sflxvlhaacdxxpvdjg4ny7yg3g";
  // The manager's QueryMsg: tokens and approvals, no all_operators.
  net.state.cw721 = { [MANAGER]: { tokens: ["41"], operators: [], approvals: { "41": [THEM] } } };
  const honest = net.fetch;
  net.fetch = async (input: string, init?: RequestInit) => {
    const m = /\/contract\/([^/]+)\/smart\/([^/?]+)/.exec(String(input));
    if (m && m[1] === MANAGER && "all_operators" in JSON.parse(atob(decodeURIComponent(m[2]!)))) {
      return new Response(JSON.stringify({ code: 2, message: "query wasm contract failed: unknown variant `all_operators`", details: [] }), { status: 500 });
    }
    return honest(input, init);
  };
  const { service } = await wallet(net);
  type Cw = { cw721Operators: unknown[]; cw721Approvals: { collection: string; tokenId: string; spender: string }[]; unchecked: string[] };
  const s = ok<Cw>(await service.handle({ type: "approvals" }));
  assert.deepEqual(s.cw721Approvals, [{ collection: MANAGER, tokenId: "41", spender: THEM }]);
  assert.ok(s.unchecked.includes("operators at Choice's CLMM position manager (it can't list them)"), s.unchecked.join("\n"));
  assert.ok(!s.unchecked.includes("some CW721 approvals"), s.unchecked.join("\n"));
  // No position there: nothing to say of its operators.
  net.state.cw721[MANAGER]!.tokens = [];
  const none = ok<Cw>(await service.handle({ type: "approvals" }));
  assert.ok(!none.unchecked.some((u) => /CLMM/.test(u)), none.unchecked.join("\n"));
});

// Run-5: Seaport moves an account's counter by the last block's hash, and Injective's EVM
// answers BLOCKHASH with zero, so there cancel-all cancels nothing. The wallet keeps each
// listing it signs and cancels them one by one; cancel-all stays offered after a revoke
// wherever it works, since a new approval brings old listings back.
const SEAPORT_ADDRESS = "0x0000000000000068F116a894984e2DB1123eB395";
const ZERO = "0x0000000000000000000000000000000000000000";
const H0 = `0x${"00".repeat(32)}`;
/** A listing of NFT #7 for 1 INJ (and 10,000 base units of a token to another), as signed. */
const listingOrder = {
  offerer: ME_EVM,
  zone: ZERO,
  offer: [{ itemType: 2, token: "0x4444444444444444444444444444444444444444", identifierOrCriteria: "7", startAmount: "1", endAmount: "1" }],
  consideration: [
    { itemType: 0, token: ZERO, identifierOrCriteria: "0", startAmount: "1000000000000000000", endAmount: "1000000000000000000", recipient: ME_EVM },
    { itemType: 1, token: "0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913", identifierOrCriteria: "0", startAmount: "10000", endAmount: "10000", recipient: "0xbBbBBBBbbBBBbbbBbbBbbbbBBbBbbbbBbBbbBBbB" },
  ],
  orderType: 0,
  startTime: "1700000000",
  endTime: "1800000000",
  zoneHash: H0,
  salt: "291",
  conduitKey: H0,
  counter: "0",
};
/** Seaport's own getOrderHash of `listingOrder`, read on Injective EVM and Ethereum (2026-11-26). */
const LISTING_HASH = "0x37b8e184dc8b76f994e9362c22799dd1fd7d19305f2f5480245caaa4afdf00e0";
const item = [
  { name: "itemType", type: "uint8" },
  { name: "token", type: "address" },
  { name: "identifierOrCriteria", type: "uint256" },
  { name: "startAmount", type: "uint256" },
  { name: "endAmount", type: "uint256" },
];
const seaportTyped = (message: object, verifyingContract = SEAPORT_ADDRESS) => ({
  types: {
    EIP712Domain: [
      { name: "name", type: "string" },
      { name: "version", type: "string" },
      { name: "chainId", type: "uint256" },
      { name: "verifyingContract", type: "address" },
    ],
    OrderComponents: [
      { name: "offerer", type: "address" },
      { name: "zone", type: "address" },
      { name: "offer", type: "OfferItem[]" },
      { name: "consideration", type: "ConsiderationItem[]" },
      { name: "orderType", type: "uint8" },
      { name: "startTime", type: "uint256" },
      { name: "endTime", type: "uint256" },
      { name: "zoneHash", type: "bytes32" },
      { name: "salt", type: "uint256" },
      { name: "conduitKey", type: "bytes32" },
      { name: "counter", type: "uint256" },
    ],
    OfferItem: item,
    ConsiderationItem: [...item, { name: "recipient", type: "address" }],
  },
  primaryType: "OrderComponents",
  domain: { name: "Seaport", version: "1.6", chainId: 1776, verifyingContract },
  message,
});

/** A Seaport 1.6 bulk signature over `tree` (nested pairs down to orders). */
const bulkTyped = (tree: unknown[], height = 1) => {
  const t = seaportTyped({});
  return { ...t, types: { ...t.types, BulkOrder: [{ name: "tree", type: `OrderComponents${"[2]".repeat(height)}` }] }, primaryType: "BulkOrder", message: { tree } };
};
/** Seaport's empty order, which pads a bulk tree. */
const emptyOrder = { offerer: ZERO, zone: ZERO, offer: [], consideration: [], orderType: "0", startTime: "0", endTime: "0", zoneHash: H0, salt: "0", conduitKey: H0, counter: "0" };

test("Seaport orders: hashed as Seaport hashes them, kept only when the wallet can cancel them", () => {
  assert.equal(orderHash(listingOrder), LISTING_HASH);
  const got = ordersOf(seaportTyped(listingOrder), ME_EVM);
  assert.ok(got && got !== "unkept");
  assert.deepEqual([got.chain, got.orders.map((o) => [o.hash, o.end])], ["eip155:1776", [[LISTING_HASH, 1800000000]]]);
  assert.deepEqual(got.orders[0]?.offer, [{ kind: 2, token: "0x4444444444444444444444444444444444444444", id: "7", amount: "1" }]);
  // Another contract's "Seaport" isn't kept, and isn't refused either.
  assert.equal(ordersOf(seaportTyped(listingOrder, "0x00000000000000ADc04C56Bf30aC9d3c0aAF14dC"), ME_EVM), null);
  assert.equal(seaportUnkept(seaportTyped(listingOrder, "0x00000000000000ADc04C56Bf30aC9d3c0aAF14dC"), ME_EVM), false);
  // One the vault couldn't cancel as it stands isn't signed.
  const many = { ...listingOrder, offer: Array.from({ length: 101 }, () => listingOrder.offer[0]) };
  assert.equal(seaportUnkept(seaportTyped(many), ME_EVM), true);
  assert.equal(seaportUnkept(seaportTyped({ ...listingOrder, salt: 1.5 }), ME_EVM), true);
  assert.equal(seaportUnkept(seaportTyped(listingOrder), ME_EVM), false);
});

test("Seaport bulk signatures: every order in the tree is kept, or the signature isn't made (run-6)", () => {
  const second = { ...listingOrder, salt: "292" };
  // Two orders of the signer's, and one padded with Seaport's empty order: each of the
  // signer's kept, the padding (the zero address's) not.
  const got = ordersOf(bulkTyped([[listingOrder, second], [emptyOrder, emptyOrder]], 2), ME_EVM);
  assert.ok(got && got !== "unkept");
  assert.deepEqual(got.orders.map((o) => o.hash), [LISTING_HASH, orderHash(second)]);
  // One leaf the vault couldn't cancel, a tree that isn't pairs, or more orders than kept.
  assert.equal(seaportUnkept(bulkTyped([listingOrder, { ...second, salt: 1.5 }]), ME_EVM), true);
  assert.equal(seaportUnkept(bulkTyped([listingOrder, second, emptyOrder]), ME_EVM), true);
  assert.equal(seaportUnkept({ ...bulkTyped([]), message: { tree: listingOrder } }, ME_EVM), true);
  const leaves = Array.from({ length: 128 }, (_, i) => ({ ...listingOrder, salt: String(i) }));
  const tree = (xs: unknown[]): unknown[] => (xs.length === 2 ? xs : [tree(xs.slice(0, xs.length / 2)), tree(xs.slice(xs.length / 2))]);
  assert.equal(seaportUnkept(bulkTyped(tree(leaves), 7), ME_EVM), true);
  assert.equal(seaportUnkept(bulkTyped(tree(leaves.slice(0, 64)), 6), ME_EVM), false);
  // Another offerer's leaves make nothing for this signer.
  const theirs = ordersOf(bulkTyped([{ ...listingOrder, offerer: ZERO }, emptyOrder]), ME_EVM);
  assert.deepEqual(theirs && theirs !== "unkept" ? theirs.orders : theirs, []);
});

test("Seaport listings signed here: listed, and cancelled one by one where cancel-all does nothing", async () => {
  const net = chain();
  net.state.seaport.stuck = true;
  const { service, ui, local } = await wallet(net);
  const site = (method: string, params?: unknown) => service.dapp("https://app.example", { method, params });
  let seen = 0;
  const window = async () => {
    for (let i = 0; i < 200 && ui.opened.length <= seen; i++) await new Promise((r) => setTimeout(r, 5));
    assert.ok(ui.opened.length > seen, "no approval window opened");
    seen = ui.opened.length;
    return ui.opened.at(-1)!;
  };
  type Risk = { level: string; findings: { rule: string; message: string }[]; confirm?: string };
  const connecting = site("eth_requestAccounts");
  ok(await service.handle({ type: "dapp_answer", id: await window(), approve: true }));
  await connecting;
  const asked = site("eth_signTypedData_v4", [ME_EVM, JSON.stringify(seaportTyped(listingOrder))]);
  const w = await window();
  const r = ok<{ digest: string; risk: Risk }>(await service.handle({ type: "dapp_review", id: w }));
  ok(await service.handle({ type: "dapp_answer", id: w, approve: true, digest: r.digest, ...(r.risk.confirm ? { confirm: r.risk.confirm } : {}) }));
  assert.equal(typeof ((await asked) as { result?: unknown }).result, "string");
  assert.ok(JSON.stringify(await local.get(["seaport_signed"])).includes(LISTING_HASH));

  type Seaport = { seaport?: { ever?: true; stuck?: true; signed: { hash: string; offer: { id: string }[]; ends: number }[] }; unchecked: string[] };
  const s = ok<Seaport>(await service.handle({ type: "approvals" }));
  assert.deepEqual([s.seaport?.stuck, s.seaport?.ever, s.seaport?.signed.map((o) => [o.hash, o.offer[0]?.id, o.ends])], [true, undefined, [[LISTING_HASH, "7", 1800000000]]]);
  assert.ok(s.unchecked.includes("Seaport listings signed outside this wallet or validated on chain"));
  // Cancel-all would cancel nothing here: refused, and a site's is said to do nothing.
  assert.equal((await service.handle({ type: "prepare_revoke_evm", kind: "seaport_cancel", contract: SEAPORT_ADDRESS })).ok, false);
  const all = site("eth_sendTransaction", [{ from: ME_EVM, to: SEAPORT_ADDRESS, data: "0x5b34b966" }]);
  const aw = await window();
  const ar = ok<{ risk: Risk }>(await service.handle({ type: "dapp_review", id: aw }));
  ok(await service.handle({ type: "dapp_answer", id: aw, approve: false }));
  await all;
  assert.deepEqual([ar.risk.level, ar.risk.findings.map((f) => f.rule)], ["amber", ["seaport_cancel_none"]]);
  // The listing's own cancel, with the order as signed.
  const c = ok<{ risk: Risk; display: { call: Record<string, unknown> } }>(await service.handle({ type: "prepare_revoke_evm", kind: "seaport_order", contract: SEAPORT_ADDRESS, order: LISTING_HASH }));
  assert.deepEqual([c.risk.level, c.risk.findings.map((f) => f.rule)], ["info", ["seaport_cancel"]]);
  assert.equal(c.display.call["selector"], "0xfd9f1e10");
  // Only a listing signed here, by its hash, at Seaport.
  assert.equal((await service.handle({ type: "prepare_revoke_evm", kind: "seaport_order", contract: SEAPORT_ADDRESS, order: `0x${"12".repeat(32)}` })).ok, false);
  assert.equal((await service.handle({ type: "prepare_revoke_evm", kind: "seaport_order", contract: ZERO, order: LISTING_HASH })).ok, false);
  // Cancelled on chain (or filled, or left behind by the counter): gone.
  net.state.seaport.status[LISTING_HASH] = { cancelled: true };
  assert.equal(ok<Seaport>(await service.handle({ type: "approvals" })).seaport, undefined);
  net.state.seaport.status[LISTING_HASH] = { filled: 1n, size: 1n };
  assert.equal(ok<Seaport>(await service.handle({ type: "approvals" })).seaport, undefined);
  net.state.seaport.status = {};
  net.state.seaport.counter = 5n;
  assert.equal(ok<Seaport>(await service.handle({ type: "approvals" })).seaport, undefined);
});

test("a Seaport signature whose keeping would push out an open listing isn't made (run-7)", async () => {
  const data: Record<string, unknown> = {};
  const store = {
    get: async (keys: string[]) => Object.fromEntries(keys.filter((k) => k in data).map((k) => [k, data[k]])),
    set: async (items: Record<string, unknown>) => void Object.assign(data, items),
    remove: async (keys: string[]) => keys.forEach((k) => delete data[k]),
  };
  const seaport = createSeaport(store, () => 1_700_000_000);
  // A tree of `n` of the signer's own orders, padded to a power of two.
  const own = (n: number, from = 1000) => Array.from({ length: n }, (_, i) => ({ ...listingOrder, offer: [], salt: String(from + i) }));
  const tree = (xs: unknown[]): unknown[] => (xs.length <= 2 ? [xs[0] ?? emptyOrder, xs[1] ?? emptyOrder] : [tree(xs.slice(0, Math.ceil(xs.length / 2))), tree(xs.slice(Math.ceil(xs.length / 2)))]);
  const bulk = (n: number, from?: number) => bulkTyped(tree([...own(n, from), ...Array.from({ length: 128 - n }, () => emptyOrder)]), 7);
  // With nothing kept, a full bulk signature of 100 is kept whole.
  assert.equal(await seaport.crowds(ME_EVM, bulk(100)), false);
  // One listing kept, then 100 more would drop it: refused.
  await seaport.record(ME_EVM, seaportTyped(listingOrder));
  assert.equal(await seaport.crowds(ME_EVM, bulk(100)), true);
  assert.equal(await seaport.crowds(ME_EVM, bulk(99)), false);
  // The same orders signed again push nothing out.
  assert.equal(await seaport.crowds(ME_EVM, seaportTyped(listingOrder)), false);
  // Run-8: the keep is the gate. Two signatures that each passed the check at review: the
  // first kept fills the records, the second is refused, and nothing open is pushed out.
  const [a, b] = [bulk(99, 2000), bulk(1, 3000)];
  assert.deepEqual([await seaport.crowds(ME_EVM, a), await seaport.crowds(ME_EVM, b)], [false, false]);
  await seaport.record(ME_EVM, a);
  const full = JSON.stringify(data["seaport_signed"]);
  await assert.rejects(seaport.record(ME_EVM, b), /push out a listing you signed before/);
  assert.equal(JSON.stringify(data["seaport_signed"]), full);
  assert.equal(data["seaport_overflow"], undefined);
});

test("a site's Seaport bulk listing: each order kept, listed and cancellable where cancel-all does nothing (run-6)", async () => {
  const net = chain();
  net.state.seaport.stuck = true;
  const { service, ui, local } = await wallet(net);
  const site = (method: string, params?: unknown) => service.dapp("https://app.example", { method, params });
  const window = async (seen: number) => {
    for (let i = 0; i < 200 && ui.opened.length <= seen; i++) await new Promise((r) => setTimeout(r, 5));
    assert.ok(ui.opened.length > seen, "no approval window opened");
    return ui.opened.at(-1)!;
  };
  const connecting = site("eth_requestAccounts");
  ok(await service.handle({ type: "dapp_answer", id: await window(0), approve: true }));
  await connecting;
  const second = { ...listingOrder, salt: "292", offer: [{ ...listingOrder.offer[0], identifierOrCriteria: "8" }] };
  const asked = site("eth_signTypedData_v4", [ME_EVM, JSON.stringify(bulkTyped([listingOrder, second]))]);
  const w = await window(1);
  const r = ok<{ digest: string; risk: { level: string; confirm?: string } }>(await service.handle({ type: "dapp_review", id: w }));
  assert.equal(r.risk.level, "red");
  ok(await service.handle({ type: "dapp_answer", id: w, approve: true, digest: r.digest, ...(r.risk.confirm ? { confirm: r.risk.confirm } : {}) }));
  assert.equal(typeof ((await asked) as { result?: unknown }).result, "string");
  const kept = JSON.stringify(await local.get(["seaport_signed"]));
  const SECOND = orderHash(second)!;
  assert.ok(kept.includes(LISTING_HASH) && kept.includes(SECOND), kept);
  const s = ok<{ seaport?: { signed: { hash: string; offer: { id: string }[] }[] } }>(await service.handle({ type: "approvals" }));
  assert.deepEqual(s.seaport?.signed.map((o) => [o.hash, o.offer[0]?.id]).sort(), [[LISTING_HASH, "7"], [SECOND, "8"]].sort());
  for (const order of [LISTING_HASH, SECOND]) {
    const c = ok<{ risk: { level: string } }>(await service.handle({ type: "prepare_revoke_evm", kind: "seaport_order", contract: SEAPORT_ADDRESS, order }));
    assert.equal(c.risk.level, "info");
  }
  // One leaf the wallet couldn't keep: the whole signature can't be reviewed, so not signed.
  const refused = site("eth_signTypedData_v4", [ME_EVM, JSON.stringify(bulkTyped([listingOrder, { ...second, salt: 1.5 }]))]);
  const rw = await window(2);
  const rr = await service.handle({ type: "dapp_review", id: rw });
  assert.equal(rr.ok, false);
  assert.match(JSON.stringify(rr), /can't keep this Seaport listing/);
  ok(await service.handle({ type: "dapp_answer", id: rw, approve: false }));
  await refused;
});

// Run-8: two sites' windows each passed the keep check at review, and signing both pushed an
// open listing out of the records (no cancel for it on Injective's EVM). The keep is the gate:
// the second is refused when signed, and the site gets an error, not the signature.
test("two Seaport windows open at once: the second one signed is refused if keeping it would push out a listing", async () => {
  const net = chain();
  net.state.seaport.stuck = true;
  const { service, ui, local } = await wallet(net);
  const window = async (seen: number) => {
    for (let i = 0; i < 200 && ui.opened.length <= seen; i++) await new Promise((r) => setTimeout(r, 5));
    assert.ok(ui.opened.length > seen, "no approval window opened");
    return ui.opened.at(-1)!;
  };
  const sites = ["https://app.example", "https://other.example"].map((origin) => (method: string, params?: unknown) => service.dapp(origin, { method, params }));
  for (const [i, site] of sites.entries()) {
    const connecting = site("eth_requestAccounts");
    ok(await service.handle({ type: "dapp_answer", id: await window(i), approve: true }));
    await connecting;
  }
  // 99 open listings kept already: room for one more.
  const own = Array.from({ length: 99 }, (_, i) => ({ ...listingOrder, offer: [], salt: String(5000 + i) }));
  const tree = (xs: unknown[]): unknown[] => (xs.length <= 2 ? [xs[0] ?? emptyOrder, xs[1] ?? emptyOrder] : [tree(xs.slice(0, Math.ceil(xs.length / 2))), tree(xs.slice(Math.ceil(xs.length / 2)))]);
  await createSeaport(local).record(ME_EVM, bulkTyped(tree([...own, ...Array.from({ length: 128 - 99 }, () => emptyOrder)]), 7));
  // Two more, each in its own window, both reviewed before either is signed.
  const second = { ...listingOrder, salt: "292", offer: [{ ...listingOrder.offer[0], identifierOrCriteria: "8" }] };
  const third = { ...listingOrder, salt: "293", offer: [{ ...listingOrder.offer[0], identifierOrCriteria: "9" }] };
  const review = async (seen: number, order: object) => {
    const asked = sites[seen - 2]!("eth_signTypedData_v4", [ME_EVM, JSON.stringify(bulkTyped([order, emptyOrder]))]);
    const w = await window(seen);
    const r = ok<{ digest: string; risk: { confirm?: string } }>(await service.handle({ type: "dapp_review", id: w }));
    return { asked, answer: { type: "dapp_answer", id: w, approve: true, digest: r.digest, ...(r.risk.confirm ? { confirm: r.risk.confirm } : {}) } as const };
  };
  const a = await review(2, second);
  const b = await review(3, third);
  ok(await service.handle(a.answer));
  assert.equal(typeof ((await a.asked) as { result?: unknown }).result, "string");
  const refused = await service.handle(b.answer);
  assert.equal(refused.ok, false);
  assert.match(JSON.stringify(refused), /push out a listing you signed before/);
  const answered = (await b.asked) as { result?: unknown; error?: { message: string } };
  assert.equal(answered.result, undefined);
  assert.match(answered.error?.message ?? "", /push out a listing/);
  // Every open listing is still kept, with its cancel.
  const kept = (Object.values((await local.get(["seaport_signed"]))["seaport_signed"] as Record<string, unknown[]>)[0] ?? []).length;
  assert.equal(kept, 100);
});

// Run-6: the probe failing read as "it works", so cancel-all was offered and reviewed as
// cancelling every listing on Injective's EVM, where it never does.
test("on Injective EVM, Seaport cancel-all isn't offered when the counter probe fails", async () => {
  const net = chain();
  const NFT = "0x7777777777777777777777777777777777777777";
  net.state.operatorLogs = [{ collection: NFT, operator: SEAPORT_ADDRESS }];
  net.state.nftOperatorOn = { [`${NFT} ${SEAPORT_ADDRESS.toLowerCase()}`]: true };
  net.state.seaport.probeFails = true;
  const { service, ui } = await wallet(net);
  const s = ok<{ seaport?: { ever?: true; stuck?: true } }>(await service.handle({ type: "approvals" }));
  assert.equal(s.seaport?.stuck, true);
  assert.equal((await service.handle({ type: "prepare_revoke_evm", kind: "seaport_cancel", contract: SEAPORT_ADDRESS })).ok, false);
  // A site's incrementCounter is said to cancel nothing.
  const site = (method: string, params?: unknown) => service.dapp("https://app.example", { method, params });
  const window = async (seen: number) => {
    for (let i = 0; i < 200 && ui.opened.length <= seen; i++) await new Promise((r) => setTimeout(r, 5));
    return ui.opened.at(-1)!;
  };
  const connecting = site("eth_requestAccounts");
  ok(await service.handle({ type: "dapp_answer", id: await window(0), approve: true }));
  await connecting;
  const all = site("eth_sendTransaction", [{ from: ME_EVM, to: SEAPORT_ADDRESS, data: "0x5b34b966" }]);
  const w = await window(1);
  const r = ok<{ risk: { level: string; findings: { rule: string }[] } }>(await service.handle({ type: "dapp_review", id: w }));
  ok(await service.handle({ type: "dapp_answer", id: w, approve: false }));
  await all;
  assert.deepEqual([r.risk.level, r.risk.findings.map((f) => f.rule).filter((x) => x !== "site_new")], ["amber", ["seaport_cancel_none"]]);
});

test("Seaport cancel-all stays offered after its approval is taken back, where it works", async () => {
  const net = chain();
  const NFT = "0x7777777777777777777777777777777777777777";
  net.state.operatorLogs = [{ collection: NFT, operator: SEAPORT_ADDRESS }];
  net.state.nftOperatorOn = { [`${NFT} ${SEAPORT_ADDRESS.toLowerCase()}`]: false };
  const { service } = await wallet(net);
  const s = ok<{ nftOperators: unknown[]; seaport?: { ever?: true; stuck?: true; signed: unknown[] } }>(await service.handle({ type: "approvals" }));
  assert.deepEqual([s.nftOperators.length, s.seaport], [0, { ever: true, signed: [] }]);
  const c = ok<{ risk: { level: string; findings: { rule: string }[] } }>(await service.handle({ type: "prepare_revoke_evm", kind: "seaport_cancel", contract: SEAPORT_ADDRESS }));
  assert.deepEqual([c.risk.level, c.risk.findings.map((f) => f.rule)], ["info", ["seaport_cancel"]]);
  // Never approved here, nothing signed: no Seaport section at all.
  const fresh = await wallet(chain());
  assert.equal(ok<{ seaport?: unknown }>(await fresh.service.handle({ type: "approvals" })).seaport, undefined);
});

// Run-5: a listing's price reads in whole tokens, and dust is nothing: a millionth of a token
// whatever its price, or under a dollar's worth at the price the wallet has (INJ at $8, USDT at
// $1 on the fake Choice).
test("a Seaport listing for dust gives the NFT away; a real price reads in whole tokens", async () => {
  const net = chain();
  const { service, ui } = await wallet(net);
  const site = (method: string, params?: unknown) => service.dapp("https://app.example", { method, params });
  let seen = 0;
  const window = async () => {
    for (let i = 0; i < 200 && ui.opened.length <= seen; i++) await new Promise((r) => setTimeout(r, 5));
    assert.ok(ui.opened.length > seen, "no approval window opened");
    seen = ui.opened.length;
    return ui.opened.at(-1)!;
  };
  const connecting = site("eth_requestAccounts");
  ok(await service.handle({ type: "dapp_answer", id: await window(), approve: true }));
  await connecting;
  type Risk = { level: string; findings: { rule: string; message: string }[] };
  const review = async (consideration: object[]) => {
    const asked = site("eth_signTypedData_v4", [ME_EVM, JSON.stringify(seaportTyped({ ...listingOrder, consideration }))]);
    const w = await window();
    const r = ok<{ risk: Risk }>(await service.handle({ type: "dapp_review", id: w }));
    ok(await service.handle({ type: "dapp_answer", id: w, approve: false }));
    await asked;
    return r.risk;
  };
  const usdt = (amount: string, to = ME_EVM) => ({ itemType: 1, token: "0x88f7F2b685F9692caf8c478f5BADF09eE9B1Cc13", identifierOrCriteria: "0", startAmount: amount, endAmount: amount, recipient: to });
  const inj = (amount: string) => ({ itemType: 0, token: ZERO, identifierOrCriteria: "0", startAmount: amount, endAmount: amount, recipient: ME_EVM });
  // Run-8 NV10: WINJ, the account's own coin wrapped, is INJ at INJ's price when Choice's list
  // has none of its own (the fake's has none): before, it had no floor past a millionth.
  const winj = (amount: string) => ({ itemType: 1, token: "0x0000000088827d2d103ee2d9A6b781773AE03FfB", identifierOrCriteria: "0", startAmount: amount, endAmount: amount, recipient: ME_EVM });
  for (const [consideration, why] of [
    [[usdt("1")], "one base unit"],
    [[usdt("900000")], "under a dollar"],
    [[inj("1")], "1 wei"],
    [[inj("100000000000000000")], "0.1 INJ, under a dollar at $8"],
    [[winj("1000000000001")], "a WINJ sliver"],
    [[winj("100000000000000000")], "0.1 WINJ, under a dollar at INJ's $8"],
  ] as const) {
    const risk = await review([...consideration]);
    assert.deepEqual([risk.level, risk.findings.some((f) => f.rule === "seaport_nothing_back")], ["red", true], `${why}: ${JSON.stringify(risk)}`);
  }
  const real = await review([usdt("9700000"), usdt("300000", "0xbBbBBBBbbBBBbbbBbbBbbbbBBbBbbbbBbBbbBBbB")]);
  assert.equal(real.level, "amber", JSON.stringify(real));
  assert.ok(real.findings.some((f) => f.rule === "marketplace_order" && f.message.includes("for 9.7 USDT (0x88f7…cc13) to you")), JSON.stringify(real));
  assert.equal((await review([inj("200000000000000000")])).level, "amber");
});

// Run-10 (run-9 NV): an ERC-721 collection offered as an ERC20 (item type 1) read as "base
// units of an unlisted token", but Seaport's ERC20 transfer moves the NFT whose ID is the
// amount (and one more per fill of a partial order). The host asks the user's node whether
// such a token is an ERC-721 collection: it is said as the NFT, red.
test("a Seaport order giving an NFT collection as a token amount is red, named as the NFT", async () => {
  const net = chain();
  const COLLECTION = "0x4545454545454545454545454545454545454545";
  net.state.erc721[`${COLLECTION} 1234`] = ME_EVM.toLowerCase();
  const { service, ui } = await wallet(net);
  const site = (method: string, params?: unknown) => service.dapp("https://app.example", { method, params });
  let seen = 0;
  const window = async () => {
    for (let i = 0; i < 200 && ui.opened.length <= seen; i++) await new Promise((r) => setTimeout(r, 5));
    assert.ok(ui.opened.length > seen, "no approval window opened");
    seen = ui.opened.length;
    return ui.opened.at(-1)!;
  };
  const connecting = site("eth_requestAccounts");
  ok(await service.handle({ type: "dapp_answer", id: await window(), approve: true }));
  await connecting;
  type Risk = { level: string; findings: { rule: string; message: string }[] };
  const review = async (token: string, orderType: number) => {
    const offer = [{ itemType: 1, token, identifierOrCriteria: "0", startAmount: "1234", endAmount: "1234" }];
    const asked = site("eth_signTypedData_v4", [ME_EVM, JSON.stringify(seaportTyped({ ...listingOrder, offer, orderType }))]);
    const w = await window();
    const r = ok<{ risk: Risk }>(await service.handle({ type: "dapp_review", id: w }));
    ok(await service.handle({ type: "dapp_answer", id: w, approve: false }));
    await asked;
    return r.risk;
  };
  for (const orderType of [0, 1]) {
    const risk = await review(COLLECTION, orderType);
    const f = risk.findings.find((x) => x.rule === "seaport_nft_as_token");
    assert.equal(risk.level, "red", JSON.stringify(risk));
    assert.ok(f?.message.includes("NFT #1234"), JSON.stringify(risk));
  }
  // A token that isn't a collection: as before.
  const plain = await review("0x4646464646464646464646464646464646464646", 0);
  assert.ok(!plain.findings.some((x) => x.rule === "seaport_nft_as_token"), JSON.stringify(plain));
});

// Run-5's open item: Aave credit delegations were only named as not checked. The index names
// each (debt token, delegatee) from the account's BorrowAllowanceDelegated logs, the token
// says what is left, and each is taken back with approveDelegation(delegatee, 0).
test("Aave borrow allowances: found, read, and taken back", async () => {
  const net = chain();
  const DEBT = "0x6666666666666666666666666666666666666666";
  const SPENT_DEBT = "0x6767676767676767676767676767676767676767";
  net.state.borrowLogs = [
    { token: DEBT, delegatee: SPENDER },
    { token: SPENT_DEBT, delegatee: SPENDER },
  ];
  net.state.borrowAllowance = { [`${DEBT} ${SPENDER}`]: 5_000_000n };
  const { service } = await wallet(net);
  const s = ok<Summary & { borrow?: { token: string; delegatee: string; amount: string }[] }>(await service.handle({ type: "approvals" }));
  assert.deepEqual(s.borrow, [{ token: `evm:${DEBT}`, delegatee: SPENDER, amount: "5000000" }]);
  // The allowances are read; a delegation signed but not used leaves no log, and stays named.
  assert.ok(!s.unchecked.some((u) => /Aave borrow/.test(u)), s.unchecked.join("; "));
  assert.ok(s.unchecked.includes("Aave credit delegations signed but not used"));
  const r = ok<Review & { display: { call: Record<string, unknown> } }>(await service.handle({ type: "prepare_revoke_evm", kind: "borrow", contract: DEBT, spender: SPENDER }));
  assert.deepEqual([r.risk.level, r.risk.findings.map((f) => f.rule)], ["info", ["credit_delegation_revoke"]]);
  assert.equal(r.display.call["selector"], "0xc04a8a10");
  assert.equal((await service.handle({ type: "prepare_revoke_evm", kind: "borrow", contract: DEBT, spender: "nope" })).ok, false);
});
