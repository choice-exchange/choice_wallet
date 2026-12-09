// The review's reading of a decode: sends, conversions, and everything else. Message shapes
// as the vault decodes them (crates/cosmos `Msg`, `ContractCall`).

import assert from "node:assert/strict";
import { test } from "node:test";

import type { CosmosDisplay } from "../src/protocol.ts";
import { attached, movesByRoute, shown } from "../src/review.ts";

// The BIP-39 test phrase's account and the EIP-155 example key's (both published).
const ME = "inj1npvwllfr9dqr8erajqqr6s0vxnk2ak55re90dz";
const THEM = "inj1nk9x9ajk4rgkzhqjjn7hr6w0k0jg2kj0knl55v";
// SHROOM's CW20 and the mainnet CW20 adapter (published contracts).
const CW = "inj1300xcg9naqy00fujsr9r8alwk7dh65uqu87xm8";
const ADAPTER = "inj14ejqjyq8um4p3xfqj74yld5waqljf88f9eneuk";
const BANK = `factory/${ADAPTER}/${CW}`;

const tx = (messages: CosmosDisplay["messages"]): CosmosDisplay => ({
  kind: "cosmos_direct",
  chain: "cosmos:injective-1",
  signer: ME,
  memo: "",
  fee: { amount: [{ denom: "inj", amount: "100" }], gas_limit: "200000", granter: null, payer: null },
  messages,
});
const exec = (contract: string, call: Record<string, unknown>, funds: { denom: string; amount: string }[] = []) => ({
  type: "execute_contract",
  sender: ME,
  contract,
  funds,
  json: "{}",
  call,
});

test("a bank send and a CW20 transfer are both sends", () => {
  const v = shown(tx([{ type: "bank_send", from: ME, to: THEM, amount: [{ denom: "inj", amount: "5" }] }, exec(CW, { type: "cw20_transfer", recipient: THEM, amount: "7" })]), "mainnet");
  assert.deepEqual(v.sends, [
    { coins: [{ denom: "inj", amount: "5" }], to: THEM },
    { coins: [{ denom: `cw20:${CW}`, amount: "7" }], to: THEM },
  ]);
  assert.deepEqual(v.converts, []);
  assert.deepEqual(v.others, []);
  assert.deepEqual(v.fee, [{ denom: "inj", amount: "100" }]);
});

test("adapter conversions, both ways, only through this network's adapter", () => {
  const toBank = shown(tx([exec(CW, { type: "cw20_send", contract: ADAPTER, amount: "9", msg: "" })]), "mainnet");
  assert.deepEqual(toBank.converts, [{ from: { denom: `cw20:${CW}`, amount: "9" }, to: { denom: BANK, amount: "9" }, recipient: ME }]);
  assert.deepEqual(toBank.sends, []);

  const back = shown(tx([exec(ADAPTER, { type: "adapter_redeem", recipient: null }, [{ denom: BANK, amount: "4" }])]), "mainnet");
  assert.deepEqual(back.converts, [{ from: { denom: BANK, amount: "4" }, to: { denom: `cw20:${CW}`, amount: "4" }, recipient: ME }]);
  const elsewhere = shown(tx([exec(ADAPTER, { type: "adapter_redeem", recipient: THEM }, [{ denom: BANK, amount: "4" }])]), "mainnet");
  assert.equal(elsewhere.converts[0]?.recipient, THEM);

  // The same shapes anywhere else are contract calls: a CW20 sent to another contract, with
  // a message for it, or the adapter of another network.
  for (const [d, net] of [
    [tx([exec(CW, { type: "cw20_send", contract: THEM, amount: "9", msg: "" })]), "mainnet"],
    [tx([exec(CW, { type: "cw20_send", contract: ADAPTER, amount: "9", msg: "eyJ4Ijp7fX0=" })]), "mainnet"],
    [tx([exec(CW, { type: "cw20_send", contract: ADAPTER, amount: "9", msg: "" })]), "testnet"],
    [tx([exec(ADAPTER, { type: "adapter_redeem", recipient: null }, [{ denom: "inj", amount: "4" }])]), "mainnet"],
  ] as const) {
    const v = shown(d, net);
    assert.deepEqual(v.converts, [], JSON.stringify(d.messages));
    assert.equal(v.others.length, 1);
    assert.match(v.others[0]!, /^Contract call to inj1/);
  }
});

