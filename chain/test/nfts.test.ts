// NFTs: collections suggested by the tx index and Blockscout, what's held confirmed by each
// contract. Bodies follow cw721-base's queries and Blockscout's `tokennfttx`.

import assert from "node:assert/strict";
import { test } from "node:test";

import { EvmRpc } from "../src/evm.ts";
import { EvmIndex } from "../src/evmindex.ts";
import { Lcd } from "../src/lcd.ts";
import { NETWORKS } from "../src/networks.ts";
import { cw721Collections, cw721Holding, CW721_PAGE, cw721Tokens, erc1155Collections, erc721Collections, erc721Lists, evmNftStandard, isTokenId, MAX_PER_COLLECTION, notHeld } from "../src/nfts.ts";
import type { Seen } from "../src/nfts.ts";
import { talisCollection, talisCw721 } from "../src/talis.ts";
import type { Fetch } from "../src/pool.ts";

const ME = "inj1npvwllfr9dqr8erajqqr6s0vxnk2ak55re90dz";
const ME_EVM = "0x9858effd232b4033e47d90003d41ec34ecaeda94";
const OTHER = "inj1nk9x9ajk4rgkzhqjjn7hr6w0k0jg2kj0knl55v";
/** Test-phrase accounts 2 and 3's addresses stand in for contracts: only the shapes matter. */
const PUNKS = "inj1keckja4ra05d8xkwkpph9u30lrngqtt6vv34da";
const CW20 = "inj1d7ky6xxfzg6rh7r05uzfxexafepy4wwqp4z8h8";
const ADDED = "inj1qqqsyqcyq5rqwzqfpg9scrgwpugpzysnzs23v9ccrydpk8qarc0sax6t9f";

const json = (status: number, body: unknown) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });

/** 230 punks held by ME (three pages), one in ADDED, a CW20 that isn't a CW721. */
function chain() {
  const punks = Array.from({ length: 230 }, (_, i) => `punk-${String(i).padStart(3, "0")}`);
  const smartCalls: string[] = [];
  const fetch: Fetch = async (input) => {
    const url = new URL(String(input));
    if (url.pathname.endsWith("/node_info")) return json(200, { default_node_info: { network: "injective-1" } });
    if (url.pathname === "/cosmos/tx/v1beta1/txs") {
      const q = url.searchParams.get("query") ?? "";
      const wasm = (attrs: Record<string, string>) => ({ type: "wasm", attributes: Object.entries(attrs).map(([key, value]) => ({ key, value })) });
      const tx = (events: unknown[]) => ({ txhash: "AA".repeat(32), height: "5", timestamp: "2026-11-09T00:00:00Z", code: 0, tx: { body: { messages: [], memo: "" }, auth_info: { fee: { amount: [] } } }, events });
      if (q.startsWith("wasm.recipient")) {
        return json(200, {
          tx_responses: [
            tx([wasm({ _contract_address: PUNKS, action: "transfer_nft", sender: OTHER, recipient: ME, token_id: "punk-001" })]),
            // A CW20 transfer to ME: "transfer", not an NFT action.
            tx([wasm({ _contract_address: CW20, action: "transfer", from: OTHER, to: ME, recipient: ME, amount: "5" })]),
          ],
          total: "2",
        });
      }
      return json(200, { tx_responses: [], total: "0" });
    }
    const m = /^\/cosmwasm\/wasm\/v1\/contract\/([^/]+)\/smart\/(.+)$/.exec(url.pathname);
    if (m) {
      const contract = m[1]!;
      const q = JSON.parse(atob(decodeURIComponent(m[2]!))) as Record<string, Record<string, unknown>>;
      smartCalls.push(`${contract.slice(-4)} ${Object.keys(q)[0]}`);
      const isNft = contract === PUNKS || contract === ADDED;
      if (q["contract_info"]) return isNft ? json(200, { data: { name: contract === PUNKS ? "Test‮Punks" : "Added", symbol: "TP" } }) : json(500, { code: 2, message: "unknown variant" });
      if (q["tokens"] && isNft) {
        const owned = contract === PUNKS ? punks : ["only-one"];
        const after = q["tokens"]["start_after"] as string | undefined;
        const from = after === undefined ? 0 : owned.indexOf(after) + 1;
        return json(200, { data: { tokens: owned.slice(from, from + Number(q["tokens"]["limit"])) } });
      }
      if (q["nft_info"]) {
        const id = q["nft_info"]["token_id"] as string;
        return json(200, { data: { token_uri: id === "punk-000" ? "ipfs://bafy/0.json" : "javascript:alert(1)", extension: id === "punk-000" ? { name: "Punk Zero" } : null } });
      }
      return json(500, { code: 2, message: "unknown variant" });
    }
    return json(404, { code: 5, message: "not found" });
  };
  return { fetch, smartCalls };
}

