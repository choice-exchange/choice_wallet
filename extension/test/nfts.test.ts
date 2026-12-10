// NFTs: sending an ERC1155 token (Talis's editions on Injective EVM), checked as held first,
// and collections added by hand.
import assert from "node:assert/strict";
import test from "node:test";

import type { NftList } from "../../ui/src/protocol";

import { talisCw721 } from "@choice-wallet/chain";

import { ADDED, chain, code, ME_EVM, ok, PASSWORD, serviceOn, THEM_EVM, USDT_ERC20, wallet } from "./fake";

test("an ERC1155 send: how many, checked as held, read by the vault as that send", async () => {
  const net = chain();
  const NFT = "0x7777777777777777777777777777777777777777";
  net.state.erc1155 = { [`${NFT} 7`]: 3n };
  const { service } = await wallet(net);
  type Rev = { display: { to: string; call: { type: string; token_id: string; amount?: string } }; risk: { level: string; findings: { rule: string }[] }; nft?: { standard: string } };
  const r = ok<Rev>(await service.handle({ type: "prepare_nft_send", standard: "erc1155", collection: NFT, tokenId: "7", to: THEM_EVM, amount: "2" }));
  assert.deepEqual([r.display.to.toLowerCase(), r.display.call.type, r.display.call.token_id, r.display.call.amount], [NFT, "nft_transfer", "7", "2"]);
  assert.equal(r.nft?.standard, "erc1155");
  assert.ok(r.risk.findings.some((f) => f.rule === "nft_send"));
  // More than is held, or one not held, is refused before anything is built.
  assert.equal((await service.handle({ type: "prepare_nft_send", standard: "erc1155", collection: NFT, tokenId: "7", to: THEM_EVM, amount: "4" })).ok, false);
  assert.equal((await service.handle({ type: "prepare_nft_send", standard: "erc1155", collection: NFT, tokenId: "8", to: THEM_EVM })).ok, false);
});

