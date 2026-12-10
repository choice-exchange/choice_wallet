// Liquidity in Choice's EVM pools (PancakeSwap Infinity): position #77 as the chain answered for
// it on 2026-12-07, a WINJ/USDC pool at 0.05% over the full range.

import assert from "node:assert/strict";
import { test } from "node:test";

import { keccak_256 } from "@noble/hashes/sha3.js";

import { clPosition, clPositions, feeGrowthInside, feesOwed, increasedId, MAX_CL_POSITIONS } from "../src/clpositions.ts";
import { EvmRpc } from "../src/evm.ts";
import { EvmIndex } from "../src/evmindex.ts";
import { NETWORKS } from "../src/networks.ts";
import type { Fetch } from "../src/pool.ts";

const PM = "0x97bd3c29ad3826bca9f548847f3734b10751841f";
const POOLS = "0x6a4085bb379e5213df84dc2dd52562559602b029";
const ME = "0x585a878654400cc35c9fe533599194a43dcb4a89";
const POOL_ID = "a9c3b5cdba02b890cd779c9c2a3dde6a9b07639b851c42de1823994dd3d1dfb6";
const json = (body: unknown) => new Response(JSON.stringify(body), { status: 200, headers: { "content-type": "application/json" } });
const w = (hex: string) => hex.replace(/^0x/, "").padStart(64, "0");
const neg = (n: number) => (BigInt.asUintN(256, BigInt(n))).toString(16);

const POSITION_77 = [
  "0x0000000088827d2d103ee2d9a6b781773ae03ffb", "0xa00c59ff5a080d2b954d0c75e46e22a0c371235a", "0", POOLS, "1f4", "a0000",
  neg(-887270), "d89e6", "85cb2d2dbb", "8cf1d977d0546fdef7bd722e5690be8c7b2", "4a6b98ad17cbf792dc423cadb5", "0",
].map(w).join("");
const SLOT0 = ["26cbcccce5db17b11ec5", neg(-259558), "0", "1f4"].map(w).join("");
const GROWTH = ["f7cef57a4c706fe49877e4fa88d16b4e695", "77ade68bfad24a2e4ebb6054fb"].map(w).join("");
const TICK = (net: string) => ["3e82fad563aa3", net, "0", "0"].map(w).join("");

const EMPTY_77 = POSITION_77.slice(0, 64 * 8) + w("0") + POSITION_77.slice(64 * 9);
const minted = (tokenID: string, contractAddress = PM) => ({ contractAddress, tokenID, to: ME, from: "0x0000000000000000000000000000000000000000" });

type Req = { id: number; method: string; params: [{ to: string; data: string }] };
type Answer = { result: string } | { error: { code: number; message: string } };
/** The chain as it answered for #77; `o` changes which transfers the index gives, each ID's
 *  `ownerOf` and `positions` answers, and whether the index answers at all. */
function chain(calls: string[], o: { transfers?: unknown[]; indexDown?: boolean; ownerOf?: (id: bigint) => Answer; position?: (id: bigint) => string; pool?: string } = {}) {
  const ownerOf = o.ownerOf ?? ((id) => ({ result: `0x${w(id === 77n ? ME : "0x2222222222222222222222222222222222222222")}` }));
  const position = o.position ?? ((id) => (id === 77n ? `0x${POSITION_77}` : "0x"));
  const fetch: Fetch = async (input, init) => {
    const url = new URL(String(input));
    if (url.host === "index.example") {
      if (o.indexDown) return new Response("busy", { status: 503 });
      return json({ status: "1", result: o.transfers ?? [minted("77"), minted("90"), minted("77", "0x1111111111111111111111111111111111111111")] });
    }
    const body = JSON.parse(String(init?.body)) as Req | Req[];
    const answer = (r: Req) => {
      if (r.method === "eth_chainId") return { jsonrpc: "2.0", id: r.id, result: "0x6f0" };
      const { to, data: d } = r.params[0];
      calls.push(`${to.toLowerCase()} ${d.slice(0, 10)}`);
      const id = d.length >= 74 ? BigInt(`0x${d.slice(10, 74)}`) : -1n;
      let result = "0x";
      if (d.startsWith("0x6352211e")) return { jsonrpc: "2.0", id: r.id, ...ownerOf(id) };
      else if (d.startsWith("0x99fbab88")) result = position(id);
      else if (to.toLowerCase() === POOLS && d.slice(10, 74) === (o.pool ?? POOL_ID)) {
        if (d.startsWith("0xc815641c")) result = `0x${SLOT0}`;
        else if (d.startsWith("0x9ec538c8")) result = `0x${GROWTH}`;
        else if (d.startsWith("0x5aa208a4")) result = `0x${TICK(d.slice(74) === w(neg(-887270)) ? "3e82fad563aa3" : neg(-1))}`;
      }
      return { jsonrpc: "2.0", id: r.id, result };
    };
    return json(Array.isArray(body) ? body.map(answer) : answer(body));
  };
  return { rpc: new EvmRpc(NETWORKS.mainnet, ["https://rpc.example"], fetch, 1000), index: new EvmIndex(["https://index.example"], fetch, 1000) };
}