test("CW721: suggested by the index, every page of tokens read, metadata cleaned", async () => {
  const c = chain();
  const lcd = new Lcd(NETWORKS.mainnet, ["https://a.example"], c.fetch, 1000);
  const found = await cw721Collections(lcd, ME, [ADDED]);
  assert.deepEqual(found.map((x) => [x.address, x.name, x.items.length, x.more]), [
    [ADDED, "Added", 1, false],
    [PUNKS, "TestPunks", 230, false],
  ]);
  // 230 tokens at 100 a page is three pages; a default page size would have stopped at 10.
  assert.equal(c.smartCalls.filter((s) => s === `${PUNKS.slice(-4)} tokens`).length, Math.ceil(230 / CW721_PAGE));
  const punks = found[1]!;
  assert.deepEqual(punks.items[0], { tokenId: "punk-000", name: "Punk Zero", uri: "ipfs://bafy/0.json" });
  // A script URI is never offered as a link.
  assert.equal(punks.items[1]!.uri, null);
  // Every one held is described, not only the first 60.
  assert.equal(c.smartCalls.filter((s) => s === `${PUNKS.slice(-4)} nft_info`).length, 230);
  // The CW20 named in a "transfer" was never asked about as an NFT.
  assert.ok(!c.smartCalls.some((s) => s.startsWith(CW20.slice(-4))));
});

test("token IDs the wallet names", () => {
  for (const ok of ["1", "punk-001", "a".repeat(256)]) assert.ok(isTokenId(ok), ok);
  for (const bad of ["", "a".repeat(257), "a\u0000b", 7]) assert.ok(!isTokenId(bad), String(bad));
});

test("ERC721: Blockscout names tokens, ownerOf says which are still held", async () => {
  const COLLECTION = "0x1111111111111111111111111111111111111111";
  const word = (hex: string) => hex.replace(/^0x/, "").padStart(64, "0");
  const str = (s: string) => `0x${word("20")}${word(Buffer.from(s).length.toString(16))}${Buffer.from(s).toString("hex").padEnd(64, "0")}`;
  const fetch: Fetch = async (input, init) => {
    const url = new URL(String(input));
    if (url.host === "index.example") {
      assert.equal(url.searchParams.get("action"), "tokennfttx");
      return json(200, {
        status: "1",
        result: [
          { contractAddress: COLLECTION, tokenID: "7", to: ME_EVM, from: "0x0000000000000000000000000000000000000000" },
          { contractAddress: COLLECTION, tokenID: "8", to: ME_EVM, from: "0x0000000000000000000000000000000000000000" },
          { contractAddress: COLLECTION, tokenID: "9", to: "0x2222222222222222222222222222222222222222", from: ME_EVM },
        ],
      });
    }
    const body = JSON.parse(String(init?.body)) as { id: number; method: string; params: [{ data: string }] } | { id: number; method: string; params: [{ data: string }] }[];
    const answer = (r: { id: number; method: string; params: [{ data: string }] }) => {
      if (r.method === "eth_chainId") return { jsonrpc: "2.0", id: r.id, result: "0x6f0" };
      const d = r.params[0].data;
      let result = "0x";
      if (d.startsWith("0x06fdde03")) result = str("Test Cats");
      else if (d.startsWith("0x95d89b41")) result = str("CAT");
      else if (d.startsWith("0x70a08231")) result = `0x${word("1")}`;
      else if (d.startsWith("0x6352211e")) result = `0x${word(BigInt(`0x${d.slice(10)}`) === 7n ? ME_EVM : "0x3333333333333333333333333333333333333333")}`;
      else if (d.startsWith("0xc87b56dd")) result = str("https://cats.example/7.json");
      return { jsonrpc: "2.0", id: r.id, result };
    };
    return json(200, Array.isArray(body) ? body.map(answer) : answer(body));
  };
  const rpc = new EvmRpc(NETWORKS.mainnet, ["https://rpc.example"], fetch, 1000);
  const index = new EvmIndex(["https://index.example"], fetch, 1000);
  const found = await erc721Collections(rpc, index, ME_EVM, []);
  assert.deepEqual(found, [
    { address: COLLECTION, standard: "erc721", name: "Test Cats", symbol: "CAT", items: [{ tokenId: "7", name: "", uri: "https://cats.example/7.json" }], more: false },
  ]);
});

