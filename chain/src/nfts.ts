// NFTs: CW721 collections on the Cosmos side, ERC721s on Injective EVM.
//
// Indexer suggests, chain confirms. Collections to look at come from the node's tx index
// (CW721 events that name the account: `wasm.recipient` for transfers and sends,
// `wasm.owner` for mints), from Blockscout's ERC721 transfers for the 0x address, and from
// collections the user adds. What the account holds is then asked of each contract
// directly: CW721 `tokens { owner }` page by page until a short page (a query with the
// default page size silently drops the rest), ERC721 `ownerOf` for each token named, and
// `tokenOfOwnerByIndex` for an enumerable collection added by hand. Names, symbols and
// metadata are the collection creator's words, cleaned like token names. An EVM collection
// that can't list what an owner holds (an ERC721 that doesn't enumerate, any ERC1155) is
// added with the token IDs the user names: they are always looked at, whatever the index has
// (run-6: spam pushed such an NFT out of the index's window, and adding its collection
// brought nothing back).

import { word, type EvmRpc } from "./evm.ts";
import type { EvmIndex } from "./evmindex.ts";
import type { IndexedTx, Lcd } from "./lcd.ts";
import { ChainError, Down, isObject, Unreachable } from "./pool.ts";
import { cleanText } from "./tokens.ts";

export type NftStandard = "cw721" | "erc721" | "erc1155";
/** `amount`: how many of it are held (ERC1155 only). */
export type Nft = { tokenId: string; name: string; uri: string | null; amount?: string };
export type NftCollection = {
  /** `inj1…` (CW721) or checksumless lowercase `0x…` (ERC721, ERC1155). */
  address: string;
  standard: NftStandard;
  name: string;
  symbol: string;
  items: Nft[];
  /** More are held than were listed. */
  more: boolean;
};

/** cw721-base's largest page. */
export const CW721_PAGE = 100;
/** NFTs listed per collection, and collections looked at. */
export const MAX_PER_COLLECTION = 500;
export const MAX_COLLECTIONS = 40;
/** NFTs whose metadata (a CW721's on-chain name, every NFT's metadata link) is looked up, per
 *  kind of collection across the account: every one an ordinary account holds. It was 60 per
 *  collection, which left a wallet's 61st NFT on with no link; the cap now only keeps an account
 *  sprayed with junk collections from making the list huge or slow. Past it, an NFT shows as
 *  its ID. */
const MAX_INFO = 2_000;
/** CW721 `nft_info` queries in flight at once. */
const INFO_PARALLEL = 8;
/** EVM collections checked at once: each step is one batch request, and a public endpoint takes
 *  0.3 to 0.6 s to answer one, so a wallet of 8 collections took 15 s one at a time. */
const COLLECTIONS_PARALLEL = 4;

/** What an EVM endpoint can fail with: a collection whose answers fail is left out, not the
 *  whole list. */
const failed = (e: unknown) => e instanceof Down || e instanceof Unreachable || e instanceof ChainError;

/** `f` over each collection, at most `n` at a time, in order. One that fails is left out, so a
 *  collection whose contract answers too much (a 450 KB tokenURI, twenty times over) can't
 *  empty the list (run-4); when every one fails, the first failure is thrown. */
async function eachCollection<T, R>(xs: readonly T[], n: number, f: (x: T) => Promise<R | null>, seen?: Seen): Promise<R[]> {
  let first: unknown;
  let ok = 0;
  const out = await mapLimited(xs, n, async (x) => {
    try {
      const r = await f(x);
      ok++;
      return r;
    } catch (e) {
      if (!failed(e)) throw e;
      first ??= e;
      return null;
    }
  });
  if (ok === 0 && first !== undefined) throw first;
  if (first !== undefined && seen) seen.incomplete = true;
  return out.filter((c): c is R => c !== null);
}

/** Set when a list may be missing collections the account holds: the index had more than was
 *  read, more collections than are shown, or a collection failed to answer (run-6). */
export type Seen = { incomplete?: boolean };

/** Metadata links, a batch of `URI_BATCH` at a time: a batch that fails leaves its NFTs
 *  shown by ID, not the collection gone. */