// Run-6: an ERC721 that doesn't enumerate, or any ERC1155, added by its contract brought
// nothing back, so an NFT spam had pushed out of the index's window couldn't be seen or sent.
test("NFTs added by hand: by contract when the collection lists what is held, else by token ID", async () => {
  const net = chain();
  const CATS = "0x1111111111111111111111111111111111111111"; // doesn't enumerate
  const ENUM = "0x4444444444444444444444444444444444444444";
  const EDITIONS = "0x7777777777777777777777777777777777777777";
  const me = ME_EVM.toLowerCase();
  net.state.erc721 = { [`${CATS} 7`]: me, [`${CATS} 8`]: THEM_EVM.toLowerCase(), [`${ENUM} 3`]: me };
  net.state.erc721Enumerable = [ENUM];
  net.state.erc1155 = { [`${EDITIONS} 5`]: 2n };
  const { service, local } = await wallet(net);
  const add = (address: string, tokenIds?: string) => service.handle({ type: "add_nft_collection", address, ...(tokenIds !== undefined ? { tokenIds } : {}) });
  const items = (l: NftList, c: string) => l.collections.filter((x) => x.address === c).map((x) => x.items.map((n) => [n.tokenId, n.amount ?? "1"]));

  // A collection that can't list what is held asks for the token ID.
  assert.equal(code(await add(CATS)), "needs_token_id");
  assert.equal(code(await add(EDITIONS)), "needs_token_id");
  // One not held now is refused, by name; one that isn't a whole number too.
  const not = await add(CATS, "7, 8");
  assert.equal(code(not), "not_yours");
  assert.match(not.ok ? "" : not.error.message, /#8\b/);
  assert.equal(code(await add(CATS, "seven")), "bad_request");
  assert.equal(code(await add(CATS, (1n << 256n).toString())), "bad_request");
  // Held: listed.
  assert.deepEqual(items(ok<NftList>(await add(CATS, "007")), CATS), [[["7", "1"]]]);
  assert.deepEqual(items(ok<NftList>(await add(EDITIONS, "5")), EDITIONS), [[["5", "2"]]]);
  // An enumerable collection, by contract alone; one holding none, or not a collection, says so.
  assert.deepEqual(items(ok<NftList>(await add(ENUM)), ENUM), [[["3", "1"]]]);
  net.state.erc721[`${ENUM} 3`] = THEM_EVM.toLowerCase();
  assert.equal(code(await add(ENUM)), "none_held");
  assert.equal(code(await add("0x5555555555555555555555555555555555555555")), "not_a_collection");

  // Kept: the next list looks at them again, and sends from them are checked as held.
  const list = ok<NftList>(await service.handle({ type: "nfts" }));
  assert.deepEqual([items(list, CATS), items(list, EDITIONS)], [[[["7", "1"]]], [[["5", "2"]]]]);
  const kept = (await local.get(["custom_nft_ids"]))["custom_nft_ids"] as Record<string, Record<string, unknown>>;
  assert.deepEqual(kept["mainnet"], { [CATS]: { standard: "erc721", ids: ["7"] }, [EDITIONS]: { standard: "erc1155", ids: ["5"] } });
  const send = ok<{ nft?: { standard: string } }>(await service.handle({ type: "prepare_nft_send", standard: "erc721", collection: CATS, tokenId: "7", to: THEM_EVM }));
  assert.equal(send.nft?.standard, "erc721");
});

// Talis's CW721s are each asked whether the account holds one, at most once an hour: a
// collection that didn't answer isn't taken as holding none, and the hour survives the
// service worker stopping (it does, after 30 s idle).
test("Talis's CW721s: asked once an hour across a restart; one that fails is asked again and said", async () => {
  const net = chain();
  const talis = talisCw721("mainnet");
  const BROKEN = talis[3]!;
  net.state.cw721Down = [BROKEN];
  const { service, local, session } = await wallet(net);
  const asked = () => net.state.cw721Asked.filter((c) => talis.includes(c));
  const list = async (s = service) => ok<NftList>(await s.handle({ type: "nfts" }));

  assert.equal((await list()).incomplete, true);
  assert.equal(asked().length, talis.length);
  // Within the hour, only the one that failed, still failing: still said.
  assert.equal((await list()).incomplete, true);
  assert.deepEqual(asked().slice(talis.length), [BROKEN]);
  // It answers: no longer said, and none is asked again, by this worker or a restarted one.
  net.state.cw721Down = [];
  assert.equal((await list()).incomplete, undefined);
  assert.equal(asked().length, talis.length + 2);
  assert.equal((await list()).incomplete, undefined);
  assert.equal((await list(serviceOn(net, local, session))).incomplete, undefined);
  assert.equal(asked().length, talis.length + 2);
  // An hour on, every one again.
  const scans = local.data.get("talis_scans") as Record<string, { at: number }>;
  for (const s of Object.values(scans)) s.at -= 60 * 60 * 1000;
  await list(serviceOn(net, local, session));
  assert.equal(asked().length, 2 * talis.length + 2);
});

// Run-8: a Talis scan is an account record. One in flight across a Reset wrote it back, and a
// removed account's stayed (forgetGone didn't prune it).
test("a Talis scan goes with its account, and one in flight across a Reset writes nothing", async () => {
  const net = chain();
  const honest = net.fetch;
  let gate: Promise<void> | null = null;
  let waiting = false;
  net.fetch = async (input: string, init?: RequestInit) => {
    if (gate && String(input).includes("/cosmwasm/wasm/v1/contract/")) {
      waiting = true;
      await gate;
    }
    return honest(input, init);
  };
  const { service, local } = await wallet(net);
  const scanned = () => Object.keys((local.data.get("talis_scans") ?? {}) as Record<string, unknown>);
  // Removed: its scan goes; the first account's stays.
  const two = ok<{ accounts: { addresses: Record<string, string> }[] }>(await service.handle({ type: "add_account" }));
  const second = two.accounts[1]!.addresses["cosmos:injective-1"]!;
  ok(await service.handle({ type: "nfts" }));
  ok(await service.handle({ type: "switch_account", index: 0 }));
  ok(await service.handle({ type: "nfts" }));
  assert.equal(scanned().length, 2);
  ok(await service.handle({ type: "remove_account", index: 1 }));
  assert.ok(!scanned().some((k) => k.endsWith(second)), scanned().join());
  assert.equal(scanned().length, 1);
  // In flight across a Reset: nothing written after.
  await local.set({ talis_scans: {} });
  let open!: () => void;
  gate = new Promise((r) => (open = r));
  const listing = service.handle({ type: "nfts" });
  for (let i = 0; i < 200 && !waiting; i++) await new Promise((r) => setTimeout(r, 5));
  assert.ok(waiting, "the scan is waiting on the network");
  ok(await service.handle({ type: "reset", password: PASSWORD }));
  open();
  await listing;
  assert.ok(!local.data.has("talis_scans"), JSON.stringify(local.data.get("talis_scans")));
});

// Run-8: an added token, the token filter, an NFT collection added by hand or a contact, whose
// look-up was under way across a Reset, was written after it and showed in the next wallet.
// Each is written in the records' turn, and only while a wallet exists.
test("tokens, the filter and NFTs added across a Reset write nothing", async () => {
  const net = chain();
  const CATS = "0x1111111111111111111111111111111111111112";
  const ENUM = "0x4444444444444444444444444444444444444444";
  const me = ME_EVM.toLowerCase();
  net.state.erc721 = { [`${CATS} 7`]: me, [`${ENUM} 3`]: me };
  net.state.erc721Enumerable = [ENUM];
  const honest = net.fetch;
  let gate: Promise<void> | null = null;
  let held = 0;
  net.fetch = async (input: string, init?: RequestInit) => {
    if (gate) {
      held++;
      await gate;
    }
    return honest(input, init);
  };
  const { service, local } = await wallet(net);
  const kept = ["custom_tokens", "token_filter", "custom_nft_ids", "custom_nfts"];
  for (const k of kept) assert.ok(!local.data.has(k), k);
  let open!: () => void;
  gate = new Promise((r) => (open = r));
  const added = [
    service.handle({ type: "add_token", address: ADDED }),
    service.handle({ type: "add_token", address: USDT_ERC20 }),
    service.handle({ type: "add_nft_collection", address: CATS, tokenIds: "7" }),
    service.handle({ type: "add_nft_collection", address: ENUM }),
  ];
  for (let i = 0; i < 200 && held < added.length; i++) await new Promise((r) => setTimeout(r, 5));
  await new Promise((r) => setTimeout(r, 50));
  assert.ok(held >= added.length, "each is waiting on the network");
  gate = null;
  ok(await service.handle({ type: "reset", password: PASSWORD }));
  open();
  const out = await Promise.all(added);
  for (const k of kept) assert.ok(!local.data.has(k), `${k}: ${JSON.stringify(local.data.get(k))}`);
  for (const r of out) assert.ok(!r.ok, JSON.stringify(r).slice(0, 120));
  // Nor a filter or a contact saved with no wallet there.
  const filter = { all: false, hideSmall: false, hidden: [], shown: [] };
  assert.equal(code(await service.handle({ type: "save_token_filter", filter })), "locked");
  assert.equal(code(await service.handle({ type: "save_contact", name: "Alice", address: THEM_EVM, memo: "" })), "locked");
  for (const k of [...kept, "address_book"]) assert.ok(!local.data.has(k), `${k}: ${JSON.stringify(local.data.get(k))}`);
});
