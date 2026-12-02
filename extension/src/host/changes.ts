// How far each price moved over the past day, for the line under a total. From DefiLlama,
// which has it for the main coins and dollars on every chain: one fixed list, the same for
// every user (chains they added are left out), never about what one account holds. Tokens it
// doesn't follow have none. Display only, like the prices.

import { CHAINS, chainCoin, chainUsdc, fetchLlamaChanges, fetchLlamaChart, NETWORKS, SOLANA_USDT, WRAPPED_SOL, type ChartRange, type Fetch, type NetworkId, type PricePoint } from "@choice-wallet/chain";
import type { Balance } from "@choice-wallet/ui/protocol";

import { injectivePrices, otherPrices } from "./testprices";

const ZERO = "0x0000000000000000000000000000000000000000";
const INJ_USDT = "0x88f7f2b685f9692caf8c478f5badf09ee9b1cc13";
const INJ_USDT_DENOM = "peggy0xdAC17F958D2ee523a2206206994597C13D831ec7";
const TTL_MS = 5 * 60_000;
/** Shown this long while the source doesn't answer. */
const STALE_MS = 60 * 60_000;
/** A source that failed is asked again after this long. */
const RETRY_MS = 60_000;
/** Balances don't wait longer than this for it (a late answer is there next time). */
const WAIT_MS = 1_500;

/** DefiLlama's key, and the mainnet denoms it answers for. */
function keys(): Map<string, string[]> {
  const usdc = NETWORKS.mainnet.cctp.usdc;
  const sol = NETWORKS.mainnet.solana.usdcMint;
  const out = new Map<string, string[]>([
    [`injective:${ZERO}`, ["inj"]],
    [`injective:${usdc}`, [`erc20:${usdc}`]],
    [`injective:${INJ_USDT}`, [INJ_USDT_DENOM]],
    [`solana:${WRAPPED_SOL}`, ["sol"]],
    [`solana:${sol}`, [`spl:${sol}`]],
    [`solana:${SOLANA_USDT}`, [`spl:${SOLANA_USDT}`]],
  ]);
  for (const c of CHAINS.mainnet) {
    if (c.kind !== "evm" || !c.llama) continue;
    out.set(`${c.llama}:${c.usdc}`, [chainUsdc(c.caip2)]);
    if (!c.gasIsUsdc) out.set(`${c.llama}:${ZERO}`, [chainCoin(c.caip2)]);
  }
  return out;
}

/** The same by test networks' denoms: each test token moves as its mainnet original. */
function onTestnet<T>(main: ReadonlyMap<string, T>): Map<string, T> {
  const byAddress = new Map<string, T>();
  for (const [denom, address] of [["inj", ZERO], [`erc20:${NETWORKS.mainnet.cctp.usdc}`, NETWORKS.mainnet.cctp.usdc.toLowerCase()], [INJ_USDT_DENOM, INJ_USDT]] as const) {
    const c = main.get(denom);
    if (c !== undefined) byAddress.set(address, c);
  }
  return new Map([...injectivePrices(byAddress), ...otherPrices(main, main)]);
}

export function createChanges(d: { fetch: Fetch; prices(): Promise<boolean>; now?: () => number }) {
  const now = d.now ?? Date.now;
  let asked: { at: number; answer: Promise<void> } | null = null;
  let good = { at: 0, map: new Map<string, number>() };

  /** Each denom's change over 24 hours, as a fraction. Empty with USD values off. Never an
   *  error. */
  async function changes(network: NetworkId): Promise<ReadonlyMap<string, number>> {
    if (!(await d.prices())) return new Map();
    const wait = now() - good.at < TTL_MS ? TTL_MS : RETRY_MS;
    if (!asked || now() - asked.at >= wait) {
      const want = keys();
      const answer = fetchLlamaChanges(d.fetch, [...want.keys()]).then(
        (got) => {
          const map = new Map<string, number>();
          for (const [k, denoms] of want) {
            const c = got.get(k);
            if (c !== undefined) for (const dn of denoms) map.set(dn, c);
          }
          good = { at: now(), map };
        },
        () => {},
      );
      asked = { at: now(), answer };
    }
    let timer: ReturnType<typeof setTimeout>;
    const late = new Promise<void>((r) => (timer = setTimeout(r, WAIT_MS)));
    await Promise.race([asked.answer, late]).finally(() => clearTimeout(timer));
    const map = now() - good.at < STALE_MS ? good.map : new Map<string, number>();
    return network === "testnet" ? onTestnet(map) : map;
  }
  return changes;
}

/** `b` with how far its price moved, when it has a price and that is known. */
export function withChange(b: Balance, changes: ReadonlyMap<string, number>): Balance {
  const c = b.priceUsd === undefined ? undefined : changes.get(b.denom);
  return c === undefined ? b : { ...b, change24h: c };
}

/** Price charts, for one token's screen. Like the changes: the whole fixed list is asked for
 *  at once, the same for every user, so the source never learns which token was opened. */
export function createCharts(d: { fetch: Fetch; prices(): Promise<boolean>; now?: () => number }) {
  const now = d.now ?? Date.now;
  const kept = new Map<ChartRange, { at: number; answer: Promise<Map<string, PricePoint[]> | null> }>();

  /** `denom`'s prices over `range`, oldest first; null when its price isn't followed, the
   *  source didn't answer, or USD values are off. Never an error. */
  async function chart(network: NetworkId, denom: string, range: ChartRange): Promise<PricePoint[] | null> {
    if (!(await d.prices())) return null;
    const last = kept.get(range);
    if (!last || now() - last.at >= TTL_MS) {
      const want = keys();
      const answer = fetchLlamaChart(d.fetch, [...want.keys()], range, now() / 1000).then(
        (got) => {
          const map = new Map<string, PricePoint[]>();
          for (const [k, denoms] of want) {
            const c = got.get(k);
            if (c) for (const dn of denoms) map.set(dn, c);
          }
          return map;
        },
        () => null,
      );
      kept.set(range, { at: now(), answer });
      // A failure is asked again after a minute, not five.
      void answer.then((m) => {
        if (!m) kept.set(range, { at: now() - TTL_MS + RETRY_MS, answer });
      });
    }
    const map = await kept.get(range)!.answer;
    if (!map) return null;
    return (network === "testnet" ? onTestnet(map) : map).get(denom) ?? null;
  }
  return chart;
}