// Run-6: a flood of spam transfers pushed the account's held NFTs out of the index's newest
// window with nothing said. The index is read further back, and a list it couldn't finish says so.
test("ERC721: spam transfers don't push a held NFT out unsaid", async () => {
  const COLLECTION = "0x1111111111111111111111111111111111111111";
  const SPAM = "0x5555555555555555555555555555555555555555";
  const ZERO = "0x0000000000000000000000000000000000000000";
  const word = (hex: string) => hex.replace(/^0x/, "").padStart(64, "0");
  const read = async (spam: number) => {
    const all = [...Array.from({ length: spam }, (_, i) => ({ contractAddress: SPAM, tokenID: String(i), to: ME_EVM, from: ZERO })), { contractAddress: COLLECTION, tokenID: "7", to: ME_EVM, from: ZERO }];
    const fetch: Fetch = async (input, init) => {
      const url = new URL(String(input));
      if (url.host === "index.example") {
        const [page, offset] = [Number(url.searchParams.get("page")), Number(url.searchParams.get("offset"))];
        return json(200, { status: "1", result: all.slice((page - 1) * offset, page * offset) });
      }
      type Req = { id: number; method: string; params: [{ to: string; data: string }] };
      const body = JSON.parse(String(init?.body)) as Req | Req[];
      const answer = (r: Req) => {
        if (r.method === "eth_chainId") return { jsonrpc: "2.0", id: r.id, result: "0x6f0" };
        const d = r.params[0].data;
        const mine = r.params[0].to.toLowerCase() === COLLECTION && d.startsWith("0x6352211e") && BigInt(`0x${d.slice(10)}`) === 7n;
        return { jsonrpc: "2.0", id: r.id, result: d.startsWith("0x6352211e") ? `0x${word(mine ? ME_EVM : "0x3333333333333333333333333333333333333333")}` : `0x${word("0")}` };
      };
      return json(200, Array.isArray(body) ? body.map(answer) : answer(body));
    };
    const seen: { incomplete?: boolean } = {};
    const found = await erc721Collections(new EvmRpc(NETWORKS.mainnet, ["https://rpc.example"], fetch, 1000), new EvmIndex(["https://index.example"], fetch, 1000), ME_EVM, [], seen);
    return { held: found.some((c) => c.address === COLLECTION), incomplete: seen.incomplete === true };
  };
  // 450 spam transfers newer than it: found on the third page, and the list is whole.
  assert.deepEqual(await read(450), { held: true, incomplete: false });
  // More than every page read: not found, and said to be incomplete.
  assert.deepEqual(await read(1000), { held: false, incomplete: true });
});

// A live wallet held 82 NFTs of one collection; with metadata read for 60, the last 22 had no
// link. Every NFT held gets its link.
test("ERC721: every NFT held gets its metadata link, past 60 in a collection", async () => {
  const COLLECTION = "0x1111111111111111111111111111111111111111";
  const word = (hex: string) => hex.replace(/^0x/, "").padStart(64, "0");
  const str = (s: string) => `0x${word("20")}${word(Buffer.from(s).length.toString(16))}${Buffer.from(s).toString("hex").padEnd(64 * Math.ceil(Buffer.from(s).length / 32), "0")}`;
  const ids = Array.from({ length: 82 }, (_, i) => String(1000 + i));
  const fetch: Fetch = async (input, init) => {
    const url = new URL(String(input));
    if (url.host === "index.example") {
      return json(200, { status: "1", result: ids.map((tokenID) => ({ contractAddress: COLLECTION, tokenID, to: ME_EVM, from: "0x0000000000000000000000000000000000000000" })) });
    }
    type Req = { id: number; method: string; params: [{ data: string }] };
    const body = JSON.parse(String(init?.body)) as Req | Req[];
    const answer = (r: Req) => {
      if (r.method === "eth_chainId") return { jsonrpc: "2.0", id: r.id, result: "0x6f0" };
      const d = r.params[0].data;
      let result = `0x${word("0")}`;
      if (d.startsWith("0x06fdde03")) result = str("MASKED");
      else if (d.startsWith("0x6352211e")) result = `0x${word(ME_EVM)}`;
      else if (d.startsWith("0xc87b56dd")) result = str(`https://masks.example/${BigInt(`0x${d.slice(10)}`)}.json`);
      return { jsonrpc: "2.0", id: r.id, result };
    };
    return json(200, Array.isArray(body) ? body.map(answer) : answer(body));
  };
  const rpc = new EvmRpc(NETWORKS.mainnet, ["https://rpc.example"], fetch, 1000);
  const index = new EvmIndex(["https://index.example"], fetch, 1000);
  const [masks] = await erc721Collections(rpc, index, ME_EVM, []);
  assert.equal(masks?.items.length, 82);
  for (const n of masks!.items) assert.equal(n.uri, `https://masks.example/${n.tokenId}.json`, n.tokenId);
});

