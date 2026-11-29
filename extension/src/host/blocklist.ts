// The phishing blocklists (`@choice-wallet/chain`'s blocklist.ts): a site on one gets the
// Blocked grade, so the wallet won't connect it or sign for it. Each list is kept on disk, used
// as it is for an hour, then asked again in the background while the copy kept still answers;
// one that couldn't be fetched for a week is fetched before it is used, and the last copy
// stands in if that fails. Until a list has been fetched once, it blocks nothing.

import { fetchKeplrList, fetchMetaMaskList, siteBlocked, type Fetch, type HostList, type MetaMaskList } from "@choice-wallet/chain";

import { diskCache } from "./cache";
import type { Store } from "./service";

const HOUR = 3_600_000;
const OPTS = { fresh: HOUR, stale: 7 * 24 * HOUR, max: 1 };

export function createBlocklist(local: Store, fetch: Fetch, now: () => number = Date.now) {
  const metamask = diskCache<MetaMaskList>(local, "cache_blocklist_metamask", OPTS, now);
  const keplr = diskCache<HostList>(local, "cache_blocklist_keplr", OPTS, now);
  // A list that can't be had counts as empty: the other one still answers.
  const orNone = <V>(p: Promise<V>) => p.catch(() => null);

  /** Whether `origin` is on either list. */
  async function blocked(origin: string): Promise<boolean> {
    const [mm, k] = await Promise.all([orNone(metamask.get("list", () => fetchMetaMaskList(fetch))), orNone(keplr.get("list", () => fetchKeplrList(fetch)))]);
    return siteBlocked(origin, { metamask: mm, keplr: k });
  }

  return { blocked };
}
