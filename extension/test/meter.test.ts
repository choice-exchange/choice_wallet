// A site's share of the user's endpoints (run-8 NV9, NV13): the reads it forwards and the
// transactions it broadcasts are counted per origin, an over-share request is answered at
// once without being sent, and a read an endpoint refuses isn't sent to the others.

import assert from "node:assert/strict";
import { test } from "node:test";

import { createMeter, Limited, SITE_BURST, SITE_IN_FLIGHT, SITE_PER_SECOND, SITES_IN_FLIGHT } from "../src/host/dapp/meter";
import { chain, wallet } from "./fake";

type Reply = { result?: unknown; error?: { code: number; message: string } };

const HELD = "0x00000000000000000000000000000000000000aa";
const EVM_HOSTS = new Set(["sentry.evm-rpc.injective.network", "injective-evm-rpc.publicnode.com"]);

/** A wallet whose Injective EVM endpoints hold every call to `HELD` until released, and count
 *  what reaches each of them. */
async function setup(opts: { refuse?: boolean } = {}) {
  const net = chain();
  const real = net.fetch;
  const posts = new Map<string, number>();
  let release!: () => void;
  const released = new Promise<void>((r) => (release = r));
  net.fetch = async (input: string, init?: RequestInit) => {
    const host = new URL(input).host;
    if (init?.method === "POST" && EVM_HOSTS.has(host)) {
      const body = String(init.body);
      if (body.includes(HELD.slice(2))) {
        posts.set(host, (posts.get(host) ?? 0) + 1);
        if (opts.refuse) return new Response("rate limited", { status: 429 });
        await released;
      }
    }
    return real(input, init);
  };
  const w = await wallet(net);
  const page = (origin: string) => (method: string, params?: unknown) => w.service.dapp(origin, { method, params }) as Promise<Reply>;
  return { ...w, page, posts, release };
}

/** The reply, or "held" if none came within a second: an over-share request is answered at once. */
const soon = (r: Promise<Reply>) => Promise.race([r, new Promise<"held">((ok) => setTimeout(() => ok("held"), 1000))]);

const call = (data = "0x") => ["eth_call", [{ to: HELD, data }, "latest"]] as const;

test("a site's reads in flight are capped: the rest are answered at once, unsent", async () => {
  const { page, posts, release } = await setup();
  const site = page("https://flood.example");
  const held = Array.from({ length: SITE_IN_FLIGHT }, () => site(...call()));
  await new Promise((r) => setTimeout(r, 20));
  const sentBefore = [...posts.values()].reduce((a, b) => a + b, 0);
  const extra = await Promise.all(Array.from({ length: 5 }, () => soon(site(...call()))));
  for (const r of extra) assert.equal(r !== "held" && r.error?.code, -32005, JSON.stringify(r));
  assert.equal([...posts.values()].reduce((a, b) => a + b, 0), sentBefore, "the refused reads weren't sent");
  // Another site, and the wallet's own reads, aren't held up by it.
  assert.deepEqual(await page("https://other.example")("eth_blockNumber"), { result: "0xb6137d8" });
  release();
  // Sent and answered (the fake chain reverts a call to HELD: the chain's own answer).
  for (const r of await Promise.all(held)) assert.equal(r.error?.message, "execution reverted", JSON.stringify(r));
  // Answered, the site's share is back.
  assert.equal((await site(...call())).error?.message, "execution reverted");
});

test("a site's request bytes in flight are capped", async () => {
  const { page, release } = await setup();
  const site = page("https://big.example");
  const big = "0x" + "ab".repeat(450_000); // ~900 KB each
  const a = site(...call(big));
  const b = site(...call(big));
  await new Promise((r) => setTimeout(r, 20));
  const third = await soon(site(...call(big)));
  assert.equal(third !== "held" && third.error?.code, -32005);
  release();
  await Promise.all([a, b]);
  assert.equal((await site(...call(big))).error?.message, "execution reverted", "answered, its bytes are let go");
});

test("a read an endpoint refuses isn't sent to the other endpoints", async () => {
  const { page, posts } = await setup({ refuse: true });
  const site = page("https://refused.example");
  for (let i = 0; i < 5; i++) assert.equal((await site(...call())).error?.code, -32603);
  // One endpoint saw them; the other, which the wallet's own reads fall back to, none.
  assert.equal(posts.size, 1, JSON.stringify([...posts]));
});

test("the meter: per site in flight, a rate per site, and all sites together", async () => {
  let t = 0;
  const metered = createMeter(() => t);
  const never = () => new Promise<never>(() => {});
  const ok = () => Promise.resolve("ok");
  // The rate: a burst, then SITE_PER_SECOND.
  for (let i = 0; i < SITE_BURST; i++) assert.equal(await metered("https://a.example", 10, ok), "ok");
  await assert.rejects(metered("https://a.example", 10, ok), Limited);
  t += 1000;
  for (let i = 0; i < SITE_PER_SECOND; i++) assert.equal(await metered("https://a.example", 10, ok), "ok");
  await assert.rejects(metered("https://a.example", 10, ok), Limited);
  // All sites together: no more than SITES_IN_FLIGHT, however many sites.
  t += 60_000;
  for (let i = 0; i < SITES_IN_FLIGHT; i++) void metered(`https://s${i}.example`, 10, never);
  await assert.rejects(metered("https://late.example", 10, ok), Limited);
});
