// Phishing blocklists: sites the wallet won't connect or sign for (the Blocked grade).
//
// Two public lists, each fetched whole (the same file for every user, never asked about one
// site) and matched on the device: MetaMask's eth-phishing-detect, sites that impersonate
// crypto services or collect keys (DBAD licence), and Keplr's phishing-block-list, Cosmos and
// Injective phishing (Apache-2.0). A site matches when its host, or a domain it is under, is
// listed. MetaMask's allowlist exempts a host from MetaMask's list alone, as MetaMask applies
// it. Its fuzzy list (look-alikes of eight Ethereum brands, by edit distance) isn't used: a
// blocked site can't be signed for at all, so only a listed one is.

import { readAtMost, values, type Fetch } from "./pool.ts";

export const METAMASK_LIST = "https://raw.githubusercontent.com/MetaMask/eth-phishing-detect/main/src/config.json";
export const KEPLR_LIST = "https://raw.githubusercontent.com/chainapsis/phishing-block-list/main/block-list.txt";

/** The most of each list read: MetaMask's was 3.6 MB on 2026-11-30, Keplr's 20 KB. */
const MAX_METAMASK = 32 * 1024 * 1024;
const MAX_KEPLR = 4 * 1024 * 1024;
/** Fewer entries than this is a broken publish, not a list: the last good one stays (MetaMask's
 *  held 120,679 entries and Keplr's 1,361 on 2026-11-30, 118,336 and 1,348 hosts once read). */
const MIN_METAMASK = 1_000;
const MIN_KEPLR = 100;
/** Entries kept from a list, at most. */
const MAX_ENTRIES = 2_000_000;

/** A list's hosts, sorted and without repeats, for `listed`. */
export type HostList = readonly string[];
export type MetaMaskList = { block: HostList; allow: HostList };
export type Blocklists = { metamask?: MetaMaskList | null; keplr?: HostList | null };

const IPV4 = /^[0-9]{1,3}(\.[0-9]{1,3}){3}$/;

/** An entry as a browser names its host: lowercase, an international name in punycode, no
 *  trailing dot. Null for anything but a bare host of two labels or more (Keplr's list names
 *  one path, which an origin can't match). */
export function listedHost(entry: string): string | null {
  const s = entry.trim();
  if (!s || s.length > 253 || /[\s/\\:@?#]/.test(s)) return null;
  let host: string;
  try {
    host = new URL(`https://${s}/`).hostname;
  } catch {
    return null;
  }
  host = host.replace(/\.$/, "");
  return host.includes(".") && !host.startsWith("[") ? host : null;
}

function hostList(entries: readonly unknown[]): string[] {
  const out = new Set<string>();
  for (const e of entries) {
    if (out.size >= MAX_ENTRIES) break;
    const h = typeof e === "string" ? listedHost(e) : null;
    if (h) out.add(h);
  }
  return [...out].sort();
}

/** MetaMask's config (version 2: `blacklist`, `whitelist`; the newer names too). */
export function parseMetaMask(body: unknown): MetaMaskList | null {
  if (typeof body !== "object" || body === null) return null;
  const b = body as Record<string, unknown>;
  const block = b["blacklist"] ?? b["blocklist"];
  const allow = b["whitelist"] ?? b["allowlist"] ?? [];
  if (!Array.isArray(block) || !Array.isArray(allow)) return null;
  const list = { block: hostList(block), allow: hostList(allow) };
  return list.block.length >= MIN_METAMASK ? list : null;
}

/** Keplr's list: one host a line. */
export function parseKeplr(text: string): HostList | null {
  const list = hostList(text.split("\n"));
  return list.length >= MIN_KEPLR ? list : null;
}

export async function fetchMetaMaskList(fetch: Fetch, url = METAMASK_LIST): Promise<MetaMaskList> {
  const r = await fetch(url, { signal: AbortSignal.timeout(20_000) });
  if (!r.ok) throw new Error(`MetaMask's blocklist: HTTP ${r.status}`);
  const text = await readAtMost(r, MAX_METAMASK);
  // `[[],[],…]` would parse into far more than it weighs (run-4's bound on answers).
  if (values(text) > MAX_ENTRIES + 10_000) throw new Error("MetaMask's blocklist: too many entries");
  const list = parseMetaMask(JSON.parse(text));
  if (!list) throw new Error("MetaMask's blocklist: unexpected response");
  return list;
}

export async function fetchKeplrList(fetch: Fetch, url = KEPLR_LIST): Promise<HostList> {
  const r = await fetch(url, { signal: AbortSignal.timeout(20_000) });
  if (!r.ok) throw new Error(`Keplr's blocklist: HTTP ${r.status}`);
  const list = parseKeplr(await readAtMost(r, MAX_KEPLR));
  if (!list) throw new Error("Keplr's blocklist: unexpected response");
  return list;
}

/** Whether sorted `list` holds `host`. */
function holds(list: HostList, host: string): boolean {
  let lo = 0;
  let hi = list.length;
  while (lo < hi) {
    const mid = (lo + hi) >>> 1;
    const v = list[mid]!;
    if (v === host) return true;
    if (v < host) lo = mid + 1;
    else hi = mid;
  }
  return false;
}

/** The names a host matches under: itself and each domain it is under, down to two labels
 *  (`a.b.evil.com`: itself, `b.evil.com`, `evil.com`). An IP address only as itself. */
function names(host: string): string[] {
  if (IPV4.test(host)) return [host];
  const labels = host.split(".");
  const out: string[] = [];
  for (let i = 0; i + 2 <= labels.length; i++) out.push(labels.slice(i).join("."));
  return out;
}

/** Whether a site's origin (`https://host[:port]`) is on either list. */
export function siteBlocked(origin: string, lists: Blocklists): boolean {
  let host: string;
  try {
    const u = new URL(origin);
    if (u.protocol !== "https:" && u.protocol !== "http:") return false;
    host = u.hostname.replace(/\.$/, "");
  } catch {
    return false;
  }
  if (!host || host.startsWith("[")) return false;
  const all = names(host);
  const on = (list: HostList) => all.some((n) => holds(list, n));
  const mm = lists.metamask;
  return (mm != null && on(mm.block) && !on(mm.allow)) || (lists.keplr != null && on(lists.keplr));
}
