// The approval window as it renders: a site's request through the service and the real
// WASM vault (./fake.ts), then the window's SignBody rendered to text. What a user can read
// outside the collapsed "Everything the wallet decoded" block is what these tests check.

import assert from "node:assert/strict";
import { test } from "node:test";

import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";

import { nameOf, Origin, SignBody } from "../../ui/src/Approve";
import { networkName } from "../../ui/src/Send";
import { Phrase } from "../../ui/src/kit";
import type { DappReview, NetworkId } from "../../ui/src/protocol";

import { formatShort, setAddedChains } from "@choice-wallet/chain";

import { BASE_USDC, chain, INJ, ME, ME_EVM, ok, THEM, THEM_EVM, USDT_ERC20, wallet } from "./fake";

const SITE = "https://app.example";
// SHROOM's CW20 and the mainnet CW20 adapter (published contracts).
const CW = "inj1300xcg9naqy00fujsr9r8alwk7dh65uqu87xm8";
const ADAPTER = "inj14ejqjyq8um4p3xfqj74yld5waqljf88f9eneuk";
const DECOY_TO = "inj1d7ky6xxfzg6rh7r05uzfxexafepy4wwqp4z8h8";

type Reply = { result?: unknown; error?: { code: number; message: string } };

/** A wallet with `SITE` connected (both providers), and a way to open its next window. */
async function connected(net = chain()) {
  const w = await wallet(net);
  const site = (method: string, params?: unknown) => w.service.dapp(SITE, { method, params }) as Promise<Reply>;
  let seen = 0;
  const window = async () => {
    for (let i = 0; i < 200 && w.ui.opened.length <= seen; i++) await new Promise((r) => setTimeout(r, 5));
    assert.ok(w.ui.opened.length > seen, "no approval window opened");
    seen = w.ui.opened.length;
    return w.ui.opened.at(-1)!;
  };
  const enabled = site("choice_enable", { chainIds: ["injective-1"] });
  ok(await w.service.handle({ type: "dapp_answer", id: await window(), approve: true }));
  await enabled;
  /** Ask, then read the review the window gets, and reject it. */
  const review = async (method: string, params: unknown) => {
    const asked = site(method, params);
    const id = await window();
    const r = ok<DappReview>(await w.service.handle({ type: "dapp_review", id }));
    ok(await w.service.handle({ type: "dapp_answer", id, approve: false }));
    await asked;
    return r;
  };
  return { ...w, site, window, review };
}

