// Token logos from Choice's token lists, read here apart from fetching them (the host's
// logos.ts fetches and keeps them).
//
// Each list is fetched whole, never a question about particular tokens, so Choice learns
// nothing about what a wallet holds. Choice serves every logo through its own image proxy
// (`<api>/img?url=…&w=…&sig=…`, signed, rasters re-encoded): only those URLs are taken, never
// the upstream ones beside them.
//
// A logo is shown by denom, and a token's own logo can be anything its creator uploaded, the
// real USDT's included. So no logo is taken for a token Choice hides or calls an impersonator,
// for a flagged one, for the lists' shared placeholder, or for an unverified token named like
// a verified one or like a token on the wallet's own list: those keep their letters.

import { isObject } from "./pool.ts";
import { cleanText, knownTokens, otherForm } from "./tokens.ts";
import type { NetworkId } from "./networks.ts";

/** injective-lists' shared placeholder image: it says nothing about the token. */
const GENERIC = "63a231c0-d1c3-4901-1e28-7c4410dfaa00";

/** One token's logo as a list gives it. */
export type ListedLogo = {
  /** The token's bank denom, as the chain spells it, when it has one. */
  denom: string | null;
  /** Its ERC20 address on Injective EVM, lowercase, when it has one. */
  address: string | null;
  symbol: string;
  /** Choice's proxied URL. */
  url: string;
  verified: boolean;
  /** Hidden, an impersonator, flagged, or the placeholder: never shown. */
  barred: boolean;
  /** Its name, and whether a launchpad made it (its symbol and name are the launch's). */
  name?: string;
  launch?: boolean;
};

/** Where a wallet denom's logo is kept: an ERC20's by its address (`erc20:` and `evm:` denoms
 *  name the same token), anything else by its denom. */
export function logoKey(denom: string): string {
  const m = /^(?:erc20|evm):(0x[0-9a-fA-F]{40})$/.exec(denom);
  return m ? m[1]!.toLowerCase() : denom;
}

const text = (v: unknown) => (typeof v === "string" ? v : null);
const address = (v: unknown) => (typeof v === "string" && /^0x[0-9a-fA-F]{40}$/.test(v) ? v.toLowerCase() : null);

/** `url` when it is Choice's own image proxy at `api`, else null. */
export function choiceImage(url: unknown, api: string): string | null {
  if (typeof url !== "string" || url.length > 2048) return null;
  try {
    const u = new URL(url);
    const base = new URL(api);
    return u.protocol === "https:" && u.origin === base.origin && u.pathname === "/img" && u.searchParams.has("sig") && !u.username && !u.password ? u.href : null;
  } catch {
    return null;
  }
}

function entries(body: unknown, field: string): Record<string, unknown>[] {
  const list = isObject(body) ? body[field] : body;
  return Array.isArray(list) ? list.filter(isObject) : [];
}

/** `/registry`: every token pair the chain has, with its denom and address. */
export function registryLogos(body: unknown, api: string): ListedLogo[] {
  return entries(body, "entries").flatMap((e) => {
    const url = choiceImage(e["logo"], api);
    if (!url) return [];
    return [
      {
        denom: text(e["denom"]),
        address: address(e["address"]),
        symbol: text(e["symbol"]) ?? "",
        url,
        verified: e["verification"] === "verified",
        barred: e["hidden"] === true || e["impersonates"] != null || e["logoIsGeneric"] === true,
        name: text(e["name"]) ?? "",
        launch: e["source"] === "launchpad" && isObject(e["launch"]),
      },
    ];
  });
}

/** `/tokens`: the tokens Choice's markets have seen, by address (and bank denom). */
export function tokenLogos(body: unknown, api: string): ListedLogo[] {
  return entries(body, "tokens").flatMap((e) => {
    const url = choiceImage(e["logo"], api);
    if (!url) return [];
    const v = e["verification"];
    return [
      {
        denom: text(e["bankDenom"]),
        address: address(e["address"]),
        symbol: text(e["symbol"]) ?? "",
        url,
        verified: v === "verified",
        barred: e["hidden"] === true || e["impersonates"] != null || v === "flagged" || (text(e["logoSource"]) ?? "").includes(GENERIC),
      },
    ];
  });
}