test("anything else is named, never dropped", () => {
  const v = shown(tx([exec(CW, { type: "other" }), { type: "authz_grant", granter: ME, grantee: THEM }]), "mainnet");
  assert.deepEqual(v.others, [`Contract call to ${CW}`, "authz_grant"]);
});

test("EVM: the fee is gas limit × max fee, an ERC20 transfer is a send", () => {
  const v = shown(
    {
      kind: "evm_transaction",
      chain: "eip155:1776",
      from: "0x9858EfFD232B4033E47d90003D41EC34EcaEda94",
      to: "0xb0D94f200998997cf8175Ae7ddF039927A8B3EF4",
      value: "0",
      nonce: "3",
      gas_limit: "55892",
      max_fee_per_gas: "160000000",
      max_priority_fee_per_gas: "0",
      max_gas_cost: "8942720000000",
      data: "0x",
      call: { type: "erc20_transfer", to: "0x9d8A62f656a8d1615C1294fd71e9CFb3E4855A4F", amount: "250" },
    },
    "mainnet",
  );
  assert.deepEqual(v.sends, [{ coins: [{ denom: "evm:0xb0d94f200998997cf8175ae7ddf039927a8b3ef4", amount: "250" }], to: "0x9d8A62f656a8d1615C1294fd71e9CFb3E4855A4F" }]);
  assert.deepEqual(v.fee, [{ denom: "inj", amount: "8942720000000" }]);
  assert.equal(v.evm, true);
});

test("staking: the signer's own actions are staking lines; someone else's are named", () => {
  const A = "injvaloper1qyqszqgpqyqszqgpqyqszqgpqyqszqgp0url7q";
  const B = "injvaloper1qgpqyqszqgpqyqszqgpqyqszqgpqyqsz7c964k";
  const coin = { denom: "inj", amount: "5" };
  const v = shown(
    tx([
      { type: "delegate", delegator: ME, validator: A, amount: coin },
      { type: "redelegate", delegator: ME, from_validator: A, to_validator: B, amount: coin },
      { type: "withdraw_rewards", delegator: ME, validator: B },
      { type: "undelegate", delegator: THEM, validator: A, amount: coin },
    ]),
    "mainnet",
  );
  assert.deepEqual(v.stakes, [
    { kind: "stake", validator: A, amount: coin },
    { kind: "move", validator: A, to: B, amount: coin },
    { kind: "claim", validator: B },
  ]);
  assert.deepEqual(v.others, ["undelegate"]);
});

test("revokes: grants, fee allowances, the rewards address and allowances taken back", () => {
  const v = shown(
    tx([
      { type: "authz_revoke", granter: ME, grantee: THEM, msg_type_url: "/cosmos.bank.v1beta1.MsgSend" },
      { type: "fee_revoke", granter: ME, grantee: THEM },
      { type: "set_withdraw_address", delegator: ME, withdraw_address: ME },
      exec(CW, { type: "cw20_decrease_allowance", spender: THEM, amount: "5" }),
      // A decrease that also sets when the rest ends is not a revoke (it can extend it).
      exec(CW, { type: "cw20_decrease_allowance", spender: THEM, amount: "1", expires: '{"never":{}}' }),
      // Pointing rewards elsewhere is not a revoke.
      { type: "set_withdraw_address", delegator: ME, withdraw_address: THEM },
    ]),
    "mainnet",
  );
  assert.deepEqual(v.revokes, [
    { kind: "grant", grantee: THEM, msgTypeUrl: "/cosmos.bank.v1beta1.MsgSend" },
    { kind: "fee", grantee: THEM },
    { kind: "rewards" },
    { kind: "allowance", token: `cw20:${CW}`, spender: THEM },
  ]);
  // Rewards sent somewhere else aren't a revoke: named in full, never dropped.
  assert.deepEqual(v.others, [`Contract call to ${CW}`, `Staking rewards go to ${THEM} from now on`]);
  const spender = "4444444444444444444444444444444444444444";
  const evm = shown(
    {
      kind: "evm_transaction",
      chain: "eip155:1776",
      from: "0x9858EfFD232B4033E47d90003D41EC34EcaEda94",
      to: "0xb0d94f200998997cf8175ae7ddf039927a8b3ef4",
      value: "0",
      data: `0x095ea7b3${spender.padStart(64, "0")}${"0".repeat(64)}`,
      call: { type: "contract", selector: "0x095ea7b3" },
      max_gas_cost: "1",
    } as never,
    "mainnet",
  );
  assert.deepEqual(evm.revokes, [{ kind: "allowance", token: "evm:0xb0d94f200998997cf8175ae7ddf039927a8b3ef4", spender: `0x${spender}` }]);
});

