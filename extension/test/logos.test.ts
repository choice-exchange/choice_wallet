// Token logos from Choice through the host: the whole lists, then every logo on them in the
// background, kept as the wallet drew it; the UI reads only what is kept. Nothing is asked of
// Choice with USD values off.

import assert from "node:assert/strict";
import { test } from "node:test";

import { MAX_TRUST } from "@choice-wallet/chain";

import { createLogos, logoMark, MIN_LISTED } from "../src/host/logos";
import { memory } from "./fake";

const API = "https://evm-api.choice.exchange";
const img = (id: string) => `${API}/img?url=${id}&w=64&sig=s${id}`;
const USDT = "peggy0xdAC17F958D2ee523a2206206994597C13D831ec7";
const SAI = "factory/inj10aa0h5s0xwzv95a8pjhwluxcm5feeqygdk3lkm/SAI";
const SAI_EVM = "evm:0x8dc3ecb97e6e5f08cd490ba3089da0bb9d59ccb4";
/** Marks as the UI draws them: each token beside its listed symbol. */
const SYMBOL: Record<string, string> = { [USDT]: "USDT", [SAI]: "SAI", [SAI_EVM]: "SAI", "factory/inj1x/BIG": "BIG", inj: "INJ" };
const marks = (...ds: string[]) => ds.map((denom) => ({ denom, symbol: SYMBOL[denom] ?? denom }));
const mark = (d: string) => logoMark(d, SYMBOL[d] ?? d);

/** A PNG's first bytes, declaring `side` × `side`. */
function png(side: number): Uint8Array {
  const b = new Uint8Array(40);
  b.set([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 13, 0x49, 0x48, 0x44, 0x52]);
  new DataView(b.buffer).setUint32(16, side);
  new DataView(b.buffer).setUint32(20, side);
  return b;
}
const svg = new TextEncoder().encode("<svg xmlns='http://www.w3.org/2000/svg'/>");

function choice() {
  const asked: string[] = [];
  const images: Record<string, Uint8Array> = { [img("usdt")]: png(64), [img("sai")]: png(64), [img("kiwi")]: svg, [img("big")]: png(4096) };
  const fetch = async (input: string | URL | Request): Promise<Response> => {
    const url = String(input);
    asked.push(url);
    const u = new URL(url);
    if (u.pathname === "/tokens") return Response.json({ tokens: [{ address: "0x88f7f2b685f9692caf8c478f5badf09ee9b1cc13", bankDenom: USDT, symbol: "USDT", logo: img("usdt"), verification: "verified", logoSource: "x" }], cursor: null });
    if (u.pathname === "/registry")
      return Response.json({
        entries: [
          { denom: SAI, address: "0x8dc3ecb97e6e5f08cd490ba3089da0bb9d59ccb4", symbol: "SAI", logo: img("sai"), verification: "unverified" },
          { denom: "factory/inj1x/BIG", address: null, symbol: "BIG", logo: img("big"), verification: "unverified" },
        ],
      });
    if (u.pathname === "/route/tokens") return new Response("down", { status: 503 });
    const bytes = images[url];
    return bytes ? new Response(bytes, { headers: { "content-type": "image/png" } }) : new Response("no", { status: 404 });
  };
  return { asked, fetch };
}

test("logos come from Choice's whole lists, drawn and kept; the UI reads only what is kept", async () => {
  const c = choice();
  const local = memory();
  const logos = createLogos({ fetch: c.fetch, local, allowed: async () => true });
  // Nothing kept yet: none, and the lists are fetched behind it (the UI asks again).
  assert.deepEqual(await logos.logos("mainnet", marks(USDT, SAI)), { logos: {}, pending: true });
  await logos.settled("mainnet");
  const { logos: got, pending } = await logos.logos("mainnet", marks(USDT, SAI, SAI_EVM, "factory/inj1x/BIG", "inj"));
  assert.equal(pending, false);
  assert.deepEqual(Object.keys(got).sort(), [mark(SAI), mark(USDT), mark(SAI_EVM)].sort());
  assert.match(got[mark(USDT)]!, /^data:image\/png;base64,/);
  // Run-8: beside another name (the token's chain metadata renamed it), no logo; a name that
  // only looks different (spaces, case, a look-alike letter) folds the same and keeps it.
  assert.deepEqual((await logos.logos("mainnet", [{ denom: SAI, symbol: "USDT" }])).logos, {});
  assert.deepEqual(Object.keys((await logos.logos("mainnet", [{ denom: SAI, symbol: " sai" }])).logos), [logoMark(SAI, " sai")]);
  // Whole lists only: never a question naming a token the account holds.
  const lists = c.asked.filter((u) => !u.includes("/img?"));
  assert.deepEqual(lists.map((u) => new URL(u).pathname).sort(), ["/registry", "/route/tokens", "/tokens"]);
  // Every listed logo was fetched (an SVG and a huge picture are dropped unread past their
  // headers), each once.
  assert.equal(c.asked.filter((u) => u.includes("/img?")).length, 3);
  // A new worker reads them from disk, and asks nothing for a day.
  const again = createLogos({ fetch: c.fetch, local, allowed: async () => true });
  const before = c.asked.length;
  assert.deepEqual(Object.keys((await again.logos("mainnet", marks(USDT))).logos), [mark(USDT)]);
  await again.settled("mainnet");
  assert.equal(c.asked.length, before);
});

