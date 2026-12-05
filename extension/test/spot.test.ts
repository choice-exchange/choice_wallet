// Each token's past day across Choice's venues: whole lists, display only.

import assert from "node:assert/strict";
import { test } from "node:test";

import { createSpot, fetchSpotDay, spotKey, withSpot } from "../src/host/spot";

const WINJ = "0x0000000088827d2d103ee2d9a6b781773ae03ffb";
const USDC = "0xa00c59ff5a080d2b954d0c75e46e22a0c371235a";
const CW20 = "inj18luqttqyckgpddndh8hvaq25d5nfwjc78m56lc";

function lists(over: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    "/tokens": {
      items: [
        { address: WINJ, bankDenom: "inj", stats: { "24h": { volumeUsd: 100, priceChangePct: 5 } } },
        { address: USDC, bankDenom: `erc20:${USDC}`, stats: { "24h": { volumeUsd: "60", priceChangePct: null } } },
        { address: "not an address", stats: { "24h": { volumeUsd: 1e9 } } },
        { address: "0x1111111111111111111111111111111111111111", bankDenom: "factory/inj1x/junk", stats: { "24h": { volumeUsd: -5, priceChangePct: -100 } } },
      ],
    },
    "/markets": { items: [{ base: { assetId: "inj" }, quote: { assetId: USDC.toUpperCase().replace("0X", "0x") }, day: { volumeUsd: 40 } }] },
    "/wasm-pools": { items: [{ assets: [{ assetId: "inj" }, { assetId: CW20 }], day: { volumeUsd: 7 } }] },
    "/pumex-pools": { items: [{ assets: [{ assetId: WINJ }, { assetId: USDC }], day: { volumeUsd: 3 } }] },
    ...over,
  };
}

function fakeFetch(body: Record<string, unknown>, log: string[] = []) {
  return async (input: RequestInfo | URL) => {
    const u = new URL(String(input));
    log.push(u.pathname);
    const b = body[u.pathname];
    return b === undefined ? new Response("no", { status: 503 }) : new Response(JSON.stringify(b));
  };
}

test("a venue's turnover counts for both its tokens; wINJ is INJ; an ERC20's id is its address", async () => {
  const d = await fetchSpotDay(fakeFetch(lists()), "https://api.test");
  assert.equal(d.volume.get("inj"), 100 + 40 + 7 + 3);
  assert.equal(d.volume.get(USDC), 60 + 40 + 3);
  assert.equal(d.volume.get(CW20), 7);
  assert.equal(d.volume.get("factory/inj1x/junk"), undefined, "no turnover below zero");
  assert.equal(d.change.get("inj"), 0.05);
  assert.equal(d.change.has(USDC), false, "no change is not a change of 0");
  assert.equal(d.change.has("factory/inj1x/junk"), false, "-100% is junk");
  assert.equal(d.volume.size, 3, "an entry that isn't an address adds nothing");
});

test("a venue list that fails leaves the others; the token list failing fails the read", async () => {
  const d = await fetchSpotDay(fakeFetch(lists({ "/markets": undefined, "/wasm-pools": "junk" })), "https://api.test");
  assert.equal(d.volume.get("inj"), 103);
  await assert.rejects(fetchSpotDay(fakeFetch(lists({ "/tokens": undefined })), "https://api.test"));
});

test("a wallet denom finds its id: an ERC20 by address, a CW20 by contract, a bank denom as is", () => {
  const idOf = new Map([[WINJ, "inj"]]);
  assert.equal(spotKey(`erc20:${WINJ.toUpperCase().replace("0X", "0x")}`, idOf), "inj");
  assert.equal(spotKey(`erc20:${USDC}`, idOf), USDC);
  assert.equal(spotKey(`cw20:${CW20}`, idOf), CW20);
  assert.equal(spotKey("peggy0xdAC17F958D2ee523a2206206994597C13D831ec7", idOf), "peggy0xdAC17F958D2ee523a2206206994597C13D831ec7");
});

test("a balance gets its volume, and Choice's change only where the main list had none and it has a price", () => {
  const day = { volume: new Map([["inj", 150]]), change: new Map([["inj", 0.05]]), idOf: new Map<string, string>() };
  const b = { denom: "inj", symbol: "INJ", name: "Injective", decimals: 18, known: true, amount: "1", priceUsd: "8" };
  assert.deepEqual(withSpot(b, day), { ...b, volume24hUsd: 150, change24h: 0.05 });
  assert.equal(withSpot({ ...b, change24h: 0.07 }, day).change24h, 0.07);
  const { priceUsd: _, ...unpriced } = b;
  assert.equal(withSpot(unpriced, day).change24h, undefined);
  assert.equal(withSpot(b, null), b);
});

test("mainnet only, behind USD values, kept five minutes, a failure asked again after one, nothing shown past half an hour", async () => {
  let now = 1_000_000_000;
  let on = true;
  const log: string[] = [];
  const body = lists();
  const spot = createSpot({ fetch: fakeFetch(body, log), prices: async () => on, now: () => now });
  assert.equal((await spot("testnet")), null);
  assert.equal(log.length, 0);
  assert.equal((await spot("mainnet"))?.volume.get("inj"), 150);
  assert.equal(log.length, 4);
  now += 4 * 60_000;
  await spot("mainnet");
  assert.equal(log.length, 4, "kept");
  now += 2 * 60_000;
  delete body["/tokens"];
  assert.equal((await spot("mainnet"))?.volume.get("inj"), 150, "stale beats nothing");
  assert.equal(log.length, 8);
  now += 30_000;
  await spot("mainnet");
  assert.equal(log.length, 8, "a failed read waits a minute");
  now += 25 * 60_000;
  assert.equal(await spot("mainnet"), null, "not past half an hour");
  assert.equal(log.length, 12, "asked again");
  on = false;
  now += 60 * 60_000;
  assert.equal(await spot("mainnet"), null);
  assert.equal(log.length, 12, "USD values off: not asked");
});