// F9: the review named the picked token whatever contract the swap's calldata held, so an
// LCD that lied about a token's ERC20 pair changed what was bought without the review saying.
test("a swap names the picked token only when the decoded contract is the one it is bound to", () => {
  const USDT = "peggy0xdAC17F958D2ee523a2206206994597C13D831ec7";
  const swap = (tokenOut: string) =>
    shown(
      {
        kind: "evm_transaction",
        chain: "eip155:1776",
        from: "0x9858EfFD232B4033E47d90003D41EC34EcaEda94",
        to: "0xa705d0D5f549Af25024038dc575E3074B9Bd37c9",
        value: "1000000000000000000",
        nonce: "0",
        gas_limit: "300000",
        max_fee_per_gas: "160000000",
        max_priority_fee_per_gas: "0",
        max_gas_cost: "48000000000000",
        data: "0x",
        call: {
          type: "swap",
          executor: "aggregator",
          token_in: "0x0000000000000000000000000000000000000000",
          token_out: tokenOut,
          amount_in: "1000000000000000000",
          minimum_out: "8145811",
          recipient: "0x9858EfFD232B4033E47d90003D41EC34EcaEda94",
          deadline: null,
          fee_bps: 0,
          fee_recipient: null,
          venues: [],
          permit: null,
        },
      },
      "mainnet",
      { from: "inj", to: USDT },
    ).swaps[0]!;
  // USDT's pinned pair: shown as USDT, the native input as INJ, and no extra send.
  const real = swap("0x88f7F2b685F9692caf8c478f5BADF09eE9B1Cc13");
  assert.equal(real.minimum.denom, USDT);
  assert.equal(real.from.denom, "inj");
  // Any other contract is shown as itself.
  assert.equal(swap("0x5555555555555555555555555555555555555555").minimum.denom, "evm:0x5555555555555555555555555555555555555555");
});

// Run-2 C4: an unlisted bank denom has no pinned pair, so its ERC20 comes from an LCD. The
// review never names the picked denom for it: it shows the contract the calldata trades.
test("a swap of an unlisted denom shows the contract traded, never the picked denom", () => {
  const SHROOM = "factory/inj14ejqjyq8um4p3xfqj74yld5waqljf88f9eneuk/inj1300xcg9naqy00fujsr9r8alwk7dh65uqu87xm8";
  const out = (tokenOut: string) =>
    shown(
      {
        kind: "evm_transaction",
        chain: "eip155:1776",
        from: "0x9858EfFD232B4033E47d90003D41EC34EcaEda94",
        to: "0xa705d0D5f549Af25024038dc575E3074B9Bd37c9",
        value: "1000000000000000000",
        nonce: "0",
        gas_limit: "300000",
        max_fee_per_gas: "160000000",
        max_priority_fee_per_gas: "0",
        max_gas_cost: "48000000000000",
        data: "0x",
        call: {
          type: "swap",
          executor: "aggregator",
          token_in: "0x0000000000000000000000000000000000000000",
          token_out: tokenOut,
          amount_in: "1000000000000000000",
          minimum_out: "1",
          recipient: "0x9858EfFD232B4033E47d90003D41EC34EcaEda94",
          deadline: null,
          fee_bps: 0,
          fee_recipient: null,
          venues: [],
          permit: null,
        },
      },
      "mainnet",
      { from: "inj", to: SHROOM },
    ).swaps[0]!.minimum.denom;
  for (const c of ["0x3333333333333333333333333333333333333333", "0x5555555555555555555555555555555555555555"]) {
    assert.equal(out(c), `evm:${c}`);
  }
});

// A bridge step on another EVM chain names its USDC by the wallet's key for it, when the
// contract is that chain's USDC; any other contract is shown as itself.
test("a bridge step on Base shows Base's USDC as the picked key", () => {
  const BASE_USDC = "0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913";
  const approve = (token: string) =>
    shown(
      {
        kind: "evm_transaction",
        chain: "eip155:8453",
        from: "0x9858EfFD232B4033E47d90003D41EC34EcaEda94",
        to: token,
        value: "0",
        data: "0x",
        // CCTP's TokenMessenger (published).
        call: { type: "approve", spender: "0x28b5a0e9C621a5BadaA536219b3a228C8168cf5d", amount: "25000000" },
        max_gas_cost: "1",
      } as never,
      "mainnet",
      { from: "usdc:eip155:8453", to: "erc20:0x0000000000000000000000000000000000000001" },
    ).approvals[0]!.token;
  assert.equal(approve(BASE_USDC), "usdc:eip155:8453");
  assert.equal(approve("0x5555555555555555555555555555555555555555"), "evm:0x5555555555555555555555555555555555555555");
});