// Run-9: a logo vetted under an empty fold (an emoji name, a verified non-Latin one) showed
// beside any name the fold can't read, such as a token renamed ᑌᔕᗪᑕ. It shows only beside the
// exact name it was vetted under.
test("a logo vetted under a name the fold can't read shows only beside that exact name", async () => {
  const FROG = "factory/inj1x/FROG";
  const DOGE = "factory/inj1x/DOGE";
  const images: Record<string, Uint8Array> = { [img("frog")]: png(64), [img("doge")]: png(64) };
  const fetch = async (input: string | URL | Request): Promise<Response> => {
    const url = String(input);
    const u = new URL(url);
    if (u.pathname === "/registry")
      return Response.json({
        entries: [
          { denom: FROG, address: null, symbol: "🐸", logo: img("frog"), verification: "unverified" },
          { denom: DOGE, address: null, symbol: "ドージ", logo: img("doge"), verification: "verified" },
        ],
      });
    if (u.pathname === "/tokens" || u.pathname === "/route/tokens") return new Response("down", { status: 503 });
    const bytes = images[url];
    return bytes ? new Response(bytes, { headers: { "content-type": "image/png" } }) : new Response("no", { status: 404 });
  };
  const logos = createLogos({ fetch, local: memory(), allowed: async () => true });
  await logos.logos("mainnet", [{ denom: FROG, symbol: "🐸" }]);
  await logos.settled("mainnet");
  const shown = async (denom: string, symbol: string) => Object.keys((await logos.logos("mainnet", [{ denom, symbol }])).logos);
  assert.deepEqual(await shown(FROG, "🐸"), [logoMark(FROG, "🐸")]);
  assert.deepEqual(await shown(DOGE, "ドージ"), [logoMark(DOGE, "ドージ")]);
  for (const renamed of ["ᑌᔕᗪᑕ", "ᑌᔕᗪㄒ", "🐶", ""]) {
    assert.deepEqual(await shown(FROG, renamed), [], renamed);
    assert.deepEqual(await shown(DOGE, renamed), [], renamed);
  }
});

test("with USD values off, Choice isn't asked", async () => {
  const c = choice();
  const logos = createLogos({ fetch: c.fetch, local: memory(), allowed: async () => false });
  assert.deepEqual(await logos.logos("mainnet", marks(USDT)), { logos: {}, pending: false });
  await logos.settled("mainnet");
  assert.deepEqual(c.asked, []);
});

test("a stored record is read back only as the wallet writes one", async () => {
  const local = memory();
  await local.set({ cache_logos_mainnet: { at: Date.now(), keys: { [USDT]: img("usdt"), [SAI]: "javascript:alert(1)" }, images: { [img("usdt")]: "data:image/svg+xml;base64,PHN2Zz4=" } } });
  const logos = createLogos({ fetch: choice().fetch, local, allowed: async () => false });
  assert.deepEqual(await logos.logos("mainnet", marks(USDT, SAI)), { logos: {}, pending: false });
});

// Review of 00f442a: the flags the swap picker weighs come only from a whole reading of every
// list, each as long as it plausibly is; a cut, garbled or oversized answer is no reading, and
// the last whole one is kept (for a week) rather than one that flags nothing.
const FLAGGED = "0x2222222222222222222222222222222222222222";
const FLAGGED_TOO = "0x4444444444444444444444444444444444444444";
const DOWN = Symbol("down");
const filled = (n: number, f: (i: number) => Record<string, unknown>) => Array.from({ length: n }, (_, i) => f(i));
const at = (prefix: string, i: number) => `0x${prefix}${i.toString(16).padStart(40 - prefix.length, "0")}`;

/** Choice's three lists as long as they plausibly are, one flagged token on `/tokens`; a test
 *  swaps a body (or DOWN) between reads. */
function wholeLists() {
  const body: Record<"tokens" | "registry" | "route", unknown> = {
    tokens: { tokens: [{ address: FLAGGED, symbol: "NINJA", verification: "flagged" }, ...filled(MIN_LISTED.tokens, (i) => ({ address: at("a", i), symbol: `T${i}`, verification: "verified" }))] },
    registry: { entries: filled(MIN_LISTED.registry, (i) => ({ denom: `factory/inj1x/r${i}`, address: at("b", i), symbol: `R${i}` })) },
    route: { tokens: filled(MIN_LISTED.route, (i) => ({ address: at("c", i), symbol: `C${i}` })) },
  };
  const fetch = async (input: string | URL | Request): Promise<Response> => {
    const p = new URL(String(input)).pathname;
    const b = p === "/tokens" ? body.tokens : p === "/registry" ? body.registry : p === "/route/tokens" ? body.route : DOWN;
    return b === DOWN ? new Response("down", { status: 503 }) : Response.json(b);
  };
  return { body, fetch };
}

