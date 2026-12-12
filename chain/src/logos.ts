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
// a verified one or like a token on the wallet's own list (names compared as they look, so
// AT0M and ÌNJ are named like ATOM and INJ): those keep their letters.

import { isObject } from "./pool.ts";
import { boundErc20, cleanText, knownTokens, otherForm } from "./tokens.ts";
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

/** Letters drawn like a basic Latin one that no Unicode decomposition maps to it: Latin's own
 *  barred and small-capital letters, and Cyrillic's, Greek's, Cherokee's, Lisu's and Coptic's
 *  look-alikes (Unicode's confusables, TR39), and the currency signs and bar drawn on a
 *  letter. */
const HOMOGLYPHS: Readonly<Record<string, string>> = {
  ...pairs("ꓮAꓐBꓚCꓓDꓰEꓝFꓖGꓧHꓲIꓙJꓗKꓡLꓟMꓠNꓳOꓑPꓣRꓢSꓔTꓴUꓦVꓪWꓫXꓬYꓜZ"),
  ...pairs("ⲀAⲂBⲤCⲈEⲌZⲎHⲒIⲔKⲘMⲚNⲞOⲢPⲦTⲨYⲬXⲁaⲃbⲥcⲉeⲍzⲏhⲓiⲕkⲙmⲛnⲟoⲣpⲧtⲩyⲭx"),
  ...pairs("ıiȷjłlŁLđdĐDðdÐDħhĦHŧtŦTøoØOƀbɃBɨiƗIǀIǃIɑaɡgɩiɪIʟLʀRʏYʙBʜHɢGɴNǫQ|I"),
  ...pairs("ᴀAᴄCᴅDᴇEꜰFᴊJᴋKᴍMᴏOᴘPꜱSᴛTᴜUᴠVᴡWᴢZ"),
  ...pairs("АAВBЕEЅSІIЈJКKМMНHОOРPСCТTУYХXҮYӀIԀDԚQԜWаaвBеeѕsіiјjкkмMнHоoрpсcтTуyхxүyӏlԁdԛqԝwһh"),
  ...pairs("ΑAΒBΕEΖZΗHΙIΚKΜMΝNΟOΡPΤTΥYΧXϹCͿJαaιiκkνvοoρpτtυuχxϲcϳjωw"),
  ...pairs("ᎪAᏴBᏟCᎬEᎻHᎫJᏦKᎷMᏢPᏚSᎢTᏔWᏃZՕOօoսu"),
  ...pairs("$S₮T€E₿B¢C£L¥Y₦N₱P₳A"),
};
function pairs(s: string): Record<string, string> {
  const cs = [...s];
  const out: Record<string, string> = {};
  for (let i = 0; i + 1 < cs.length; i += 2) out[cs[i]!] = cs[i + 1]!;
  return out;
}

/** A symbol folded to what it looks like, for telling whether two tokens are named alike:
 *  cleaned as the display cleans it, accents taken off (NFKD), each look-alike letter as the
 *  Latin one it imitates, uppercase, letters and digits only, and the letters and digits drawn
 *  alike as one (0 as O; 1, L and I as I; 5 as S; rn as m, vv as w). ǀNJ, ÌNJ, INᴊ and lNJ all
 *  fold to INJ; USDŤ and USĐT to USDT; AT0M to ATOM. Only ever compared, never shown. */
export function confusableKey(s: string): string {
  const t = cleanText(s, 64).normalize("NFKD").replace(/\p{M}/gu, "");
  let out = "";
  for (const ch of t) out += HOMOGLYPHS[ch] ?? ch;
  return out
    .replace(/rn/g, "m")
    .replace(/vv/g, "w")
    .toUpperCase()
    .replace(/[^A-Z0-9]/g, "")
    .replace(/0/g, "O")
    .replace(/[1L]/g, "I")
    .replace(/5/g, "S");
}

/** A letter or digit outside basic Latin's, after NFKC: never in a name the wallet vouches for
 *  (a look-alike all of Latin letters, as INᴊ or USDŤ, isn't mixed-script). */
export function beyondAscii(s: string): boolean {
  return /(?![A-Za-z0-9])[\p{L}\p{N}]/u.test(cleanText(s, 64).normalize("NFKC"));
}