test("ERC1155: Blockscout names tokens, balanceOf says how many are held, uri fills in {id}", async () => {
  const COLLECTION = "0x1111111111111111111111111111111111111111";
  const word = (hex: string) => hex.replace(/^0x/, "").padStart(64, "0");
  const str = (s: string) => `0x${word("20")}${word(Buffer.from(s).length.toString(16))}${Buffer.from(s).toString("hex").padEnd(64, "0")}`;
  const fetch: Fetch = async (input, init) => {
    const url = new URL(String(input));
    if (url.host === "index.example") {
      assert.equal(url.searchParams.get("action"), "token1155tx");
      return json(200, {
        status: "1",
        result: [
          { contractAddress: COLLECTION, tokenID: "7", tokenValue: "5", to: ME_EVM, from: "0x0000000000000000000000000000000000000000" },
          { contractAddress: COLLECTION, tokenID: "8", tokenValue: "1", to: ME_EVM, from: "0x0000000000000000000000000000000000000000" },
        ],
      });
    }
    type Req = { id: number; method: string; params: [{ data: string }] };
    const body = JSON.parse(String(init?.body)) as Req | Req[];
    const answer = (r: Req) => {
      if (r.method === "eth_chainId") return { jsonrpc: "2.0", id: r.id, result: "0x6f0" };
      const d = r.params[0].data;
      let result = "0x";
      if (d.startsWith("0x06fdde03")) result = str("Talis Editions");
      else if (d.startsWith("0x95d89b41")) result = "0x";
      // balanceOf(owner, id): 3 of #7 left, none of #8.
      else if (d.startsWith("0x00fdd58e")) result = `0x${word(BigInt(`0x${d.slice(74)}`) === 7n ? "3" : "0")}`;
      else if (d.startsWith("0x0e89341c")) result = str("https://talis.example/{id}.json");
      return { jsonrpc: "2.0", id: r.id, result };
    };
    return json(200, Array.isArray(body) ? body.map(answer) : answer(body));
  };
  const rpc = new EvmRpc(NETWORKS.mainnet, ["https://rpc.example"], fetch, 1000);
  const index = new EvmIndex(["https://index.example"], fetch, 1000);
  const found = await erc1155Collections(rpc, index, ME_EVM);
  assert.deepEqual(found, [
    {
      address: COLLECTION,
      standard: "erc1155",
      name: "Talis Editions",
      symbol: "",
      items: [{ tokenId: "7", name: "", uri: `https://talis.example/${"7".padStart(64, "0")}.json`, amount: "3" }],
      more: false,
    },
  ]);
  assert.deepEqual(await erc1155Collections(rpc, null, ME_EVM), []);
});