test("the picker's flags: read whole, kept on disk, and only for a week", async () => {
  const c = wholeLists();
  const local = memory();
  let t = 1_000_000_000;
  let allowed = true;
  const deps = { fetch: c.fetch, local, allowed: async () => allowed, now: () => t };
  const logos = createLogos(deps);
  // Nothing read yet: no flags, and the lists are read behind it.
  assert.equal(await logos.trust("mainnet"), null);
  await logos.settled("mainnet");
  const read = await logos.trust("mainnet");
  assert.ok(read?.flagged.includes(FLAGGED), JSON.stringify(read?.flagged));
  assert.equal(read?.verifiedKeys.length, MIN_LISTED.tokens);
  // A new worker reads the same flags back from disk.
  assert.deepEqual(await createLogos(deps).trust("mainnet"), read);
  // A week on (USD values off, so not read again): none.
  allowed = false;
  t += 8 * 24 * 3600_000;
  assert.equal(await logos.trust("mainnet"), null);
  assert.equal(await createLogos(deps).trust("mainnet"), null);
});

test("the picker's flags: a list down, cut short, garbled or too big is no reading; the last whole one is kept", async () => {
  const c = wholeLists();
  const local = memory();
  let t = 1_000_000_000;
  const logos = createLogos({ fetch: c.fetch, local, allowed: async () => true, now: () => t });
  await logos.refresh("mainnet");
  const first = await logos.trust("mainnet");
  assert.ok(first?.flagged.includes(FLAGGED));
  // Each list flags another token now, but one answer doesn't count: the first reading stays.
  const fresh = { address: FLAGGED_TOO, symbol: "KIRA", verification: "flagged" };
  const route = c.body.route as { tokens: unknown[] };
  c.body.route = { tokens: [fresh, ...route.tokens] };
  const bad: [keyof typeof c.body, unknown][] = [
    ["registry", DOWN],
    ["registry", {}],
    ["registry", { entries: null }],
    ["registry", []],
    ["registry", { entries: filled(MIN_LISTED.registry - 1, (i) => ({ denom: `factory/inj1x/r${i}`, symbol: `R${i}` })) }],
    ["tokens", { tokens: filled(MAX_TRUST + 1, (i) => ({ address: at("d", i), symbol: "F", verification: "flagged" })) }],
  ];
  const good = { tokens: c.body.tokens, registry: c.body.registry };
  for (const [list, body] of bad) {
    Object.assign(c.body, good, { [list]: body });
    t += 1000;
    await logos.refresh("mainnet");
    const kept = await logos.trust("mainnet");
    assert.deepEqual(kept, first, `${list}: ${body === DOWN ? "down" : JSON.stringify(body).slice(0, 60)}`);
  }
  // Every list whole again: the new flag counts.
  Object.assign(c.body, good);
  await logos.refresh("mainnet");
  assert.ok((await logos.trust("mainnet"))?.flagged.includes(FLAGGED_TOO));
  // Never read whole: nothing, however the lists answer.
  const never = wholeLists();
  never.body.route = { tokens: [] };
  const none = createLogos({ fetch: never.fetch, local: memory(), allowed: async () => true });
  await none.refresh("mainnet");
  assert.equal(await none.trust("mainnet"), null);
});

test("the picker's flags are read back from disk only as the wallet writes them", async () => {
  const ok = { flagged: [FLAGGED], verifiedKeys: [], verifiedSymbols: [], ambiguous: ["KIWI"], named: { MOSS: [FLAGGED_TOO] } };
  const stored = (trust: unknown, rules = 5) => ({ cache_logos_mainnet: { at: Date.now(), keys: {}, images: {}, names: {}, trust, trustAt: Date.now(), rules } });
  const read = async (v: Record<string, unknown>) => {
    const local = memory();
    await local.set(v);
    return createLogos({ fetch: choice().fetch, local, allowed: async () => false }).trust("mainnet");
  };
  // Kept before `traded` was: none.
  assert.deepEqual(await read(stored(ok)), { ...ok, traded: [] });
  const traded = `0x${"4a".repeat(20)}`;
  assert.deepEqual(await read(stored({ ...ok, traded: [traded, "not an address", traded.toUpperCase()] })), { ...ok, traded: [traded] });
  // The logos' rules moved on (run-8), the flags' didn't: still read.
  assert.deepEqual(await read(stored(ok, 6)), { ...ok, traded: [] });
  // Kept under the rules before names were compared as they look: read again, not trusted.
  assert.equal(await read(stored(ok, 4)), null);
  for (const trust of [{ ...ok, ambiguous: undefined }, { ...ok, named: [] }, { ...ok, named: JSON.parse(`{"__proto__":["${FLAGGED}"]}`) as unknown }, { ...ok, named: { moss: [FLAGGED] } }, { ...ok, named: { MOSS: [] } }, { ...ok, named: { MOSS: Array(9).fill(FLAGGED) } }, { ...ok, flagged: [1] }]) {
    assert.equal(await read(stored(trust)), null, JSON.stringify(trust));
  }
});
