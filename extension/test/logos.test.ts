// Token logos from Choice through the host: the whole lists, then every logo on them in the
// background, kept as the wallet drew it; the UI reads only what is kept. Nothing is asked of
// Choice with USD values off.

import assert from "node:assert/strict";
import { test } from "node:test";

import { createLogos } from "../src/host/logos";
import { memory } from "./fake";

const API = "https://evm-api.choice.exchange";
const img = (id: string) => `${API}/img?url=${id}&w=64&sig=s${id}`;
const USDT = "peggy0xdAC17F958D2ee523a2206206994597C13D831ec7";
const SAI = "factory/inj10aa0h5s0xwzv95a8pjhwluxcm5feeqygdk3lkm/SAI";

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
  assert.deepEqual(await logos.logos("mainnet", [USDT, SAI]), { logos: {}, pending: true });
  await logos.settled("mainnet");
  const { logos: got, pending } = await logos.logos("mainnet", [USDT, SAI, "evm:0x8dc3ecb97e6e5f08cd490ba3089da0bb9d59ccb4", "factory/inj1x/BIG", "inj"]);
  assert.equal(pending, false);
  assert.deepEqual(Object.keys(got).sort(), [SAI, USDT, "evm:0x8dc3ecb97e6e5f08cd490ba3089da0bb9d59ccb4"].sort());
  assert.match(got[USDT]!, /^data:image\/png;base64,/);
  // Whole lists only: never a question naming a token the account holds.
  const lists = c.asked.filter((u) => !u.includes("/img?"));
  assert.deepEqual(lists.map((u) => new URL(u).pathname).sort(), ["/registry", "/route/tokens", "/tokens"]);
  // Every listed logo was fetched (an SVG and a huge picture are dropped unread past their
  // headers), each once.
  assert.equal(c.asked.filter((u) => u.includes("/img?")).length, 3);
  // A new worker reads them from disk, and asks nothing for a day.
  const again = createLogos({ fetch: c.fetch, local, allowed: async () => true });
  const before = c.asked.length;
  assert.deepEqual(Object.keys((await again.logos("mainnet", [USDT])).logos), [USDT]);
  await again.settled("mainnet");
  assert.equal(c.asked.length, before);
});

test("with USD values off, Choice isn't asked", async () => {
  const c = choice();
  const logos = createLogos({ fetch: c.fetch, local: memory(), allowed: async () => false });
  assert.deepEqual(await logos.logos("mainnet", [USDT]), { logos: {}, pending: false });
  await logos.settled("mainnet");
  assert.deepEqual(c.asked, []);
});

test("a stored record is read back only as the wallet writes one", async () => {
  const local = memory();
  await local.set({ cache_logos_mainnet: { at: Date.now(), keys: { [USDT]: img("usdt"), [SAI]: "javascript:alert(1)" }, images: { [img("usdt")]: "data:image/svg+xml;base64,PHN2Zz4=" } } });
  const logos = createLogos({ fetch: choice().fetch, local, allowed: async () => false });
  assert.deepEqual(await logos.logos("mainnet", [USDT, SAI]), { logos: {}, pending: false });
});