test("run-7: a held ERC1155 behind more IDs than the cap checks says the list may be missing some", async () => {
  const COLLECTION = "0x1111111111111111111111111111111111111111";
  const word = (hex: string) => hex.replace(/^0x/, "").padStart(64, "0");
  const zero = "0x0000000000000000000000000000000000000000";
  const run = async (newer: number) => {
    // Newest first: `newer` IDs sent later, then the held #7.
    const rows = [...Array.from({ length: newer }, (_, i) => ({ contractAddress: COLLECTION, tokenID: String(1000 + i), tokenValue: "1", to: ME_EVM, from: zero })), { contractAddress: COLLECTION, tokenID: "7", tokenValue: "1", to: ME_EVM, from: zero }];
    const fetch: Fetch = async (input, init) => {
      const url = new URL(String(input));
      if (url.host === "index.example") {
        const page = Number(url.searchParams.get("page"));
        const size = Number(url.searchParams.get("offset"));
        return json(200, { status: "1", result: rows.slice((page - 1) * size, page * size) });
      }
      type Req = { id: number; method: string; params: [{ data: string }] };
      const body = JSON.parse(String(init?.body)) as Req | Req[];
      const answer = (r: Req) => {
        if (r.method === "eth_chainId") return { jsonrpc: "2.0", id: r.id, result: "0x6f0" };
        const d = r.params[0].data;
        // Every ID is held once.
        return { jsonrpc: "2.0", id: r.id, result: d.startsWith("0x00fdd58e") ? `0x${word("1")}` : "0x" };
      };
      return json(200, Array.isArray(body) ? body.map(answer) : answer(body));
    };
    const rpc = new EvmRpc(NETWORKS.mainnet, ["https://rpc.example"], fetch, 1000);
    const index = new EvmIndex(["https://index.example"], fetch, 1000);
    const seen: Seen = {};
    const [c] = await erc1155Collections(rpc, index, ME_EVM, seen);
    return { listed: c?.items.some((n) => n.tokenId === "7"), incomplete: seen.incomplete === true };
  };
  assert.deepEqual(await run(10), { listed: true, incomplete: false });
  assert.deepEqual(await run(MAX_PER_COLLECTION), { listed: false, incomplete: true });
});

// Run-4: a contract that answers `tokens` with the same full pages in turn never reached a
// short page, so the list was asked for forever. Paging stops at the cap's pages, or at a full
// page with nothing new.
test("CW721: a contract that hands back the same pages in turn is asked a bounded number of times", async () => {
  let asked = 0;
  const pageA = Array.from({ length: CW721_PAGE }, (_, i) => `a-${i}`);
  const pageB = Array.from({ length: CW721_PAGE }, (_, i) => `b-${i}`);
  const fetch: Fetch = async (input) => {
    const url = new URL(String(input));
    if (url.pathname.endsWith("/node_info")) return json(200, { default_node_info: { network: "injective-1" } });
    asked++;
    const q = JSON.parse(atob(decodeURIComponent(url.pathname.split("/smart/")[1]!))) as { tokens: { start_after?: string } };
    return json(200, { data: { tokens: q.tokens.start_after?.startsWith("a-") ? pageB : pageA } });
  };
  const lcd = new Lcd(NETWORKS.mainnet, ["https://a.example"], fetch, 1000);
  const held = await cw721Tokens(lcd, PUNKS, ME);
  assert.deepEqual([held?.ids.length, held?.more], [2 * CW721_PAGE, true]);
  assert.equal(asked, 3);
  // A cap of its own: no more pages than it needs.
  asked = 0;
  await cw721Tokens(lcd, PUNKS, ME, MAX_PER_COLLECTION * 10);
  assert.ok(asked <= 3, String(asked));
});

// Run-5: one CW721 candidate whose answers fail on every endpoint (any contract that logs a
// transfer_nft to the account is one) took the whole list down. It is left out alone.
test("CW721: a candidate whose answers fail leaves the others listed", async () => {
  const SPAM = "inj1qyqszqgpqyqszqgpqyqszqgpqyqszqgpqyqszqgpqyqszqgpqyqsq3jx2p";
  const c = chain();
  const fetch: Fetch = async (input, init) => (String(input).includes(`/contract/${SPAM}/`) ? new Response("x".repeat(64), { status: 502 }) : c.fetch(input, init));
  const lcd = new Lcd(NETWORKS.mainnet, ["https://a.example", "https://b.example"], fetch, 1000);
  const found = await cw721Collections(lcd, ME, [SPAM, ADDED]);
  assert.deepEqual(
    found.map((x) => x.address),
    [ADDED, PUNKS],
  );
  // Every candidate failing: the failure, not an empty list.
  const down: Fetch = async (input, init) => (String(input).includes("/smart/") ? new Response("down", { status: 503 }) : c.fetch(input, init));
  await assert.rejects(cw721Collections(new Lcd(NETWORKS.mainnet, ["https://a.example"], down, 1000), ME, [ADDED]));
});