const URI_BATCH = 20;
async function uriBatches(rpc: EvmRpc, calls: { method: string; params: unknown[] }[]): Promise<unknown[]> {
  const out: unknown[] = [];
  for (let i = 0; i < calls.length; i += URI_BATCH) {
    const part = calls.slice(i, i + URI_BATCH);
    out.push(
      ...(await rpc.batch(part).catch((e: unknown) => {
        if (!failed(e)) throw e;
        return part.map(() => null);
      })),
    );
  }
  return out;
}

/** `f` over `xs`, at most `n` at a time; the answers in `xs`'s order. */
async function mapLimited<T, R>(xs: readonly T[], n: number, f: (x: T) => Promise<R>): Promise<R[]> {
  const out: R[] = new Array<R>(xs.length);
  let next = 0;
  const worker = async () => {
    while (next < xs.length) {
      const i = next++;
      out[i] = await f(xs[i]!);
    }
  };
  await Promise.all(Array.from({ length: Math.min(n, xs.length) }, worker));
  return out;
}
/** Transactions read from each index query. */
const INDEX_LOOK = 100;

const CW721_ACTIONS = new Set(["transfer_nft", "send_nft", "mint"]);
const CONTRACT = /^inj1[02-9ac-hj-np-z]{38,58}$/;
const EVM_ADDRESS = /^0x[0-9a-fA-F]{40}$/;
const UINT = /^[0-9]{1,78}$/;

/** A token ID as the wallet will name it: 1 to 256 characters, no control characters. */
export function isTokenId(id: unknown): id is string {
  return typeof id === "string" && id.length > 0 && id.length <= 256 && !/\p{Cc}/u.test(id);
}

/** CW721 collections the tx index says moved an NFT to `owner` or minted one for it. */
export async function cw721Candidates(lcd: Lcd, owner: string): Promise<string[]> {
  return (await cw721CandidatesRead(lcd, owner)).contracts;
}

/** The same, and whether that is every one the index holds: false when a query failed or
 *  had more than the newest INDEX_LOOK transactions, which a screen that promises to name
 *  what it didn't check has to say (run-4). */
export async function cw721CandidatesRead(lcd: Lcd, owner: string): Promise<{ contracts: string[]; complete: boolean }> {
  const found = new Set<string>();
  let complete = true;
  const read = (txs: IndexedTx[]) => {
    for (const tx of txs) {
      if (tx.code !== 0) continue;
      for (const e of tx.events) {
        if (e.type !== "wasm") continue;
        const a = new Map(e.attributes.map((x) => [x.key, x.value]));
        const contract = a.get("_contract_address") ?? "";
        if (CW721_ACTIONS.has(a.get("action") ?? "") && (a.get("recipient") === owner || a.get("owner") === owner) && CONTRACT.test(contract)) found.add(contract);
      }
    }
  };
  for (const q of [`wasm.recipient='${owner}'`, `wasm.owner='${owner}'`]) {
    try {
      const page = await lcd.searchTxs(q, 1, INDEX_LOOK);
      read(page.txs);
      if (!page.done) complete = false;
    } catch (e) {
      // A node whose index can't answer this query isn't a reason to show nothing.
      if (!(e instanceof Down || e instanceof Unreachable || e instanceof ChainError)) throw e;
      complete = false;
    }
  }
  return { contracts: [...found], complete };
}

/** A CW721's name and symbol, or null if `contract` doesn't answer like one. */
export async function cw721Info(lcd: Lcd, contract: string): Promise<{ name: string; symbol: string } | null> {
  const r = await lcd.smart(contract, { contract_info: {} });
  if (!isObject(r) || typeof r["name"] !== "string" || typeof r["symbol"] !== "string") return null;
  return { name: cleanText(r["name"], 40), symbol: cleanText(r["symbol"], 12) };
}

/** The token IDs `owner` holds in a CW721, every page; `more` when the cap cut it short.
 *  Null if the contract doesn't answer `tokens`. At most as many pages as the cap needs, and
 *  a full page with nothing new ends it: a contract that hands back the same pages in turn
 *  would otherwise be asked forever (run-4). */
