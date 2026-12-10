// Inventory: chain decimals, a subaccount's ID, XYK shares valued from their pair (only when
// the pair names the share and Choice's factory lists the pair), CLMM amounts from liquidity
// and price, and reads that go out side by side within their limit.

import assert from "node:assert/strict";
import { test } from "node:test";

import { clmmAmounts, clmmPositions, decFloor, injHex, limit, ownNonce, subaccountId, subaccounts, xykPositions } from "../src/inventory.ts";
import { Lcd } from "../src/lcd.ts";
import { NETWORKS } from "../src/networks.ts";
import type { Fetch } from "../src/pool.ts";

const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
const tick = () => new Promise((r) => setTimeout(r, 5));

test("chain decimals round down; subaccount IDs are address and nonce", () => {
  assert.equal(decFloor("20000000000000000.000000000000000000"), 20000000000000000n);
  assert.equal(decFloor("12.999999999999999999"), 12n);
  assert.equal(decFloor("7"), 7n);
  for (const bad of ["", "1e5", "1.0000000000000000001", "abc", 5]) assert.equal(decFloor(bad), null, String(bad));
  assert.equal(subaccountId("0x9858EfFD232B4033E47d90003D41EC34EcaEda94", 1), "0x9858effd232b4033e47d90003d41ec34ecaeda94000000000000000000000001");
  assert.throws(() => subaccountId("0x47a6", 1));
});

test("CLMM amounts: below the range all token0, above all token1, inside both", () => {
  const q96 = (price: number) => BigInt(Math.round(Math.sqrt(price) * 2 ** 96));
  const L = 10n ** 18n;
  const below = clmmAmounts(L, 0, 6932, q96(0.5)); // ticks 0..6932 is price 1..2
  assert.equal(below.inRange, false);
  assert.equal(below.amount1, 0n);
  assert.ok(below.amount0 > 0n);
  const above = clmmAmounts(L, 0, 6932, q96(3));
  assert.deepEqual([above.inRange, above.amount0], [false, 0n]);
  // L × (√2 − 1) of token1.
  assert.ok(Math.abs(Number(above.amount1) / 1e18 - (Math.SQRT2 - 1)) < 1e-4, String(above.amount1));
  const inside = clmmAmounts(L, 0, 6932, q96(1.5));
  assert.ok(inside.inRange && inside.amount0 > 0n && inside.amount1 > 0n);
});