// Run-2 C2 follow-up: a simulated delegate's card replaces only the instruction's card for the
// same token account; another account's approval, or another simulated delegate, stays.
test("Solana approval cards: one per token account", () => {
  // Placeholders: the review reads these as names, never as keys.
  const SIGNER = "signer";
  const SPENDER = "delegate";
  // USDC's mint (published).
  const MINT = "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v";
  const X = "token-account-x";
  const Y = "token-account-y";
  const approve = (source: string, amount: string) => ({ program: "TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA", program_name: "Token", type: "token_approve" as const, source, delegate: SPENDER, owner: SIGNER, amount, mint: MINT, decimals: 6 });
  const display = (instructions: unknown[]) =>
    ({
      kind: "solana_transaction",
      chain: "solana:5eykt4UsFv8P8NJdTREpY1vzqKqZKvdp",
      signer: SIGNER,
      fee_payer: SIGNER,
      signers: [SIGNER],
      version: "legacy",
      fee: { base: "5000", priority: "0", total: "5000", unit_limit: null, unit_price: null },
      durable_nonce: false,
      lookup_tables: [],
      instructions,
    }) as never;
  const simulated = (account: string, amount: string) => ({ rule: "solana_delegate", level: "amber" as const, message: "", params: { account, to: SPENDER, token: MINT, amount, simulated: true } });
  const cards = (instructions: unknown[], findings: ReturnType<typeof simulated>[]) => shown(display(instructions), "mainnet", undefined, findings).approvals.map((a) => a.amount);
  // Same account: the simulated allowance replaces the instruction's.
  assert.deepEqual(cards([approve(X, "1")], [simulated(X, "4999999")]), ["4999999"]);
  // Another account's approval stays beside it.
  assert.deepEqual(cards([approve(X, "1")], [simulated(Y, "4999999")]), ["1", "4999999"]);
  // Two simulated delegates, two accounts: both shown.
  assert.deepEqual(cards([], [simulated(X, "7"), simulated(Y, "8")]), ["7", "8"]);
});

test("a derivative market order from the signer's own trading account is a trade; a close has no margin", () => {
  const MARKET = `0x${"79".repeat(32)}`;
  const SUB = `0x9858effd232b4033e47d90003d41ec34ecaeda94${"2".padStart(24, "0")}`;
  const order = (sender: string, margin: string) => ({ type: "derivative_market_order", sender, market_id: MARKET, subaccount_id: SUB, fee_recipient: sender, side: "sell", atomic: false, price: "5.9", quantity: "3.5", margin, cid: "" });
  const v = shown(tx([order(ME, "0"), order(ME, "12.5")]), "mainnet");
  assert.deepEqual(v.trades, [
    { marketId: MARKET, side: "sell", price: "5.9", quantity: "3.5", margin: "0", reduce: true, nonce: 2 },
    { marketId: MARKET, side: "sell", price: "5.9", quantity: "3.5", margin: "12.5", reduce: false, nonce: 2 },
  ]);
  assert.deepEqual(v.others, []);
  // Signed by someone else (as `MsgExec` would run it): named, not carded as this account's.
  assert.deepEqual(shown(tx([order(THEM, "1")]), "mainnet").others, ["derivative_market_order"]);
});

test("a contract call's attached funds read in whole tokens", () => {
  const inj = { denom: "inj", symbol: "INJ", name: "Injective", decimals: 18, known: true };
  assert.equal(attached({ denom: "inj", amount: "100000000000000" }, inj), "0.0001 INJ");
  // A symbol the wallet doesn't list is its creator's: the denom goes beside it.
  const fake = { denom: "factory/inj1x/usdt", symbol: "USDT", name: "USDT", decimals: 6, known: false };
  assert.match(attached({ denom: "factory/inj1x/usdt", amount: "2500000" }, fake), /^2\.5 USDT \(.+\)$/);
  // Decimals unknown: base units, as sent.
  assert.equal(attached({ denom: "inj", amount: "7" }, undefined), "7 inj");
});