export async function cw721Tokens(lcd: Lcd, contract: string, owner: string, max = MAX_PER_COLLECTION): Promise<{ ids: string[]; more: boolean } | null> {
  const ids: string[] = [];
  const seen = new Set<string>();
  let after: string | undefined;
  for (let pages = Math.ceil(max / CW721_PAGE) + 1; pages > 0; pages--) {
    const r = await lcd.smart(contract, { tokens: { owner, limit: CW721_PAGE, ...(after === undefined ? {} : { start_after: after }) } });
    if (!isObject(r) || !Array.isArray(r["tokens"])) return ids.length ? { ids, more: true } : null;
    const page = (r["tokens"] as unknown[]).filter(isTokenId);
    const before = ids.length;
    for (const id of page) {
      if (ids.length >= max) return { ids, more: true };
      if (!seen.has(id)) {
        seen.add(id);
        ids.push(id);
      }
    }
    // A short page is the last.
    if (page.length < CW721_PAGE) return { ids, more: false };
    if (ids.length === before) return { ids, more: true };
    after = page.at(-1);
  }
  return { ids, more: true };
}

/** What a CW721 says about one NFT: a name from its on-chain metadata, and its URI. */
export async function cw721Nft(lcd: Lcd, contract: string, tokenId: string): Promise<Nft> {
  const r = await lcd.smart(contract, { nft_info: { token_id: tokenId } });
  const uri = isObject(r) && typeof r["token_uri"] === "string" ? safeUri(r["token_uri"]) : null;
  const ext = isObject(r) && isObject(r["extension"]) ? r["extension"] : null;
  const name = ext && typeof ext["name"] === "string" ? cleanText(ext["name"], 60) : "";
  return { tokenId, name, uri };
}

/** A metadata link the wallet may show as text (never loaded): https or ipfs only. */
function safeUri(u: string): string | null {
  const s = u.trim();
  return s.length <= 2048 && /^(https:\/\/|ipfs:\/\/)[^\s]+$/.test(s) ? s : null;
}

/** Every CW721 collection of `owner`'s, from the index and the user's list. */
export async function cw721Collections(lcd: Lcd, owner: string, added: readonly string[], seen?: Seen): Promise<NftCollection[]> {
  const read = await cw721CandidatesRead(lcd, owner);
  const all = [...new Set([...added.filter((a) => CONTRACT.test(a)), ...read.contracts])];
  if (seen && (!read.complete || all.length > MAX_COLLECTIONS)) seen.incomplete = true;
  const candidates = all.slice(0, MAX_COLLECTIONS);
  let budget = MAX_INFO;
  // One at a time, so the `nft_info` budget goes to the first collections. A candidate whose
  // answers fail on every endpoint is left out, as an EVM collection is: any contract that
  // logs a transfer to the account is a candidate (run-5).
  return eachCollection(candidates, 1, async (address): Promise<NftCollection | null> => {
    const info = await cw721Info(lcd, address);
    if (!info) return null;
    const held = await cw721Tokens(lcd, address, owner);
    if (!held || (held.ids.length === 0 && !added.includes(address))) return null;
    const items: Nft[] = held.ids.map((id) => ({ tokenId: id, name: "", uri: null }));
    const look = held.ids.slice(0, budget);
    budget -= look.length;
    for (let i = 0; i < look.length; i += INFO_PARALLEL) {
      const got = await Promise.all(
        look.slice(i, i + INFO_PARALLEL).map((id) =>
          // A token the contract won't describe still shows, by its ID.
          cw721Nft(lcd, address, id).catch((e: unknown) => {
            if (e instanceof ChainError) return { tokenId: id, name: "", uri: null };
            throw e;
          }),
        ),
      );
      got.forEach((n, j) => (items[i + j] = n));
    }
    return { address, standard: "cw721", ...info, items, more: held.more };
  }, seen);
}

const call = (to: string, data: string) => ({ method: "eth_call", params: [{ to, data }, "latest"] });
const u256 = (n: bigint) => n.toString(16).padStart(64, "0");
/** An ABI `string` return, or "" if it isn't one. */
function abiText(r: unknown, max: number): string {
  if (typeof r !== "string" || !/^0x[0-9a-fA-F]*$/.test(r) || r.length < 130) return "";
  const len = Number(BigInt(`0x${r.slice(66, 130)}`));
  if (len > 4096 || r.length < 130 + 2 * len) return "";
  const bytes = Uint8Array.from(r.slice(130, 130 + 2 * len).match(/../g) ?? [], (h) => parseInt(h, 16));
  return cleanText(new TextDecoder().decode(bytes), max);
}
const ownerOf = (r: unknown) => (typeof r === "string" && /^0x0{24}[0-9a-fA-F]{40}$/.test(r) ? `0x${r.slice(26).toLowerCase()}` : null);