// Run-4: one collection whose answers fail (a contract whose tokenURI is huge) took every EVM
// NFT off the list. It is left out alone; its NFTs' links, failing, leave them shown by ID.
test("ERC721: a collection whose answers fail leaves the others listed", async () => {
  const GOOD = "0x1111111111111111111111111111111111111111";
  const BAD = "0x4444444444444444444444444444444444444444";
  const LINKS = "0x5555555555555555555555555555555555555555";
  const word = (hex: string) => hex.replace(/^0x/, "").padStart(64, "0");
  const fetch: Fetch = async (input, init) => {
    const url = new URL(String(input));
    if (url.host === "index.example") {
      return json(200, { status: "1", result: [GOOD, BAD, LINKS].map((contractAddress) => ({ contractAddress, tokenID: "7", to: ME_EVM, from: "0x0000000000000000000000000000000000000000" })) });
    }
    type Req = { id: number; method: string; params: [{ to: string; data: string }] };
    const body = JSON.parse(String(init?.body)) as Req | Req[];
    const all = Array.isArray(body) ? body : [body];
    // BAD's every answer, and LINKS's metadata answer, are too large for the endpoint to send.
    if (all.some((r) => r.params?.[0]?.to === BAD || (r.params?.[0]?.to === LINKS && r.params[0].data.startsWith("0xc87b56dd")))) return new Response("x".repeat(64), { status: 502 });
    const answer = (r: Req) => {
      if (r.method === "eth_chainId") return { jsonrpc: "2.0", id: r.id, result: "0x6f0" };
      const d = r.params[0].data;
      return { jsonrpc: "2.0", id: r.id, result: d.startsWith("0x6352211e") ? `0x${word(ME_EVM)}` : "0x" };
    };
    return json(200, Array.isArray(body) ? body.map(answer) : answer(body));
  };
  const rpc = new EvmRpc(NETWORKS.mainnet, ["https://rpc.example"], fetch, 1000);
  const index = new EvmIndex(["https://index.example"], fetch, 1000);
  const found = await erc721Collections(rpc, index, ME_EVM, []);
  assert.deepEqual(found.map((c) => [c.address, c.items.map((n) => [n.tokenId, n.uri])]), [
    [GOOD, [["7", null]]],
    [LINKS, [["7", null]]],
  ]);
  // Every collection failing: the failure, not an empty list.
  const down: Fetch = async (input, init) => (new URL(String(input)).host === "index.example" ? fetch(input, init) : new Response("down", { status: 503 }));
  await assert.rejects(erc721Collections(new EvmRpc(NETWORKS.mainnet, ["https://rpc.example"], down, 1000), new EvmIndex(["https://index.example"], down, 1000), ME_EVM, []));
});

/** An EVM endpoint where `answer(to, data)` is each call's result, or null for a revert; an
 *  index whose transfers are `transfers` (Blockscout's shape), page by page. */
function evmSide(answer: (to: string, data: string) => string | null, transfers: Record<string, string>[] = []) {
  const fetch: Fetch = async (input, init) => {
    const url = new URL(String(input));
    if (url.host === "index.example") {
      const [page, offset] = [Number(url.searchParams.get("page")), Number(url.searchParams.get("offset"))];
      return json(200, { status: "1", result: transfers.slice((page - 1) * offset, page * offset) });
    }
    type Req = { id: number; method: string; params: [{ to: string; data: string }] };
    const body = JSON.parse(String(init?.body)) as Req | Req[];
    const one = (r: Req) => {
      if (r.method === "eth_chainId") return { jsonrpc: "2.0", id: r.id, result: "0x6f0" };
      const result = answer(r.params[0].to.toLowerCase(), r.params[0].data);
      return result === null ? { jsonrpc: "2.0", id: r.id, error: { code: 3, message: "execution reverted" } } : { jsonrpc: "2.0", id: r.id, result };
    };
    return json(200, Array.isArray(body) ? body.map(one) : one(body));
  };
  return { rpc: new EvmRpc(NETWORKS.mainnet, ["https://rpc.example"], fetch, 1000), index: new EvmIndex(["https://index.example"], fetch, 1000) };
}

const w = (hex: string | bigint) => `0x${(typeof hex === "bigint" ? hex.toString(16) : hex.replace(/^0x/, "")).padStart(64, "0")}`;
const SOMEONE = "0x3333333333333333333333333333333333333333";