test("a held position in Choice's EVM pools: its pool, amounts and fees owed", async () => {
  const calls: string[] = [];
  const { rpc, index } = chain(calls);
  const named = (a: string) => (a === "0x0000000000000000000000000000000000000000" ? "inj" : `erc20:${a}`);
  const seen: { incomplete?: boolean } = {};
  const found = await clPositions(rpc, index, PM, ME, keccak_256, named, seen);
  assert.deepEqual(found, [
    {
      id: "77",
      pool: `0x${POOL_ID}`,
      token0: "erc20:0x0000000088827d2d103ee2d9a6b781773ae03ffb",
      token1: "erc20:0xa00c59ff5a080d2b954d0c75e46e22a0c371235a",
      tickLower: -887270,
      tickUpper: 887270,
      liquidity: 574639386043n,
      owed0: 982529534809293n,
      owed1: 6055n,
      sqrtPrice: 183209372818817701453509n,
      amount0: 248500510448970144n,
      amount1: 1328811n,
      inRange: true,
      fee: 500,
      tickSpacing: 10,
      currency0: "0x0000000088827d2d103ee2d9a6b781773ae03ffb",
      currency1: "0xa00c59ff5a080d2b954d0c75e46e22a0c371235a",
    },
  ]);
  // #90 isn't held any more, and the other contract's #77 isn't a position: neither is read.
  assert.equal(calls.filter((c) => c.endsWith("0x99fbab88")).length, 1);
  assert.ok(!calls.some((c) => c.startsWith("0x1111")));
  // Everything was read: nothing is said to be missing.
  assert.equal(seen.incomplete, undefined);
});

test("one position, read fresh: held with liquidity, or null", async () => {
  const calls: string[] = [];
  const { rpc } = chain(calls);
  const p = await clPosition(rpc, PM, ME, "77", keccak_256, String);
  assert.equal(p?.liquidity, 574639386043n);
  assert.equal(p?.currency1, "0xa00c59ff5a080d2b954d0c75e46e22a0c371235a");
  // Another's (#90), emptied, burned, or not an ID: null.
  assert.equal(await clPosition(rpc, PM, ME, "90", keccak_256, String), null);
  const empty = chain([], { position: () => `0x${EMPTY_77}` });
  assert.equal(await clPosition(empty.rpc, PM, ME, "77", keccak_256, String), null);
  const burned = chain([], { ownerOf: () => ({ error: { code: 3, message: "execution reverted" } }) });
  assert.equal(await clPosition(burned.rpc, PM, ME, "77", keccak_256, String), null);
  assert.equal(await clPosition(rpc, PM, ME, "7x", keccak_256, String), null);
  // A manager that won't describe it, or an owner read that fails otherwise: thrown.
  const blank = chain([], { position: () => "0x" });
  await assert.rejects(clPosition(blank.rpc, PM, ME, "77", keccak_256, String));
  const refused = chain([], { ownerOf: () => ({ error: { code: -32000, message: "out of gas" } }) });
  await assert.rejects(clPosition(refused.rpc, PM, ME, "77", keccak_256, String));
});

