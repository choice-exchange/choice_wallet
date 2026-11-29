import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";

import { base58ToBytes, bytesToBase58 } from "../src/encoding.ts";
import { STAKE_PROGRAM, stakeAccountOf, TOKEN_2022_PROGRAM, TOKEN_PROGRAM, tokenAccountOf } from "../src/solana.ts";
import { joinSolanaTransaction, lookupTableAddresses, nonceAccountOf, readSolanaMessage, splitSolanaTransaction } from "../src/solanaWire.ts";

// Messages compiled by @solana/web3.js (the vault's vectors), signed by the "abandon …
// about" phrase's Phantom account 0.
const V = JSON.parse(readFileSync(new URL("../../crates/solana/tests/vectors/messages.json", import.meta.url), "utf8")) as Record<string, string>;
const hex = (h: string) => Uint8Array.from(h.match(/../g) ?? [], (x) => parseInt(x, 16));

test("a legacy message's accounts: its signer first, writable as its header says", () => {
  const m = readSolanaMessage(hex(V["sol_transfer"]!));
  assert.equal(m.version, "legacy");
  assert.equal(m.signers, 1);
  assert.equal(m.keys[0], V["owner"]);
  assert.ok(m.keys.includes(V["other"]!));
  assert.equal(m.writable[0], true);
  assert.equal(m.writable[m.keys.indexOf("11111111111111111111111111111111")], false);
  assert.deepEqual(m.lookups, []);
});

test("a v0 message names its lookup tables and the entries it reads", () => {
  const m = readSolanaMessage(hex(V["v0_table"]!));
  assert.equal(m.version, 0);
  assert.equal(m.lookups.length, 1);
  assert.equal(base58ToBytes(m.lookups[0]!.table).length, 32);
  assert.ok(m.lookups[0]!.writable.length + m.lookups[0]!.readonly.length > 0);
  // Cut short, or with a byte after its end: not a message.
  const bytes = hex(V["v0_table"]!);
  assert.throws(() => readSolanaMessage(bytes.slice(0, bytes.length - 1)), RangeError);
  assert.throws(() => readSolanaMessage(Uint8Array.from([...bytes, 0])), RangeError);
});

test("a transaction splits into its signatures and message, and joins back", () => {
  const message = hex(V["sol_transfer"]!);
  const sig = new Uint8Array(64).fill(7);
  const wire = joinSolanaTransaction([sig], message);
  const { signatures, message: back } = splitSolanaTransaction(wire);
  assert.deepEqual([signatures.length, signatures[0], back], [1, sig, message]);
  // Two signatures for a message one account signs: refused.
  assert.throws(() => splitSolanaTransaction(joinSolanaTransaction([sig, sig], message)), RangeError);
});

test("a lookup table's addresses, and a token account's mint, owner and amount", () => {
  const a = base58ToBytes(V["owner"]!);
  const b = base58ToBytes(V["other"]!);
  const table = new Uint8Array(56 + 64);
  table.set(a, 56);
  table.set(b, 88);
  assert.deepEqual(lookupTableAddresses(table), [V["owner"], V["other"]]);
  assert.throws(() => lookupTableAddresses(table.slice(0, 70)), RangeError);
  const data = new Uint8Array(165);
  data.set(b, 0);
  data.set(a, 32);
  new DataView(data.buffer).setBigUint64(64, 1_500_000n, true);
  assert.deepEqual(tokenAccountOf({ lamports: 2_039_280n, owner: TOKEN_PROGRAM, data }), { mint: bytesToBase58(b), owner: V["owner"], amount: 1_500_000n, delegate: null, delegated: 0n, closeAuthority: null });
  assert.equal(tokenAccountOf({ lamports: 1n, owner: "11111111111111111111111111111111", data }), null);
  // Run-6: read as spl-token's unpackAccount reads it. A Token-2022 account with extensions
  // (type 2 at byte 165) is one; a Token-2022 mint with extensions (type 1), a multisig (355
  // bytes) and anything longer than 165 bytes under the original program aren't.
  const extended = (type: number, length = 200) => {
    const d = new Uint8Array(length);
    d.set(data, 0);
    d[165] = type;
    return d;
  };
  assert.equal(tokenAccountOf({ lamports: 1n, owner: TOKEN_2022_PROGRAM, data: extended(2) })?.amount, 1_500_000n);
  assert.equal(tokenAccountOf({ lamports: 1n, owner: TOKEN_2022_PROGRAM, data: extended(1) }), null);
  assert.equal(tokenAccountOf({ lamports: 1n, owner: TOKEN_2022_PROGRAM, data: extended(2, 355) }), null);
  assert.equal(tokenAccountOf({ lamports: 1n, owner: TOKEN_PROGRAM, data: extended(2) }), null);
  assert.equal(tokenAccountOf({ lamports: 1n, owner: TOKEN_2022_PROGRAM, data })?.amount, 1_500_000n);
});