/** Latin letters beside another script's: how a lookalike spells USDT with a Cyrillic T. */
export function mixedScript(s: string): boolean {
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

/** The folded symbol (`confusableKey`) each logo of `choiceLogos` was accepted under, by the
 *  same key: a logo shows only beside a name that folds the same (run-8: chain metadata can
 *  rename a listed token after its logo was vetted). */
export function choiceLogoSymbols(network: NetworkId, lists: readonly (readonly ListedLogo[])[]): Map<string, string> {
  const out = new Map<string, string>();
  const { entries, barred } = accepted(network, lists);
  for (const { keys, l } of entries) for (const k of keys) if (!barred.has(k) && !out.has(k)) out.set(k, confusableKey(l.symbol));
  return out;
}

/** For each logo of `choiceLogos` accepted under an empty fold (a name with no Latin letter or
 *  digit the fold reads: emoji, no symbol, a verified non-Latin name), the exact name it was
 *  accepted under, cleaned and NFKC: an empty fold is no name, so only that one matches
 *  (run-9: any name the fold can't read, like a renamed ᑌᔕᗪᑕ, folded to it too). */
export function choiceLogoNames(network: NetworkId, lists: readonly (readonly ListedLogo[])[]): Map<string, string> {
  const out = new Map<string, string>();
  const { entries, barred } = accepted(network, lists);
  for (const { keys, l } of entries) for (const k of keys) if (!barred.has(k) && !out.has(k) && confusableKey(l.symbol) === "") out.set(k, exactName(l.symbol));
  return out;
}

/** A name as an empty-fold logo is matched by: cleaned as the display cleans it, NFKC. */
export function exactName(s: string): string {
  return cleanText(s, 64).normalize("NFKC");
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
  // Compared folded (`confusableKey`): AT0M is named like ATOM.
  const listed = new Set(knownTokens(network).map((t) => confusableKey(t.symbol)));
  const verified = new Set<string>();
  const verifiedKeys = new Set<string>();
  for (const l of all) {
    if (!l.verified || l.barred) continue;
    verified.add(confusableKey(l.symbol));
    for (const k of keysOf(l)) verifiedKeys.add(k);
  }
  const ownKeys = new Set(knownTokens(network).map((t) => logoKey(t.denom)));
  const out: { keys: string[]; l: ListedLogo }[] = [];
  const barred = new Set<string>();
  for (const l of all) {
    const keys = keysOf(l);
    if (keys.length === 0) continue;
    const symbol = confusableKey(l.symbol);
    const own = keys.some((k) => ownKeys.has(k));
    const isVerified = l.verified || keys.some((k) => verifiedKeys.has(k));
    const named = symbol !== "" && (listed.has(symbol) || (!isVerified && verified.has(symbol)));
    // A name of letters or digits the fold can't read at all is no sign it is unlike a listed
    // one: an unverified one keeps its letters, as the swap picker's rule refuses it (run-8).
    const unread = !isVerified && symbol === "" && /[\p{L}\p{N}]/u.test(cleanText(l.symbol, 64));
    const lookalike = !own && (named || unread || (!isVerified && mixedScript(l.symbol)));
    if (l.barred || lookalike) {
      // Barred by any list: no other list's logo for it either.
      for (const k of keys) barred.add(k);
      continue;
    }
    out.push({ keys, l });
  }
  return { entries: out, barred };
}

/** One token as a list names it, with a logo or without: what the swap picker weighs. */
/** `pools`: how many pools Choice prices it in (`/tokens`' `stats.pools`; 0 elsewhere). */
export type ListedToken = { denom: string | null; address: string | null; symbol: string; verified: boolean; suspect: boolean; pools: number };

/** Every token a list names (`/registry`'s entries, `/tokens`' and `/route/tokens`' tokens):
 *  suspect when Choice hides it, calls it an impersonator or flags it. Null unless the body's
 *  `field` is a list of at least `min` tokens: an empty or cut answer (`{}`, `{"tokens":null}`,
 *  a handful) is no reading, never a reading that flags nothing. */
export function listedTokens(body: unknown, field: "entries" | "tokens", min: number): ListedToken[] | null {
  const list = isObject(body) ? body[field] : null;
  if (!Array.isArray(list)) return null;
  const out = list.filter(isObject).map((e) => ({
    denom: text(e["denom"]) ?? text(e["bankDenom"]),
    address: address(e["address"]),
    symbol: text(e["symbol"]) ?? "",
    verified: e["verification"] === "verified",
    suspect: e["hidden"] === true || e["impersonates"] != null || e["verification"] === "flagged",
    pools: poolsOf(e["stats"]),
  }));
  return out.length >= min ? out : null;
}

/** A `/tokens` entry's pool count, when it gives one: a whole number up to 1,000. */
function poolsOf(stats: unknown): number {
  const n = isObject(stats) ? stats["pools"] : undefined;
  return typeof n === "number" && Number.isInteger(n) && n >= 0 && n <= 1000 ? n : 0;
}

/** What Choice's lists say of tokens beyond their logos, kept for the swap picker. By
 *  `logoKey`, the CW20 and adapter forms, and address: `flagged`, the keys of tokens Choice
 *  hides, calls an impersonator or flags; `verifiedKeys`, those of tokens it verifies. By name,
 *  folded (`confusableKey`): `verifiedSymbols`, verified tokens' names; `ambiguous`, names two
 *  or more unverified tokens on the lists share; `named`, each other name one unverified token
 *  on the lists holds alone, with that token's keys. */
/** `traded`: the addresses (lowercase) of the tokens on the first list (`/tokens`, Choice's
 *  active markets) that are in at least one of its pools and flagged by no list: Choice's swap
 *  routes these, including tokens it prices over CosmWasm (checked on mainnet 2026-12-09:
 *  QUNT, SHROOM, SAI, 1MORE and MOTION route; the CosmWasm-priced tokens off that list don't). */
export type ListTrust = { flagged: string[]; verifiedKeys: string[]; verifiedSymbols: string[]; ambiguous: string[]; named: Record<string, string[]>; traded: string[] };

/** The most of each kind kept (Choice's lists name a few thousand tokens), and the most keys
 *  one token has (its denom, its CW20 form, its address). */
export const MAX_TRUST = 20_000;
export const MAX_TOKEN_KEYS = 8;

/** The lists weighed together, each token once however many lists or entries name it
 *  (entries sharing a key are one token). Null when a kind is past `MAX_TRUST`: a reading too
 *  big to keep whole is no reading, never one cut short. */
export function listTrust(network: NetworkId, lists: readonly (readonly ListedToken[])[]): ListTrust | null {
  const keysOf = (l: ListedToken) => [l.denom ? logoKey(l.denom) : null, l.denom ? otherForm(network, l.denom) : null, l.address].filter((k): k is string => k !== null);
  const all = lists.flat();
  const parent = all.map((_, i) => i);
  const root = (i: number): number => {
    while (parent[i] !== i) {
      parent[i] = parent[parent[i]!]!;
      i = parent[i]!;
    }
    return i;
  };
  const byKey = new Map<string, number>();
  all.forEach((l, i) => {
    for (const k of keysOf(l)) {
      const j = byKey.get(k);
      if (j === undefined) byKey.set(k, i);
      else parent[root(i)] = root(j);
    }
  });
  type Token = { keys: Set<string>; names: Set<string>; suspect: boolean; verified: boolean };
  const tokens = new Map<number, Token>();
  all.forEach((l, i) => {
    const keys = keysOf(l);
    if (keys.length === 0) return;
    const r = root(i);
    const t = tokens.get(r) ?? { keys: new Set<string>(), names: new Set<string>(), suspect: false, verified: false };
    for (const k of keys) t.keys.add(k);
    const name = confusableKey(l.symbol);
    if (name) t.names.add(name);
    t.suspect ||= l.suspect;
    t.verified ||= l.verified;
    tokens.set(r, t);
  });
  const flagged = new Set<string>();
  const verifiedKeys = new Set<string>();
  const verifiedSymbols = new Set<string>();
  for (const t of tokens.values()) {
    // Flagged by any list: verified by none.
    if (t.suspect) for (const k of t.keys) flagged.add(k);
    else if (t.verified) {
      for (const k of t.keys) verifiedKeys.add(k);
      for (const n of t.names) verifiedSymbols.add(n);
    }
  }
  // The other names, with the unverified tokens holding each.
  const holders = new Map<string, Token[]>();
  for (const t of tokens.values()) {
    if (t.suspect || t.verified) continue;
    for (const n of t.names) {
      if (verifiedSymbols.has(n)) continue;
      const h = holders.get(n);
      if (h) h.push(t);
      else holders.set(n, [t]);
    }
  }
  const ambiguous: string[] = [];
  const named: Record<string, string[]> = {};
  for (const [n, ts] of holders) {
    // More keys than one token has: entries joined by a list's mistake, so ambiguous too.
    if (ts.length > 1 || ts[0]!.keys.size > MAX_TOKEN_KEYS) ambiguous.push(n);
    else named[n] = [...ts[0]!.keys];
  }
  const traded = new Set<string>();
  (lists[0] ?? []).forEach((l, i) => {
    if (l.address && l.pools > 0 && !l.suspect && !tokens.get(root(i))?.suspect) traded.add(l.address.toLowerCase());
  });
  const out: ListTrust = { flagged: [...flagged], verifiedKeys: [...verifiedKeys], verifiedSymbols: [...verifiedSymbols], ambiguous, named, traded: [...traded] };
  return [out.flagged, out.verifiedKeys, out.verifiedSymbols, out.ambiguous, Object.keys(named), out.traded].every((x) => x.length <= MAX_TRUST) ? out : null;
}

/** What the rule says of a token: `ok`, it may be named "On Choice"; `verified`, Choice
 *  verifies this very token; `alike`, refused only because unverified tokens on the lists share
 *  its name and nothing tells the real one (still offered, only not named so). */
export type OnChoice = { ok: boolean; verified: boolean; alike: boolean };

/** Whether a token off the wallet's list may be named as one Choice trades ("On Choice" in
 *  the swap picker): by the rules a logo is taken by (`accepted`), and stricter. Never one
 *  Choice hides, calls an impersonator or flags; never one whose name has a letter or digit
 *  beyond basic Latin's; and, names compared folded (`confusableKey`), never one named like a
 *  token on the wallet's list or, unless Choice verifies it, like a verified token, like a
 *  token on the lists it isn't, or like two unverified tokens there (`alike`). Without Choice's
 *  lists (never read whole, or over a week old) nothing is: the flags are what tell an
 *  impersonator from the real token. The rule answers for a token's `keys` (its denom and,
 *  when it has one, its ERC20 address) and symbol, or with a null symbol for the flags alone
 *  (before a token is read). */
export function onChoiceRule(network: NetworkId, trust: ListTrust | null): (keys: readonly string[], symbol: string | null) => OnChoice {
  const no: OnChoice = { ok: false, verified: false, alike: false };
  if (!trust) return () => no;
  const flagged = new Set(trust.flagged);
  const verifiedKeys = new Set(trust.verifiedKeys);
  const verifiedSymbols = new Set(trust.verifiedSymbols);
  const ambiguous = new Set(trust.ambiguous);
  const named = new Map(Object.entries(trust.named).map(([n, ks]) => [n, new Set(ks)] as const));
  const own = new Set(knownTokens(network).flatMap((t) => [logoKey(t.denom), boundErc20(network, t.denom)?.toLowerCase() ?? null].filter((k): k is string => k !== null)));
  const listed = new Set(knownTokens(network).map((t) => confusableKey(t.symbol)));
  return (keys, symbol) => {
    const ks = keys.map((k) => logoKey(k));
    if (ks.some((k) => flagged.has(k))) return no;
    const verified = ks.some((k) => verifiedKeys.has(k));
    if (symbol === null) return { ok: true, verified, alike: false };
    // The wallet's own token in another form (USDT's ERC20 for its bank denom).
    if (ks.some((k) => own.has(k))) return { ok: true, verified, alike: false };
    const name = confusableKey(symbol);
    if (!name || beyondAscii(symbol) || listed.has(name)) return no;
    if (!verified) {
      if (verifiedSymbols.has(name)) return no;
      const holder = named.get(name);
      if (holder && !ks.some((k) => holder.has(k))) return no;
      if (ambiguous.has(name)) return { ok: false, verified, alike: true };
    }
    return { ok: true, verified, alike: false };
  };
}
