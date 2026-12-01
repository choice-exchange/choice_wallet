// What test tokens show in USD: the mainnet price of the token each stands in for. They are
// worth nothing. (Their 24h changes, ./changes.ts, go by the same table.)
//
// Put on the balance lists only (./service.ts). Everything that weighs a trade or a
// signature asks the sources itself and still gets no price on testnet: a test pool's rate
// has nothing to do with mainnet's, so every swap there would look like a terrible one.
// Each source is asked the list it is asked on mainnet, nothing about the account.

import { CHAINS, chainCoin, chainUsdc, NETWORKS, usdValue } from "@choice-wallet/chain";
import type { Balance } from "@choice-wallet/ui/protocol";

/** Listed testnet denoms on Injective, and the address Choice prices each's original by. */
const INJECTIVE: Readonly<Record<string, string>> = {
  inj: "0x0000000000000000000000000000000000000000",
  [`erc20:${NETWORKS.testnet.cctp.usdc}`]: NETWORKS.mainnet.cctp.usdc,
  peggy0x87aB3B4C8661e07D6372361211B96ed4Dc36B1B5: "0x88f7F2b685F9692caf8c478f5BADF09eE9B1Cc13",
};

/** Testnet's Injective denoms, priced by Choice's list (by lowercase address). */
export function injectivePrices<T extends string | number>(choice: ReadonlyMap<string, T>): Map<string, T> {
  const out = new Map<string, T>();
  for (const [denom, address] of Object.entries(INJECTIVE)) {
    const p = choice.get(address.toLowerCase());
    if (p !== undefined) out.set(denom, p);
  }
  return out;
}

/** Solana Devnet's and the EVM test chains' denoms, by mainnet's prices there. Only built-in
 *  test chains: their coin is Ether. One the user added has no original to go by. */
export function otherPrices<T extends string | number>(solana: ReadonlyMap<string, T>, evm: ReadonlyMap<string, T>): Map<string, T> {
  const out = new Map<string, T>();
  const put = (denom: string, p: T | undefined) => p !== undefined && out.set(denom, p);
  put("sol", solana.get("sol"));
  put(`spl:${NETWORKS.testnet.solana.usdcMint}`, solana.get(`spl:${NETWORKS.mainnet.solana.usdcMint}`));
  for (const c of CHAINS.testnet) {
    if (c.kind !== "evm") continue;
    put(chainUsdc(c.caip2), evm.get(chainUsdc("eip155:1")));
    if (c.native.symbol === "ETH") put(chainCoin(c.caip2), evm.get(chainCoin("eip155:1")));
  }
  return out;
}

/** `b` with its price, when there is one and it has none of its own. */
export function priced(b: Balance, prices: ReadonlyMap<string, string>): Balance {
  const p = b.priceUsd === undefined ? prices.get(b.denom) : undefined;
  return p ? { ...b, priceUsd: p, usd: usdValue(b.amount, b.decimals, p) } : b;
}
