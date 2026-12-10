// Each token's past day across every venue Choice indexes: its EVM pools (`/tokens`), the INJ
// orderbook's spot markets, the CosmWasm pools and Pumex's pools. A venue's dollar turnover is
// credited to both of its tokens, as Choice's token table does. Whole lists only, the same for
// every user, never about what one account holds; behind the USD-values setting, display only.

import { NETWORKS, isObject, readJson, type Fetch, type NetworkId } from "@choice-wallet/chain";
import type { Balance } from "@choice-wallet/ui/protocol";

const TTL_MS = 5 * 60_000;
/** A list that failed is asked again after this long. */
const RETRY_MS = 60_000;
/** While Choice is down, the last answer is shown this long, then nothing. */
const KEEP_MS = 30 * 60_000;
/** Balances don't wait longer than this for it (a late answer is there next time). */
const WAIT_MS = 1_500;
/** wINJ is INJ: its pools' turnover counts for INJ. */
const WINJ = "0x0000000088827d2d103ee2d9a6b781773ae03ffb";

/** By the registry's asset id (a bank denom, a lowercase `0x…`, a CW20's `inj1…`). */
export type SpotDay = { volume: Map<string, number>; change: Map<string, number>; idOf: Map<string, string> };

/** The registry id a wallet denom is counted under. */
export function spotKey(denom: string, idOf: ReadonlyMap<string, string>): string {
  const m = /^(?:erc20|evm):(0x[0-9a-fA-F]{40})$/.exec(denom);
  if (m) return idOf.get(m[1]!.toLowerCase()) ?? m[1]!.toLowerCase();
  return denom.startsWith("cw20:") ? denom.slice(5) : denom;
}

function items(b: unknown): Record<string, unknown>[] {
  const list = Array.isArray(b) ? b : isObject(b) ? Object.values(b).find(Array.isArray) : null;
  return Array.isArray(list) ? list.filter(isObject) : [];
}

const usd = (v: unknown) => {
  const n = Number(v);
  return Number.isFinite(n) && n > 0 ? n : 0;
};

export async function fetchSpotDay(fetch: Fetch, api: string): Promise<SpotDay> {
  const get = async (path: string): Promise<unknown> => {
    const r = await fetch(`${api}${path}`, { signal: AbortSignal.timeout(10_000) });
    if (!r.ok) throw new Error(`Choice ${path}: HTTP ${r.status}`);
    return readJson(r);
  };
  const [tokens, spot, wasm, pumex] = await Promise.all([get("/tokens?exclude=dormant"), get("/markets?kind=spot").catch(() => null), get("/wasm-pools?limit=1000").catch(() => null), get("/pumex-pools?limit=500").catch(() => null)]);
  const idOf = new Map<string, string>([[WINJ, "inj"]]);
  const volume = new Map<string, number>();
  const change = new Map<string, number>();
  const add = (id: string, v: number) => v > 0 && volume.set(id, (volume.get(id) ?? 0) + v);
  for (const t of items(tokens)) {
    const a = typeof t["address"] === "string" ? t["address"].toLowerCase() : "";
    if (!/^0x[0-9a-f]{40}$/.test(a)) continue;
    const bank = typeof t["bankDenom"] === "string" && !t["bankDenom"].startsWith("erc20:") ? t["bankDenom"] : null;
    const id = a === WINJ ? "inj" : (bank ?? a);
    idOf.set(a, id);
    const stats = t["stats"];
    const day = isObject(stats) && isObject(stats["24h"]) ? stats["24h"] : null;
    if (!day) continue;
    add(id, usd(day["volumeUsd"]));
    const pc = Number(day["priceChangePct"]);
    if (day["priceChangePct"] !== null && Number.isFinite(pc) && pc > -100 && pc < 10_000 && !change.has(id)) change.set(id, pc / 100);
  }
  const credit = (assets: unknown[], v: number) => {
    for (const x of assets) if (isObject(x) && typeof x["assetId"] === "string") add(idOf.get(x["assetId"].toLowerCase()) ?? x["assetId"], v);
  };
  for (const m of items(spot)) credit([m["base"], m["quote"]], usd(isObject(m["day"]) ? m["day"]["volumeUsd"] : 0));
  for (const p of [...items(wasm), ...items(pumex)]) credit(Array.isArray(p["assets"]) ? p["assets"] : [], usd(isObject(p["day"]) ? p["day"]["volumeUsd"] : 0));
  return { volume, change, idOf };
}

export function createSpot(d: { fetch: Fetch; prices(): Promise<boolean>; now?: () => number }) {
  const now = d.now ?? Date.now;
  let asked: { at: number; answer: Promise<void> } | null = null;
  let good: { at: number; day: SpotDay } | null = null;

  /** The day's figures, or none (USD values off, test networks, Choice down). Never an error. */
  async function day(network: NetworkId): Promise<SpotDay | null> {
    if (network !== "mainnet" || !(await d.prices())) return null;
    const wait = good && now() - good.at < TTL_MS ? TTL_MS : RETRY_MS;
    if (!asked || now() - asked.at >= wait) {
      asked = {
        at: now(),
        answer: fetchSpotDay(d.fetch, NETWORKS[network].choice.api).then(
          (got) => void (good = { at: now(), day: got }),
          () => undefined,
        ),
      };
    }
    let timer: ReturnType<typeof setTimeout>;
    await Promise.race([asked.answer, new Promise<void>((r) => (timer = setTimeout(r, WAIT_MS)))]).finally(() => clearTimeout(timer));
    return good && now() - good.at < KEEP_MS ? good.day : null;
  }
  return day;
}

/** A balance with its token's day: turnover across venues, and Choice's price change where
 *  the main source had none (only on a priced token, as `withChange` does). */
export function withSpot(b: Balance, day: SpotDay | null): Balance {
  if (!day) return b;
  const k = spotKey(b.denom, day.idOf);
  const v = day.volume.get(k);
  const c = b.change24h ?? (b.priceUsd === undefined ? undefined : day.change.get(k));
  return { ...b, ...(v !== undefined ? { volume24hUsd: v } : {}), ...(c !== undefined ? { change24h: c } : {}) };
}

/** A token with its day's turnover across venues, when Choice has one for it: how Swap's "to"
 *  list ranks what people trade. */
export function withVolume<T extends { denom: string }>(t: T, day: SpotDay | null): T & { volume24hUsd?: number } {
  const v = day?.volume.get(spotKey(t.denom, day.idOf));
  return v === undefined ? t : { ...t, volume24hUsd: v };
}