test("moves between the balance and the signer's own trading accounts; into another's is a send", () => {
  // ME's 20 bytes, then the trading account's number.
  const mine = (n: number) => `0x9858effd232b4033e47d90003d41ec34ecaeda94${n.toString(16).padStart(24, "0")}`;
  const theirs = `0x${"ab".repeat(20)}${"1".padStart(24, "0")}`;
  const usdt = { denom: "peggy0xdAC17F958D2ee523a2206206994597C13D831ec7", amount: "5000000" };
  const v = shown(
    tx([
      { type: "exchange_deposit", sender: ME, subaccount_id: mine(2), amount: usdt },
      { type: "subaccount_transfer", sender: ME, source_subaccount_id: mine(2), destination_subaccount_id: mine(3), amount: usdt },
      { type: "exchange_withdraw", sender: ME, subaccount_id: mine(3), amount: usdt },
      { type: "exchange_withdraw", sender: ME, subaccount_id: mine(3), amount: { denom: "inj", amount: "7" } },
      { type: "exchange_deposit", sender: ME, subaccount_id: theirs, amount: usdt },
    ]),
    "mainnet",
  );
  assert.deepEqual(v.moves, [
    { from: null, to: 2, coin: usdt },
    { from: 2, to: 3, coin: usdt },
    { from: 3, to: null, coin: usdt },
    { from: 3, to: null, coin: { denom: "inj", amount: "7" } },
  ]);
  assert.deepEqual(v.sends, [{ coins: [usdt], to: theirs }]);
  assert.deepEqual(v.others, []);
  assert.deepEqual(movesByRoute(v.moves), [
    { from: null, to: 2, coins: [usdt] },
    { from: 2, to: 3, coins: [usdt] },
    { from: 3, to: null, coins: [usdt, { denom: "inj", amount: "7" }] },
  ]);
  // A transfer naming another's account isn't read as a move.
  const odd = shown(tx([{ type: "subaccount_transfer", sender: ME, source_subaccount_id: mine(2), destination_subaccount_id: theirs, amount: usdt }]), "mainnet");
  assert.deepEqual(odd.moves, []);
});

test("a position decrease reads as a position card: its minimums and who gets paid, nothing sent", () => {
  const v = shown(
    {
      kind: "evm_transaction",
      chain: "eip155:1776",
      from: "0x9858EfFD232B4033E47d90003D41EC34EcaEda94",
      to: "0x97Bd3c29ad3826bcA9f548847f3734B10751841F",
      value: "0",
      data: "0xdd46508f",
      call: {
        type: "cl_decrease",
        token_id: "77",
        liquidity: "287319693021",
        amount0_min: "123",
        amount1_min: "456",
        currency0: "0x0000000088827d2d103ee2d9A6b781773AE03FfB",
        currency1: "0xa00C59fF5a080D2b954d0c75e46E22a0c371235a",
        recipient: "0x9858EfFD232B4033E47d90003D41EC34EcaEda94",
        deadline: "1893456000",
      },
      max_gas_cost: "1",
    } as never,
    "mainnet",
  );
  assert.deepEqual(v.positions, [
    { kind: "decrease", id: "77", liquidity: "287319693021", currency0: "0x0000000088827d2d103ee2d9A6b781773AE03FfB", currency1: "0xa00C59fF5a080D2b954d0c75e46E22a0c371235a", min0: "123", min1: "456", recipient: "0x9858EfFD232B4033E47d90003D41EC34EcaEda94" },
  ]);
  assert.deepEqual([v.sends, v.others], [[], []]);
});

test("a position increase reads as an add: its caps, nothing sent", () => {
  const v = shown(
    {
      kind: "evm_transaction",
      chain: "eip155:1776",
      from: "0x9858EfFD232B4033E47d90003D41EC34EcaEda94",
      to: "0x97Bd3c29ad3826bcA9f548847f3734B10751841F",
      value: "0",
      data: "0xdd46508f",
      call: { type: "cl_increase", token_id: "77", liquidity: "1000", amount0_max: "5", amount1_max: "7", currency0: "0x0000000088827d2d103ee2d9A6b781773AE03FfB", currency1: "0xa00C59fF5a080D2b954d0c75e46E22a0c371235a", deadline: "1893456000" },
      max_gas_cost: "1",
    } as never,
    "mainnet",
  );
  assert.deepEqual(v.positions, [{ kind: "increase", id: "77", liquidity: "1000", currency0: "0x0000000088827d2d103ee2d9A6b781773AE03FfB", currency1: "0xa00C59fF5a080D2b954d0c75e46E22a0c371235a", max0: "5", max1: "7" }]);
  assert.deepEqual([v.sends, v.others], [[], []]);
});