/** Token IDs the user added by hand, by lowercase collection address. */
export type AddedIds = Readonly<Record<string, readonly string[]>>;

/** Collections to look at, the user's first (so the index's newest can't push them past the
 *  cap), each with the token IDs the user named. */
function seeded(addresses: readonly string[], ids: AddedIds): Map<string, Set<string>> {
  const out = new Map<string, Set<string>>();
  for (const a of addresses) if (EVM_ADDRESS.test(a)) out.set(a.toLowerCase(), new Set());
  for (const [a, list] of Object.entries(ids)) {
    if (!EVM_ADDRESS.test(a)) continue;
    const named = out.get(a.toLowerCase()) ?? new Set<string>();
    for (const id of list) if (UINT.test(id)) named.add(id);
    out.set(a.toLowerCase(), named);
  }
  return out;
}

/** What an EVM contract says it is through ERC-165: an ERC721 or ERC1155 collection, or
 *  neither. */
export async function evmNftStandard(rpc: EvmRpc, address: string): Promise<"erc721" | "erc1155" | null> {
  const supports = (iface: string) => call(address, `0x01ffc9a7${iface}${"0".repeat(56)}`);
  const [a, b] = await rpc.batch([supports("80ac58cd"), supports("d9b67a26")]);
  const yes = (r: unknown) => typeof r === "string" && /^0x0*1$/.test(r);
  return yes(a) ? "erc721" : yes(b) ? "erc1155" : null;
}

/** Whether an ERC721 lists what `owner` holds: `none` when it holds none, `lists` when
 *  `tokenOfOwnerByIndex` names one it holds, else `unlisted` (it doesn't enumerate). */
export async function erc721Lists(rpc: EvmRpc, address: string, owner: string): Promise<"none" | "lists" | "unlisted"> {
  const [bal, first] = await rpc.batch([call(address, `0x70a08231${word(owner)}`), call(address, `0x2f745c59${word(owner)}${u256(0n)}`)]);
  if (!(typeof bal === "string" && /^0x[0-9a-fA-F]{1,64}$/.test(bal) && BigInt(bal) > 0n)) return "none";
  if (typeof first !== "string" || !/^0x[0-9a-fA-F]{64}$/.test(first)) return "unlisted";
  const [held] = await rpc.batch([call(address, `0x6352211e${first.slice(2)}`)]);
  return ownerOf(held) === owner.toLowerCase() ? "lists" : "unlisted";
}

/** Of `ids`, those `owner` doesn't hold now: ERC721 `ownerOf`, ERC1155 `balanceOf`. */
export async function notHeld(rpc: EvmRpc, standard: "erc721" | "erc1155", address: string, owner: string, ids: readonly string[]): Promise<string[]> {
  const me = owner.toLowerCase();
  const r = await rpc.batch(ids.map((id) => call(address, standard === "erc721" ? `0x6352211e${u256(BigInt(id))}` : `0x00fdd58e${word(owner)}${u256(BigInt(id))}`)));
  const has = (x: unknown) => (standard === "erc721" ? ownerOf(x) === me : typeof x === "string" && /^0x[0-9a-fA-F]{1,64}$/.test(x) && BigInt(x) > 0n);
  return ids.filter((_, i) => !has(r[i]));
}

/** ERC721 collections of `owner`'s: tokens Blockscout says came in, the token IDs the user
 *  added, both checked with `ownerOf`, and enumerable collections the user added
 *  (`tokenOfOwnerByIndex`). */