// Run-8 NV1: anyone can deploy a contract that answers `pair` and `pool` as a pair does and
// mint `factory/{it}/lp` to the user. A share counts only when Choice's factory lists its
// contract for its two assets, and then only as far as the bank backs what the pair claims.
test("XYK: a share counts only for a pair Choice's factory lists, held to the bank", async () => {
  const FACTORY = `inj1${"f".repeat(38)}`;
  const CW20 = "inj1nk9x9ajk4rgkzhqjjn7hr6w0k0jg2kj0knl55v";
  const USDT = "peggy0xdAC17F958D2ee523a2206206994597C13D831ec7";
  const at = (c: string) => `inj1${c.repeat(38)}`;
  const PAIR = at("q");
  const LOOKALIKE = at("p");
  const IMPOSTOR = at("z"); // a pair-shaped contract the factory doesn't list
  const THREE = at("r");
  const OVERSTATED = at("y"); // claims more INJ than it holds
  const INFLATED = at("9"); // claims more shares than were issued
  const native = (denom: string) => ({ native_token: { denom } });
  const USDC = "peggy0xA0b86991c6218b36c1d19D4a2e9Eb0cE3606eB48";
  const infos = (pool: string) => (pool === PAIR ? [native("inj"), { token: { contract_addr: CW20 } }] : pool === THREE ? [native("inj"), native(USDC)] : [native("inj"), native(USDT)]);
  // The factory lists PAIR (inj/CW20), THREE (inj/USDC) and the inj/USDT pair, which is
  // OVERSTATED and INFLATED in turn below, never IMPOSTOR.
  let usdtPair = OVERSTATED;
  const reserves = (pool: string) => {
    const two = [{ info: infos(pool)[0], amount: "1000" }, { info: infos(pool)[1], amount: "500" }];
    return pool === THREE ? [...two, { info: native(USDT), amount: "7" }] : two;
  };
  const fetch: Fetch = async (input) => {
    const url = new URL(String(input));
    const p = url.pathname;
    if (p.endsWith("/node_info")) return json({ default_node_info: { network: "injective-1" } });
    if (p === "/cosmos/bank/v1beta1/supply/by_denom") {
      const denom = url.searchParams.get("denom")!;
      return json({ amount: { denom, amount: denom === `factory/${INFLATED}/lp` ? "99" : "100" } });
    }
    const held = /^\/cosmos\/bank\/v1beta1\/balances\/([^/]+)\/by_denom$/.exec(p);
    if (held) {
      const denom = url.searchParams.get("denom")!;
      return json({ balance: { denom, amount: held[1] === OVERSTATED && denom === "inj" ? "999" : "1000" } });
    }
    const m = /\/contract\/([^/]+)\/smart\/(.+)$/.exec(p)!;
    const contract = m[1]!;
    const q = JSON.parse(atob(decodeURIComponent(m[2]!))) as Record<string, Record<string, unknown>>;
    if (contract === FACTORY) {
      const asked = JSON.stringify(q["pair"]!["asset_infos"]);
      const addr = [PAIR, THREE, usdtPair].find((x) => JSON.stringify(infos(x)) === asked);
      return addr ? json({ data: { asset_infos: infos(addr), contract_addr: addr, liquidity_token: `factory/${addr}/lp` } }) : json({ code: 2, message: "not found: query wasm contract failed" }, 500);
    }
    if (q["pair"]) return json({ data: { asset_infos: infos(contract), liquidity_token: contract === LOOKALIKE ? "factory/somewhere/else" : `factory/${contract}/lp` } });
    return json({ data: { assets: reserves(contract), total_share: "100" } });
  };
  const lcd = new Lcd(NETWORKS.mainnet, ["https://a.example"], fetch, 1000);
  const share = (pool: string) => ({ denom: `factory/${pool}/lp`, amount: "10" });
  const held = [share(PAIR), share(LOOKALIKE), share(IMPOSTOR), share(THREE), share(OVERSTATED), { denom: "inj", amount: "5" }];
  const pair = { pool: PAIR, share: `factory/${PAIR}/lp`, amount: 10n, totalShare: 100n, assets: [{ denom: "inj", amount: 100n }, { denom: `cw20:${CW20}`, amount: 50n }] };
  assert.deepEqual(await xykPositions(lcd, held, FACTORY), [pair]);
  usdtPair = INFLATED;
  assert.deepEqual(await xykPositions(lcd, [share(PAIR), share(INFLATED)], FACTORY), [pair]);
  // Where the wallet doesn't know Choice's factory (testnet), no share counts.
  assert.equal(NETWORKS.testnet.choice.xykFactory, null);
  assert.deepEqual(await xykPositions(lcd, held, null), []);
});

test("a limit runs every read, never more than n at once", async () => {
  const at = limit(3);
  let out = 0;
  let peak = 0;
  const got = await Promise.all(
    Array.from({ length: 10 }, (_, i) =>
      at(async () => {
        peak = Math.max(peak, ++out);
        await tick();
        out--;
        return i;
      }),
    ),
  );
  assert.deepEqual(got, [0, 1, 2, 3, 4, 5, 6, 7, 8, 9]);
  assert.equal(peak, 3);
  // A failed read gives its turn back.
  await assert.rejects(at(async () => Promise.reject(new Error("x"))));
  assert.equal(await at(async () => "after"), "after");
  assert.throws(() => limit(0), RangeError);
});

