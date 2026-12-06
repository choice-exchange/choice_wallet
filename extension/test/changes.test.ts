// 24h price changes: one fixed list, kept apart from prices, never in a balance's way.

import assert from "node:assert/strict";
import { test } from "node:test";

import { chainByKey, chainCoin, chainUsdc, mainnetTwin, twinValues } from "@choice-wallet/chain";
import { createChanges, withChange } from "../src/host/changes";
import { chain, code, INJ, ok, wallet } from "./fake";

type B = { balances: { denom: string; change24h?: number; volume24hUsd?: number }[] };
const inj = (b: B) => b.balances.find((x) => x.denom === "inj")?.change24h;

test("balances carry the day's change, from one list that isn't the account's", async () => {
  const net = chain({ balances: { inj: 2n * INJ } });
  const { service } = await wallet(net);
  const read = ok<B>(await service.handle({ type: "balances" }));
  assert.equal(inj(read), 0.07, "the main list's change, over Choice's");
  assert.equal(read.balances.find((x) => x.denom === "inj")?.volume24hUsd, 1230, "every venue: wINJ's EVM pools, the orderbook, a CosmWasm pool");
  const asked = net.state.priceAsks.filter((u) => u.includes("/percentage/"));
  assert.equal(asked.length, 1);
  assert.ok(asked[0]!.includes("injective:0x0000000000000000000000000000000000000000"));
  assert.deepEqual(net.state.unhandled, []);
});

test("off with USD values, asked once in five minutes, kept while the source is down", async () => {
  let now = 1_000_000_000;
  let calls = 0;
  let on = true;
  let down = false;
  const fetch = async () => {
    calls++;
    if (down) return new Response("no", { status: 503 });
    return new Response(JSON.stringify({ coins: { "injective:0x0000000000000000000000000000000000000000": 0, "solana:So11111111111111111111111111111111111111112": "x", "ethereum:0x0000000000000000000000000000000000000000": -100 } }));
  };
  const changes = createChanges({ fetch, prices: async () => on, now: () => now });
  const main = await changes("mainnet");
  assert.deepEqual([...main], [["inj", 0]], "no change is a change of 0; junk is dropped");
  // Test tokens have no price, so no change either; the source isn't asked for them.
  assert.equal((await changes("testnet")).size, 0);
  assert.equal(calls, 1);
  down = true;
  now += 6 * 60_000;
  assert.equal((await changes("mainnet")).get("inj"), 0);
  assert.equal(calls, 2);
  await changes("mainnet");
  assert.equal(calls, 2, "a source that failed isn't asked again at once");
  now += 60 * 60_000;
  assert.equal((await changes("mainnet")).size, 0);
  on = false;
  now += 60 * 60_000;
  const before = calls;
  assert.equal((await changes("mainnet")).size, 0);
  assert.equal(calls, before);
});

test("on the test networks nothing has a price or a change, and no price source is asked", async () => {
  const net = chain({ balances: { inj: 2n * INJ } });
  const { service } = await wallet(net);
  ok(await service.handle({ type: "pick_chain", chain: "injective", network: "testnet" }));
  const asked = [net.state.priceCalls, net.state.priceAsks.length];
  // Beside Injective (whose own prices are mainnet's only, holdings.ts `choiceFor`). The fake's
  // endpoints are mainnet's, so each test chain is down and lists zeros.
  type Others = { chains: { balances: { usd?: number; change24h?: number }[] }[]; solana?: { balances: { usd?: number }[] } };
  const others = ok<Others>(await service.handle({ type: "other_balances" }));
  assert.ok(others.chains.length > 0 && others.chains.every((c) => c.balances.every((b) => b.usd === undefined && b.change24h === undefined)));
  assert.ok((others.solana?.balances ?? []).every((b) => b.usd === undefined));
  assert.deepEqual([net.state.priceCalls, net.state.priceAsks.length], asked);
});

test("with \"Show conversion on test networks\" on, test tokens take their mainnet twins' price and change", async () => {
  // The source answers for mainnet's list; testnet's listed INJ takes mainnet INJ's change.
  const fetch = async () => new Response(JSON.stringify({ coins: { "injective:0x0000000000000000000000000000000000000000": 5 } }));
  let twins = false;
  const changes = createChanges({ fetch, prices: async () => true, testnetPrices: async () => twins });
  assert.equal((await changes("testnet")).size, 0, "off: none");
  twins = true;
  assert.deepEqual([...(await changes("testnet"))], [["inj", 0.05]], "5% from the source, as a fraction");

  // Through the wallet: off by default, saved, and only with USD values on.
  const net = chain({ balances: { inj: 2n * INJ } });
  const { service } = await wallet(net);
  type S = { testnetPrices: boolean };
  assert.equal(ok<S>(await service.handle({ type: "settings" })).testnetPrices, false);
  assert.equal(ok<S>(await service.handle({ type: "save_settings", testnetPrices: true })).testnetPrices, true);
  net.state.chainId = "injective-888";
  ok(await service.handle({ type: "pick_chain", chain: "injective", network: "testnet" }));
  const read = ok<B & { balances: { denom: string; priceUsd?: string }[] }>(await service.handle({ type: "balances" }));
  assert.ok(read.balances.find((x) => x.denom === "inj")?.priceUsd !== undefined, "test INJ shows mainnet INJ's price");
  ok(await service.handle({ type: "save_settings", prices: false }));
  const off = ok<B & { balances: { denom: string; priceUsd?: string }[] }>(await service.handle({ type: "balances" }));
  assert.equal(off.balances.find((x) => x.denom === "inj")?.priceUsd, undefined, "never with USD values off");
  assert.equal(code(await service.handle({ type: "save_settings", testnetPrices: "yes" } as never)), "bad_request");
});

test("test chains' coins twin mainnet's: Sepolia's ETH is Ethereum's, test SOL is SOL", () => {
  const sepolia = chainByKey("testnet", "ethereum")!;
  const ethereum = chainByKey("mainnet", "ethereum")!;
  assert.equal(mainnetTwin("testnet", chainCoin(sepolia.caip2)), chainCoin(ethereum.caip2));
  assert.equal(mainnetTwin("testnet", chainUsdc(sepolia.caip2)), chainUsdc(ethereum.caip2));
  assert.equal(mainnetTwin("testnet", "sol"), "sol");
  assert.equal(mainnetTwin("testnet", "native:eip155:999999"), null);
  const shown = twinValues("testnet", [chainCoin(sepolia.caip2), "native:eip155:999999"], new Map([[chainCoin(ethereum.caip2), "3000"]]));
  assert.deepEqual([...shown], [[chainCoin(sepolia.caip2), "3000"]]);
});

test("a token with no price gets no change", () => {
  const b = { denom: "inj", symbol: "INJ", name: "INJ", decimals: 18, known: true, amount: "1" };
  assert.equal(withChange(b, new Map([["inj", 0.1]])), b);
  assert.equal(withChange({ ...b, priceUsd: "6" }, new Map([["inj", 0.1]])).change24h, 0.1);
});