// Run-6: a non-enumerable ERC721 (or any ERC1155) whose transfer had left the index's window
// couldn't be brought back: adding its collection listed nothing. The token IDs the user adds
// are looked at whatever the index has, and come before its newest collections.
test("NFTs: token IDs added by hand are listed when the index has lost them", async () => {
  const CATS = "0x1111111111111111111111111111111111111111";
  const EDITIONS = "0x2222222222222222222222222222222222222222";
  const ZERO = "0x0000000000000000000000000000000000000000";
  // 1,000 spam transfers from 1,000 collections: more than the index is read for, and more
  // collections than are looked at.
  const spam = Array.from({ length: 1000 }, (_, i) => ({ contractAddress: `0x9${String(i).padStart(39, "0")}`, tokenID: "1", tokenValue: "1", to: ME_EVM, from: ZERO }));
  const { rpc, index } = evmSide((to, d) => {
    // CATS doesn't enumerate: tokenOfOwnerByIndex reverts. It holds #7 for ME, #8 for someone else.
    if (to === CATS && d.startsWith("0x6352211e")) return w(BigInt(`0x${d.slice(10)}`) === 7n ? ME_EVM : SOMEONE);
    if (to === CATS && d.startsWith("0x2f745c59")) return null;
    // EDITIONS: 2 of #5 held, none of #6.
    if (to === EDITIONS && d.startsWith("0x00fdd58e")) return w(BigInt(`0x${d.slice(74)}`) === 5n ? 2n : 0n);
    if (d.startsWith("0x6352211e")) return w(SOMEONE);
    return w("0");
  }, spam);
  const seen: { incomplete?: boolean } = {};
  const erc721 = await erc721Collections(rpc, index, ME_EVM, [], seen, { [CATS]: ["7", "8"] });
  assert.deepEqual(erc721.map((c) => [c.address, c.items.map((n) => n.tokenId)]), [[CATS, ["7"]]]);
  const erc1155 = await erc1155Collections(rpc, index, ME_EVM, seen, { [EDITIONS]: ["5", "6"] });
  assert.deepEqual(erc1155.map((c) => [c.address, c.items.map((n) => [n.tokenId, n.amount])]), [[EDITIONS, [["5", "2"]]]]);
  // The index's lost window is still said.
  assert.equal(seen.incomplete, true);
  // With no index at all, the IDs added still are.
  assert.deepEqual((await erc1155Collections(rpc, null, ME_EVM, undefined, { [EDITIONS]: ["5"] })).map((c) => c.address), [EDITIONS]);
});

test("NFTs: a collection added by hand is told apart, and its IDs checked as held", async () => {
  const CATS = "0x1111111111111111111111111111111111111111";
  const ENUM = "0x4444444444444444444444444444444444444444";
  const EDITIONS = "0x2222222222222222222222222222222222222222";
  const TOKEN = "0x5555555555555555555555555555555555555555";
  const { rpc } = evmSide((to, d) => {
    if (d.startsWith("0x01ffc9a7")) {
      const iface = d.slice(10, 18);
      if (to === TOKEN) return null; // an ERC20: no ERC-165
      return w((to === EDITIONS ? iface === "d9b67a26" : iface === "80ac58cd") ? "1" : "0");
    }
    if (d.startsWith("0x70a08231")) return w(to === CATS || to === ENUM ? "1" : "0");
    if (d.startsWith("0x2f745c59")) return to === ENUM ? w(42n) : null;
    if (d.startsWith("0x6352211e")) return w(BigInt(`0x${d.slice(10)}`) === 42n || BigInt(`0x${d.slice(10)}`) === 7n ? ME_EVM : SOMEONE);
    if (d.startsWith("0x00fdd58e")) return w(BigInt(`0x${d.slice(74)}`) === 5n ? 1n : 0n);
    return null;
  });
  assert.equal(await evmNftStandard(rpc, CATS), "erc721");
  assert.equal(await evmNftStandard(rpc, EDITIONS), "erc1155");
  assert.equal(await evmNftStandard(rpc, TOKEN), null);
  assert.equal(await erc721Lists(rpc, ENUM, ME_EVM), "lists");
  assert.equal(await erc721Lists(rpc, CATS, ME_EVM), "unlisted");
  assert.equal(await erc721Lists(rpc, EDITIONS, ME_EVM), "none");
  assert.deepEqual(await notHeld(rpc, "erc721", CATS, ME_EVM, ["7", "8"]), ["8"]);
  assert.deepEqual(await notHeld(rpc, "erc1155", EDITIONS, ME_EVM, ["5", "6"]), ["6"]);
});