export async function erc721Collections(rpc: EvmRpc, index: EvmIndex | null, owner: string, added: readonly string[], seen?: Seen, ids: AddedIds = {}): Promise<NftCollection[]> {
  const me = owner.toLowerCase();
  const byCollection = seeded(added, ids);
  if (index) {
    for (const t of await index.nftTransfers(owner, undefined, seen)) {
      const c = t.contract.toLowerCase();
      if (!byCollection.has(c) && byCollection.size >= MAX_COLLECTIONS) {
        if (seen) seen.incomplete = true;
        continue;
      }
      byCollection.set(c, (byCollection.get(c) ?? new Set()).add(t.tokenId));
    }
  }
  let budget = MAX_INFO;
  return eachCollection([...byCollection], COLLECTIONS_PARALLEL, async ([address, named]): Promise<NftCollection | null> => {
    // An added collection that enumerates: what it says this owner holds.
    const [bal, name, symbol] = await rpc.batch([call(address, `0x70a08231${word(owner)}`), call(address, "0x06fdde03"), call(address, "0x95d89b41")]);
    const count = typeof bal === "string" && /^0x[0-9a-fA-F]{1,64}$/.test(bal) ? BigInt(bal) : 0n;
    if (added.some((a) => a.toLowerCase() === address) && count > 0n) {
      const n = Number(count > BigInt(MAX_PER_COLLECTION) ? BigInt(MAX_PER_COLLECTION) : count);
      const r = await rpc.batch(Array.from({ length: n }, (_, i) => call(address, `0x2f745c59${word(owner)}${u256(BigInt(i))}`)));
      for (const x of r) if (typeof x === "string" && /^0x[0-9a-fA-F]{64}$/.test(x)) named.add(BigInt(x).toString());
    }
    const ids = capped(named, seen);
    if (ids.length === 0) return null;
    // Held now: ownerOf says so (Blockscout's history can't).
    const owners = await rpc.batch(ids.map((id) => call(address, `0x6352211e${u256(BigInt(id))}`)));
    const held = ids.filter((_, i) => ownerOf(owners[i]) === me);
    if (held.length === 0) return null;
    const look = held.slice(0, budget);
    budget -= look.length;
    const uris = await uriBatches(rpc, look.map((id) => call(address, `0xc87b56dd${u256(BigInt(id))}`)));
    const position = POSITIONS[rpc.network.evmChainId] === address;
    const pairs = position ? await positionNames(rpc, address, look) : [];
    return {
      address,
      standard: "erc721",
      name: position ? POSITIONS_NAME : abiText(name, 40),
      symbol: position ? "" : abiText(symbol, 12),
      items: held.map((tokenId, i) => ({ tokenId, name: pairs[i] ?? "", uri: i < uris.length ? safeUri(abiText(uris[i], 2048)) : null })),
      more: count > BigInt(held.length) && count > BigInt(MAX_PER_COLLECTION),
    };
  }, seen);
}

/** Choice Exchange's liquidity positions, by EVM chain: its PancakeSwap Infinity CL position
 *  manager, whose own name ("Pancakeswap Infinity Positions NFT") says nothing of which pool a
 *  position is in. Each is named by its pair and fee tier instead, as the position manager says. */
const POSITIONS: Readonly<Record<number, string>> = { 1776: "0x97bd3c29ad3826bca9f548847f3734b10751841f" };
const POSITIONS_NAME = "Choice liquidity positions";
/** `positions(uint256)`: the pool key (currency0, currency1, hooks, pool manager, fee,
 *  parameters), the ticks and the liquidity, one word each. */
const POSITION = "0x99fbab88";
/** A fee tier in hundredths of a basis point with this bit set: the pool's hook sets the fee. */
const DYNAMIC_FEE = 0x800000;

/** Each position's name, "WINJ/USDC 0.05%", with "closed" once its liquidity is gone; "" for
 *  one the position manager doesn't answer for. The currencies' symbols are their makers' words,
 *  cleaned like any token's; the zero address is the chain's own coin. */