// Run-2 C3: a stake account's staker, withdrawer and lockup, so a review can tell when they
// change.
test("a stake account's staker, withdrawer and lockup", () => {
  const a = base58ToBytes(V["owner"]!);
  const b = base58ToBytes(V["other"]!);
  const data = new Uint8Array(200);
  const view = new DataView(data.buffer);
  data.set(a, 12);
  data.set(b, 44);
  // Lockup: a time, an epoch, and its custodian.
  view.setBigInt64(76, 1_900_000_000n, true);
  view.setBigUint64(84, 900n, true);
  data.set(b, 92);
  const lockup = { unixTimestamp: 1_900_000_000n, epoch: 900n, custodian: V["other"] };
  for (const state of [1, 2]) {
    view.setUint32(0, state, true);
    assert.deepEqual(stakeAccountOf({ lamports: 1n, owner: STAKE_PROGRAM, data }), { staker: V["owner"], withdrawer: V["other"], lockup });
  }
  // Uninitialized, a rewards pool, another program's account, or too short: none.
  view.setUint32(0, 0, true);
  assert.equal(stakeAccountOf({ lamports: 1n, owner: STAKE_PROGRAM, data }), null);
  view.setUint32(0, 2, true);
  assert.equal(stakeAccountOf({ lamports: 1n, owner: TOKEN_PROGRAM, data }), null);
  assert.equal(stakeAccountOf({ lamports: 1n, owner: STAKE_PROGRAM, data: data.slice(0, 123) }), null);
});

// Run-4: a message's only tie to a cluster is its blockhash, or its durable nonce's value, so
// the reader gives both: the blockhash, and the nonce account its first instruction advances.
test("a message's blockhash, and the durable nonce account it advances", () => {
  const owner = base58ToBytes(V["owner"]!);
  const nonce = new Uint8Array(32).fill(0x4e);
  const system = new Uint8Array(32);
  const blockhash = new Uint8Array(32).fill(0x33);
  /** ME signs; the nonce account is writable; then the System program. */
  const message = (first: number[]) => Uint8Array.from([1, 0, 1, 3, ...owner, ...nonce, ...system, ...blockhash, 1, ...first]);
  const advance = [2, 2, 1, 0, 4, 4, 0, 0, 0];
  let m = readSolanaMessage(message(advance));
  assert.deepEqual([m.blockhash, m.nonceAccount], [bytesToBase58(blockhash), bytesToBase58(nonce)]);
  // A transfer first instead: a plain recent blockhash.
  m = readSolanaMessage(message([2, 2, 0, 1, 12, 2, 0, 0, 0, 1, 0, 0, 0, 0, 0, 0, 0]));
  assert.deepEqual([m.blockhash, m.nonceAccount], [bytesToBase58(blockhash), null]);
  assert.equal(readSolanaMessage(hex(V["sol_transfer"]!)).nonceAccount, null);
  // A nonce account the message doesn't name among its own keys: refused.
  assert.throws(() => readSolanaMessage(message([2, 2, 9, 0, 4, 4, 0, 0, 0])), RangeError);
});

test("a nonce account's authority and value", () => {
  const data = new Uint8Array(80);
  const view = new DataView(data.buffer);
  view.setUint32(0, 1, true);
  view.setUint32(4, 1, true);
  data.set(base58ToBytes(V["owner"]!), 8);
  data.fill(0x33, 40, 72);
  const system = "11111111111111111111111111111111";
  assert.deepEqual(nonceAccountOf(system, data), { authority: V["owner"], nonce: bytesToBase58(new Uint8Array(32).fill(0x33)) });
  // Uninitialized, another program's, or another size: none.
  view.setUint32(4, 0, true);
  assert.equal(nonceAccountOf(system, data), null);
  view.setUint32(4, 1, true);
  assert.equal(nonceAccountOf(TOKEN_PROGRAM, data), null);
  assert.equal(nonceAccountOf(system, data.slice(0, 79)), null);
});