/** `/route/tokens`: tokens on launch curves, by address only. */
export function routeLogos(body: unknown, api: string): ListedLogo[] {
  return entries(body, "tokens").flatMap((e) => {
    const url = choiceImage(e["logo"], api);
    if (!url) return [];
    return [{ denom: null, address: address(e["address"]), symbol: text(e["symbol"]) ?? "", url, verified: false, barred: e["impersonates"] != null || e["verification"] === "flagged" }];
  });
}

/** A symbol folded as the wallet shows it: cleaned as the display cleans it, NFKC, uppercase,
 *  letters and digits only. "US\u200bDT", "USD\u00adT" and "usdt " all fold to USDT (run-7:
 *  the rule compared the list's raw text, and the screen showed the cleaned one). */
export function symbolKey(s: string): string {
  return cleanText(s, 64).normalize("NFKC").toUpperCase().replace(/[^A-Z0-9]/g, "");
}

/** Latin letters beside another script's: how a lookalike spells USDT with a Cyrillic T. */
function mixedScript(s: string): boolean {
  const t = cleanText(s, 64).normalize("NFKC");
  return /\p{Script=Latin}/u.test(t) && /(?!\p{Script=Latin})\p{L}/u.test(t);
}

/** Each token's logo URL, by `logoKey`, from the lists in the order given (the first to name a
 *  token wins). */
export function choiceLogos(network: NetworkId, lists: readonly (readonly ListedLogo[])[]): Map<string, string> {
  const out = new Map<string, string>();
  const { entries, barred } = accepted(network, lists);
  for (const { keys, l } of entries) for (const k of keys) if (!barred.has(k) && !out.has(k)) out.set(k, l.url);
  return out;
}

/** A launchpad token's symbol and name as its launch gave them, by bank denom, for a token the
 *  chain names only by its denom (Sprout's first launchpad: `factory/…/shroom_11_…` is BERB).
 *  Taken only where its logo would be: not barred, not named like a verified token or one on
 *  the wallet's list. */
export function choiceNames(network: NetworkId, lists: readonly (readonly ListedLogo[])[]): Map<string, { symbol: string; name: string }> {
  const out = new Map<string, { symbol: string; name: string }>();
  const { entries, barred } = accepted(network, lists);
  for (const { l } of entries) {
    const symbol = cleanText(l.symbol, 12);
    if (l.launch && l.denom && symbol && !barred.has(logoKey(l.denom)) && !out.has(l.denom)) out.set(l.denom, { symbol, name: cleanText(l.name ?? "", 40) });
  }
  return out;
}

/** The listed tokens whose logo (and launch name) may be shown, each with its keys. */
function accepted(network: NetworkId, lists: readonly (readonly ListedLogo[])[]): { entries: { keys: string[]; l: ListedLogo }[]; barred: Set<string> } {
  const all = lists.flat();
  // A CW20 and its adapter denom are one token: the lists name a CW20 by its adapter denom
  // (SHROOM's `factory/{adapter}/inj1300x…`), and the wallet holds it as `cw20:inj1300x…`.
  const keysOf = (l: ListedLogo) => {
    const other = l.denom ? otherForm(network, l.denom) : null;
    return [l.denom ? logoKey(l.denom) : null, other, l.address].filter((k): k is string => k !== null);
  };
  // Symbols a real token holds: the wallet's own list's, and every verified token's. A token
  // one list verifies and another doesn't is still verified: the same token, by its keys.
  const listed = new Set(knownTokens(network).map((t) => symbolKey(t.symbol)));
  const verified = new Set<string>();
  const verifiedKeys = new Set<string>();
  for (const l of all) {
    if (!l.verified || l.barred) continue;
    verified.add(symbolKey(l.symbol));
    for (const k of keysOf(l)) verifiedKeys.add(k);
  }
  const ownKeys = new Set(knownTokens(network).map((t) => logoKey(t.denom)));
  const out: { keys: string[]; l: ListedLogo }[] = [];
  const barred = new Set<string>();
  for (const l of all) {
    const keys = keysOf(l);
    if (keys.length === 0) continue;
    const symbol = symbolKey(l.symbol);
    const own = keys.some((k) => ownKeys.has(k));
    const isVerified = l.verified || keys.some((k) => verifiedKeys.has(k));
    const named = symbol !== "" && (listed.has(symbol) || (!isVerified && verified.has(symbol)));
    const lookalike = !own && (named || (!isVerified && mixedScript(l.symbol)));
    if (l.barred || lookalike) {
      // Barred by any list: no other list's logo for it either.
      for (const k of keys) barred.add(k);
      continue;
    }
    out.push({ keys, l });
  }
  return { entries: out, barred };
}