// Run-8: the manager takes any pool key, so anyone can open a pool run by their own hook and
// mint a position in it to this account. One keyed to a hook not Choice's (or with hook bits set
// and no hook) is marked with the hook; one keyed to Choice's own is its pool.
test("a position in a pool run by a hook outside Choice's is marked with the hook", async () => {
  const hook = "0x5555555555555555555555555555555555555555";
  const keyed = (hooks: string, parameters: string) => {
    const words = POSITION_77.match(/.{64}/g)!;
    words[2] = w(hooks);
    words[5] = w(parameters);
    const key = Uint8Array.from(words.slice(0, 6).join("").match(/../g)!, (h) => parseInt(h, 16));
    const pool = Array.from(keccak_256(key), (b) => b.toString(16).padStart(2, "0")).join("");
    return chain([], { position: (id) => (id === 77n ? `0x${words.join("")}` : "0x"), pool });
  };
  const ours = NETWORKS.mainnet.choice.clHooks;
  const theirs = keyed(hook, "a0055");
  assert.equal((await clPosition(theirs.rpc, PM, ME, "77", keccak_256, String, ours))?.hooks, hook);
  const found = await clPositions(theirs.rpc, theirs.index, PM, ME, keccak_256, String, {}, ours);
  assert.deepEqual(found.map((p) => [p.id, p.hooks]), [["77", hook]]);
  const bitsOnly = keyed("0", "a0055");
  assert.equal((await clPosition(bitsOnly.rpc, PM, ME, "77", keccak_256, String, ours))?.hooks, "0x0000000000000000000000000000000000000000");
  // Choice's own launch fee hook, and no hook at all: Choice's pools.
  const launch = keyed(ours[0]!, "a0055");
  const p = await clPosition(launch.rpc, PM, ME, "77", keccak_256, String, ours);
  assert.ok(p && p.hooks === undefined);
  assert.equal((await clPosition(chain([]).rpc, PM, ME, "77", keccak_256, String, ours))?.hooks, undefined);
});

test("an index that doesn't answer: no positions, said to be incomplete", async () => {
  const calls: string[] = [];
  const { rpc, index } = chain(calls, { indexDown: true });
  const seen: { incomplete?: boolean } = {};
  assert.deepEqual(await clPositions(rpc, index, PM, ME, keccak_256, String, seen), []);
  assert.equal(seen.incomplete, true);
  assert.deepEqual(calls, []);
});

test("a token ID written two ways is asked about once", async () => {
  const calls: string[] = [];
  const { rpc, index } = chain(calls, { transfers: [minted("77"), minted("077"), minted("0077")] });
  const found = await clPositions(rpc, index, PM, ME, keccak_256, String);
  assert.deepEqual(found.map((p) => p.id), ["77"]);
  assert.equal(calls.filter((c) => c.endsWith("0x6352211e")).length, 1);
});

test("a burned position isn't missing; a position or pool the chain won't describe is", async () => {
  const seen: { incomplete?: boolean } = {};
  // #90's NFT is burned (`ownerOf` reverts): not held, and nothing is missing.
  const burned = chain([], { ownerOf: (id) => (id === 77n ? { result: `0x${w(ME)}` } : { error: { code: 3, message: "execution reverted" } }) });
  assert.deepEqual((await clPositions(burned.rpc, burned.index, PM, ME, keccak_256, String, seen)).map((p) => p.id), ["77"]);
  assert.equal(seen.incomplete, undefined);
  // `ownerOf` refused for another reason: unknown, so possibly missing.
  const refused = chain([], { ownerOf: (id) => (id === 77n ? { result: `0x${w(ME)}` } : { error: { code: -32000, message: "out of gas" } }) });
  const s2: { incomplete?: boolean } = {};
  assert.deepEqual((await clPositions(refused.rpc, refused.index, PM, ME, keccak_256, String, s2)).map((p) => p.id), ["77"]);
  assert.equal(s2.incomplete, true);
  // Held, but `positions` gives nothing.
  const blank = chain([], { position: () => "0x" });
  const s3: { incomplete?: boolean } = {};
  assert.deepEqual(await clPositions(blank.rpc, blank.index, PM, ME, keccak_256, String, s3), []);
  assert.equal(s3.incomplete, true);
  // Described, but its pool gives no price.
  const unpriced = chain([], { position: (id) => (id === 77n ? `0x${POSITION_77.slice(0, 64 * 3)}${w("0x4444444444444444444444444444444444444444")}${POSITION_77.slice(64 * 4)}` : "0x") });
  const s4: { incomplete?: boolean } = {};
  assert.deepEqual(await clPositions(unpriced.rpc, unpriced.index, PM, ME, keccak_256, String, s4), []);
  assert.equal(s4.incomplete, true);
});