test("subaccounts: every nonce asked side by side, by nonce; a refusal is none, the network isn't", async () => {
  const OWNER = "0x9858effd232b4033e47d90003d41ec34ecaeda94";
  let out = 0;
  let peak = 0;
  let down = false;
  const fetch: Fetch = async (input) => {
    const url = new URL(String(input));
    if (url.pathname.endsWith("/node_info")) return json({ default_node_info: { network: "injective-1" } });
    if (down) throw new TypeError("fetch failed");
    peak = Math.max(peak, ++out);
    await tick();
    out--;
    const id = url.searchParams.get("subaccount_id") ?? url.pathname.split("/").at(-1)!;
    const nonce = parseInt(id.slice(42), 16);
    if (url.pathname.endsWith("/subaccountDeposits")) {
      if (nonce === 2) return json({ code: 12, message: "Not Implemented", details: [] }, 501);
      return json({ deposits: nonce === 7 ? { inj: { available_balance: "5.5", total_balance: "9.0" } } : {} });
    }
    return json({ state: nonce === 3 ? [{ market_id: "0xab", position: { isLong: true, quantity: "1", entry_price: "2", margin: "3", cumulative_funding_entry: "0" } }] : [] });
  };
  const lcd = new Lcd(NETWORKS.mainnet, ["https://a.example"], fetch, 1000);
  const got = await subaccounts(lcd, OWNER, 10, limit(4));
  assert.deepEqual(
    got.map((s) => [s.nonce, s.deposits.length, s.positions.length]),
    [
      [3, 0, 1],
      [7, 1, 0],
    ],
  );
  assert.deepEqual(got[1]!.deposits, [{ denom: "inj", available: 5n, total: 9n }]);
  assert.equal(peak, 4);
  down = true;
  await assert.rejects(subaccounts(lcd, OWNER, 3));
});

test("CLMM: positions read side by side, each pool's price once", async () => {
  const MANAGER = "inj1eag2kjzs5ma5sflxvlhaacdxxpvdjg4ny7yg3g";
  const POOL = "inj17lpu6atwwtdnn6t9fuedhstqkrzsqh42l2jz0w";
  const ME = "inj1nk9x9ajk4rgkzhqjjn7hr6w0k0jg2kj0knl55v";
  const asked: string[] = [];
  let out = 0;
  let peak = 0;
  const fetch: Fetch = async (input) => {
    const url = new URL(String(input));
    if (url.pathname.endsWith("/node_info")) return json({ default_node_info: { network: "injective-1" } });
    const m = /\/contract\/([^/]+)\/smart\/(.+)$/.exec(url.pathname)!;
    const q = JSON.parse(atob(decodeURIComponent(m[2]!))) as Record<string, Record<string, unknown>>;
    asked.push(Object.keys(q)[0]!);
    peak = Math.max(peak, ++out);
    await tick();
    out--;
    if (q["tokens"]) return json({ data: { tokens: ["1", "2", "3"] } });
    if (q["get_slot0"]) return json({ data: { sqrt_price: String(2n ** 96n) } });
    const id = q["position_with_fees"]!["token_id"];
    return json({ data: { position: { pool_address: POOL, token0: { native_token: { denom: "inj" } }, token1: { native_token: { denom: "usdt" } }, tick_lower: -100, tick_upper: 100 }, liquidity: id === "2" ? "0" : "1000000", tokens_owed_0: "0", tokens_owed_1: "0" } });
  };
  const lcd = new Lcd(NETWORKS.mainnet, ["https://a.example"], fetch, 1000);
  const got = await clmmPositions(lcd, MANAGER, ME);
  assert.deepEqual(
    got.map((p) => [p.id, p.inRange]),
    [
      ["1", true],
      ["3", true],
    ],
  );
  assert.deepEqual(asked.filter((a) => a === "get_slot0"), ["get_slot0"]);
  assert.ok(peak > 1, `peak ${peak}`);
});

