// What test tokens are priced by: their mainnet originals, the listed ones only, and only
// where the balance lists are drawn.

import assert from "node:assert/strict";
import { test } from "node:test";

import { CHAINS, chainCoin, chainUsdc, NETWORKS } from "@choice-wallet/chain";

import { injectivePrices, otherPrices, priced } from "../src/host/testprices";
import { chain, INJ, ok, wallet } from "./fake";

const USDT = "peggy0x87aB3B4C8661e07D6372361211B96ed4Dc36B1B5";
const coin = (denom: string, amount: string, decimals: number) => ({ denom, symbol: "X", name: "X", decimals, known: true, amount });

test("Injective testnet's listed tokens, by what Choice prices their originals", () => {
  const p = injectivePrices(
    new Map([
      ["0x0000000000000000000000000000000000000000", "6"],
      [NETWORKS.mainnet.cctp.usdc.toLowerCase(), "0.99"],
      ["0x88f7f2b685f9692caf8c478f5badf09ee9b1cc13", "1.01"],
      // A test token's own contract is never looked up: anyone can list one on a price index.
      [NETWORKS.testnet.cctp.usdc.toLowerCase(), "999"],
    ]),
  );
  assert.deepEqual([...p], [["inj", "6"], [`erc20:${NETWORKS.testnet.cctp.usdc}`, "0.99"], [USDT, "1.01"]]);
  assert.equal(priced(coin(USDT, "10000000", 6), p).usd, 10.1);
  const other = coin("factory/inj1x/usdt", "1", 6);
  assert.equal(priced(other, p), other, "nothing else gets a price");
  assert.equal(injectivePrices(new Map()).size, 0);
});

test("Solana Devnet and the EVM test chains, by mainnet's prices", () => {
  const p = otherPrices(
    new Map([["sol", "150"], [`spl:${NETWORKS.mainnet.solana.usdcMint}`, "1"]]),
    new Map([[chainCoin("eip155:1"), "3000"], [chainUsdc("eip155:1"), "0.99"]]),
  );
  assert.equal(p.get("sol"), "150");
  assert.equal(p.get(`spl:${NETWORKS.testnet.solana.usdcMint}`), "1");
  for (const c of CHAINS.testnet) {
    if (c.kind !== "evm") continue;
    assert.deepEqual([p.get(chainCoin(c.caip2)), p.get(chainUsdc(c.caip2))], ["3000", "0.99"], c.name);
  }
});

test("on the test networks the lists are priced, unless USD values are off", async () => {
  const net = chain({ balances: { inj: 2n * INJ } });
  const { service } = await wallet(net);
  ok(await service.handle({ type: "pick_chain", chain: "injective", network: "testnet" }));
  type B = { chains: { balances: { usd?: number }[] }[] };
  const on = ok<B>(await service.handle({ type: "other_balances" }));
  // (The fake's endpoints are mainnet's, so each test chain is down and lists zeros.)
  assert.ok(on.chains.length > 0 && on.chains.every((c) => c.balances[0]!.usd !== undefined));
  ok(await service.handle({ type: "save_settings", network: "testnet", prices: false }));
  const asked = [net.state.priceCalls, net.state.priceAsks.length];
  const off = ok<B>(await service.handle({ type: "other_balances" }));
  assert.ok(off.chains.every((c) => c.balances.every((b) => b.usd === undefined)));
  assert.deepEqual([net.state.priceCalls, net.state.priceAsks.length], asked, "no price source is asked");
});
