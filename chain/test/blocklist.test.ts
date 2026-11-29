// Phishing blocklists: MetaMask's eth-phishing-detect config and Keplr's phishing-block-list,
// each read whole and matched on the device.

import assert from "node:assert/strict";
import { test } from "node:test";

import { fetchKeplrList, fetchMetaMaskList, listedHost, parseKeplr, parseMetaMask, siteBlocked } from "../src/blocklist.ts";
import { TooLarge, type Fetch } from "../src/pool.ts";

/** Filler hosts: a list shorter than its floor is a broken publish, not a list. */
const filler = (n: number) => Array.from({ length: n }, (_, i) => `filler-${i}.example`);

test("blocklist: entries are read as a browser names the host", () => {
  assert.equal(listedHost("Evil.Example."), "evil.example");
  // A look-alike in another script is the punycode name a page's origin has.
  assert.equal(listedHost("squıdrouter.com"), new URL("https://squıdrouter.com").hostname);
  assert.match(listedHost("squıdrouter.com")!, /^xn--/);
  // Mathematical bold letters map to plain ones, as the browser maps them.
  assert.equal(listedHost("𝗼𝘀𝗺𝗼𝗵𝘂𝗯.𝗰𝗼𝗺"), "osmohub.com");
  // A path, a single label, a scheme or an empty line isn't a host.
  for (const bad of ["gensea.io/celestia", "localhost", "https://evil.example", "", "  ", "a b.example"]) assert.equal(listedHost(bad), null, bad);
});

test("blocklist: a site matches its host or a domain it is under, never a parent of an entry", () => {
  const lists = {
    metamask: { block: ["drainer.example", "sub.parked.example", "203.0.113.7", ...filler(5)].sort(), allow: ["safe.drainer.example"] },
    keplr: ["osmohub.com"],
  };
  for (const site of ["https://drainer.example", "https://app.drainer.example", "https://a.b.drainer.example:8443", "https://osmohub.com", "https://www.osmohub.com", "http://203.0.113.7", "https://DRAINER.example."])
    assert.equal(siteBlocked(site, lists), true, site);
  for (const site of [
    "https://parked.example", // only a subdomain of it is listed
    "https://drainer.example.com", // another domain that starts the same
    "https://notdrainer.example",
    "https://safe.drainer.example", // MetaMask's allowlist
    "https://x.safe.drainer.example",
    "https://113.7", // an IP's tail isn't a domain
    "chrome-extension://abc",
    "not a url",
  ])
    assert.equal(siteBlocked(site, lists), false, site);
  // MetaMask's allowlist exempts from MetaMask's list alone.
  assert.equal(siteBlocked("https://safe.drainer.example", { ...lists, keplr: ["drainer.example"] }), true);
  // No list: nothing is blocked.
  assert.equal(siteBlocked("https://drainer.example", {}), false);
});

test("blocklist: the lists' own formats, and a broken publish refused", () => {
  const mm = parseMetaMask({ version: 2, tolerance: 1, fuzzylist: ["metamask.io"], whitelist: ["Safe.Example"], blacklist: [...filler(1000), "Evil.Example", "evil.example", 7, "a/b"] });
  assert.ok(mm);
  assert.equal(mm.block.length, 1001);
  assert.deepEqual(mm.allow, ["safe.example"]);
  assert.deepEqual([...mm.block].sort(), mm.block);
  // The newer field names.
  assert.ok(parseMetaMask({ blocklist: filler(1000), allowlist: [] }));
  // Too few entries, or not the shape: the last good list stays.
  assert.equal(parseMetaMask({ blacklist: filler(10), whitelist: [] }), null);
  assert.equal(parseMetaMask({ blacklist: "evil.example" }), null);
  assert.equal(parseMetaMask(null), null);
  const keplr = parseKeplr([...filler(100), "injective-network.org", "gensea.io/celestia", ""].join("\n"));
  assert.ok(keplr?.includes("injective-network.org"));
  assert.equal(keplr?.length, 101);
  assert.equal(parseKeplr("evil.example\n"), null);
});

test("blocklist: fetched whole, and an answer that isn't the list fails", async () => {
  const asked: string[] = [];
  const ok: Fetch = async (url) => {
    asked.push(String(url));
    return String(url).endsWith(".json") ? new Response(JSON.stringify({ blacklist: [...filler(1000), "evil.example"], whitelist: [] })) : new Response(filler(100).join("\n"));
  };
  assert.ok((await fetchMetaMaskList(ok)).block.includes("evil.example"));
  assert.equal((await fetchKeplrList(ok)).length, 100);
  assert.deepEqual(asked, ["https://raw.githubusercontent.com/MetaMask/eth-phishing-detect/main/src/config.json", "https://raw.githubusercontent.com/chainapsis/phishing-block-list/main/block-list.txt"]);
  await assert.rejects(fetchMetaMaskList(async () => new Response("down", { status: 503 })), /HTTP 503/);
  await assert.rejects(fetchMetaMaskList(async () => new Response("<html>not found</html>")));
  await assert.rejects(fetchKeplrList(async () => new Response("evil.example")), /unexpected/);
  // `[[],[],…]` parses into far more than it weighs: refused before parsing.
  await assert.rejects(fetchMetaMaskList(async () => new Response(`[${"[],".repeat(2_100_000)}[]]`)), /too many/);
  // Past its cap, the answer is cut off.
  await assert.rejects(fetchKeplrList(async () => new Response("a".repeat(5 * 1024 * 1024))), TooLarge);
});