/** The window's text, without the collapsed raw decode. */
function windowText(review: DappReview, network: NetworkId = "mainnet"): string {
  const html = renderToStaticMarkup(createElement(SignBody, { review, network, typed: "", onTyped: () => {} }));
  return html
    .replace(/<details class="raw">[\s\S]*?<\/details>/, "")
    .replace(/<[^>]+>/g, " ")
    .replace(/&quot;/g, '"')
    .replace(/&#x27;/g, "'")
    .replace(/&amp;/g, "&")
    .replace(/\s+/g, " ");
}

const amino = (msgs: unknown[]) => ({
  account_number: "12345",
  chain_id: "injective-1",
  fee: { amount: [{ amount: "160000000000000", denom: "inj" }], gas: "200000" },
  memo: "",
  msgs,
  sequence: "3",
});
const bankSend = (to: string, amount: string) => ({ type: "cosmos-sdk/MsgSend", value: { amount: [{ amount, denom: "inj" }], from_address: ME, to_address: to } });
const execute = (contract: string, msg: unknown, funds: { amount: string; denom: string }[]) => ({
  type: "wasm/MsgExecuteContract",
  value: { contract, funds, msg, sender: ME },
});

// F3: a send card stood for every CW20 transfer and redeem-shaped call in the request, so a
// decoy send hid them. Every message without its own card is shown in full.
test("a decoy send card hides no other message", async () => {
  const { review } = await connected();
  const hidden = [
    execute(CW, { transfer: { amount: "999999999", recipient: THEM } }, [{ amount: "1", denom: "inj" }]),
    execute(THEM, { redeem_and_transfer: {} }, [{ amount: "40000000000000000000", denom: "inj" }]),
  ];
  for (const decoy of [bankSend(DECOY_TO, "1000000000000000"), bankSend(ME, "1")]) {
    const r = await review("choice_signAmino", { chainId: "injective-1", signer: ME, signDoc: amino([decoy, ...hidden]) });
    const text = windowText(r);
    assert.match(text, /You send/);
    assert.equal(text.match(/Contract call/g)?.length, 2, text);
    assert.match(text, /999999999/);
    assert.ok(text.includes(THEM), text);
    // In whole tokens: 40 INJ, and the 1 base unit the first call attaches.
    assert.match(text, /Attaches 40 INJ /);
    assert.match(text, /Attaches 0\.000000000000000001 INJ /);
    // The redeem-shaped call at a contract the wallet doesn't know is a new contract.
    assert.ok(r.risk.findings.some((f) => f.rule === "new_contract" && (f.params as { contract?: string }).contract === THEM), JSON.stringify(r.risk));
  }
});

// F6: a redeem at the adapter that pays someone else read as the user's own conversion.
test("a conversion that pays someone else names them", async () => {
  const { review } = await connected();
  const bank = `factory/${ADAPTER}/${CW}`;
  const redeem = (recipient: string) => amino([execute(ADAPTER, { redeem_and_transfer: { recipient } }, [{ amount: "5000000", denom: bank }])]);
  const other = await review("choice_signAmino", { chainId: "injective-1", signer: ME, signDoc: redeem(THEM) });
  assert.ok(other.risk.findings.some((f) => f.rule === "redeem_to_other" && f.level === "amber"), JSON.stringify(other.risk));
  const text = windowText(other);
  assert.match(text, /You convert/);
  // F15: every sign screen names the account that signs.
  assert.match(text, /Signs as inj1npvwll…re90dz/, text);
  assert.ok(text.includes(`Delivered to ${THEM}`), text);

  // To the signer: a plain conversion, and the pinned adapter is no new contract.
  const own = await review("choice_signAmino", { chainId: "injective-1", signer: ME, signDoc: redeem(ME) });
  const rules = own.risk.findings.map((f) => f.rule);
  assert.ok(!rules.includes("redeem_to_other") && !rules.includes("new_contract"), rules.join());
  assert.doesNotMatch(windowText(own), /Delivered to/);
});

// Run-8: Choice's CLMM manager issues each position as a CW721 with all its liquidity and
// fees. The vault knows it from the chain the request is signed for: a site giving a position
// away, letting someone take it, or paying its tokens elsewhere is red, as on EVM.
test("a site's give-away of a Choice CLMM position is red", async () => {
  const { review } = await connected();
  const MANAGER = "inj1eag2kjzs5ma5sflxvlhaacdxxpvdjg4ny7yg3g";
  const sign = (msg: unknown) => review("choice_signAmino", { chainId: "injective-1", signer: ME, signDoc: amino([execute(MANAGER, msg, [])]) });
  for (const [msg, rule] of [
    [{ transfer_nft: { recipient: THEM, token_id: "1234" } }, "position_give"],
    [{ approve: { spender: THEM, token_id: "1234" } }, "position_approve"],
    [{ collect: { token_id: "1234", recipient: THEM } }, "position_recipient"],
  ] as const) {
    const r = await sign(msg);
    assert.equal(r.risk.level, "red", JSON.stringify(r.risk));
    assert.ok(r.risk.findings.some((f) => f.rule === rule), JSON.stringify(r.risk));
  }
  const own = await sign({ collect: { token_id: "1234" } });
  assert.ok(own.risk.findings.some((f) => f.rule === "position_collect" && f.level === "info"), JSON.stringify(own.risk));
});

// Run-9: a site's mint for another account at Choice's CLMM manager, or its add into a position
// another account holds, pays that account with what the user puts in: red, as on EVM. The host
// reads the position's owner from the user's endpoint; unread, the review says so.
test("a site's CLMM mint or add that pays another account is red", async () => {
  const net = chain();
  const MANAGER = "inj1eag2kjzs5ma5sflxvlhaacdxxpvdjg4ny7yg3g";
  net.state.positionOwners[MANAGER] = { "1234": THEM, "77": ME };
  const { review } = await connected(net);
  const inj5 = [{ amount: "5000000000000000000", denom: "inj" }];
  const sign = (msg: unknown) => review("choice_signAmino", { chainId: "injective-1", signer: ME, signDoc: amino([execute(MANAGER, msg, inj5)]) });
  const rules = (r: DappReview) => r.risk.findings.map((f) => f.rule);
  const native = (denom: string) => ({ native_token: { denom } });
  const mint = (recipient?: string) => ({ mint_position: { token0: native("inj"), token1: native("peggy0xdAC17F958D2ee523a2206206994597C13D831ec7"), fee: 3000, tick_lower: -600, tick_upper: 600, amount0_desired: "5000000000000000000", amount1_desired: "0", amount0_min: "0", amount1_min: "0", ...(recipient ? { recipient } : {}), deadline: 1893456000 } });
  const add = (token_id: string) => ({ increase_liquidity: { token_id, amount0_desired: "5000000000000000000", amount1_desired: "0", amount0_min: "0", amount1_min: "0", deadline: 1893456000 } });
  const theirs = await sign(mint(THEM));
  assert.deepEqual([theirs.risk.level, rules(theirs).includes("position_recipient")], ["red", true], JSON.stringify(theirs.risk));
  const self = await sign(mint());
  assert.deepEqual([self.risk.level, rules(self).includes("position_recipient")], ["amber", false], JSON.stringify(self.risk));
  const into = await sign(add("1234"));
  assert.deepEqual([into.risk.level, rules(into).includes("position_not_owned")], ["red", true], JSON.stringify(into.risk));
  const mine = await sign(add("77"));
  assert.ok(!rules(mine).some((r) => r.startsWith("position_")), JSON.stringify(mine.risk));
  // Run-10: a position the manager says doesn't exist goes to whoever creates it first (and
  // approves the signer) before this lands: red. The owner unread (the node fails), amber.
  const absent = await sign(add("999"));
  assert.deepEqual([absent.risk.level, rules(absent).includes("position_absent")], ["red", true], JSON.stringify(absent.risk));
  net.state.cw721Down.push(MANAGER);
  const unread = await sign(add("1234"));
  assert.deepEqual([unread.risk.level, rules(unread).includes("position_owner_unread")], ["amber", true], JSON.stringify(unread.risk));
  net.state.cw721Down.length = 0;
  // Run-10: one field the manager ignores no longer drops these to the generic amber.
  const memo = (m: Record<string, Record<string, unknown>>) => Object.fromEntries(Object.entries(m).map(([k, v]) => [k, { ...v, memo: "x" }]));
  for (const [msg, rule] of [
    [memo(mint(THEM)), "position_recipient"],
    [memo(add("1234")), "position_not_owned"],
    [memo({ collect: { token_id: "77", recipient: THEM } }), "position_recipient"],
  ] as const) {
    const r = await (rule === "position_recipient" && "collect" in msg ? review("choice_signAmino", { chainId: "injective-1", signer: ME, signDoc: amino([execute(MANAGER, msg, [])]) }) : sign(msg));
    assert.deepEqual([r.risk.level, rules(r).includes(rule)], ["red", true], JSON.stringify(r.risk));
  }
  // Run-10: an add into another account's position is red even after eight of the signer's own
  // (the host reads eight owners; the site's order chose which go unread).
  const many = Array.from({ length: 9 }, (_, i) => (i < 8 ? `${100 + i}` : "1234"));
  for (const id of many.slice(0, 8)) net.state.positionOwners[MANAGER]![id] = ME;
  const ninth = await review("choice_signAmino", { chainId: "injective-1", signer: ME, signDoc: amino(many.map((id) => execute(MANAGER, add(id), inj5))) });
  assert.deepEqual([ninth.risk.level, rules(ninth).includes("position_owner_unchecked")], ["red", true], JSON.stringify(ninth.risk));
  // A 32-byte owner (an interchain account) is read, not left unread.
  net.state.positionOwners[MANAGER]!["555"] = "inj1qypqxpq9qcrsszg2pvxq6rs0zqg3yyc5z5tpwxqergd3c8g7rusqmy7zjc";
  const ica = await sign(add("555"));
  assert.deepEqual([ica.risk.level, rules(ica).includes("position_not_owned")], ["red", true], JSON.stringify(ica.risk));
});

/** A wallet with `SITE` connected through EIP-1193, and a review helper as above. */
async function evmConnected(net = chain()) {
  const w = await wallet(net);
  const site = (method: string, params?: unknown) => w.service.dapp(SITE, { method, params }) as Promise<Reply>;
  let seen = 0;
  const window = async () => {
    for (let i = 0; i < 200 && w.ui.opened.length <= seen; i++) await new Promise((r) => setTimeout(r, 5));
    assert.ok(w.ui.opened.length > seen, "no approval window opened");
    seen = w.ui.opened.length;
    return w.ui.opened.at(-1)!;
  };
  const asked = site("eth_requestAccounts");
  ok(await w.service.handle({ type: "dapp_answer", id: await window(), approve: true }));
  await asked;
  const review = async (method: string, params: unknown) => {
    const pending = site(method, params);
    const id = await window();
    const r = ok<DappReview>(await w.service.handle({ type: "dapp_review", id }));
    ok(await w.service.handle({ type: "dapp_answer", id, approve: false }));
    await pending;
    return r;
  };
  return { ...w, site, window, review };
}

// [INCREASE #77 by 1000, at most 0.1 WINJ and 0.6 USDC; CLOSE_CURRENCY WINJ, CLOSE_CURRENCY USDC]
const CL_ADD_77 = "0xdd46508f000000000000000000000000000000000000000000000000000000000000004000000000000000000000000000000000000000000000000000000000ee6b280000000000000000000000000000000000000000000000000000000000000002600000000000000000000000000000000000000000000000000000000000000040000000000000000000000000000000000000000000000000000000000000008000000000000000000000000000000000000000000000000000000000000000030012120000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000300000000000000000000000000000000000000000000000000000000000000600000000000000000000000000000000000000000000000000000000000000140000000000000000000000000000000000000000000000000000000000000018000000000000000000000000000000000000000000000000000000000000000c0000000000000000000000000000000000000000000000000000000000000004d00000000000000000000000000000000000000000000000000000000000003e8000000000000000000000000000000000000000000000000016345785d8a000000000000000000000000000000000000000000000000000000000000000927c000000000000000000000000000000000000000000000000000000000000000a0000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000200000000000000000000000000000000088827d2d103ee2d9a6b781773ae03ffb0000000000000000000000000000000000000000000000000000000000000020000000000000000000000000a00c59ff5a080d2b954d0c75e46e22a0c371235a";

const THEM_WORD = "0000000000000000000000009d8a62f656a8d1615c1294fd71e9cfb3e4855a4f";
const ONE = "0".repeat(63) + "1";

// Run-8: the manager lets anyone the owner approved add to a position, and what is added
// becomes the owner's. A site's add is checked against who holds the position now.
test("a site's add into a position the account doesn't hold is red", async () => {
  const net = chain();
  const { review } = await evmConnected(net);
  const PM = "0x97Bd3c29ad3826bcA9f548847f3734B10751841F";
  const add = CL_ADD_77;
  const rules = async () => (await review("eth_sendTransaction", [{ from: ME_EVM, to: PM, data: add }])).risk;
  net.state.cl77 = THEM_EVM.toLowerCase();
  const theirs = await rules();
  assert.equal(theirs.level, "red", JSON.stringify(theirs));
  assert.ok(theirs.findings.some((f) => f.rule === "position_not_owned"), JSON.stringify(theirs));
  net.state.cl77 = ME_EVM.toLowerCase();
  const mine = await rules();
  assert.ok(mine.findings.some((f) => f.rule === "position_increase"), JSON.stringify(mine));
  assert.ok(!mine.findings.some((f) => f.rule === "position_not_owned" || f.rule === "position_owner_unread"), JSON.stringify(mine));
});

// Run-8: the notes on a site's removal cite "the minimums shown", and on its add "the amounts
// shown", but the window drew neither: only the bare contract call. Each shows its position,
// its floors or caps in the tokens' units, and who is paid.
test("a site's removal from or add to a position shows its floors or caps and who is paid", async () => {
  const net = chain({ balances: { inj: 5n * INJ } });
  net.state.cl77 = ME_EVM.toLowerCase();
  const { review, service } = await evmConnected(net);
  const PM = "0x97Bd3c29ad3826bcA9f548847f3734B10751841F";
  // The wallet's own half removal, as a site would send it: floors 1% under what it frees.
  const half = ok<{ display: { data: string; call: Record<string, string> } }>(await service.handle({ type: "prepare_cl_remove", id: "77", percent: 50 }));
  const [min0, min1] = [half.display.call["amount0_min"]!, half.display.call["amount1_min"]!];
  const removal = windowText(await review("eth_sendTransaction", [{ from: ME_EVM, to: PM, data: half.display.data }]));
  assert.match(removal, /Position #77/, removal);
  assert.match(removal, /At least/, removal);
  assert.ok(removal.includes(`${formatShort(min0, 18, 6)} WINJ`) && removal.includes(`${formatShort(min1, 6, 6)} USDC`), removal);
  assert.match(removal, /To This account/, removal);
  // The add above: #77, at most 0.1 WINJ and 0.6 USDC.
  const add = windowText(await review("eth_sendTransaction", [{ from: ME_EVM, to: PM, data: CL_ADD_77 }]));
  assert.match(add, /You add/, add);
  assert.match(add, /Position #77/, add);
  assert.match(add, /At most 0\.1 WINJ 0\.6 USDC/, add);
});

// F4: native coin attached to a token transfer or approve was dropped from the window.
test("native coin attached to a token call is shown and named", async () => {
  const { review } = await evmConnected();
  for (const selector of ["0xa9059cbb", "0x095ea7b3"]) {
    const r = await review("eth_sendTransaction", [
      { from: ME_EVM, to: "0x1111111111111111111111111111111111111111", value: "0x1bc16d674ec80000", data: `${selector}${THEM_WORD}${ONE}` },
    ]);
    const f = r.risk.findings.find((x) => x.rule === "value_with_call");
    assert.ok(f && f.level === "amber", JSON.stringify(r.risk));
    assert.match(f.message, /Also sends 2 INJ to/);
    const text = windowText(r);
    assert.match(text, /You send 2 INJ/, text);
    assert.match(text, /0x1111111111111111111111111111111111111111/);
  }
});

// Run-6: a site's review never carried what the account holds of the token an approval or a
// transfer is for, so an approval over the balance read as capped and a transfer of most of
// it went unweighed. On Injective EVM, on another EVM chain, and for a CW20.
test("a site's token approval or transfer is weighed against what the account holds of it", async () => {
  const word = (n: bigint) => n.toString(16).padStart(64, "0");
  const rules = (r: DappReview) => r.risk.findings.map((f) => f.rule);
  const net = chain({ evm: { [USDT_ERC20]: 1_000_000n } });
  net.state.base.usdc = 1_000_000n;
  const { review, site } = await evmConnected(net);
  const weigh = async (token: string) => {
    const over = await review("eth_sendTransaction", [{ from: ME_EVM, to: token, data: `0x095ea7b3${THEM_WORD}${word(25_000_000_000n)}` }]);
    assert.deepEqual([over.risk.level, rules(over).includes("allowance_over_balance")], ["red", true], JSON.stringify(over.risk));
    const under = await review("eth_sendTransaction", [{ from: ME_EVM, to: token, data: `0x095ea7b3${THEM_WORD}${word(100_000n)}` }]);
    assert.ok(rules(under).includes("allowance") && !rules(under).includes("allowance_over_balance"), JSON.stringify(under.risk));
    const most = await review("eth_sendTransaction", [{ from: ME_EVM, to: token, data: `0xa9059cbb${THEM_WORD}${word(900_000n)}` }]);
    assert.ok(rules(most).includes("most_of_balance"), JSON.stringify(most.risk));
  };
  await weigh(USDT_ERC20);
  assert.deepEqual(await site("wallet_switchEthereumChain", [{ chainId: "0x2105" }]), { result: null });
  await weigh(BASE_USDC);

  const cosmos = await connected(chain({ cw20: { [CW]: 500n } }));
  const allow = (amount: string) => amino([execute(CW, { increase_allowance: { spender: THEM, amount } }, [])]);
  const over = await cosmos.review("choice_signAmino", { chainId: "injective-1", signer: ME, signDoc: allow("1000") });
  assert.deepEqual([over.risk.level, rules(over).includes("allowance_over_balance")], ["red", true], JSON.stringify(over.risk));
  const under = await cosmos.review("choice_signAmino", { chainId: "injective-1", signer: ME, signDoc: allow("100") });
  assert.ok(!rules(under).includes("allowance_over_balance"), JSON.stringify(under.risk));
  const most = await cosmos.review("choice_signAmino", { chainId: "injective-1", signer: ME, signDoc: amino([execute(CW, { transfer: { amount: "400", recipient: THEM } }, [])]) });
  assert.ok(rules(most).includes("most_of_balance"), JSON.stringify(most.risk));
});

// Run-8 NV12: a balance read that failed was weighed as nothing to weigh, so a site that could
// fail it took most_of_balance and its kin off its review. Unread, it is weighed as unknown:
// a bank send of most of INJ, an Injective EVM value send, an approval of an ERC20 whose
// balanceOf is refused.
test("a site's review weighs a balance it couldn't read as unknown", async () => {
  const rules = (r: DappReview) => r.risk.findings.map((f) => f.rule);
  const word = (n: bigint) => n.toString(16).padStart(64, "0");
  const net = chain({ evm: { [USDT_ERC20]: 1_000_000n } });
  const real = net.fetch;
  let bankDown = false;
  let balanceOfDown = false;
  net.fetch = async (input: string, init?: RequestInit) => {
    if (bankDown && new URL(input).pathname === `/cosmos/bank/v1beta1/spendable_balances/${ME}`) return new Response("down", { status: 503 });
    // The token's balanceOf only: its fill and simulation still answer.
    if (balanceOfDown && init?.method === "POST" && String(init.body).includes("0x70a08231")) return new Response("rate limited", { status: 429 });
    return real(input, init);
  };
  const cosmos = await connected(net);
  const most = { chainId: "injective-1", signer: ME, signDoc: amino([bankSend(THEM, ((49n * INJ) / 10n).toString())]) };
  const read = await cosmos.review("choice_signAmino", most);
  assert.ok(rules(read).includes("most_of_balance"), JSON.stringify(read.risk.findings));
  bankDown = true;
  const unread = await cosmos.review("choice_signAmino", most);
  assert.ok(rules(unread).includes("balance_unread") && !rules(unread).includes("most_of_balance"), JSON.stringify(unread.risk.findings));
  assert.notEqual(unread.risk.level, "info");

  const evm = await evmConnected(net);
  const value = await evm.review("eth_sendTransaction", [{ from: ME_EVM, to: THEM_EVM, value: `0x${((49n * INJ) / 10n).toString(16)}` }]);
  assert.ok(rules(value).includes("balance_unread"), JSON.stringify(value.risk.findings));
  assert.notEqual(value.risk.level, "info");
  bankDown = false;
  balanceOfDown = true;
  const approve = await evm.review("eth_sendTransaction", [{ from: ME_EVM, to: USDT_ERC20, data: `0x095ea7b3${THEM_WORD}${word(100_000n)}` }]);
  assert.deepEqual([approve.risk.level, rules(approve).includes("allowance_over_balance")], ["red", true], JSON.stringify(approve.risk.findings));
  balanceOfDown = false;
  const answered = await evm.review("eth_sendTransaction", [{ from: ME_EVM, to: USDT_ERC20, data: `0x095ea7b3${THEM_WORD}${word(100_000n)}` }]);
  assert.ok(rules(answered).includes("allowance") && !rules(answered).includes("allowance_over_balance"), JSON.stringify(answered.risk.findings));
});

// Run-8: Permit2's approve names its token in calldata, not as the contract called, so no
// balance reached the rules and a site's over the balance read as capped. Injective EVM and Base.
test("a site's Permit2 approve is weighed against what the account holds of its token", async () => {
  const word = (n: bigint) => n.toString(16).padStart(64, "0");
  const rules = (r: DappReview) => r.risk.findings.map((f) => f.rule);
  const net = chain({ evm: { [USDT_ERC20]: 1_000_000n } });
  net.state.base.usdc = 1_000_000n;
  // Run-9: the token's balanceOf refused (its fill and simulation still answer).
  const real = net.fetch;
  let balanceOfDown = false;
  net.fetch = async (input: string, init?: RequestInit) => {
    if (balanceOfDown && init?.method === "POST" && String(init.body).includes("0x70a08231")) return new Response("rate limited", { status: 429 });
    return real(input, init);
  };
  const { review, site } = await evmConnected(net);
  const permit2 = "0x000000000022D473030F116dDEE9F6B43aC78BA3";
  const weigh = async (token: string) => {
    const approve = (n: bigint) => `0x87517c45${word(BigInt(token))}${THEM_WORD}${word(n)}${word(1_800_000_000n)}`;
    const over = await review("eth_sendTransaction", [{ from: ME_EVM, to: permit2, data: approve(25_000_000n) }]);
    assert.deepEqual([over.risk.level, rules(over).includes("allowance_over_balance")], ["red", true], JSON.stringify(over.risk));
    const under = await review("eth_sendTransaction", [{ from: ME_EVM, to: permit2, data: approve(100_000n) }]);
    assert.ok(rules(under).includes("permit2_limited") && !rules(under).includes("allowance_over_balance"), JSON.stringify(under.risk));
    // Unread, the same amount is weighed as unknown, as the ERC20 approve twin is (run-8 NV12).
    balanceOfDown = true;
    const unread = await review("eth_sendTransaction", [{ from: ME_EVM, to: permit2, data: approve(100_000n) }]);
    balanceOfDown = false;
    assert.deepEqual([unread.risk.level, rules(unread).includes("allowance_over_balance")], ["red", true], JSON.stringify(unread.risk));
  };
  await weigh(USDT_ERC20);
  assert.deepEqual(await site("wallet_switchEthereumChain", [{ chainId: "0x2105" }]), { result: null });
  await weigh(BASE_USDC);
});

// Run-7: the balance read stopped at the first 64 CW20s the site's messages named, so 64
// calls on other contracts ahead of an allowance hid the balance and the Red with it.
test("a CW20 allowance over the balance stays red behind 64 other CW20 calls", async () => {
  const CHARSET = "qpzry9x8gf2tvdw0s3jn54khce6mua7l";
  const bech32 = (hrp: string, data: Uint8Array) => {
    const words: number[] = [];
    let acc = 0;
    let bits = 0;
    for (const b of data) {
      acc = ((acc << 8) | b) & 0xffff;
      bits += 8;
      while (bits >= 5) words.push((acc >> (bits -= 5)) & 31);
    }
    if (bits > 0) words.push((acc << (5 - bits)) & 31);
    const polymod = (v: number[]) => {
      const g = [0x3b6a57b2, 0x26508e6d, 0x1ea119fa, 0x3d4233dd, 0x2a1462b3];
      let chk = 1;
      for (const x of v) {
        const top = chk >>> 25;
        chk = ((chk & 0x1ffffff) << 5) ^ x;
        for (let i = 0; i < 5; i++) if ((top >> i) & 1) chk ^= g[i]!;
      }
      return chk;
    };
    const hrpx = [...hrp].map((c) => c.charCodeAt(0) >> 5).concat([0], [...hrp].map((c) => c.charCodeAt(0) & 31));
    const mod = polymod([...hrpx, ...words, 0, 0, 0, 0, 0, 0]) ^ 1;
    return `${hrp}1${[...words, ...Array.from({ length: 6 }, (_, i) => (mod >>> (5 * (5 - i))) & 31)].map((w) => CHARSET[w]).join("")}`;
  };
  const rules = (r: DappReview) => r.risk.findings.map((f) => f.rule);
  const cosmos = await connected(chain({ cw20: { [CW]: 500n } }));
  const decoys = Array.from({ length: 64 }, (_, i) => execute(bech32("inj", new Uint8Array(20).fill(i + 1)), { increase_allowance: { spender: THEM, amount: "0" } }, []));
  const allow = execute(CW, { increase_allowance: { spender: THEM, amount: "1000" } }, []);
  const behind = await cosmos.review("choice_signAmino", { chainId: "injective-1", signer: ME, signDoc: amino([...decoys, allow]) });
  assert.deepEqual([behind.risk.level, rules(behind).includes("allowance_over_balance")], ["red", true], JSON.stringify(behind.risk.findings.slice(-3)));
  // Run-8: a transfer, send or burn behind them, or on a contract whose balance read fails, is
  // weighed as unknown too: never as nothing to weigh.
  for (const spend of [{ transfer: { amount: "400", recipient: THEM } }, { send: { amount: "400", contract: THEM, msg: "" } }, { burn: { amount: "400" } }]) {
    const hidden = await cosmos.review("choice_signAmino", { chainId: "injective-1", signer: ME, signDoc: amino([...decoys, execute(CW, spend, [])]) });
    assert.ok(rules(hidden).includes("balance_unread"), JSON.stringify(hidden.risk.findings.slice(-3)));
    assert.notEqual(hidden.risk.level, "info");
    const failed = await cosmos.review("choice_signAmino", { chainId: "injective-1", signer: ME, signDoc: amino([execute(decoys[0]!.value.contract, spend, [])]) });
    assert.ok(rules(failed).includes("balance_unread"), JSON.stringify(failed.risk.findings));
    // Read, it is weighed as before.
    const read = await cosmos.review("choice_signAmino", { chainId: "injective-1", signer: ME, signDoc: amino([execute(CW, spend, [])]) });
    assert.ok(rules(read).includes("most_of_balance") && !rules(read).includes("balance_unread"), JSON.stringify(read.risk.findings));
  }
});

// Review: an NFT transfer that also sent coin showed only the coin; the NFT leaving the
// wallet was in the findings alone.
test("an NFT transfer that also sends coin still shows the transfer", async () => {
  const { review } = await evmConnected();
  const meWord = "0".repeat(24) + ME_EVM.slice(2).toLowerCase();
  const collection = "0x5555555555555555555555555555555555555555";
  const r = await review("eth_sendTransaction", [{ from: ME_EVM, to: collection, value: "0x1bc16d674ec80000", data: `0x42842e0e${meWord}${THEM_WORD}${"0".repeat(62)}2a` }]);
  const text = windowText(r);
  assert.match(text, /You send 2 INJ/, text);
  assert.match(text, /Contract call/, text);
  assert.ok(text.toLowerCase().includes(`sends nft #42 to 0x${THEM_WORD.slice(24)}`), text);
});

// F10: the contract-call card named the value INJ on every chain.
test("a contract call's value is in the signing chain's coin", async () => {
  const { review, site } = await evmConnected();
  assert.deepEqual(await site("wallet_switchEthereumChain", [{ chainId: "0x2105" }]), { result: null });
  const r = await review("eth_sendTransaction", [
    { from: ME_EVM, to: "0x4444444444444444444444444444444444444444", value: "0xe35fa931a0000", data: `0x095ea7b3${THEM_WORD}${"0".repeat(64)}` },
  ]);
  const text = windowText(r);
  assert.match(text, /Contract call/);
  assert.match(text, /0\.004 ETH/, text);
  assert.doesNotMatch(text, /INJ/, text);
});

// F11: the simulation list named an unlisted token by its creator's symbol alone.
test("an unlisted token in the simulation says it is unlisted, and where it lives", () => {
  const usdt = "peggy0xdAC17F958D2ee523a2206206994597C13D831ec7";
  const copy = "factory/inj1qqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqe2hm49/usdt";
  const review = {
    digest: "00",
    risk: { level: "info", findings: [] },
    display: { kind: "cosmos_direct", chain: "cosmos:injective-1", signer: ME, memo: "", fee: { amount: [], gas_limit: "0", granter: null, payer: null }, messages: [] },
    tokens: {
      [usdt]: { denom: usdt, symbol: "USDT", name: "Tether", decimals: 6, known: true },
      [copy]: { denom: copy, symbol: "USDT", name: "USDT", decimals: 6, known: false },
    },
    checkedBy: "",
    simulation: {
      ok: true,
      changes: [
        { denom: usdt, amount: "-100000000" },
        { denom: copy, amount: "100000000" },
      ],
    },
  } as unknown as DappReview;
  const items = windowText(review).match(/[−+]100 USDT[^−+]*/g) ?? [];
  assert.equal(items.length, 2, windowText(review));
  assert.doesNotMatch(items[0]!, /Unlisted/);
  assert.match(items[1]!, /Unlisted/);
  assert.match(items[1]!, /factory\//);
});

// F20: the window cut a long host from the end, hiding the domain someone registered.
test("the window shows a long host whole, its registered domain set apart", () => {
  const origin = "https://app.uniswap.org.secure-session-verification-portal-login.evil.example";
  const html = renderToStaticMarkup(createElement(Origin, { origin }));
  assert.equal(html.replace(/<[^>]+>/g, ""), origin.slice("https://".length));
  assert.match(html, /<span class="origin-head">app\.uniswap\.org\.[^<]*<\/span>evil\.example<\/span>$/, html);
});

test("the anti-phishing phrase renders on the wallet's screens", () => {
  const html = renderToStaticMarkup(createElement(Phrase, { phrase: "abandon ability able" }));
  assert.match(html.replace(/<[^>]+>/g, ""), /^Your safety words: abandon ability able\. If they(&#x27;|')re wrong or missing, this isn(&#x27;|')t Choice Wallet\.$/);
  assert.equal(renderToStaticMarkup(createElement(Phrase, { phrase: undefined })), "");
});

// Hardening: a denom a site picks is looked up in the review's token map, where a name like
// "constructor" found Object's own and broke the window.
test("a token named after an object's built-ins renders as an unlisted denom", async () => {
  const { review } = await connected();
  for (const denom of ["constructor", "toString", "hasOwnProperty"]) {
    const send = { type: "cosmos-sdk/MsgSend", value: { amount: [{ amount: "7", denom }], from_address: ME, to_address: THEM } };
    const r = await review("choice_signAmino", { chainId: "injective-1", signer: ME, signDoc: amino([send]) });
    const text = windowText(r);
    assert.match(text, /You send/, text);
    assert.ok(text.includes(denom), text);
  }
});

// Hardening: a site's text kept bidi and zero-width characters, so what the window showed
// could read differently from what is signed.
test("a site's message shows its invisible characters as code points", async () => {
  const evm = await evmConnected();
  const [rlo, zw, lri] = [0x202e, 0x200b, 0x2066].map((c) => String.fromCodePoint(c));
  const text = `Sign in to app.example${rlo}elpmaxe.live${zw}`;
  const r = await evm.review("personal_sign", [`0x${Buffer.from(text).toString("hex")}`, ME_EVM]);
  const shown = windowText(r);
  assert.ok(shown.includes("Sign in to app.example⟨U+202E⟩elpmaxe.live⟨U+200B⟩"), shown);
  assert.ok(!shown.includes(rlo) && !shown.includes(zw));

  const cosmos = await connected();
  const call = await cosmos.review("choice_signAmino", { chainId: "injective-1", signer: ME, signDoc: amino([execute(THEM, { set_note: { note: `pay${lri} me` } }, [])]) });
  const callText = windowText(call);
  assert.ok(callText.includes("pay⟨U+2066⟩ me"), callText);
  assert.ok(!callText.includes(lri));
});

// Review: "Signs as" named the account in use now beside the address the review signs with,
// so after a switch it read "Account B" next to account A's address.
test("the signer's name is the account the review signs as, not the one in use", () => {
  const status = { accounts: [{ name: "Account A", addresses: { "eip155:1776": ME_EVM } }, { name: "Account B", addresses: { "eip155:1776": THEM_EVM } }], active: 1 } as never;
  assert.equal(nameOf(status, { display: { kind: "evm_personal_sign", signer: ME_EVM.toLowerCase() } } as never), "Account A");
  assert.equal(nameOf(status, { display: { kind: "evm_personal_sign", signer: "0x0000000000000000000000000000000000000001" } } as never), undefined);
});

// Run-2 C16: Injective typed data asked on Ethereum (F1's bridged entries) takes effect on
// Injective, so the Network row says Injective, and where the site asked.
test("the network row names Injective for Injective typed data asked on another chain", () => {
  const typed = (chain: string, injective: boolean) => ({ kind: "evm_typed_data", chain, ...(injective ? { injective_tx: { chain_id: "injective-1" } } : {}) });
  assert.equal(networkName(typed("eip155:1", true), "mainnet"), "Injective (asked on Ethereum)");
  // Asked on Injective's own EVM side: just Injective.
  assert.equal(networkName(typed("eip155:1776", true), "mainnet"), "Injective");
  // Other typed data on Ethereum is Ethereum's.
  assert.equal(networkName(typed("eip155:1", false), "mainnet"), "Ethereum");
  // A chain a site added names itself, so its ID goes with the name.
  setAddedChains([{ chainId: 999_999, name: "Ethereum", symbol: "ETH", rpc: ["https://rpc.example"], testnet: false }]);
  try {
    assert.equal(networkName(typed("eip155:999999", true), "mainnet"), "Injective (asked on Ethereum, added chain 999999)");
    // The wallet's own send there (Send's review uses the same name): its ID, and that it
    // was added, not just the name it was given.
    assert.equal(networkName({ kind: "evm_transaction", chain: "eip155:999999", network: { name: "Ethereum", added: true } }, "mainnet"), "Ethereum (added chain 999999)");
    assert.equal(networkName({ kind: "evm_transaction", chain: "eip155:8453", network: { name: "Base", added: false } }, "mainnet"), "Base");
  } finally {
    setAddedChains([]);
  }
});
