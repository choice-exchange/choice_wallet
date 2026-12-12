// Token logos from Choice (`@choice-wallet/chain`'s logos.ts reads the lists and picks which
// logos may show). Choice's token lists are fetched whole, a day at a time, and every logo on
// them is fetched in the background, checked and drawn again by the wallet at 64 pixels: so
// showing a token's logo fetches nothing, and nothing Choice sees depends on what an account
// holds. Fetched only with USD values on (Choice's price index, the same switch); what was
// kept still shows with it off.
//
// An image is decoded only when its own first bytes say it is a PNG, JPEG or WebP of a sane
// size, never an SVG (as an added chain's logo, run-2 NV1), and kept only as the small WebP the
// wallet draws of it.

import { bytesToBase64, choiceLogoNames, choiceLogos, choiceLogoSymbols, choiceNames, cleanText, confusableKey, exactName, imageSize, isTokenLogo, listedTokens, listTrust, logoKey, MAX_IMAGE_SIDE, MAX_TOKEN_KEYS, MAX_TRUST, NETWORKS, registryLogos, routeLogos, tokenLogos, type Fetch, type ListTrust, type NetworkId } from "@choice-wallet/chain";

import { capped } from "./addedchains";
import type { Store } from "./service";

/** How a logo answer names a mark: its denom and the symbol drawn beside it (a denom never
 *  holds "|"). The UI's store keys its marks the same way. */
export const logoMark = (denom: string, symbol: string) => `${denom}|${symbol}`;

const HOUR = 60 * 60_000;
/** The lists are fetched again after this long. */
const LIST_TTL_MS = 24 * HOUR;
/** After a failed try, the next is at most this soon. */
const RETRY_MS = HOUR;
/** A list's body, and an image, as fetched: anything bigger is refused unread. */
const MAX_LIST = 4 * 1024 * 1024;
const MAX_IMAGE = 256 * 1024;
/** Images fetched at once, and kept between writes to disk. */
const AT_ONCE = 4;
const WRITE_EVERY = 40;
/** The most logos kept per network. */
const MAX_LOGOS = 3000;
/** The width asked of Choice's proxy (it snaps to 32, 64, 128, 256 or 512). */
const WIDTH = 64;

/** What is kept per network: the lists' logo URLs by `logoKey`, and each URL's image (the
 *  wallet's WebP data URL). */
/** `names`: launchpad tokens' symbols and names, by bank denom (`choiceNames`). `trust`: what
 *  the lists say of each token beyond its logo (`listTrust`), for the swap picker. */
type Named = { symbol: string; name: string };
/** `symbols`: the folded name (`confusableKey`) each key's logo was vetted under. */
type Kept = { at: number; keys: Record<string, string>; symbols?: Record<string, string>; exact?: Record<string, string>; images: Record<string, string>; names?: Record<string, Named>; trust?: ListTrust; trustAt?: number; rules?: number };

/** How `choiceLogos` matches logos to tokens. A list kept under other rules is read again at
 *  once rather than after its day (2: a CW20 by its adapter denom, #43; 3: launch names; 4:
 *  the lists' flags kept for the swap picker; 5: names compared as they look, and the lists'
 *  shared names; 6: each logo shown only beside the name it was vetted under, run-8; 7: one
 *  vetted under an empty fold only beside its exact name, run-9). */
const LOGO_RULES = 7;
/** The first rules the lists' flags were kept under as they are now. */
const TRUST_RULES = 5;
/** The fewest tokens each list counts with for the flags (mainnet's have about 35, 1,100 and
 *  370): fewer is an answer cut short or empty, so no reading. */
export const MIN_LISTED = { tokens: 15, registry: 500, route: 150 } as const;
/** The lists' flags count for the swap picker this long after they were read (with USD values
 *  off they aren't read again). */
const TRUST_TTL_MS = 7 * 24 * HOUR;