// Talis's own CW721, behind most Talis collections on Injective, answers `tokens` with
// `{ ids }`, not cw721-base's `{ tokens }`: every such collection was left out (2026-12-07).
test("CW721: Talis's collections, found by asking each, their `ids` read as tokens", async () => {
  const TALIS = "inj1nxn08znpqrf7xqafg6m473hf0um26gjjp0ptz4";
  const EMPTY = "inj1wddhsxxsl9xukhzxstjekepxnxe8xa5luwvmrz";
  const BROKEN = "inj1dmn43jyt6w6kycgsuu5a3ygtmtk6fm49yvf73d";
  const held = Array.from({ length: 130 }, (_, i) => String(3000 + i));
  const asked: string[] = [];
  const fetch: Fetch = async (input) => {
    const url = new URL(String(input));
    if (url.pathname.endsWith("/node_info")) return json(200, { default_node_info: { network: "injective-1" } });
    if (url.pathname === "/cosmos/tx/v1beta1/txs") return json(200, { tx_responses: [], total: "0" });
    const m = /^\/cosmwasm\/wasm\/v1\/contract\/([^/]+)\/smart\/(.+)$/.exec(url.pathname);
    if (!m) return json(404, { code: 5, message: "not found" });
    const [contract, q] = [m[1]!, JSON.parse(atob(decodeURIComponent(m[2]!))) as Record<string, Record<string, unknown>>];
    asked.push(`${contract} ${Object.keys(q)[0]}`);
    if (contract === BROKEN) return json(500, { code: 2, message: "wasmvm error" });
    if (q["contract_info"]) return json(200, { data: { name: "The Munchers", symbol: "Muncher", collection: null } });
    if (q["tokens"]) {
      const owned = contract === TALIS && q["tokens"]["owner"] === ME ? held : [];
      const after = q["tokens"]["start_after"] as string | undefined;
      const from = after === undefined ? 0 : owned.indexOf(after) + 1;
      return json(200, { data: { ids: owned.slice(from, from + Number(q["tokens"]["limit"])) } });
    }
    if (q["nft_info"]) return json(200, { data: { token_uri: "ipfs://bafy/m.json", extension: {} } });
    return json(500, { code: 2, message: "unknown variant" });
  };
  const lcd = new Lcd(NETWORKS.mainnet, ["https://a.example"], fetch, 1000);
  // Each asked once, for one token; a contract that fails is said to have failed, not taken
  // as holding none.
  assert.deepEqual(await cw721Holding(lcd, [EMPTY, TALIS, BROKEN, "not-a-contract"], ME), { held: [TALIS], failed: [BROKEN] });
  assert.equal(asked.filter((a) => a.endsWith(" tokens")).length, 3);
  // Not in the index: found only through the scan, every page of its `ids` read.
  assert.deepEqual(await cw721Collections(lcd, ME, []), []);
  const [munchers] = await cw721Collections(lcd, ME, [], undefined, [TALIS]);
  assert.equal(munchers?.name, "The Munchers");
  assert.deepEqual(munchers?.items.map((n) => n.tokenId), held);
  assert.equal(munchers?.more, false);
});

test("Talis's list: every address well formed and once, its verified ones on EVM", () => {
  const all = [...talisCw721("mainnet")];
  assert.ok(all.length > 200, String(all.length));
  assert.ok(all.every((a) => /^inj1[02-9ac-hj-np-z]{38,58}$/.test(a)));
  assert.equal(new Set(all).size, all.length);
  assert.deepEqual(talisCollection("mainnet", "0x3AFDCF99FFF66D3030A3D89A5EBC43DE9946D9BF"), { address: "0x3afdcf99fff66d3030a3d89a5ebc43de9946d9bf", name: "The Ninjas", verified: true });
  assert.equal(talisCollection("mainnet", "inj1nxn08znpqrf7xqafg6m473hf0um26gjjp0ptz4")?.verified, false);
  assert.equal(talisCollection("testnet", "0x3afdcf99fff66d3030a3d89a5ebc43de9946d9bf"), null);
  assert.deepEqual(talisCw721("testnet"), []);
});