test("the cap counts positions with liquidity: empty ones don't crowd them out", async () => {
  // Newest first: ten emptied positions, then 60 with liquidity, all held.
  const ids = Array.from({ length: 70 }, (_, i) => 1000 - i);
  const { rpc, index } = chain([], {
    transfers: ids.map((id) => minted(String(id))),
    ownerOf: () => ({ result: `0x${w(ME)}` }),
    position: (id) => `0x${id > 990n ? EMPTY_77 : POSITION_77}`,
  });
  const seen: { incomplete?: boolean } = {};
  const found = await clPositions(rpc, index, PM, ME, keccak_256, String, seen);
  assert.equal(found.length, MAX_CL_POSITIONS);
  assert.deepEqual(found.map((p) => p.id), ids.slice(10, 10 + MAX_CL_POSITIONS).map(String));
  // Ten more have liquidity: they're left out, and that's said.
  assert.equal(seen.incomplete, true);
  // Emptied ones alone: none, and nothing missing.
  const empty = chain([], { position: (id) => (id === 77n ? `0x${EMPTY_77}` : "0x") });
  const s2: { incomplete?: boolean } = {};
  assert.deepEqual(await clPositions(empty.rpc, empty.index, PM, ME, keccak_256, String, s2), []);
  assert.equal(s2.incomplete, undefined);
});

test("no index, or nothing from the manager: no positions, no reads", async () => {
  const calls: string[] = [];
  const { rpc, index } = chain(calls);
  assert.deepEqual(await clPositions(rpc, null, PM, ME, keccak_256, String), []);
  assert.deepEqual(await clPositions(rpc, index, "0x3333333333333333333333333333333333333333", ME, keccak_256, String), []);
  assert.deepEqual(calls, []);
});

test("fees owed: growth inside the range, wrapping as Uniswap v3's does", () => {
  const Q128 = 1n << 128n;
  // In range: the global growth less what lies outside each tick.
  assert.equal(feeGrowthInside(0, -10, 10, 100n, 20n, 30n), 50n);
  // Below the range and above it: each tick's outside is then on the range's side.
  assert.equal(feeGrowthInside(-20, -10, 10, 100n, 70n, 30n), 40n);
  assert.equal(feeGrowthInside(20, -10, 10, 100n, 20n, 70n), 50n);
  // Growth wraps past 2^256: the difference still counts.
  assert.equal(feesOwed(2n, 5n * Q128, (1n << 256n) - Q128), 12n);
  assert.equal(feesOwed(10n, 3n * Q128, 3n * Q128), 0n);
});

// Run-8: a site's add names the position it pays into; the host asks who holds it.
test("the position a modifyLiquidities add pays into", () => {
  // [INCREASE #77, CLOSE_CURRENCY WINJ, CLOSE_CURRENCY USDC], canonically encoded.
  const add = "0xdd46508f000000000000000000000000000000000000000000000000000000000000004000000000000000000000000000000000000000000000000000000000ee6b280000000000000000000000000000000000000000000000000000000000000002600000000000000000000000000000000000000000000000000000000000000040000000000000000000000000000000000000000000000000000000000000008000000000000000000000000000000000000000000000000000000000000000030012120000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000300000000000000000000000000000000000000000000000000000000000000600000000000000000000000000000000000000000000000000000000000000140000000000000000000000000000000000000000000000000000000000000018000000000000000000000000000000000000000000000000000000000000000c0000000000000000000000000000000000000000000000000000000000000004d00000000000000000000000000000000000000000000000000000000000003e8000000000000000000000000000000000000000000000000016345785d8a000000000000000000000000000000000000000000000000000000000000000927c000000000000000000000000000000000000000000000000000000000000000a0000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000200000000000000000000000000000000088827d2d103ee2d9a6b781773ae03ffb0000000000000000000000000000000000000000000000000000000000000020000000000000000000000000a00c59ff5a080d2b954d0c75e46e22a0c371235a";
  assert.equal(increasedId(add), "77");
  // A plan that doesn't start with INCREASE (a DECREASE), another call, and cut calldata.
  assert.equal(increasedId(add.slice(0, 2 + 2 * (4 + 0x60 + 0x60)) + "01" + add.slice(2 + 2 * (4 + 0x60 + 0x60) + 2)), null);
  assert.equal(increasedId("0xa9059cbb" + add.slice(10)), null);
  assert.equal(increasedId(add.slice(0, 600)), null);
  assert.equal(increasedId("0xdd46508f"), null);
});