export interface LogosDeps {
  fetch: Fetch;
  local: Store;
  /** An image drawn `LOGO_SIDE` square, as a WebP data URL; null if it can't be. Absent (tests):
   *  a small WebP or PNG is kept as it came. */
  resize?(bytes: Uint8Array): Promise<string | null>;
  /** Whether Choice may be asked (USD values on). */
  allowed(): Promise<boolean>;
  now?: () => number;
}

export function createLogos(d: LogosDeps) {
  const now = d.now ?? Date.now;
  const item = (network: NetworkId) => `cache_logos_${network}`;
  const memory = new Map<NetworkId, Promise<Kept>>();
  const running = new Map<NetworkId, Promise<void>>();
  /** When a refresh last failed, per network (in memory: a new worker tries again). */
  const failedAt = new Map<NetworkId, number>();

  function kept(network: NetworkId): Promise<Kept> {
    let k = memory.get(network);
    if (!k) {
      k = d.local.get([item(network)]).then((r) => read(r[item(network)]));
      memory.set(network, k);
    }
    return k;
  }

  /** What may be read back: anything else is dropped. */
  function read(v: unknown): Kept {
    const out: Kept = { at: 0, keys: {}, images: {} };
    if (typeof v !== "object" || v === null) return out;
    const o = v as Record<string, unknown>;
    if (typeof o["at"] === "number" && o["rules"] === LOGO_RULES) out.at = o["at"];
    for (const [k, u] of Object.entries((o["keys"] ?? {}) as Record<string, unknown>)) if (typeof u === "string" && u.startsWith("https://")) out.keys[k] = u;
    out.symbols = {};
    for (const [k, f] of Object.entries((o["symbols"] ?? {}) as Record<string, unknown>)) if (typeof f === "string" && /^[A-Z0-9]{0,64}$/.test(f)) out.symbols[k] = f;
    out.exact = {};
    for (const [k, n] of Object.entries((o["exact"] ?? {}) as Record<string, unknown>)) if (typeof n === "string" && n.length <= 64) out.exact[k] = n;
    for (const [u, img] of Object.entries((o["images"] ?? {}) as Record<string, unknown>)) if (isTokenLogo(img)) out.images[u] = img;
    out.names = {};
    for (const [dn, n] of Object.entries((o["names"] ?? {}) as Record<string, unknown>)) {
      const v = n as Partial<Named> | null;
      if (typeof v?.symbol === "string" && typeof v.name === "string" && cleanText(v.symbol, 12)) out.names[dn] = { symbol: cleanText(v.symbol, 12), name: cleanText(v.name, 40) };
    }
    const t = o["trust"] as Partial<Record<keyof ListTrust, unknown>> | undefined;
    const strings = (v: unknown, max = MAX_TRUST) => (Array.isArray(v) && v.length <= max && v.every((x) => typeof x === "string") ? (v as string[]) : null);
    const [flagged, verifiedKeys, verifiedSymbols, ambiguous] = [strings(t?.flagged), strings(t?.verifiedKeys), strings(t?.verifiedSymbols), strings(t?.ambiguous)];
    const named = namedOf(t?.named);
    // The flags are as rules 5 wrote them: kept across a later bump of the logo rules.
    const trustRules = typeof o["at"] === "number" && typeof o["rules"] === "number" && o["rules"] >= TRUST_RULES && o["rules"] <= LOGO_RULES;
    if (trustRules && typeof o["trustAt"] === "number" && flagged && verifiedKeys && verifiedSymbols && ambiguous && named) {
      // `traded` came later: a reading kept before it has none, so no token joins by it, and
      // the lists are read again now rather than in a day (its flags still count meanwhile).
      const traded = (strings(t?.traded) ?? []).filter((a) => /^0x[0-9a-f]{40}$/.test(a));
      out.trust = { flagged, verifiedKeys, verifiedSymbols, ambiguous, named, traded };
      out.trustAt = o["trustAt"];
      if (!Array.isArray(t?.traded)) out.at = 0;
    }
    return out;
  }

  /** `ListTrust.named` as written: folded names, each with one token's keys. */
  function namedOf(v: unknown): Record<string, string[]> | null {
    if (typeof v !== "object" || v === null || Array.isArray(v)) return null;
    const all = Object.entries(v as Record<string, unknown>);
    if (all.length > MAX_TRUST) return null;
    const out: Record<string, string[]> = {};
    for (const [n, ks] of all) {
      if (!/^[A-Z0-9]{1,64}$/.test(n) || !Array.isArray(ks) || ks.length === 0 || ks.length > MAX_TOKEN_KEYS || !ks.every((k) => typeof k === "string")) return null;
      out[n] = ks as string[];
    }
    return out;
  }

  async function save(network: NetworkId, k: Kept) {
    memory.set(network, Promise.resolve(k));
    await d.local.set({ [item(network)]: { at: k.at, keys: k.keys, symbols: k.symbols ?? {}, exact: k.exact ?? {}, images: k.images, names: k.names ?? {}, ...(k.trust ? { trust: k.trust, trustAt: k.trustAt ?? 0 } : {}), rules: LOGO_RULES } });
  }

  /** A list's body. */
  async function list(url: string): Promise<unknown> {
    const res = await d.fetch(url, { headers: { accept: "application/json" }, signal: AbortSignal.timeout(20_000) });
    if (!res.ok) {
      void res.body?.cancel().catch(() => {});
      throw new Error(`logos: HTTP ${res.status}`);
    }
    const bytes = await capped(res, MAX_LIST);
    if (!bytes) throw new Error("logos: list too large");
    return JSON.parse(new TextDecoder().decode(bytes)) as unknown;
  }

  /** One logo, as the wallet keeps it, or null. */
  async function image(url: string): Promise<string | null> {
    try {
      const res = await d.fetch(url, { signal: AbortSignal.timeout(10_000) });
      if (!res.ok) {
        void res.body?.cancel().catch(() => {});
        return null;
      }
      const bytes = await capped(res, MAX_IMAGE);
      const head = bytes ? imageSize(bytes) : null;
      if (!bytes || !head || head.width > MAX_IMAGE_SIDE || head.height > MAX_IMAGE_SIDE) return null;
      const drawn = d.resize ? await d.resize(bytes) : `data:${head.type};base64,${bytesToBase64(bytes)}`;
      return isTokenLogo(drawn) ? drawn : null;
    } catch {
      return null;
    }
  }

  /** The lists again, then every logo on them not kept yet (those no longer listed go). */
  async function refresh(network: NetworkId): Promise<void> {
    const api = NETWORKS[network].choice.api;
    const q = `logoWidth=${WIDTH}`;
    // Choice's markets' tokens first (its own app's order), then every token pair, then
    // the launch curves'. A list that doesn't answer leaves the others.
    const bodies = await Promise.all([
      list(`${api}/tokens?exclude=dormant&${q}`).catch(() => null),
      list(`${api}/registry?${q}`).catch(() => null),
      list(`${api}/route/tokens?${q}`).catch(() => null),
    ]);
    const [tokens, registry, route] = bodies;
    if (bodies.every((b) => b === null)) throw new Error("logos: no list answered");
    const before = await kept(network);
    const answered = [tokens !== null ? tokenLogos(tokens, api) : null, registry !== null ? registryLogos(registry, api) : null, route !== null ? routeLogos(route, api) : null].filter((l) => l !== null);
    const keys = Object.fromEntries([...choiceLogos(network, answered)].slice(0, MAX_LOGOS));
    const folds = choiceLogoSymbols(network, answered);
    const symbols = Object.fromEntries(Object.keys(keys).map((k) => [k, folds.get(k) ?? ""]));
    // A logo vetted under an empty fold matches only the exact name it was vetted under (run-9).
    const exactNames = choiceLogoNames(network, answered);
    const exact = Object.fromEntries(Object.keys(keys).filter((k) => symbols[k] === "").map((k) => [k, exactNames.get(k) ?? ""]));
    const names = Object.fromEntries([...choiceNames(network, answered)].slice(0, MAX_LOGOS));
    // The flags count only from a whole reading: every list answered with as many tokens as it
    // plausibly has (an impersonator flagged on one that didn't would pass), and none past what
    // is kept. Else the last whole reading is kept, as long as it counts.
    const listed = [listedTokens(tokens, "tokens", MIN_LISTED.tokens), listedTokens(registry, "entries", MIN_LISTED.registry), listedTokens(route, "tokens", MIN_LISTED.route)];
    const reading = listed[0] && listed[1] && listed[2] ? listTrust(network, [listed[0], listed[1], listed[2]]) : null;
    const trust = reading ?? before.trust;
    const trustAt = reading ? now() : before.trustAt;
    const wanted = new Set(Object.values(keys));
    const images = Object.fromEntries(Object.entries(before.images).filter(([u]) => wanted.has(u)));
    const k: Kept = { at: now(), keys, symbols, exact, images, names, ...(trust && trustAt !== undefined ? { trust, trustAt } : {}), rules: LOGO_RULES };
    await save(network, k);
    const todo = [...wanted].filter((u) => !images[u]);
    let since = 0;
    const next = async (): Promise<void> => {
      for (let u = todo.shift(); u !== undefined; u = todo.shift()) {
        const got = await image(u);
        if (got) {
          k.images[u] = got;
          if (++since >= WRITE_EVERY) {
            since = 0;
            await save(network, k);
          }
        }
      }
    };
    await Promise.all(Array.from({ length: AT_ONCE }, next));
    await save(network, k);
  }

  /** Refresh when the lists are a day old and Choice may be asked: once at a time, in the
   *  background (this returns once it has started). */
  async function freshen(network: NetworkId, k: Kept): Promise<void> {
    if (running.has(network) || now() - k.at < LIST_TTL_MS || now() - (failedAt.get(network) ?? 0) < RETRY_MS) return;
    if (!(await d.allowed())) return;
    if (running.has(network)) return;
    const job = refresh(network)
      .catch(() => void failedAt.set(network, now()))
      .finally(() => running.delete(network));
    running.set(network, job);
  }

  /** The kept logos of the tokens marked (each by its denom and the symbol drawn beside it)
   *  that have one, by `logoMark`, and whether a refresh is fetching more (the UI asks again
   *  for those it lacks). A logo shows only beside a name that folds as the one it was vetted
   *  under: a token renamed since (its chain metadata changed) keeps its letters (run-8).
   *  Reads only what is kept; a refresh may start behind it. */
  async function logos(network: NetworkId, marks: readonly { denom: string; symbol: string }[]): Promise<{ logos: Record<string, string>; pending: boolean }> {
    const k = await kept(network);
    await freshen(network, k);
    const out: Record<string, string> = {};
    for (const m of marks.slice(0, 500)) {
      if (typeof m?.denom !== "string" || typeof m.symbol !== "string") continue;
      const key = logoKey(m.denom);
      const u = k.keys[key];
      const fold = confusableKey(m.symbol);
      if (!u || k.symbols?.[key] !== fold) continue;
      // An empty fold is no name: letters the fold can't read never match it, and a logo vetted
      // under one shows only beside the exact name it was vetted under (run-9).
      if (fold === "" && (k.exact?.[key] === undefined || k.exact[key] !== exactName(m.symbol))) continue;
      const img = k.images[u];
      if (img) out[logoMark(m.denom, m.symbol)] = img;
    }
    return { logos: out, pending: running.has(network) };
  }

  /** The refresh running now, if any (tests). */
  const settled = (network: NetworkId) => running.get(network) ?? Promise.resolve();

  /** The launch names kept for `network` (read again in the background when a day old). */
  async function names(network: NetworkId): Promise<Record<string, Named>> {
    const k = await kept(network);
    void freshen(network, k);
    return k.names ?? {};
  }

  /** What Choice's lists say of tokens beyond their logos, for the swap picker; null when they
   *  haven't been read whole in the past week (read again in the background when a day old). */
  async function trust(network: NetworkId): Promise<ListTrust | null> {
    const k = await kept(network);
    void freshen(network, k);
    return k.trust && k.trustAt !== undefined && now() - k.trustAt < TRUST_TTL_MS ? k.trust : null;
  }

  return { logos, names, trust, refresh, settled };
}