async function positionNames(rpc: EvmRpc, address: string, ids: readonly string[]): Promise<string[]> {
  if (ids.length === 0) return [];
  const answers = await rpc.batch(ids.map((id) => call(address, `${POSITION}${u256(BigInt(id))}`)));
  const keys = answers.map((r) => {
    if (typeof r !== "string" || !/^0x[0-9a-fA-F]*$/.test(r) || r.length < 2 + 64 * 9) return null;
    const w = (i: number) => r.slice(2 + 64 * i, 2 + 64 * (i + 1));
    const coin = (i: number) => (/^0{24}/.test(w(i)) ? `0x${w(i).slice(24).toLowerCase()}` : null);
    const [c0, c1] = [coin(0), coin(1)];
    if (!c0 || !c1) return null;
    return { c0, c1, fee: Number(BigInt(`0x${w(4)}`) & 0xffffffn), open: BigInt(`0x${w(8)}`) > 0n };
  });
  const NATIVE = `0x${"0".repeat(40)}`;
  const coins = [...new Set(keys.flatMap((k) => (k ? [k.c0, k.c1] : [])))].filter((c) => c !== NATIVE);
  const symbols = coins.length ? await rpc.batch(coins.map((c) => call(c, "0x95d89b41"))) : [];
  const symbol = new Map<string, string>(coins.map((c, i) => [c, abiText(symbols[i], 12)]));
  symbol.set(NATIVE, "INJ");
  return keys.map((k) => {
    const [s0, s1] = k ? [symbol.get(k.c0), symbol.get(k.c1)] : [];
    if (!k || !s0 || !s1) return "";
    const fee = k.fee & DYNAMIC_FEE ? "dynamic fee" : `${Number((k.fee / 10_000).toFixed(4))}%`;
    return `${s0}/${s1} ${fee}${k.open ? "" : " · closed"}`;
  });
}

/** A collection's token IDs to check, at most MAX_PER_COLLECTION of them, newest first. The
 *  ones past the cap are never asked about, so one of them may be held: the list then says it
 *  may be missing some (run-7: a held ERC1155 behind 500 newer IDs was left out unsaid). */
function capped(named: Set<string>, seen?: Seen): string[] {
  const all = [...named].filter((id) => UINT.test(id));
  if (all.length > MAX_PER_COLLECTION && seen) seen.incomplete = true;
  return all.slice(0, MAX_PER_COLLECTION);
}

/** The ERC1155 tokens `owner` holds on an EVM chain: the index names what was ever sent to it
 *  and the user names token IDs by hand, `balanceOf` says what is held now, `uri` (with its
 *  `{id}`) where the metadata is. */
export async function erc1155Collections(rpc: EvmRpc, index: EvmIndex | null, owner: string, seen?: Seen, ids: AddedIds = {}): Promise<NftCollection[]> {
  const byCollection = seeded([], ids);
  for (const t of index ? await index.nft1155Transfers(owner, undefined, seen) : []) {
    const c = t.contract.toLowerCase();
    if (!byCollection.has(c) && byCollection.size >= MAX_COLLECTIONS) {
      if (seen) seen.incomplete = true;
      continue;
    }
    byCollection.set(c, (byCollection.get(c) ?? new Set()).add(t.tokenId));
  }
  if (byCollection.size === 0) return [];
  let budget = MAX_INFO;
  return eachCollection([...byCollection], COLLECTIONS_PARALLEL, async ([address, named]): Promise<NftCollection | null> => {
    const ids = capped(named, seen);
    const balances = await rpc.batch(ids.map((id) => call(address, `0x00fdd58e${word(owner)}${u256(BigInt(id))}`)));
    const held = ids.flatMap((id, i) => {
      const b = balances[i];
      const n = typeof b === "string" && /^0x[0-9a-fA-F]{1,64}$/.test(b) ? BigInt(b) : 0n;
      return n > 0n ? [{ id, n }] : [];
    });
    if (held.length === 0) return null;
    const look = held.slice(0, budget);
    budget -= look.length;
    const [name, symbol] = await rpc.batch([call(address, "0x06fdde03"), call(address, "0x95d89b41")]);
    const uris = await uriBatches(rpc, look.map((h) => call(address, `0x0e89341c${u256(BigInt(h.id))}`)));
    return {
      address,
      standard: "erc1155",
      name: abiText(name, 40),
      symbol: abiText(symbol, 12),
      items: held.map((h, i) => {
        // ERC1155's metadata URI names the token as {id}: 64 lowercase hex digits.
        const raw = i < uris.length ? abiText(uris[i], 2048).replace("{id}", BigInt(h.id).toString(16).padStart(64, "0")) : "";
        return { tokenId: h.id, name: "", uri: raw ? safeUri(raw) : null, amount: h.n.toString() };
      }),
      more: false,
    };
  }, seen);
}