// Run-8: 200 emptied position NFTs sent ahead of the account's own pushed them out of the
// list, with no word that any were missing. Empties don't count; past the ceiling or the cap,
// the list says it is cut.
test("CLMM positions: pushed empties don't push the account's own out, and a cut list says so", async () => {
  const MANAGER = "inj1eag2kjzs5ma5sflxvlhaacdxxpvdjg4ny7yg3g";
  const POOL = "inj17lpu6atwwtdnn6t9fuedhstqkrzsqh42l2jz0w";
  const ME = "inj1nk9x9ajk4rgkzhqjjn7hr6w0k0jg2kj0knl55v";
  let ids: string[] = [];
  let full = new Set<string>();
  const fetch: Fetch = async (input) => {
    const url = new URL(String(input));
    if (url.pathname.endsWith("/node_info")) return json({ default_node_info: { network: "injective-1" } });
    const m = /\/contract\/([^/]+)\/smart\/(.+)$/.exec(url.pathname)!;
    const q = JSON.parse(atob(decodeURIComponent(m[2]!))) as Record<string, Record<string, unknown>>;
    if (q["tokens"]) {
      const after = q["tokens"]["start_after"] as string | undefined;
      const from = after === undefined ? 0 : ids.indexOf(after) + 1;
      return json({ data: { tokens: ids.slice(from, from + Number(q["tokens"]["limit"])) } });
    }
    if (q["get_slot0"]) return json({ data: { sqrt_price: String(2n ** 96n) } });
    const id = String(q["position_with_fees"]!["token_id"]);
    return json({ data: { position: { pool_address: POOL, token0: { native_token: { denom: "inj" } }, token1: { native_token: { denom: "usdt" } }, tick_lower: -100, tick_upper: 100 }, liquidity: full.has(id) ? "1000000" : "0", tokens_owed_0: "0", tokens_owed_1: "0" } });
  };
  const lcd = new Lcd(NETWORKS.mainnet, ["https://a.example"], fetch, 1000);
  // 200 empties listed first, then the account's own two.
  ids = [...Array.from({ length: 200 }, (_, i) => String(1000 + i)), "5000", "5001"];
  full = new Set(["5000", "5001"]);
  const seen: { incomplete?: boolean } = {};
  const got = await clmmPositions(lcd, MANAGER, ME, { seen });
  assert.deepEqual(got.map((p) => p.id), ["5000", "5001"]);
  assert.equal(seen.incomplete, undefined);
  // Past the ceiling of IDs read: said.
  ids = Array.from({ length: 700 }, (_, i) => String(1000 + i));
  const cut: { incomplete?: boolean } = {};
  assert.deepEqual(await clmmPositions(lcd, MANAGER, ME, { seen: cut }), []);
  assert.equal(cut.incomplete, true);
  // More positions than shown: said too.
  ids = Array.from({ length: 205 }, (_, i) => String(1000 + i));
  full = new Set(ids);
  const many: { incomplete?: boolean } = {};
  assert.equal((await clmmPositions(lcd, MANAGER, ME, { seen: many })).length, 200);
  assert.equal(many.incomplete, true);
});

test("a subaccount is the address's own only when its 20 bytes are the address's", () => {
  // The BIP-39 test phrase's account and its EVM form (both published).
  const me = "inj1npvwllfr9dqr8erajqqr6s0vxnk2ak55re90dz";
  const hex = "9858effd232b4033e47d90003d41ec34ecaeda94";
  assert.equal(injHex(me), hex);
  assert.equal(injHex("cosmos1npvwllfr9dqr8erajqqr6s0vxnk2ak55re90dz"), null);
  assert.equal(ownNonce(me, subaccountId(`0x${hex}`, 7)), 7);
  assert.equal(ownNonce(me, `0x${hex.toUpperCase()}${"0".repeat(23)}a`), 10);
  assert.equal(ownNonce(me, `0x${"ab".repeat(20)}${"0".repeat(24)}`), null);
  assert.equal(ownNonce(me, `0x${hex}`), null);
  assert.equal(ownNonce(me, undefined), null);
});
